"""Which graphics card DirectML uses (laptops with an integrated chip and a real graphics card).

DirectML's default is adapter 0, and on such laptops that is often the weak integrated chip, which runs out of
memory on a big model. The engine now asks for the high-performance card, lets the app pick an adapter number,
and falls back step by step (adapter options -> DirectML defaults -> CPU) so nothing gets worse than before.

Run from the engine folder:  python -m unittest tests.test_gpu_adapter -v
No graphics card is needed: onnxruntime is replaced by a recording stand-in.
"""
import os
import unittest
from unittest import mock

from ephoto_engine import runtime

DML = "DmlExecutionProvider"
CPU = "CPUExecutionProvider"
OOM = "DmlFusedNode_5_19 8007000E Not enough memory resources are available to complete this operation."


class _Sess:
    def __init__(self, providers):
        self._names = [p[0] if isinstance(p, tuple) else p for p in providers]

    def get_providers(self):
        return self._names


class FakeOrt:
    """Records every InferenceSession(...) call; can refuse the adapter options or fail on any graphics provider."""

    class GraphOptimizationLevel:
        ORT_ENABLE_ALL = 99

    class ExecutionMode:
        ORT_SEQUENTIAL = 0

    class SessionOptions:
        pass

    def __init__(self, available=(DML, CPU), reject_options=False, fail_gpu=False):
        self.available = list(available)
        self.reject_options = reject_options
        self.fail_gpu = fail_gpu
        self.calls = []

    def get_available_providers(self):
        return list(self.available)

    def InferenceSession(self, path, sess_options=None, providers=None):  # noqa: N802 - onnxruntime's own name
        self.calls.append(list(providers))
        has_options = any(isinstance(p, tuple) for p in providers)
        if self.reject_options and has_options:
            raise ValueError("DirectML: unknown provider option 'performance_preference'")
        if self.fail_gpu and any((p[0] if isinstance(p, tuple) else p) == DML for p in providers):
            raise RuntimeError(OOM)
        return _Sess(providers)


class AdapterTest(unittest.TestCase):
    def setUp(self):
        self._saved = (runtime.ort, runtime.DML_DEVICE, runtime._dml_options_ok, runtime.on_gpu_fallback)
        runtime.GPU_BLOCKED.clear()
        runtime.DML_DEVICE = None
        runtime._dml_options_ok = True
        runtime.on_gpu_fallback = None

    def tearDown(self):
        runtime.ort, runtime.DML_DEVICE, runtime._dml_options_ok, runtime.on_gpu_fallback = self._saved
        runtime.GPU_BLOCKED.clear()
        runtime.SESSIONS.clear()

    def _load(self, fake, path="m.onnx", device="auto"):
        runtime.ort = fake
        cache = runtime.SessionCache()
        return cache.get(path, device, 2)

    # ------------------------------------------------------------ the choice
    def test_automatic_asks_for_the_high_performance_card(self):
        fake = FakeOrt()
        sess = self._load(fake)
        self.assertEqual(fake.calls[0], [(DML, {"performance_preference": "high_performance"}), CPU])
        self.assertEqual(sess.get_providers(), [DML, CPU])
        self.assertEqual(runtime.GPU_BLOCKED, {})

    def test_a_chosen_adapter_is_passed_alone(self):
        runtime.DML_DEVICE = 1
        fake = FakeOrt()
        self._load(fake)
        self.assertEqual(fake.calls[0], [(DML, {"device_id": "1"}), CPU])  # no preference next to the number

    def test_cpu_only_and_a_pc_without_directml_are_untouched(self):
        fake = FakeOrt()
        self._load(fake, device="cpu")
        self.assertEqual(fake.calls, [[CPU]])
        fake = FakeOrt(available=(CPU,))
        self._load(fake)
        self.assertEqual(fake.calls, [[CPU]])

    # ------------------------------------------------------------- fall-backs
    def test_options_this_onnxruntime_refuses_fall_back_to_directml_defaults(self):
        fake = FakeOrt(reject_options=True)
        sess = self._load(fake)
        self.assertEqual(fake.calls[0], [(DML, {"performance_preference": "high_performance"}), CPU])
        self.assertEqual(fake.calls[1], [DML, CPU])  # same as before this change
        self.assertEqual(sess.get_providers(), [DML, CPU])
        self.assertEqual(runtime.GPU_BLOCKED, {}, "a refused option is not a graphics failure")

    def test_refused_options_are_not_tried_again_for_the_next_model(self):
        fake = FakeOrt(reject_options=True)
        runtime.ort = fake
        cache = runtime.SessionCache()
        cache.get("a.onnx", "auto", 2)
        before = len(fake.calls)
        cache.get("b.onnx", "auto", 2)
        self.assertEqual(fake.calls[before:], [[DML, CPU]])

    def test_a_card_that_cannot_load_the_model_still_ends_on_the_cpu(self):
        seen = []
        runtime.on_gpu_fallback = lambda path, reason: seen.append((path, reason))
        fake = FakeOrt(fail_gpu=True)
        sess = self._load(fake)
        self.assertEqual(sess.get_providers(), [CPU])
        self.assertEqual(fake.calls[-1], [CPU])
        self.assertIn("m.onnx", [os.path.basename(p) for p in runtime.GPU_BLOCKED])
        self.assertEqual(seen and seen[0][1], "the graphics card ran out of memory")

    # ---------------------------------------------------------------- parsing
    def test_parse_adapter(self):
        for value, want in [("auto", None), ("", None), (None, None), ("0", 0), ("1", 1), (2, 2), (" 3 ", 3),
                            ("-1", None), ("99", None), ("x", None), (True, None)]:
            self.assertEqual(runtime.parse_adapter(value), want, repr(value))


class ConfigureTest(unittest.TestCase):
    def setUp(self):
        self._saved = runtime.DML_DEVICE
        runtime.DML_DEVICE = None

    def tearDown(self):
        runtime.DML_DEVICE = self._saved
        runtime.SESSIONS.clear()

    def test_the_setting_reaches_the_engine_and_reloads_models_only_when_it_changes(self):
        from ephoto_engine.__main__ import configure

        runtime.SESSIONS._items[("x", "auto")] = object()
        out = configure({"gpuAdapter": "auto"}, None)  # no change -> loaded models stay loaded
        self.assertIsNone(out["gpuAdapter"])
        self.assertIn(("x", "auto"), runtime.SESSIONS._items)

        out = configure({"gpuAdapter": "1"}, None)
        self.assertEqual(out["gpuAdapter"], 1)
        self.assertEqual(runtime.DML_DEVICE, 1)
        self.assertNotIn(("x", "auto"), runtime.SESSIONS._items)  # loaded again on the new card

        self.assertEqual(configure({"gpuBlocked": []}, None)["gpuAdapter"], 1)  # other options leave it alone
        self.assertIsNone(configure({"gpuAdapter": "auto"}, None)["gpuAdapter"])
        self.assertIn("gpuAdapter", runtime.system_info())


if __name__ == "__main__":
    unittest.main()
