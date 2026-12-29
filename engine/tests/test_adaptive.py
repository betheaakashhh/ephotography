"""Matching the work to the PC: tiers, ceiling, memory and speed step-down, model fallback, plain-wall check.

No real model and no big memory are needed: the network is the stand-in from bench/fakenet.py, and "out of memory"
is simulated by raising MemoryError. Run from the engine folder:  python -m unittest discover -s tests
"""
from __future__ import annotations

import os
import tempfile
import unittest
from unittest import mock

import numpy as np

from bench import synth
from bench.fakenet import FakeNet
from ephoto_engine import adaptive, hardware, imageio, matting, pipeline, runtime
from ephoto_engine.adaptive import Plan
from ephoto_engine.rpc import Cancelled

GIB = hardware.GIB
DML_OOM = "[ONNXRuntimeError] : 1 : FAIL : 8007000E Not enough memory resources are available to complete this operation."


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


class TierTests(unittest.TestCase):
    def test_tier_from_memory_and_cores(self):
        table = [
            (3.8, 4, "D"), (4.9, 8, "D"),    # 4 GB PCs
            (5.4, 4, "C"), (7.7, 4, "C"),    # 6 and 8 GB PCs (the system reports a little less than the sticker)
            (7.7, 2, "D"),                   # a slow dual-core drops one tier
            (11.8, 6, "B"), (13.9, 8, "B"),  # 12 GB PCs
            (14.0, 8, "A"), (15.6, 8, "A"), (31.8, 16, "A"),
            (15.6, 2, "B"),
            (None, 4, "C"), (0, 4, "C"),     # unknown memory: the cautious middle
        ]
        for ram, cores, want in table:
            self.assertEqual(hardware.classify(ram, cores), want, (ram, cores))

    def test_the_four_tiers_get_lighter(self):
        order = [hardware.TIERS[l] for l in "ABCD"]
        qi = [adaptive.QUALITY_ORDER.index(t.max_quality) for t in order]
        self.assertEqual(qi, sorted(qi, reverse=True))
        self.assertEqual([t.flip for t in order], [True, False, False, False])
        self.assertEqual([t.hair_pass for t in order], [True, True, True, False])
        budgets = [t.budget_s for t in order]
        self.assertEqual(budgets, sorted(budgets))

    def test_forced_tier_for_support_and_tests(self):
        with mock.patch.dict(os.environ, {"EPHOTO_TIER": "d"}):
            self.assertEqual(hardware.tier_for(64.0, 16).letter, "D")
        with mock.patch.dict(os.environ, {"EPHOTO_TIER": "nonsense"}):
            self.assertEqual(hardware.tier_for(64.0, 16).letter, "A")

    def test_probe_and_log_line(self):
        with mock.patch.object(hardware, "memory_bytes", return_value={"total": 7.7 * GIB, "available": 5.0 * GIB}), \
                mock.patch.object(runtime, "physical_cores", return_value=4), \
                mock.patch.object(runtime, "available_providers", return_value=["DmlExecutionProvider", "CPUExecutionProvider"]):
            info = hardware.probe()
        self.assertEqual((info["tier"], info["ramGiB"], info["cores"]), ("C", 7.7, 4))
        self.assertEqual(info["gpuProviders"], ["DmlExecutionProvider"])
        self.assertEqual(info["caps"], {"quality": "balanced", "flip": False, "hairPass": True, "matte": False, "enhanceBig": False})
        line = hardware.describe(info)
        self.assertIn("7.7 GB memory", line)
        self.assertIn("class C", line)
        self.assertIn("Dml", line)
        self.assertIn("Balanced", line)

    def test_meminfo_parser_and_unknown_memory(self):
        got = hardware._parse_meminfo("MemTotal:       16384000 kB\nMemAvailable:    8192000 kB\nHugePages_Total:       0\n")
        self.assertEqual(got["MemTotal"], 16384000 * 1024.0)
        self.assertEqual(got["MemAvailable"], 8192000 * 1024.0)
        self.assertTrue(hardware.fits("max", None), "no information: do not hold the photo back")

    def test_fits_uses_the_cleanup_numbers(self):
        need = hardware.MEMORY_GIB["max"] + hardware.NETWORK_HEADROOM_GIB
        self.assertTrue(hardware.fits("max", need + 0.1))
        self.assertFalse(hardware.fits("max", need - 0.1))
        self.assertTrue(hardware.fits("fast", hardware.MEMORY_GIB["fast"] + hardware.NETWORK_HEADROOM_GIB + 0.1))


