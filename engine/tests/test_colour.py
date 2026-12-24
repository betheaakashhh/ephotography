"""Print colour: profile checks, conversion, tone trim, soft-proof, paper-white check.

Printer profiles are built in the tests (a smaller gamut, a darker tone curve, a warm paper white) with ``ephoto_engine.icc`` and
run through the real LittleCMS that Pillow uses, so no real printer profile is needed in the repository.

Run from the engine folder:  python -m unittest tests.test_colour -v
"""
import hashlib
import io
import os
import struct
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import numpy as np
from PIL import Image, ImageCms

from ephoto_engine import colour, icc, imageio

W = icc.D50


def _mix(c, k=0.18):
    """Pull a colorant towards white, keeping red + green + blue = the white point."""
    return tuple(v * (1 - k) + w * k / 3 for v, w in zip(c, W))


def printer_profile(name="Test printer glossy", klass="prtr", gamma=1.8, white=(0.9300, 0.9650, 0.7700), k=0.18):
    return icc.build_rgb_profile(name, device_class=klass, red=_mix(icc.SRGB_RED, k), green=_mix(icc.SRGB_GREEN, k),
                                 blue=_mix(icc.SRGB_BLUE, k), white=white, curves=[icc.gamma_curve(gamma)])


def px(*rows):
    return Image.fromarray(np.array([list(rows)], dtype=np.uint8), "RGB")


