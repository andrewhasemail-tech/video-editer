"""Photo anchors: real detail from the shot's own first and last frame pictures.

AI video is usually made from a first (and often a last) frame picture that is much sharper than
the clip. An upscaler has to invent fine detail, and invents it again for every batch of frames,
which shows as shimmer and a painted look. When the picture is available there is nothing to
invent: this module lays the picture over every frame (one camera model per frame, found against
the picture itself so a long zoom or push in does not drift, plus a small smooth correction), so
for every pixel of every frame it knows where that spot is in the picture, and puts the picture's
own fine detail there. The picture is kept at up to eight times the clip's size and read at the
size each frame needs, so a 4K still keeps giving real detail deep into a zoom. The detail is the same from frame to frame, moved
with the image, so it cannot shimmer.

Only fine detail is taken (what the clip is too small to hold). Colour, light and shapes stay the
upscaled frame's. Where the picture does not show the spot (something newly uncovered, a person
who has moved, after a cut), the upscaled frame is left as it is. With two pictures, each pixel
takes the nearer one in time that still matches.

prepare() runs once per job and writes the maps to disk; Anchors.apply() is called per frame.
"""
import os
from pathlib import Path

import cv2
import numpy as np

MIN_GAIN = 1.25  # a picture must be at least this much wider than the clip to be worth using
MIN_START = 0.35  # share of the frame the picture must match on its own frame, or it is not from this shot
ERR_LO, ERR_HI = 9.0, 22.0  # colour difference (0-255, blurred) where a spot counts as matching, and as not
STEP_LO, STEP_HI = 10.0, 28.0  # the same for one step of motion (frame to frame)
CUT_SHARE = 0.2  # a step where less than this share of the frame follows the motion is a cut
GAIN_LO, GAIN_HI = 1.1, 1.5  # a picture is used where it is this much finer than the clip's frame (a zoom in outgrows it)
FIT_MAX, FIT_WIDE = 8.0, 10240  # a picture is kept at up to this many times the clip's size, and at most this wide
DETAIL_SIGMA = 5.0  # px at 3840 wide: detail finer than this comes from the picture
STEADY_ERR = 0.8  # px at clip size: the background counts as one steady view when a single camera model places it this well
FILL_REACH, FILL_MAX = 0.6, 0.1  # how far round a person the picture fills in: this share of the person's size, at most this share of the width
FILL_LO, FILL_HI = 8.0, 22.0  # colour difference from the picture's background where a spot counts as background, and as the person
FILL_LIKE = 60.0  # ... and only colours this near the person's own count as the person (hair, not a green smear)
FILL_SMALL, FILL_BIG = 0.02, 0.05  # share of the frame a person covers: the fill is whole up to the first and off from the second
KEEP_OFF = 0.03  # no picture detail on a person or this near them (share of the square root of their area, at least 2 px at half size)


def _grid(w: int, h: int):
    return np.meshgrid(np.arange(w, dtype=np.float32), np.arange(h, dtype=np.float32))


def _low(img, sigma: float = 2.5):
    return cv2.GaussianBlur(img.astype(np.float32), (0, 0), sigma)


def _match_colour(ref, frame):
    """The picture with each channel's mean and spread set to the frame's, so a generator's shift in
    exposure or tint does not read as a mismatch."""
    r = ref.astype(np.float32)
    f = frame.astype(np.float32)
    for c in range(3):
        rs = float(r[..., c].std()) or 1.0
        r[..., c] = (r[..., c] - r[..., c].mean()) * (float(f[..., c].std()) / rs) + f[..., c].mean()
    return np.clip(r, 0, 255)


def _matching(warped_ref, frame):
    err = np.abs(_low(warped_ref) - _low(frame)).max(axis=2)
    err = cv2.GaussianBlur(err, (0, 0), 3)
    return np.clip(1 - (err - ERR_LO) / (ERR_HI - ERR_LO), 0, 1)


