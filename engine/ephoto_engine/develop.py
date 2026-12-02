"""Image editor ("develop") rendering: retouch, geometry, tone and colour.

The editor previews everything live in WebGL (renderer/src/lib/developGL.js) on a
~2400 px proxy. This module
  * makes that proxy and applies the retouch strokes to it (``preview``), and
  * renders the same edit at full size into ``edited.jpg`` (``render``), which then
    goes through background removal like any original.

The tone maths below is a line-by-line mirror of the GLSL in developGL.js: keep the
two in step (`node scripts/develop-parity/check.mjs` compares them). Geometry arrives as a finished 3x3
matrix computed by shared/develop.js, so there is only one implementation of it.
"""
from __future__ import annotations

import hashlib
import json
import math
import os
import threading
from collections import OrderedDict
from typing import Any, Dict, List, Optional, Tuple

import cv2
import numpy as np

from . import imageio

LUMA = np.array([0.2126, 0.7152, 0.0722], np.float32)
PROXY_MAX_SIDE = 2400
BLUR_DOWNSCALE = 4  # the clarity blur is computed at 1/4 size (same in the browser)
CLARITY_SIGMA = 0.015  # of the long side

_lock = threading.Lock()
_proxies: "OrderedDict[str, Tuple[float, np.ndarray, int, int]]" = OrderedDict()
_states: "OrderedDict[Tuple[str, str], np.ndarray]" = OrderedDict()


# ============================================================== tone (mirror of GLSL)

def _smoothstep(e0: float, e1: float, x: np.ndarray) -> np.ndarray:
    t = np.clip((x - e0) / (e1 - e0), 0.0, 1.0)
    return t * t * (3.0 - 2.0 * t)


def tone(c: np.ndarray, ls: np.ndarray, lb: np.ndarray, uv: Optional[Tuple[np.ndarray, np.ndarray]],
         adj: Dict[str, Any]) -> np.ndarray:
    """c: HxWx3 float32 gamma-encoded 0..1 (after denoise/sharpen); ls / lb: luma of the raw and
    blurred source; uv: output-normalised coordinates for the vignette. Returns clipped 0..1."""
    k = {key: float(adj.get(key, 0) or 0) / 100.0 for key in (
        "exposure", "contrast", "highlights", "shadows", "whites", "blacks", "temperature", "tint",
        "vibrance", "saturation", "clarity", "vignette")}

    lin = np.power(np.maximum(c, 0.0), 2.2)
    lin[..., 0] *= 1.0 + 0.18 * k["temperature"]
    lin[..., 2] *= 1.0 - 0.18 * k["temperature"]
    lin[..., 1] *= 1.0 - 0.12 * k["tint"]
    lin *= 2.0 ** (2.0 * k["exposure"])
    c = np.power(np.maximum(lin, 0.0), 1.0 / 2.2)

    ct = k["contrast"]
    if ct >= 0:
        cc = np.clip(c, 0.0, 1.0)
        c = c + (cc * cc * (3.0 - 2.0 * cc) - c) * ct
    else:
        c = c + ((0.5 + (c - 0.5) * 0.55) - c) * (-ct)

    L = c @ LUMA
    ms = 1.0 - _smoothstep(0.0, 0.55, L)
    mh = _smoothstep(0.45, 1.0, L)
    c = c + (0.28 * (k["shadows"] * ms + k["highlights"] * mh))[..., None]

    bp = -0.12 * k["blacks"]
    wp = 1.0 - 0.2 * k["whites"]
    c = (c - bp) / (wp - bp)

    if k["clarity"] != 0:
        L = np.clip(c @ LUMA, 0.0, 1.0)
        mid = 1.0 - np.abs(2.0 * L - 1.0)
        c = c + (k["clarity"] * 0.9 * (ls - lb) * (0.35 + 0.65 * mid))[..., None]

    L = (c @ LUMA)[..., None]
    sat = np.clip(c.max(axis=2) - c.min(axis=2), 0.0, 1.0)[..., None]
    f = 1.0 + k["saturation"]
    if k["vibrance"] >= 0:
        f = f * (1.0 + k["vibrance"] * (1.0 - sat))
    else:
        f = f * (1.0 + 0.6 * k["vibrance"])
    c = L + (c - L) * f
    if adj.get("mono"):
        c = np.repeat((c @ LUMA)[..., None], 3, axis=2)

    if k["vignette"] != 0 and uv is not None:
        u, v = uv
        d = np.sqrt(((u - 0.5) * 2.0) ** 2 + ((v - 0.5) * 2.0) ** 2) / math.sqrt(2.0)
        m = _smoothstep(0.35, 1.0, d)[..., None]
        g = k["vignette"]
        c = c * (1.0 + g * 0.75 * m) if g < 0 else c + (1.0 - c) * g * 0.75 * m
    return np.clip(c, 0.0, 1.0)