class PlanTests(unittest.TestCase):
    def test_requested_plan_defaults(self):
        self.assertEqual(adaptive.requested_plan({"quality": "max"}), Plan("max", True, True))
        self.assertEqual(adaptive.requested_plan({"quality": "balanced"}), Plan("balanced", False, False))
        self.assertEqual(adaptive.requested_plan({"quality": "balanced", "hairPass": True}), Plan("balanced", True, False))
        self.assertEqual(adaptive.requested_plan({"quality": "max", "hairPass": False}), Plan("max", False, True))
        self.assertEqual(adaptive.requested_plan({}), Plan("balanced", False, False))
        self.assertEqual(adaptive.requested_plan({"quality": "huge"}).quality, "balanced")

    def test_ceiling_only_ever_lowers(self):
        c, d, a = hardware.TIERS["C"], hardware.TIERS["D"], hardware.TIERS["A"]
        plan, notes = adaptive.apply_ceiling(Plan("max", True, True), c)
        self.assertEqual(plan, Plan("balanced", True, False))
        self.assertEqual(len(notes), 2)
        plan, notes = adaptive.apply_ceiling(Plan("max", True, True), d)
        self.assertEqual(plan, Plan("fast", False, False))
        self.assertEqual(len(notes), 3)
        light = Plan("fast", False, False)
        self.assertEqual(adaptive.apply_ceiling(light, c), (light, []), "a light request is never raised")
        self.assertEqual(adaptive.apply_ceiling(Plan("max", True, True), a), (Plan("max", True, True), []))

    def test_step_down_order(self):
        steps = [Plan("max", True, True)]
        while True:
            nxt = adaptive.step_down(steps[-1])
            if nxt is None:
                break
            steps.append(nxt)
        self.assertEqual(steps, [Plan("max", True, True), Plan("max", True, False), Plan("max", False, False),
                                 Plan("balanced", False, False), Plan("fast", False, False)])
        self.assertEqual(adaptive.lower_quality(Plan("max", True, True)), Plan("balanced", True, True), "memory: only the resolution")
        self.assertIsNone(adaptive.lower_quality(Plan("fast", True, True)))

    def test_memory_fit_lowers_the_resolution_until_it_fits(self):
        plan = Plan("max", True, False)
        self.assertEqual(adaptive.fit_memory(plan, 32.0), (plan, None))
        got, why = adaptive.fit_memory(plan, hardware.MEMORY_GIB["balanced"] + hardware.NETWORK_HEADROOM_GIB + 0.1)
        self.assertEqual(got.quality, "balanced")
        self.assertIn("free", why)
        got, _ = adaptive.fit_memory(plan, 0.5)
        self.assertEqual(got.quality, "fast", "bottoms out at the lightest preset instead of looping")
        self.assertEqual(got.hair_pass, True, "the extras stay: they do not change the peak memory")

    def test_governor_remembers_per_model_and_plan(self):
        g = adaptive.Governor()
        req = Plan("max", True, True)
        self.assertEqual(g.current("m", req), req)
        g.remember("m", req, Plan("max", True, False))
        self.assertEqual(g.current("m", req), Plan("max", True, False))
        self.assertEqual(g.current("other", req), req)
        self.assertEqual(g.current("m", Plan("balanced", False, False)), Plan("balanced", False, False), "new settings start fresh")
        g.reset()
        self.assertEqual(g.current("m", req), req)

    def test_slowness(self):
        self.assertTrue(adaptive.is_slow(61, 60))
        self.assertFalse(adaptive.is_slow(59, 60))
        self.assertFalse(adaptive.is_slow(1e6, 0), "budget 0 switches the rule off")


class OomTests(unittest.TestCase):
    def test_recognises_out_of_memory_from_every_layer(self):
        for exc in (MemoryError(), RuntimeError(DML_OOM), RuntimeError("std::bad_alloc"),
                    RuntimeError("[ONNXRuntimeError] : 6 : RUNTIME_EXCEPTION : Non-zero status code returned while running Conv node. Failed to allocate memory for requested buffer of size 1073741824"),
                    ValueError("Unable to allocate 1.2 GiB for an array with shape (4096, 3000, 3)"),
                    RuntimeError("OpenCV(4.10) error: (-4:Insufficient memory) Failed to allocate 4194304 bytes in function 'OutOfMemoryError'")):
            self.assertTrue(runtime.is_oom(exc), repr(exc))
        for exc in (RuntimeError("invalid model file"), ValueError("shape mismatch"), KeyError("input")):
            self.assertFalse(runtime.is_oom(exc), repr(exc))

    def test_choose_providers_is_the_one_decision(self):
        avail = ["DmlExecutionProvider", "CPUExecutionProvider"]
        with mock.patch.object(runtime, "available_providers", return_value=avail):
            runtime.GPU_BLOCKED.clear()
            self.assertEqual(runtime.choose_providers("/m/a.onnx", "auto"), ("auto", ["DmlExecutionProvider", "CPUExecutionProvider"]))
            self.assertEqual(runtime.choose_providers("/m/a.onnx", "cpu"), ("cpu", ["CPUExecutionProvider"]))
            runtime.set_gpu_blocked(["/m/a.onnx"])
            try:
                self.assertEqual(runtime.choose_providers("/m/a.onnx", "auto"), ("cpu", ["CPUExecutionProvider"]), "failed on the GPU before")
                self.assertEqual(runtime.choose_providers("/m/b.onnx", "gpu")[1][0], "DmlExecutionProvider", "other models are not affected")
            finally:
                runtime.GPU_BLOCKED.clear()


