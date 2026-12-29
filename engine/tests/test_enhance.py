"""Enhance to 2K (2.7.0): the size plan, the upscaling-model wrapper, the tiling, the honesty check, the memory
fallbacks and the file handling.

No real model is used. The network is a stand-in that enlarges four times by repeating pixels (``FakeSession`` for
the wrapper tests, a real .onnx file written by ``onnx_min.py`` for the onnxruntime tests). That proves the wiring: what
is cut into tiles, how the answers are stitched back, what is refused and why, what is written to the file. It says
nothing about how Real-ESRGAN looks on a real photo. Run from the engine folder:  python -m unittest discover -s tests
"""
from __future__ import annotations

import gc
import json
import os
import tempfile
import types
import unittest
from unittest import mock

import cv2
import numpy as np
from PIL import Image

try:
    from . import onnx_min
except ImportError:  # run as a top-level module (python tests/test_enhance.py)
    import onnx_min

from ephoto_engine import enhance, hardware, icc, runtime
from ephoto_engine.enhance import PAD, Rejected

DML_OOM = ("[ONNXRuntimeError] : 1 : FAIL : DmlCommandRecorder.cpp(342) Exception(3) 80004005 Unspecified error "
           "8007000E Not enough memory resources are available to complete this operation.")


def _ctx():
    c = mock.Mock()
    c.progress_log = []
    c.logs = []
    c.progress = lambda stage, pct, **k: c.progress_log.append((stage, pct))
    c.check = lambda: None
    c.log = lambda msg, level="info": c.logs.append((level, msg))
    return c


def repeat(x, n=4):
    return np.repeat(np.repeat(x, n, axis=2), n, axis=3)


class FakeSession:
    """What onnxruntime's InferenceSession offers the wrapper. ``fn`` is the network (default: repeat pixels 4x)."""

    def __init__(self, fn=None, shape=None, dtype="tensor(float)", providers=("CPUExecutionProvider",), fail=None):
        self.fn, self.shape, self.dtype, self.providers, self.fail = fn, shape or [1, 3, "h", "w"], dtype, list(providers), fail
        self.runs = []

    def get_inputs(self):
        return [types.SimpleNamespace(name="x", shape=self.shape, type=self.dtype)]

    def get_providers(self):
        return list(self.providers)

    def run(self, _outputs, feeds):
        x = feeds["x"]
        self.runs.append(x)
        if self.fail is not None:
            raise self.fail
        y = self.fn(x.astype(np.float32)) if self.fn else repeat(x.astype(np.float32))
        return [y.astype(x.dtype)]


def make_up(session=None, kind="srvgg"):
    session = session or FakeSession()
    with mock.patch.object(runtime.SESSIONS, "get", return_value=session):
        up = enhance.Upscaler("/models/up.onnx", kind, "auto")
    return up, session


def picture(h, w, seed=1):
    return np.random.RandomState(seed).randint(0, 256, (h, w, 3)).astype(np.uint8)


def save_image(path, arr, fmt=None, **kw):
    Image.fromarray(arr).save(path, fmt, **kw)


def load_image(path):
    with Image.open(path) as im:
        im.load()
        return im.copy(), dict(im.info)


def blur_net(x):
    """A network with context: each answer pixel depends on its neighbours (so a missing margin would show as a seam)."""
    y = repeat(x)
    out = np.empty_like(y)
    for c in range(3):
        out[0, c] = cv2.blur(y[0, c], (3, 3), borderType=cv2.BORDER_REFLECT)
    return out