def people_model(log):
    """The person outline model (person_yolov8m-seg.pt), or None when it cannot be loaded."""
    try:
        from ultralytics import YOLO

        path = os.environ.get("PERSON_SEG") or ""
        if not path or not Path(path).exists():
            from huggingface_hub import hf_hub_download

            path = hf_hub_download("Bingsu/adetailer", "person_yolov8m-seg.pt")
        return YOLO(path)
    except Exception as e:  # no model: the steps that need people are skipped, the rest of the upscale is unchanged
        log.write(f"No person outline model ({type(e).__name__}: {e}): steps that need people's outlines are skipped\n")
        return None


def person_mask(model, frame):
    """How much of each pixel of a frame is a person (h, w, uint8)."""
    h, w = frame.shape[:2]
    r = model(np.ascontiguousarray(frame), conf=0.25, imgsz=max(640, (w + 31) // 32 * 32), verbose=False, retina_masks=True)[0]
    if r.masks is None:
        return np.zeros((h, w), np.uint8)
    return (cv2.resize(r.masks.data.float().cpu().numpy().max(axis=0), (w, h)) * 255).astype(np.uint8)


def people_masks(frames, count: int, work: Path, log):
    """How much of each pixel of each frame is a person (count, h, w, uint8), or None without the outline model."""
    model = people_model(log)
    if model is None:
        return None
    h, w = frames.shape[1:3]
    out = np.lib.format.open_memmap(work / "anchor_people.npy", mode="w+", dtype=np.uint8, shape=(count, h, w))
    for n in range(count):
        out[n] = person_mask(model, frames[n])
    return out


def _plate(img, taken):
    """The picture with its own people covered: smooth colour from round them, texture from beside them.
    taken is the people mask at any size."""
    if not taken.any():
        return img
    H, W = img.shape[:2]
    k = W / taken.shape[1]
    ys, xs = np.nonzero(taken)
    bw = int(xs.max() + 1 - xs.min())
    small = cv2.resize(img, (taken.shape[1], taken.shape[0]), interpolation=cv2.INTER_AREA)
    low = cv2.inpaint(small, cv2.dilate(taken, np.ones((5, 5), np.uint8)) * 255, 7, cv2.INPAINT_TELEA)
    low = cv2.GaussianBlur(cv2.resize(low, (W, H), interpolation=cv2.INTER_CUBIC).astype(np.float32), (0, 0), 2 * k)
    full = img.astype(np.float32)
    shift = int((bw + 14) * k) * (1 if xs.min() - bw - 14 >= 0 else -1)
    fine = np.roll(full - cv2.GaussianBlur(full, (0, 0), 2 * k), shift, axis=1)
    m = cv2.resize(cv2.dilate(taken, np.ones((5, 5), np.uint8)), (W, H), interpolation=cv2.INTER_NEAREST).astype(np.float32)
    m = np.clip(cv2.GaussianBlur(m, (0, 0), 1.3 * k) * 1.5, 0, 1)[..., None]
    return np.clip(full * (1 - m) + (low + fine) * m, 0, 255).astype(np.uint8)


def _warp(M, x, y):
    den = M[2, 0] * x + M[2, 1] * y + M[2, 2]
    return ((M[0, 0] * x + M[0, 1] * y + M[0, 2]) / den).astype(np.float32), ((M[1, 0] * x + M[1, 1] * y + M[1, 2]) / den).astype(np.float32)


def _fill(frames, img, order, maps, valid, people, work, log, name):
    """A generator smears the ground round a fast mover, and that smear matches no picture, so it stays
    soft. Where the background holds still enough for one camera model to place the picture (a locked
    or gently moving camera), the picture itself shows what is behind the smear. Returns (plate, gain,
    offset, models, weight): the picture with its people covered, its colour change to the clip, one
    3x3 model per frame (NaN where there is none) and, per frame, how much of each pixel to take from
    the picture: round the people only, and never the people themselves or their hair."""
    h, w = frames.shape[1:3]
    hw, hh = maps.shape[3], maps.shape[2]
    own = order[0]
    taken = cv2.dilate((people[own] > 25).astype(np.uint8), cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (15, 15)))
    small_person = float(taken.mean()) < 0.02  # a small figure can be covered over; behind a large one nothing is known
    plate = _plate(img, taken) if small_person else img
    hidden = None if small_person else cv2.GaussianBlur(taken.astype(np.float32), (0, 0), 3)
    r, f0 = cv2.resize(img, (w, h), interpolation=cv2.INTER_AREA).astype(np.float32), frames[own].astype(np.float32)
    gain = np.float32([float(f0[..., c].std()) / (float(r[..., c].std()) or 1.0) for c in range(3)])
    offset = np.float32([float(f0[..., c].mean()) - gain[c] * float(r[..., c].mean()) for c in range(3)])
    ref_c = np.clip(cv2.resize(plate, (w, h), interpolation=cv2.INTER_AREA).astype(np.float32) * gain + offset, 0, 255)
    ref_soft = cv2.GaussianBlur(ref_c, (0, 0), 12)
    models = np.full((len(frames), 3, 3), np.nan, np.float64)
    weight = np.lib.format.open_memmap(work / f"anchor_{name}_fill.npy", mode="w+", dtype=np.uint8, shape=(len(frames), h, w))
    weight[:] = 0
    gx, gy = _grid(w, h)
    sx, sy = _grid(hw, hh)
    sx, sy = (sx + 0.5) * (w / hw) - 0.5, (sy + 0.5) * (h / hh) - 0.5
    rng = np.random.default_rng(0)
    prev, used = None, 0
    for n in order:
        a = people[n].astype(np.float32) / 255
        area = float((a > 0.5).sum())
        if area < 50:
            prev = None
            continue
        away = cv2.dilate((cv2.resize(people[n], (hw, hh)) > 25).astype(np.uint8), np.ones((31, 31), np.uint8)) == 0
        ok = (np.asarray(valid[n]) > 200) & away
        if int(ok.sum()) < 0.2 * hw * hh:
            prev = None
            continue
        pick = rng.choice(int(ok.sum()), min(6000, int(ok.sum())), replace=False)
        src = np.stack([sx[ok][pick], sy[ok][pick]], 1)
        dst = np.stack([maps[n, 0][ok][pick], maps[n, 1][ok][pick]], 1).astype(np.float32)
        M, inl = cv2.findHomography(src, dst, cv2.RANSAC, 1.5)
        if M is None or float(inl.mean()) < 0.85:
            prev = None
            continue
        px, py = _warp(M, src[:, 0], src[:, 1])
        if float(np.median(np.hypot(px - dst[:, 0], py - dst[:, 1]))) > STEADY_ERR:
            prev = None
            continue
        mx, my = _warp(M, gx, gy)
        fl = _low(frames[n], 2)
        d = np.minimum(
            np.abs(fl - cv2.remap(ref_soft, mx, my, cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)).max(axis=2),
            np.abs(fl - _low(cv2.remap(ref_c, mx, my, cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE), 2)).max(axis=2)
        )
        own_px = fl[a > 0.9]
        if len(own_px) > 50:  # the person's own colours: a spot far from all of them is not their hair
            own_px = own_px[rng.choice(len(own_px), min(4000, len(own_px)), replace=False)].astype(np.float32)
            _, _, cen = cv2.kmeans(own_px, min(6, len(own_px)), None, (cv2.TERM_CRITERIA_EPS + cv2.TERM_CRITERIA_MAX_ITER, 20, 1.0), 2, cv2.KMEANS_PP_CENTERS)
            far = np.min(np.stack([np.abs(fl - c).max(axis=2) for c in cen]), axis=0)
            d = d * np.clip((FILL_LIKE - far) / (FILL_LIKE * 0.5), 0, 1)
        # The halo is round a small, fast figure. A large one has none, and its outline is off by more pixels,
        # so there the fill would only eat flying hair and print the picture on an arm's edge.
        big = float(np.clip((FILL_BIG - area / (w * h)) / (FILL_BIG - FILL_SMALL), 0, 1))
        if big <= 0:
            prev = None
            continue
        reach = max(6.0, min(FILL_REACH * area**0.5, FILL_MAX * w))
        k = int(reach)
        zone = cv2.GaussianBlur(cv2.dilate((a > 0.1).astype(np.float32), cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (2 * k + 1, 2 * k + 1))), (0, 0), reach / 3)
        person = np.maximum(cv2.GaussianBlur(cv2.dilate(a, np.ones((5, 5), np.uint8)), (0, 0), 1) * 1.4, (d - FILL_LO) / (FILL_HI - FILL_LO))
        person = cv2.GaussianBlur(cv2.dilate(np.clip(person, 0, 1), cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (3, 3))), (0, 0), 1.2)
        inside = ((mx > 1) & (mx < w - 2) & (my > 1) & (my < h - 2)).astype(np.float32)
        wgt = np.clip(zone * 1.6, 0, 1) * (1 - person) * inside * big
        if hidden is not None:
            wgt *= 1 - np.clip(cv2.remap(hidden, mx, my, cv2.INTER_LINEAR, borderMode=cv2.BORDER_CONSTANT, borderValue=1) * 2, 0, 1)
        if prev is not None:
            wgt = 0.5 * wgt + 0.5 * prev
        prev = wgt
        models[n] = M
        weight[n] = np.clip(wgt * 255 + 0.5, 0, 255).astype(np.uint8)
        used += 1
    if not used:
        return None
    log.write(f"The area round people is filled from the {name} frame picture on {used} frames (steady background)\n")
    return plate, gain, offset, models, weight


