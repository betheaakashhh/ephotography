"""Fine-hair matting stage (2.5.0): the matting model wrapper, the trimap, the agreement check, the stage on
drawn test photos, and how the pipeline and the PC adaptation use it.

No real model is needed. The ONNX session is a small fake that records what it is given, and the matting network
is a stand-in that returns the TRUE matte inside the unknown band (see ``FakeMatter``). That proves the wiring (what
is cut out, what the network is fed, where the answer goes back, what happens when it fails); it does not show how
ViTMatte behaves on real hair. Run from the engine folder:  python -m unittest discover -s tests
"""
from __future__ import annotations

import os
import tempfile
import types
import unittest
from unittest import mock

import cv2
import numpy as np

from bench import synth
from bench.fakenet import FakeNet
from bench.metrics import evaluate
from ephoto_engine import adaptive, hardware, imageio, matte, matting, pipeline, runtime
from ephoto_engine.adaptive import Plan

GIB = hardware.GIB


def _ctx():
    c = mock.Mock()
    c.progress = lambda *a, **k: None
    c.check = lambda: None
    c.logs = []
    c.log = lambda msg, level="info": c.logs.append((level, msg))
    return c


def _face(scene):
    f = scene.face
    return {**f, "score": 0.99, "roll": 0.0, "detector": "fake", "crownSource": "estimate",
            "landmarks": {"rightEye": (f["cx"] - 40, f["eyeY"]), "leftEye": (f["cx"] + 40, f["eyeY"]),
                          "nose": (f["cx"], f["eyeY"] + 60), "mouthRight": (f["cx"] - 30, f["mouthY"]),
                          "mouthLeft": (f["cx"] + 30, f["mouthY"])}}


class FakeSession:
    """What onnxruntime's InferenceSession offers the matting wrapper, with a recorded run."""

    def __init__(self, fn=None, channels=4, dtype="tensor(float)", providers=("CPUExecutionProvider",)):
        self.channels, self.dtype, self.providers, self.fn = channels, dtype, list(providers), fn
        self.runs = []

    def get_inputs(self):
        return [types.SimpleNamespace(name="pixel_values", shape=["batch", self.channels, "h", "w"], type=self.dtype)]

    def get_providers(self):
        return self.providers

    def run(self, _outputs, feeds):
        x = feeds["pixel_values"]
        self.runs.append(x)
        if self.fn:
            return self.fn(x)
        return [x[:, 3:4].astype(np.float32)]  # the trimap channel, as an "alpha"


def _matter(session, **kw):
    with mock.patch.object(runtime.SESSIONS, "get", return_value=session):
        return matte.Matter("/m/vitmatte.onnx", "vitmatte", **kw)


