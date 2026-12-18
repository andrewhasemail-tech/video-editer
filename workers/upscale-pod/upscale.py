"""
The two upscalers behind the worker, and the ffmpeg steps around them.

  seedvr2      ByteDance's SeedVR2 video restorer (one-step diffusion; best for live action). Run
               through the standalone CLI of numz/ComfyUI-SeedVR2_VideoUpscaler, pinned in start.sh,
               writing PNG frames that ffmpeg then encodes with the original sound.
  realesrgan   Real-ESRGAN (x2plus or x4plus, or the anime model with preset=anime), frame by frame
               on the GPU through spandrel, piped straight from one ffmpeg into another.
  anime        Real-ESRGAN's anime model.

The result fits the target box (3840x2160 for 4k, 2560x1440, 1920x1080; turned round for portrait
clips) and keeps the clip's shape, frame rate and sound.
"""

import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import urllib.request
from pathlib import Path

import demesh
import faces

ROOT = Path(os.environ.get("UPSCALE4K_ROOT", "/workspace/upscale4k"))
MODELS = ROOT / "models"
SEEDVR2_DIR = Path(os.environ.get("SEEDVR2_DIR", str(ROOT / "seedvr2")))
# 7B rather than 3B: the 3B model redraws small faces in motion (smeared features, warped eyes).
# It fits a 48 GB card with the offloading below, falling back to block swapping if needed.
SEEDVR2_MODEL = os.environ.get("SEEDVR2_MODEL", "seedvr2_ema_7b_fp16.safetensors")
SEEDVR2_BATCH = int(os.environ.get("SEEDVR2_BATCH", "9"))  # falls back to smaller batches on out of memory
SEEDVR2_TILE = int(os.environ.get("SEEDVR2_TILE", "1024"))
SEEDVR2_CHUNK = int(os.environ.get("SEEDVR2_CHUNK", "0"))  # frames per chunk, 0 = whole clip at once
SEEDVR2_EXTRA = os.environ.get("SEEDVR2_EXTRA", "")
# Share of the plain (lanczos) enlargement of the original mixed back into the AI result, 0 to 1.
# Generative upscalers invent texture and sometimes reshape faces; mixing some of the original
# back in keeps shapes true to the source while keeping most of the added sharpness.
FIDELITY = min(1.0, max(0.0, float(os.environ.get("UPSCALE4K_FIDELITY", "0.25"))))
# Face recovery (faces.py): small faces rebuilt from a close-up and blended back. Off by default:
# on 1I_take1 (faces 36 to 306 px) the close-ups came back closer to LTX's warped face than the
# whole-frame 7B pass did, so it made faces worse. Kept for experiments (UPSCALE4K_FACES=1, or
# faces=1 on a job).
FACES = os.environ.get("UPSCALE4K_FACES", "0") == "1"
MAX_FACES = 4
# The settings of the job being run: the defaults above, or a job's own (server.py, one job at a time).
JOB: dict = {}
# Mesh removal (demesh.py): filters out the fine regular pattern some generators lay over plants and
# ground before upscaling, where it is found. UPSCALE4K_DEMESH=0, or demesh=0 on a job, turns it off.
DEMESH = os.environ.get("UPSCALE4K_DEMESH", "1") != "0"
CROP_FACTOR_LIMIT = 6  # skip faces already bigger than a sixth of the frame's short side

BOXES = {"4k": (3840, 2160), "1440p": (2560, 1440), "1080p": (1920, 1080)}

ESRGAN = {
    "x2": ("RealESRGAN_x2plus.pth", "https://github.com/xinntao/Real-ESRGAN/releases/download/v0.2.1/RealESRGAN_x2plus.pth"),
    "x4": ("RealESRGAN_x4plus.pth", "https://github.com/xinntao/Real-ESRGAN/releases/download/v0.1.0/RealESRGAN_x4plus.pth"),
    "anime": (
        "RealESRGAN_x4plus_anime_6B.pth",
        "https://github.com/xinntao/Real-ESRGAN/releases/download/v0.2.2.4/RealESRGAN_x4plus_anime_6B.pth",
    ),
}


class Cancelled(Exception):
    pass


_gpu = None


def gpu_name() -> str:
    global _gpu
    if _gpu is None:
        try:
            out = subprocess.run(
                ["nvidia-smi", "--query-gpu=name,memory.total", "--format=csv,noheader"], capture_output=True, text=True, timeout=10
            ).stdout.strip()
            _gpu = out.splitlines()[0] if out else "no GPU"
        except Exception:
            _gpu = "no GPU"
    return _gpu


