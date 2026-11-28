"""Robust image loading / saving.

* honours EXIF orientation (phone photos are often stored sideways)
* converts CMYK / 16-bit / palette / grayscale to 8-bit sRGB
* optional HEIC/HEIF support when ``pillow-heif`` is installed (iPhone photos)
* writes JPEGs with DPI metadata and 4:4:4 chroma so print edges stay crisp
"""
from __future__ import annotations

import io
import os
from typing import Optional, Tuple

import numpy as np
from PIL import Image, ImageOps

try:  # optional
    import pillow_heif  # type: ignore

    pillow_heif.register_heif_opener()
    HEIF = True
except Exception:  # noqa: BLE001
    HEIF = False

Image.MAX_IMAGE_PIXELS = 200_000_000  # allow big DSLR files, still guard against bombs

SUPPORTED_EXT = {".jpg", ".jpeg", ".png", ".webp", ".bmp", ".tif", ".tiff"} | ({".heic", ".heif"} if HEIF else set())


def load_rgb(path: str) -> np.ndarray:
    """Load any supported image as an ``HxWx3 uint8`` RGB array (EXIF-rotated)."""
    with Image.open(path) as im:
        im = ImageOps.exif_transpose(im)
        if im.mode in ("I;16", "I;16B", "I"):
            arr = np.asarray(im, dtype=np.float32)
            arr = (arr / max(arr.max(), 1) * 255).astype(np.uint8)
            return np.dstack([arr] * 3)
        if im.mode == "RGBA" or (im.mode == "P" and "transparency" in im.info) or im.mode == "LA":
            # flatten transparency onto white so the segmenter sees a normal photo
            im = im.convert("RGBA")
            bg = Image.new("RGBA", im.size, (255, 255, 255, 255))
            im = Image.alpha_composite(bg, im)
        im = im.convert("RGB")
        return np.asarray(im).copy()


def load_rgba(path: str) -> np.ndarray:
    with Image.open(path) as im:
        return np.asarray(im.convert("RGBA")).copy()


def load_gray(path: str) -> np.ndarray:
    with Image.open(path) as im:
        return np.asarray(im.convert("L")).copy()


def image_size(path: str) -> Tuple[int, int]:
    with Image.open(path) as im:
        im = ImageOps.exif_transpose(im)
        return im.size


def save_jpeg(arr: np.ndarray, path: str, quality: int = 95, dpi: Optional[int] = None) -> str:
    _ensure_dir(path)
    im = Image.fromarray(arr if arr.ndim == 3 else arr, "RGB" if arr.ndim == 3 else "L")
    kw = dict(quality=int(quality), subsampling=0, optimize=True)
    if dpi:
        kw["dpi"] = (int(dpi), int(dpi))
    _atomic_save(im, path, "JPEG", **kw)
    return path


def save_png(arr: np.ndarray, path: str, dpi: Optional[int] = None, compress: int = 3) -> str:
    _ensure_dir(path)
    if arr.ndim == 2:
        mode = "L"
    else:
        mode = "RGBA" if arr.shape[2] == 4 else "RGB"
    im = Image.fromarray(arr, mode)
    kw = dict(compress_level=int(compress))
    if dpi:
        kw["dpi"] = (int(dpi), int(dpi))
    _atomic_save(im, path, "PNG", **kw)
    return path


def jpeg_bytes(arr: np.ndarray, quality: int, dpi: Optional[int] = None) -> bytes:
    buf = io.BytesIO()
    kw = dict(quality=int(quality), subsampling=0 if quality >= 80 else 2, optimize=True)
    if dpi:
        kw["dpi"] = (int(dpi), int(dpi))
    Image.fromarray(arr, "RGB").save(buf, "JPEG", **kw)
    return buf.getvalue()


def _ensure_dir(path: str) -> None:
    d = os.path.dirname(os.path.abspath(path))
    os.makedirs(d, exist_ok=True)


def _atomic_save(im: Image.Image, path: str, fmt: str, **kw) -> None:
    """Write to a temp file then rename, so the UI never reads a half-written image."""
    tmp = f"{path}.tmp-{os.getpid()}"
    im.save(tmp, fmt, **kw)
    os.replace(tmp, path)
