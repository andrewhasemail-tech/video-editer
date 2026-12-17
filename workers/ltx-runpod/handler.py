"""
Storyframe's LTX 2.5 worker for RunPod Serverless.

Input (job["input"]), as sent by Storyframe (src/main/video/services.ts, ltxInput):
  prompt       str    what happens in the shot
  guide_video  str    base64 MP4: the shot's camera move rendered grey in Blender (H.264, 24 fps)
  first_frame  str    optional base64 JPEG: the clip starts from this picture (cropped to the
                      output size), then follows the guide's camera move
  first_frame_strength float  0 to 1, how closely frame 0 matches it (default 0.9)
  last_frame   str    optional base64 JPEG: the clip ends on this picture (a keyframe on the
                      last frame)
  last_frame_strength  float  0 to 1 (default 0.9)
  seconds      float  clip length, 1 to 10
  fps          int    24
  width,height int    output size, multiples of 64 (Storyframe sends 1280 x 704)
  seed         int    optional

Output: {"video": base64 MP4, "seed": int, "seconds": float}  or  {"error": "..."}

How it works: the grey guide render is turned into an edge (canny) video, which LTX 2.5 follows
through the IC-LoRA "union control" adapter. The two-stage distilled IC-LoRA pipeline from
Lightricks/LTX-2 then renders the prompt on top of that layout and camera move.
"""

import base64
import os
import random
import subprocess
import sys
import tempfile
import time
from pathlib import Path

import runpod

VOLUME = Path(os.environ.get("MODEL_DIR", "/runpod-volume/ltx-2.5" if Path("/runpod-volume").exists() else "/models/ltx-2.5"))
HF_TOKEN = os.environ.get("HF_TOKEN") or None

# (repo, file inside repo). The conv video VAE needs no extra CUDA kernels.
FILES = {
    "transformer": ("Lightricks/LTX-2.5", "diffusion_models/ltx-2.5-22b-distilled-transformer-bf16.safetensors"),
    "text_encoder": ("Lightricks/LTX-2.5", "text_encoders/gemma4-12b-with-proj-ltx-2.5-bf16.safetensors"),
    "video_vae": ("Lightricks/LTX-2.5", "vae/ltx-2.5-video-vae-conv-bf16.safetensors"),
    "audio_vae": ("Lightricks/LTX-2.5", "vae/ltx-2.5-audio-vae-bf16.safetensors"),
    "upsampler": ("Lightricks/LTX-2.5", "latent_upscale_models/ltx-2.5-latent-spatial-upscaler-x2-bf16-1.0.safetensors"),
    "control_lora": ("Lightricks/LTX-2.3-22b-IC-LoRA-Union-Control", "ltx-2.3-22b-ic-lora-union-control-ref0.5.safetensors"),
}
QUANTIZATION = os.environ.get("LTX_QUANTIZATION", "fp8-cast")  # "none" to turn off
CONTROL_STRENGTH = os.environ.get("LTX_CONTROL_STRENGTH", "1.0")
LORA_STRENGTH = os.environ.get("LTX_LORA_STRENGTH", "1.0")


def ensure_models() -> dict:
    """Downloads the weights to the network volume once; later starts find them there."""
    from huggingface_hub import hf_hub_download

    paths = {}
    for key, (repo, name) in FILES.items():
        target = VOLUME / repo.split("/")[-1] / name
        if not target.exists():
            print(f"Downloading {repo}/{name} (first start only)…", flush=True)
            t = time.time()
            hf_hub_download(repo, name, local_dir=str(VOLUME / repo.split("/")[-1]), token=HF_TOKEN)
            print(f"  done in {time.time() - t:.0f}s", flush=True)
        paths[key] = str(target)
    return paths


def edges_video(src: str, dst: str, width: int, height: int, fps: int, frames: int) -> None:
    """The guide render as white edges on black, the control signal the union IC-LoRA expects."""
    import cv2

    cap = cv2.VideoCapture(src)
    out = cv2.VideoWriter(dst, cv2.VideoWriter_fourcc(*"mp4v"), fps, (width, height))
    last = None
    n = 0
    while n < frames:
        ok, img = cap.read()
        if not ok:
            if last is None:
                raise ValueError("The guide video has no frames")
            img = last  # hold the last frame if the guide is shorter than the clip
        last = img
        img = cv2.resize(img, (width, height), interpolation=cv2.INTER_AREA)
        grey = cv2.GaussianBlur(cv2.cvtColor(img, cv2.COLOR_BGR2GRAY), (3, 3), 0)
        e = cv2.Canny(grey, 40, 120)
        out.write(cv2.cvtColor(e, cv2.COLOR_GRAY2BGR))
        n += 1
    cap.release()
    out.release()