def warm_up() -> None:
    """Fetches the model files in the background after a start, so the first clip need not wait."""
    try:
        for key in ("x2", "x4", "anime"):
            esrgan_weights(key)
        if (SEEDVR2_DIR / "inference_cli.py").exists():
            from huggingface_hub import hf_hub_download

            dest = MODELS / "SEEDVR2"
            for name, repo in ((SEEDVR2_MODEL, seedvr2_repo(SEEDVR2_MODEL)), ("ema_vae_fp16.safetensors", "numz/SeedVR2_comfyUI")):
                if not (dest / name).exists():
                    print(f"Downloading {repo}/{name}", flush=True)
                    hf_hub_download(repo, name, local_dir=str(dest))
        print("Models ready", flush=True)
    except Exception as e:
        print(f"Warm-up could not fetch every model (it will try again on the first clip): {e}", flush=True)


def seedvr2_repo(name: str) -> str:
    try:
        sys.path.insert(0, str(SEEDVR2_DIR))
        from src.utils.model_registry import get_model_repo  # type: ignore

        return get_model_repo(name)
    except Exception:
        return "numz/SeedVR2_comfyUI"
    finally:
        if sys.path and sys.path[0] == str(SEEDVR2_DIR):
            sys.path.pop(0)


# ---------- probing and sizes ----------


def probe(src: Path) -> dict:
    r = subprocess.run(
        ["ffprobe", "-v", "error", "-print_format", "json", "-show_streams", "-show_format", str(src)], capture_output=True, text=True
    )
    if r.returncode != 0:
        raise RuntimeError(f"This file could not be read as a video: {r.stderr.strip()[-400:]}")
    info = json.loads(r.stdout)
    video = next((s for s in info.get("streams", []) if s.get("codec_type") == "video" and not s.get("disposition", {}).get("attached_pic")), None)
    if not video:
        raise RuntimeError("This file has no video")
    w, h = int(video["width"]), int(video["height"])
    rot = 0
    for sd in video.get("side_data_list", []) or []:
        if "rotation" in sd:
            rot = int(float(sd["rotation"]))
    rot = rot or int(float((video.get("tags") or {}).get("rotate", 0) or 0))
    if abs(rot) % 180 == 90:
        w, h = h, w  # ffmpeg turns the frames upright as it decodes
    fps_s = video.get("avg_frame_rate") or video.get("r_frame_rate") or "24/1"
    if fps_s in ("0/0", "0/1"):
        fps_s = video.get("r_frame_rate") or "24/1"
    num, _, den = fps_s.partition("/")
    fps = float(num) / float(den or 1)
    duration = float(video.get("duration") or info.get("format", {}).get("duration") or 0)
    frames = int(video.get("nb_frames") or 0) or max(1, round(duration * fps))
    audio = any(s.get("codec_type") == "audio" for s in info.get("streams", []))
    return {"width": w, "height": h, "fps": fps, "fps_str": fps_s, "frames": frames, "duration": duration, "audio": audio}


def target_size(w: int, h: int, target: str) -> tuple[int, int]:
    bw, bh = BOXES[target]
    if h > w:
        bw, bh = bh, bw
    scale = min(bw / w, bh / h)
    return max(2, round(w * scale / 2) * 2), max(2, round(h * scale / 2) * 2)


# ---------- encoding ----------

_nvenc: dict[str, bool] = {}


def has_encoder(name: str) -> bool:
    """NVENC is listed by ffmpeg even when the container cannot use it, so try a tiny encode."""
    if name not in _nvenc:
        r = subprocess.run(
            ["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=black:s=256x256:d=0.2", "-c:v", name, "-f", "null", "-"],
            capture_output=True,
            text=True,
        )
        _nvenc[name] = r.returncode == 0
    return _nvenc[name]


