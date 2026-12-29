"""Enhance to 2K (2.7.0): enlarge a picture with an AI upscaling model.

A small or soft photo that has to be printed large or shown on a big screen does not get better by stretching it.
An upscaling network (Real-ESRGAN: ``srvgg`` is the small compact one, ``rrdb`` the large one) enlarges it four times
and draws believable detail. This module wraps such a network and does everything around it:

  * the **size plan** (``plan_size``): 2x, 2K (long side 2048 px) or 4K (4096 px), what is "already big enough",
    what is too big, and how much memory the run is expected to need;
  * **tiled inference** (``enhance_array``): the picture is cut into tiles, each is enlarged with a margin of real
    picture around it that the network sees but whose answer is dropped, so no seams show. Each tile's answer goes
    straight to the target size, so memory follows the size of the *result*, not four times that;
  * an **honesty check** per tile: shrunk back, the network's answer must look like the original. A wrong or damaged
    model file is stopped here instead of producing a wrong photo;
  * the usual **fallbacks**: a graphics card that cannot do it hands over to the processor (as in ``matte.py``), and a
    tile that runs out of memory on the processor halves the tile size and starts again;
  * **files**: EXIF rotation applied, transparency kept for PNG (flattened on white for JPEG), colour profile kept,
    resolution (DPI) scaled by the enlargement so the physical size stays the same. EXIF itself is not copied.

The network *invents* detail. That is why the app locks it for ID photos and why a preview of one small part exists.
The size limits, tile sizes and memory estimate are first estimates; they are checked with a stand-in network
(``tests/onnx_min.py``) in ``tests/test_enhance.py`` and have not been measured with the real models yet.
"""
from __future__ import annotations

import os
import threading
import time
from typing import Any, Callable, Dict, Optional, Tuple

import cv2
import numpy as np
from PIL import Image, ImageOps

from . import hardware, imageio, runtime

GIB = hardware.GIB

# Kinds of upscaling network the engine can run (the app's shared/models.json uses them in its "upscale" list).
# "scale" is what the network does to a picture, "cost" is the memory and time per pixel relative to the small one,
# "big" kinds are for class A and B PCs only (hardware.TIERS[...].enhance_big, checked in ``check_allowed``).
# NOTE: scripts/check-models.mjs reads these keys: keep them \w+ and indented four spaces.
UPSCALE_KINDS: Dict[str, Dict[str, Any]] = {
    "srvgg": {"scale": 4, "cost": 1, "big": False},
    "rrdb": {"scale": 4, "cost": 4, "big": True},
}

TARGETS = ("2x", "2k", "4k")
LONG_SIDE = {"2k": 2048, "4k": 4096}
ALREADY = 0.95            # a photo whose long side is this share of the target (or more) is left alone
MAX_OUT_SIDE = 8192       # the result may not be larger than this on its long side ...
MAX_OUT_PIXELS = 64_000_000   # ... or have more pixels than this (a 8000 x 8000 picture)
MIN_SIDE = 16             # smaller pictures have nothing to enlarge
MIN_SHORT_SIDE = 8

PAD = 16                  # picture around each tile that the network sees but whose answer is not used
TILE_BY_TIER = {"A": 320, "B": 256, "C": 192, "D": 128}   # side of a tile (input pixels), small model
BIG_TILE_SHARE = 0.6      # the big model gets this share of that (it needs ~4x the memory per pixel)
MIN_TILE = 64

TILE_MAX_ERR = 0.20       # shrunk back, no tile may differ from the original by more than this (0..1 scale) ...
MEAN_MAX_ERR = 0.06       # ... and the whole picture by no more than this on average


class Rejected(Exception):
    """The photo cannot or should not be enhanced. ``code`` is for the app, ``message`` for the person."""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code
        self.message = message