def _keep_off(valid, people, count: int):
    """A picture with nobody in it shows the place, not the people in the clip: its detail stays off every
    person and a thin rim round them, where the motion match slips (a fern's texture on the edge of an arm)."""
    hh, hw = valid.shape[1:3]
    for n in range(count):
        m = (cv2.resize(people[n], (hw, hh), interpolation=cv2.INTER_AREA) > 25).astype(np.uint8)
        if not m.any():
            continue
        k = max(2, int(KEEP_OFF * float(m.sum()) ** 0.5))
        m = cv2.GaussianBlur(cv2.dilate(m, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (2 * k + 1, 2 * k + 1))).astype(np.float32), (0, 0), max(1.0, k / 2))
        valid[n] = (np.asarray(valid[n]).astype(np.float32) * (1 - np.clip(m * 1.5, 0, 1))).astype(np.uint8)


def _fit(img, frame, log, name):
    """The picture brought to the clip's framing. A generator may crop, scale or shift the picture it
    was given, so matching points between the picture and its frame give the placement (shift, scale,
    turn); the picture is then redrawn in the frame's shape at up to three times its size. With too
    few matching points, the centre crop of the clip's shape is used."""
    h, w = frame.shape[:2]
    k = min(1.0, 1600 / img.shape[1])
    small = cv2.resize(img, None, fx=k, fy=k, interpolation=cv2.INTER_AREA) if k < 1 else img
    try:
        sift = cv2.SIFT_create(4000)
        ka, da = sift.detectAndCompute(cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY), None)
        kb, db = sift.detectAndCompute(cv2.cvtColor(small, cv2.COLOR_BGR2GRAY), None)
        pairs = cv2.BFMatcher().knnMatch(da, db, k=2)
        good = [m for m, n2 in pairs if m.distance < 0.75 * n2.distance]
        if len(good) >= 25:
            src = np.float32([ka[m.queryIdx].pt for m in good])
            dst = np.float32([kb[m.trainIdx].pt for m in good]) / k
            M, inl = cv2.estimateAffinePartial2D(src, dst, method=cv2.RANSAC, ransacReprojThreshold=4.0)
            if M is not None and int(inl.sum()) >= 20:
                scale = float(np.hypot(M[0, 0], M[1, 0]))  # picture px per clip px
                gain = min(FIT_MAX, scale, FIT_WIDE / w)
                if gain < MIN_GAIN:
                    return img, None
                # frame px (at gain x) -> picture px
                A = M.copy()
                A[:, :2] /= gain
                size = (int(round(w * gain)), int(round(h * gain)))
                out = cv2.warpAffine(img, A, size, flags=cv2.INTER_LANCZOS4 | cv2.WARP_INVERSE_MAP, borderMode=cv2.BORDER_REPLICATE)
                # An upright picture reaches only a strip of a wide frame: which part of the frame it really shows.
                B = M.copy()
                B[:, :2] *= w / 320
                have = cv2.warpAffine(np.full(img.shape[:2], 255, np.uint8), B, (320, int(round(320 * h / w))), flags=cv2.INTER_LINEAR | cv2.WARP_INVERSE_MAP, borderMode=cv2.BORDER_CONSTANT, borderValue=0)
                log.write(f"The {name} picture sits in its frame at {scale:.2f}x ({int(inl.sum())} matching points)\n")
                return out, have
    except cv2.error:
        pass
    ar = img.shape[1] / img.shape[0]
    if abs(ar - w / h) > 0.03 * (w / h):
        if ar > w / h:
            nw = int(round(img.shape[0] * w / h))
            x0 = (img.shape[1] - nw) // 2
            img = img[:, x0 : x0 + nw]
        else:
            nh = int(round(img.shape[1] * h / w))
            y0 = (img.shape[0] - nh) // 2
            img = img[y0 : y0 + nh]
    return img, None


