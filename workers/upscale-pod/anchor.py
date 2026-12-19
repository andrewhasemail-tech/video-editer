"""Photo anchors: real detail from the shot's own first and last frame pictures.

AI video is usually made from a first (and often a last) frame picture that is much sharper than
the clip. An upscaler has to invent fine detail, and invents it again for every batch of frames,
which shows as shimmer and a painted look. When the picture is available there is nothing to
invent: this module follows the motion through the clip (optical flow at source size, chained
frame to frame), so for every pixel of every frame it knows where that spot is in the picture,
and puts the picture's own fine detail there. The detail is the same from frame to frame, moved
with the image, so it cannot shimmer.

Only fine detail is taken (what the clip is too small to hold). Colour, light and shapes stay the
upscaled frame's. Where the picture does not show the spot (something newly uncovered, a person
who has moved, after a cut), the upscaled frame is left as it is. With two pictures, each pixel
takes the nearer one in time that still matches.

prepare() runs once per job and writes the maps to disk; Anchors.apply() is called per frame.
"""
from pathlib import Path

import cv2
import numpy as np

MIN_GAIN = 1.25  # a picture must be at least this much wider than the clip to be worth using
MIN_START = 0.35  # share of the frame the picture must match on its own frame, or it is not from this shot
ERR_LO, ERR_HI = 9.0, 22.0  # colour difference (0-255, blurred) where a spot counts as matching, and as not
STEP_LO, STEP_HI = 10.0, 28.0  # the same for one step of motion (frame to frame)
CUT_SHARE = 0.2  # a step where less than this share of the frame follows the motion is a cut
DETAIL_SIGMA = 5.0  # px at 3840 wide: detail finer than this comes from the picture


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
                gain = min(3.0, scale)
                if gain < MIN_GAIN:
                    return img
                # frame px (at gain x) -> picture px
                A = M.copy()
                A[:, :2] /= gain
                out = cv2.warpAffine(img, A, (int(round(w * gain)), int(round(h * gain))), flags=cv2.INTER_LANCZOS4 | cv2.WARP_INVERSE_MAP, borderMode=cv2.BORDER_REPLICATE)
                log.write(f"The {name} picture sits in its frame at {scale:.2f}x ({int(inl.sum())} matching points)\n")
                return out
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
    return img


def _chain(frames, ref_small, order, dis, maps, valid, log, name):
    """Walks the clip from the picture's own frame outwards. maps[n] (2, h/2, w/2, float16) gets, for
    each pixel of frame n, where that spot is in the picture; valid[n] (h/2, w/2, uint8) how far to trust it."""
    h, w = frames.shape[1:3]
    gx, gy = _grid(w, h)
    first = frames[order[0]]
    ref_c = _match_colour(ref_small, first)
    gray = cv2.cvtColor(first, cv2.COLOR_BGR2GRAY)
    f = dis.calc(gray, cv2.cvtColor(ref_c.astype(np.uint8), cv2.COLOR_BGR2GRAY), None)
    mx, my = gx + f[..., 0], gy + f[..., 1]
    alive = np.ones((h, w), np.float32)
    start = float(_matching(cv2.remap(ref_c, mx, my, cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE), first).mean())
    if start < MIN_START:
        log.write(f"The {name} picture matches only {start:.0%} of its frame: not used\n")
        return False
    prev_gray, shown = gray, None
    for k, n in enumerate(order):
        frame = frames[n]
        gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
        if k:
            f = dis.calc(gray, prev_gray, None)  # for each pixel of this frame, where it was in the one before
            px, py = gx + f[..., 0], gy + f[..., 1]
            back = cv2.remap(prev_gray, px, py, cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)
            err = cv2.GaussianBlur(cv2.absdiff(back, gray).astype(np.float32), (0, 0), 2)
            step = np.clip(1 - (err - STEP_LO) / (STEP_HI - STEP_LO), 0, 1)
            if float(step.mean()) < CUT_SHARE:
                log.write(f"The {name} picture is followed up to a cut at frame {n}\n")
                break
            mx = cv2.remap(mx, px, py, cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)
            my = cv2.remap(my, px, py, cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)
            alive = cv2.remap(alive, px, py, cv2.INTER_LINEAR, borderMode=cv2.BORDER_CONSTANT, borderValue=0) * step
        inside = ((mx > 1) & (mx < w - 2) & (my > 1) & (my < h - 2)).astype(np.float32)
        now = _matching(cv2.remap(ref_c, mx, my, cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE), frame) * alive * inside
        # Trust changes slowly along the motion, so a spot does not flip between the picture and the upscale.
        shown = now if shown is None else np.minimum(now + 0.15, 0.7 * cv2.remap(shown, px, py, cv2.INTER_LINEAR, borderMode=cv2.BORDER_CONSTANT, borderValue=0) + 0.3 * now)
        hw, hh = maps.shape[3], maps.shape[2]
        maps[n, 0] = cv2.resize(mx, (hw, hh), interpolation=cv2.INTER_AREA)
        maps[n, 1] = cv2.resize(my, (hw, hh), interpolation=cv2.INTER_AREA)
        valid[n] = np.clip(cv2.resize(shown, (hw, hh), interpolation=cv2.INTER_AREA) * 255, 0, 255).astype(np.uint8)
        prev_gray = gray
    return True