# ------------------------------------------------------------------------- plan
def plan_size(width: int, height: int, target: str) -> Dict[str, Any]:
    """What would ``target`` make of a width x height picture? Pure; never raises for a size that is too big
    (``blocked`` says why), so the app can show it before anything runs."""
    if target not in TARGETS:
        raise ValueError(f"unknown size '{target}' (choose one of {', '.join(TARGETS)})")
    w, h = int(width), int(height)
    long_side = max(w, h)
    info: Dict[str, Any] = {"srcW": w, "srcH": h, "target": target, "noop": False, "reason": None,
                            "blocked": None, "blockedCode": None, "outW": w, "outH": h, "scale": 1.0}
    if long_side < MIN_SIDE or min(w, h) < MIN_SHORT_SIDE:
        info.update(blocked=f"This picture is only {w} x {h} px: too small to enlarge.", blockedCode="too-small")
        return info
    if target == "2x":
        out_w, out_h = w * 2, h * 2
    else:
        goal = LONG_SIDE[target]
        if long_side >= goal * ALREADY:
            info.update(noop=True, reason=f"This picture is already {long_side} px on its long side, about {'2K' if target == '2k' else '4K'} or more. Nothing to enlarge.")
            return info
        factor = goal / long_side
        out_w = goal if w >= h else max(1, round(w * factor))
        out_h = goal if h > w else max(1, round(h * factor))
    info.update(outW=out_w, outH=out_h, scale=round(out_w / w, 4))
    if max(out_w, out_h) > MAX_OUT_SIDE or out_w * out_h > MAX_OUT_PIXELS:
        info.update(blocked=f"The result would be {out_w} x {out_h} px; the largest allowed is {MAX_OUT_SIDE} px on a side and {MAX_OUT_PIXELS // 1_000_000} million pixels. Choose a smaller size.",
                    blockedCode="too-big")
    return info


def tile_for(kind: str, tier: str) -> int:
    """Side of a tile in input pixels for this network on this class of PC."""
    base = TILE_BY_TIER.get(tier, TILE_BY_TIER["C"])
    if UPSCALE_KINDS[kind]["big"]:
        base = int(round(base * BIG_TILE_SHARE / 16.0)) * 16
    return max(MIN_TILE, base)


def memory_gib(src_w: int, src_h: int, out_w: int, out_h: int, tile: int, kind: str) -> float:
    """Rough peak memory of one run: the picture and its padded copy, the result and the encoder's copy, the buffers
    of one tile, and an allowance for the network itself. An estimate until measured on real hardware."""
    net = UPSCALE_KINDS[kind]["scale"]
    pictures = src_w * src_h * 3 * 2.5 + out_w * out_h * 3 * 2.2
    buffers = (tile * net) ** 2 * 3 * 4 * 3 + tile * tile * 3 * 4 * 3
    network = (0.4 + 0.3 * UPSCALE_KINDS[kind]["cost"]) * GIB
    return (pictures + buffers + network) / GIB


def check_allowed(kind: str, tier: str) -> None:
    """The big model is for class A and B PCs; everything else uses the small one."""
    if kind not in UPSCALE_KINDS:
        raise Rejected("unknown-model", f"The engine cannot run an upscaling model of kind '{kind}'.")
    if UPSCALE_KINDS[kind]["big"] and not hardware.TIERS.get(tier, hardware.TIERS["C"]).enhance_big:
        raise Rejected("model-too-big", "The large upscaling model needs a stronger PC. Use the small one (Settings, Enhance model).")


