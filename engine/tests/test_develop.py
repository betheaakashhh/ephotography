"""Image editor engine: tone maths, full-size render and retouch tools.

Run from the engine folder:  python -m unittest tests.test_develop -v
"""
import os
import tempfile
import unittest

import cv2
import numpy as np

from ephoto_engine import develop, imageio


def textured_background(h=360, w=480, seed=1):
    rng = np.random.default_rng(seed)
    yy, xx = np.mgrid[0:h, 0:w].astype(np.float32)
    base = np.dstack([90 + 60 * xx / w, 120 + 40 * yy / h, 170 - 30 * xx / w])
    noise = rng.normal(0, 6, (h, w, 3))
    return np.clip(base + noise, 0, 255).astype(np.uint8)


def add_finger(img, cx, cy, rx=22, ry=60):
    out = img.copy()
    cv2.ellipse(out, (cx, cy), (rx, ry), 0, 0, 360, (224, 172, 140), -1, cv2.LINE_AA)
    return out


def psnr(a, b):
    mse = np.mean((a.astype(np.float32) - b.astype(np.float32)) ** 2)
    return 99.0 if mse == 0 else 10 * np.log10(255 ** 2 / mse)


class ToneTests(unittest.TestCase):
    def test_neutral_settings_change_nothing(self):
        c = np.random.default_rng(0).random((32, 32, 3)).astype(np.float32)
        ls = c @ develop.LUMA
        out = develop.tone(c.copy(), ls, ls, None, {})
        self.assertLess(np.abs(out - c).max(), 1e-4)

    def test_exposure_brightens_and_mono_removes_colour(self):
        c = np.full((4, 4, 3), 0.3, np.float32)
        c[..., 0] = 0.6
        ls = c @ develop.LUMA
        bright = develop.tone(c.copy(), ls, ls, None, {"exposure": 50})
        self.assertTrue((bright > c - 1e-6).all())
        mono = develop.tone(c.copy(), ls, ls, None, {"mono": True})
        self.assertLess(np.abs(mono[..., 0] - mono[..., 2]).max(), 1e-6)

    def test_vignette_darkens_corners_not_centre(self):
        c = np.full((101, 101, 3), 0.6, np.float32)
        ls = c @ develop.LUMA
        vv, uu = np.mgrid[0:101, 0:101].astype(np.float32)
        out = develop.tone(c.copy(), ls, ls, ((uu + 0.5) / 101, (vv + 0.5) / 101), {"vignette": -80})
        self.assertAlmostEqual(float(out[50, 50, 0]), 0.6, places=4)
        self.assertLess(float(out[0, 0, 0]), 0.4)


class RenderTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.img = textured_background()
        self.src = imageio.save_png(self.img, os.path.join(self.dir, "src.png"))

    def test_identity_render_reproduces_the_photo(self):
        r = develop.render({"input": self.src, "out": os.path.join(self.dir, "o.jpg"), "M": [1, 0, 0, 0, 1, 0, 0, 0, 1],
                            "outW": 480, "outH": 360, "W": 480, "H": 360})
        self.assertEqual((r["width"], r["height"]), (480, 360))
        self.assertGreater(psnr(imageio.load_rgb(r["path"]), self.img), 33)

    def test_crop_matrix_cuts_the_right_region(self):
        M = [1, 0, -100, 0, 1, -50, 0, 0, 1]
        r = develop.render({"input": self.src, "out": os.path.join(self.dir, "c.jpg"), "M": M, "outW": 200, "outH": 150})
        out = imageio.load_rgb(r["path"])
        self.assertEqual(out.shape, (150, 200, 3))
        self.assertGreater(psnr(out, self.img[50:200, 100:300]), 33)

    def test_adjustments_and_detail_run_at_full_size(self):
        r = develop.render({"input": self.src, "out": os.path.join(self.dir, "a.jpg"), "M": [1, 0, 0, 0, 1, 0, 0, 0, 1],
                            "outW": 480, "outH": 360, "proxyLong": 240,
                            "adjust": {"exposure": 20, "clarity": 40, "denoise": 50, "sharpen": 40, "vignette": -30, "temperature": 20}})
        out = imageio.load_rgb(r["path"]).astype(np.float32)
        self.assertGreater(out[150:210, 200:280].mean(), self.img[150:210, 200:280].mean())


