"""Plans the face fix for a big clip (an upscaled take): which stretch has a small face, and the
window round it.

The fix redraws a face in a crop and pastes it back. On a 720p clip a distant face is 7 to 15 px
tall, so most of what is redrawn is thrown away when it is pasted back that small, and the upscaler
then enlarges a blur. Fixing the face after the upscale keeps it: at 4K the same face is 20 to 45 px.
A whole 4K clip is too much for the fix to hold in memory and nearly all of it needs nothing, so
this finds the subject, the frames where their face is under HAND px tall, and one fixed window
(1280x720, or 1920x1080 when the face travels further) that holds the face and the area redrawn
round it for that stretch.

  python window.py <video>

Prints JSON: {"start", "end", "x", "y", "w", "h", "hard_end", "self_ref": {"frame_index", "X", "Y", "height"} | null}
in the clip's own pixels, or null when no stretch needs the fix or no window can hold it.

The stretch never crosses a cut: the fix draws rubbish on every frame after one. A stretch that
stops at a cut has "hard_end" set, and is put back without a fade (the cut hides the change).
"""

import json
import os
import sys

import cv2
import numpy as np

SMALL_W = 1280  # detection runs on the clip scaled to this width
GAP = 12  # frames; a shorter break in the small-face stretch is bridged
HAND = 240.0  # px of face height at 3840 wide: the stretch is where the subject's face is smaller than this
TAIL = 6  # frames kept after the stretch, for the hand-over back to the original


