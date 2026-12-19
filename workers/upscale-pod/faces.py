"""
Face recovery: finds faces in the source clip, follows each one through the shot, and lets
SeedVR2 rebuild it at high resolution from a close-up crop, which is then blended back into the
4K frame.

AI video draws small faces badly (a face 30 pixels tall in a wide shot comes out warped), and an
upscaler that sees the whole frame at once only enlarges that warped face. Cut out as a close-up
video, the same face fills SeedVR2's whole picture and comes back clean and steady, because
SeedVR2 looks at several frames together.

Faces are found with OpenCV's YuNet detector on the source frames. A track is a run of detections
that follow on from each other; its centre and size are smoothed over time so the crop moves like
a steady camera.
"""

from __future__ import annotations

import math
import os
import subprocess
import urllib.request
from dataclasses import dataclass
from pathlib import Path

import numpy as np

YUNET_URL = "https://media.githubusercontent.com/media/opencv/opencv_zoo/main/models/face_detection_yunet/face_detection_yunet_2023mar.onnx"

MIN_SCORE = float(os.environ.get("UPSCALE4K_FACE_SCORE", "0.75"))
MIN_TRACK_FRAMES = 12  # half a second: shorter runs are usually false hits on statues or leaves
CROP_FACTOR = 2.4  # crop side / face size: the face and some hair, neck and background
CROP_IN = 256  # the close-up as SeedVR2 receives it
CROP_OUT = 1024  # and as it is rebuilt
MAX_GAP = 8  # frames a face may be missed (a turn, a blink of the detector) and still be followed


@dataclass
class Track:
    start: int  # first frame
    cx: np.ndarray  # per frame, in source pixels
    cy: np.ndarray
    size: np.ndarray  # face size (larger of the detector box's sides)

    @property
    def end(self) -> int:
        return self.start + len(self.cx)

    def crop_side(self, i: int) -> float:
        return float(self.size[i]) * CROP_FACTOR


def yunet_model(models: Path) -> Path:
    path = models / "faces" / "face_detection_yunet_2023mar.onnx"
    if not path.exists():
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix(".part")
        with urllib.request.urlopen(YUNET_URL, timeout=60) as r, open(tmp, "wb") as f:
            f.write(r.read())
        os.replace(tmp, path)
    return path


def read_frames(src: Path, w: int, h: int):
    """Yields the source frames as BGR arrays, decoded by ffmpeg so they match the frames every
    other step sees (same count, same orientation)."""
    p = subprocess.Popen(["ffmpeg", "-v", "error", "-i", str(src), "-map", "0:v:0", "-f", "rawvideo", "-pix_fmt", "bgr24", "-"],
                         stdout=subprocess.PIPE)
    n = w * h * 3
    try:
        while True:
            buf = p.stdout.read(n)  # type: ignore[union-attr]
            if len(buf) < n:
                break
            yield np.frombuffer(buf, np.uint8).reshape(h, w, 3)
    finally:
        p.kill()
        p.wait()


def detect(src: Path, w: int, h: int, models: Path) -> list[list[tuple[float, float, float, float]]]:
    """Per frame, the faces found: (centre x, centre y, size, score)."""
    import cv2

    det = cv2.FaceDetectorYN.create(str(yunet_model(models)), "", (w, h), MIN_SCORE, 0.3, 5000)
    out = []
    for frame in read_frames(src, w, h):
        _, faces = det.detect(frame)
        found = []
        if faces is not None:
            for r in faces:
                x, y, fw, fh = (float(v) for v in r[:4])
                if min(fw, fh) >= 8:
                    found.append((x + fw / 2, y + fh / 2, max(fw, fh), float(r[14])))
        out.append(found)
    return out


def _smooth(a: np.ndarray, sigma: float) -> np.ndarray:
    if len(a) < 3:
        return a
    r = int(math.ceil(sigma * 3))
    k = np.exp(-0.5 * (np.arange(-r, r + 1) / sigma) ** 2)
    k /= k.sum()
    padded = np.pad(a, r, mode="edge")
    return np.convolve(padded, k, mode="valid")


