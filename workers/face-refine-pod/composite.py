"""Puts a fixed window back into the big clip it was cut from (see window.py).

  python composite.py <source video> <fixed frames dir (out_*.png)> <plan json> <result.mp4>

Frames plan.start to plan.end get the fixed window, feathered at its edges so no seam shows, and
faded back to the source over the last FADE frames of the stretch (not when the stretch stops at a
cut, plan.hard_end). Everything else is the source,
untouched. The result is HEVC 10-bit like the upscaler's (NVENC when the GPU has it), with the
source's audio.
"""

import json
import subprocess
import sys
from pathlib import Path

import cv2
import numpy as np

FADE = 6
EDGE = 40  # px of the window's rim left to the source, then a soft ramp


def encoder() -> list[str]:
    r = subprocess.run(["ffmpeg", "-hide_banner", "-encoders"], capture_output=True, text=True)
    if "hevc_nvenc" in r.stdout:
        probe = subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=black:s=256x256:d=0.1", "-c:v", "hevc_nvenc", "-f", "null", "-"], capture_output=True)
        if probe.returncode == 0:
            return ["-c:v", "hevc_nvenc", "-preset", "p6", "-rc", "vbr", "-cq", "19", "-b:v", "0", "-pix_fmt", "p010le", "-profile:v", "main10"]
    return ["-c:v", "libx265", "-preset", "fast", "-crf", "18", "-pix_fmt", "yuv420p10le", "-x265-params", "log-level=error"]


def main() -> None:
    src, frames_dir, plan, out = sys.argv[1], Path(sys.argv[2]), json.loads(sys.argv[3]), sys.argv[4]
    info = json.loads(subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height,r_frame_rate", "-of", "json", src],
                                     capture_output=True, text=True, check=True).stdout)["streams"][0]
    W, H, fps = int(info["width"]), int(info["height"]), info["r_frame_rate"]
    x, y, w, h, start, end = (int(plan[k]) for k in ("x", "y", "w", "h", "start", "end"))
    files = sorted(frames_dir.glob("out_*.png"))
    mask = np.zeros((h, w), np.float32)
    mask[EDGE:-EDGE, EDGE:-EDGE] = 1
    mask = cv2.GaussianBlur(mask, (0, 0), EDGE / 3)[..., None]
    dec = subprocess.Popen(["ffmpeg", "-v", "error", "-i", src, "-map", "0:v:0", "-f", "rawvideo", "-pix_fmt", "bgr24", "-"], stdout=subprocess.PIPE)
    enc = subprocess.Popen(["ffmpeg", "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "bgr24", "-s", f"{W}x{H}", "-framerate", fps, "-i", "-", "-i", src,
                            "-map", "0:v", "-map", "1:a?", *encoder(), "-tag:v", "hvc1", "-c:a", "copy", "-movflags", "+faststart", out], stdin=subprocess.PIPE)
    size, n, used = W * H * 3, 0, 0
    while True:
        buf = dec.stdout.read(size)
        if len(buf) < size:
            break
        frame = np.frombuffer(buf, np.uint8).reshape(H, W, 3)
        i = n - start
        if 0 <= i < len(files) and n <= end:
            fixed = cv2.imread(str(files[i]), cv2.IMREAD_COLOR)
            if fixed is not None and fixed.shape[:2] == (h, w):
                frame = frame.copy()
                a = mask if plan.get("hard_end") else mask * min(1.0, (end - n + 1) / FADE)
                roi = frame[y : y + h, x : x + w].astype(np.float32)
                frame[y : y + h, x : x + w] = np.clip(roi + a * (fixed.astype(np.float32) - roi) + 0.5, 0, 255).astype(np.uint8)
                used += 1
        enc.stdin.write(frame.tobytes())
        n += 1
    enc.stdin.close()
    dec.wait()
    if enc.wait() != 0:
        raise SystemExit("encoding the result failed")
    print(f"composite: {used} of {n} frames got the fixed window ({w}x{h} at {x},{y}, frames {start}-{end})")


if __name__ == "__main__":
    main()
