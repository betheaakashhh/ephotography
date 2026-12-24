"""Print sheets with colour settings: what is written, what is embedded, and that ``None`` changes nothing.

Run from the engine folder:  python -m unittest tests.test_sheet_colour -v
External tools (qpdf, pdftoppm, pikepdf) are used when they are installed, and skipped when they are not.
"""
import io
import os
import re
import shutil
import subprocess
import tempfile
import unittest
import zlib
from pathlib import Path

import numpy as np
from PIL import Image

try:
    from test_colour import photo_array, printer_profile
except ImportError:  # run as tests.test_sheet_colour
    from tests.test_colour import photo_array, printer_profile

from ephoto_engine import colour, icc, pdfout, render


def load_image(path):
    """Open, read fully and close: Windows cannot delete a temp folder while a file in it is still open."""
    with Image.open(path) as im:
        im.load()
        return im.copy()


class Ctx:
    def progress(self, *a, **k):
        pass

    def check(self):
        pass


def no_dates(pdf_bytes: bytes) -> bytes:
    """Pillow's own PDF writer stamps the current time into every file; compare everything except that."""
    return re.sub(rb"D:\d{14}Z", b"D:XXXXXXXXXXXXXXZ", pdf_bytes)


def pdf_objects(data: bytes):
    """A tiny independent PDF reader: checks the xref table against the file and returns {number: body bytes}."""
    assert data.startswith(b"%PDF-1.4"), "header"
    assert data.rstrip().endswith(b"%%EOF"), "trailer"
    start = int(re.search(rb"startxref\n(\d+)\n%%EOF", data).group(1))
    assert data[start:start + 4] == b"xref", "startxref points at the table"
    lines = data[start:].split(b"\n")
    count = int(lines[1].split()[1])
    out = {}
    for n in range(1, count):
        off = int(lines[2 + n][:10])
        head = b"%d 0 obj\n" % n
        assert data[off:off + len(head)] == head, f"xref offset of object {n}"
        end = data.index(b"\nendobj\n", off)
        out[n] = data[off + len(head):end]
    return out


def stream_of(body: bytes) -> bytes:
    declared = int(re.search(rb"/Length (\d+)", body).group(1))
    s = body.index(b"stream\n") + len(b"stream\n")
    return body[s:s + declared]


