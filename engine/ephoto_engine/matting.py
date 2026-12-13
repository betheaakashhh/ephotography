"""Edge refinement - the part that makes a cut-out look "remove.bg clean".

A segmentation network gives a good *shape* but at a low internal resolution
(1024 px or less) and with colour spill from the old background on hair and
shoulders. Three classic, fast, CPU-friendly steps fix that:

1. **Colour guided filter** (He et al. 2013) upsamples the network mask to full
   resolution while snapping its edges to real edges in the photo - recovers
   hair strands and kills blocky / blurry outlines. O(N), box filters only.
2. **Trimap clamping + cleanup** - pixels that are clearly inside / outside are
   forced to exactly 1 / 0 (no grey haze on walls, no see-through clothes),
   detached islands are removed and small holes filled.
3. **Foreground colour estimation** (Blur-Fusion, Forte & Pitié, ICIP 2021) -
   re-estimates the *true* colour of semi-transparent edge pixels so that the
   old background (green wall, purple curtain ...) does not glow around hair
   when placed on a new colour. This is what removes the halo.

Everything is numpy + OpenCV, no extra model, typically 40-150 ms per photo.
"""
from __future__ import annotations

from typing import Any, Dict, Optional, Tuple

import cv2
import numpy as np

EPS = 1e-6


def _box(x: np.ndarray, r: int) -> np.ndarray:
    k = 2 * int(r) + 1
    return cv2.boxFilter(x, -1, (k, k), normalize=True, borderType=cv2.BORDER_REFLECT)


# --------------------------------------------------------------------------- #
# guided filter
# --------------------------------------------------------------------------- #
def guided_filter_color_coeffs(I: np.ndarray, p: np.ndarray, r: int, eps: float):
    """Return (a_r, a_g, a_b, b) linear coefficients of the colour guided filter."""
    Ir, Ig, Ib = I[..., 0], I[..., 1], I[..., 2]
    mr, mg, mb = _box(Ir, r), _box(Ig, r), _box(Ib, r)
    mp = _box(p, r)
    cov_rp = _box(Ir * p, r) - mr * mp
    cov_gp = _box(Ig * p, r) - mg * mp
    cov_bp = _box(Ib * p, r) - mb * mp
    rr = _box(Ir * Ir, r) - mr * mr + eps
    rg = _box(Ir * Ig, r) - mr * mg
    rb = _box(Ir * Ib, r) - mr * mb
    gg = _box(Ig * Ig, r) - mg * mg + eps
    gb = _box(Ig * Ib, r) - mg * mb
    bb = _box(Ib * Ib, r) - mb * mb + eps
    # inverse of the symmetric 3x3 covariance via cofactors
    i_rr = gg * bb - gb * gb
    i_rg = gb * rb - rg * bb
    i_rb = rg * gb - gg * rb
    i_gg = rr * bb - rb * rb
    i_gb = rb * rg - rr * gb
    i_bb = rr * gg - rg * rg
    det = i_rr * rr + i_rg * rg + i_rb * rb
    det = np.where(np.abs(det) < 1e-12, 1e-12, det)
    a_r = (i_rr * cov_rp + i_rg * cov_gp + i_rb * cov_bp) / det
    a_g = (i_rg * cov_rp + i_gg * cov_gp + i_gb * cov_bp) / det
    a_b = (i_rb * cov_rp + i_gb * cov_gp + i_bb * cov_bp) / det
    b = mp - a_r * mr - a_g * mg - a_b * mb
    return a_r, a_g, a_b, b


