"""A minimal PDF writer for print sheets that carry an ICC profile.

Pillow's own PDF writer labels every page ``DeviceRGB`` and drops the profile, so a sheet converted to a printer's paper profile
would reach the printer or the lab as "untagged RGB". This writes one JPEG-compressed image per page, whose colour space is
``[/ICCBased <profile>]``, which every PDF viewer, RIP and lab workflow reads.

Nothing else is in the file: no dates (the same input always gives the same bytes), no JavaScript, no fonts. Pages are sized
from the pixel size and the DPI, so a sheet prints at exactly the paper size it was made for.
"""
from __future__ import annotations

import io
import os
import zlib
from typing import List, Optional, Sequence

from PIL import Image


def _pdf_text(s: str) -> bytes:
    """A PDF text string: plain ASCII in parentheses when possible, else UTF-16BE with a byte order mark in hex."""
    try:
        raw = s.encode("ascii")
        return b"(" + raw.replace(b"\\", b"\\\\").replace(b"(", b"\\(").replace(b")", b"\\)") + b")"
    except UnicodeEncodeError:
        return b"<" + (b"\xfe\xff" + s.encode("utf-16-be")).hex().upper().encode("ascii") + b">"


def _stream(dictionary: bytes, data: bytes) -> bytes:
    return b"<< " + dictionary + b" /Length " + str(len(data)).encode() + b" >>\nstream\n" + data + b"\nendstream"


def jpeg_page(img: Image.Image, quality: int = 95) -> bytes:
    buf = io.BytesIO()
    img.convert("RGB").save(buf, "JPEG", quality=int(quality), subsampling=0)
    return buf.getvalue()


def write_pdf(
    path: str,
    pages: Sequence[Image.Image],
    dpi: float,
    title: str = "",
    icc_profile: Optional[bytes] = None,
    quality: int = 95,
) -> str:
    """Write ``pages`` (RGB images) to ``path`` atomically. ``icc_profile`` is the profile the pixel values are in."""
    if not pages:
        raise ValueError("no pages")
    objs: List[bytes] = []  # object n is objs[n - 1]

    def add(body: bytes) -> int:
        objs.append(body)
        return len(objs)

    catalog = add(b"")   # 1, filled in below
    pages_root = add(b"")  # 2
    info = add(b"<< /Title " + _pdf_text(title or "ePhotography print sheet") + b" /Producer (ePhotography Studio) >>")
    icc_ref = None
    if icc_profile:
        icc_ref = add(_stream(b"/N 3 /Alternate /DeviceRGB /Filter /FlateDecode", zlib.compress(icc_profile, 6)))
    cs = b"[/ICCBased %d 0 R]" % icc_ref if icc_ref else b"/DeviceRGB"

    kids: List[int] = []
    for im in pages:
        w, h = im.size
        wpt, hpt = w * 72.0 / dpi, h * 72.0 / dpi
        img_id = add(_stream(
            b"/Type /XObject /Subtype /Image /Width %d /Height %d /ColorSpace %s /BitsPerComponent 8 /Filter /DCTDecode" % (w, h, cs),
            jpeg_page(im, quality),
        ))
        content = b"q %.4f 0 0 %.4f 0 0 cm /Im0 Do Q" % (wpt, hpt)
        content_id = add(_stream(b"", content))
        page_id = add(
            b"<< /Type /Page /Parent %d 0 R /MediaBox [0 0 %.4f %.4f] /Resources << /XObject << /Im0 %d 0 R >> >> /Contents %d 0 R >>"
            % (pages_root, wpt, hpt, img_id, content_id)
        )
        kids.append(page_id)

    objs[catalog - 1] = b"<< /Type /Catalog /Pages %d 0 R >>" % pages_root
    objs[pages_root - 1] = b"<< /Type /Pages /Count %d /Kids [%s] >>" % (len(kids), b" ".join(b"%d 0 R" % k for k in kids))

    out = bytearray(b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")
    offsets = []
    for n, body in enumerate(objs, 1):
        offsets.append(len(out))
        out += b"%d 0 obj\n" % n + body + b"\nendobj\n"
    xref = len(out)
    out += b"xref\n0 %d\n" % (len(objs) + 1) + b"0000000000 65535 f \n"
    for off in offsets:
        out += b"%010d 00000 n \n" % off
    out += b"trailer\n<< /Size %d /Root %d 0 R /Info %d 0 R >>\nstartxref\n%d\n%%%%EOF\n" % (len(objs) + 1, catalog, info, xref)

    tmp = path + ".tmp"
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    with open(tmp, "wb") as f:
        f.write(out)
    os.replace(tmp, path)
    return path