class AdaptedPhotoTests(unittest.TestCase):
    """process_photo with ``adapt``: ceiling, memory retries, model fallback, slowness, classic as the last resort."""

    @classmethod
    def setUpClass(cls):
        cls.sc = synth.make_scene(260, 3, "plain")
        cls.tmp = tempfile.mkdtemp()
        cls.src = os.path.join(cls.tmp, "in.png")
        imageio.save_png(cls.sc.rgb, cls.src)
        cls.models = {}
        for name in ("big", "lite"):
            path = os.path.join(cls.tmp, f"{name}.onnx")
            with open(path, "wb") as f:
                f.write(b"x")
            cls.models[name] = {"id": name, "path": path, "kind": "birefnet"}

    def setUp(self):
        adaptive.GOVERNOR.reset()
        pipeline._LOGGED.clear()
        # a strong, idle PC unless a test says otherwise
        self.patches = [
            mock.patch.object(hardware, "memory_bytes", return_value={"total": 32 * GIB, "available": 24 * GIB}),
            mock.patch.object(runtime, "physical_cores", return_value=8),
            mock.patch.object(pipeline.facemod, "detect_faces", return_value=[_face(self.sc)]),
        ]
        for p in self.patches:
            p.start()
        self.env = mock.patch.dict(os.environ, {}, clear=False)
        self.env.start()
        os.environ.pop("EPHOTO_TIER", None)

    def tearDown(self):
        self.env.stop()
        for p in self.patches:
            p.stop()
        adaptive.GOVERNOR.reset()

    # a network that works like FakeNet but can fail, and counts what it is asked
    def net(self, fail_times=0, exc=None):
        sc = self.sc
        zb = pipeline.zoom_box(_face(sc), sc.rgb.shape)
        cw, ch = zb[2] - zb[0], zb[3] - zb[1]
        net = FakeNet(sc.alpha, seed=0, locate=lambda shape: (zb[0], zb[1]) if shape == (ch, cw) else (_ for _ in ()).throw(ValueError(shape)))
        real = net.predict
        state = {"n": 0}

        def predict(rgb, flip=False):
            state["n"] += 1
            if state["n"] <= fail_times:
                raise (exc or MemoryError("Unable to allocate 1.2 GiB for an array"))
            return real(rgb)

        net.predict = predict
        net.state = state
        return net

    def run_photo(self, nets, **extra):
        """nets: one network, or {model id: network}."""
        ctx = _ctx()
        p = {"input": self.src, "outDir": tempfile.mkdtemp(dir=self.tmp), "framing": "full", "adapt": True,
             "model": self.models["big"], **extra}
        get = (lambda path, *a, **k: nets) if not isinstance(nets, dict) else (lambda path, *a, **k: nets[os.path.basename(path)[:-5]])
        with mock.patch.object(pipeline, "get_segmenter", side_effect=get):
            res = pipeline.process_photo(p, ctx)
        return res, ctx

    # ------------------------------------------------------------- ceiling
    def test_without_adapt_the_request_runs_exactly_as_asked(self):
        with mock.patch.dict(os.environ, {"EPHOTO_TIER": "D"}):
            res, _ = self.run_photo(self.net(), quality="max", adapt=False)
        self.assertEqual(res["plan"]["quality"], "max")
        self.assertTrue(res["hairPass"])
        self.assertNotIn("adapt", res)

    def test_a_strong_pc_changes_nothing(self):
        res, ctx = self.run_photo(self.net(), quality="max")
        self.assertEqual(res["plan"], {"quality": "max", "hairPass": True, "flip": True, "matte": False})
        self.assertIsNone(res["adapt"])
        self.assertEqual(ctx.logs, [])

    def test_a_basic_pc_caps_maximum_and_says_so_once(self):
        with mock.patch.dict(os.environ, {"EPHOTO_TIER": "C"}):
            res, ctx = self.run_photo(self.net(), quality="max")
            self.assertEqual(res["plan"], {"quality": "balanced", "hairPass": True, "flip": False, "matte": False})
            self.assertEqual(res["adapt"]["tier"], "C")
            self.assertTrue(any("Maximum -> Balanced" in s for s in res["adapt"]["steps"]))
            first = len(ctx.logs)
            self.assertGreater(first, 0)
            res2, ctx2 = self.run_photo(self.net(), quality="max")
            self.assertEqual(ctx2.logs, [], "a batch must not repeat the same log line for every photo")
            self.assertTrue(res2["adapt"]["steps"], "but every photo keeps the reason in its result")

    def test_the_minimal_pc_runs_fast_without_extras(self):
        with mock.patch.dict(os.environ, {"EPHOTO_TIER": "D"}):
            res, _ = self.run_photo(self.net(), quality="max")
        self.assertEqual(res["plan"], {"quality": "fast", "hairPass": False, "flip": False, "matte": False})

    def test_classic_mode_does_not_talk_about_extras_it_never_had(self):
        with mock.patch.dict(os.environ, {"EPHOTO_TIER": "D"}):
            ctx = _ctx()
            res = pipeline.process_photo({"input": self.src, "outDir": tempfile.mkdtemp(dir=self.tmp), "framing": "full",
                                          "adapt": True, "quality": "max"}, ctx)
        self.assertEqual(res["model"], "classic")
        self.assertEqual(res["adapt"]["steps"], ["working resolution Maximum -> Fast"])

    # -------------------------------------------------------------- memory
    def test_out_of_memory_retries_one_resolution_step_lower(self):
        net = self.net(fail_times=1)
        res, ctx = self.run_photo(net, quality="max")
        self.assertEqual(res["plan"]["quality"], "balanced")
        self.assertEqual(res["model"], "big", "still the AI model, not classic")
        self.assertTrue(any("out of memory at Maximum" in s and "retrying at Balanced" in s for s in res["adapt"]["steps"]))
        self.assertTrue(any(level == "warn" for level, _ in ctx.logs))

    def test_it_goes_down_as_far_as_needed_and_remembers(self):
        res, _ = self.run_photo(self.net(fail_times=2), quality="max")
        self.assertEqual(res["plan"]["quality"], "fast")
        # the next photo starts where the last one ended: no wasted failed attempt
        net2 = self.net()
        res2, _ = self.run_photo(net2, quality="max")
        self.assertEqual(res2["plan"]["quality"], "fast")
        self.assertTrue(any("earlier photos" in s for s in res2["adapt"]["steps"]))
        # other settings are a new request and start fresh
        res3, _ = self.run_photo(self.net(), quality="balanced")
        self.assertEqual(res3["plan"]["quality"], "balanced")
        self.assertIsNone(res3["adapt"])

    def test_a_lighter_model_takes_over_when_the_big_one_cannot_run_at_all(self):
        big, lite = self.net(fail_times=99), self.net()
        res, _ = self.run_photo({"big": big, "lite": lite}, quality="balanced", fallbackModels=[self.models["lite"]])
        self.assertEqual(res["model"], "lite")
        self.assertTrue(any("lighter model lite" in s for s in res["adapt"]["steps"]))
        self.assertEqual(big.state["n"], 2, "fast is tried before giving up on the model (balanced, then fast)")

    def test_classic_is_the_last_resort_and_a_real_result(self):
        res, _ = self.run_photo(self.net(fail_times=99), quality="balanced")
        self.assertEqual(res["model"], "classic")
        self.assertTrue(any("classic cut-out used" in s for s in res["adapt"]["steps"]))
        self.assertTrue(os.path.exists(res["paths"]["cutout"]))

    def test_other_errors_are_not_treated_as_memory(self):
        res, ctx = self.run_photo(self.net(fail_times=99, exc=RuntimeError("invalid model file")), quality="balanced")
        self.assertEqual(res["model"], "classic", "the old behaviour for a broken model: classic, with a warning")
        self.assertTrue(any("AI model failed" in m for _, m in ctx.logs))
        self.assertIsNone(res["adapt"])

    def test_cancel_goes_straight_through(self):
        with self.assertRaises(Cancelled):
            self.run_photo(self.net(fail_times=1, exc=Cancelled()), quality="balanced")

    def test_free_memory_is_checked_before_the_photo_starts(self):
        low = hardware.MEMORY_GIB["balanced"] + hardware.NETWORK_HEADROOM_GIB + 0.2
        with mock.patch.object(hardware, "memory_bytes", return_value={"total": 32 * GIB, "available": low * GIB}):
            net = self.net()
            res, _ = self.run_photo(net, quality="max")
        self.assertEqual(res["plan"]["quality"], "balanced")
        self.assertTrue(any("free" in s for s in res["adapt"]["steps"]))
        self.assertEqual(net.state["n"], 2, "one full run + one hair-pass run: no failed attempt came first")

    # ------------------------------------------------------------ slowness
    def test_a_slow_photo_lowers_the_next_ones_by_one_step(self):
        res, ctx = self.run_photo(self.net(), quality="max", timeBudget=1e-6)
        self.assertEqual(res["plan"], {"quality": "max", "hairPass": True, "flip": True, "matte": False}, "the slow photo itself is kept")
        self.assertTrue(any("took" in s and "next photos" in s for s in res["adapt"]["steps"]))
        res2, _ = self.run_photo(self.net(), quality="max", timeBudget=1e-6)
        self.assertEqual(res2["plan"], {"quality": "max", "hairPass": True, "flip": False, "matte": False})
        res3, _ = self.run_photo(self.net(), quality="max", timeBudget=1e-6)
        self.assertEqual(res3["plan"], {"quality": "max", "hairPass": False, "flip": False, "matte": False})

    def test_no_budget_no_step(self):
        for _ in range(2):
            res, _ = self.run_photo(self.net(), quality="max", timeBudget=0)
            self.assertEqual(res["plan"]["flip"], True)
            self.assertIsNone(res["adapt"])


