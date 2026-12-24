"""The colour test sheet: one page to print, to see what your printer and paper do with the colour settings.

The page has two identical charts side by side:

  A  the numbers exactly as they are (plain sRGB: what a print without any colour settings gets)
  B  the same chart after the colour settings (printer profile, tone trim)

Both halves go to the printer in one pass on one sheet of paper, so a difference between A and B is the effect of the settings
and not of two different prints. Each chart holds what shows problems first: a grey ramp, steps just below paper white and just
above black (to find where the paper and the ink run out), saturated and softer colours, skin tones, and two smooth gradients
(to find banding).

``layout()`` returns every element with its position and exact colour, so the tests (and a later colour check of a scanned print)
do not have to guess where things are.
"""
from __future__ import annotations

import colorsys
import os
from typing import Any, Dict, List, Optional, Tuple

import numpy as np
from PIL import Image, ImageDraw

from . import colour as colourmod
from .compose import _font, mm_to_px
from .render import write_outputs

Rect = Tuple[int, int, int, int]  # x, y, w, h in pixels

GREY_STEPS = [round(i * 255 / 20) for i in range(21)]
NEAR_WHITE = [255, 253, 251, 249, 246, 243, 240]
NEAR_BLACK = [0, 2, 4, 7, 10, 14, 20]
COLOURS = [  # two rows of six: pure, then softer
    ("red", (255, 0, 0)), ("green", (0, 255, 0)), ("blue", (0, 0, 255)),
    ("cyan", (0, 255, 255)), ("magenta", (255, 0, 255)), ("yellow", (255, 255, 0)),
    ("soft-red", (200, 60, 60)), ("soft-green", (60, 170, 80)), ("soft-blue", (60, 90, 200)),
    ("soft-cyan", (60, 190, 200)), ("soft-magenta", (200, 70, 170)), ("soft-yellow", (230, 210, 60)),
]
SKIN = [(255, 224, 205), (245, 205, 176), (234, 190, 153), (215, 160, 120), (190, 130, 95), (150, 98, 70), (110, 70, 50), (70, 45, 35)]