# --------------------------------------------------------------------------------------------------- the size plan
class PlanTests(unittest.TestCase):
    def test_2x_doubles_both_sides_and_is_never_a_noop(self):
        i = enhance.plan_size(1200, 800, "2x")
        self.assertEqual((i["outW"], i["outH"], i["scale"]), (2400, 1600, 2.0))
        self.assertFalse(i["noop"])
        self.assertFalse(enhance.plan_size(3000, 2000, "2x")["noop"], "2x is asked for in so many words")

    def test_2k_and_4k_set_the_long_side_and_keep_the_shape(self):
        i = enhance.plan_size(1200, 800, "2k")
        self.assertEqual((i["outW"], i["outH"]), (2048, 1365))
        i = enhance.plan_size(800, 1200, "2k")
        self.assertEqual((i["outW"], i["outH"]), (1365, 2048), "portrait: the height is the long side")
        i = enhance.plan_size(1000, 1000, "4k")
        self.assertEqual((i["outW"], i["outH"]), (4096, 4096))

    def test_a_photo_that_is_nearly_as_big_as_the_target_is_left_alone(self):
        self.assertTrue(enhance.plan_size(1946, 1300, "2k")["noop"], "95 % of 2048 is 1945.6")
        self.assertFalse(enhance.plan_size(1945, 1300, "2k")["noop"])
        i = enhance.plan_size(4000, 3000, "2k")
        self.assertTrue(i["noop"])
        self.assertIn("4000", i["reason"])
        self.assertTrue(enhance.plan_size(3900, 2600, "4k")["noop"])

    def test_a_result_over_the_limits_is_blocked_with_a_reason_not_raised(self):
        i = enhance.plan_size(5000, 3000, "2x")
        self.assertEqual(i["blockedCode"], "too-big")
        self.assertIn("8192", i["blocked"])
        i = enhance.plan_size(4096, 4096, "2x")  # 8192 on each side is allowed, 67 million pixels is not
        self.assertEqual(i["blockedCode"], "too-big")
        self.assertIn("64 million", i["blocked"])
        self.assertIsNone(enhance.plan_size(4000, 4000, "2x")["blocked"])

    def test_a_picture_with_nothing_to_enlarge_is_blocked_as_too_small(self):
        self.assertEqual(enhance.plan_size(10, 10, "2x")["blockedCode"], "too-small")
        self.assertEqual(enhance.plan_size(400, 7, "2x")["blockedCode"], "too-small")
        self.assertIsNone(enhance.plan_size(16, 16, "2x")["blocked"])

    def test_an_unknown_size_is_a_value_error(self):
        with self.assertRaises(ValueError):
            enhance.plan_size(100, 100, "8k")

    def test_tiles_get_smaller_on_weaker_pcs_and_for_the_big_model(self):
        small = [enhance.tile_for("srvgg", t) for t in "ABCD"]
        self.assertEqual(small, sorted(small, reverse=True))
        for t in "ABCD":
            self.assertLess(enhance.tile_for("rrdb", t), enhance.tile_for("srvgg", t))
            self.assertEqual(enhance.tile_for("rrdb", t) % 16, 0)
            self.assertGreaterEqual(enhance.tile_for("rrdb", t), enhance.MIN_TILE)
        self.assertEqual(enhance.tile_for("srvgg", "?"), enhance.TILE_BY_TIER["C"], "an unknown class is treated as basic")

    def test_the_memory_estimate_grows_with_the_result_and_with_the_model(self):
        a = enhance.memory_gib(1000, 1000, 2048, 2048, 256, "srvgg")
        b = enhance.memory_gib(1000, 1000, 4096, 4096, 256, "srvgg")
        c = enhance.memory_gib(1000, 1000, 2048, 2048, 192, "rrdb")
        self.assertLess(a, b)
        self.assertLess(a, c)
        self.assertGreater(a, 0.5)

    def test_which_model_may_run_on_which_pc(self):
        enhance.check_allowed("srvgg", "D")
        enhance.check_allowed("rrdb", "A")
        enhance.check_allowed("rrdb", "B")
        for tier in "CD":
            with self.assertRaises(Rejected) as cm:
                enhance.check_allowed("rrdb", tier)
            self.assertEqual(cm.exception.code, "model-too-big")
        with self.assertRaises(Rejected) as cm:
            enhance.check_allowed("esrgan9", "A")
        self.assertEqual(cm.exception.code, "unknown-model")

    def test_plan_from_a_size_alone_adds_tile_and_memory(self):
        probe = dict(hardware.probe(), tier="A", availableGiB=16.0)
        with mock.patch.object(hardware, "probe", return_value=probe):
            r = enhance.plan({"width": 600, "height": 800, "target": "2k", "model": {"kind": "srvgg"}})
        self.assertEqual((r["outW"], r["outH"]), (1536, 2048))
        self.assertEqual(r["tile"], enhance.TILE_BY_TIER["A"])
        self.assertTrue(r["fits"])
        self.assertEqual(r["tier"], "A")
        self.assertGreater(r["needGiB"], 0)

    def test_plan_says_when_the_result_will_not_fit_in_free_memory(self):
        probe = dict(hardware.probe(), tier="C", availableGiB=0.3)
        with mock.patch.object(hardware, "probe", return_value=probe):
            r = enhance.plan({"width": 3000, "height": 2000, "target": "4k", "model": {"kind": "srvgg"}})
        self.assertFalse(r["fits"])
        probe["availableGiB"] = None
        with mock.patch.object(hardware, "probe", return_value=probe):
            r = enhance.plan({"width": 3000, "height": 2000, "target": "4k"})
        self.assertTrue(r["fits"], "free memory unknown: do not hold the photo back")


# ------------------------------------------------------------------------------------------------ the model wrapper
class UpscalerTests(unittest.TestCase):
    def test_a_tile_comes_back_four_times_larger_as_floats_in_0_to_1(self):
        up, _ = make_up()
        rgb = picture(20, 30)
        y = up.run_tile(rgb)
        self.assertEqual(y.shape, (80, 120, 3))
        self.assertEqual(y.dtype, np.float32)
        self.assertTrue(0.0 <= y.min() and y.max() <= 1.0)
        np.testing.assert_allclose(y[::4, ::4], rgb / 255.0, atol=1e-6)

    def test_an_unknown_kind_and_a_wrong_channel_count_are_refused(self):
        with self.assertRaises(ValueError):
            enhance.Upscaler("/models/x.onnx", "esrgan9")
        with self.assertRaises(ValueError) as cm:
            make_up(FakeSession(shape=[1, 4, "h", "w"]))
        self.assertIn("3", str(cm.exception))

    def test_a_fixed_size_model_is_detected_and_a_free_size_one_is_not(self):
        self.assertIsNone(make_up()[0].fixed)
        self.assertEqual(make_up(FakeSession(shape=[1, 3, 96, 128]))[0].fixed, (96, 128))
        self.assertIsNone(make_up(FakeSession(shape=["b", 3, "h", 64]))[0].fixed, "only both sizes fixed counts")

    def test_a_half_precision_model_is_fed_half_precision(self):
        up, s = make_up(FakeSession(dtype="tensor(float16)"))
        y = up.run_tile(picture(16, 16))
        self.assertEqual(s.runs[0].dtype, np.float16)
        self.assertEqual(y.dtype, np.float32)
        self.assertEqual(y.shape, (64, 64, 3))

    def test_an_answer_of_the_wrong_size_is_a_plain_rejection(self):
        up, _ = make_up(FakeSession(fn=lambda x: repeat(x, 2)))
        with self.assertRaises(Rejected) as cm:
            up.run_tile(picture(16, 16))
        self.assertEqual(cm.exception.code, "bad-answer")

    def test_an_answer_that_is_not_a_number_is_a_plain_rejection(self):
        def broken(x):
            y = repeat(x)
            y[0, 0, 0, 0] = np.nan
            return y
        up, _ = make_up(FakeSession(fn=broken))
        with self.assertRaises(Rejected) as cm:
            up.run_tile(picture(16, 16))
        self.assertEqual(cm.exception.code, "bad-answer")

    def test_a_single_channel_or_batchless_answer_is_understood(self):
        up, _ = make_up(FakeSession(fn=lambda x: repeat(x)[0]))  # no batch dimension
        self.assertEqual(up.run_tile(picture(16, 16)).shape, (64, 64, 3))
        up, _ = make_up(FakeSession(fn=lambda x: repeat(x)[:, :1]))  # grey answer
        self.assertEqual(up.run_tile(picture(16, 16)).shape, (64, 64, 3))

    def test_warmup_runs_one_tile_of_the_models_own_size(self):
        up, s = make_up(FakeSession(shape=[1, 3, 80, 96]))
        up.warmup()
        self.assertEqual(s.runs[0].shape, (1, 3, 80, 96))
        up, s = make_up()
        up.warmup()
        self.assertEqual(s.runs[0].shape, (1, 3, 64, 64))