def encode_args(fmt: str) -> list[str]:
    if fmt == "mov-prores":
        return ["-c:v", "prores_ks", "-profile:v", "3", "-pix_fmt", "yuv422p10le", "-vendor", "apl0", "-c:a", "pcm_s16le"]
    if fmt == "mp4-h264":
        if has_encoder("h264_nvenc"):
            v = ["-c:v", "h264_nvenc", "-preset", "p6", "-rc", "vbr", "-cq", "17", "-b:v", "0", "-pix_fmt", "yuv420p"]
        else:
            v = ["-c:v", "libx264", "-preset", "medium", "-crf", "16", "-pix_fmt", "yuv420p"]
        return v + ["-c:a", "aac", "-b:a", "256k", "-movflags", "+faststart"]
    # mp4-hevc, 10-bit to avoid banding in skies and gradients
    if has_encoder("hevc_nvenc"):
        v = ["-c:v", "hevc_nvenc", "-preset", "p6", "-rc", "vbr", "-cq", "19", "-b:v", "0", "-pix_fmt", "p010le", "-profile:v", "main10"]
    else:
        v = ["-c:v", "libx265", "-preset", "fast", "-crf", "18", "-pix_fmt", "yuv420p10le", "-x265-params", "log-level=error"]
    return v + ["-tag:v", "hvc1", "-c:a", "aac", "-b:a", "256k", "-movflags", "+faststart"]


def run_logged(cmd: list[str], log, on_line=None, cancel=None) -> None:
    log.write("$ " + " ".join(cmd) + "\n")
    log.flush()
    p = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, bufsize=1, errors="replace")
    tail: list[str] = []
    for line in p.stdout:  # type: ignore[union-attr]
        log.write(line)
        log.flush()
        tail = (tail + [line.rstrip()])[-25:]
        if on_line:
            on_line(line)
        if cancel and cancel():
            p.kill()
            raise Cancelled()
    if p.wait() != 0:
        raise RuntimeError(f"{Path(cmd[0]).name} failed (exit {p.returncode}):\n" + "\n".join(t for t in tail if t.strip())[-1200:])


# ---------- the job ----------


def run(src: Path, out: Path, work: Path, engine: str, preset: str, target: str, fmt: str, progress, log, tile: int = 0, batch: int = 0,
        options: dict | None = None) -> None:
    """options may set "fidelity" (0 to 1), "faces" (bool), "demesh" (bool), "model" (a SeedVR2 model file), and for SeedVR2
    "input_noise" and "latent_noise" (0 to 1) and "pre_scale" (0.25 to 1, shrinks its input) for this job."""
    global JOB
    JOB = {"fidelity": FIDELITY, "faces": FACES, "demesh": DEMESH, "model": SEEDVR2_MODEL}
    JOB.update({k: v for k, v in (options or {}).items() if v is not None})
    info = probe(src)
    w, h = target_size(info["width"], info["height"], target)
    log.write(f"Input {info['width']}x{info['height']} {info['fps']:.3f} fps, {info['frames']} frames, audio={info['audio']}\n")
    log.write(f"Output {w}x{h} {fmt} with {engine} ({preset}) on {gpu_name()}\n")
    log.flush()
    work.mkdir(parents=True, exist_ok=True)
    if JOB.get("demesh"):
        progress(0, "checking for a mesh pattern")
        try:
            # Everything after this reads the cleaned clip, the share of the original mixed back in included.
            if demesh.clean_video(src, work / "clean.mp4", info["fps"], log):
                src = work / "clean.mp4"
        except Exception as e:  # a bonus step: never fail the job over it
            log.write(f"Mesh removal skipped: {e}\n")
            log.flush()
    if engine == "seedvr2":
        run_seedvr2(src, out, work, info, w, h, fmt, progress, log, tile=tile or SEEDVR2_TILE, batch=batch or SEEDVR2_BATCH)
    else:
        model = "anime" if engine == "anime" or preset == "anime" else ("x2" if max(w / info["width"], h / info["height"]) <= 2 else "x4")
        run_esrgan(src, out, info, w, h, fmt, model, progress, log)


def mux_frames(frames_glob: str, src: Path, out: Path, info: dict, w: int, h: int, fmt: str, progress, log) -> None:
    progress(0.95, "encoding")
    total = info["frames"]
    cmd = ["ffmpeg", "-y", "-v", "error", "-stats_period", "2", "-progress", "pipe:1", "-framerate", info["fps_str"],
           "-pattern_type", "glob", "-i", frames_glob, "-i", str(src), "-map", "0:v", "-map", "1:a?",
           "-vf", f"scale={w}:{h}:flags=lanczos,setsar=1"] + encode_args(fmt) + ["-r", info["fps_str"], str(out)]

    def on_line(line: str) -> None:
        m = re.match(r"frame=(\d+)", line)
        if m:
            progress(0.95 + 0.05 * min(1.0, int(m.group(1)) / max(1, total)), "encoding")

    run_logged(cmd, log, on_line)


