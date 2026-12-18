"""Finds the subject to follow: the biggest face in the clip.

The tracker otherwise locks on at frame 0, where a distant subject's face can be smaller than a
statue's or a passer-by's and loses to it. This samples the clip, finds the frame with the
largest detected face, and prints its frame index and centre as JSON, for select=closest_to_xy
(the tracker then follows that face forwards and backwards through the shot).

  python pick.py <video>
"""

import json
import os
import sys

import cv2
from ultralytics import YOLO

model = YOLO(os.environ["FACE_DETECTOR"])
cap = cv2.VideoCapture(sys.argv[1])
n = int(cap.get(cv2.CAP_PROP_FRAME_COUNT)) or 1
best = None
for f in sorted(set(list(range(0, n, 6)) + [n - 1])):
    cap.set(cv2.CAP_PROP_POS_FRAMES, f)
    ok, fr = cap.read()
    if not ok:
        continue
    r = model.predict(fr, conf=0.35, verbose=False)[0]
    for x0, y0, x1, y1 in r.boxes.xyxy.cpu().numpy() if r.boxes is not None else []:
        if best is None or y1 - y0 > best[0]:
            best = (float(y1 - y0), f, int((x0 + x1) / 2), int((y0 + y1) / 2))
print(json.dumps(None if best is None else {"frame_index": best[1], "X": best[2], "Y": best[3], "height": round(best[0])}))
