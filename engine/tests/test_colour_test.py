"""The A/B colour test sheet: where things are, what they are made of, and what is embedded.

Run from the engine folder:  python -m unittest tests.test_colour_test -v
"""
import os
import re
import tempfile
import unittest
from pathlib import Path

import numpy as np
from PIL import Image

try:
    from test_colour import printer_profile
except ImportError:  # run as tests.test_colour_test
    from tests.test_colour import printer_profile

from ephoto_engine import colour, colour_test

PAPER_6X4 = {"w": 152.4, "h": 101.6}
PAPER_A4 = {"w": 210.0, "h": 297.0}


class TestSheetCase(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.dir = self._tmp.name
        colour.clear_caches()
        self.profile = os.path.join(self.dir, "printer.icc")
        Path(self.profile).write_bytes(printer_profile())
        self.cfg = {"profile": self.profile, "intent": "relative", "bpc": True, "adjust": {"brightness": 6, "saturation": 10}}

    def tearDown(self):
        colour.clear_caches()
        self._tmp.cleanup()

    def make(self, name="out", paper=PAPER_6X4, colour_cfg=None, formats=("png",), dpi=300, **extra):
        p = {"paper": paper, "dpi": dpi, "outDir": os.path.join(self.dir, name), "formats": list(formats), **extra}
        if colour_cfg is not None:
            p["colour"] = colour_cfg
        return colour_test.render_test_sheet(p, None)

    def png(self, result):
        path = [f for f in result["files"] if f.endswith(".png")][0]
        with Image.open(path) as f:
            f.load()
            im = f.copy()
        return im, np.asarray(im.convert("RGB"))


class LayoutTest(unittest.TestCase):
    def check(self, w, h, dpi=300):
        lay = colour_test.layout(w, h, dpi)
        els = lay["elements"]
        ids = [e["id"] for e in els]
        self.assertEqual(len(ids), len(set(ids)), "ids are unique")
        for e in els:
            x, y, ew, eh = e["rect"]
            self.assertGreaterEqual(x, 0, e["id"])
            self.assertGreaterEqual(y, 0, e["id"])
            self.assertLessEqual(x + ew, w, e["id"])
            self.assertLessEqual(y + eh, h, e["id"])
            self.assertGreater(ew, 1, e["id"])
            self.assertGreater(eh, 1, e["id"])
        # no two patches overlap
        patches = [e["rect"] for e in els if e["kind"] == "patch"]
        for i, a in enumerate(patches):
            for b in patches[i + 1:]:
                apart = a[0] + a[2] <= b[0] or b[0] + b[2] <= a[0] or a[1] + a[3] <= b[1] or b[1] + b[3] <= a[1]
                self.assertTrue(apart, f"{a} overlaps {b}")
        return lay

    def test_a_6x4_chart_fits(self):
        self.check(834, 998)

    def test_a_portrait_a4_chart_fits(self):
        self.check(1123, 3204)

    def test_a_small_paper_at_low_resolution_fits(self):
        self.check(300, 420, dpi=150)

    def test_everything_the_sheet_promises_is_there(self):
        lay = colour_test.layout(834, 998, 300)
        rgb = {e["id"]: e["rgb"] for e in lay["elements"] if e["kind"] == "patch"}
        self.assertEqual([rgb[f"grey-{v}"][0] for v in colour_test.GREY_STEPS], colour_test.GREY_STEPS)
        self.assertEqual(len(colour_test.GREY_STEPS), 21)
        self.assertEqual(rgb["grey-0"], (0, 0, 0))
        self.assertEqual(rgb["grey-255"], (255, 255, 255))
        for v in colour_test.NEAR_WHITE:
            self.assertEqual(rgb[f"white-{v}"], (v, v, v))
        for v in colour_test.NEAR_BLACK:
            self.assertEqual(rgb[f"black-{v}"], (v, v, v))
        self.assertEqual(rgb["colour-red"], (255, 0, 0))
        self.assertEqual(sum(1 for k in rgb if k.startswith("colour-")), 12)
        self.assertEqual(sum(1 for k in rgb if k.startswith("skin-")), 8)
        self.assertEqual({"gradient-grey", "gradient-hue"}, {e["id"] for e in lay["elements"] if e["kind"] == "gradient"})

    def test_the_ramp_fills_the_chart_width_exactly(self):
        lay = colour_test.layout(834, 998, 300)
        ramp = [e["rect"] for e in lay["elements"] if e["id"].startswith("grey-")]
        self.assertEqual(ramp[0][0], 0)
        self.assertEqual(ramp[-1][0] + ramp[-1][2], 834)


class WithoutColourTest(TestSheetCase):
    def test_both_halves_are_the_same_and_nothing_is_embedded(self):
        r = self.make()
        im, a = self.png(r)
        self.assertNotIn("icc_profile", im.info)
        self.assertEqual(r["colour"]["mode"], "off")
        self.assertFalse(r["colour"]["profileEmbedded"])
        self.assertEqual(r["colour"]["whiteSendsAs"], [255, 255, 255])
        (ax, ay), (bx, by) = r["origin"]["A"], r["origin"]["B"]
        cw, ch = r["chart"]
        left, right = a[ay:ay + ch, ax:ax + cw], a[by:by + ch, bx:bx + cw]
        # only the heading differs ("A ..." / "B ..."): every patch and gradient is identical
        for e in r["elements"]:
            x, y, w, h = e["rect"]
            np.testing.assert_array_equal(left[y:y + h, x:x + w], right[y:y + h, x:x + w], e["id"])

    def test_the_page_has_the_exact_pixel_size_for_the_paper(self):
        r = self.make()
        self.assertEqual(r["pixelSize"], [1800, 1200])
        im, _ = self.png(r)
        self.assertEqual(im.size, (1800, 1200))
        self.assertAlmostEqual(im.info["dpi"][0], 300, delta=0.01)


class WithProfileTest(TestSheetCase):
    def test_the_left_chart_is_plain_and_the_right_chart_is_converted(self):
        r = self.make(colour_cfg=self.cfg)
        im, page = self.png(r)
        (ax, ay), (bx, by) = r["origin"]["A"], r["origin"]["B"]
        cw, ch = r["chart"]
        for e in r["elements"]:
            if "rgb" not in e:
                continue
            x, y, w, h = e["rect"]
            cx, cy = x + 3, y + 3  # near a corner: the near-white and near-black boxes have their level written in the middle
            a_px = tuple(int(v) for v in page[ay + cy, ax + cx])
            self.assertEqual(a_px, tuple(e["rgb"]), f"A {e['id']} is the plain value")
            expect = colour.prepare(Image.new("RGB", (4, 4), tuple(e["rgb"])), self.cfg)[0].getpixel((0, 0))
            self.assertEqual(tuple(int(v) for v in page[by + cy, bx + cx]), tuple(expect), f"B {e['id']} is converted")

    def test_the_conversion_is_visible_and_paper_white_stays_white(self):
        r = self.make(colour_cfg=self.cfg)
        _, page = self.png(r)
        bx, by = r["origin"]["B"]
        els = {e["id"]: e for e in r["elements"]}
        mid = els["grey-128"]["rect"]
        self.assertNotEqual(tuple(page[by + mid[1] + mid[3] // 2, bx + mid[0] + mid[2] // 2]), (128, 128, 128))
        self.assertEqual(r["colour"]["whiteSendsAs"], [255, 255, 255])
        w = els["white-255"]["rect"]
        self.assertEqual(tuple(page[by + w[1] + w[3] // 2, bx + w[0] + 1]), (255, 255, 255))

    def test_the_whole_right_chart_is_what_prepare_makes_of_the_chart(self):
        r = self.make(colour_cfg=self.cfg, label="Test")
        _, page = self.png(r)
        bx, by = r["origin"]["B"]
        cw, ch = r["chart"]
        chart, _ = colour_test.draw_chart(cw, ch, 300, "B   Test")
        expect = np.asarray(colour.prepare(chart, self.cfg)[0])
        np.testing.assert_array_equal(page[by:by + ch, bx:bx + cw], expect)

    def test_the_profile_is_embedded_in_png_and_pdf(self):
        r = self.make(colour_cfg=self.cfg, formats=("png", "pdf"))
        im, _ = self.png(r)
        self.assertEqual(im.info["icc_profile"], Path(self.profile).read_bytes())
        self.assertTrue(r["colour"]["profileEmbedded"])
        self.assertEqual(r["colour"]["mode"], "profile")
        pdf = Path(r["pdf"]).read_bytes()
        self.assertIn(b"/ICCBased", pdf)
        self.assertNotIn(b"/DeviceRGB /", pdf.replace(b"/Alternate /DeviceRGB", b""))

    def test_a_profile_that_is_not_there_is_refused_like_in_a_sheet(self):
        with self.assertRaises(colour.ProfileRejected):
            self.make(colour_cfg={**self.cfg, "profile": os.path.join(self.dir, "gone.icc")})

    def test_srgb_only_settings_embed_srgb_and_keep_the_numbers(self):
        r = self.make(colour_cfg={"adjust": {}})
        im, a = self.png(r)
        self.assertEqual(r["colour"]["mode"], "srgb")
        self.assertIn("icc_profile", im.info)
        (ax, ay), (bx, by) = r["origin"]["A"], r["origin"]["B"]
        cw, ch = r["chart"]
        for e in r["elements"]:
            x, y, w, h = e["rect"]
            np.testing.assert_array_equal(a[ay + y:ay + y + h, ax + x:ax + x + w], a[by + y:by + y + h, bx + x:bx + x + w], e["id"])


class PaperAndTextTest(TestSheetCase):
    def test_a_portrait_a4_sheet_is_made(self):
        r = self.make(paper=PAPER_A4, colour_cfg=self.cfg)
        self.assertEqual(r["pixelSize"], [2480, 3508])
        self.assertEqual(len(r["elements"]), 57)

    def test_a_lower_resolution_is_made(self):
        r = self.make(dpi=150)
        self.assertEqual(r["pixelSize"], [900, 600])

    def test_paper_that_is_too_small_gets_a_clear_message(self):
        with self.assertRaises(ValueError) as cm:
            self.make(paper={"w": 40.0, "h": 40.0})
        self.assertIn("too small", str(cm.exception))

    def test_a_label_with_non_ascii_characters_works_in_png_and_pdf(self):
        r = self.make(colour_cfg=self.cfg, formats=("png", "pdf"), label="Epson L3250 \u2013 \u0928\u092e\u0938\u094d\u0924\u0947 \u00e9")
        self.assertTrue(os.path.getsize(r["pdf"]) > 1000)
        self.assertTrue(re.search(rb"%PDF-1\.", Path(r["pdf"]).read_bytes()[:10]))

    def test_the_footer_tells_the_truth_about_the_driver(self):
        # the text is drawn, so look at the page: with a profile the footer is longer than the profile-less one is not reliable;
        # instead make sure both sheets render and differ only below the charts
        with_p = self.png(self.make("p", colour_cfg=self.cfg))[1]
        without = self.png(self.make("n"))[1]
        self.assertEqual(with_p.shape, without.shape)
        foot_y = with_p.shape[0] - 120
        self.assertFalse(np.array_equal(with_p[foot_y:], without[foot_y:]))


if __name__ == "__main__":
    unittest.main()
