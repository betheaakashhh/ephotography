"""Final single-photo composition at exact print size.

    cut-out (decontaminated RGB + alpha) --warp(crop, straighten, scale)-->
    premultiplied at output size --over--> background (solid / gradient /
    transparent / original) --> subject-only tone adjustments --> print sharpen

The crop is given as a rotated rectangle in *working image* coordinates:
    {"cx", "cy", "w", "h", "angle"}   (angle in degrees, = head roll to level eyes)
and is computed by the UI (shared/crop.js) so the preview and the output match.
"""
from __future__ import annotations

import math
import os
from typing import Any, Dict, Optional, Tuple

import cv2
import numpy as np
from PIL import Image, ImageDraw, ImageFont

from . import imageio
from .rpc import RpcError


def hex_to_rgb(color: str) -> Tuple[int, int, int]:
    c = color.strip().lstrip("#")
    if len(c) == 3:
        c = "".join(ch * 2 for ch in c)
    if len(c) != 6:
        raise RpcError(-32602, f"Bad colour '{color}'")
    return int(c[0:2], 16), int(c[2:4], 16), int(c[4:6], 16)


def mm_to_px(mm: float, dpi: int) -> int:
    return int(round(mm / 25.4 * dpi))


def _affine(crop: Dict[str, float], out_w: int, out_h: int) -> Tuple[np.ndarray, float]:
    """Matrix mapping output pixel -> working pixel, and the scale k (work px / out px)."""
    k = float(crop["w"]) / out_w
    th = math.radians(float(crop.get("angle", 0.0)))
    c, s = math.cos(th) * k, math.sin(th) * k
    cx, cy = float(crop["cx"]), float(crop["cy"])
    ox, oy = (out_w - 1) / 2.0, (out_h - 1) / 2.0
    M = np.array([[c, -s, cx - c * ox + s * oy],
                  [s, c, cy - s * ox - c * oy]], dtype=np.float64)
    return M, k


def warp(src: np.ndarray, crop: Dict[str, float], out_w: int, out_h: int, border=0) -> np.ndarray:
    """Anti-aliased rotated crop: pre-shrink with INTER_AREA when downscaling,
    then a near-1:1 cubic warp (warpAffine alone would alias on big reductions)."""
    M, k = _affine(crop, out_w, out_h)
    if k > 1.05:
        s = 1.0 / k
        h, w = src.shape[:2]
        src = cv2.resize(src, (max(1, int(round(w * s))), max(1, int(round(h * s)))), interpolation=cv2.INTER_AREA)
        M = M * s
    return cv2.warpAffine(src, M, (out_w, out_h), flags=cv2.INTER_CUBIC | cv2.WARP_INVERSE_MAP,
                          borderMode=cv2.BORDER_CONSTANT, borderValue=border)


def make_background(bg: Dict[str, Any], w: int, h: int) -> Optional[np.ndarray]:
    kind = bg.get("type", "solid")
    if kind == "transparent":
        return None
    if kind == "gradient":
        c1 = np.array(hex_to_rgb(bg.get("from", "#ffffff")), np.float32)
        c2 = np.array(hex_to_rgb(bg.get("to", "#cfe3ff")), np.float32)
        ang = math.radians(float(bg.get("angle", 90)))
        yy, xx = np.mgrid[0:h, 0:w].astype(np.float32)
        dx, dy = math.cos(ang), math.sin(ang)
        proj = (xx - w / 2) * dx + (yy - h / 2) * dy
        span = abs(w / 2 * dx) + abs(h / 2 * dy) + 1e-6
        t = np.clip(proj / (2 * span) + 0.5, 0, 1)[..., None]
        return c1 * (1 - t) + c2 * t
    return np.broadcast_to(np.array(hex_to_rgb(bg.get("color", "#ffffff")), np.float32), (h, w, 3)).copy()


