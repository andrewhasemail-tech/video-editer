"""Hands large faces back to the source clip.

H3 helps small, smeared faces but leaves a patchy texture on faces that were already fine, so
each refined frame is blended back toward the source frame as the face grows: fully refined at
or below KEEP_FROM px of face height, fully original at or above KEEP_TO px, a straight ramp in
between. Face height comes from the same detector the tracker uses, on the source frames, and is
smoothed over time so the hand-over does not flicker.

With a fifth argument (tiny px) the graph has pasted every frame, found face or not, and this step
also decides the frames with no face found. A long run of them (over GAP frames) whose face would
be at least tiny px tall is a head turned away, so it goes back to the source; a run where the
face is smaller than that is a face too small to detect, which is the case that most needs the
fix, and short gaps are detector misses, so both stay refined.

  python fade.py <source video> <refined frames dir (out_*.png)> <keep_from px> <keep_to px> [tiny px]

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
tiny = float(sys.argv[5]) if len(sys.argv) > 5 else 0.0
GAP = 12  # frames; a longer run without a face is a turned head, a shorter one a detector miss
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
w = np.clip((hi - hs) / max(hi - lo, 1e-6), 0.0, 1.0) if hi > 0 else np.ones(len(hs))  # share of the refined frame kept
away = 0
if tiny > 0:
    keep = np.ones(len(hs))
    i = 0
    while i < len(hs):
        if good[i]:
            i += 1
            continue
        j = i
        while j < len(hs) and not good[j]:
            j += 1
        if j - i > GAP and hs[i:j].min() >= tiny:
            keep[i:j] = 0.0
            away += j - i
        i = j
    w = w * np.clip(gaussian_filter1d(keep, 3, mode="nearest") * 2 - 1, 0.0, 1.0)  # ramps inside the kept side
for f, s, k in zip(files, sources, w):
    if k >= 0.999:
        continue
    ref = cv2.imread(str(f))
    if ref.shape != s.shape:
        s = cv2.resize(s, (ref.shape[1], ref.shape[0]), interpolation=cv2.INTER_AREA)
    cv2.imwrite(str(f), cv2.addWeighted(ref, float(k), s, float(1 - k), 0))
print(f"fade: face {np.nanmin(hs):.0f}-{np.nanmax(hs):.0f}px, refined share {w.max():.2f}..{w.min():.2f}, "
      f"{int((w < 0.999).sum())} of {len(w)} frames blended toward the source"
      + (f", {away} turned-away frames left original, {int((~good).sum()) - away} frames with no face found kept refined" if tiny > 0 else ""))