class GpuFallbackTests(unittest.TestCase):
    def setUp(self):
        self.gpu = FakeSession(providers=["DmlExecutionProvider", "CPUExecutionProvider"], fail=RuntimeError(DML_OOM))
        self.cpu = FakeSession()
        self.events = []
        self._orig_get, self._orig_cb = runtime.SESSIONS.get, runtime.on_gpu_fallback
        runtime.SESSIONS.get = lambda path, device="auto", threads=None: self.cpu if device == "cpu" else self.gpu
        runtime.on_gpu_fallback = lambda path, reason: self.events.append((path, reason))
        runtime.GPU_BLOCKED.clear()
        self.addCleanup(self._restore)

    def _restore(self):
        runtime.SESSIONS.get, runtime.on_gpu_fallback = self._orig_get, self._orig_cb
        runtime.GPU_BLOCKED.clear()

    def test_a_graphics_card_that_cannot_do_it_hands_the_tile_to_the_processor(self):
        up = enhance.Upscaler("/models/up.onnx", "srvgg", "auto")
        y = up.run_tile(picture(16, 16))
        self.assertEqual(y.shape, (64, 64, 3))
        self.assertEqual(up.providers, ["CPUExecutionProvider"])
        self.assertEqual(up.gpu_fallback, "the graphics card ran out of memory")
        self.assertEqual(self.events, [("/models/up.onnx", "the graphics card ran out of memory")])
        up.run_tile(picture(16, 16))
        self.assertEqual(len(self.gpu.runs), 1, "never tried on the card again")

    def test_an_error_on_the_processor_is_not_swallowed(self):
        self.cpu.fail = RuntimeError("boom")
        runtime.set_gpu_blocked(["/models/up.onnx"])
        up = enhance.Upscaler("/models/up.onnx", "srvgg", "auto")
        self.gpu.fail = None
        up.session = self.cpu
        with self.assertRaises(RuntimeError):
            up.run_tile(picture(16, 16))


class CacheTests(unittest.TestCase):
    def tearDown(self):
        enhance._upscalers.clear()

    def test_the_model_is_loaded_once_and_only_one_is_kept(self):
        created = []

        def fake(path, kind, device, threads):
            created.append((path, kind))
            return object()

        with mock.patch.object(enhance, "Upscaler", side_effect=fake):
            a = enhance.get_upscaler("/m/a.onnx", "srvgg")
            self.assertIs(enhance.get_upscaler("/m/a.onnx", "srvgg"), a)
            enhance.get_upscaler("/m/b.onnx", "rrdb")
            self.assertEqual(len(enhance._upscalers), 1)
            enhance.get_upscaler("/m/a.onnx", "srvgg")
        self.assertEqual(created, [("/m/a.onnx", "srvgg"), ("/m/b.onnx", "rrdb"), ("/m/a.onnx", "srvgg")])


