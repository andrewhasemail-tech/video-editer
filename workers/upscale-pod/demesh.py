"""Removes the fine mesh some AI video models lay over textured areas (plants, gravel, bark).

The mesh is a regular pattern 2 to 3 pixels wide, locked to the frame: it comes from the model's
latent grid, not from the scene. An upscaler takes it for real texture and redraws it sharper, so it
has to go before upscaling. Because it is regular and does not move, it shows up as narrow peaks
that stay put in the high end of the picture's spectrum, where real footage has none. Where such
peaks are found, everything finer than about 3.5 pixels is filtered out of those frames; the
upscaler then draws real detail in its place. At 720p this costs nothing visible: generators put
almost no true detail that fine, and faces and edges look the same.

Measured on Seedance clips (peak height over the local median, band above 0.25 cycles/px): 60 to
70 with the mesh, 4 to 18 without. The filter fades in between START and FULL.
"""

import subprocess
from pathlib import Path

import cv2
import numpy as np

WINDOW = 24  # frames scored together; a pattern has to hold still this long to count
BAND = 0.25  # cycles per pixel above which the mesh lives
START, FULL = 15.0, 30.0  # peak height where filtering starts and where it is complete
CUT_LO, CUT_HI = 0.24, 0.30  # the low-pass rolls off between these (cycles per pixel)


def mesh_strength(frames: list) -> float:
    """How strongly a frame-locked regular pattern stands out, as peak height over the local median."""
    h, w = frames[0].shape[:2]
    acc = np.zeros((h, w), np.float64)
    for f in frames:
        acc += np.abs(np.fft.fftshift(np.fft.fft2(cv2.cvtColor(f, cv2.COLOR_BGR2GRAY).astype(np.float32))))
    la = np.log1p(acc / len(frames)).astype(np.float32)
    lo, hi = float(la.min()), float(la.max())
    med = cv2.medianBlur(((la - lo) * (255 / max(hi - lo, 1e-6))).astype(np.uint8), 31).astype(np.float32) * ((hi - lo) / 255) + lo
    fy = np.fft.fftshift(np.fft.fftfreq(h))[:, None]
    fx = np.fft.fftshift(np.fft.fftfreq(w))[None, :]
    return float(np.exp((la - med)[np.hypot(fx, fy) > BAND].max()))


def lowpass(frame, gain):
    return np.clip(np.real(np.fft.ifft2(np.fft.fft2(frame.astype(np.float32), axes=(0, 1)) * gain[:, :, None], axes=(0, 1))), 0, 255)


def clean_video(src: Path, dst: Path, fps: float, log) -> bool:
    """Writes src without its mesh to dst (near-lossless, audio kept). Returns False, writing
    nothing, when the clip has no mesh."""
    cap = cv2.VideoCapture(str(src))
    frames = []
    while True:
        ok, f = cap.read()
        if not ok:
            break
        frames.append(f)
    if len(frames) < 2:
        return False
    starts = list(range(0, len(frames), WINDOW))
    if len(starts) > 1 and len(frames) - starts[-1] < WINDOW // 2:
        starts.pop()  # a short tail joins the window before it
    bounds = [(s, starts[i + 1] if i + 1 < len(starts) else len(frames)) for i, s in enumerate(starts)]
    peaks = [mesh_strength(frames[a:b]) for a, b in bounds]
    amount = np.clip((np.array(peaks) - START) / (FULL - START), 0.0, 1.0)
    log.write("Mesh check, peak per second: " + " ".join(f"{p:.0f}" for p in peaks) + "\n")
    if amount.max() <= 0:
        log.write("No mesh pattern found\n")
        log.flush()
        return False
    centres = [(a + b - 1) / 2 for a, b in bounds]
    per_frame = np.interp(np.arange(len(frames)), centres, amount)
    h, w = frames[0].shape[:2]
    r = np.hypot(np.fft.fftfreq(w)[None, :], np.fft.fftfreq(h)[:, None])
    g = np.clip((CUT_HI - r) / (CUT_HI - CUT_LO), 0.0, 1.0)
    gain = (g * g * (3 - 2 * g)).astype(np.float32)
    enc = subprocess.Popen(
        ["ffmpeg", "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "bgr24", "-s", f"{w}x{h}", "-r", f"{fps}", "-i", "-", "-i", str(src),
         "-map", "0:v", "-map", "1:a?", "-c:a", "copy", "-c:v", "libx264", "-crf", "4", "-preset", "fast", "-pix_fmt", "yuv444p", str(dst)],
        stdin=subprocess.PIPE)
    for f, a in zip(frames, per_frame):
        out = f if a <= 0 else np.clip(f + a * (lowpass(f, gain) - f), 0, 255).astype(np.uint8)
        enc.stdin.write(out.tobytes())
    enc.stdin.close()
    if enc.wait() != 0:
        raise RuntimeError("could not write the cleaned clip")
    log.write(f"Mesh pattern removed from {int((per_frame > 0).sum())} of {len(frames)} frames\n")
    log.flush()
    return True
