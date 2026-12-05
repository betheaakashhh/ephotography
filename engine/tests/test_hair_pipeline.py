"""Hair-friendly refinement, the head-crop second pass and mirrored averaging.

The synthetic scenes and the stand-in network live in engine/bench (see bench/fakenet.py: a simulation of the
network's resolution limit, not a real model). Run from the engine folder:
    python -m unittest discover -s tests
"""
from __future__ import annotations

import os
import tempfile
import unittest
from unittest import mock

import cv2
import numpy as np

from bench import metrics, synth
from bench.fakenet import FakeNet
from ephoto_engine import imageio, matting, pipeline, segment


def _ctx():
    c = mock.Mock()
    c.progress = lambda *a, **k: None
    c.check = lambda: None
    c.log = lambda *a, **k: None
    return c


def _face(scene):
    f = scene.face
    return {**f, "score": 0.99, "roll": 0.0, "detector": "fake", "crownSource": "estimate",
            "landmarks": {"rightEye": (f["cx"] - 40, f["eyeY"]), "leftEye": (f["cx"] + 40, f["eyeY"]),
                          "nose": (f["cx"], f["eyeY"] + 60), "mouthRight": (f["cx"] - 30, f["mouthY"]),
                          "mouthLeft": (f["cx"] + 30, f["mouthY"])}}


class RefineTests(unittest.TestCase):
    def test_keep_subject_reach_follows_grow(self):
        a = np.zeros((400, 600), np.float32)
        a[100:400, 150:450] = 1.0      # the body
        a[60:70, 290:292] = 0.4        # a thin loose hair 30 px above it
        a[10:20, 520:530] = 1.0        # a small detached blob: gives keep_subject something to clean (it does
                                       # nothing when the picture has a single piece)
        near = matting.keep_subject(a, (200, 150, 200, 200), grow=60)
        far = matting.keep_subject(a, (200, 150, 200, 200), grow=10)
        self.assertGreater(near[60:70, 290:292].max(), 0.39, "wide reach keeps the loose hair")
        self.assertEqual(far[60:70, 290:292].max(), 0.0, "narrow reach (the old default) deletes it")
        self.assertTrue(np.array_equal(near[100:400, 150:450], a[100:400, 150:450]))

    def test_black_point_map(self):
        m = matting.black_point_map((400, 600), (200, 100, 400, 300), 0.10, 0.03)
        self.assertEqual(m.shape, (400, 600))
        self.assertAlmostEqual(float(m[350, 20]), 0.10, places=3)      # far outside: unchanged
        self.assertAlmostEqual(float(m[200, 300]), 0.03, places=2)     # inside the zone: low
        self.assertTrue(0.03 - 1e-4 <= m.min() and m.max() <= 0.10 + 1e-4)
        self.assertLess(float(np.abs(np.diff(m, axis=1)).max()), 0.01, "soft edge, no seam")
        # a zone black point above the global one never raises it
        self.assertAlmostEqual(float(matting.black_point_map((50, 50), (0, 0, 50, 50), 0.02, 0.5).max()), 0.02, places=4)

    def test_hair_keep_recovers_strands_without_haze(self):
        sc = synth.make_scene(300, 0, "textured")
        coarse = FakeNet(sc.alpha, seed=0).predict(sc.rgb)
        rgb_f = sc.rgb.astype(np.float32) / 255.0
        opts = {"hardness": 0.45, "fillHoles": True, "removeIslands": True}
        old = matting.refine_alpha(rgb_f, coarse, {**opts, "hairKeep": False}, seed_box=sc.face["box"])
        new = matting.refine_alpha(rgb_f, coarse, {**opts, "headPx": 300, "hairZone": pipeline.hair_zone(sc.face)},
                                   seed_box=sc.face["box"])
        mo = metrics.evaluate(old, sc.alpha, sc.strands, sc.solid)
        mn = metrics.evaluate(new, sc.alpha, sc.strands, sc.solid)
        self.assertGreater(mn["strand_recall"], mo["strand_recall"] + 0.1)
        self.assertLess(mn["mae_band"], mo["mae_band"])
        self.assertLess(mn["haze"], 1.0, "no grey haze on the background (x1000)")

    def test_hair_keep_off_is_the_old_behaviour(self):
        sc = synth.make_scene(200, 1, "plain")
        coarse = FakeNet(sc.alpha, seed=1).predict(sc.rgb)
        rgb_f = sc.rgb.astype(np.float32) / 255.0
        a = matting.refine_alpha(rgb_f, coarse, {"hairKeep": False, "headPx": 200, "hairZone": (0, 0, 10, 10)}, sc.face["box"])
        b = matting.refine_alpha(rgb_f, coarse, {"hairKeep": False}, sc.face["box"])
        self.assertTrue(np.array_equal(a, b), "hair options are ignored when hairKeep is off")