# ---------------------------------------------------------------------------------------------------------- tiling
class TilingTests(unittest.TestCase):
    def test_2x_through_tiles_is_exactly_the_picture_repeated(self):
        up, _ = make_up()
        rgb = picture(101, 77)
        out, info = enhance.enhance_array(rgb, up, (154, 202), 64)
        np.testing.assert_array_equal(out, np.repeat(np.repeat(rgb, 2, axis=0), 2, axis=1))
        self.assertGreater(info["tiles"], 4)
        self.assertEqual(info["tile"], [64, 64])
        self.assertEqual(info["meanError"], 0.0)

    def test_4x_through_tiles_is_exactly_the_picture_repeated_four_times(self):
        up, _ = make_up()
        rgb = picture(70, 90)
        out, _ = enhance.enhance_array(rgb, up, (360, 280), 64)
        np.testing.assert_array_equal(out, np.repeat(np.repeat(rgb, 4, axis=0), 4, axis=1))

    def test_the_tile_size_does_not_change_the_result_at_2x(self):
        rgb = picture(130, 110)
        a, _ = enhance.enhance_array(rgb, make_up()[0], (220, 260), 64)
        b, _ = enhance.enhance_array(rgb, make_up()[0], (220, 260), 320)
        np.testing.assert_array_equal(a, b)

    def test_no_seam_shows_where_tiles_meet_because_each_tile_sees_picture_around_it(self):
        # a smooth picture with some texture (the honesty check would stop a network that blurs pure noise, as it should)
        rgb = cv2.GaussianBlur(picture(150, 150, seed=5), (0, 0), 5).astype(np.int16)
        rgb = np.clip(rgb * 3 - 255, 0, 255).astype(np.uint8)
        one, i1 = enhance.enhance_array(rgb, make_up(FakeSession(fn=blur_net))[0], (600, 600), 400)
        many, i2 = enhance.enhance_array(rgb, make_up(FakeSession(fn=blur_net))[0], (600, 600), 64)
        self.assertEqual(i1["tiles"], 1)
        self.assertGreater(i2["tiles"], 9)
        diff = np.abs(one.astype(int) - many.astype(int))
        self.assertLessEqual(int(diff.max()), 1, "tiles stitched with margins equal the untiled result")

    def test_the_tile_is_not_larger_than_the_picture_needs(self):
        up, s = make_up()
        enhance.enhance_array(picture(20, 30), up, (60, 40), 320)
        self.assertEqual(s.runs[0].shape[2:], (20 + 2 * PAD, 30 + 2 * PAD))

    def test_the_smallest_pictures_still_work(self):
        up, _ = make_up()
        rgb = picture(8, 16)
        out, _ = enhance.enhance_array(rgb, up, (32, 16), 256)
        np.testing.assert_array_equal(out, np.repeat(np.repeat(rgb, 2, axis=0), 2, axis=1))

    def test_a_fixed_size_model_runs_on_tiles_of_exactly_that_size(self):
        up, s = make_up(FakeSession(shape=[1, 3, 96, 96]))
        rgb = picture(100, 140)
        out, info = enhance.enhance_array(rgb, up, (280, 200), 256)
        np.testing.assert_array_equal(out, np.repeat(np.repeat(rgb, 2, axis=0), 2, axis=1))
        self.assertEqual(info["tile"], [96, 96])
        self.assertTrue(all(r.shape == (1, 3, 96, 96) for r in s.runs))

    def test_a_fixed_size_model_that_is_too_small_to_have_a_margin_is_refused(self):
        up, _ = make_up(FakeSession(shape=[1, 3, 40, 40]))
        with self.assertRaises(Rejected) as cm:
            enhance.enhance_array(picture(80, 80), up, (160, 160), 256)
        self.assertEqual(cm.exception.code, "bad-model")

    def test_progress_reaches_100_and_every_tile_is_a_chance_to_stop(self):
        up, _ = make_up()
        seen, checks = [], []
        out, info = enhance.enhance_array(picture(100, 100), up, (200, 200), 64, progress=seen.append, check=lambda: checks.append(1))
        self.assertEqual(len(seen), info["tiles"])
        self.assertEqual(seen[-1], 100.0)
        self.assertEqual(seen, sorted(seen))
        self.assertEqual(len(checks), info["tiles"])

    def test_stopping_between_tiles_stops_the_work(self):
        up, s = make_up()
        calls = []

        def check():
            calls.append(1)
            if len(calls) == 3:
                raise KeyboardInterrupt

        with self.assertRaises(KeyboardInterrupt):
            enhance.enhance_array(picture(100, 100), up, (200, 200), 64, check=check)
        self.assertEqual(len(s.runs), 2)


class HonestyTests(unittest.TestCase):
    def test_a_network_that_changes_the_picture_is_stopped(self):
        up, _ = make_up(FakeSession(fn=lambda x: 1.0 - repeat(x)))  # a negative
        with self.assertRaises(Rejected) as cm:
            enhance.enhance_array(picture(64, 64), up, (128, 128), 64)
        self.assertEqual(cm.exception.code, "bad-answer")
        self.assertIn("damaged", cm.exception.message)

    def test_a_network_that_is_a_little_off_on_every_tile_is_stopped_on_average(self):
        up, _ = make_up(FakeSession(fn=lambda x: np.clip(repeat(x) + 0.1, 0, 1)))
        with self.assertRaises(Rejected) as cm:
            enhance.enhance_array(picture(64, 64), up, (128, 128), 64)
        self.assertEqual(cm.exception.code, "bad-answer")
        self.assertIn("average", cm.exception.message)

    def test_a_network_that_adds_detail_but_keeps_the_picture_passes(self):
        rng = np.random.RandomState(3)
        up, _ = make_up(FakeSession(fn=lambda x: np.clip(repeat(x) + rng.normal(0, 0.02, (1, 3, x.shape[2] * 4, x.shape[3] * 4)), 0, 1)))
        out, info = enhance.enhance_array(picture(64, 64), up, (256, 256), 64)
        self.assertEqual(out.shape, (256, 256, 3))
        self.assertLess(info["meanError"], 0.03)


class MemoryFallbackTests(unittest.TestCase):
    def _limited(self, limit):
        def fn(x):
            if x.shape[2] > limit:
                raise MemoryError("Unable to allocate")
            return repeat(x)
        return FakeSession(fn=fn)

    def test_a_tile_that_runs_out_of_memory_is_halved_until_it_fits(self):
        up, s = make_up(self._limited(100))
        logs = []
        rgb = picture(150, 150)
        out, info = enhance.enhance_with_fallback(rgb, up, (300, 300), 256, log=logs.append)
        np.testing.assert_array_equal(out, np.repeat(np.repeat(rgb, 2, axis=0), 2, axis=1))
        self.assertEqual(info["tile"], [64, 64])
        self.assertTrue(any("128" in m for m in logs))

    def test_when_even_the_smallest_tile_is_too_much_it_is_a_plain_message(self):
        up, _ = make_up(self._limited(10))
        with self.assertRaises(Rejected) as cm:
            enhance.enhance_with_fallback(picture(150, 150), up, (300, 300), 256)
        self.assertEqual(cm.exception.code, "not-enough-memory")
        self.assertIn("Close other programs", cm.exception.message)

    def test_a_fixed_size_model_cannot_use_smaller_tiles(self):
        up, _ = make_up(FakeSession(shape=[1, 3, 96, 96], fn=lambda x: (_ for _ in ()).throw(MemoryError("x"))))
        with self.assertRaises(Rejected) as cm:
            enhance.enhance_with_fallback(picture(150, 150), up, (300, 300), 256)
        self.assertEqual(cm.exception.code, "not-enough-memory")

    def test_other_errors_and_rejections_are_not_retried(self):
        up, s = make_up(FakeSession(fail=RuntimeError("disk on fire")))
        with self.assertRaises(RuntimeError):
            enhance.enhance_with_fallback(picture(100, 100), up, (200, 200), 256)
        self.assertEqual(len(s.runs), 1)
        up, s = make_up(FakeSession(fn=lambda x: 1.0 - repeat(x)))
        with self.assertRaises(Rejected):
            enhance.enhance_with_fallback(picture(100, 100), up, (200, 200), 256)
        self.assertEqual(len(s.runs), 1)