class MatterTests(unittest.TestCase):
    def test_input_is_picture_plus_trimap_padded_to_32_and_output_is_cropped(self):
        sess = FakeSession()
        m = _matter(sess)
        rgb = np.full((70, 100, 3), 255, np.uint8)
        tri = np.zeros((70, 100), np.uint8)
        tri[:, 50:] = 255
        tri[:, 40:60] = 128
        out = m.predict(rgb, tri)
        x = sess.runs[0]
        self.assertEqual(x.shape, (1, 4, 96, 128), "padded up to a multiple of 32")
        self.assertEqual(x.dtype, np.float32)
        self.assertTrue(np.allclose(x[0, :3, :70, :100], 1.0), "white picture, mean 0.5 / std 0.5")
        self.assertAlmostEqual(float(x[0, 3, 10, 0]), 0.0)
        self.assertAlmostEqual(float(x[0, 3, 10, 99]), 1.0)
        self.assertAlmostEqual(float(x[0, 3, 10, 45]), 128 / 255, places=5)
        self.assertEqual(out.shape, (70, 100))
        self.assertEqual(out.dtype, np.float32)
        self.assertAlmostEqual(float(out[10, 99]), 1.0)

    def test_a_half_precision_model_is_fed_half_precision(self):
        sess = FakeSession(dtype="tensor(float16)")
        m = _matter(sess)
        m.predict(np.zeros((32, 32, 3), np.uint8), np.zeros((32, 32), np.uint8))
        self.assertEqual(sess.runs[0].dtype, np.float16)

    def test_a_model_with_the_wrong_number_of_channels_is_refused(self):
        with self.assertRaises(ValueError) as cm:
            _matter(FakeSession(channels=3))
        self.assertIn("4", str(cm.exception))
        with self.assertRaises(ValueError):
            matte.Matter("/m/x.onnx", "birefnet")

    def test_an_unusable_answer_is_rejected(self):
        for bad in (lambda x: [np.full((1, 1, x.shape[2], x.shape[3]), np.nan, np.float32)],
                    lambda x: [np.zeros((1, 1, 8, 8), np.float32)]):
            m = _matter(FakeSession(fn=bad))
            with self.assertRaises(matte.Rejected):
                m.predict(np.zeros((64, 64, 3), np.uint8), np.zeros((64, 64), np.uint8))

    def test_picture_and_trimap_must_match(self):
        with self.assertRaises(ValueError):
            _matter(FakeSession()).predict(np.zeros((32, 32, 3), np.uint8), np.zeros((32, 31), np.uint8))

    def test_a_graphics_card_that_fails_hands_over_to_the_cpu(self):
        gpu = FakeSession(providers=("DmlExecutionProvider", "CPUExecutionProvider"),
                          fn=lambda x: (_ for _ in ()).throw(RuntimeError("8007000E Not enough memory resources")))
        cpu = FakeSession()
        m = _matter(gpu)
        with mock.patch.object(runtime.SESSIONS, "get", return_value=cpu), mock.patch.object(runtime, "block_gpu") as block:
            out = m.predict(np.zeros((32, 32, 3), np.uint8), np.full((32, 32), 255, np.uint8))
        block.assert_called_once()
        self.assertIsNotNone(m.gpu_fallback)
        self.assertEqual(len(cpu.runs), 1)
        self.assertAlmostEqual(float(out.mean()), 1.0)

    def test_a_cpu_failure_is_not_swallowed(self):
        m = _matter(FakeSession(fn=lambda x: (_ for _ in ()).throw(MemoryError("x"))))
        with self.assertRaises(MemoryError):
            m.predict(np.zeros((32, 32, 3), np.uint8), np.zeros((32, 32), np.uint8))

    def test_kinds_known_to_the_registry_check(self):
        self.assertIn("vitmatte", matte.MATTE_KINDS)


class TrimapTests(unittest.TestCase):
    def setUp(self):
        yy, xx = np.mgrid[0:400, 0:400].astype(np.float32)
        r = np.sqrt((xx - 200) ** 2 + (yy - 200) ** 2)
        self.alpha = np.clip((120 - r) / 6.0, 0, 1).astype(np.float32)  # a disk of radius 120 with a soft edge

    def test_inside_is_foreground_outside_is_background_and_a_band_is_unknown(self):
        tri, fg, bg = matte.build_trimap(self.alpha, 200.0, (0, 0, 400, 400))
        self.assertEqual(tri[200, 200], 255)
        self.assertEqual(tri[5, 5], 0)
        self.assertEqual(tri[200, 200 + 120], 128, "on the edge")
        self.assertTrue(((tri == 255) == fg).all() and ((tri == 0) == bg).all())
        inner, outer = max(2, round(0.025 * 200)), max(3, round(0.06 * 200))
        self.assertEqual(tri[200, 200 + 120 - inner - 8], 255)
        self.assertEqual(tri[200, 200 + 120 + outer + 8], 0)

    def test_nothing_is_unknown_outside_the_zone(self):
        tri, _, _ = matte.build_trimap(self.alpha, 200.0, (0, 0, 400, 150))
        self.assertTrue((tri[150:] != 128).all())
        self.assertTrue((tri[:150] == 128).any())
        self.assertEqual(tri[200, 200], 255, "outside the zone the cut-out decides")
        self.assertEqual(tri[390, 200], 0)

    def test_agreement_check(self):
        tri, fg, bg = matte.build_trimap(self.alpha, 200.0, (0, 0, 400, 400))
        good = np.where(fg, 1.0, np.where(bg, 0.0, 0.5)).astype(np.float32)
        self.assertIsNone(matte.check_agreement(good, fg, bg))
        self.assertIn("disagrees", matte.check_agreement(1.0 - good, fg, bg))
        self.assertIn("too little", matte.check_agreement(good, np.zeros_like(fg), bg))


