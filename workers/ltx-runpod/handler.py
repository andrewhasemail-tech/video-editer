"""
Storyframe's LTX 2.5 worker for RunPod Serverless.

Input (job["input"]), as sent by Storyframe (src/main/video/services.ts, ltxInput):
  prompt       str    what happens in the shot
  guide_video  str    optional base64 MP4: the shot's camera move rendered grey in Blender (H.264,
                      24 fps). Without it the clip is made from the first frame and prompt alone
  first_frame  str    optional base64 JPEG: the clip starts from this picture (cropped to the
                      output size), then follows the guide's camera move
  first_frame_strength float  0 to 1, how closely frame 0 matches it (default 0.9)
  last_frame   str    optional base64 JPEG: the clip ends on this picture (a keyframe on the
                      last frame)
  last_frame_strength  float  0 to 1 (default 0.9)
  guide_strength float  optional, 0.1 to 1: how strongly the guide's shapes steer the clip
                      (default LTX_CONTROL_STRENGTH, 1.0). Lower keeps the camera move but lets the
                      first frame and prompt decide what the shapes are
  pose         list   optional: a walking figure as the camera sees it, one frame per 1/fps s, each
                      18 OpenPose body points [x, y] from 0 to 1 across and down the frame, or null
                      where a point is out of view. Drawn as an OpenPose skeleton over the guide's
                      edges (the union control reads pose as well as edges and depth)
  pose_only    bool   draw the skeleton alone on black, without the guide video
  seconds      float  clip length, 1 to 10
  fps          int    24
  width,height int    output size (Storyframe sends 1280 x 720, 1920 x 1080 or 2560 x 1440; each side
                      at most 3840). LTX's two-stage pipeline needs sides that are multiples of 128, so
                      the clip is made at the size rounded up (1280 x 768, 1920 x 1152, 2560 x 1536)
                      and scaled back; pictures and guide are stretched to match
  seed         int    optional

Output: {"video": base64 MP4, "seed": int, "seconds": float}  or  {"error": "..."}

How it works: the grey guide render is turned into an edge (canny) video, with a walking figure's
pose skeleton drawn on it when the shot has one, which LTX 2.5 follows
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


# OpenPose body drawing (as in controlnet_aux's draw_bodypose): limbs between these points, colours in RGB.
POSE_LIMBS = [(1, 2), (1, 5), (2, 3), (3, 4), (5, 6), (6, 7), (1, 8), (8, 9), (9, 10), (1, 11), (11, 12), (12, 13), (1, 0), (0, 14), (14, 16), (0, 15), (15, 17)]
POSE_COLORS = [(255, 0, 0), (255, 85, 0), (255, 170, 0), (255, 255, 0), (170, 255, 0), (85, 255, 0), (0, 255, 0), (0, 255, 85), (0, 255, 170),
               (0, 255, 255), (0, 170, 255), (0, 85, 255), (0, 0, 255), (85, 0, 255), (170, 0, 255), (255, 0, 255), (255, 0, 170), (255, 0, 85)]


def draw_pose(img, points, width: int, height: int) -> None:
    """Draws one frame's OpenPose skeleton onto img (BGR) in place. Sizes follow the figure so a small person stays readable."""
    import cv2
    import numpy as np

    pts = [None if p is None else (float(p[0]) * width, float(p[1]) * height) for p in (points or [])][:18]
    pts += [None] * (18 - len(pts))
    seen = [p for p in pts if p is not None]
    if len(seen) < 2:
        return
    ys = [p[1] for p in seen]
    tall = max(ys) - min(ys)
    # The union control reads the guide at half size in 32 px latent cells: thin limbs on a small figure vanish.
    stick = max(4, min(10, round(tall / 30)))
    dot = max(4, min(10, round(tall / 30)))
    canvas = img.copy()
    for i, (a, b) in enumerate(POSE_LIMBS):
        pa, pb = pts[a], pts[b]
        if pa is None or pb is None:
            continue
        mx, my = (pa[0] + pb[0]) / 2, (pa[1] + pb[1]) / 2
        length = ((pa[0] - pb[0]) ** 2 + (pa[1] - pb[1]) ** 2) ** 0.5
        angle = np.degrees(np.arctan2(pa[1] - pb[1], pa[0] - pb[0]))
        poly = cv2.ellipse2Poly((int(mx), int(my)), (max(1, int(length / 2)), stick), int(angle), 0, 360, 1)
        r, g, bl = POSE_COLORS[i]
        cv2.fillConvexPoly(canvas, poly, (bl, g, r))
    cv2.addWeighted(canvas, 0.6, img, 0.4, 0, dst=img)
    for i, p in enumerate(pts):
        if p is None:
            continue
        r, g, bl = POSE_COLORS[i]
        cv2.circle(img, (int(p[0]), int(p[1])), dot, (bl, g, r), thickness=-1)