# ------------------------------------------------------------------------------------------------------------ files
class FileTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.dir = self.tmp.name
        self.model = os.path.join(self.dir, "upscale.onnx")
        with open(self.model, "wb") as f:
            f.write(b"x" * 2048)
        up, _ = make_up()
        patcher = mock.patch.object(enhance, "get_upscaler", return_value=up)
        patcher.start()
        self.addCleanup(patcher.stop)
        probe = dict(hardware.probe(), tier="A", availableGiB=32.0)
        p2 = mock.patch.object(hardware, "probe", return_value=probe)
        p2.start()
        self.addCleanup(p2.stop)

    def params(self, **kw):
        base = {"model": {"path": self.model, "kind": "srvgg"}, "target": "2x", "output": os.path.join(self.dir, "out.jpg")}
        base.update(kw)
        return base

    def test_a_jpeg_is_enlarged_and_saved_with_its_resolution_and_colour_profile(self):
        src = os.path.join(self.dir, "in.jpg")
        profile = icc.srgb_v2()
        save_image(src, picture(120, 90), "JPEG", quality=95, dpi=(300, 300), icc_profile=profile)
        ctx = _ctx()
        r = enhance.run(self.params(input=src), ctx)
        self.assertFalse(r["noop"])
        self.assertEqual((r["width"], r["height"], r["srcWidth"], r["srcHeight"]), (180, 240, 90, 120))
        im, info = load_image(r["output"])
        self.assertEqual(im.size, (180, 240))
        self.assertEqual(info.get("icc_profile"), profile)
        self.assertEqual(tuple(round(v) for v in info["dpi"]), (600, 600), "twice the pixels at the same paper size = twice the dpi")
        self.assertTrue(r["keptProfile"])
        self.assertEqual(ctx.progress_log[0], ("enhance", 0))
        self.assertEqual(ctx.progress_log[-1], ("enhance", 100))
        self.assertEqual(r["format"], "jpg")
        self.assertEqual(r["bytes"], os.path.getsize(r["output"]))

    def test_a_photo_without_resolution_or_profile_gets_neither(self):
        src = os.path.join(self.dir, "in.jpg")
        save_image(src, picture(80, 80), "JPEG")
        r = enhance.run(self.params(input=src), _ctx())
        _, info = load_image(r["output"])
        self.assertNotIn("icc_profile", info)
        self.assertNotIn("dpi", info)
        self.assertFalse(r["keptProfile"])

    def test_a_resolution_the_file_never_gave_is_not_invented(self):
        # Pillow reports 1 x 1 for a TIFF that has no resolution tags; scaling that would write a nonsense "2 dpi"
        src = os.path.join(self.dir, "scan.tif")
        save_image(src, picture(60, 100), "TIFF")
        r = enhance.run(self.params(input=src), _ctx())
        _, info = load_image(r["output"])
        self.assertNotIn("dpi", info)
        for nonsense in (None, (1.0, 1.0), (0, 0), (300.0, 0.0), "x", (1e9, 1e9)):
            self.assertIsNone(enhance._plausible_dpi(nonsense), nonsense)
        self.assertEqual(enhance._plausible_dpi((300, 300)), (300.0, 300.0))
        self.assertEqual(enhance._plausible_dpi((72, 96)), (72.0, 96.0))

    def test_only_a_colour_profile_for_rgb_is_carried_over(self):
        header = lambda space: bytes(16) + space + bytes(300)  # noqa: E731  (a profile's colour space is bytes 16..20)
        self.assertEqual(enhance._rgb_profile(icc.srgb_v2()), icc.srgb_v2())
        self.assertIsNone(enhance._rgb_profile(header(b"CMYK")))
        self.assertIsNone(enhance._rgb_profile(header(b"GRAY")))
        self.assertIsNone(enhance._rgb_profile(b"RGB "))
        self.assertIsNone(enhance._rgb_profile(None))
        # end to end: a CMYK picture becomes RGB, so its CMYK profile must not follow it into the result
        src = os.path.join(self.dir, "print.jpg")
        Image.fromarray(picture(60, 80)).convert("CMYK").save(src, "JPEG", icc_profile=header(b"CMYK"))
        r = enhance.run(self.params(input=src), _ctx())
        im, info = load_image(r["output"])
        self.assertEqual(im.mode, "RGB")
        self.assertNotIn("icc_profile", info)
        self.assertFalse(r["keptProfile"])

    def test_a_png_with_one_transparent_colour_keeps_its_transparency(self):
        arr = picture(60, 60)
        arr[:, :20] = (10, 200, 30)  # the colour that stands for "see through"
        src = os.path.join(self.dir, "key.png")
        save_image(src, arr, "PNG", transparency=(10, 200, 30))
        r = enhance.run(self.params(input=src, output=os.path.join(self.dir, "k.png")), _ctx())
        im, _ = load_image(r["output"])
        self.assertEqual(im.mode, "RGBA")
        a = np.asarray(im.getchannel("A"))
        self.assertLess(int(a[60, 5]), 10, "the see-through part stays see-through")
        self.assertGreater(int(a[60, 100]), 250)

    def test_the_result_reports_what_was_done(self):
        src = os.path.join(self.dir, "in.jpg")
        save_image(src, picture(100, 140), "JPEG")
        r = enhance.run(self.params(input=src, target="2k"), _ctx())
        self.assertEqual(max(r["width"], r["height"]), 2048)
        self.assertEqual(r["model"], "srvgg")
        self.assertGreaterEqual(r["tiles"], 1)
        self.assertEqual(r["providers"], ["CPUExecutionProvider"])
        self.assertIsNone(r["gpuFallback"])
        self.assertLess(r["meanError"], 0.06)

    def test_png_transparency_is_kept_in_png_and_flattened_on_white_in_jpeg(self):
        rgba = np.dstack([picture(60, 60), np.tile(np.linspace(0, 255, 60, dtype=np.uint8), (60, 1))])
        src = os.path.join(self.dir, "cut.png")
        save_image(src, rgba, "PNG")
        r = enhance.run(self.params(input=src, output=os.path.join(self.dir, "o.png")), _ctx())
        im, _ = load_image(r["output"])
        self.assertEqual((im.mode, im.size), ("RGBA", (120, 120)))
        a = np.asarray(im.getchannel("A"))
        self.assertLess(abs(int(a[5, 0]) - 0), 3)
        self.assertGreater(int(a[5, 119]), 250)

        r2 = enhance.run(self.params(input=src, output=os.path.join(self.dir, "o.jpg")), _ctx())
        im2, _ = load_image(r2["output"])
        self.assertEqual(im2.mode, "RGB")
        self.assertGreater(int(np.asarray(im2)[10, 0].min()), 240, "the transparent edge is white")

    def test_a_fully_opaque_png_is_treated_as_a_plain_picture(self):
        src = os.path.join(self.dir, "opaque.png")
        save_image(src, np.dstack([picture(40, 40), np.full((40, 40), 255, np.uint8)]), "PNG")
        r = enhance.run(self.params(input=src, output=os.path.join(self.dir, "o.png")), _ctx())
        im, _ = load_image(r["output"])
        self.assertEqual(im.mode, "RGB")

    def test_the_exif_rotation_is_applied_before_enlarging(self):
        src = os.path.join(self.dir, "rot.jpg")
        im = Image.fromarray(picture(60, 100))
        exif = Image.Exif()
        exif[0x0112] = 6  # rotate 90 degrees clockwise when shown
        im.save(src, "JPEG", exif=exif)
        r = enhance.run(self.params(input=src), _ctx())
        self.assertEqual((r["srcWidth"], r["srcHeight"]), (60, 100))
        self.assertEqual((r["width"], r["height"]), (120, 200))

    def test_a_16_bit_grey_picture_keeps_its_brightness_whatever_its_brightest_value_is(self):
        # dark picture: values only up to 12000 of 65535 (18 %). Stretching to its own maximum would make it white.
        arr = np.tile(np.linspace(0, 12000, 64, dtype=np.uint16), (64, 1))
        src = os.path.join(self.dir, "grey16.png")
        Image.fromarray(arr).save(src)
        pic = enhance.load(src)
        want = round(12000 / 65535 * 255)
        self.assertLessEqual(abs(int(pic["rgb"][0, -1, 0]) - want), 1)
        self.assertEqual(pic["rgb"].shape, (64, 64, 3))

    def test_nothing_is_written_for_a_picture_that_is_already_big_enough(self):
        src = os.path.join(self.dir, "big.jpg")
        save_image(src, picture(100, 2100), "JPEG")
        r = enhance.run(self.params(input=src, target="2k"), _ctx())
        self.assertTrue(r["noop"])
        self.assertIn("2100", r["reason"])
        self.assertFalse(os.path.exists(self.params()["output"]))

    def test_a_result_that_is_too_big_is_refused_before_any_work(self):
        src = os.path.join(self.dir, "wide.jpg")
        save_image(src, picture(100, 4300), "JPEG")
        with self.assertRaises(Rejected) as cm:
            enhance.run(self.params(input=src, target="2x"), _ctx())
        self.assertEqual(cm.exception.code, "too-big")
        self.assertFalse(os.path.exists(self.params()["output"]))

    def test_a_picture_with_nothing_to_enlarge_is_refused(self):
        src = os.path.join(self.dir, "tiny.png")
        save_image(src, picture(10, 10), "PNG")
        with self.assertRaises(Rejected) as cm:
            enhance.run(self.params(input=src), _ctx())
        self.assertEqual(cm.exception.code, "too-small")

    def test_not_enough_free_memory_is_a_plain_message_not_a_crash(self):
        src = os.path.join(self.dir, "in.jpg")
        save_image(src, picture(100, 100), "JPEG")
        probe = dict(hardware.probe(), tier="A", availableGiB=0.2)
        with mock.patch.object(hardware, "probe", return_value=probe):
            with self.assertRaises(Rejected) as cm:
                enhance.run(self.params(input=src), _ctx())
        self.assertEqual(cm.exception.code, "not-enough-memory")
        self.assertIn("free memory", cm.exception.message)

    def test_the_big_model_is_refused_on_a_basic_pc(self):
        src = os.path.join(self.dir, "in.jpg")
        save_image(src, picture(100, 100), "JPEG")
        probe = dict(hardware.probe(), tier="C", availableGiB=16.0)
        with mock.patch.object(hardware, "probe", return_value=probe):
            with self.assertRaises(Rejected) as cm:
                enhance.run(self.params(input=src, model={"path": self.model, "kind": "rrdb"}), _ctx())
        self.assertEqual(cm.exception.code, "model-too-big")

    def test_a_missing_model_file_and_an_unreadable_picture_are_plain_messages(self):
        src = os.path.join(self.dir, "in.jpg")
        save_image(src, picture(100, 100), "JPEG")
        with self.assertRaises(Rejected) as cm:
            enhance.run(self.params(input=src, model={"path": os.path.join(self.dir, "gone.onnx"), "kind": "srvgg"}), _ctx())
        self.assertEqual(cm.exception.code, "no-model")
        bad = os.path.join(self.dir, "bad.jpg")
        with open(bad, "wb") as f:
            f.write(b"this is not a picture")
        with self.assertRaises(Rejected) as cm:
            enhance.run(self.params(input=bad), _ctx())
        self.assertEqual(cm.exception.code, "unreadable")

    def test_a_damaged_file_is_a_plain_message_when_planning_too(self):
        bad = os.path.join(self.dir, "bad.jpg")
        with open(bad, "wb") as f:
            f.write(b"\xff\xd8\xff\xe0 truncated")
        with self.assertRaises(Rejected) as cm:
            enhance.plan({"input": bad, "target": "2k"})
        self.assertEqual(cm.exception.code, "unreadable")

    def test_planning_a_file_counts_its_exif_rotation_without_decoding_it(self):
        src = os.path.join(self.dir, "rot.jpg")
        exif = Image.Exif()
        exif[0x0112] = 8
        Image.fromarray(picture(60, 100)).save(src, "JPEG", exif=exif)
        r = enhance.plan({"input": src, "target": "2x"})
        self.assertEqual((r["srcW"], r["srcH"]), (60, 100))
        self.assertEqual(enhance.picture_size(src), (60, 100))

    def test_the_result_is_written_atomically_nothing_is_left_beside_it(self):
        src = os.path.join(self.dir, "in.jpg")
        save_image(src, picture(60, 60), "JPEG")
        out = os.path.join(self.dir, "sub", "folder", "out.jpg")
        enhance.run(self.params(input=src, output=out), _ctx())
        self.assertEqual(os.listdir(os.path.dirname(out)), ["out.jpg"])

    def test_png_is_chosen_by_the_extension_or_the_format_field(self):
        self.assertEqual(enhance.output_format({"output": "a/b.PNG"}), "png")
        self.assertEqual(enhance.output_format({"output": "a/b.jpeg"}), "jpg")
        self.assertEqual(enhance.output_format({"output": "a/b.jpg", "format": "png"}), "png")
        self.assertEqual(enhance.output_format({"output": "a/b"}), "jpg")

    # ---- preview
    def test_the_preview_is_a_window_before_and_after_at_the_same_size(self):
        src = os.path.join(self.dir, "in.jpg")
        save_image(src, picture(400, 300), "JPEG")
        out = os.path.join(self.dir, "pv")
        r = enhance.preview({"input": src, "outDir": out, "model": {"path": self.model, "kind": "srvgg"}, "scale": 2.0, "size": 120, "x": 0.5, "y": 0.3, "name": "a"}, _ctx())
        b, _ = load_image(r["before"])
        a, _ = load_image(r["after"])
        self.assertEqual(b.size, a.size)
        self.assertEqual(a.size, (240, 240))
        self.assertEqual(r["window"][2:], [120, 120])
        x0, y0 = r["window"][:2]
        self.assertTrue(0 <= x0 <= 300 - 120 and 0 <= y0 <= 400 - 120)
        self.assertTrue(os.path.basename(r["after"]).startswith("a-"))

    def test_the_preview_window_stays_inside_a_small_picture(self):
        src = os.path.join(self.dir, "tiny.png")
        save_image(src, picture(70, 60), "PNG")
        r = enhance.preview({"input": src, "outDir": self.dir, "model": {"path": self.model, "kind": "srvgg"}, "scale": 2.0, "x": 1.0, "y": 1.0}, _ctx())
        self.assertEqual(r["window"], [60 - 60, 70 - 60, 60, 60])

    def test_the_preview_window_of_a_narrow_picture_is_cut_from_inside_it(self):
        src = os.path.join(self.dir, "narrow.png")
        save_image(src, picture(100, 40), "PNG")
        r = enhance.preview({"input": src, "outDir": self.dir, "model": {"path": self.model, "kind": "srvgg"}, "scale": 2.0, "x": 0.5, "y": 0.5}, _ctx())
        x0, y0, sw, sh = r["window"]
        self.assertTrue(x0 >= 0 and y0 >= 0 and x0 + sw <= 40 and y0 + sh <= 100, r["window"])
        self.assertEqual((r["width"], r["height"]), (sw * 2, sh * 2))

    def test_the_preview_before_is_a_plain_enlargement_and_after_is_the_model(self):
        src = os.path.join(self.dir, "in.png")
        rgb = picture(200, 200)
        save_image(src, rgb, "PNG")
        r = enhance.preview({"input": src, "outDir": self.dir, "model": {"path": self.model, "kind": "srvgg"}, "scale": 2.0, "size": 64, "x": 0.5, "y": 0.5}, _ctx())
        x0, y0, s, _ = r["window"]
        crop = rgb[y0:y0 + s, x0:x0 + s]
        a, _ = load_image(r["after"])
        np.testing.assert_array_equal(np.asarray(a), np.repeat(np.repeat(crop, 2, axis=0), 2, axis=1))
        b, _ = load_image(r["before"])
        np.testing.assert_array_equal(np.asarray(b), cv2.resize(crop, (2 * s, 2 * s), interpolation=cv2.INTER_CUBIC))

    def test_the_preview_refuses_what_the_run_refuses(self):
        src = os.path.join(self.dir, "in.jpg")
        save_image(src, picture(100, 100), "JPEG")
        probe = dict(hardware.probe(), tier="D", availableGiB=16.0)
        with mock.patch.object(hardware, "probe", return_value=probe):
            with self.assertRaises(Rejected) as cm:
                enhance.preview({"input": src, "outDir": self.dir, "model": {"path": self.model, "kind": "rrdb"}}, _ctx())
        self.assertEqual(cm.exception.code, "model-too-big")
        with self.assertRaises(Rejected) as cm:
            enhance.preview({"input": src, "outDir": self.dir, "model": {"path": os.path.join(self.dir, "gone.onnx")}}, _ctx())
        self.assertEqual(cm.exception.code, "no-model")