def adjust_subject(rgb: np.ndarray, adj: Dict[str, Any]) -> np.ndarray:
    """rgb float32 0..255. Brightness/contrast/saturation/warmth in -100..100."""
    if not adj:
        return rgb
    b = float(adj.get("brightness", 0)) / 100.0
    c = float(adj.get("contrast", 0)) / 100.0
    sat = float(adj.get("saturation", 0)) / 100.0
    warm = float(adj.get("warmth", 0)) / 100.0
    out = rgb
    if b:
        out = out + b * 60.0
    if c:
        out = (out - 128.0) * (1.0 + c * 0.6) + 128.0
    if sat:
        gray = out @ np.array([0.299, 0.587, 0.114], np.float32)
        out = gray[..., None] + (out - gray[..., None]) * (1.0 + sat)
    if warm:
        out = out + np.array([warm * 14.0, warm * 3.0, -warm * 14.0], np.float32)
    return np.clip(out, 0, 255)


def sharpen(rgb_u8: np.ndarray, amount: float, radius: float) -> np.ndarray:
    if amount <= 0:
        return rgb_u8
    blur = cv2.GaussianBlur(rgb_u8, (0, 0), radius)
    return cv2.addWeighted(rgb_u8, 1 + amount, blur, -amount, 0)


def _font(size: int):
    for name in ("arial.ttf", "Arial.ttf", "DejaVuSans.ttf", "segoeui.ttf", "LiberationSans-Regular.ttf"):
        try:
            return ImageFont.truetype(name, size)
        except Exception:  # noqa: BLE001
            continue
    try:
        return ImageFont.load_default(size=size)
    except Exception:  # noqa: BLE001
        return ImageFont.load_default()


def draw_caption(canvas: np.ndarray, lines, y0: int) -> np.ndarray:
    """Name / date strip at the bottom (required by many Indian exam forms)."""
    im = Image.fromarray(canvas)
    d = ImageDraw.Draw(im)
    h, w = canvas.shape[:2]
    d.rectangle([0, y0, w, h], fill=(255, 255, 255))
    lines = [l for l in lines if l]
    if not lines:
        return np.asarray(im)
    avail = h - y0
    size = max(8, int(avail / (len(lines) * 1.25)))
    font = _font(size)
    # shrink until the widest line fits
    while size > 8:
        widths = [d.textlength(l, font=font) for l in lines]
        if max(widths) <= w * 0.94:
            break
        size -= 1
        font = _font(size)
    total = len(lines) * size * 1.15
    y = y0 + (avail - total) / 2
    for l in lines:
        tw = d.textlength(l, font=font)
        d.text(((w - tw) / 2, y), l, fill=(0, 0, 0), font=font)
        y += size * 1.15
    return np.asarray(im)


