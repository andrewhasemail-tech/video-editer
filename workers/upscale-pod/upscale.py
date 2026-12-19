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

import anchor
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
# Rebuild detail (rebuild=1 on a job, or UPSCALE4K_REBUILD=1): see run(). In the tree test on a Seedance
# forest clip a half-size input gave real fern leaves and bark where the full-size input stayed painted.
REBUILD = os.environ.get("UPSCALE4K_REBUILD", "0") == "1"
REBUILD_SCALE = 0.5
KEEP_FACE_FULL, KEEP_FACE_NONE = 100.0, 160.0  # face size in source px: kept faithful below, left to the rebuild above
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
        if JOB.get("cq"):
            # A fixed quantiser: "vbr -cq" turned out to give the same file size at 15 as at 19, so it was not the
            # quality setting that decided the bitrate, and fine texture (skin pores, needles) was being smoothed away.
            v = ["-c:v", "hevc_nvenc", "-preset", "p6", "-rc", "constqp", "-qp", str(int(JOB["cq"])), "-pix_fmt", "p010le", "-profile:v", "main10"]
        else:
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
    "input_noise" and "latent_noise" (0 to 1) and "pre_scale" (0.25 to 1, shrinks its input) for this job, "rebuild" (bool), "bg_fidelity" (0 to 1, the share of the
    original kept outside small faces in rebuild mode) "sensor" (0 to 2, camera noise added at the end), "steady" (0 to 0.95, how much
    redrawn fine detail is carried along the motion from the frame before) and "overlap" (frames shared by neighbouring SeedVR2 batches)."""
    global JOB
    JOB = {"fidelity": FIDELITY, "faces": FACES, "demesh": DEMESH, "rebuild": REBUILD, "model": SEEDVR2_MODEL}
    JOB.update({k: v for k, v in (options or {}).items() if v is not None})
    if JOB.get("rebuild"):
        # "Rebuild detail": SeedVR2 gets a half-size input, which it reads as blurry and redraws with real
        # texture (leaves, bark, ground), and none of the original is mixed back in. Small faces
        # cannot take that, so they are upscaled separately the faithful way (keep_faces).
        JOB.setdefault("pre_scale", REBUILD_SCALE)
        JOB["face_fidelity"] = float(JOB["fidelity"])
        JOB["fidelity"] = float(JOB.get("bg_fidelity") or 0)
    work.mkdir(parents=True, exist_ok=True)
    src, refs = take_refs(src, work, log)
    for name in ("first", "last"):  # pictures sent ahead of the job (POST /refs) win over attached ones
        sent = JOB.get(f"ref_{name}")
        if sent and Path(sent).exists():
            refs[name] = Path(sent)
    if refs:
        log.write(f"Frame pictures for this job: {', '.join(sorted(refs))}\n")
        # Where the pictures do not reach, the upscaler's own detail still shimmers: steady it.
        JOB.setdefault("steady", 0.75)
    JOB["_refs"] = refs
    JOB["_work"] = work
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


def take_refs(src: Path, work: Path, log) -> tuple[Path, dict]:
    """A clip can carry the shot's first and last frame pictures as attached pictures named
    ref_first.* and ref_last.* (Matroska attachments). Returns the clip without them, and the pictures' paths."""
    r = subprocess.run(["ffprobe", "-v", "error", "-print_format", "json", "-show_streams", str(src)], capture_output=True, text=True)
    refs = {}
    try:
        streams = json.loads(r.stdout).get("streams", [])
    except ValueError:
        return src, refs
    for s in streams:
        name = str((s.get("tags") or {}).get("filename", "")).lower()
        for key in ("first", "last"):
            if name.startswith(f"ref_{key}.") and key not in refs:
                dest = work / f"ref_{key}{Path(name).suffix or '.jpg'}"
                x = subprocess.run(["ffmpeg", "-y", "-v", "error", "-i", str(src), "-map", f"0:{s['index']}", "-c", "copy", "-frames:v", "1", "-f", "image2", str(dest)],
                                   capture_output=True, text=True)
                if x.returncode == 0 and dest.exists():
                    refs[key] = dest
    if not refs:
        return src, refs
    plain = work / "plain.mkv"
    x = subprocess.run(["ffmpeg", "-y", "-v", "error", "-i", str(src), "-map", "0:v:0", "-map", "0:a?", "-c", "copy", str(plain)], capture_output=True, text=True)
    if x.returncode != 0:
        log.write(f"The attached pictures could not be separated from the clip: {x.stderr.strip()[-200:]}\n")
        return src, {}
    log.write(f"Frame pictures sent with the clip: {', '.join(sorted(refs))}\n")
    return plain, refs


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

    keeps = []
    if JOB.get("rebuild"):
        for k, (t, side) in enumerate(keep_faces(src, info, log)):
            clip = work / f"keep{k}.mp4"
            write_native_crop(src, info, t, side, clip)
            cinfo = dict(info, width=side, height=side, frames=len(t.cx))
            out_side = int(round(side * w / info["width"]))
            log.write(f"== Small face {k + 1}: frames {t.start}-{t.end - 1}, {t.size.min():.0f} to {t.size.max():.0f} px, kept faithful in a {side} px window\n")
            kp = seedvr2_frames(cli, clip, work / f"keep{k}", cinfo, out_side, out_side,
                                lambda f, st: progress(main_end, "keeping small faces"), log, tile, batch)
            keeps.append((t, side, clip, kp))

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

    finish_frames(pngs, src, info, w, h, tracks, closeups, progress, log, keeps)
    mux_frames(str(pngs[0].parent / "*.png"), src, out, info, w, h, fmt, progress, log)