# ------------------------------------------------------------------------------------------- real onnxruntime
@unittest.skipUnless(runtime.available(), "onnxruntime is not installed")
class RealOnnxRuntimeTests(unittest.TestCase):
    """The same stitching through a real onnxruntime session and a real .onnx file (a 4x nearest-neighbour network
    written by tests/onnx_min.py), so what a real session reports about dynamic and fixed sizes is what is tested."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.addCleanup(self._release)  # runs first: a loaded model keeps its file open, which Windows will not delete
        probe = dict(hardware.probe(), tier="A", availableGiB=32.0)
        p = mock.patch.object(hardware, "probe", return_value=probe)
        p.start()
        self.addCleanup(p.stop)

    def _release(self):
        runtime.SESSIONS.clear()
        enhance._upscalers.clear()
        gc.collect()

    def _run(self, model, size=(90, 120), **kw):
        src = os.path.join(self.tmp.name, "in.png")
        rgb = picture(size[1], size[0])
        save_image(src, rgb, "PNG")
        out = os.path.join(self.tmp.name, "out.png")
        r = enhance.run({"input": src, "output": out, "target": "2x", "device": "cpu", "model": {"path": model, "kind": "srvgg"}, **kw}, _ctx())
        return rgb, r

    def test_a_free_size_model_gives_exactly_the_enlarged_picture(self):
        model = onnx_min.nearest_upscaler(os.path.join(self.tmp.name, "free.onnx"))
        rgb, r = self._run(model)
        self.assertEqual((r["width"], r["height"]), (180, 240))
        self.assertIsNone(r["gpuFallback"])
        im, _ = load_image(r["output"])
        np.testing.assert_array_equal(np.asarray(im), np.repeat(np.repeat(rgb, 2, axis=0), 2, axis=1))

    def test_a_fixed_size_model_is_run_on_tiles_of_its_own_size(self):
        model = onnx_min.nearest_upscaler(os.path.join(self.tmp.name, "fixed.onnx"), height=96, width=96)
        rgb, r = self._run(model)
        self.assertEqual(r["tile"], [96, 96])
        im, _ = load_image(r["output"])
        np.testing.assert_array_equal(np.asarray(im), np.repeat(np.repeat(rgb, 2, axis=0), 2, axis=1))

    def test_the_preview_and_the_model_check_work_through_the_runtime(self):
        from ephoto_engine import __main__ as m

        model = onnx_min.nearest_upscaler(os.path.join(self.tmp.name, "free.onnx"))
        src = os.path.join(self.tmp.name, "in.png")
        save_image(src, picture(120, 90), "PNG")
        pv = enhance.preview({"input": src, "outDir": os.path.join(self.tmp.name, "pv"), "scale": 2.0, "device": "cpu",
                              "model": {"path": model, "kind": "srvgg"}}, _ctx())
        self.assertEqual((pv["width"], pv["height"]), (180, 180), "the window is the whole of this small picture's short side, at 2x")
        v = m.models_verify({"path": model, "kind": "srvgg", "device": "cpu"}, _ctx())
        self.assertTrue(v["ok"])
        self.assertEqual(v["providers"], ["CPUExecutionProvider"])

    def test_a_file_that_is_not_a_model_is_not_taken_for_one(self):
        bad = os.path.join(self.tmp.name, "bad.onnx")
        with open(bad, "wb") as f:
            f.write(b"not a model" * 300)
        with self.assertRaises(Exception):
            enhance.get_upscaler(bad, "srvgg", "cpu")


class RegistryAgreementTests(unittest.TestCase):
    """shared/models.json (what the app downloads) and UPSCALE_KINDS (what the engine runs) must say the same."""

    def test_every_registered_upscaling_model_is_one_the_engine_can_run_and_the_large_ones_are_marked_large(self):
        root = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
        with open(os.path.join(root, "shared", "models.json"), encoding="utf-8") as f:
            registry = json.load(f)
        models = registry["upscale"]
        self.assertGreaterEqual(len(models), 2)
        for m in models:
            self.assertIn(m["kind"], enhance.UPSCALE_KINDS, m["id"])
            self.assertEqual(m["variant"] == "large", enhance.UPSCALE_KINDS[m["kind"]]["big"], m["id"])
            self.assertEqual(m["tier"], "Add-on")
            self.assertTrue(m["license"], m["id"])
        self.assertEqual({m["variant"] for m in models}, {"small", "large"})

    def test_the_big_kind_is_only_allowed_on_the_classes_the_hardware_table_says(self):
        self.assertEqual([t for t in "ABCD" if hardware.TIERS[t].enhance_big], ["A", "B"])
        self.assertTrue(hardware.probe()["caps"].keys() >= {"enhanceBig"})


class RpcWiringTests(unittest.TestCase):
    def test_the_three_calls_exist_planning_is_light_the_others_are_heavy(self):
        from ephoto_engine import __main__ as m

        methods = m.server._methods
        self.assertFalse(methods["enhance.plan"][1], "planning is a light call")
        self.assertTrue(methods["enhance.run"][1])
        self.assertTrue(methods["enhance.preview"][1])

    def test_a_rejection_reaches_the_app_with_its_code_and_a_bad_size_name_too(self):
        from ephoto_engine import __main__ as m
        from ephoto_engine.rpc import RpcError

        with self.assertRaises(RpcError) as cm:
            m.enhance_plan({"width": 5000, "height": 3000, "target": "nope"}, _ctx())
        self.assertEqual(cm.exception.data, {"code": "bad-target"})
        with self.assertRaises(RpcError) as cm:
            m.enhance_plan({"input": "/definitely/not/here.jpg"}, _ctx())
        self.assertEqual(cm.exception.data, {"code": "unreadable"})
        with self.assertRaises(RpcError) as cm:
            m.enhance_run({"input": "a.jpg", "output": "b.jpg", "model": {"path": "/nope.onnx"}}, _ctx())
        self.assertEqual(cm.exception.data, {"code": "no-model"})

    def test_a_plan_needs_a_file_or_a_size(self):
        from ephoto_engine import __main__ as m
        from ephoto_engine.rpc import RpcError

        with self.assertRaises(RpcError):
            m.enhance_plan({"target": "2k"}, _ctx())


if __name__ == "__main__":
    unittest.main()