def compose(p: Dict[str, Any]) -> Dict[str, Any]:
    dpi = int(p.get("dpi", 300))
    if "outW" in p:
        out_w, out_h = int(p["outW"]), int(p["outH"])
    else:
        out_w, out_h = mm_to_px(p["widthMm"], dpi), mm_to_px(p["heightMm"], dpi)
    crop = p["crop"]
    bg = p.get("background") or {"type": "solid", "color": "#ffffff"}
    caption = p.get("caption") or {}
    cap_h = int(round(out_h * float(caption.get("heightRatio", 0.16)))) if caption.get("enabled") else 0
    photo_h = out_h - cap_h

    crop_eff = dict(crop)
    crop_eff["h"] = crop["w"] * photo_h / out_w  # keep pixels square

    if bg.get("type") == "original":
        work = imageio.load_rgb(p["work"])
        rgb = warp(work, crop_eff, out_w, photo_h, border=(255, 255, 255)).astype(np.float32)
        rgb = adjust_subject(rgb, p.get("adjust") or {})
        alpha = None
    else:
        rgba = imageio.load_rgba(p["cutout"]).astype(np.float32)
        a = rgba[..., 3:4] / 255.0
        premul = np.dstack([rgba[..., :3] * a, rgba[..., 3:4]])
        wp = warp(premul, crop_eff, out_w, photo_h, border=(0, 0, 0, 0))
        alpha = np.clip(wp[..., 3:4] / 255.0, 0, 1)
        fg = np.where(alpha > 1e-4, wp[..., :3] / np.maximum(alpha, 1e-4), 0)
        fg = adjust_subject(np.clip(fg, 0, 255), p.get("adjust") or {})
        bgimg = make_background(bg, out_w, photo_h)
        if bgimg is None:
            rgb = fg
        else:
            rgb = fg * alpha + bgimg * (1 - alpha)

    out = np.clip(rgb + 0.5, 0, 255).astype(np.uint8)
    sh = p.get("sharpen", {"amount": 0.35, "radius": 0.8})
    if sh:
        out = sharpen(out, float(sh.get("amount", 0.35)), float(sh.get("radius", 0.8)) * dpi / 300.0)

    transparent = bg.get("type") == "transparent"
    if transparent:
        out = np.dstack([out, (alpha[..., 0] * 255 + 0.5).astype(np.uint8)])
    if cap_h:
        full = np.full((out_h, out_w, out.shape[2]), 255, np.uint8)
        full[:photo_h] = out
        lines = [caption.get("name", ""), caption.get("date", "")]
        if transparent:
            rgbpart = draw_caption(np.ascontiguousarray(full[..., :3]), lines, photo_h)
            full = np.dstack([rgbpart, full[..., 3]])
        else:
            full = draw_caption(full, lines, photo_h)
        out = full

    if p.get("border"):
        bw = max(1, mm_to_px(float(p["border"].get("mm", 0.2)), dpi))
        col = hex_to_rgb(p["border"].get("color", "#000000"))
        out = out.copy()
        for ch, v in enumerate(col):
            out[:bw, :, ch] = v
            out[-bw:, :, ch] = v
            out[:, :bw, ch] = v
            out[:, -bw:, ch] = v

    path = p["out"]
    fmt = p.get("format") or os.path.splitext(path)[1].lstrip(".").lower() or "jpg"
    if transparent or fmt == "png":
        imageio.save_png(out, path, dpi=dpi)
    else:
        imageio.save_jpeg(out[..., :3], path, quality=int(p.get("quality", 95)), dpi=dpi)
    return {"path": path, "width": out_w, "height": out_h, "dpi": dpi}


def export_digital(p: Dict[str, Any]) -> Dict[str, Any]:
    """Online-upload copy (e.g. Passport Seva: 630x810 px JPEG < 250 KB).
    Binary-searches JPEG quality to hit the size limit with the best quality."""
    src = imageio.load_rgb(p["input"])
    w, h = int(p["widthPx"]), int(p["heightPx"])
    img = cv2.resize(src, (w, h), interpolation=cv2.INTER_AREA if src.shape[1] > w else cv2.INTER_CUBIC)
    max_bytes = int(float(p.get("maxKB", 250)) * 1024)
    min_bytes = int(float(p.get("minKB", 0)) * 1024)
    lo, hi, best = 30, 98, None
    while lo <= hi:
        q = (lo + hi) // 2
        data = imageio.jpeg_bytes(img, q, dpi=int(p.get("dpi", 300)))
        if len(data) <= max_bytes:
            best = (q, data)
            lo = q + 1
        else:
            hi = q - 1
    if best is None:
        best = (30, imageio.jpeg_bytes(img, 30))
    q, data = best
    if len(data) < min_bytes:
        # tiny files can be rejected by portals: fall back to max quality
        q, data = 98, imageio.jpeg_bytes(img, 98)
    os.makedirs(os.path.dirname(os.path.abspath(p["out"])), exist_ok=True)
    with open(p["out"], "wb") as f:
        f.write(data)
    return {"path": p["out"], "bytes": len(data), "kb": round(len(data) / 1024, 1), "quality": q, "width": w, "height": h}