def control_video(src, dst: str, width: int, height: int, fps: int, frames: int, pose=None) -> None:
    """The control signal the union IC-LoRA expects: the guide render as white edges on black, with the
    walking figure's OpenPose skeleton drawn on top. With no guide (src None) the skeleton is drawn on black."""
    import cv2
    import numpy as np

    cap = cv2.VideoCapture(src) if src else None
    out = cv2.VideoWriter(dst, cv2.VideoWriter_fourcc(*"mp4v"), fps, (width, height))
    last = None
    n = 0
    while n < frames:
        if cap is None:
            frame = np.zeros((height, width, 3), np.uint8)
        else:
            ok, img = cap.read()
            if not ok:
                if last is None:
                    raise ValueError("The guide video has no frames")
                img = last  # hold the last frame if the guide is shorter than the clip
            last = img
            img = cv2.resize(img, (width, height), interpolation=cv2.INTER_AREA)
            grey = cv2.GaussianBlur(cv2.cvtColor(img, cv2.COLOR_BGR2GRAY), (3, 3), 0)
            frame = cv2.cvtColor(cv2.Canny(grey, 40, 120), cv2.COLOR_GRAY2BGR)
        if pose:
            draw_pose(frame, pose[min(n, len(pose) - 1)], width, height)
        out.write(frame)
        n += 1
    if cap is not None:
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