def detect(frames, faces_of, bodies_of):
    """Per frame: the subject's face as (cx, cy, height) at SMALL_W scale, or None. The subject is the
    person whose face is biggest anywhere in the clip; their body box is followed outwards from there."""
    per = [(faces_of(f), bodies_of(f)) for f in frames]
    seed = None  # (height, frame, face, body)
    for n, (faces, bodies) in enumerate(per):
        for x0, y0, x1, y1 in faces:
            cx, cy, h = (x0 + x1) / 2, (y0 + y1) / 2, y1 - y0
            body = next((b for b in bodies if b[0] <= cx <= b[2] and b[1] <= cy <= b[1] + 0.4 * (b[3] - b[1]) and b[3] - b[1] >= 2.5 * h), None)
            if body is not None and (seed is None or h > seed[0]):
                seed = (h, n, (cx, cy, h), body)
    if seed is None:
        return None, [None] * len(frames)
    out = [None] * len(frames)

    def iou(a, b):
        ix = max(0.0, min(a[2], b[2]) - max(a[0], b[0]))
        iy = max(0.0, min(a[3], b[3]) - max(a[1], b[1]))
        u = (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - ix * iy
        return ix * iy / u if u > 0 else 0.0

    for order in (range(seed[1], len(frames)), range(seed[1] - 1, -1, -1)):
        body = seed[3]
        for n in order:
            faces, bodies = per[n]
            best = max(bodies, key=lambda b: iou(b, body), default=None)
            if best is not None and iou(best, body) >= 0.15:
                body = best
            bh = body[3] - body[1]
            inside = [(x0, y0, x1, y1) for x0, y0, x1, y1 in faces if body[0] <= (x0 + x1) / 2 <= body[2] and body[1] <= (y0 + y1) / 2 <= body[1] + 0.4 * bh]
            if inside:
                x0, y0, x1, y1 = max(inside, key=lambda f: f[3] - f[1])
                out[n] = ((x0 + x1) / 2, (y0 + y1) / 2, y1 - y0)
            elif best is not None and iou(best, body) >= 0.15 and body[1] > 4:
                # no face found: too small for the detector. A head is about an eighth of a standing figure.
                out[n] = ((body[0] + body[2]) / 2, body[1] + 0.085 * bh, 0.12 * bh)
    return seed, out


def find_cuts(frames) -> set:
    """Frame numbers that start a new shot: the picture changes far more than it does around them."""
    tiny = [cv2.resize(cv2.cvtColor(f, cv2.COLOR_BGR2GRAY), (96, 54), interpolation=cv2.INTER_AREA).astype(np.float32) for f in frames]
    d = np.array([0.0] + [float(np.abs(tiny[i] - tiny[i - 1]).mean()) for i in range(1, len(tiny))])
    cuts = set()
    for i in range(1, len(d)):
        near = np.concatenate([d[max(1, i - 8) : i], d[i + 1 : i + 9]])
        if d[i] > 10 and (not len(near) or d[i] > 3 * max(float(np.median(near)), 1.0)):
            cuts.add(i)
    return cuts


def plan(track, seed, width: int, height: int, scale: float, cuts=frozenset()):
    """track: per frame (cx, cy, h) at detection scale or None; scale: clip px per detection px;
    cuts: frames that start a new shot."""
    hand = HAND * width / 3840
    hs = np.array([t[2] * scale if t else np.nan for t in track])
    small = np.where(~np.isnan(hs) & (hs < hand))[0]
    if not len(small):
        return None
    # the longest run of small-face frames, bridging short breaks
    runs, start, prev = [], small[0], small[0]
    for i in small[1:]:
        if i - prev > GAP or any(prev < c <= i for c in cuts):
            runs.append((start, prev))
            start = i
        prev = i
    runs.append((start, prev))
    s, e = max(runs, key=lambda r: r[1] - r[0])
    if e - s < 8:
        return None
    stop = min([c for c in cuts if c > e] + [len(track)]) - 1  # the last frame of this shot
    hard = e + TAIL >= stop and stop < len(track) - 1  # the stretch runs into a cut
    e = stop if hard else min(stop, e + TAIL)
    ref = None
    if seed and seed[0] * scale >= 100:
        ref = {"frame_index": int(seed[1]), "X": int(seed[2][0] * scale), "Y": int(seed[2][1] * scale), "height": int(round(seed[0] * scale))}
    # Each frame needs room round the face for its crop (1.6 face heights each way). When no window
    # holds the whole stretch, the stretch gives up frames from its end, where the face is biggest.
    while e - s >= 8:
        pts = np.array([(t[0] * scale, t[1] * scale, 1.6 * t[2] * scale) for t in track[s : e + 1] if t])
        x_lo, x_hi = (pts[:, 0] - pts[:, 2]).min(), (pts[:, 0] + pts[:, 2]).max()
        y_lo, y_hi = (pts[:, 1] - pts[:, 2]).min(), (pts[:, 1] + pts[:, 2]).max()
        for w, h in ((1280, 720), (1920, 1080)):
            w, h = min(w, width), min(h, height)
            if x_hi - x_lo <= w and y_hi - y_lo <= h:
                x = int(min(max(0, (x_lo + x_hi) / 2 - w / 2), width - w)) // 2 * 2
                y = min(max((y_lo + y_hi) / 2 + 0.15 * h - h / 2, y_hi - h), y_lo)  # a little low, to show the shoulders
                y = int(min(max(0, y), height - h)) // 2 * 2
                return {"start": int(s), "end": int(e), "x": x, "y": y, "w": int(w), "h": int(h), "hard_end": bool(hard), "self_ref": ref}
        e -= 4
        hard = False
    return None


def main() -> None:
    from ultralytics import YOLO

    face = YOLO(os.environ["FACE_DETECTOR"])
    people = YOLO(os.environ.get("PERSON_DETECTOR", "yolov8n.pt"))
    cap = cv2.VideoCapture(sys.argv[1])
    width, height = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH)), int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT))
    scale = width / SMALL_W
    frames = []
    while True:
        ok, fr = cap.read()
        if not ok:
            break
        frames.append(cv2.resize(fr, (SMALL_W, int(round(height / scale))), interpolation=cv2.INTER_AREA))

    def boxes(model, conf, **kw):
        def run(fr):
            r = model.predict(fr, conf=conf, imgsz=SMALL_W, verbose=False, **kw)[0]
            return [tuple(map(float, b)) for b in r.boxes.xyxy.cpu().numpy()] if r.boxes is not None else []

        return run

    seed, track = detect(frames, boxes(face, 0.25), boxes(people, 0.3, classes=[0]))
    print(json.dumps(plan(track, seed, width, height, scale, find_cuts(frames))))


if __name__ == "__main__":
    main()