def fast_guided_filter_color(I: np.ndarray, p: np.ndarray, r: int, eps: float, s: int = 1) -> np.ndarray:
    """Fast colour guided filter (He & Sun 2015): coefficients at 1/s resolution,
    applied at full resolution. I: HxWx3 float32 [0,1], p: HxW float32."""
    h, w = p.shape
    if s > 1:
        sw, sh = max(1, w // s), max(1, h // s)
        Is = cv2.resize(I, (sw, sh), interpolation=cv2.INTER_AREA)
        ps = cv2.resize(p, (sw, sh), interpolation=cv2.INTER_AREA)
        rs = max(1, int(round(r / s)))
    else:
        Is, ps, rs = I, p, r
    a_r, a_g, a_b, b = guided_filter_color_coeffs(Is, ps, rs, eps)
    a_r, a_g, a_b, b = (_box(x, rs) for x in (a_r, a_g, a_b, b))
    if s > 1:
        a_r, a_g, a_b, b = (cv2.resize(x, (w, h), interpolation=cv2.INTER_LINEAR) for x in (a_r, a_g, a_b, b))
    return a_r * I[..., 0] + a_g * I[..., 1] + a_b * I[..., 2] + b


# --------------------------------------------------------------------------- #
# foreground colour estimation (Blur-Fusion)
# --------------------------------------------------------------------------- #
def _blur_fusion(I, F, B, a, r):
    a3 = a[..., None]
    blurred_a = cv2.blur(a, (r, r))[..., None]
    blurred_FA = cv2.blur(F * a3, (r, r))
    blurred_F = blurred_FA / (blurred_a + 1e-5)
    blurred_B1A = cv2.blur(B * (1 - a3), (r, r))
    blurred_B = blurred_B1A / ((1 - blurred_a) + 1e-5)
    F = blurred_F + a3 * (I - a3 * blurred_F - (1 - a3) * blurred_B)
    return np.clip(F, 0, 1), blurred_B


def estimate_foreground(I: np.ndarray, a: np.ndarray, r1: Optional[int] = None, r2: Optional[int] = None) -> np.ndarray:
    """Blur-Fusion foreground estimation. I: HxWx3 float32 [0,1], a: HxW [0,1].

    The first (large radius) pass only produces smooth colour fields, so on big
    images it runs at reduced resolution and is upsampled; the second, small
    radius pass runs at full resolution and restores per-strand detail."""
    h, w = a.shape
    short = min(h, w)
    r1 = r1 or int(np.clip(short / 11, 15, 120))
    r2 = r2 or int(np.clip(short / 170, 3, 12))
    if short > 700:
        s = 480.0 / short
        sz = (max(1, int(w * s)), max(1, int(h * s)))
        Is = cv2.resize(I, sz, interpolation=cv2.INTER_AREA)
        As = cv2.resize(a, sz, interpolation=cv2.INTER_AREA)
        Fs, Bs = _blur_fusion(Is, Is, Is, As, max(3, int(r1 * s)))
        F = cv2.resize(Fs, (w, h), interpolation=cv2.INTER_LINEAR)
        B = cv2.resize(Bs, (w, h), interpolation=cv2.INTER_LINEAR)
    else:
        F, B = _blur_fusion(I, I, I, a, r1)
    F, _ = _blur_fusion(I, F, B, a, r2)
    # inside the subject keep the original pixels untouched (no colour shift)
    solid = (a >= 0.995)[..., None]
    return np.where(solid, I, F)


# --------------------------------------------------------------------------- #
# mask cleanup
# --------------------------------------------------------------------------- #
def keep_subject(alpha: np.ndarray, seed_box: Optional[Tuple[float, float, float, float]] = None,
                 min_rel_area: float = 0.04, grow: Optional[int] = None) -> np.ndarray:
    """Remove detached blobs (a chair, a hand of the person behind ...).

    Everything farther than ``grow`` px from the kept body is set to 0, so ``grow`` must be wide enough for
    loose hair: the default (1% of the short side, ~20 px) cut most flyaways; refine_alpha now passes about
    a third of a head height."""
    binary = (alpha > 0.5).astype(np.uint8)
    n, labels, stats, _ = cv2.connectedComponentsWithStats(binary, connectivity=8)
    if n <= 2:
        return alpha
    areas = stats[1:, cv2.CC_STAT_AREA]
    largest = areas.max()
    keep = np.zeros(n, dtype=bool)
    for i, area in enumerate(areas, start=1):
        if area >= largest * min_rel_area:
            keep[i] = True
    if seed_box is not None:
        x, y, w, h = (int(v) for v in seed_box)
        sub = labels[max(0, y): max(0, y + h), max(0, x): max(0, x + w)]
        for lab in np.unique(sub):
            if lab:
                keep[lab] = True
    keep_mask = keep[labels].astype(np.uint8)
    # grow the kept region a little so soft hair edges around it survive. A distance transform is a
    # round dilation in O(pixels); cv2.dilate with a 500 px wide kernel took ~8 s on a 5 MP picture.
    grow = max(3, int(grow if grow is not None else min(alpha.shape) * 0.01))
    dist = cv2.distanceTransform(1 - keep_mask, cv2.DIST_L2, 3)
    return alpha * (dist <= grow).astype(np.float32)


def fill_holes(alpha: np.ndarray, max_rel_area: float = 0.004) -> np.ndarray:
    """Fill small enclosed holes (patterned clothes, specular highlights)."""
    binary = (alpha > 0.5).astype(np.uint8)
    inv = 1 - binary
    n, labels, stats, _ = cv2.connectedComponentsWithStats(inv, connectivity=4)
    if n <= 1:
        return alpha
    h, w = alpha.shape
    subject_area = max(1, int(binary.sum()))
    out = alpha.copy()
    for i in range(1, n):
        x, y, bw, bh, area = stats[i]
        touches_border = x == 0 or y == 0 or x + bw >= w or y + bh >= h
        if not touches_border and area <= subject_area * max_rel_area:
            out[labels == i] = 1.0
    return out


# --------------------------------------------------------------------------- #
# full refinement pipeline
# --------------------------------------------------------------------------- #
def refine_alpha(rgb_f: np.ndarray, coarse: np.ndarray, opts: Optional[Dict[str, Any]] = None,
                 seed_box=None) -> np.ndarray:
    """rgb_f: HxWx3 float32 [0,1]; coarse: HxW float32 [0,1] (already at image size)."""
    opts = opts or {}
    h, w = coarse.shape
    short = min(h, w)

    # 1. colour guided filter - edge-aware upsampling / detail transfer
    r = int(opts.get("radius") or np.clip(short / 120, 3, 24))
    eps = float(opts.get("eps", 1e-4))
    s = max(1, short // 640)
    q = fast_guided_filter_color(rgb_f, coarse, r, eps, s)
    q = np.clip(q, 0.0, 1.0)

    # 2. trimap clamp: confident regions become exactly 0 / 1, edges keep the filtered value
    band = int(opts.get("band") or np.clip(short / 90, 3, 40))
    k = cv2.getStructuringElement(cv2.MORPH_RECT, (2 * band + 1, 2 * band + 1))
    fg_core = cv2.erode((coarse > 0.85).astype(np.uint8), k).astype(bool)
    bg_core = cv2.erode((coarse < 0.15).astype(np.uint8), k).astype(bool)
    alpha = np.where(fg_core, 1.0, np.where(bg_core, 0.0, q)).astype(np.float32)

    # "hairKeep" (default on) = the hair-friendly settings below. Off = the original behaviour, kept so the
    # benchmark can compare and as a switch for photos where the extra faint alpha shows as grey haze.
    hair_keep = bool(opts.get("hairKeep", True))
    head = float(opts.get("headPx") or 0)

    # 3. cleanup
    if opts.get("removeIslands", True):
        grow = None
        if hair_keep:
            # loose hair reaches ~0.3 head from the hair mass; the old 1%-of-image radius (~20 px) cut it off
            grow = int(round(0.35 * head)) if head > 0 else int(short * 0.04)
        alpha = keep_subject(alpha, seed_box, grow=grow)
    if opts.get("fillHoles", True):
        alpha = fill_holes(alpha)

    # 4. edge hardness: remap so faint haze disappears and edges stay crisp
    hard = float(opts.get("hardness", 0.5))  # 0 = soft, 1 = very hard
    lo = 0.02 + 0.18 * hard
    hi = 0.98 - 0.18 * hard
    zone = opts.get("hairZone") if hair_keep else None
    if zone:
        # the black point (alpha below it becomes 0) also deletes faint single strands, so inside the
        # hair zone it is much lower; elsewhere (shoulders, walls) it keeps cleaning haze
        lo_map = black_point_map(alpha.shape, zone, lo, float(opts.get("hairBlackPoint", 0.03)))
        alpha = np.clip((alpha - lo_map) / np.maximum(hi - lo_map, 1e-3), 0.0, 1.0)
    else:
        alpha = np.clip((alpha - lo) / max(hi - lo, 1e-3), 0.0, 1.0)

    feather = float(opts.get("feather", 0.0))  # px at working resolution
    if feather > 0.05:
        alpha = cv2.GaussianBlur(alpha, (0, 0), feather)

    shift = float(opts.get("shift", 0.0))  # -1..1 : contract / expand the edge
    if abs(shift) > 0.01:
        px = max(1, int(abs(shift) * short / 300))
        kk = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (2 * px + 1, 2 * px + 1))
        alpha = cv2.dilate(alpha, kk) if shift > 0 else cv2.erode(alpha, kk)
    return alpha.astype(np.float32)


def black_point_map(shape: Tuple[int, int], zone: Tuple[float, float, float, float], lo: float, lo_zone: float) -> np.ndarray:
    """Per-pixel black point: ``lo`` everywhere, ``lo_zone`` (if lower) inside ``zone`` = (x0, y0, x1, y1),
    with a soft edge so no seam shows."""
    h, w = shape
    s = 8  # the map is smooth: build it at 1/8 size (a 90 px blur at full size took ~2 s)
    sh, sw = max(1, h // s), max(1, w // s)
    x0, y0, x1, y1 = (int(round(v / s)) for v in zone)
    m = np.zeros((sh, sw), np.float32)
    m[max(0, y0):max(0, y1), max(0, x0):max(0, x1)] = 1.0
    m = cv2.GaussianBlur(m, (0, 0), max(1.0, 0.06 * max(1, y1 - y0)))
    m = cv2.resize(m, (w, h), interpolation=cv2.INTER_LINEAR)
    return (lo + (min(lo, lo_zone) - lo) * m).astype(np.float32)


def classic_segment(rgb: np.ndarray, face: Optional[Dict[str, Any]]) -> np.ndarray:
    """Model-free fallback (GrabCut seeded by the face). Works well on plain
    studio walls; used before an AI model is downloaded or if it fails."""
    h, w = rgb.shape[:2]
    scale = min(1.0, 420 / max(h, w))
    small = cv2.resize(rgb, (int(w * scale), int(h * scale)), interpolation=cv2.INTER_AREA) if scale < 1 else rgb.copy()
    sh, sw = small.shape[:2]
    mask = np.full((sh, sw), cv2.GC_PR_BGD, np.uint8)
    border = max(2, int(min(sh, sw) * 0.02))
    mask[:border, :] = cv2.GC_BGD
    mask[:, :border] = cv2.GC_BGD
    mask[:, -border:] = cv2.GC_BGD
    if face is not None:
        x, y, bw, bh = (v * scale for v in face["box"])
        cx = face["cx"] * scale
        # body region: shoulders are ~3 face widths wide and extend to the bottom
        bx0, bx1 = int(max(border, cx - 1.6 * bw)), int(min(sw - border, cx + 1.6 * bw))
        crown = int(max(border, (face["crownY"]) * scale))
        mask[crown:, bx0:bx1] = cv2.GC_PR_FGD
        fx0, fy0 = int(x + 0.15 * bw), int(y + 0.1 * bh)
        fx1, fy1 = int(x + 0.85 * bw), int(y + 0.95 * bh)
        mask[fy0:fy1, fx0:fx1] = cv2.GC_FGD
        # neck / upper chest just below the chin is almost always the subject
        nx0, nx1 = int(cx - 0.25 * bw), int(cx + 0.25 * bw)
        ny0, ny1 = int(y + bh), int(min(sh - 1, y + bh * 1.5))
        mask[ny0:ny1, max(0, nx0):max(0, nx1)] = cv2.GC_FGD
    else:
        mask[int(sh * 0.15):, int(sw * 0.2):int(sw * 0.8)] = cv2.GC_PR_FGD
        mask[int(sh * 0.35):int(sh * 0.8), int(sw * 0.4):int(sw * 0.6)] = cv2.GC_FGD
    bgd, fgd = np.zeros((1, 65), np.float64), np.zeros((1, 65), np.float64)
    cv2.grabCut(cv2.cvtColor(small, cv2.COLOR_RGB2BGR), mask, None, bgd, fgd, 4, cv2.GC_INIT_WITH_MASK)
    a = np.where((mask == cv2.GC_FGD) | (mask == cv2.GC_PR_FGD), 1.0, 0.0).astype(np.float32)
    a = cv2.GaussianBlur(a, (0, 0), 1.2)
    if scale < 1:
        a = cv2.resize(a, (w, h), interpolation=cv2.INTER_LINEAR)
    return a


def background_check(rgb: np.ndarray, face: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    """Is the background a plain wall? Looks only at places the subject cannot be (beside the head and above it).

    ``clutter`` is the share of those pixels with local detail: edges, patterns, objects, shelves. Soft shading
    across the wall and camera noise are blurred away on purpose, so a lit but plain wall still counts as plain.
    The classic cut-out (no AI model) can only handle plain walls, so it asks this before it trusts itself."""
    h, w = rgb.shape[:2]
    s = min(1.0, 400.0 / max(h, w))
    small = cv2.resize(rgb, (max(8, int(w * s)), max(8, int(h * s))), interpolation=cv2.INTER_AREA) if s < 1 else rgb
    sh, sw = small.shape[:2]
    gray = cv2.cvtColor(small, cv2.COLOR_RGB2GRAY).astype(np.float32)
    mask = np.zeros((sh, sw), bool)
    if face is not None:
        head = max(1.0, (face["chinY"] - face["crownY"]) * s)
        cx = face["cx"] * s
        left, right = int(max(0, cx - 1.0 * head)), int(min(sw, cx + 1.0 * head))
        low = int(min(sh, (face["chinY"] * s) + 0.5 * head))  # above the shoulders
        mask[:low, :left] = True
        mask[:low, right:] = True
        mask[: int(max(0, face["crownY"] * s - 0.15 * head)), :] = True
    else:
        mask[: int(sh * 0.6), : int(sw * 0.15)] = True
        mask[: int(sh * 0.6), int(sw * 0.85):] = True
        mask[: int(sh * 0.1), :] = True
    if mask.sum() < 64:
        return {"plain": True, "clutter": 0.0, "checked": False}
    dog = cv2.GaussianBlur(gray, (0, 0), 1.5) - cv2.GaussianBlur(gray, (0, 0), 12.0)
    clutter = float((np.abs(dog[mask]) > 8.0).mean())
    return {"plain": clutter < 0.04, "clutter": round(clutter, 3), "checked": True}