class TmpCase(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.dir = self._tmp.name
        colour.clear_caches()

    def tearDown(self):
        colour.clear_caches()
        self._tmp.cleanup()

    def write(self, name, data):
        p = os.path.join(self.dir, name)
        with open(p, "wb") as f:
            f.write(data)
        return p

    def profile(self, name="printer.icc", **kw):
        return self.write(name, printer_profile(**kw))


class IccWriterTest(unittest.TestCase):
    def test_the_embedded_srgb_matches_the_one_in_pillow(self):
        mine = ImageCms.getOpenProfile(io.BytesIO(icc.srgb_v2()))
        ref = ImageCms.ImageCmsProfile(ImageCms.createProfile("sRGB"))
        g = np.arange(256, dtype=np.uint8)
        rng = np.random.default_rng(3)
        arr = np.concatenate([np.stack([g, g, g], 1), rng.integers(0, 256, (4000, 3), dtype=np.uint8)])[None]
        t = ImageCms.buildTransform(mine, ref, "RGB", "RGB", ImageCms.Intent.RELATIVE_COLORIMETRIC)
        out = np.asarray(ImageCms.applyTransform(Image.fromarray(arr, "RGB"), t)).astype(int)
        self.assertLessEqual(np.abs(out - arr.astype(int)).max(), 1)

    def test_version_2_and_the_profile_id_is_the_md5_the_spec_asks_for(self):
        b = icc.srgb_v2()
        self.assertEqual(struct.unpack(">I", b[8:12])[0] >> 24, 2)
        self.assertEqual(b[36:40], b"acsp")
        self.assertEqual(struct.unpack(">I", b[:4])[0], len(b))
        zeroed = bytearray(b)
        zeroed[84:100] = b"\x00" * 16
        self.assertEqual(hashlib.md5(bytes(zeroed)).digest(), b[84:100])

    def test_same_input_same_bytes(self):
        self.assertEqual(printer_profile(), printer_profile())

    def test_bad_arguments_are_refused(self):
        with self.assertRaises(ValueError):
            icc.build_rgb_profile("x", device_class="nope")
        with self.assertRaises(ValueError):
            icc.build_rgb_profile("x", curves=[[0, 1], [0, 1]])


class InspectTest(TmpCase):
    def test_a_printer_profile_is_accepted_and_described(self):
        info = colour.inspect(self.profile())
        self.assertEqual(info["description"], "Test printer glossy")
        self.assertEqual((info["colourSpace"], info["deviceClass"]), ("RGB", "prtr"))
        self.assertTrue(all(info["intents"].values()))
        self.assertGreater(info["paperWhite"]["b"], 0)  # the warm paper shows as a positive b*
        self.assertIsNone(info["warning"])
        self.assertEqual(len(info["sha256"]), 64)

    def test_not_a_profile(self):
        for name, data in (("junk.icc", b"hello" * 100), ("tiny.icc", b"abc"), ("zeros.icc", b"\x00" * 600)):
            with self.assertRaises(colour.ProfileRejected) as cm:
                colour.inspect(self.write(name, data))
            self.assertEqual(cm.exception.code, "not-icc", name)

    def test_missing_file(self):
        with self.assertRaises(colour.ProfileRejected) as cm:
            colour.inspect(os.path.join(self.dir, "nope.icc"))
        self.assertEqual(cm.exception.code, "unreadable")

    def test_only_rgb_is_supported(self):
        lab = ImageCms.ImageCmsProfile(ImageCms.createProfile("LAB")).tobytes()
        with self.assertRaises(colour.ProfileRejected) as cm:
            colour.inspect(self.write("lab.icc", lab))
        self.assertEqual(cm.exception.code, "not-rgb")
        cmyk = bytearray(printer_profile())
        cmyk[16:20] = b"CMYK"
        with self.assertRaises(colour.ProfileRejected) as cm:
            colour.inspect(self.write("cmyk.icc", bytes(cmyk)))
        self.assertIn(cm.exception.code, ("not-rgb", "not-icc"))
        if cm.exception.code == "not-rgb":
            self.assertIn("CMYK", cm.exception.message)

    def test_an_input_device_profile_is_not_a_printer_profile(self):
        with self.assertRaises(colour.ProfileRejected) as cm:
            colour.inspect(self.profile(klass="scnr"))
        self.assertEqual(cm.exception.code, "wrong-class")

    def test_a_display_profile_works_but_is_flagged(self):
        info = colour.inspect(self.profile(klass="mntr"))
        self.assertIn("not a printer profile", info["warning"])


class ConfigTest(unittest.TestCase):
    def test_nothing_means_no_colour_handling(self):
        self.assertIsNone(colour.normalise(None))
        self.assertIsNone(colour.normalise({}))

    def test_values_are_cleaned_and_limited(self):
        c = colour.normalise({"intent": "PERCEPTUAL", "bpc": 0, "adjust": {"gamma": "9", "contrast": float("nan"), "saturation": -999, "brightness": "x"}})
        self.assertEqual(c["intent"], "perceptual")
        self.assertFalse(c["bpc"])
        self.assertEqual(c["adjust"], {"gamma": 2.0, "brightness": 0.0, "contrast": 0.0, "saturation": -60.0})
        self.assertEqual(colour.normalise({"intent": "bogus"})["intent"], "relative")
        self.assertTrue(colour.normalise({"intent": "relative"})["bpc"], "black point compensation is on unless switched off")


class ToneTest(unittest.TestCase):
    def adj(self, **kw):
        return {"gamma": 1.0, "brightness": 0.0, "contrast": 0.0, "saturation": 0.0, **kw}

    def test_black_and_white_never_move(self):
        for kw in ({}, {"gamma": 0.6}, {"gamma": 1.8}, {"brightness": 40}, {"brightness": -40}, {"contrast": 50}, {"contrast": -50},
                   {"gamma": 0.7, "brightness": -25, "contrast": 30}):
            lut = colour.tone_lut(self.adj(**kw))
            self.assertEqual((int(lut[0]), int(lut[255])), (0, 255), kw)
            self.assertTrue(np.all(np.diff(lut.astype(int)) >= 0), f"monotonic {kw}")

    def test_directions(self):
        base = colour.tone_lut(self.adj())
        self.assertTrue(np.array_equal(base, np.arange(256, dtype=np.uint8)))
        self.assertGreater(colour.tone_lut(self.adj(brightness=20))[128], 128)
        self.assertLess(colour.tone_lut(self.adj(brightness=-20))[128], 128)
        self.assertGreater(colour.tone_lut(self.adj(gamma=0.8))[128], 128)
        hi = colour.tone_lut(self.adj(contrast=40))
        self.assertLess(hi[64], 64)     # darks get darker
        self.assertGreater(hi[192], 192)  # lights get lighter
        lo = colour.tone_lut(self.adj(contrast=-40))
        self.assertGreater(lo[64], 64)

    def test_saturation(self):
        img = px((200, 80, 60), (128, 128, 128))
        flat = np.asarray(colour.apply_adjust(img, self.adj(saturation=-60)))[0]
        rich = np.asarray(colour.apply_adjust(img, self.adj(saturation=40)))[0]
        orig = np.asarray(img)[0]
        self.assertLess(int(flat[0].max()) - int(flat[0].min()), int(orig[0].max()) - int(orig[0].min()))
        self.assertGreater(int(rich[0].max()) - int(rich[0].min()), int(orig[0].max()) - int(orig[0].min()))
        self.assertEqual(rich[1].tolist(), [128, 128, 128], "a grey stays grey")

    def test_identity_returns_the_same_image(self):
        img = px((1, 2, 3))
        self.assertIs(colour.apply_adjust(img, self.adj()), img)


class PrepareTest(TmpCase):
    def test_no_settings_change_nothing_and_embed_nothing(self):
        img = px((255, 255, 255), (10, 20, 30))
        out, data, info = colour.prepare(img, None)
        self.assertIs(out, img)
        self.assertIsNone(data)
        self.assertEqual(info["mode"], "off")

    def test_without_a_profile_the_sheet_is_tagged_srgb_and_values_stay(self):
        img = px((255, 255, 255), (10, 20, 30), (200, 100, 50))
        out, data, info = colour.prepare(img, {"adjust": {}})
        self.assertEqual(np.asarray(out).tolist(), np.asarray(img).tolist())
        self.assertEqual(data, icc.srgb_v2())
        self.assertEqual(info["mode"], "srgb")

    def test_a_printer_profile_converts_and_embeds_the_exact_file(self):
        path = self.profile()
        img = px((255, 255, 255), (128, 128, 128), (0, 0, 0))
        out, data, info = colour.prepare(img, {"profile": path, "intent": "relative"})
        self.assertEqual(data, Path(path).read_bytes())
        o = np.asarray(out)[0].astype(int)
        self.assertEqual(o[0].tolist(), [255, 255, 255])
        self.assertEqual(o[2].tolist(), [0, 0, 0])
        self.assertTrue(105 <= o[1][0] <= 113, o[1])  # a gamma 1.8 printer needs a lower number for the same grey
        self.assertEqual(info["mode"], "profile")

    def test_white_stays_paper_white_even_with_a_trim(self):
        path = self.profile()
        for adj in ({}, {"brightness": -40}, {"gamma": 1.6, "contrast": -50, "saturation": 60}):
            self.assertGreaterEqual(min(colour.device_white({"profile": path, "adjust": adj})), 250, adj)

    def test_absolute_colorimetric_shows_the_paper_tint(self):
        path = self.profile()
        grey = px((128, 128, 128))
        rel = np.asarray(colour.prepare(grey, {"profile": path, "intent": "relative"})[0])[0, 0].astype(int)
        ab = np.asarray(colour.prepare(grey, {"profile": path, "intent": "absolute"})[0])[0, 0].astype(int)
        self.assertGreater(ab[2], rel[2], "a warm paper needs more blue to look neutral")

    def test_the_intent_and_black_point_compensation_reach_lcms(self):
        path = self.profile()
        with mock.patch.object(colour.ImageCms, "buildTransform", wraps=colour.ImageCms.buildTransform) as spy:
            colour.prepare(px((1, 2, 3)), {"profile": path, "intent": "perceptual", "bpc": True})
            colour.prepare(px((1, 2, 3)), {"profile": path, "intent": "saturation", "bpc": False})
        # the first call is the check made when the profile is first opened; the last two are the two exports
        (a1, k1), (a2, k2) = spy.call_args_list[-2], spy.call_args_list[-1]
        self.assertEqual(a1[4], ImageCms.Intent.PERCEPTUAL)
        self.assertTrue(a1[5] & ImageCms.Flags.BLACKPOINTCOMPENSATION)
        self.assertEqual(a2[4], ImageCms.Intent.SATURATION)
        self.assertFalse(a2[5] & ImageCms.Flags.BLACKPOINTCOMPENSATION)

    def test_a_changed_profile_file_is_picked_up(self):
        path = self.profile(gamma=1.8)
        before = np.asarray(colour.prepare(px((128, 128, 128)), {"profile": path})[0])[0, 0][0]
        with open(path, "wb") as f:
            f.write(printer_profile(gamma=2.6))
        os.utime(path, (os.path.getmtime(path) + 5, os.path.getmtime(path) + 5))
        after = np.asarray(colour.prepare(px((128, 128, 128)), {"profile": path})[0])[0, 0][0]
        self.assertNotEqual(before, after)

    def test_a_profile_that_went_bad_is_refused_not_used(self):
        path = self.profile()
        colour.prepare(px((1, 2, 3)), {"profile": path})
        with open(path, "wb") as f:
            f.write(b"not a profile any more" * 20)
        os.utime(path, (os.path.getmtime(path) + 5, os.path.getmtime(path) + 5))
        with self.assertRaises(colour.ProfileRejected):
            colour.prepare(px((1, 2, 3)), {"profile": path})


    def test_a_profile_file_that_has_gone_is_a_clean_rejection_everywhere(self):
        path = os.path.join(self.dir, "gone.icc")
        for call in (lambda: colour.prepare(px((1, 2, 3)), {"profile": path}),
                     lambda: colour.softproof(px((1, 2, 3)), {"profile": path}),
                     lambda: colour.device_white({"profile": path})):
            with self.assertRaises(colour.ProfileRejected) as cm:
                call()
            self.assertEqual(cm.exception.code, "missing")
            self.assertIn("not there any more", cm.exception.message)


class SoftproofTest(TmpCase):
    def test_in_gamut_colours_come_back_and_the_paper_is_white(self):
        path = self.profile()
        img = px((255, 255, 255), (128, 128, 128), (60, 60, 60))
        out, info = colour.softproof(img, {"profile": path, "intent": "relative"})
        d = np.abs(np.asarray(out).astype(int) - np.asarray(img).astype(int))
        self.assertLessEqual(int(d.max()), 3)
        self.assertEqual(info["mode"], "profile")

    def test_the_gamut_of_the_printer_shows(self):
        path = self.profile()
        out, _ = colour.softproof(px((255, 0, 0)), {"profile": path})
        r, g, b = np.asarray(out)[0, 0].astype(int)
        self.assertLess(r, 250)
        self.assertGreater(g, 30, "a pure red is outside this printer: it comes back less saturated")

    def test_simulating_the_paper_adds_its_tint(self):
        path = self.profile()
        plain = np.asarray(colour.softproof(px((255, 255, 255)), {"profile": path})[0])[0, 0].astype(int)
        paper = np.asarray(colour.softproof(px((255, 255, 255)), {"profile": path}, simulate_paper=True)[0])[0, 0].astype(int)
        self.assertEqual(plain.tolist(), [255, 255, 255])
        self.assertGreater(paper[0] - paper[2], 2)
        self.assertLess(int(paper.max()), 255)

    def test_without_a_profile_only_the_trim_is_shown(self):
        out, info = colour.softproof(px((128, 128, 128)), {"adjust": {"brightness": 20}})
        self.assertEqual(info["mode"], "tone-only")
        self.assertGreater(int(np.asarray(out)[0, 0, 0]), 128)

    def test_nothing_selected_returns_the_image(self):
        img = px((1, 2, 3))
        out, info = colour.softproof(img, None)
        self.assertIs(out, img)
        self.assertEqual(info["mode"], "off")


def photo_array(bg, size=(450, 350), head=(10, 10, 10)):
    h, w = size
    a = np.empty((h, w, 3), np.uint8)
    a[:] = bg
    yy, xx = np.ogrid[:h, :w]
    a[((yy - h * 0.5) / (h * 0.3)) ** 2 + ((xx - w * 0.5) / (w * 0.25)) ** 2 < 1] = head
    return a


class PaperWhiteTest(TmpCase):
    def photo(self, name, bg):
        p = os.path.join(self.dir, name)
        imageio.save_png(photo_array(bg), p)
        return p

    def test_background_reading(self):
        lvl = colour.background_level(photo_array((255, 255, 255)))
        self.assertEqual(lvl["rgb"], [255, 255, 255])
        self.assertTrue(lvl["whiteish"])
        self.assertFalse(colour.background_level(photo_array((20, 60, 200)))["whiteish"])

    def test_verdicts(self):
        v = lambda bg: colour.judge_background(colour.background_level(photo_array(bg)))["verdict"]
        self.assertEqual(v((255, 255, 255)), "ok")
        self.assertEqual(v((251, 251, 251)), "ok")
        self.assertEqual(v((243, 243, 243)), "tint")
        self.assertEqual(v((222, 222, 222)), "grey")
        self.assertEqual(v((20, 60, 200)), "coloured")

    def test_the_check_reads_files_and_never_writes(self):
        files = [self.photo("white.png", (255, 255, 255)), self.photo("dull.png", (236, 236, 236)), self.photo("blue.png", (30, 70, 180))]
        before = [Path(f).read_bytes() for f in files]
        rep = colour.check_photos(files, None)
        self.assertEqual([x["verdict"] for x in rep["photos"]], ["ok", "tint", "coloured"])
        self.assertEqual(rep["whiteSendsAs"], [255, 255, 255])
        self.assertTrue(rep["whiteOk"])
        self.assertEqual(rep["problems"], 1)
        self.assertEqual(before, [Path(f).read_bytes() for f in files])

    def test_a_trim_or_profile_that_would_grey_the_white_is_reported(self):
        # a profile whose white does not reach device white: a damaged or oddly built one
        dull = icc.build_rgb_profile("Dull printer", device_class="prtr", red=_mix(icc.SRGB_RED), green=_mix(icc.SRGB_GREEN),
                                     blue=_mix(icc.SRGB_BLUE), white=(0.80, 0.83, 0.68), curves=[icc.gamma_curve(1.8)])
        path = self.write("dull.icc", dull)
        files = [self.photo("white.png", (255, 255, 255))]
        rep = colour.check_photos(files, {"profile": path, "intent": "absolute"})
        self.assertIn("whiteSendsAs", rep)
        self.assertEqual(len(rep["photos"][0]["printedBackground"]), 3)

    def test_printed_background_follows_the_settings(self):
        path = self.profile()
        files = [self.photo("white.png", (255, 255, 255))]
        rep = colour.check_photos(files, {"profile": path, "intent": "relative"})
        self.assertGreaterEqual(min(rep["photos"][0]["printedBackground"]), 250)
        self.assertEqual(rep["photos"][0]["verdict"], "ok")


if __name__ == "__main__":
    unittest.main()