class ZoomTests(unittest.TestCase):
    FACE = {"cx": 500.0, "crownY": 300.0, "chinY": 700.0}

    def test_boxes_follow_the_head(self):
        zb = pipeline.zoom_box(self.FACE, (1500, 1000))
        self.assertEqual(zb, (120, 160, 880, 840))                     # 1.9 x 1.7 heads of 400 px
        zone = pipeline.hair_zone(self.FACE)
        self.assertEqual(zone, (100.0, 60.0, 900.0, 940.0))
        self.assertEqual(pipeline.zoom_box(self.FACE, (500, 600)), (120, 160, 600, 500), "clipped to the picture")

    def test_merge_fades_only_inner_edges(self):
        coarse = np.zeros((300, 400), np.float32)
        zoom = np.ones((100, 200), np.float32)
        out = pipeline.merge_zoom(coarse, zoom, (100, 100, 300, 200), feather=20)
        self.assertAlmostEqual(float(out[150, 200]), 1.0, places=5)    # middle: the zoomed result
        self.assertEqual(float(out[99, 200]), 0.0)                     # outside the crop: untouched
        self.assertLess(float(out[100, 200]), 0.05)                    # crop edge: fades in from the full result
        # a crop that touches the picture edge does not fade on that side
        out2 = pipeline.merge_zoom(coarse, zoom, (0, 100, 200, 200), feather=20)
        self.assertAlmostEqual(float(out2[150, 0]), 1.0, places=5)
        # wrong size: ignored
        self.assertTrue(np.array_equal(pipeline.merge_zoom(coarse, zoom[:50], (100, 100, 300, 200), 20), coarse))

    def test_effective_head_matches_what_the_presets_deliver(self):
        # a normal studio photo: ROI is 2.9 x 3.35 heads
        for head, balanced, maximum in ((700, 700, 700), (1200, 716, 1200), (2000, 716, 1223)):
            rw, rh = round(2.9 * head), round(3.35 * head)
            self.assertAlmostEqual(pipeline.effective_head(head, rw, rh, "balanced"), balanced, delta=2)
            self.assertAlmostEqual(pipeline.effective_head(head, rw, rh, "max"), maximum, delta=2)
        self.assertAlmostEqual(pipeline.effective_head(2000, 5800, 6700, "fast"), 478, delta=2)


class FlipTests(unittest.TestCase):
    def test_flip_averages_with_the_mirrored_run(self):
        seg = segment.Segmenter.__new__(segment.Segmenter)
        seg.cfg = {**segment.KIND_DEFAULTS["modnet"]}
        seg.kind = "modnet"

        def run(tensor):  # a "network" with a position bias: output grows towards the right edge
            _, _, th, tw = tensor.shape
            return [np.tile(np.linspace(0.2, 0.8, tw, dtype=np.float32), (th, 1))]

        seg._run = run
        img = np.full((64, 96, 3), 128, np.uint8)
        plain = seg.predict(img)
        both = seg.predict(img, flip=True)
        self.assertGreater(plain[:, -1].mean() - plain[:, 0].mean(), 0.4)
        self.assertLess(both.max() - both.min(), 0.02, "bias cancels and the mirrored result is un-mirrored first")
        self.assertEqual(both.shape, plain.shape)


class ProcessPhotoTests(unittest.TestCase):
    """process_photo with the stand-in network: the second pass is wired in, optional and failure-safe."""

    @classmethod
    def setUpClass(cls):
        cls.sc = synth.make_scene(260, 3, "plain")
        cls.tmp = tempfile.mkdtemp()
        cls.src = os.path.join(cls.tmp, "in.png")
        imageio.save_png(cls.sc.rgb, cls.src)
        cls.model = os.path.join(cls.tmp, "fake.onnx")
        with open(cls.model, "wb") as f:
            f.write(b"x")

    def run_photo(self, **extra):
        sc = self.sc
        zb = pipeline.zoom_box(_face(sc), sc.rgb.shape)
        cw, ch = zb[2] - zb[0], zb[3] - zb[1]
        net = FakeNet(sc.alpha, seed=0, locate=lambda shape: (zb[0], zb[1]) if shape == (ch, cw) else (_ for _ in ()).throw(ValueError(shape)))
        real_predict = net.predict
        net.predict = lambda rgb, flip=False: real_predict(rgb)
        out_dir = tempfile.mkdtemp(dir=self.tmp)
        p = {"input": self.src, "outDir": out_dir, "framing": "full", "model": {"id": "fake", "path": self.model, "kind": "birefnet"}, **extra}
        with mock.patch.object(pipeline.facemod, "detect_faces", return_value=[_face(sc)]), \
                mock.patch.object(pipeline, "get_segmenter", return_value=net):
            res = pipeline.process_photo(p, _ctx())
        return res, net, out_dir

    def test_hair_pass_is_opt_in_below_max(self):
        res, net, _ = self.run_photo(quality="balanced")
        self.assertFalse(res["hairPass"])
        self.assertEqual(len(net.calls), 1)

    def test_hair_pass_runs_when_asked_and_in_max(self):
        for extra in ({"quality": "balanced", "hairPass": True}, {"quality": "max"}):
            res, net, out_dir = self.run_photo(**extra)
            self.assertTrue(res["hairPass"], extra)
            self.assertEqual(len(net.calls), 2, "one full run + one head-crop run")
            self.assertIn("zoom", res["timings"])
                # the head is re-measured from the mask (hair adds height), so only roughly the drawn 260 px
            self.assertTrue(220 <= res["workHead"] <= 340, res["workHead"])
            a = imageio.load_gray(os.path.join(out_dir, "mask.png"))
            self.assertEqual(a.shape, self.sc.alpha.shape)

    def test_hair_pass_failure_keeps_the_first_result(self):
        sc = self.sc
        net = FakeNet(sc.alpha, seed=0)  # cannot place the crop -> raises inside the second pass
        real_predict = net.predict
        net.predict = lambda rgb, flip=False: real_predict(rgb)
        p = {"input": self.src, "outDir": tempfile.mkdtemp(dir=self.tmp), "framing": "full", "quality": "max",
             "model": {"id": "fake", "path": self.model, "kind": "birefnet"}}
        with mock.patch.object(pipeline.facemod, "detect_faces", return_value=[_face(sc)]), \
                mock.patch.object(pipeline, "get_segmenter", return_value=net):
            res = pipeline.process_photo(p, _ctx())
        self.assertFalse(res["hairPass"])
        self.assertEqual(res["model"], "fake", "still the AI result, not the classic fallback")


if __name__ == "__main__":
    unittest.main()