def fit_image(data: bytes, dst: str, width: int, height: int, aspect: float) -> None:
    """Centre-crops the picture to the clip's aspect ratio and scales it to the working size."""
    import cv2
    import numpy as np

    img = cv2.imdecode(np.frombuffer(data, np.uint8), cv2.IMREAD_COLOR)
    if img is None:
        raise ValueError("The first-frame picture could not be read")
    h, w = img.shape[:2]
    target = aspect
    if w / h > target:
        nw = int(h * target)
        img = img[:, (w - nw) // 2 : (w - nw) // 2 + nw]
    else:
        nh = int(w / target)
        img = img[(h - nh) // 2 : (h - nh) // 2 + nh]
    cv2.imwrite(dst, cv2.resize(img, (width, height), interpolation=cv2.INTER_AREA))


def snap(v: int, m: int = 128) -> int:
    """Rounds up to a multiple of m. Stage 1 runs at half size, and the video VAE halves that five
    times more, so each side must divide by 128 (704 failed: 352 / 32 = 11 is odd)."""
    return max(m, -(-v // m) * m)


def even(v: int) -> int:
    # Up to 2560 x 1440 runs untiled on the 80 GB GPU; 4K would need LTX's --tile path and a reply larger than 14 MB.
    return max(64, min(3840, v)) // 2 * 2


def handler(job):
    inp = job.get("input") or {}
    prompt = str(inp.get("prompt") or "").strip()
    if not prompt:
        return {"error": "No prompt"}
    # Without a guide video the clip comes from the first frame and prompt alone (DistilledPipeline).
    pose = inp.get("pose") if isinstance(inp.get("pose"), list) and inp.get("pose") else None
    pose_only = bool(pose and inp.get("pose_only"))
    use_guide = bool(inp.get("guide_video")) or pose_only
    fps = int(inp.get("fps") or 24)
    seconds = min(10.0, max(1.0, float(inp.get("seconds") or 5)))
    frames = max(9, round(seconds * fps / 8) * 8 + 1)
    out_w = even(int(inp.get("width") or 1280))
    out_h = even(int(inp.get("height") or 720))
    width, height = snap(out_w), snap(out_h)
    control_strength = CONTROL_STRENGTH
    if inp.get("guide_strength") is not None:
        control_strength = f"{min(1.0, max(0.1, float(inp['guide_strength']))):.2f}"
    seed = int(inp.get("seed") if inp.get("seed") is not None else random.randint(0, 2**31 - 1))

    models = ensure_models()
    with tempfile.TemporaryDirectory() as tmp:
        guide = os.path.join(tmp, "guide.mp4")
        control = os.path.join(tmp, "control.mp4")
        out = os.path.join(tmp, "out.mp4")
        if use_guide:
            src = None
            if not pose_only:
                Path(guide).write_bytes(base64.b64decode(inp["guide_video"]))
                src = guide
            control_video(src, control, width, height, fps, frames, pose)

        cmd = [
            sys.executable, "-m", "ltx_pipelines.ic_lora" if use_guide else "ltx_pipelines.distilled",
            "--transformer-path", models["transformer"],
            "--text-encoder-path", models["text_encoder"],
            "--video-vae-path", models["video_vae"],
            "--audio-vae-path", models["audio_vae"],
            "--spatial-upsampler-path", models["upsampler"],
        ]
        if use_guide:
            cmd += ["--lora", models["control_lora"], LORA_STRENGTH, "--video-conditioning", control, control_strength]
        cmd += [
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
            fit_image(base64.b64decode(inp["first_frame"]), first, width, height, out_w / out_h)
            strength = min(1.0, max(0.0, float(inp.get("first_frame_strength") or 0.9)))
            cmd += ["--image", first, "0", f"{strength:.2f}"]
        if inp.get("last_frame"):
            last = os.path.join(tmp, "last.png")
            fit_image(base64.b64decode(inp["last_frame"]), last, width, height, out_w / out_h)
            strength = min(1.0, max(0.0, float(inp.get("last_frame_strength") or 0.9)))
            cmd += ["--image", last, str(frames - 1), f"{strength:.2f}"]

        t = time.time()
        proc = subprocess.run(cmd, cwd="/opt/ltx2", capture_output=True, text=True)
        print(proc.stdout[-4000:], flush=True)
        if proc.returncode != 0 or not os.path.exists(out):
            err = clean_log(proc.stderr or "") or clean_log(proc.stdout or "")
            print(err[-6000:], flush=True)
            return {"error": f"LTX failed (exit {proc.returncode}): {key_error(err)}"}
        print(f"Generated {frames} frames at {width}x{height} in {time.time() - t:.0f}s", flush=True)
        final = out
        # RunPod returns at most about 20 MB per job, and base64 adds a third: keep the file under 14 MB.
        rate = max(2_000_000, min(16_000_000, int(14_000_000 * 8 / (frames / fps)) - 300_000))
        if (width, height) != (out_w, out_h):
            final = os.path.join(tmp, "final.mp4")
            scale = subprocess.run(
                ["ffmpeg", "-y", "-loglevel", "error", "-i", out, "-vf", f"scale={out_w}:{out_h}:flags=lanczos,setsar=1",
                 "-c:v", "libx264", "-crf", "14", "-maxrate", str(rate), "-bufsize", str(rate * 2), "-preset", "medium",
                 "-pix_fmt", "yuv420p", "-c:a", "copy", "-movflags", "+faststart", final],
                capture_output=True, text=True,
            )
            if scale.returncode != 0:
                return {"error": f"Scaling the clip to {out_w}x{out_h} failed: {scale.stderr[-600:]}"}
        data = Path(final).read_bytes()
        if len(data) > 14_500_000:
            return {"error": f"The clip came out too large to send back ({len(data) // 1_000_000} MB). Try 720p or a shorter shot."}
        return {"video": base64.b64encode(data).decode(), "seed": seed, "seconds": frames / fps}


if __name__ == "__main__":
    runpod.serverless.start({"handler": handler})