def span(progress, lo: float, hi: float):
    """A progress callback that maps 0..1 onto lo..hi of the whole job."""
    return lambda f, stage: progress(lo + (hi - lo) * min(1.0, max(0.0, f)), stage)


class OutOfMemory(RuntimeError):
    pass


def seedvr2_plans(batch: int, total: int) -> list[tuple[int, int]]:
    """(batch, blocks to swap) to try in turn: the asked batch, then smaller ones, then with part of
    the model kept in system RAM. A 1080p to 4K job ran out of 48 GB at batch 21."""
    def fit(b: int) -> int:
        return max(1, min(b, (total - 1) // 4 * 4 + 1))  # 4n+1, no more than the clip has

    plans: list[tuple[int, int]] = []
    for b, swap in ((batch, 0), (9, 0), (5, 0), (5, 16), (5, 32)):
        plan = (fit(min(b, batch)), swap)
        if plan not in plans:
            plans.append(plan)
    return plans


def seedvr2_frames(cli: Path, src: Path, frames_dir: Path, info: dict, w: int, h: int, progress, log, tile: int, batch: int) -> list[Path]:
    """Runs SeedVR2 over `src` to w x h PNG frames in frames_dir, retrying with less GPU memory."""
    plans = seedvr2_plans(batch, info["frames"])
    for i, (b, swap) in enumerate(plans):
        shutil.rmtree(frames_dir, ignore_errors=True)
        frames_dir.mkdir(parents=True, exist_ok=True)
        try:
            seedvr2_once(cli, src, frames_dir, info, w, h, progress, log, tile, b, swap)
            break
        except OutOfMemory as e:
            if i == len(plans) - 1:
                raise RuntimeError("SeedVR2 ran out of GPU memory even with the smallest settings. Use Real-ESRGAN, or a GPU with more memory.\n" + str(e)[-600:])
            nb, ns = plans[i + 1]
            log.write(f"\n== Out of GPU memory at batch {b}{f', {swap} blocks swapped' if swap else ''}; trying batch {nb}{f' with {ns} blocks in system RAM' if ns else ''}\n")
            log.flush()
            progress(0.0, f"SeedVR2 needed less memory, trying again (batch {nb})")
    pngs = sorted(frames_dir.rglob("*.png"))
    if not pngs:
        raise RuntimeError("SeedVR2 finished but wrote no frames")
    return pngs


def run_seedvr2(src: Path, out: Path, work: Path, info: dict, w: int, h: int, fmt: str, progress, log, tile: int, batch: int) -> None:
    cli = SEEDVR2_DIR / "inference_cli.py"
    if not cli.exists():
        raise RuntimeError("SeedVR2 is not installed on this server (start.sh installs it)")

    # Faces first (quick): if there are any, the main pass gets a smaller share of the progress bar.
    tracks = find_faces(src, info, log) if JOB.get("faces", FACES) else []
    main_end = 0.7 if tracks else 0.9
    # A smaller input reads as a blurrier one, so SeedVR2 rebuilds more of the picture itself.
    # Only its own input shrinks: the share of the original mixed back in stays full size.
    sv_src = src
    scale = float(JOB.get("pre_scale") or 1)
    if 0.25 <= scale < 1:
        sv_src = work / "small.mp4"
        sw, sh = int(info["width"] * scale) // 2 * 2, int(info["height"] * scale) // 2 * 2
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", str(src), "-an", "-vf", f"scale={sw}:{sh}:flags=area", "-c:v", "libx264", "-crf", "6",
                        "-preset", "fast", "-pix_fmt", "yuv420p", str(sv_src)], check=True)
        log.write(f"SeedVR2 input shrunk to {sw}x{sh}\n")
    pngs = seedvr2_frames(cli, sv_src, work / "frames", info, w, h, span(progress, 0, main_end), log, tile, batch)

    closeups: list[list[Path]] = []
    for k, t in enumerate(tracks):
        lo = main_end + (0.9 - main_end) * k / len(tracks)
        hi = main_end + (0.9 - main_end) * (k + 1) / len(tracks)
        stage = f"face {k + 1} of {len(tracks)}"
        clip = work / f"face{k}.mp4"
        faces.write_crop_video(src, info, t, clip)
        cinfo = dict(info, width=faces.CROP_IN, height=faces.CROP_IN, frames=len(t.cx))
        log.write(f"== Face {k + 1}: frames {t.start}-{t.end - 1}, {t.size.min():.0f} to {t.size.max():.0f} px\n")
        cp = seedvr2_frames(cli, clip, work / f"face{k}", cinfo, faces.CROP_OUT, faces.CROP_OUT,
                            lambda f, s, lo=lo, hi=hi, stage=stage: progress(lo + (hi - lo) * f, f"rebuilding {stage}"), log, faces.CROP_OUT, batch)
        closeups.append(cp)

    finish_frames(pngs, src, info, w, h, tracks, closeups, progress, log)
    mux_frames(str(pngs[0].parent / "*.png"), src, out, info, w, h, fmt, progress, log)


