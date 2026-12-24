"""Print-sheet renderer.

Takes *explicit* placements in millimetres (computed by shared/layout.js so the
on-screen preview and the print are identical) and rasterises them at the
printer resolution. Output:
  * one JPEG/PNG per page  (exact pixel size = paper mm / 25.4 * DPI, DPI tag set)
  * one multi-page PDF whose page size is exactly the paper size, so printing
    at "Actual size / 100 %" gives true 35 x 45 mm photos.

Colour: with a ``colour`` setting (see colour.py) each finished page is converted to the printer's profile and the profile is
embedded in the JPEG, PNG and PDF. Without one (ID photo sheets, or colour switched off) nothing changes: the files are the
same bytes as in versions before 2.6.0.
"""
from __future__ import annotations

import os
from typing import Any, Dict, List, Tuple

import cv2
import numpy as np
from PIL import Image, ImageDraw

from . import colour as colourmod
from . import imageio, pdfout
from .compose import _font, hex_to_rgb, mm_to_px
from .rpc import Context


def _load_fit(path: str, w: int, h: int, cache: Dict[Tuple[str, int, int], np.ndarray]) -> np.ndarray:
    key = (path, w, h)
    if key not in cache:
        img = imageio.load_rgb(path)
        if img.shape[1] != w or img.shape[0] != h:
            interp = cv2.INTER_AREA if img.shape[1] > w else cv2.INTER_CUBIC
            img = cv2.resize(img, (w, h), interpolation=interp)
        cache[key] = img
    return cache[key]


def _guides(draw: ImageDraw.ImageDraw, rects: List[Tuple[int, int, int, int]], mode: str, dpi: int, color) -> None:
    if mode == "none":
        return
    lw = max(1, int(round(dpi / 300)))
    if mode == "lines":
        for (x, y, w, h) in rects:
            draw.rectangle([x - lw, y - lw, x + w - 1 + lw, y + h - 1 + lw], outline=color, width=lw)
        return
    # crop marks: short ticks pointing away from each corner (photos are pasted
    # afterwards, so ticks never cover a photo)
    L = mm_to_px(2.5, dpi)
    off = mm_to_px(0.6, dpi)
    for (x, y, w, h) in rects:
        for cx, sx in ((x, -1), (x + w - 1, 1)):
            for cy, sy in ((y, -1), (y + h - 1, 1)):
                draw.line([cx + sx * off, cy, cx + sx * (off + L), cy], fill=color, width=lw)
                draw.line([cx, cy + sy * off, cx, cy + sy * (off + L)], fill=color, width=lw)


def write_outputs(pages: List[Image.Image], page_icc: "bytes | None", formats: List[str], out_dir: str, base: str, dpi: int,
                  title: str) -> Tuple[List[str], "str | None"]:
    """Write the finished pages as JPEG / PNG (one file per page) and one PDF, embedding ``page_icc`` when there is one.

    Without a profile the files are written exactly as versions before 2.6.0 wrote them."""
    files: List[str] = []
    icc_kw = {"icc_profile": page_icc} if page_icc else {}
    for pi, canvas in enumerate(pages):
        suffix = f"_p{pi + 1}" if len(pages) > 1 else ""
        if "jpg" in formats:
            path = os.path.join(out_dir, f"{base}{suffix}.jpg")
            tmp = path + ".tmp"
            canvas.save(tmp, "JPEG", quality=95, subsampling=0, dpi=(dpi, dpi), **icc_kw)
            os.replace(tmp, path)
            files.append(path)
        if "png" in formats:
            path = os.path.join(out_dir, f"{base}{suffix}.png")
            canvas.save(path + ".tmp", "PNG", dpi=(dpi, dpi), **icc_kw)
            os.replace(path + ".tmp", path)
            files.append(path)
    pdf = None
    if "pdf" in formats and pages:
        pdf = os.path.join(out_dir, f"{base}.pdf")
        if page_icc:
            pdfout.write_pdf(pdf, pages, float(dpi), title, page_icc)
        else:  # no colour settings: exactly what earlier versions wrote
            tmp = pdf + ".tmp"
            pages[0].save(tmp, "PDF", resolution=float(dpi), save_all=True, append_images=pages[1:],
                          quality=95, subsampling=0, title=title)
            os.replace(tmp, pdf)
    return files, pdf


def render_sheet(p: Dict[str, Any], ctx: Context) -> Dict[str, Any]:
    dpi = int(p.get("dpi", 300))
    paper = p["paper"]
    pw, ph = mm_to_px(paper["w"], dpi), mm_to_px(paper["h"], dpi)
    bgc = hex_to_rgb(p.get("background", "#ffffff"))
    guide_mode = p.get("cutGuides", "lines")
    guide_color = hex_to_rgb(p.get("guideColor", "#b8b8b8"))
    out_dir = p["outDir"]
    base = p.get("baseName", "sheet")
    formats = p.get("formats", ["jpg", "pdf"])
    os.makedirs(out_dir, exist_ok=True)
    cache: Dict[Tuple[str, int, int], np.ndarray] = {}
    colour_cfg = p.get("colour")
    pages_out: List[Image.Image] = []
    page_icc = None
    cinfo: Dict[str, Any] = {"mode": "off"}
    pages = p["pages"]
    total = sum(len(pg["placements"]) for pg in pages) or 1
    done = 0

    for pi, page in enumerate(pages):
        canvas = Image.new("RGB", (pw, ph), bgc)
        draw = ImageDraw.Draw(canvas)
        rects = []
        for pl in page["placements"]:
            x, y = mm_to_px(pl["x"], dpi), mm_to_px(pl["y"], dpi)
            w, h = mm_to_px(pl["w"], dpi), mm_to_px(pl["h"], dpi)
            rects.append((x, y, w, h))
        _guides(draw, rects, guide_mode, dpi, guide_color)
        for pl, (x, y, w, h) in zip(page["placements"], rects):
            img = _load_fit(pl["src"], w, h, cache)
            canvas.paste(Image.fromarray(img), (x, y))
            done += 1
            ctx.progress("render", 100 * done / total)
            ctx.check()
        footer = p.get("footer")
        if footer:
            fs = max(10, mm_to_px(2.2, dpi))
            font = _font(fs)
            tw = draw.textlength(footer, font=font)
            draw.text(((pw - tw) / 2, ph - fs - mm_to_px(1.0, dpi)), footer, fill=(120, 120, 120), font=font)
        canvas, page_icc, cinfo = colourmod.prepare(canvas, colour_cfg)
        pages_out.append(canvas)

    files, pdf = write_outputs(pages_out, page_icc, formats, out_dir, base, dpi, p.get("title", "ePhotography print sheet"))
    result = {"files": files, "pdf": pdf, "pages": len(pages_out), "pixelSize": [pw, ph], "dpi": dpi}
    if colour_cfg:
        result["colour"] = {**cinfo, "profileEmbedded": bool(page_icc), "whiteSendsAs": list(colourmod.device_white(colour_cfg))}
    return result