def prepare(src_frames, total: int, w: int, h: int, refs: dict, work: Path, log):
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
    out = {}
    for name, img in pics.items():
        maps = np.lib.format.open_memmap(work / f"anchor_{name}_map.npy", mode="w+", dtype=np.float16, shape=(count, 2, hh, hw))
        valid = np.lib.format.open_memmap(work / f"anchor_{name}_valid.npy", mode="w+", dtype=np.uint8, shape=(count, hh, hw))
        valid[:] = 0
        order = list(range(count)) if name == "first" else list(range(count - 1, -1, -1))
        small = cv2.resize(img, (w, h), interpolation=cv2.INTER_AREA)
        if _chain(frames, small, order, dis, maps, valid, log, name):
            share = [float(valid[n].mean()) / 255 for n in (order[0], order[len(order) // 2], order[-1])]
            log.write(f"Detail from the {name} frame picture ({img.shape[1]}x{img.shape[0]}): covers {share[0]:.0%} of its own frame, {share[1]:.0%} halfway, {share[2]:.0%} at the far end\n")
            out[name] = (img, maps, valid)
        log.flush()
    del frames
    try:
        (work / "anchor_frames.npy").unlink()
    except OSError:
        pass
    return Anchors(out, count, w, h) if out else None


class Anchors:
    def __init__(self, items: dict, count: int, w: int, h: int):
        self.items, self.count, self.w, self.h = items, count, w, h
        self.detail = {}  # name -> the picture's fine detail at output size (float32), built on first use
        self.grid = None

    def _detail(self, name: str, W: int, H: int, sigma: float):
        if self.detail.get(name, (0, None))[0] != sigma:
            big = cv2.resize(self.items[name][0], (W, H), interpolation=cv2.INTER_LANCZOS4).astype(np.float32)
            self.detail[name] = (sigma, big - cv2.GaussianBlur(big, (0, 0), sigma))
        return self.detail[name][1]

    def apply(self, img, n: int, amount: float = 1.0, detail_sigma: float = DETAIL_SIGMA):
        """Returns frame n (the upscaled BGR image) with the pictures' fine detail where they match."""
        if n >= self.count:
            return img
        H, W = img.shape[:2]
        sigma = detail_sigma * W / 3840
        sx, sy = W / self.w, H / self.h
        acc = np.zeros((H, W, 3), np.float32)
        wsum = np.zeros((H, W), np.float32)
        cover = np.zeros((H, W), np.float32)
        for name, (_, maps, valid) in self.items.items():
            v = valid[n]
            if not v.any():
                continue
            # Nearer in time counts for more; the fourth power makes each spot take one picture, not a blur of two.
            t = n / max(1, self.count - 1)
            near = (1 - t) if name == "first" else t
            vv = cv2.resize(v.astype(np.float32) / 255, (W, H), interpolation=cv2.INTER_LINEAR)
            mx = cv2.resize(maps[n, 0].astype(np.float32), (W, H), interpolation=cv2.INTER_LINEAR) * sx
            my = cv2.resize(maps[n, 1].astype(np.float32), (W, H), interpolation=cv2.INTER_LINEAR) * sy
            d = cv2.remap(self._detail(name, W, H, sigma), mx, my, cv2.INTER_CUBIC, borderMode=cv2.BORDER_REPLICATE)
            wgt = (vv * (0.15 + near)) ** 4
            acc += d * wgt[..., None]
            wsum += wgt
            cover = np.maximum(cover, vv)
        if not cover.any():
            return img
        cur = img.astype(np.float32)
        d_cur = cur - cv2.GaussianBlur(cur, (0, 0), sigma)
        d_ref = acc / np.maximum(wsum, 1e-6)[..., None]
        a = (np.clip(amount, 0, 1) * cover)[..., None]
        return np.clip(cur + a * (d_ref - d_cur) + 0.5, 0, 255).astype(np.uint8)
