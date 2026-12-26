"""Robust image loading / saving.

* honours EXIF orientation (phone photos are often stored sideways)
* converts CMYK / 16-bit / palette / grayscale to 8-bit sRGB
* converts from an embedded ICC profile (iPhone Display P3, camera Adobe RGB) to sRGB
* optional HEIC/HEIF support when ``pillow-heif`` is installed (iPhone photos)
* writes JPEGs with DPI metadata and 4:4:4 chroma so print edges stay crisp
"""
from __future__ import annotations

import io
import itertools
import os
import threading
import time
from typing import Optional, Tuple

import numpy as np
from PIL import Image, ImageCms, ImageOps

try:  # optional
    import pillow_heif  # type: ignore

    pillow_heif.register_heif_opener()
    HEIF = True
except Exception:  # noqa: BLE001
    HEIF = False

Image.MAX_IMAGE_PIXELS = 200_000_000  # allow big DSLR files, still guard against bombs

SUPPORTED_EXT = {".jpg", ".jpeg", ".png", ".webp", ".bmp", ".tif", ".tiff"} | ({".heic", ".heif"} if HEIF else set())


def _to_srgb(im: Image.Image) -> Image.Image:
    """``im`` converted from its embedded colour profile to sRGB. Unchanged if it has none or it cannot be used."""
    icc = im.info.get("icc_profile")
    if not icc:
        return im
    try:
        profile = ImageCms.ImageCmsProfile(io.BytesIO(icc))
        if "srgb" in ImageCms.getProfileDescription(profile).lower():
            return im  # already sRGB: converting would only add rounding
        if im.mode == "P":
            im = im.convert("RGBA")
        alpha = im.getchannel("A") if im.mode in ("RGBA", "LA") else None
        if alpha is not None:
            im = im.convert("RGB" if im.mode == "RGBA" else "L")
        out = ImageCms.profileToProfile(im, profile, ImageCms.createProfile("sRGB"), outputMode="RGB")
        if alpha is not None:
            out.putalpha(alpha)
        return out
    except (ImageCms.PyCMSError, OSError, ValueError):
        return im  # damaged, or not a profile for this kind of image


def load_rgb(path: str) -> np.ndarray:
    """Load any supported image as an ``HxWx3 uint8`` RGB array (EXIF-rotated)."""
    with Image.open(path) as im:
        im = ImageOps.exif_transpose(im)
        if im.mode in ("I;16", "I;16B", "I"):
            arr = np.asarray(im, dtype=np.float32)
            arr = (arr / max(arr.max(), 1) * 255).astype(np.uint8)
            return np.dstack([arr] * 3)
        im = _to_srgb(im)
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


_tmp_counter = itertools.count()


def _replace_with_retry(tmp: str, path: str, attempts: int = 12) -> None:
    """``os.replace`` that rides out short Windows file locks.

    On Windows a rename fails with WinError 32 / 5 while another process has the target open
    for reading (the app showing the previous image, an antivirus scan, the indexer). Those
    locks last milliseconds, so retry for about a second before giving up.
    """
    for i in range(attempts):
        try:
            os.replace(tmp, path)
            return
        except PermissionError:
            if i == attempts - 1:
                raise
            time.sleep(0.02 * (i + 1))


def _atomic_save(im: Image.Image, path: str, fmt: str, **kw) -> None:
    """Write to a temp file then rename, so the UI never reads a half-written image.

    The temp name is unique per call (process, thread and a counter). Two calls for the same
    target can run at once (the editor asks for the same preview twice); with one shared temp
    name they would write into the same file and the rename failed on Windows.
    """
    tmp = f"{path}.tmp-{os.getpid()}-{threading.get_ident()}-{next(_tmp_counter)}"
    try:
        im.save(tmp, fmt, **kw)
        _replace_with_retry(tmp, path)
    except BaseException:
        try:
            os.remove(tmp)
        except OSError:
            pass
        raise