def _neighbours(padded: np.ndarray, o: int, h: int, w: int):
    """9 taps (centre first, then 4 edge and 4 corner neighbours) at offset o from a padded array."""
    taps = []
    for dy, dx in ((0, 0), (0, -1), (0, 1), (-1, 0), (1, 0), (-1, -1), (-1, 1), (1, -1), (1, 1)):
        y0, x0 = o + dy * o, o + dx * o
        taps.append(padded[y0:y0 + h, x0:x0 + w])
    return taps


def detail(src: np.ndarray, padded: np.ndarray, o: int, denoise: float, sharpen: float) -> np.ndarray:
    """Edge-preserving smoothing + unsharp mask from a 3x3 neighbourhood (mirror of the shader)."""
    h, w = src.shape[:2]
    taps = _neighbours(padded, o, h, w)
    s0 = taps[0]
    col = s0
    if denoise > 0:
        acc = s0.copy()
        wsum = np.ones((h, w, 1), np.float32)
        for i, n in enumerate(taps[1:]):
            d = n - s0
            wt = np.exp(-np.sum(d * d, axis=2, keepdims=True) / (2 * 0.08 ** 2)) * (0.7 if i >= 4 else 1.0)
            acc += wt * n
            wsum += wt
        col = s0 + (acc / wsum - s0) * denoise
    if sharpen > 0:
        box = sum(taps) / 9.0
        col = col + sharpen * 1.5 * (s0 - box)
    return col


def blurred_source(rgb_u8: np.ndarray) -> np.ndarray:
    """Clarity base: normalised-convolution Gaussian blur of a 1/4-size copy (edges not darkened)."""
    h, w = rgb_u8.shape[:2]
    sw, sh = max(1, round(w / BLUR_DOWNSCALE)), max(1, round(h / BLUR_DOWNSCALE))
    small = cv2.resize(rgb_u8, (sw, sh), interpolation=cv2.INTER_AREA).astype(np.float32) / 255.0
    sigma = max(0.5, CLARITY_SIGMA * max(w, h) / BLUR_DOWNSCALE)
    num = cv2.GaussianBlur(small, (0, 0), sigma, borderType=cv2.BORDER_CONSTANT)
    den = cv2.GaussianBlur(np.ones((sh, sw), np.float32), (0, 0), sigma, borderType=cv2.BORDER_CONSTANT)
    return num / np.maximum(den, 1e-6)[..., None]


# ============================================================================ retouch

def _stroke_px(s: Dict[str, Any], w: int, h: int) -> Dict[str, Any]:
    L = max(w, h)
    out = {"t": s["t"], "r": max(1.0, float(s["r"]) * L), "p": [(float(x) * w, float(y) * h) for x, y in s["p"]]}
    if s.get("src") is not None:
        out["src"] = (float(s["src"][0]) * w, float(s["src"][1]) * h)
    return out