def _levels(canvas):
    """The picture at full, half, quarter... size, so a far view of it is read without shimmer."""
    out = [canvas]
    while out[-1].shape[1] > 1600:
        out.append(cv2.resize(out[-1], None, fx=0.5, fy=0.5, interpolation=cv2.INTER_AREA))
    return out


def _level(levels, per_px: float):
    """(image, scale) of the level to read when one output pixel spans per_px pixels of the full picture."""
    n = int(np.clip(np.floor(np.log2(max(per_px, 1.0))), 0, len(levels) - 1))
    return levels[n], 0.5**n


def _render(levels, c: float, H, w: int, h: int):
    """The picture as a frame would see it. H takes a frame pixel to its place in the picture at clip size;
    c is the picture's size over the clip's."""
    lv, f = _level(levels, c * float(abs(np.linalg.det(H[:2, :2]))) ** 0.5)
    k = c * f
    S = np.float64([[k, 0, 0.5 * k - 0.5], [0, k, 0.5 * k - 0.5], [0, 0, 1]])
    return cv2.warpPerspective(lv, S @ H, (w, h), flags=cv2.INTER_LINEAR | cv2.WARP_INVERSE_MAP, borderMode=cv2.BORDER_REPLICATE)


def _follow(frames, canvas, have, order, dis, maps, valid, log, name):
    """Lays the picture over every frame: one camera model per frame (a zoom, a pan, a push in), found
    against the picture itself and not against the frame before, so nothing drifts over a long move, then
    a small smooth correction for what a single model cannot hold (the side of a building). maps[n]
    (2, h/2, w/2) gets, for each pixel of frame n, where that spot is in the picture at clip size;
    valid[n] (h/2, w/2, uint8) how far to trust it."""
    h, w = frames.shape[1:3]
    hw, hh = maps.shape[3], maps.shape[2]
    c = canvas.shape[1] / w
    levels = _levels(canvas)
    gx, gy = _grid(w, h)
    have = np.full((h, w), 1, np.float32) if have is None else cv2.resize(have, (w, h), interpolation=cv2.INTER_LINEAR).astype(np.float32) / 255
    first = frames[order[0]]
    small = cv2.resize(levels[-1], (w, h), interpolation=cv2.INTER_AREA).astype(np.float32)
    m = have > 0.9
    if int(m.sum()) < 0.05 * w * h:
        log.write(f"The {name} picture reaches too little of its frame: not used\n")
        return False
    f0 = first.astype(np.float32)
    gain = np.float32([float(f0[..., i][m].std()) / (float(small[..., i][m].std()) or 1.0) for i in range(3)])
    offset = np.float32([float(f0[..., i][m].mean()) - gain[i] * float(small[..., i][m].mean()) for i in range(3)])
    H = np.eye(3)
    pick = (slice(4, None, 8), slice(4, None, 8))
    px0, py0 = gx[pick].ravel(), gy[pick].ravel()
    prev_gray, shown, done = None, None, 0
    for k, n in enumerate(order):
        frame = frames[n]
        gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
        if k:
            f = dis.calc(gray, prev_gray, None)
            back = cv2.remap(prev_gray, gx + f[..., 0], gy + f[..., 1], cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)
            err = cv2.GaussianBlur(cv2.absdiff(back, gray).astype(np.float32), (0, 0), 2)
            if float(np.clip(1 - (err - STEP_LO) / (STEP_HI - STEP_LO), 0, 1).mean()) < CUT_SHARE:
                log.write(f"The {name} picture is followed up to a cut at frame {n}\n")
                break
        lost = False
        for _ in range(3):
            pred = np.clip(_render(levels, c, H, w, h).astype(np.float32) * gain + offset, 0, 255)
            f = dis.calc(gray, cv2.cvtColor(pred.astype(np.uint8), cv2.COLOR_BGR2GRAY), None)
            seen = cv2.warpPerspective(have, H, (w, h), flags=cv2.INTER_LINEAR | cv2.WARP_INVERSE_MAP, borderMode=cv2.BORDER_CONSTANT, borderValue=0)
            ok = (_matching(cv2.remap(pred, gx + f[..., 0], gy + f[..., 1], cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE), frame) * seen)[pick].ravel() > 0.6
            if int(ok.sum()) < 150:
                lost = True
                break
            qx, qy = _warp(H, px0[ok] + f[pick][..., 0].ravel()[ok], py0[ok] + f[pick][..., 1].ravel()[ok])
            Hn, inl = cv2.findHomography(np.stack([px0[ok], py0[ok]], 1), np.stack([qx, qy], 1).astype(np.float32), cv2.RANSAC, 2.5)
            if Hn is None or float(inl.mean()) < 0.25:
                lost = True
                break
            moved = float(np.abs(f[pick].reshape(-1, 2)[ok][inl.ravel() > 0]).mean())
            H = Hn
            if moved < 0.15:
                break
        if lost:
            log.write(f"The {name} picture is followed up to frame {n}, where the view no longer lines up with it\n")
            break
        pred = np.clip(_render(levels, c, H, w, h).astype(np.float32) * gain + offset, 0, 255)
        f = dis.calc(gray, cv2.cvtColor(pred.astype(np.uint8), cv2.COLOR_BGR2GRAY), None)
        now = _matching(cv2.remap(pred, gx + f[..., 0], gy + f[..., 1], cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE), frame)
        # The correction is kept smooth and only where it found a match: a jittery one bends straight lines.
        fx = cv2.GaussianBlur(f[..., 0] * now, (0, 0), 5) / (cv2.GaussianBlur(now, (0, 0), 5) + 1e-3)
        fy = cv2.GaussianBlur(f[..., 1] * now, (0, 0), 5) / (cv2.GaussianBlur(now, (0, 0), 5) + 1e-3)
        mx, my = _warp(H, gx + fx, gy + fy)
        mx, my = mx.astype(np.float32), my.astype(np.float32)
        inside = ((mx > 1) & (mx < w - 2) & (my > 1) & (my < h - 2)).astype(np.float32)
        seen = cv2.remap(have, mx, my, cv2.INTER_LINEAR, borderMode=cv2.BORDER_CONSTANT, borderValue=0)
        # How many of the picture's pixels each pixel of this frame gets: after a zoom in, fewer than its own.
        finer = c * float(abs(np.linalg.det(H[:2, :2]))) ** 0.5
        now = now * inside * seen * float(np.clip((finer - GAIN_LO) / (GAIN_HI - GAIN_LO), 0, 1))
        # Trust changes slowly, so a spot does not flip between the picture and the upscale.
        shown = now if shown is None else np.minimum(now + 0.15, 0.7 * shown + 0.3 * now)
        if k == 0:
            start = float(now.sum()) / max(float((inside * seen).sum()), 0.1 * w * h)
            if start < MIN_START:
                log.write(f"The {name} picture matches only {start:.0%} of the part of its frame it reaches: not used\n")
                return False
        maps[n, 0] = cv2.resize(mx, (hw, hh), interpolation=cv2.INTER_AREA)
        maps[n, 1] = cv2.resize(my, (hw, hh), interpolation=cv2.INTER_AREA)
        valid[n] = np.clip(cv2.resize(shown, (hw, hh), interpolation=cv2.INTER_AREA) * 255, 0, 255).astype(np.uint8)
        prev_gray = gray
        done += 1
    return done > 0