def keep_faces(src: Path, info: dict, log) -> list:
    """Tracks of faces small enough to need protecting from a rebuild, each with the side (source px)
    of the square window round it that is upscaled the faithful way. The detector runs at a low
    score, because a face of 10 px scores low, and each track is carried to the ends of the clip
    for up to a second, where the face is usually just too small to detect."""
    import numpy as np

    old = faces.MIN_SCORE
    try:
        faces.MIN_SCORE = 0.4
        tracks = faces.build_tracks(faces.detect(src, info["width"], info["height"], MODELS))
    except Exception as e:  # a bonus step: never fail the job over it
        log.write(f"Small-face protection skipped: {e}\n")
        return []
    finally:
        faces.MIN_SCORE = old
    # At a low score the detector flickers and one face can come back as several overlapping
    # tracks: keep the longest and drop any that mostly shadow one already kept.
    kept: list = []
    for t in sorted(tracks, key=lambda t: -len(t.cx)):
        def shadows(k) -> bool:
            a, b = max(t.start, k.start), min(t.end, k.end)
            if b - a < 0.6 * len(t.cx):
                return False
            d = np.hypot(t.cx[a - t.start : b - t.start] - k.cx[a - k.start : b - k.start], t.cy[a - t.start : b - t.start] - k.cy[a - k.start : b - k.start])
            return float(np.median(d)) < float(np.median(k.size[a - k.start : b - k.start]))
        if not any(shadows(k) for k in kept):
            kept.append(t)
    out = []
    for t in kept:
        if t.size.min() >= KEEP_FACE_NONE:
            continue
        idx = np.nonzero(t.size < KEEP_FACE_NONE)[0]  # only the stretch where the face is small
        t = faces.Track(t.start + int(idx[0]), *(a[idx[0] : idx[-1] + 1] for a in (t.cx, t.cy, t.size)))
        pre = min(t.start, 24) if t.size[0] < KEEP_FACE_FULL else 0
        post = min(info["frames"] - t.end, 24) if t.size[-1] < KEEP_FACE_FULL else 0
        t = faces.Track(t.start - pre, *(np.concatenate([np.full(pre, a[0]), a, np.full(post, a[-1])]) for a in (t.cx, t.cy, t.size)))
        small = t.size[t.size < KEEP_FACE_NONE]
        side = int(min(480, max(320, 3 * small.max())) // 16 * 16)
        out.append((t, side))
    log.write(f"Small faces kept faithful: {len(out)}\n")
    log.flush()
    return out[:MAX_FACES]


def write_native_crop(src: Path, info: dict, track, side: int, dest: Path) -> None:
    """The window round a tracked face as a video at its own size (no enlargement), nearly lossless."""
    enc = subprocess.Popen(["ffmpeg", "-y", "-v", "error", "-f", "rawvideo", "-pix_fmt", "bgr24", "-s", f"{side}x{side}",
                            "-framerate", info["fps_str"], "-i", "-", "-c:v", "libx264", "-preset", "veryfast", "-crf", "6",
                            "-pix_fmt", "yuv444p", str(dest)], stdin=subprocess.PIPE)
    try:
        for f, frame in enumerate(faces.read_frames(src, info["width"], info["height"])):
            if f < track.start:
                continue
            if f >= track.end:
                break
            i = f - track.start
            enc.stdin.write(faces._crop(frame, track.cx[i], track.cy[i], side, side).tobytes())
    finally:
        enc.stdin.close()
    if enc.wait() != 0:
        raise RuntimeError("Could not write the small-face window video")


def paste_keep(img, frame_src, keep, n: int, sx: float, sy: float) -> None:
    """Blends a faithfully upscaled small-face window over the rebuilt frame, in place."""
    import cv2
    import numpy as np

    t, side, _, pngs = keep
    i = n - t.start
    if not (0 <= i < len(t.cx)) or i >= len(pngs):
        return
    size = float(t.size[i])
    weight = float(np.clip((KEEP_FACE_NONE - size) / (KEEP_FACE_NONE - KEEP_FACE_FULL), 0, 1))
    if weight <= 0:
        return
    m = int(round(side * sx))
    up = cv2.imread(str(pngs[i]), cv2.IMREAD_COLOR)
    if up.shape[0] != m:
        up = cv2.resize(up, (m, m), interpolation=cv2.INTER_LANCZOS4)
    fid = float(JOB.get("face_fidelity", FIDELITY))
    if fid > 0:
        plain = cv2.resize(faces._crop(frame_src, t.cx[i], t.cy[i], side, side), (m, m), interpolation=cv2.INTER_LANCZOS4)
        up = cv2.addWeighted(up, 1 - fid, plain, fid, 0)
    # Solid over the head (1.3 face sizes out, at least 36 px so a tiny face's whole head is covered),
    # gone by 2.2 face sizes (at least 64 px) or the window's edge.
    yy, xx = np.mgrid[0:m, 0:m].astype(np.float32)
    r = np.hypot(xx - m / 2, yy - m / 2) / sx
    r1 = min(max(2.2 * size, 64.0), side / 2 - 4)
    r0 = min(max(1.3 * size, 36.0), r1 - 4)
    a = np.clip((r1 - r) / (r1 - r0), 0, 1)
    a = (a * a * (3 - 2 * a) * weight)[..., None]
    x0, y0 = int(round(t.cx[i] * sx - m / 2)), int(round(t.cy[i] * sy - m / 2))
    H, W = img.shape[:2]
    ax0, ay0, ax1, ay1 = max(0, x0), max(0, y0), min(W, x0 + m), min(H, y0 + m)
    if ax1 <= ax0 or ay1 <= ay0:
        return
    sl = (slice(ay0 - y0, ay1 - y0), slice(ax0 - x0, ax1 - x0))
    dst = img[ay0:ay1, ax0:ax1].astype(np.float32)
    img[ay0:ay1, ax0:ax1] = np.clip(dst * (1 - a[sl]) + up[sl].astype(np.float32) * a[sl], 0, 255).astype(np.uint8)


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


def sensor_noise(img, strength: float, n: int):
    """Fine noise as a camera sensor makes it: new every frame, a pixel or two across, mostly in
    brightness with a little colour at half size, stronger in shadows and midtones than in highlights.
    It breaks up the flat, painted patches an upscaler leaves. strength 1 is about ISO 800 footage."""
    import cv2
    import numpy as np

    h, w = img.shape[:2]
    rng = np.random.default_rng(1000 + n)
    luma = cv2.GaussianBlur(rng.standard_normal((h, w), dtype=np.float32), (0, 0), 0.8) * 2.2
    chroma = cv2.resize(rng.standard_normal((h // 2, w // 2, 3), dtype=np.float32), (w, h), interpolation=cv2.INTER_LINEAR)
    f = img.astype(np.float32)
    level = cv2.cvtColor(f, cv2.COLOR_BGR2GRAY) / 255.0
    gain = (0.45 + 0.75 * np.sqrt(np.clip(level, 0, 1)) * (1.15 - level))[..., None]  # low in blacks, peak in midtones, less in highlights
    f += strength * 255 * gain * (0.020 * luma[..., None] + 0.006 * chroma)
    return np.clip(f + 0.5, 0, 255).astype(np.uint8)


class Steadier:
    """Keeps redrawn fine detail in place from frame to frame. A generative upscale invents texture
    afresh in every batch of frames, which shows as shimmer. This follows the motion in the source
    (optical flow at source size), carries the previous output's fine detail along it, and mixes
    `amount` of that into the current frame wherever the source says the picture really is the same
    spot (not newly uncovered, not a cut). Colour and large shapes always come from the current frame."""

    def __init__(self, amount: float):
        import cv2

        self.amount = min(0.95, max(0.0, amount))
        self.dis = cv2.DISOpticalFlow_create(cv2.DISOPTICAL_FLOW_PRESET_MEDIUM)
        self.prev_gray = None
        self.prev_out = None

    def __call__(self, img, frame_src):
        import cv2
        import numpy as np

        gray = cv2.cvtColor(frame_src, cv2.COLOR_BGR2GRAY)
        out = img
        if self.prev_gray is not None and self.prev_gray.shape == gray.shape and self.prev_out.shape == img.shape:
            h, w = gray.shape
            H, W = img.shape[:2]
            flow = self.dis.calc(gray, self.prev_gray, None)  # for each pixel now, where it was a frame ago
            gx, gy = np.meshgrid(np.arange(w, dtype=np.float32), np.arange(h, dtype=np.float32))
            back = cv2.remap(self.prev_gray, gx + flow[..., 0], gy + flow[..., 1], cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)
            err = cv2.GaussianBlur(cv2.absdiff(back, gray).astype(np.float32), (0, 0), 2)
            same = np.clip(1 - (err - 4) / 8, 0, 1)
            if float(same.mean()) > 0.2:  # under that it is a cut or a whip pan: start again
                big = cv2.resize(flow, (W, H), interpolation=cv2.INTER_LINEAR)
                big[..., 0] *= W / w
                big[..., 1] *= H / h
                gx, gy = np.meshgrid(np.arange(W, dtype=np.float32), np.arange(H, dtype=np.float32))
                carried = cv2.remap(self.prev_out, gx + big[..., 0], gy + big[..., 1], cv2.INTER_CUBIC, borderMode=cv2.BORDER_REPLICATE).astype(np.float32)
                cur = img.astype(np.float32)
                d_prev = carried - cv2.GaussianBlur(carried, (0, 0), 6)
                d_cur = cur - cv2.GaussianBlur(cur, (0, 0), 6)
                a = (self.amount * cv2.resize(same, (W, H), interpolation=cv2.INTER_LINEAR))[..., None]
                out = np.clip(cur + a * (d_prev - d_cur) + 0.5, 0, 255).astype(np.uint8)
        self.prev_gray, self.prev_out = gray, out
        return out


class NoAddedBlur:
    """A generative upscale can come back blurrier than its source on a fast-moving person: it reads
    their motion as blur and smooths the face and hair, and leaves a soft halo round them. On and
    round each person, wherever the upscaled frame holds less detail than the source frame did, the
    plain enlargement of the source is put back. The rest of the frame is not touched."""

    def __init__(self, log):
        self.model = anchor.people_model(log)
        self.prev = None
        if self.model is not None:
            log.write("People are kept at least as sharp as the source (no added blur)\n")

    @staticmethod
    def _energy(img):
        import cv2
        import numpy as np

        g = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY).astype(np.float32)
        return cv2.GaussianBlur(np.abs(g - cv2.GaussianBlur(g, (0, 0), 1.5)), (0, 0), 4)

    def __call__(self, img, frame_src):
        import cv2
        import numpy as np

        if self.model is None:
            return img
        a = anchor.person_mask(self.model, frame_src).astype(np.float32) / 255
        area = float((a > 0.5).sum())
        if area < 50:
            self.prev = None
            return img
        h, w = frame_src.shape[:2]
        H, W = img.shape[:2]
        k = W / w  # sizes below are in source px at 1280 wide
        s = w / 1280
        small = cv2.resize(img, (w, h), interpolation=cv2.INTER_AREA)
        m = np.clip((self._energy(frame_src) / np.maximum(self._energy(small), 0.4) - 0.95) / 0.25, 0, 1)
        r = int(max(4 * s, 0.22 * area**0.5))
        zone = cv2.GaussianBlur(cv2.dilate((a > 0.3).astype(np.float32), cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (2 * r + 1, 2 * r + 1))), (0, 0), r / 2)
        m = cv2.GaussianBlur(m * zone, (0, 0), 1.5 * s)
        if self.prev is not None and self.prev.shape == m.shape:
            m = 0.6 * m + 0.4 * self.prev
        self.prev = m
        if float(m.max()) < 0.02:
            return img
        plain = cv2.resize(frame_src, (W, H), interpolation=cv2.INTER_LANCZOS4).astype(np.float32)
        M = cv2.resize(m, (W, H), interpolation=cv2.INTER_LINEAR)[..., None]
        return np.clip(img * (1 - M) + plain * M + 0.5, 0, 255).astype(np.uint8)


def finish_frames(pngs: list[Path], src: Path, info: dict, w: int, h: int, tracks: list, closeups: list[list[Path]], progress, log, keeps=()) -> None:
    """Rewrites the upscaled PNG frames in place: mixes the job's fidelity share of the plain
    enlargement of the source in, then blends each rebuilt face over the frame."""
    import cv2

    fidelity = float(JOB.get("fidelity", FIDELITY))
    sensor = float(JOB.get("sensor") or 0)

    steady = float(JOB.get("steady") or 0)
    refs = JOB.get("_refs") or {}
    guard_on = str(JOB.get("guard", os.environ.get("UPSCALE4K_GUARD", "1"))) not in ("0", "False", "false")
    if fidelity <= 0 and not tracks and not keeps and sensor <= 0 and steady <= 0 and not refs and not guard_on:
        return
    anchors = None
    if refs:
        progress(0.9, "following the motion from the frame pictures")
        try:
            anchors = anchor.prepare(faces.read_frames(src, info["width"], info["height"]), info["frames"], info["width"], info["height"], refs, JOB["_work"], log)
        except Exception as e:  # a bonus step: never fail the job over it
            log.write(f"Frame pictures not used: {e}\n")
    photo = float(JOB.get("photo_detail", 1) or 0)
    steadier = Steadier(steady) if steady > 0 else None
    guard = None
    if guard_on:
        try:
            guard = NoAddedBlur(log)
        except Exception as e:  # a bonus step: never fail the job over it
            log.write(f"No-added-blur step skipped: {e}\n")
    if steadier:
        log.write(f"Steadying redrawn detail along the motion, amount {steadier.amount:.2f}\n")
    if sensor > 0:
        log.write(f"Adding camera sensor noise at strength {sensor:.2f}\n")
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
        if steadier:
            img = steadier(img, frame_src)
        if guard:
            img = guard(img, frame_src)
        for t, cp in zip(tracks, closeups):
            i = n - t.start
            if 0 <= i < len(t.cx) and i < len(cp):
                faces.paste(img, cv2.imread(str(cp[i]), cv2.IMREAD_COLOR), t, i, sx, sy)
        for keep in keeps:
            paste_keep(img, frame_src, keep, n, sx, sy)
        # After the face windows, so the ground around a small face gets the picture's detail too;
        # the face itself has moved since the picture, so it does not match and is left alone.
        if anchors and photo > 0:
            img = anchors.apply(img, n, photo, float(JOB.get("photo_sigma") or anchor.DETAIL_SIGMA))
        if sensor > 0:
            img = sensor_noise(img, sensor, n)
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
    overlap = int(JOB.get("overlap") or 0)
    if SEEDVR2_CHUNK > 0:
        cmd += ["--chunk_size", str(SEEDVR2_CHUNK), "--temporal_overlap", str(overlap or 4)]
    elif overlap > 0:
        cmd += ["--temporal_overlap", str(overlap), "--uniform_batch_size"]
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