def _stroke_mask(shape: Tuple[int, int], pts: List[Tuple[float, float]], r: float) -> np.ndarray:
    m = np.zeros(shape, np.uint8)
    ipts = [(int(round(x)), int(round(y))) for x, y in pts]
    rad = max(1, int(round(r)))
    for p in ipts:
        cv2.circle(m, p, rad, 255, -1, cv2.LINE_AA)
    for a, b in zip(ipts, ipts[1:]):
        cv2.line(m, a, b, 255, 2 * rad, cv2.LINE_AA)
    return m


def _bbox(mask: np.ndarray) -> Optional[Tuple[int, int, int, int]]:
    ys, xs = np.nonzero(mask)
    if len(xs) == 0:
        return None
    return int(xs.min()), int(ys.min()), int(xs.max()) + 1, int(ys.max()) + 1


def find_source(img: np.ndarray, mask: np.ndarray) -> Optional[Tuple[int, int]]:
    """Pick a nearby patch whose surroundings match the area to remove (like a heal brush)."""
    h, w = mask.shape
    bb = _bbox(mask)
    if bb is None:
        return None
    x0, y0, x1, y1 = bb
    bw, bh = x1 - x0, y1 - y0
    k = max(3, int(round(max(bw, bh) * 0.12)) | 1)
    m_bin = (mask > 127).astype(np.uint8)
    dil = cv2.dilate(m_bin, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (k, k)))
    ring = (dil > 0) & (m_bin == 0)
    ry, rx = np.nonzero(ring)
    my, mx = np.nonzero(m_bin)
    if len(rx) < 4:
        return None
    imgf = img.astype(np.int16)
    ring_px = imgf[ry, rx]
    ring_mean = ring_px.mean(axis=0)
    ring_std = ring_px.std(axis=0).mean()
    size = max(bw, bh)
    best, best_score = None, float("inf")
    for i in range(24):
        a = 2 * math.pi * i / 24
        ca, sa = math.cos(a), math.sin(a)
        # shortest move in this direction that clears the area (plus its ring)
        d_min = min((bw + k) / abs(ca) if abs(ca) > 1e-6 else float("inf"), (bh + k) / abs(sa) if abs(sa) > 1e-6 else float("inf"))
        for f in (1.0, 1.25, 1.6, 2.1):
            d = f * d_min
            dx, dy = int(round(ca * d)), int(round(sa * d))
            # the source patch must be inside the picture (its ring may be cut by the edge,
            # exactly like the target's when the finger comes in from the side)
            if x0 + dx < 0 or y0 + dy < 0 or x1 + dx > w or y1 + dy > h:
                continue
            # the source must not overlap the area being removed
            sx, sy = mx + dx, my + dy
            if dil[sy, sx].any():
                continue
            ok = (ry + dy >= 0) & (ry + dy < h) & (rx + dx >= 0) & (rx + dx < w)
            if ok.sum() < max(4, 0.5 * len(rx)):
                continue
            src_ring = imgf[ry[ok] + dy, rx[ok] + dx]
            score = float(np.abs(src_ring - ring_px[ok]).mean())
            inner = imgf[sy, sx]
            score += 0.5 * float(np.abs(inner.mean(axis=0) - ring_mean).mean())
            score += 0.35 * abs(float(inner.std(axis=0).mean()) - ring_std)
            score += 1.5 * d / max(1.0, size)  # prefer close sources
            if score < best_score:
                best, best_score = (dx, dy), score
    return best