def find_faces(src: Path, info: dict, log) -> list:
    try:
        dets = faces.detect(src, info["width"], info["height"], MODELS)
        tracks = faces.build_tracks(dets)
    except Exception as e:  # face recovery is a bonus: never fail the job over it
        log.write(f"Face detection skipped: {e}\n")
        return []
    # Faces filling much of the frame need no close-up; SeedVR2 sees them well already.
    tracks = [t for t in tracks if t.size.min() * CROP_FACTOR_LIMIT < min(info["width"], info["height"])][:MAX_FACES]
    log.write(f"Faces to rebuild: {len(tracks)}\n")
    log.flush()
    return tracks


def finish_frames(pngs: list[Path], src: Path, info: dict, w: int, h: int, tracks: list, closeups: list[list[Path]], progress, log) -> None:
    """Rewrites the upscaled PNG frames in place: mixes the job's fidelity share of the plain
    enlargement of the source in, then blends each rebuilt face over the frame."""
    import cv2

    fidelity = float(JOB.get("fidelity", FIDELITY))

    if fidelity <= 0 and not tracks:
        return
    log.write(f"Mixing {fidelity:.0%} of the original back in; {len(tracks)} rebuilt faces\n")
    log.flush()
    sx, sy = w / info["width"], h / info["height"]
    total = len(pngs)
    for n, frame_src in enumerate(faces.read_frames(src, info["width"], info["height"])):
        if n >= total:
            break
        img = cv2.imread(str(pngs[n]), cv2.IMREAD_COLOR)
        if img.shape[1] != w or img.shape[0] != h:
            img = cv2.resize(img, (w, h), interpolation=cv2.INTER_LANCZOS4)
        if fidelity > 0:
            plain = cv2.resize(frame_src, (w, h), interpolation=cv2.INTER_LANCZOS4)
            img = cv2.addWeighted(img, 1 - fidelity, plain, fidelity, 0)
        for t, cp in zip(tracks, closeups):
            i = n - t.start
            if 0 <= i < len(t.cx) and i < len(cp):
                faces.paste(img, cv2.imread(str(cp[i]), cv2.IMREAD_COLOR), t, i, sx, sy)
        cv2.imwrite(str(pngs[n]), img, [cv2.IMWRITE_PNG_COMPRESSION, 1])
        if n % 10 == 0:
            progress(0.9 + 0.05 * n / total, "blending faces" if tracks else "mixing in the original")