# ------------------------------------------------------------------------ model
class Upscaler:
    """An upscaling network in an ONNX session (the counterpart of ``matte.Matter``)."""

    def __init__(self, model_path: str, kind: str = "srvgg", device: str = "auto", threads: Optional[int] = None):
        if kind not in UPSCALE_KINDS:
            raise ValueError(f"Unknown upscaling model kind '{kind}'")
        self.path = model_path
        self.kind = kind
        self.scale = int(UPSCALE_KINDS[kind]["scale"])
        self.threads = threads
        self.gpu_fallback: Optional[str] = None
        self.fixed: Optional[Tuple[int, int]] = None
        self.session = runtime.SESSIONS.get(model_path, device, threads)
        self._bind()

    def _bind(self) -> None:
        inp = self.session.get_inputs()[0]
        self.input_name = inp.name
        self.half = "float16" in str(getattr(inp, "type", ""))
        shape = list(getattr(inp, "shape", None) or [])
        if len(shape) == 4 and isinstance(shape[1], int) and shape[1] != 3:
            raise ValueError(f"this model takes {shape[1]} input channels, an upscaling model takes 3 (a colour picture)")
        # a network exported with a fixed picture size only runs on tiles of exactly that size
        self.fixed = (int(shape[2]), int(shape[3])) if len(shape) == 4 and isinstance(shape[2], int) and isinstance(shape[3], int) else None
        self.providers = self.session.get_providers()

    # --------------------------------------------------------------- public
    def run_tile(self, rgb: np.ndarray) -> np.ndarray:
        """rgb: HxWx3 uint8 -> (H*scale)x(W*scale)x3 float32 in 0..1."""
        h, w = rgb.shape[:2]
        x = np.ascontiguousarray((rgb.astype(np.float32) / 255.0).transpose(2, 0, 1)[None])
        out = self._run(x.astype(np.float16) if self.half else x)
        y = np.asarray(out[0], dtype=np.float32)
        while y.ndim > 3:
            y = y[0]
        if y.ndim == 3 and y.shape[0] in (1, 3):
            y = y.transpose(1, 2, 0)
        if y.ndim == 3 and y.shape[2] == 1:
            y = np.repeat(y, 3, axis=2)
        if y.shape != (h * self.scale, w * self.scale, 3) or not np.isfinite(y).all():
            raise Rejected("bad-answer", "The upscaling model gave an answer that cannot be used (wrong size or not a number). The model file may be damaged or the wrong one.")
        return np.clip(y, 0.0, 1.0)

    def warmup(self) -> None:
        h, w = self.fixed or (64, 64)
        rgb = np.full((h, w, 3), 127, np.uint8)
        rgb[:, w // 2:] = 200
        self.run_tile(rgb)

    # ------------------------------------------------------------- internal
    def _run(self, tensor: np.ndarray):
        try:
            return self.session.run(None, {self.input_name: tensor})
        except Exception as exc:  # noqa: BLE001
            if not runtime.has_gpu(self.providers):
                raise
            # same as the other networks: a graphics card that cannot do it hands over to the CPU
            reason = runtime.friendly_gpu_reason(exc)
            self.session = None
            runtime.block_gpu(self.path, reason)
            self.session = runtime.SESSIONS.get(self.path, "cpu", self.threads)
            self._bind()
            self.gpu_fallback = reason
            return self.session.run(None, {self.input_name: tensor})


_upscalers: Dict[tuple, Upscaler] = {}
_lock = threading.Lock()


def get_upscaler(model_path: str, kind: str = "srvgg", device: str = "auto", threads: Optional[int] = None) -> Upscaler:
    key = (model_path, kind, device, threads)
    with _lock:
        u = _upscalers.get(key)
        if u is None:
            _upscalers.clear()  # one upscaling model at a time
            u = Upscaler(model_path, kind, device, threads)
            _upscalers[key] = u
        return u


# ----------------------------------------------------------------------- stage
def _edges(n: int, step: int, out_n: int) -> list:
    """Tile boundaries along one axis: input pixels [a, b) and the output pixels [oa, ob) they become. The output
    boundaries are the rounded input boundaries times the scale, so neighbouring tiles meet exactly."""
    scale = out_n / n
    cuts = list(range(0, n, step)) + [n]
    return [(a, b, int(round(a * scale)) if a else 0, out_n if b == n else int(round(b * scale))) for a, b in zip(cuts[:-1], cuts[1:])]


def enhance_array(rgb: np.ndarray, up: Upscaler, out_size: Tuple[int, int], tile: int,
                  progress: Optional[Callable[[float], None]] = None,
                  check: Optional[Callable[[], None]] = None) -> Tuple[np.ndarray, Dict[str, Any]]:
    """Enlarge ``rgb`` (HxWx3 uint8) to ``out_size`` = (width, height). Returns (picture uint8, info).
    Raises ``Rejected`` when the network's answer does not match the picture."""
    h, w = rgb.shape[:2]
    ow, oh = out_size
    net = up.scale
    floor = 2 * PAD + 16
    if up.fixed:
        th, tw = up.fixed
    else:  # a picture smaller than a tile is not padded out to one (a network costs the same for empty margin)
        th, tw = min(tile, max(h + 2 * PAD, floor)), min(tile, max(w + 2 * PAD, floor))
    if min(th, tw) < floor:
        raise Rejected("bad-model", f"This model only runs on {tw} x {th} px tiles, which is too small to use.")
    ch, cw = th - 2 * PAD, tw - 2 * PAD
    rows = _edges(h, ch, oh)
    cols = _edges(w, cw, ow)
    padded = np.pad(rgb, ((PAD, PAD + len(rows) * ch - h), (PAD, PAD + len(cols) * cw - w), (0, 0)), mode="reflect")
    out = np.empty((oh, ow, 3), np.uint8)
    err_sum = 0.0
    err_px = 0
    total = len(rows) * len(cols)
    done = 0
    for i, (y0, y1, oy0, oy1) in enumerate(rows):
        for j, (x0, x1, ox0, ox1) in enumerate(cols):
            if check:
                check()
            y = up.run_tile(padded[i * ch:i * ch + th, j * cw:j * cw + tw])
            core = y[PAD * net:(PAD + (y1 - y0)) * net, PAD * net:(PAD + (x1 - x0)) * net]
            # honesty check: shrunk back to the original's size, the answer must look like the original
            back = cv2.resize(core, (x1 - x0, y1 - y0), interpolation=cv2.INTER_AREA) if net > 1 else core
            err = float(np.abs(back - rgb[y0:y1, x0:x1].astype(np.float32) / 255.0).mean())
            if err > TILE_MAX_ERR:
                raise Rejected("bad-answer", "The upscaling model's picture does not look like the original (colours or brightness changed), so it was not used. The model file may be damaged or the wrong one.")
            err_sum += err * (y1 - y0) * (x1 - x0)
            err_px += (y1 - y0) * (x1 - x0)
            size = (ox1 - ox0, oy1 - oy0)
            if size != (core.shape[1], core.shape[0]):
                shrink = size[0] < core.shape[1] or size[1] < core.shape[0]
                core = cv2.resize(core, size, interpolation=cv2.INTER_AREA if shrink else cv2.INTER_LANCZOS4)
            out[oy0:oy1, ox0:ox1] = np.clip(core * 255.0 + 0.5, 0, 255).astype(np.uint8)
            done += 1
            if progress:
                progress(100.0 * done / total)
    mean_err = err_sum / max(1, err_px)
    if mean_err > MEAN_MAX_ERR:
        raise Rejected("bad-answer", "The upscaling model's picture does not look like the original on average, so it was not used.")
    return out, {"tiles": total, "tile": [int(tw), int(th)], "meanError": round(mean_err, 4)}


def enhance_with_fallback(rgb: np.ndarray, up: Upscaler, out_size: Tuple[int, int], tile: int,
                          progress=None, check=None, log: Optional[Callable[[str], None]] = None) -> Tuple[np.ndarray, Dict[str, Any]]:
    """``enhance_array``, but a tile that runs out of memory on the CPU halves the tile size and starts again."""
    while True:
        try:
            return enhance_array(rgb, up, out_size, tile, progress, check)
        except Rejected:
            raise
        except Exception as exc:  # noqa: BLE001
            if not runtime.is_oom(exc):
                raise
            smaller = (tile // 2) // 16 * 16
            if up.fixed or smaller < MIN_TILE:
                raise Rejected("not-enough-memory", "This PC ran out of memory while enlarging. Close other programs, or choose a smaller size.") from exc
            if log:
                log(f"Enhance: out of memory with {tile} px tiles, trying {smaller} px")
            tile = smaller


# ------------------------------------------------------------------ files
def _rgb_profile(icc: Optional[bytes]) -> Optional[bytes]:
    """The colour profile, only when it describes RGB: the picture is handled as RGB, so a CMYK or grey profile written
    next to RGB numbers would make a colour-managed viewer show wrong colours."""
    if icc and len(icc) >= 20 and icc[16:20] == b"RGB ":
        return icc
    return None


def _plausible_dpi(dpi: Any) -> Optional[Tuple[float, float]]:
    """The resolution, unless the file did not really give one (Pillow reports 1 x 1 for a TIFF without it, and
    multiplying that by the enlargement would write a nonsense 2 x 2 into the result)."""
    try:
        x, y = float(dpi[0]), float(dpi[1])
    except (TypeError, ValueError, IndexError, KeyError):
        return None
    if min(x, y) < 10.0 or max(x, y) > 100000.0:
        return None
    return x, y


def load(path: str) -> Dict[str, Any]:
    """The picture, its transparency (or None), its colour profile and resolution. EXIF rotation is applied."""
    try:
        with Image.open(path) as im:
            im = ImageOps.exif_transpose(im)
            icc = _rgb_profile(im.info.get("icc_profile"))
            dpi = _plausible_dpi(im.info.get("dpi"))
            alpha = None
            if im.mode in ("RGBA", "LA", "PA") or (im.mode in ("P", "RGB", "L") and "transparency" in im.info):
                rgba = im.convert("RGBA")
                alpha = np.asarray(rgba.getchannel("A")).copy()
                if alpha.min() == 255:
                    alpha = None
                rgb = np.asarray(rgba.convert("RGB")).copy()
            elif im.mode in ("I;16", "I;16B", "I"):
                arr = np.asarray(im, dtype=np.float32)
                # 16-bit data runs to 65535, whatever the picture's own brightest value is (a dark picture stays dark)
                peak = 65535.0 if float(arr.max()) <= 65535.0 else float(arr.max())
                arr = (np.clip(arr, 0, peak) / peak * 255.0 + 0.5).astype(np.uint8)
                rgb = np.dstack([arr] * 3)
            else:
                rgb = np.asarray(im.convert("RGB")).copy()
    except Rejected:
        raise
    except Exception as exc:  # noqa: BLE001
        raise Rejected("unreadable", f"This file could not be opened as a picture ({exc}).") from exc
    return {"rgb": rgb, "alpha": alpha, "icc": icc, "dpi": dpi}


def picture_size(path: str) -> Tuple[int, int]:
    """Width and height as the picture is shown (EXIF rotation counted), read from the file header without decoding it."""
    try:
        with Image.open(path) as im:
            w, h = im.size
            if im.getexif().get(0x0112) in (5, 6, 7, 8):
                w, h = h, w
            return int(w), int(h)
    except Exception as exc:  # noqa: BLE001
        raise Rejected("unreadable", f"This file could not be opened as a picture ({exc}).") from exc


def _save(rgb: np.ndarray, alpha: Optional[np.ndarray], path: str, fmt: str, icc, dpi, quality: int) -> int:
    imageio._ensure_dir(path)
    kw: Dict[str, Any] = {}
    if icc:
        kw["icc_profile"] = icc
    if dpi:
        kw["dpi"] = (int(round(dpi[0])), int(round(dpi[1])))
    if fmt == "png":
        arr = np.dstack([rgb, alpha]) if alpha is not None else rgb
        im = Image.fromarray(arr, "RGBA" if alpha is not None else "RGB")
        imageio._atomic_save(im, path, "PNG", compress_level=3, **kw)
    else:
        if alpha is not None:  # a JPEG has no transparency: flatten onto white
            a = alpha.astype(np.float32)[..., None] / 255.0
            rgb = np.clip(rgb.astype(np.float32) * a + 255.0 * (1.0 - a) + 0.5, 0, 255).astype(np.uint8)
        im = Image.fromarray(rgb, "RGB")
        imageio._atomic_save(im, path, "JPEG", quality=int(quality), subsampling=0, optimize=True, **kw)
    return os.path.getsize(path)


def output_format(p: Dict[str, Any]) -> str:
    fmt = str(p.get("format") or os.path.splitext(str(p.get("output", "")))[1].lstrip(".")).lower()
    return "png" if fmt == "png" else "jpg"


# -------------------------------------------------------------------- RPC side
def _model(p: Dict[str, Any]) -> Dict[str, Any]:
    m = p.get("model") or {}
    if not m.get("path") or not os.path.exists(m["path"]):
        raise Rejected("no-model", "The upscaling model is not downloaded. Download it on the AI Models page first.")
    return m


def plan(p: Dict[str, Any]) -> Dict[str, Any]:
    """Light call for the app: size and memory for ``p['input']`` at ``p['target']`` (and the model's tile)."""
    # a library photo is planned from its size in millimetres and the print DPI, before its picture exists
    w, h = (int(p["width"]), int(p["height"])) if p.get("width") and p.get("height") else picture_size(p["input"])
    info = plan_size(w, h, p.get("target", "2k"))
    hw = hardware.probe()
    kind = (p.get("model") or {}).get("kind") or "srvgg"
    if kind in UPSCALE_KINDS:
        tile = tile_for(kind, hw["tier"])
        need = memory_gib(w, h, info["outW"], info["outH"], tile, kind)
        avail = hw.get("availableGiB")
        info.update(tile=tile, needGiB=round(need, 1), availableGiB=avail, fits=avail is None or avail >= need)
    info["tier"] = hw["tier"]
    return info


def run(p: Dict[str, Any], ctx) -> Dict[str, Any]:
    """Enlarge ``p['input']`` to ``p['output']``. Returns the facts, or ``{"noop": True, "reason": ...}`` (nothing is
    written) for a picture that is already as big as asked."""
    t0 = time.perf_counter()
    model = _model(p)
    kind = model.get("kind") or "srvgg"
    hw = hardware.probe()
    check_allowed(kind, hw["tier"])
    w, h = picture_size(p["input"])
    info = plan_size(w, h, p.get("target", "2k"))
    if info["blocked"]:
        raise Rejected(info["blockedCode"], info["blocked"])
    if info["noop"]:
        return {"noop": True, "reason": info["reason"], "srcWidth": w, "srcHeight": h}
    out_w, out_h = info["outW"], info["outH"]
    tile = tile_for(kind, hw["tier"])
    need = memory_gib(w, h, out_w, out_h, tile, kind)
    avail = hw.get("availableGiB")
    if avail is not None and avail < need:
        raise Rejected("not-enough-memory", f"This size needs about {need:.0f} GB of free memory and about {avail:.1f} GB is free right now. Close other programs, or choose a smaller size.")
    pic = load(p["input"])
    rgb = pic["rgb"]
    h, w = rgb.shape[:2]
    ctx.progress("enhance", 0)
    up = get_upscaler(model["path"], kind, p.get("device", "auto"), p.get("threads"))
    out, stats = enhance_with_fallback(rgb, up, (out_w, out_h), tile, progress=lambda pct: ctx.progress("enhance", pct * 0.98),
                                       check=ctx.check, log=ctx.log)
    alpha = None
    if pic["alpha"] is not None:  # the transparency is enlarged plainly: it has no detail to invent
        alpha = cv2.resize(pic["alpha"], (out_w, out_h), interpolation=cv2.INTER_CUBIC)
    scale_x, scale_y = out_w / w, out_h / h
    dpi = (pic["dpi"][0] * scale_x, pic["dpi"][1] * scale_y) if pic["dpi"] else None
    fmt = output_format(p)
    size = _save(out, alpha, p["output"], fmt, pic["icc"], dpi, int(p.get("quality", 95)))
    ctx.progress("enhance", 100)
    return {"noop": False, "output": p["output"], "width": out_w, "height": out_h, "srcWidth": w, "srcHeight": h,
            "scale": info["scale"], "format": fmt, "bytes": size, "model": kind, "tiles": stats["tiles"], "tile": stats["tile"],
            "meanError": stats["meanError"], "providers": up.providers, "gpuFallback": up.gpu_fallback,
            "keptProfile": bool(pic["icc"]), "seconds": round(time.perf_counter() - t0, 1)}


def preview(p: Dict[str, Any], ctx) -> Dict[str, Any]:
    """A small before/after: a ``size`` px window of the picture around (``x``, ``y``) (fractions 0..1), enlarged by
    the network and, for comparison, by a plain bicubic resize, both at ``scale`` times and saved as PNG files."""
    t0 = time.perf_counter()
    model = _model(p)
    kind = model.get("kind") or "srvgg"
    hw = hardware.probe()
    check_allowed(kind, hw["tier"])
    pic = load(p["input"])
    rgb = pic["rgb"]
    h, w = rgb.shape[:2]
    if min(h, w) < MIN_SIDE:
        raise Rejected("too-small", "This picture is too small to enlarge.")
    shortest = min(h, w)
    side = int(min(shortest, max(48, min(int(p.get("size", 160)), shortest))))  # never a window bigger than the picture
    cx, cy = float(p.get("x", 0.5)) * w, float(p.get("y", 0.4)) * h
    x0 = int(min(max(0, round(cx - side / 2)), w - side))
    y0 = int(min(max(0, round(cy - side / 2)), h - side))
    crop = rgb[y0:y0 + side, x0:x0 + side]
    scale = float(p.get("scale") or 2.0)
    size = (max(1, round(side * scale)), max(1, round(side * scale)))
    up = get_upscaler(model["path"], kind, p.get("device", "auto"), p.get("threads"))
    after, stats = enhance_with_fallback(crop, up, size, tile_for(kind, hw["tier"]), check=ctx.check, log=ctx.log)
    before = cv2.resize(crop, size, interpolation=cv2.INTER_CUBIC)
    out_dir = p["outDir"]
    os.makedirs(out_dir, exist_ok=True)
    name = str(p.get("name") or "preview")
    files = {}
    for label, arr in (("before", before), ("after", after)):
        files[label] = imageio.save_png(arr, os.path.join(out_dir, f"{name}-{label}.png"))
    return {"before": files["before"], "after": files["after"], "width": size[0], "height": size[1],
            "window": [x0, y0, side, side], "scale": scale, "model": kind, "providers": up.providers,
            "gpuFallback": up.gpu_fallback, "ms": round((time.perf_counter() - t0) * 1000)}