def _clone_poisson(img: np.ndarray, mask: np.ndarray, off: Tuple[int, int]) -> None:
    """Seamless (Poisson) clone of the area under ``mask`` from ``img`` shifted by ``off``, in place."""
    h, w = mask.shape
    # grow 2 px so the Poisson boundary sits just outside the anti-aliased edge of the stroke
    mb = cv2.dilate((mask > 127).astype(np.uint8), np.ones((3, 3), np.uint8), iterations=2)
    bb = _bbox(mb)
    if bb is None:
        return
    x0, y0, x1, y1 = bb
    dx, dy = off
    if x0 + dx < 0 or y0 + dy < 0 or x1 + dx > w or y1 + dy > h:
        return _clone_matched(img, mask, off)
    pad = 12
    # region holding both target and source, plus a margin
    rx0 = max(0, min(x0, x0 + dx) - 8)
    ry0 = max(0, min(y0, y0 + dy) - 8)
    rx1 = min(w, max(x1, x1 + dx) + 8)
    ry1 = min(h, max(y1, y1 + dy) + 8)
    roi = img[ry0:ry1, rx0:rx1]
    roi_p = cv2.copyMakeBorder(roi, pad, pad, pad, pad, cv2.BORDER_REFLECT)
    m_roi = mask[ry0:ry1, rx0:rx1]
    src_mask = np.zeros(roi_p.shape[:2], np.uint8)
    # the mask placed over the SOURCE location inside the padded roi
    ty0, tx0 = y0 - ry0 + pad, x0 - rx0 + pad
    sy0, sx0 = ty0 + dy, tx0 + dx
    mh, mw = y1 - y0, x1 - x0
    src_mask[sy0:sy0 + mh, sx0:sx0 + mw] = mb[y0:y1, x0:x1] * 255
    center = (tx0 + mw // 2, ty0 + mh // 2)
    try:
        out = cv2.seamlessClone(roi_p, roi_p, src_mask, center, cv2.NORMAL_CLONE)
    except cv2.error:
        return _inpaint(img, mask)
    res = out[pad:-pad, pad:-pad]
    a = (cv2.GaussianBlur(m_roi.astype(np.float32) / 255.0, (0, 0), 1.0))[..., None]
    roi[:] = (res.astype(np.float32) * a + roi.astype(np.float32) * (1 - a) + 0.5).astype(np.uint8)


def _clone_matched(img: np.ndarray, mask: np.ndarray, off: Tuple[int, int]) -> None:
    """Feathered copy from the offset with the colour matched to the surroundings. Used where the
    area touches the picture edge: there is no border all round for a Poisson clone to work from."""
    h, w = mask.shape
    mb = (mask > 127).astype(np.uint8)
    bb = _bbox(mb)
    if bb is None:
        return
    dx, dy = off
    k = max(3, int(round(max(bb[2] - bb[0], bb[3] - bb[1]) * 0.12)) | 1)
    dil = cv2.dilate(mb, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (k, k)))
    ring = (dil > 0) & (mb == 0)
    ry, rx = np.nonzero(ring)
    ok = (ry + dy >= 0) & (ry + dy < h) & (rx + dx >= 0) & (rx + dx < w)
    ry, rx = ry[ok], rx[ok]
    shift = (img[ry, rx].astype(np.float32) - img[ry + dy, rx + dx].astype(np.float32)).mean(axis=0) if len(rx) else np.zeros(3, np.float32)
    x0, y0, x1, y1 = _bbox(dil)
    roi = img[y0:y1, x0:x1]
    ys = np.clip(np.arange(y0, y1) + dy, 0, h - 1)
    xs = np.clip(np.arange(x0, x1) + dx, 0, w - 1)
    src = img[ys][:, xs].astype(np.float32) + shift
    a = cv2.GaussianBlur(cv2.dilate(mb, np.ones((3, 3), np.uint8)).astype(np.float32), (0, 0), max(1.0, k / 4))[y0:y1, x0:x1, None]
    roi[:] = np.clip(src * a + roi.astype(np.float32) * (1 - a) + 0.5, 0, 255).astype(np.uint8)