class SheetCase(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.dir = self._tmp.name
        colour.clear_caches()
        self.photos = []
        for i in range(4):
            p = os.path.join(self.dir, f"p{i}.jpg")
            Image.fromarray(photo_array((255, 255, 255), (600, 466), head=(150 + 10 * i, 110, 80)), "RGB").save(p, quality=95)
            self.photos.append(p)
        self.profile = os.path.join(self.dir, "printer.icc")
        Path(self.profile).write_bytes(printer_profile())

    def tearDown(self):
        colour.clear_caches()
        self._tmp.cleanup()

    def params(self, out, colour_cfg=None, pages=1, formats=("jpg", "png", "pdf"), **extra):
        pl = [{"src": self.photos[i], "x": 5 + 40 * (i % 3), "y": 6 + 52 * (i // 3), "w": 35, "h": 45} for i in range(3)]
        p = {"paper": {"w": 152.4, "h": 101.6}, "dpi": 200, "pages": [{"placements": pl} for _ in range(pages)],
             "cutGuides": "lines", "outDir": os.path.join(self.dir, out), "baseName": "sheet", "formats": list(formats),
             "footer": "Studio", "title": "Sheet title", **extra}
        if colour_cfg is not None:
            p["colour"] = colour_cfg
        return p

    def render(self, out, colour_cfg=None, **kw):
        return render.render_sheet(self.params(out, colour_cfg, **kw), Ctx())


class WithoutColourTest(SheetCase):
    def test_no_settings_means_untagged_files_and_the_same_bytes_every_time(self):
        a, b = self.render("a"), self.render("b")
        for fa, fb in zip(a["files"] + [a["pdf"]], b["files"] + [b["pdf"]]):
            self.assertEqual(no_dates(Path(fa).read_bytes()), no_dates(Path(fb).read_bytes()), os.path.basename(fa))
        self.assertIsNone(load_image(a["files"][0]).info.get("icc_profile"))
        self.assertIsNone(load_image(a["files"][1]).info.get("icc_profile"))
        self.assertNotIn(b"ICCBased", Path(a["pdf"]).read_bytes())
        self.assertNotIn("colour", a)

    def test_empty_settings_are_the_same_as_none(self):
        a, b = self.render("a"), self.render("b", {})
        self.assertEqual(Path(a["files"][0]).read_bytes(), Path(b["files"][0]).read_bytes())
        self.assertEqual(no_dates(Path(a["pdf"]).read_bytes()), no_dates(Path(b["pdf"]).read_bytes()))


class TaggedSrgbTest(SheetCase):
    def test_a_lab_sheet_is_tagged_srgb_and_its_pixels_do_not_move(self):
        plain, tagged = self.render("plain"), self.render("tagged", {"adjust": {}})
        v2 = icc.srgb_v2()
        self.assertEqual(load_image(tagged["files"][0]).info.get("icc_profile"), v2)
        self.assertEqual(load_image(tagged["files"][1]).info.get("icc_profile"), v2)
        for fp, ft in zip(plain["files"], tagged["files"]):
            self.assertEqual(np.asarray(load_image(fp).convert("RGB")).tolist(), np.asarray(load_image(ft).convert("RGB")).tolist())
        self.assertTrue(tagged["colour"]["profileEmbedded"])
        self.assertEqual(tagged["colour"]["mode"], "srgb")


class ProfileSheetTest(SheetCase):
    def test_the_printer_profile_is_embedded_everywhere_and_the_values_are_converted(self):
        want = Path(self.profile).read_bytes()
        plain = self.render("plain")
        res = self.render("conv", {"profile": self.profile, "intent": "relative", "bpc": True}, pages=2)
        self.assertEqual(res["pages"], 2)
        for f in res["files"]:
            self.assertEqual(load_image(f).info.get("icc_profile"), want, os.path.basename(f))
        jp, jc = np.asarray(load_image(plain["files"][0]).convert("RGB")).astype(int), np.asarray(load_image(res["files"][0]).convert("RGB")).astype(int)
        subject = jp.min(axis=2) < 200
        self.assertGreater(np.abs(jp - jc)[subject].mean(), 5, "a gamma 1.8 printer needs different numbers for the same picture")
        self.assertEqual(jc[0, 0].tolist(), [255, 255, 255], "paper stays paper white")
        self.assertEqual(res["colour"]["mode"], "profile")
        self.assertGreaterEqual(min(res["colour"]["whiteSendsAs"]), 250)

    def test_pdf_pages_are_icc_tagged_and_sized_exactly(self):
        want = Path(self.profile).read_bytes()
        res = self.render("pdf", {"profile": self.profile}, pages=2, formats=("pdf",))
        data = Path(res["pdf"]).read_bytes()
        objs = pdf_objects(data)
        icc_objs = [b for b in objs.values() if b"/Alternate /DeviceRGB" in b]
        self.assertEqual(len(icc_objs), 1, "one profile object shared by every page")
        self.assertEqual(zlib.decompress(stream_of(icc_objs[0])), want)
        pages = [b for b in objs.values() if b"/Type /Page " in b]
        self.assertEqual(len(pages), 2)
        for b in pages:
            box = [float(x) for x in re.search(rb"/MediaBox \[0 0 ([\d.]+) ([\d.]+)\]", b).groups()]
            self.assertAlmostEqual(box[0], 6.0 * 72, delta=0.01)   # 152.4 mm = 6 in
            self.assertAlmostEqual(box[1], 4.0 * 72, delta=0.01)   # 101.6 mm = 4 in
        images = [b for b in objs.values() if b"/Subtype /Image" in b]
        self.assertEqual(len(images), 2)
        for b in images:
            self.assertIn(b"/ColorSpace [/ICCBased", b)
            jpg = Image.open(io.BytesIO(stream_of(b)))
            self.assertEqual(jpg.size, (1200, 800))
        self.assertIn(b"/Count 2", data)

    def test_the_title_survives_non_ascii_text(self):
        res = self.render("t", {"profile": self.profile}, formats=("pdf",), title="Foto ünï (rot) \\ 写真")
        info = [b for b in pdf_objects(Path(res["pdf"]).read_bytes()).values() if b"/Producer" in b][0]
        hexed = re.search(rb"/Title <([0-9A-F]+)>", info).group(1)
        self.assertEqual(bytes.fromhex(hexed.decode()).decode("utf-16"), "Foto ünï (rot) \\ 写真")

    def test_a_trim_changes_the_picture_but_never_the_paper(self):
        res = self.render("trim", {"adjust": {"brightness": -30, "contrast": 30, "saturation": 40}}, formats=("png",))
        a = np.asarray(load_image(res["files"][0]).convert("RGB")).astype(int)
        b = np.asarray(load_image(self.render("plain", formats=("png",))["files"][0]).convert("RGB")).astype(int)
        self.assertEqual(a[0, 0].tolist(), [255, 255, 255])
        self.assertGreater(np.abs(a - b).max(), 10)

    def test_a_profile_that_is_not_one_stops_the_export_with_a_clear_error(self):
        bad = os.path.join(self.dir, "bad.icc")
        Path(bad).write_bytes(b"this is not a profile" * 40)
        with self.assertRaises(colour.ProfileRejected) as cm:
            self.render("bad", {"profile": bad})
        self.assertEqual(cm.exception.code, "not-icc")
        self.assertFalse([f for f in os.listdir(os.path.join(self.dir, "bad")) if f.endswith((".jpg", ".png", ".pdf"))] if os.path.isdir(os.path.join(self.dir, "bad")) else [], "nothing half-written")

    def test_the_rpc_method_reports_it_as_invalid_parameters(self):
        from ephoto_engine import __main__ as m

        bad = os.path.join(self.dir, "bad.icc")
        Path(bad).write_bytes(b"x" * 300)
        with self.assertRaises(m.RpcError) as cm:
            m.sheet_render(self.params("rpc", {"profile": bad}), Ctx())
        self.assertEqual(cm.exception.code, -32602)
        self.assertEqual(cm.exception.data, {"code": "not-icc"})


class PdfWriterTest(unittest.TestCase):
    def test_refuses_no_pages_and_is_deterministic(self):
        with tempfile.TemporaryDirectory() as d:
            with self.assertRaises(ValueError):
                pdfout.write_pdf(os.path.join(d, "x.pdf"), [], 300)
            im = Image.new("RGB", (60, 40), (200, 120, 40))
            a = pdfout.write_pdf(os.path.join(d, "a.pdf"), [im], 300, "t", icc.srgb_v2())
            b = pdfout.write_pdf(os.path.join(d, "b.pdf"), [im], 300, "t", icc.srgb_v2())
            self.assertEqual(Path(a).read_bytes(), Path(b).read_bytes())
            self.assertFalse(os.path.exists(a + ".tmp"))

    def test_without_a_profile_the_pages_are_plain_device_rgb(self):
        with tempfile.TemporaryDirectory() as d:
            p = pdfout.write_pdf(os.path.join(d, "a.pdf"), [Image.new("RGB", (8, 8))], 72)
            data = Path(p).read_bytes()
            self.assertIn(b"/ColorSpace /DeviceRGB", data)
            self.assertNotIn(b"ICCBased", data)

    def test_text_is_escaped(self):
        self.assertEqual(pdfout._pdf_text("a(b)c\\d"), b"(a\\(b\\)c\\\\d)")


@unittest.skipUnless(shutil.which("qpdf"), "qpdf is not installed")
class QpdfTest(SheetCase):
    def test_qpdf_accepts_the_file(self):
        res = self.render("q", {"profile": self.profile}, pages=2, formats=("pdf",))
        r = subprocess.run(["qpdf", "--check", res["pdf"]], capture_output=True, text=True)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)


@unittest.skipUnless(shutil.which("pdftoppm"), "pdftoppm (poppler) is not installed")
class ViewerTest(SheetCase):
    def test_a_colour_managed_viewer_gets_the_original_colours_back(self):
        """The point of embedding: a viewer that honours the profile shows the original sRGB picture, while the raw numbers alone
        (what you would see if the profile were ignored) are visibly different."""
        plain = self.render("plain", formats=("png",))
        res = self.render("conv", {"profile": self.profile}, formats=("png", "pdf"))
        out = os.path.join(self.dir, "pp")
        subprocess.run(["pdftoppm", "-r", "100", "-png", "-f", "1", "-l", "1", res["pdf"], out], check=True)
        shown = np.asarray(load_image(out + "-1.png").convert("RGB")).astype(int)
        size = (shown.shape[1], shown.shape[0])
        orig = np.asarray(load_image(plain["files"][0]).convert("RGB").resize(size, Image.LANCZOS)).astype(int)
        raw = np.asarray(load_image(res["files"][0]).convert("RGB").resize(size, Image.LANCZOS)).astype(int)
        subject = orig.min(axis=2) < 200
        self.assertGreater(int(subject.sum()), 1000)
        managed = np.abs(shown - orig)[subject].mean()
        ignored = np.abs(raw - orig)[subject].mean()
        self.assertLess(managed, 6, "profile honoured: same picture")
        self.assertGreater(ignored, managed * 2.5, "profile ignored: clearly different")


try:
    import pikepdf  # noqa: F401

    HAVE_PIKEPDF = True
except ImportError:
    HAVE_PIKEPDF = False


@unittest.skipUnless(HAVE_PIKEPDF, "pikepdf is not installed")
class PikepdfTest(SheetCase):
    def test_a_real_pdf_library_reads_the_profile_and_the_pages(self):
        import pikepdf

        res = self.render("pk", {"profile": self.profile}, pages=2, formats=("pdf",))
        with pikepdf.open(res["pdf"]) as pdf:
            self.assertEqual(len(pdf.pages), 2)
            im = list(pdf.pages[0].Resources.XObject.values())[0]
            self.assertEqual(str(im.ColorSpace[0]), "/ICCBased")
            self.assertEqual(im.ColorSpace[1].read_bytes(), Path(self.profile).read_bytes())
            self.assertEqual(str(pdf.docinfo.Title), "Sheet title")


if __name__ == "__main__":
    unittest.main()