def _fake_matter(gt, face, noise=0.0, wrong=False):
    """A matting network that knows the true matte: it follows the trimap's sure areas and gives the true opacity in
    the unknown band, as a good matting network would."""
    cx0, cy0, cx1, cy1 = matte.crop_box(face, gt.shape)
    crop = gt[cy0:cy1, cx0:cx1]
    m = mock.Mock()
    m.providers = ["FakeExecutionProvider"]
    rng = np.random.default_rng(1)

    def predict(rgb, trimap):
        small = cv2.resize(crop, (trimap.shape[1], trimap.shape[0]), interpolation=cv2.INTER_AREA)
        if noise:
            small = np.clip(small + rng.normal(0, noise, small.shape).astype(np.float32), 0, 1)
        out = np.where(trimap == 255, 1.0, np.where(trimap == 0, 0.0, small)).astype(np.float32)
        return 1.0 - out if wrong else out

    m.predict = predict
    return m


class RefineHairTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.sc = synth.make_scene(300, 5, "plain")
        cls.face = _face(cls.sc)
        # what the segmentation network gives: the resolution-limited, hard-edged answer
        cls.coarse = FakeNet(cls.sc.alpha, seed=0).predict(cls.sc.rgb)

    def score(self, alpha):
        return evaluate(alpha, self.sc.alpha, self.sc.strands, self.sc.solid)

    def test_the_stage_recovers_hair_the_network_lost_without_touching_the_rest(self):
        before = self.score(self.coarse)
        out, info = matte.refine_hair(self.sc.rgb, self.coarse, self.face, _fake_matter(self.sc.alpha, self.face, noise=0.03))
        after = self.score(out)
        self.assertGreater(after["strand_recall"], before["strand_recall"] + 0.15)
        self.assertLess(after["mae_band"], before["mae_band"])
        self.assertLess(after["haze"], before["haze"] + 3.0, "no grey haze added to the background")
        self.assertTrue(info["unknownPercent"] > 0 and info["changedPercent"] > 0)
        self.assertLessEqual(max(info["side"]), matte.MAX_SIDE)
        # nothing changes outside the crop the network saw
        x0, y0, x1, y1 = matte.crop_box(self.face, self.coarse.shape)
        mask = np.ones(self.coarse.shape, bool)
        mask[y0:y1, x0:x1] = False
        self.assertTrue((out[mask] == self.coarse[mask]).all())
        # the sure areas keep the earlier cut-out inside the crop as well (centre of the face)
        cy = int((self.face["crownY"] + self.face["chinY"]) / 2)
        cx = int(self.face["cx"])
        self.assertAlmostEqual(float(out[cy, cx]), float(self.coarse[cy, cx]), places=3)

    def test_the_input_is_scaled_down_to_the_size_limit(self):
        seen = []
        m = _fake_matter(self.sc.alpha, self.face)
        real = m.predict
        m.predict = lambda rgb, tri: (seen.append(rgb.shape), real(rgb, tri))[1]
        matte.refine_hair(self.sc.rgb, self.coarse, self.face, m, max_side=512)
        self.assertLessEqual(max(seen[0][:2]), 512)

    def test_an_answer_that_contradicts_the_trimap_is_rejected(self):
        with self.assertRaises(matte.Rejected) as cm:
            matte.refine_hair(self.sc.rgb, self.coarse, self.face, _fake_matter(self.sc.alpha, self.face, wrong=True))
        self.assertIn("disagrees", str(cm.exception))

    def test_no_edge_no_stage(self):
        empty = np.zeros_like(self.coarse)
        with self.assertRaises(matte.Rejected):
            matte.refine_hair(self.sc.rgb, empty, self.face, _fake_matter(self.sc.alpha, self.face))

    def test_a_head_at_the_edge_of_the_picture_is_skipped(self):
        face = {**self.face, "cx": -500.0}
        with self.assertRaises(matte.Rejected):
            matte.refine_hair(self.sc.rgb, self.coarse, face, _fake_matter(self.sc.alpha, self.face))


class PipelineMatteTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.sc = synth.make_scene(260, 3, "plain")
        cls.busy = synth.make_scene(260, 3, "textured")
        cls.tmp = tempfile.mkdtemp()
        cls.src = os.path.join(cls.tmp, "in.png")
        imageio.save_png(cls.sc.rgb, cls.src)
        cls.src_busy = os.path.join(cls.tmp, "busy.png")
        imageio.save_png(cls.busy.rgb, cls.src_busy)
        cls.seg_model = os.path.join(cls.tmp, "big.onnx")
        cls.matte_model = os.path.join(cls.tmp, "vitmatte.onnx")
        for path in (cls.seg_model, cls.matte_model):
            with open(path, "wb") as f:
                f.write(b"x")

    def setUp(self):
        adaptive.GOVERNOR.reset()
        pipeline._LOGGED.clear()
        self.sc_face = _face(self.sc)
        self.patches = [
            mock.patch.object(hardware, "memory_bytes", return_value={"total": 32 * GIB, "available": 24 * GIB}),
            mock.patch.object(runtime, "physical_cores", return_value=8),
            mock.patch.object(pipeline.facemod, "detect_faces", side_effect=lambda rgb, *a, **k: [_face(self.current)]),
        ]
        for p in self.patches:
            p.start()
        self.env = mock.patch.dict(os.environ, {}, clear=False)
        self.env.start()
        os.environ.pop("EPHOTO_TIER", None)
        self.current = self.sc

    def tearDown(self):
        self.env.stop()
        for p in self.patches:
            p.stop()
        adaptive.GOVERNOR.reset()

    def net(self, scene):
        face = _face(scene)
        zb = pipeline.zoom_box(face, scene.rgb.shape)
        cw, ch = zb[2] - zb[0], zb[3] - zb[1]
        net = FakeNet(scene.alpha, seed=0, locate=lambda shape: (zb[0], zb[1]) if shape == (ch, cw) else (_ for _ in ()).throw(ValueError(shape)))
        real = net.predict
        net.predict = lambda rgb, flip=False: real(rgb)  # the pipeline passes the mirrored-averaging flag
        return net

    def run_photo(self, scene=None, matter=None, **extra):
        scene = scene or self.sc
        self.current = scene
        ctx = _ctx()
        p = {"input": self.src if scene is self.sc else self.src_busy, "outDir": tempfile.mkdtemp(dir=self.tmp), "framing": "full",
             "quality": "max", "model": {"id": "big", "path": self.seg_model, "kind": "birefnet"},
             "matte": {"id": "vitmatte-small", "path": self.matte_model, "kind": "vitmatte"}, **extra}
        matter = matter or _fake_matter(scene.alpha, _face(scene), noise=0.03)
        with mock.patch.object(pipeline, "get_segmenter", return_value=self.net(scene)), \
                mock.patch.object(matte, "get_matter", return_value=matter) as gm:
            res = pipeline.process_photo(p, ctx)
        res["_getMatter"] = gm
        return res, ctx

    def test_maximum_with_the_model_uses_the_stage(self):
        res, ctx = self.run_photo()
        self.assertTrue(res["matte"]["used"])
        self.assertTrue(res["plan"]["matte"])
        self.assertIn("matte", res["timings"])
        self.assertEqual(res["matte"]["model"], "vitmatte-small")
        self.assertEqual(ctx.logs, [])
        res["_getMatter"].assert_called_once()

    def test_the_stage_makes_the_cutout_better_on_drawn_photos(self):
        with_m, _ = self.run_photo()
        without, _ = self.run_photo(matte=None)
        a = np.asarray(imageio.load_gray(with_m["paths"]["mask"]), np.float32) / 255.0
        b = np.asarray(imageio.load_gray(without["paths"]["mask"]), np.float32) / 255.0
        self.assertEqual(a.shape, b.shape)
        self.assertFalse(np.array_equal(a, b))
        self.assertIsNone(without["matte"])
        self.assertFalse(without["plan"]["matte"])

    def test_not_in_balanced_quality(self):
        res, _ = self.run_photo(quality="balanced")
        self.assertIsNone(res["matte"])
        self.assertFalse(res["plan"]["matte"])
        res["_getMatter"].assert_not_called()

    def test_busy_background_skips_it_and_says_why(self):
        res, ctx = self.run_photo(scene=self.busy)
        self.assertEqual(res["matte"], {"used": False, "reason": "the background is not a plain wall"})
        res["_getMatter"].assert_not_called()
        self.assertEqual([m for _, m in ctx.logs if "plain wall" in m].__len__(), 1)
        res2, ctx2 = self.run_photo(scene=self.busy)  # a second photo on the same wall: no second line
        self.assertEqual(ctx2.logs, [])

    def test_a_contradicting_answer_keeps_the_earlier_cutout_and_logs_it(self):
        res, ctx = self.run_photo(matter=_fake_matter(self.sc.alpha, _face(self.sc), wrong=True))
        self.assertFalse(res["matte"]["used"])
        self.assertIn("disagrees", res["matte"]["reason"])
        self.assertTrue(any("Fine-hair matting skipped" in m for _, m in ctx.logs))
        plain, _ = self.run_photo(matte=None)
        a = imageio.load_gray(res["paths"]["mask"])
        b = imageio.load_gray(plain["paths"]["mask"])
        self.assertTrue(np.array_equal(a, b), "the photo is exactly what it would be without the stage")

    def test_a_crash_in_the_stage_never_loses_the_photo(self):
        bad = mock.Mock()
        bad.providers = []
        bad.predict = mock.Mock(side_effect=RuntimeError("weird onnx error"))
        res, ctx = self.run_photo(matter=bad)
        self.assertFalse(res["matte"]["used"])
        self.assertEqual(res["model"], "big")
        self.assertTrue(any("weird onnx error" in m for _, m in ctx.logs))

    def test_out_of_memory_in_the_stage_switches_it_off_until_restart(self):
        bad = mock.Mock()
        bad.providers = []
        bad.predict = mock.Mock(side_effect=MemoryError("Unable to allocate 1.2 GiB"))
        res, ctx = self.run_photo(matter=bad, adapt=True)
        self.assertEqual(res["matte"]["reason"], "out of memory")
        res2, ctx2 = self.run_photo(matter=_fake_matter(self.sc.alpha, _face(self.sc)), adapt=True)
        self.assertFalse(res2["matte"]["used"])
        self.assertIn("earlier", res2["matte"]["reason"])
        res2["_getMatter"].assert_not_called()
        adaptive.GOVERNOR.reset()
        res3, _ = self.run_photo(adapt=True)
        self.assertTrue(res3["matte"]["used"])

    def test_the_model_file_must_exist(self):
        res, _ = self.run_photo(matte={"id": "x", "path": os.path.join(self.tmp, "gone.onnx"), "kind": "vitmatte"})
        self.assertIsNone(res["matte"])

    def test_classic_cutout_never_uses_it(self):
        res, _ = self.run_photo(model={})
        self.assertIsNone(res["matte"])
        res["_getMatter"].assert_not_called()

    # -------------------------------------------------- adapting to the PC
    def test_a_strong_pc_keeps_it(self):
        res, _ = self.run_photo(adapt=True)
        self.assertTrue(res["matte"]["used"])
        self.assertIsNone(res["adapt"])

    def test_a_good_pc_keeps_it_too(self):
        with mock.patch.dict(os.environ, {"EPHOTO_TIER": "B"}):
            res, _ = self.run_photo(adapt=True)
        self.assertTrue(res["matte"]["used"])
        self.assertFalse(res["plan"]["flip"])

    def test_a_basic_pc_lowers_maximum_and_with_it_the_stage(self):
        with mock.patch.dict(os.environ, {"EPHOTO_TIER": "C"}):
            res, _ = self.run_photo(adapt=True)
        self.assertEqual(res["plan"]["quality"], "balanced")
        self.assertIsNone(res["matte"])
        res["_getMatter"].assert_not_called()

    def test_without_adapt_the_request_runs_as_asked_on_any_pc(self):
        with mock.patch.dict(os.environ, {"EPHOTO_TIER": "D"}):
            res, _ = self.run_photo(adapt=False)
        self.assertTrue(res["matte"]["used"])