def build_tracks(dets: list[list[tuple[float, float, float, float]]]) -> list[Track]:
    """Links detections frame to frame into tracks, fills short gaps and smooths them."""
    open_tracks: list[dict] = []
    done: list[dict] = []
    for f, found in enumerate(dets):
        used = set()
        for t in sorted(open_tracks, key=lambda t: -t["pts"][-1][2]):
            lf, lx, ly, ls = t["pts"][-1][0], t["pts"][-1][1], t["pts"][-1][2], t["pts"][-1][3]
            best, bd = None, None
            for j, (x, y, s, _) in enumerate(found):
                if j in used:
                    continue
                d = math.hypot(x - lx, y - ly)
                if d < 0.6 * max(s, ls) + 2 * (f - lf) and 0.6 < s / ls < 1.7 and (bd is None or d < bd):
                    best, bd = j, d
            if best is not None:
                used.add(best)
                x, y, s, _ = found[best]
                t["pts"].append((f, x, y, s))
        for j, (x, y, s, _) in enumerate(found):
            if j not in used:
                open_tracks.append({"pts": [(f, x, y, s)]})
        still = []
        for t in open_tracks:
            (done if f - t["pts"][-1][0] > MAX_GAP else still).append(t)
        open_tracks = still
    done += open_tracks

    tracks = []
    for t in done:
        pts = t["pts"]
        f0, f1 = pts[0][0], pts[-1][0]
        if len(pts) < MIN_TRACK_FRAMES:
            continue
        frames = np.arange(f0, f1 + 1)
        known = np.array([p[0] for p in pts])
        cx = np.interp(frames, known, [p[1] for p in pts])
        cy = np.interp(frames, known, [p[2] for p in pts])
        # Size in log space, so growing from 30 to 300 pixels is smoothed evenly.
        size = np.exp(np.interp(frames, known, [math.log(p[3]) for p in pts]))
        sigma = 3.0
        tracks.append(Track(int(f0), _smooth(cx, sigma), _smooth(cy, sigma), np.exp(_smooth(np.log(size), sigma * 1.5))))
    return tracks


def _crop(frame: np.ndarray, cx: float, cy: float, side: float, out: int) -> np.ndarray:
    """A square of `side` source pixels round (cx, cy), resampled to out x out; edges are mirrored."""
    import cv2

    scale = out / side
    m = np.array([[scale, 0, out / 2 - cx * scale], [0, scale, out / 2 - cy * scale]], np.float32)
    return cv2.warpAffine(frame, m, (out, out), flags=cv2.INTER_LANCZOS4, borderMode=cv2.BORDER_REFLECT_101)


def write_crop_video(src: Path, info: dict, track: Track, dest: Path) -> None:
    """The track as a close-up video (CROP_IN square), nearly lossless, for SeedVR2 to rebuild."""
    w, h = info["width"], info["height"]
    enc = subprocess.Popen(["ffmpeg", "-y", "-v", "error", "-f", "rawvideo", "-pix_fmt", "bgr24", "-s", f"{CROP_IN}x{CROP_IN}",
                            "-framerate", info["fps_str"], "-i", "-", "-c:v", "libx264", "-preset", "veryfast", "-crf", "6",
                            "-pix_fmt", "yuv444p", str(dest)], stdin=subprocess.PIPE)
    try:
        for f, frame in enumerate(read_frames(src, w, h)):
            if f < track.start:
                continue
            if f >= track.end:
                break
            i = f - track.start
            enc.stdin.write(_crop(frame, track.cx[i], track.cy[i], track.crop_side(i), CROP_IN).tobytes())  # type: ignore[union-attr]
    finally:
        enc.stdin.close()  # type: ignore[union-attr]
    if enc.wait() != 0:
        raise RuntimeError("Could not write the face close-up video")


def _mask(n: int) -> np.ndarray:
    """A soft round mask for an n x n close-up: solid over the face, fading out before the edge."""
    yy, xx = np.mgrid[0:n, 0:n].astype(np.float32)
    r = np.hypot((xx - n / 2) / (n / 2), (yy - n / 2) / (n / 2))
    # The face fills about 1/CROP_FACTOR of the crop: keep a margin round it, fade to the edge.
    a = np.clip((0.92 - r) / (0.92 - 0.55), 0, 1)
    return (a * a * (3 - 2 * a))[..., None]


def paste(frame: np.ndarray, closeup: np.ndarray, track: Track, i: int, sx: float, sy: float) -> None:
    """Blends the rebuilt close-up (BGR, any square size) into the output frame, in place."""
    import cv2

    side = track.crop_side(i) * sx
    n = int(round(side))
    if n < 8:
        return
    # Fade in and out over a few frames at the ends of a track, and step aside for faces already
    # big enough that the close-up (CROP_OUT pixels) would have less detail than the frame itself.
    edge = min(i + 1, len(track.cx) - i) / 6.0
    big = np.clip((1.6 * CROP_OUT - side) / (0.6 * CROP_OUT), 0, 1)
    weight = float(min(1.0, edge) * big)
    if weight <= 0:
        return
    img = cv2.resize(closeup, (n, n), interpolation=cv2.INTER_AREA if n < closeup.shape[0] else cv2.INTER_LANCZOS4)
    x0 = int(round(track.cx[i] * sx - n / 2))
    y0 = int(round(track.cy[i] * sy - n / 2))
    H, W = frame.shape[:2]
    ax0, ay0, ax1, ay1 = max(0, x0), max(0, y0), min(W, x0 + n), min(H, y0 + n)
    if ax1 <= ax0 or ay1 <= ay0:
        return
    m = _mask(n)[ay0 - y0 : ay1 - y0, ax0 - x0 : ax1 - x0] * weight
    part = img[ay0 - y0 : ay1 - y0, ax0 - x0 : ax1 - x0].astype(np.float32)
    dst = frame[ay0:ay1, ax0:ax1].astype(np.float32)
    frame[ay0:ay1, ax0:ax1] = np.clip(dst + m * (part - dst) + 0.5, 0, 255).astype(np.uint8)
