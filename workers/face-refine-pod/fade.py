"""Hands large faces back to the source clip.

H3 helps small, smeared faces but leaves a patchy texture on faces that were already fine, so
each refined frame is blended back toward the source frame as the face grows: fully refined at
or below KEEP_FROM px of face height, fully original at or above KEEP_TO px, a straight ramp in
between. Face height comes from the same detector the tracker uses, on the source frames, and is
smoothed over time so the hand-over does not flicker.

  python fade.py <source video> <refined frames dir (out_*.png)> <keep_from px> <keep_to px>

Rewrites the refined PNGs in place and prints the weights used.
"""

import os
import sys
from pathlib import Path

import cv2
import numpy as np
from scipy.ndimage import gaussian_filter1d
from ultralytics import YOLO

src, frames_dir, lo, hi = sys.argv[1], Path(sys.argv[2]), float(sys.argv[3]), float(sys.argv[4])
model = YOLO(os.environ["FACE_DETECTOR"])  # face_yolov8m.pt, the tracker's detector

files = sorted(frames_dir.glob("out_*.png"))
cap = cv2.VideoCapture(src)
heights, sources = [], []
for _ in files:
    ok, fr = cap.read()
    if not ok:
        break
    sources.append(fr)
    r = model.predict(fr, conf=0.25, verbose=False)[0]
    h = [float(b[3] - b[1]) for b in r.boxes.xyxy.cpu().numpy()] if r.boxes is not None else []
    heights.append(max(h) if h else np.nan)
hs = np.array(heights, dtype=np.float64)
if np.all(np.isnan(hs)):
    print("fade: no faces found, nothing changed")
    sys.exit(0)
idx = np.arange(len(hs))
good = ~np.isnan(hs)
hs = np.interp(idx, idx[good], hs[good])
hs = gaussian_filter1d(hs, 4, mode="nearest")
w = np.clip((hi - hs) / max(hi - lo, 1e-6), 0.0, 1.0)  # share of the refined frame kept
for f, s, k in zip(files, sources, w):
    if k >= 0.999:
        continue
    ref = cv2.imread(str(f))
    if ref.shape != s.shape:
        s = cv2.resize(s, (ref.shape[1], ref.shape[0]), interpolation=cv2.INTER_AREA)
    cv2.imwrite(str(f), cv2.addWeighted(ref, float(k), s, float(1 - k), 0))
print(f"fade: face {np.nanmin(hs):.0f}-{np.nanmax(hs):.0f}px, refined share {w.max():.2f}..{w.min():.2f}, "
      f"{int((w < 0.999).sum())} of {len(w)} frames blended toward the source")