def seedvr2_once(cli: Path, src: Path, frames_dir: Path, info: dict, w: int, h: int, progress, log, tile: int, batch: int, swap: int) -> None:
    total = info["frames"]
    cmd = [
        sys.executable, str(cli), str(src),
        "--output", str(frames_dir), "--output_format", "png",
        "--model_dir", str(MODELS / "SEEDVR2"),
        "--dit_model", JOB.get("model", SEEDVR2_MODEL),
        "--resolution", str(min(w, h)), "--max_resolution", str(max(w, h)),
        "--batch_size", str(batch),
        "--color_correction", "lab",
        # Each model waits in system RAM while the other works, so the GPU holds one at a time.
        "--dit_offload_device", "cpu", "--vae_offload_device", "cpu",
        "--vae_encode_tiled", "--vae_decode_tiled",
        "--vae_encode_tile_size", str(tile), "--vae_decode_tile_size", str(tile),
        "--vae_encode_tile_overlap", str(max(64, tile // 8)), "--vae_decode_tile_overlap", str(max(64, tile // 8)),
    ]
    if swap:
        cmd += ["--blocks_to_swap", str(swap), "--swap_io_components"]
    if SEEDVR2_CHUNK > 0:
        cmd += ["--chunk_size", str(SEEDVR2_CHUNK), "--temporal_overlap", "4"]
    # Noise makes SeedVR2 redraw texture instead of keeping the input's smooth areas smooth.
    if float(JOB.get("input_noise") or 0) > 0:
        cmd += ["--input_noise_scale", str(float(JOB["input_noise"]))]
    if float(JOB.get("latent_noise") or 0) > 0:
        cmd += ["--latent_noise_scale", str(float(JOB["latent_noise"]))]
    if SEEDVR2_EXTRA:
        cmd += SEEDVR2_EXTRA.split()
    progress(0.01, "loading SeedVR2")
    done = {"stop": False}

    def count_frames() -> None:
        # The CLI writes one PNG per finished frame, which is the most honest progress there is.
        while not done["stop"]:
            n = sum(1 for _ in frames_dir.rglob("*.png"))
            if n:
                try:
                    progress(0.05 + 0.85 * min(1.0, n / max(1, total)), f"upscaling with SeedVR2 ({n}/{total} frames)")
                except Cancelled:
                    return
            time.sleep(3)

    stages = {"Encoding batch": "SeedVR2: reading frames", "Upscaling batch": "SeedVR2: upscaling", "Decoding batch": "SeedVR2: writing frames"}
    last_stage = {"s": ""}

    def on_line(line: str) -> None:
        for key, label in stages.items():
            if key in line:
                m = re.search(r"(\d+)/(\d+)", line)
                s = f"{label} {m.group(0)}" if m else label
                if s != last_stage["s"] and not any(frames_dir.rglob("*.png")):
                    last_stage["s"] = s
                    progress(0.03, s)

    t = threading.Thread(target=count_frames, daemon=True)
    t.start()
    oom = False
    try:
        env = dict(os.environ, PYTHONUNBUFFERED="1", PYTORCH_CUDA_ALLOC_CONF="expandable_segments:True")
        log.write("$ " + " ".join(cmd) + "\n")
        log.flush()
        p = subprocess.Popen(cmd, cwd=str(SEEDVR2_DIR), stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, bufsize=1, errors="replace", env=env)
        tail: list[str] = []
        for line in p.stdout:  # type: ignore[union-attr]
            log.write(line)
            log.flush()
            tail = (tail + [line.rstrip()])[-30:]
            low = line.lower()
            if "out of memory" in low or "outofmemoryerror" in low:
                oom = True
            try:
                on_line(line)
            except Cancelled:
                p.kill()
                raise
        code = p.wait()
        text = "\n".join(tail)
        if oom:
            # The CLI can log the error and still exit 0 with no frames written.
            if code != 0 or not any(frames_dir.rglob("*.png")):
                raise OutOfMemory(text[-800:])
        if code != 0:
            raise RuntimeError(f"SeedVR2 failed (exit {code}):\n" + text[-1200:])
    finally:
        done["stop"] = True
        t.join(timeout=5)
    n = sum(1 for _ in frames_dir.rglob("*.png"))
    if n < total * 0.95:
        raise OutOfMemory(f"SeedVR2 wrote only {n} of {total} frames") if oom else RuntimeError(f"SeedVR2 wrote only {n} of {total} frames")


def esrgan_weights(key: str) -> Path:
    name, url = ESRGAN[key]
    path = MODELS / "ESRGAN" / name
    if not path.exists():
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix(".part")
        print(f"Downloading {name}", flush=True)
        with urllib.request.urlopen(url, timeout=120) as r, open(tmp, "wb") as f:
            shutil.copyfileobj(r, f)
        os.replace(tmp, path)
    return path


_esrgan_cache: dict = {}


def load_esrgan(key: str):
    import torch
    from spandrel import ModelLoader

    if key not in _esrgan_cache:
        _esrgan_cache.clear()
        model = ModelLoader().load_from_file(str(esrgan_weights(key)))
        dev = "cuda" if torch.cuda.is_available() else "cpu"
        model = model.to(dev).eval()
        if dev == "cuda" and model.supports_half:
            model = model.half()
        _esrgan_cache[key] = model
    return _esrgan_cache[key]


def upscale_tiled(model, x, tile: int, pad: int = 16):
    """Upscales x (1,3,H,W) in overlapping tiles so 1080p and larger inputs fit in GPU memory."""
    import torch

    _, _, H, W = x.shape
    s = model.scale
    if H <= tile and W <= tile:
        return model.model(x)
    out = torch.empty((1, 3, H * s, W * s), dtype=x.dtype, device=x.device)
    for y0 in range(0, H, tile):
        for x0 in range(0, W, tile):
            y1, x1 = min(H, y0 + tile), min(W, x0 + tile)
            py0, px0, py1, px1 = max(0, y0 - pad), max(0, x0 - pad), min(H, y1 + pad), min(W, x1 + pad)
            r = model.model(x[:, :, py0:py1, px0:px1])
            out[:, :, y0 * s : y1 * s, x0 * s : x1 * s] = r[:, :, (y0 - py0) * s : (y0 - py0 + y1 - y0) * s, (x0 - px0) * s : (x0 - px0 + x1 - x0) * s]
    return out


def run_esrgan(src: Path, out: Path, info: dict, w: int, h: int, fmt: str, key: str, progress, log) -> None:
    import numpy as np
    import torch
    import torch.nn.functional as F

    progress(0.01, "loading Real-ESRGAN")
    model = load_esrgan(key)
    dev = next(model.model.parameters()).device
    dtype = next(model.model.parameters()).dtype
    tile = int(os.environ.get("ESRGAN_TILE", "512" if key != "x2" else "768"))
    iw, ih = info["width"], info["height"]
    total = info["frames"]
    log.write(f"Real-ESRGAN {key} (x{model.scale}) on {dev}, tile {tile}\n")
    log.flush()

    dec = subprocess.Popen(
        ["ffmpeg", "-v", "error", "-i", str(src), "-map", "0:v:0", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
        stdout=subprocess.PIPE, stderr=subprocess.PIPE,
    )
    enc_cmd = ["ffmpeg", "-y", "-v", "error", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{w}x{h}", "-framerate", info["fps_str"],
               "-i", "-", "-i", str(src), "-map", "0:v", "-map", "1:a?"] + encode_args(fmt) + [str(out)]
    log.write("$ " + " ".join(enc_cmd) + "\n")
    log.flush()
    enc = subprocess.Popen(enc_cmd, stdin=subprocess.PIPE, stderr=subprocess.PIPE)
    frame_bytes = iw * ih * 3
    n = 0
    t0 = time.time()
    try:
        with torch.inference_mode():
            while True:
                buf = dec.stdout.read(frame_bytes)  # type: ignore[union-attr]
                if len(buf) < frame_bytes:
                    break
                x = torch.from_numpy(np.frombuffer(buf, np.uint8).reshape(ih, iw, 3).copy()).to(dev)
                x = x.permute(2, 0, 1).unsqueeze(0).to(dtype) / 255.0
                y = upscale_tiled(model, x, tile)
                if (y.shape[3], y.shape[2]) != (w, h):
                    y = F.interpolate(y.float(), size=(h, w), mode="bicubic", antialias=True, align_corners=False)
                fidelity = float(JOB.get("fidelity", FIDELITY))
                if fidelity > 0 and key != "anime":
                    plain = F.interpolate(x.float(), size=(h, w), mode="bicubic", align_corners=False)
                    y = y.float() * (1 - fidelity) + plain * fidelity
                y = (y.clamp(0, 1) * 255.0).round().to(torch.uint8)[0].permute(1, 2, 0).contiguous().cpu().numpy()
                enc.stdin.write(y.tobytes())  # type: ignore[union-attr]
                n += 1
                if n % 5 == 0 or n == total:
                    fps = n / max(0.01, time.time() - t0)
                    progress(0.02 + 0.96 * min(1.0, n / max(1, total)), f"upscaling with Real-ESRGAN ({n}/{total} frames, {fps:.1f} fps)")
    except BrokenPipeError:
        pass
    except BaseException:
        dec.kill()
        enc.kill()
        raise
    finally:
        try:
            enc.stdin.close()  # type: ignore[union-attr]
        except Exception:
            pass
    dec.wait()
    enc_err = enc.stderr.read().decode(errors="replace") if enc.stderr else ""  # type: ignore[union-attr]
    dec_err = dec.stderr.read().decode(errors="replace") if dec.stderr else ""  # type: ignore[union-attr]
    log.write(dec_err + enc_err)
    if enc.wait() != 0:
        raise RuntimeError(f"Encoding failed: {enc_err.strip()[-800:]}")
    if n == 0:
        raise RuntimeError(f"No frames could be read from the video: {dec_err.strip()[-600:]}")
    log.write(f"Upscaled {n} frames in {time.time() - t0:.0f}s\n")