class PlainWallTests(unittest.TestCase):
    def test_wall_check_separates_plain_from_busy(self):
        results = {}
        for bg in ("plain", "textured"):
            sc = synth.make_scene(300, 1, bg)
            results[bg] = matting.background_check(sc.rgb, sc.face)
        self.assertTrue(results["plain"]["plain"], results)
        self.assertFalse(results["textured"]["plain"], results)

    def test_shading_and_noise_are_not_clutter(self):
        sc = synth.make_scene(300, 2, "plain")
        h, w = sc.rgb.shape[:2]
        yy, xx = np.mgrid[0:h, 0:w]
        vignette = 1 - 0.3 * (((xx - w / 2) / (w / 2)) ** 2 + ((yy - h / 2) / (h / 2)) ** 2)
        noisy = sc.rgb.astype(np.float32) * vignette[..., None] + np.random.default_rng(0).normal(0, 8, sc.rgb.shape)
        got = matting.background_check(np.clip(noisy, 0, 255).astype(np.uint8), sc.face)
        self.assertTrue(got["plain"], got)

    def test_classic_result_warns_on_a_busy_wall_only(self):
        tmp = tempfile.mkdtemp()
        for bg, expect in (("plain", False), ("textured", True)):
            sc = synth.make_scene(220, 4, bg)
            src = os.path.join(tmp, f"{bg}.png")
            imageio.save_png(sc.rgb, src)
            with mock.patch.object(pipeline.facemod, "detect_faces", return_value=[_face(sc)]):
                res = pipeline.process_photo({"input": src, "outDir": os.path.join(tmp, bg), "framing": "full", "quality": "fast"}, _ctx())
            codes = [w["code"] for w in res["warnings"]]
            self.assertEqual(res["model"], "classic")
            self.assertEqual("classic-busy-background" in codes, expect, (bg, res["warnings"]))

    def test_an_ai_result_is_never_checked_or_warned(self):
        sc = synth.make_scene(220, 5, "textured")
        tmp = tempfile.mkdtemp()
        src = os.path.join(tmp, "a.png")
        imageio.save_png(sc.rgb, src)
        model = os.path.join(tmp, "m.onnx")
        with open(model, "wb") as f:
            f.write(b"x")
        net = FakeNet(sc.alpha, seed=0)
        real = net.predict
        net.predict = lambda rgb, flip=False: real(rgb)
        with mock.patch.object(pipeline.facemod, "detect_faces", return_value=[_face(sc)]), \
                mock.patch.object(pipeline, "get_segmenter", return_value=net):
            res = pipeline.process_photo({"input": src, "outDir": os.path.join(tmp, "o"), "framing": "full", "quality": "fast",
                                          "model": {"id": "m", "path": model, "kind": "birefnet"}}, _ctx())
        self.assertNotIn("classic-busy-background", [w["code"] for w in res["warnings"]])


if __name__ == "__main__":
    unittest.main()