def clean_log(text: str) -> str:
    """The pipeline's output without the nanobind "leaked" noise printed at interpreter exit."""
    keep = [l for l in text.splitlines() if not (l.startswith("nanobind: leaked") or l.lstrip().startswith("- leaked "))]
    return "\n".join(keep).strip()


def key_error(text: str) -> str:
    """The traceback's last frames and error line, short enough for Storyframe to show."""
    lines = text.splitlines()
    for i in range(len(lines) - 1, -1, -1):
        if lines[i].startswith("Traceback"):
            tb = lines[i:]
            return "\n".join(tb[-8:])[-900:]
    return "\n".join(lines[-8:])[-900:]


def fit_image(data: bytes, dst: str, width: int, height: int) -> None:
    """Centre-crops the picture to the clip's aspect ratio and scales it to the clip's size."""
    import cv2
    import numpy as np

    img = cv2.imdecode(np.frombuffer(data, np.uint8), cv2.IMREAD_COLOR)
    if img is None:
        raise ValueError("The first-frame picture could not be read")
    h, w = img.shape[:2]
    target = width / height
    if w / h > target:
        nw = int(h * target)
        img = img[:, (w - nw) // 2 : (w - nw) // 2 + nw]
    else:
        nh = int(w / target)
        img = img[(h - nh) // 2 : (h - nh) // 2 + nh]
    cv2.imwrite(dst, cv2.resize(img, (width, height), interpolation=cv2.INTER_AREA))


def snap(v: int, m: int = 64) -> int:
    return max(m, int(round(v / m)) * m)


def handler(job):
    inp = job.get("input") or {}
    prompt = str(inp.get("prompt") or "").strip()
    if not prompt:
        return {"error": "No prompt"}
    if not inp.get("guide_video"):
        return {"error": "No guide video"}
    fps = int(inp.get("fps") or 24)
    seconds = min(10.0, max(1.0, float(inp.get("seconds") or 5)))
    frames = max(9, round(seconds * fps / 8) * 8 + 1)
    width = snap(int(inp.get("width") or 1280))
    height = snap(int(inp.get("height") or 704))
    seed = int(inp.get("seed") if inp.get("seed") is not None else random.randint(0, 2**31 - 1))

    models = ensure_models()
    with tempfile.TemporaryDirectory() as tmp:
        guide = os.path.join(tmp, "guide.mp4")
        control = os.path.join(tmp, "control.mp4")
        out = os.path.join(tmp, "out.mp4")
        Path(guide).write_bytes(base64.b64decode(inp["guide_video"]))
        edges_video(guide, control, width, height, fps, frames)

        cmd = [
            sys.executable, "-m", "ltx_pipelines.ic_lora",
            "--transformer-path", models["transformer"],
            "--text-encoder-path", models["text_encoder"],
            "--video-vae-path", models["video_vae"],
            "--audio-vae-path", models["audio_vae"],
            "--spatial-upsampler-path", models["upsampler"],
            "--lora", models["control_lora"], LORA_STRENGTH,
            "--video-conditioning", control, CONTROL_STRENGTH,
            "--prompt", prompt,
            "--num-frames", str(frames),
            "--frame-rate", str(fps),
            "--height", str(height),
            "--width", str(width),
            "--seed", str(seed),
            "--output-path", out,
        ]
        if QUANTIZATION and QUANTIZATION != "none":
            cmd += ["--quantization", QUANTIZATION]
        if inp.get("first_frame"):
            first = os.path.join(tmp, "first.png")
            fit_image(base64.b64decode(inp["first_frame"]), first, width, height)
            strength = min(1.0, max(0.0, float(inp.get("first_frame_strength") or 0.9)))
            cmd += ["--image", first, "0", f"{strength:.2f}"]
        if inp.get("last_frame"):
            last = os.path.join(tmp, "last.png")
            fit_image(base64.b64decode(inp["last_frame"]), last, width, height)
            strength = min(1.0, max(0.0, float(inp.get("last_frame_strength") or 0.9)))
            cmd += ["--image", last, str(frames - 1), f"{strength:.2f}"]

        t = time.time()
        proc = subprocess.run(cmd, cwd="/opt/ltx2", capture_output=True, text=True)
        print(proc.stdout[-4000:], flush=True)
        if proc.returncode != 0 or not os.path.exists(out):
            err = clean_log(proc.stderr or "") or clean_log(proc.stdout or "")
            print(err[-6000:], flush=True)
            return {"error": f"LTX failed (exit {proc.returncode}): {key_error(err)}"}
        print(f"Generated {frames} frames in {time.time() - t:.0f}s", flush=True)
        return {"video": base64.b64encode(Path(out).read_bytes()).decode(), "seed": seed, "seconds": frames / fps}


if __name__ == "__main__":
    runpod.serverless.start({"handler": handler})