class RetouchTests(unittest.TestCase):
    def test_heal_removes_a_finger_using_nearby_texture(self):
        bg = textured_background()
        img = add_finger(bg, 240, 180)
        stroke = {"t": "heal", "r": 34 / 480, "p": [[240 / 480, 130 / 360], [240 / 480, 230 / 360]]}
        out = develop.apply_stroke(img, stroke)
        self.assertIn("src", out, "a source patch was chosen and recorded")
        region = (slice(125, 235), slice(222, 258))
        before = np.abs(add_finger(bg, 240, 180)[region].astype(np.float32) - bg[region]).mean()
        after = np.abs(img[region].astype(np.float32) - bg[region]).mean()
        self.assertLess(after, before * 0.25, f"finger mostly gone ({before:.1f} -> {after:.1f})")
        self.assertGreater(img[region].std(), 3.0, "keeps real texture, not a flat smear")

    def test_heal_at_the_picture_edge(self):
        bg = textured_background()
        img = add_finger(bg, 6, 300, rx=26, ry=70)
        develop.apply_stroke(img, {"t": "heal", "r": 40 / 480, "p": [[0.0, 250 / 360], [0.0, 355 / 360]]})
        region = (slice(250, 355), slice(0, 20))
        self.assertLess(np.abs(img[region].astype(np.float32) - bg[region]).mean(), 20)

    def test_saved_source_gives_the_same_result_again(self):
        bg = textured_background()
        a, b = add_finger(bg, 240, 180), add_finger(bg, 240, 180)
        stroke = {"t": "heal", "r": 34 / 480, "p": [[0.5, 0.4], [0.5, 0.6]]}
        resolved = develop.apply_stroke(a, stroke)
        develop.apply_stroke(b, resolved)
        self.assertEqual(np.abs(a.astype(int) - b.astype(int)).max(), 0)

    def test_clone_copies_from_the_offset(self):
        img = textured_background()
        img[100:140, 100:140] = (255, 0, 0)
        develop.apply_stroke(img, {"t": "clone", "r": 8 / 480, "p": [[300 / 480, 120 / 360]], "src": [-180 / 480, 0]})
        self.assertGreater(img[120, 300, 0], 230)
        self.assertLess(img[120, 300, 1], 40)

    def test_red_eye_turns_red_pupils_dark(self):
        img = np.full((100, 100, 3), 200, np.uint8)
        cv2.circle(img, (50, 50), 10, (210, 30, 40), -1)
        develop.apply_stroke(img, {"t": "redeye", "r": 14 / 100, "p": [[0.5, 0.5]]})
        r, g, b = img[50, 50].astype(int)
        self.assertLess(r - max(g, b), 15)
        self.assertEqual(tuple(img[5, 5]), (200, 200, 200))

    def test_preview_is_incremental_and_returns_resolved_strokes(self):
        d = tempfile.mkdtemp()
        src = imageio.save_png(add_finger(textured_background(), 240, 180), os.path.join(d, "s.png"))
        s1 = {"t": "heal", "r": 34 / 480, "p": [[0.5, 0.4], [0.5, 0.6]]}
        p = {"input": src, "rawOut": os.path.join(d, "raw.jpg"), "retouchedOut": os.path.join(d, "rt.jpg"), "maxSide": 480}
        r1 = develop.preview({**p, "retouch": [s1]})
        self.assertTrue(os.path.exists(r1["raw"]["path"]) and os.path.exists(r1["retouched"]))
        self.assertIn("src", r1["retouch"][0])
        s2 = {"t": "redeye", "r": 0.02, "p": [[0.1, 0.1]]}
        r2 = develop.preview({**p, "retouch": [r1["retouch"][0], s2]})
        self.assertEqual(r2["retouch"][0], r1["retouch"][0])
        self.assertEqual(r2["full"], {"width": 480, "height": 360})


if __name__ == "__main__":
    unittest.main()