def _grid(x: int, y: int, w: int, h: int, values: List[Any], ident: str, gap: int = 0, cols: Optional[int] = None) -> List[Dict[str, Any]]:
    """Patches in a row (or a grid of ``cols`` columns) filling a rectangle."""
    cols = cols or len(values)
    rows = -(-len(values) // cols)
    ch = (h - gap * (rows - 1)) // rows
    # column edges are spread over the whole width, so the row always ends exactly at x + w
    edge = lambda c: int(round(c * (w + gap) / cols))
    out = []
    for i, v in enumerate(values):
        r, c = divmod(i, cols)
        cx, cw = x + edge(c), edge(c + 1) - edge(c) - gap
        if isinstance(v, int):            # a grey level
            name, rgb = str(v), (v, v, v)
        elif isinstance(v[0], str):       # (name, rgb)
            name, rgb = v
        else:                             # an rgb triple
            name, rgb = str(i), v
        out.append({"id": f"{ident}-{name}", "kind": "patch", "rect": (cx, y + r * (ch + gap), cw, ch), "rgb": tuple(int(t) for t in rgb)})
    return out


def layout(col_w: int, col_h: int, dpi: int) -> Dict[str, Any]:
    """Where everything goes inside one chart (coordinates are inside the chart, in pixels)."""
    mm = lambda v: max(1, int(round(v * dpi / 25.4)))
    label_h = mm(3.2)
    gap = mm(1.2)
    rows = [  # (name, relative height)
        ("title", 1.3), ("ramp", 2.0), ("ramp-numbers", 0.8), ("white-label", 0.8), ("white", 1.4), ("black-label", 0.8), ("black", 1.4),
        ("colour-label", 0.8), ("colours", 3.2), ("skin-label", 0.8), ("skin", 1.7), ("grad-label", 0.8), ("grey-grad", 1.0), ("hue-grad", 1.0),
    ]
    spare = col_h - gap * (len(rows) - 1)
    unit = spare / sum(h for _, h in rows)
    y = 0
    box: Dict[str, Rect] = {}
    for name, rel in rows:
        h = max(2, int(rel * unit))
        box[name] = (0, y, col_w, h)
        y += h + gap
    els: List[Dict[str, Any]] = []
    x, yy, w, h = box["ramp"]
    els += _grid(x, yy, w, h, GREY_STEPS, "grey")
    x, yy, w, h = box["white"]
    els += _grid(x, yy, w, h, NEAR_WHITE, "white", gap=mm(0.8))
    x, yy, w, h = box["black"]
    els += _grid(x, yy, w, h, NEAR_BLACK, "black", gap=mm(0.8))
    x, yy, w, h = box["colours"]
    els += _grid(x, yy, w, h, COLOURS, "colour", gap=mm(0.8), cols=6)
    x, yy, w, h = box["skin"]
    els += _grid(x, yy, w, h, SKIN, "skin", gap=mm(0.8))
    for name, ident in (("grey-grad", "gradient-grey"), ("hue-grad", "gradient-hue")):
        els.append({"id": ident, "kind": "gradient", "rect": box[name]})
    return {"boxes": box, "elements": els, "label_h": label_h, "mm": mm}


def _gradient(w: int, h: int, hue: bool) -> np.ndarray:
    t = np.linspace(0.0, 1.0, w, dtype=np.float64)
    if hue:
        row = np.array([colorsys.hsv_to_rgb(v * 0.999, 1.0, 1.0) for v in t]) * 255.0
    else:
        row = np.stack([t * 255.0] * 3, axis=1)
    return np.repeat(np.clip(np.rint(row), 0, 255).astype(np.uint8)[None], h, axis=0)


def draw_chart(col_w: int, col_h: int, dpi: int, title: str) -> Tuple[Image.Image, Dict[str, Any]]:
    """One chart on white paper. Returns the image and its layout."""
    lay = layout(col_w, col_h, dpi)
    img = Image.new("RGB", (col_w, col_h), (255, 255, 255))
    d = ImageDraw.Draw(img)
    fs = max(9, lay["mm"](2.3))
    font, small = _font(fs), _font(max(8, int(fs * 0.8)))
    ink = (0, 0, 0)
    for el in lay["elements"]:
        x, y, w, h = el["rect"]
        if el["kind"] == "patch":
            d.rectangle([x, y, x + w - 1, y + h - 1], fill=el["rgb"])
            if el["id"].startswith(("white-", "black-")):  # the level in each box, so a box can be named when you report it
                txt = str(el["rgb"][0])
                l, t, r, bt = d.textbbox((0, 0), txt, font=small)
                d.text((x + (w - (r - l)) // 2 - l, y + (h - (bt - t)) // 2 - t), txt, font=small,
                       fill=(120, 120, 120) if el["id"][0] == "w" else (150, 150, 150))
        else:
            arr = _gradient(w, h, hue=el["id"].endswith("hue"))
            img.paste(Image.fromarray(arr, "RGB"), (x, y))
    b = lay["boxes"]
    d.text((0, b["title"][1]), title, fill=ink, font=font)
    for key, text in (("white-label", "Just below paper white - on the paper, the first box you can see"),
                      ("black-label", "Just above black - the first box that is lighter than the black"),
                      ("colour-label", "Colours: pure, then softer"), ("skin-label", "Skin tones, fair to deep"),
                      ("grad-label", "Gradients: any visible bands?")):
        d.text((0, b[key][1]), text, fill=ink, font=small)
    # numbers under the ramp, every fourth step
    x0, y0, w0, h0 = b["ramp-numbers"]
    ramp = [e for e in lay["elements"] if e["id"].startswith("grey-")]
    for i, e in enumerate(ramp):
        if i % 4 == 0:
            d.text((e["rect"][0], y0), str(e["rgb"][0]), fill=ink, font=small)
    return img, lay


def render_test_sheet(p: Dict[str, Any], ctx: Any = None) -> Dict[str, Any]:
    """Make the test sheet files. ``colour`` is the same dictionary ``sheet.render`` takes; ``None`` gives A = B."""
    dpi = int(p.get("dpi", 300))
    paper = p["paper"]
    pw, ph = mm_to_px(paper["w"], dpi), mm_to_px(paper["h"], dpi)
    mm = lambda v: max(1, int(round(v * dpi / 25.4)))
    margin = mm(max(4.0, min(paper["w"], paper["h"]) * 0.04))
    mid = mm(3.0)
    foot_h = mm(9.0)
    col_w = (pw - 2 * margin - mid) // 2
    col_h = ph - 2 * margin - foot_h
    if col_w < mm(25) or col_h < mm(40):
        raise ValueError("The paper is too small for the colour test sheet (about 60 x 80 mm is the minimum).")
    cfg = p.get("colour")
    label = (p.get("label") or "").strip()

    a, lay = draw_chart(col_w, col_h, dpi, "A   plain sRGB, no settings")
    b_title = f"B   {label}" if label else ("B   your colour settings" if cfg else "B   (no settings: same as A)")
    b_raw, _ = draw_chart(col_w, col_h, dpi, b_title)
    # the converted chart keeps its own title text, converted with everything else
    b, page_icc, cinfo = colourmod.prepare(b_raw, cfg)

    page = Image.new("RGB", (pw, ph), (255, 255, 255))
    page.paste(a, (margin, margin))
    page.paste(b, (margin + col_w + mid, margin))
    d = ImageDraw.Draw(page)
    fs = max(9, mm(2.1))
    font = _font(fs)
    if page_icc and (colourmod.normalise(cfg) or {}).get("profile"):
        notes = ["Print at 100% / Actual size. Turn the printer driver's colour management OFF (B is already converted),",
                 "use the paper you will really print on, then compare A and B with each other and with the screen."]
    else:
        notes = ["Print at 100% / Actual size on the paper you will really print on.",
                 "There is no printer profile, so B differs from A only by the tone trim (if any). Compare A and B."]
    for i, line in enumerate(notes):
        d.text((margin, ph - margin - foot_h + mm(1.0) + i * (fs + mm(0.8))), line, fill=(90, 90, 90), font=font)

    out_dir = p["outDir"]
    os.makedirs(out_dir, exist_ok=True)
    formats = p.get("formats") or ["png", "pdf"]
    files, pdf = write_outputs([page], page_icc, list(formats), out_dir, p.get("baseName", "colour-test"), dpi, "ePhotography colour test sheet")
    return {
        "files": files, "pdf": pdf, "pixelSize": [pw, ph], "dpi": dpi,
        "origin": {"A": [margin, margin], "B": [margin + col_w + mid, margin]},
        "chart": [col_w, col_h],
        "elements": [{"id": e["id"], "rect": list(e["rect"]), **({"rgb": list(e["rgb"])} if "rgb" in e else {})} for e in lay["elements"]],
        "colour": {**cinfo, "profileEmbedded": bool(page_icc), "whiteSendsAs": list(colourmod.device_white(cfg))},
    }
