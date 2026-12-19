"""Finds the subject to follow: the biggest face in the clip that belongs to a person.

The tracker otherwise locks on at frame 0, where a distant subject's face can be smaller than a
statue's or a passer-by's and loses to it. This samples the clip, finds the frame with the
largest detected face that sits at the top of a detected person (so a face on a poster, a
statue or a wall clock is not taken for the subject; if no face has a body, the largest face
wins), and prints its frame index and centre as JSON, for select=closest_to_xy
(the tracker then follows that face forwards and backwards through the shot).

  python pick.py <video>
"""

import json
import os
import sys

import cv2
from ultralytics import YOLO

model = YOLO(os.environ["FACE_DETECTOR"])
people = YOLO(os.environ.get("PERSON_DETECTOR", "yolov8n.pt"))  # COCO; class 0 is person
cap = cv2.VideoCapture(sys.argv[1])
n = int(cap.get(cv2.CAP_PROP_FRAME_COUNT)) or 1
best = {True: None, False: None}  # with a body, without
for f in sorted(set(list(range(0, n, 6)) + [n - 1])):
    cap.set(cv2.CAP_PROP_POS_FRAMES, f)
    ok, fr = cap.read()
    if not ok:
        continue
    r = model.predict(fr, conf=0.35, verbose=False)[0]
    faces = r.boxes.xyxy.cpu().numpy() if r.boxes is not None else []
    if not len(faces):
        continue
    p = people.predict(fr, conf=0.3, classes=[0], verbose=False)[0]
    bodies = p.boxes.xyxy.cpu().numpy() if p.boxes is not None else []
    for x0, y0, x1, y1 in faces:
        cx, cy, h = (x0 + x1) / 2, (y0 + y1) / 2, y1 - y0
        # a body: the face centre is inside its top 40%, and the body is at least 2.5 faces tall
        on_body = any(bx0 <= cx <= bx1 and by0 <= cy <= by0 + 0.4 * (by1 - by0) and by1 - by0 >= 2.5 * h for bx0, by0, bx1, by1 in bodies)
        if best[on_body] is None or h > best[on_body][0]:
            best[on_body] = (float(h), f, int(cx), int(cy))
b = best[True] or best[False]
print(json.dumps(None if b is None else {"frame_index": b[1], "X": b[2], "Y": b[3], "height": round(b[0]), "on_body": best[True] is not None}))