class PlanTests(unittest.TestCase):
    def test_requested_only_with_the_model_and_in_maximum(self):
        m = {"path": "/m/v.onnx", "id": "v", "kind": "vitmatte"}
        self.assertEqual(adaptive.requested_plan({"quality": "max", "matte": m}), Plan("max", True, True, True))
        self.assertEqual(adaptive.requested_plan({"quality": "max"}), Plan("max", True, True, False))
        self.assertEqual(adaptive.requested_plan({"quality": "max", "matte": None}), Plan("max", True, True, False))
        self.assertEqual(adaptive.requested_plan({"quality": "balanced", "matte": m}), Plan("balanced", False, False, False))

    def test_tier_table(self):
        self.assertEqual([hardware.TIERS[l].matte for l in "ABCD"], [True, True, False, False])
        self.assertTrue(all(hardware.probe()["caps"].get("matte") is not None for _ in (0,)))

    def test_ceiling(self):
        full = Plan("max", True, True, True)
        self.assertEqual(adaptive.apply_ceiling(full, hardware.TIERS["A"]), (full, []))
        plan, notes = adaptive.apply_ceiling(full, hardware.TIERS["B"])
        self.assertEqual(plan, Plan("max", True, False, True))
        plan, notes = adaptive.apply_ceiling(full, hardware.TIERS["C"])
        self.assertEqual(plan, Plan("balanced", True, False, False))
        self.assertFalse(any("matting" in n for n in notes), "the lower resolution already explains it")

    def test_slowness_steps_drop_the_stage_before_the_resolution(self):
        steps = [Plan("max", True, True, True)]
        while True:
            nxt = adaptive.step_down(steps[-1])
            if nxt is None:
                break
            steps.append(nxt)
        self.assertEqual(steps, [
            Plan("max", True, True, True), Plan("max", True, False, True), Plan("max", False, False, True),
            Plan("max", False, False, False), Plan("balanced", False, False, False), Plan("fast", False, False, False)])

    def test_lowering_the_resolution_for_memory_drops_the_stage(self):
        self.assertEqual(adaptive.lower_quality(Plan("max", True, True, True)), Plan("balanced", True, True, False))

    def test_describe(self):
        self.assertEqual(Plan("max", True, True, True).describe(),
                         "Maximum + extra hair pass + mirrored averaging + fine-hair matting")
        self.assertEqual(Plan("max", False, False, False).describe(), "Maximum")

    def test_the_log_line_says_when_the_stage_is_missing(self):
        info = hardware.probe()
        info = {**info, "caps": {**info["caps"], "matte": False}}
        self.assertIn("no fine-hair matting", hardware.describe(info))
        info = {**info, "caps": {**info["caps"], "matte": True}}
        self.assertNotIn("matting", hardware.describe(info))


class BackgroundGateTests(unittest.TestCase):
    def test_the_drawn_scenes_are_what_the_gate_thinks_they_are(self):
        plain = synth.make_scene(260, 3, "plain")
        busy = synth.make_scene(260, 3, "textured")
        self.assertTrue(matting.background_check(plain.rgb, _face(plain))["plain"])
        self.assertFalse(matting.background_check(busy.rgb, _face(busy))["plain"])


if __name__ == "__main__":
    unittest.main()