def prepare(src_frames, total: int, w: int, h: int, refs: dict, work: Path, log, fill: bool = True):
    """refs maps "first" and/or "last" to picture files. Returns an Anchors, or None when no picture is usable.
    src_frames yields the clip's frames (BGR, w x h)."""
    pics, pending = {}, {}
    for name, path in refs.items():
        img = cv2.imread(str(path), cv2.IMREAD_COLOR) if path else None
        if img is None:
            continue
        if img.shape[1] < MIN_GAIN * w:
            log.write(f"The {name} picture is {img.shape[1]} px wide, no sharper than the clip: not used\n")
            continue
        pending[name] = img
    if not pending:
        return None
    frames = np.lib.format.open_memmap(work / "anchor_frames.npy", mode="w+", dtype=np.uint8, shape=(total, h, w, 3))
    count = 0
    for frame in src_frames:
        if count >= total:
            break
        frames[count] = frame
        count += 1
    if count < 2:
        return None
    for name, img in pending.items():
        pics[name] = _fit(img, frames[0 if name == "first" else count - 1], log, name)
    hw, hh = w // 2, h // 2
    dis = cv2.DISOpticalFlow_create(cv2.DISOPTICAL_FLOW_PRESET_MEDIUM)
    out, fills = {}, {}
    people = people_masks(frames, count, work, log) if fill else None
    for name, (img, have) in pics.items():
        maps = np.lib.format.open_memmap(work / f"anchor_{name}_map.npy", mode="w+", dtype=np.float32, shape=(count, 2, hh, hw))
        valid = np.lib.format.open_memmap(work / f"anchor_{name}_valid.npy", mode="w+", dtype=np.uint8, shape=(count, hh, hw))
        valid[:] = 0
        order = list(range(count)) if name == "first" else list(range(count - 1, -1, -1))
        small = cv2.resize(img, (w, h), interpolation=cv2.INTER_AREA)
        if _follow(frames, img, have, order, dis, maps, valid, log, name):
            share = [float(valid[n].mean()) / 255 for n in (order[0], order[len(order) // 2], order[-1])]
            log.write(f"Detail from the {name} frame picture ({img.shape[1]}x{img.shape[0]}): covers {share[0]:.0%} of its own frame, {share[1]:.0%} halfway, {share[2]:.0%} at the far end\n")
            out[name] = (img, maps, valid)
            if people is not None:
                # A picture of the empty place must stay off the people in the clip; the shot's own frame shows them.
                model = people_model(log)
                if model is None or float((person_mask(model, small) > 127).mean()) < 0.0005:
                    _keep_off(valid, people, count)
                got = _fill(frames[:count], img, order, maps, valid, people, work, log, name)
                if got:
                    fills[name] = got
        log.flush()
    del frames
    try:
        (work / "anchor_frames.npy").unlink()
    except OSError:
        pass
    return Anchors(out, count, w, h, fills) if out else None


class Anchors:
    def __init__(self, items: dict, count: int, w: int, h: int, fills: dict | None = None):
        self.items, self.count, self.w, self.h = items, count, w, h
        self.fills = fills or {}  # name -> (plate, gain, offset, models, weight), see _fill
        self.plates = {}  # name -> the covered picture at output size, in the clip's colours
        self.levels = {}  # name -> the picture at full, half, quarter... size, built on first use
        self.grid = None

    def _picture(self, name: str, n: int, W: int, H: int):
        """The picture laid over frame n at output size (float32), read at the size that suits how far
        the frame has zoomed, so a 4K still keeps giving real detail deep into a zoom."""
        img, maps, _ = self.items[name]
        if name not in self.levels:
            self.levels[name] = _levels(img)
        c = img.shape[1] / self.w
        mx = cv2.resize(np.asarray(maps[n, 0], np.float32), (W, H), interpolation=cv2.INTER_LINEAR)
        my = cv2.resize(np.asarray(maps[n, 1], np.float32), (W, H), interpolation=cv2.INTER_LINEAR)
        step = float(np.median(np.abs(np.diff(mx[:: H // 8 or 1], axis=1)))) + float(np.median(np.abs(np.diff(my[:, :: W // 8 or 1], axis=0))))
        lv, f = _level(self.levels[name], c * step / 2)  # picture pixels per output pixel
        k = c * f
        return cv2.remap(lv, (mx + 0.5) * k - 0.5, (my + 0.5) * k - 0.5, cv2.INTER_CUBIC, borderMode=cv2.BORDER_REPLICATE).astype(np.float32)

    def apply(self, img, n: int, amount: float = 1.0, detail_sigma: float = DETAIL_SIGMA):
        """Returns frame n (the upscaled BGR image) with the pictures' fine detail where they match."""
        if n >= self.count:
            return img
        H, W = img.shape[:2]
        sigma = detail_sigma * W / 3840
        acc = np.zeros((H, W, 3), np.float32)
        wsum = np.zeros((H, W), np.float32)
        cover = np.zeros((H, W), np.float32)
        for name, (_, maps, valid) in self.items.items():
            v = valid[n]
            if int(v.max()) < 8:
                continue
            # Nearer in time counts for more; the fourth power makes each spot take one picture, not a blur of two.
            t = n / max(1, self.count - 1)
            near = (1 - t) if name == "first" else t
            vv = cv2.resize(v.astype(np.float32) / 255, (W, H), interpolation=cv2.INTER_LINEAR)
            pic = self._picture(name, n, W, H)
            d = pic - cv2.GaussianBlur(pic, (0, 0), sigma)
            wgt = (vv * (0.15 + near)) ** 4
            acc += d * wgt[..., None]
            wsum += wgt
            cover = np.maximum(cover, vv)
        if cover.any():
            cur = img.astype(np.float32)
            d_cur = cur - cv2.GaussianBlur(cur, (0, 0), sigma)
            d_ref = acc / np.maximum(wsum, 1e-6)[..., None]
            a = (np.clip(amount, 0, 1) * cover)[..., None]
            img = np.clip(cur + a * (d_ref - d_cur) + 0.5, 0, 255).astype(np.uint8)
        return self.fill(img, n, amount)

    def fill(self, img, n: int, amount: float = 1.0):
        """Returns frame n with the smeared area round its people taken from the pictures (see _fill)."""
        if n >= self.count or not self.fills:
            return img
        H, W = img.shape[:2]
        s = W / self.w
        t = n / max(1, self.count - 1)
        left = None
        for name in sorted(self.fills, key=lambda k: t if k == "first" else 1 - t):  # the nearer picture first
            plate, gain, offset, models, weight = self.fills[name]
            wn = weight[n]
            if np.isnan(models[n, 0, 0]) or int(wn.max()) < 3:
                continue
            ys, xs = np.nonzero(wn > 2)
            x0, x1 = int(xs.min() * s), min(W, int((xs.max() + 1) * s) + 1)
            y0, y1 = int(ys.min() * s), min(H, int((ys.max() + 1) * s) + 1)
            if name not in self.plates:
                self.plates[name] = np.clip(cv2.resize(plate, (W, H), interpolation=cv2.INTER_LANCZOS4).astype(np.float32) * gain + offset, 0, 255)
            a = cv2.resize(wn.astype(np.float32) / 255, (W, H), interpolation=cv2.INTER_LINEAR)[y0:y1, x0:x1] * float(np.clip(amount, 0, 1))
            if left is not None:
                a = a * left[y0:y1, x0:x1]
            gx, gy = np.meshgrid(np.arange(x0, x1, dtype=np.float32), np.arange(y0, y1, dtype=np.float32))
            qx, qy = _warp(models[n], (gx + 0.5) / s - 0.5, (gy + 0.5) / s - 0.5)
            pic = cv2.remap(self.plates[name], (qx + 0.5) * s - 0.5, (qy + 0.5) * s - 0.5, cv2.INTER_CUBIC, borderMode=cv2.BORDER_REPLICATE)
            img = img.copy()
            img[y0:y1, x0:x1] = np.clip(img[y0:y1, x0:x1] * (1 - a[..., None]) + pic * a[..., None] + 0.5, 0, 255).astype(np.uint8)
            if left is None:
                left = np.ones((H, W), np.float32)
            left[y0:y1, x0:x1] *= 1 - a
        return img