def _inpaint(img: np.ndarray, mask: np.ndarray) -> None:
    """Fallback fill (no matching patch nearby): multi-scale Telea inpainting, in place."""
    bb = _bbox(mask)
    if bb is None:
        return
    h, w = mask.shape
    x0, y0, x1, y1 = bb
    m = max(8, (x1 - x0 + y1 - y0) // 4)
    rx0, ry0, rx1, ry1 = max(0, x0 - m), max(0, y0 - m), min(w, x1 + m), min(h, y1 + m)
    roi = img[ry0:ry1, rx0:rx1]
    mroi = (mask[ry0:ry1, rx0:rx1] > 127).astype(np.uint8) * 255
    s = min(1.0, 48.0 / max(1, max(x1 - x0, y1 - y0)) * 2)
    if s < 1.0:
        small = cv2.resize(roi, None, fx=s, fy=s, interpolation=cv2.INTER_AREA)
        ms = cv2.resize(mroi, (small.shape[1], small.shape[0]), interpolation=cv2.INTER_NEAREST)
        filled = cv2.inpaint(small, cv2.dilate(ms, np.ones((3, 3), np.uint8)), 3, cv2.INPAINT_TELEA)
        filled = cv2.resize(filled, (roi.shape[1], roi.shape[0]), interpolation=cv2.INTER_CUBIC)
        fine = cv2.inpaint(roi, mroi, 3, cv2.INPAINT_TELEA)
        # coarse structure from the small fill, a little fine texture from the full-size one
        filled = cv2.addWeighted(filled, 0.75, fine, 0.25, 0)
    else:
        filled = cv2.inpaint(roi, mroi, 3, cv2.INPAINT_TELEA)
    a = cv2.GaussianBlur(mroi.astype(np.float32) / 255.0, (0, 0), 1.2)[..., None]
    roi[:] = (filled.astype(np.float32) * a + roi.astype(np.float32) * (1 - a) + 0.5).astype(np.uint8)


def _clone(img: np.ndarray, s: Dict[str, Any]) -> None:
    h, w = img.shape[:2]
    dx, dy = int(round(s["src"][0])), int(round(s["src"][1]))
    m = _stroke_mask((h, w), s["p"], s["r"])
    bb = _bbox(m)
    if bb is None:
        return
    x0, y0, x1, y1 = bb
    pad = int(s["r"] * 0.5) + 2
    x0, y0, x1, y1 = max(0, x0 - pad), max(0, y0 - pad), min(w, x1 + pad), min(h, y1 + pad)
    # source window (clamped); pixels whose source is outside the picture are left alone
    sx0, sy0, sx1, sy1 = x0 + dx, y0 + dy, x1 + dx, y1 + dy
    cx0, cy0 = max(0, sx0), max(0, sy0)
    cx1, cy1 = min(w, sx1), min(h, sy1)
    if cx1 <= cx0 or cy1 <= cy0:
        return
    src = img[cy0:cy1, cx0:cx1].astype(np.float32).copy()
    tx0, ty0 = cx0 - dx, cy0 - dy
    tgt = img[ty0:ty0 + src.shape[0], tx0:tx0 + src.shape[1]]
    a = cv2.GaussianBlur(m.astype(np.float32) / 255.0, (0, 0), max(0.8, s["r"] * 0.3))
    a = a[ty0:ty0 + src.shape[0], tx0:tx0 + src.shape[1]][..., None]
    tgt[:] = (src * a + tgt.astype(np.float32) * (1 - a) + 0.5).astype(np.uint8)


def _redeye(img: np.ndarray, s: Dict[str, Any]) -> None:
    h, w = img.shape[:2]
    for (x, y) in s["p"]:
        r = s["r"]
        x0, y0, x1, y1 = int(max(0, x - r - 2)), int(max(0, y - r - 2)), int(min(w, x + r + 3)), int(min(h, y + r + 3))
        if x1 <= x0 or y1 <= y0:
            continue
        roi = img[y0:y1, x0:x1].astype(np.float32)
        yy, xx = np.mgrid[y0:y1, x0:x1].astype(np.float32)
        inside = np.clip((r - np.hypot(xx - x, yy - y)) / max(1.0, r * 0.25), 0, 1)
        R, G, B = roi[..., 0], roi[..., 1], roi[..., 2]
        redness = np.clip((R - np.maximum(G, B) - 25) / 40.0, 0, 1) * (R > 50)
        a = (inside * redness)[..., None]
        fixed = roi.copy()
        fixed[..., 0] = (G + B) / 2 * 0.85
        fixed[..., 1] = G * 0.85
        fixed[..., 2] = B * 0.85
        img[y0:y1, x0:x1] = (fixed * a + roi * (1 - a) + 0.5).astype(np.uint8)


def apply_stroke(img: np.ndarray, stroke: Dict[str, Any]) -> Dict[str, Any]:
    """Apply one normalised stroke to ``img`` (uint8 RGB, in place). Returns the stroke, with the
    automatically chosen heal source filled in so the full-size render uses the same patch."""
    h, w = img.shape[:2]
    s = _stroke_px(stroke, w, h)
    out = dict(stroke)
    if s["t"] == "heal" and stroke.get("fill"):
        _inpaint(img, _stroke_mask((h, w), s["p"], s["r"]))
    elif s["t"] == "heal":
        m = _stroke_mask((h, w), s["p"], s["r"])
        off = (int(round(s["src"][0])), int(round(s["src"][1]))) if "src" in s else find_source(img, m)
        if off is None:
            _inpaint(img, m)
            out.pop("src", None)
            out["fill"] = True
        else:
            bb = _bbox(m > 127)
            at_edge = bb is not None and (bb[0] <= 1 or bb[1] <= 1 or bb[2] >= w - 1 or bb[3] >= h - 1)
            (_clone_matched if at_edge else _clone_poisson)(img, m, off)
            out["src"] = [round(off[0] / w, 5), round(off[1] / h, 5)]
    elif s["t"] == "clone" and "src" in s:
        _clone(img, s)
    elif s["t"] == "redeye":
        _redeye(img, s)
    return out


def _key(input_path: str, strokes: List[Dict[str, Any]]) -> str:
    norm = [[s.get("t"), round(float(s.get("r", 0)), 5), [[round(float(x), 5), round(float(y), 5)] for x, y in s.get("p", [])],
             [round(float(v), 5) for v in s["src"]] if s.get("src") is not None else None] for s in strokes]
    return hashlib.sha1((input_path + json.dumps(norm, separators=(",", ":"))).encode()).hexdigest()


# ============================================================================ preview

def _proxy(input_path: str, max_side: int) -> Tuple[np.ndarray, int, int]:
    mtime = os.path.getmtime(input_path)
    key = f"{input_path}|{max_side}"
    with _lock:
        hit = _proxies.get(key)
        if hit and hit[0] == mtime:
            _proxies.move_to_end(key)
            return hit[1], hit[2], hit[3]
    rgb = imageio.load_rgb(input_path)
    H, W = rgb.shape[:2]
    s = min(1.0, max_side / max(W, H))
    proxy = cv2.resize(rgb, (max(1, round(W * s)), max(1, round(H * s))), interpolation=cv2.INTER_AREA) if s < 1 else rgb
    with _lock:
        _proxies[key] = (mtime, proxy, W, H)
        while len(_proxies) > 3:
            _proxies.popitem(last=False)
    return proxy, W, H


def preview(p: Dict[str, Any], ctx=None) -> Dict[str, Any]:
    """Editor proxy + retouch strokes applied to it (incremental: only new strokes are computed)."""
    src = p["input"]
    max_side = int(p.get("maxSide") or PROXY_MAX_SIDE)
    proxy, W, H = _proxy(src, max_side)
    ph, pw = proxy.shape[:2]
    raw_out = p["rawOut"]
    if not os.path.exists(raw_out) or os.path.getmtime(raw_out) < os.path.getmtime(src):
        imageio.save_jpeg(proxy, raw_out, 92)
    strokes = list(p.get("retouch") or [])
    result: Dict[str, Any] = {"raw": {"path": raw_out, "width": pw, "height": ph}, "full": {"width": W, "height": H},
                              "retouch": strokes, "retouched": None}
    if not strokes:
        return result
    # longest prefix already computed
    start, img = 0, None
    with _lock:
        for n in range(len(strokes), 0, -1):
            hit = _states.get((src, _key(src, strokes[:n])))
            if hit is not None:
                start, img = n, hit.copy()
                break
    if img is None:
        img = proxy.copy()
    resolved = list(strokes)
    for i in range(start, len(strokes)):
        if ctx is not None:
            ctx.check()
        resolved[i] = apply_stroke(img, strokes[i])
        with _lock:
            _states[(src, _key(src, resolved[: i + 1]))] = img.copy()
            while len(_states) > 8:
                _states.popitem(last=False)
    imageio.save_jpeg(img, p["retouchedOut"], 92)
    result["retouch"] = resolved
    result["retouched"] = p["retouchedOut"]
    return result


# ============================================================================= render

def render(p: Dict[str, Any], ctx=None) -> Dict[str, Any]:
    """Full-size render of an edit into ``out`` (JPEG). ``M`` maps source px -> output px for a
    source of W x H; ``proxyLong`` is the preview's long side (detail radii scale with it)."""
    rgb = imageio.load_rgb(p["input"])
    ah, aw = rgb.shape[:2]
    W, H = float(p.get("W") or aw), float(p.get("H") or ah)
    M = np.array(p["M"], np.float64).reshape(3, 3)
    if abs(aw - W) > 0.5 or abs(ah - H) > 0.5:  # file decoded at another size: rescale the matrix
        M = M @ np.diag([W / aw, H / ah, 1.0])
    ow, oh = max(1, int(round(float(p["outW"])))), max(1, int(round(float(p["outH"]))))
    adj = p.get("adjust") or {}

    for s in p.get("retouch") or []:
        if ctx is not None:
            ctx.check()
        apply_stroke(rgb, s)
    if ctx is not None:
        ctx.progress("retouch", 30)

    warped = cv2.warpPerspective(rgb, M, (ow, oh), flags=cv2.INTER_CUBIC, borderMode=cv2.BORDER_REPLICATE)
    need_blur = float(adj.get("clarity", 0) or 0) != 0
    if need_blur:
        small = blurred_source(rgb)
        up = np.diag([aw / small.shape[1], ah / small.shape[0], 1.0])
        bl_warp = cv2.warpPerspective(small, M @ up, (ow, oh), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)
    del rgb
    if ctx is not None:
        ctx.progress("geometry", 55)

    proxy_long = float(p.get("proxyLong") or PROXY_MAX_SIDE)
    scale = max(1.0, max(aw, ah) / proxy_long)
    o = max(1, int(round(1.5 * scale)))
    denoise = float(adj.get("denoise", 0) or 0) / 100.0
    sharpen = float(adj.get("sharpen", 0) or 0) / 100.0
    out = np.empty((oh, ow, 3), np.uint8)
    strip = 256
    for y in range(0, oh, strip):
        if ctx is not None:
            ctx.check()
        y1 = min(oh, y + strip)
        a0, a1 = max(0, y - o), min(oh, y1 + o)
        band = warped[a0:a1].astype(np.float32) / 255.0
        padded = cv2.copyMakeBorder(band, o - (y - a0), o - (a1 - y1), o, o, cv2.BORDER_REPLICATE)
        src = band[y - a0: y - a0 + (y1 - y)]
        c = detail(src, padded, o, denoise, sharpen) if (denoise > 0 or sharpen > 0) else src
        ls = src @ LUMA
        lb = (bl_warp[y:y1] @ LUMA) if need_blur else ls
        vv, uu = np.mgrid[y:y1, 0:ow].astype(np.float32)
        uv = ((uu + 0.5) / ow, (vv + 0.5) / oh)
        out[y:y1] = (tone(c, ls, lb, uv, adj) * 255.0 + 0.5).astype(np.uint8)
    if ctx is not None:
        ctx.progress("tone", 90)
    imageio.save_jpeg(out, p["out"], int(p.get("quality") or 95))
    return {"path": p["out"], "width": ow, "height": oh}
