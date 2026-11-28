"""GPU -> CPU fallback (DirectML "not enough memory" on small integrated GPUs).

Run from the engine folder:  python -m unittest tests.test_gpu_fallback -v
No GPU is needed: the GPU session is simulated, the CPU path uses real ONNX Runtime.
"""
import os
import unittest

import numpy as np

from ephoto_engine import runtime, segment

ENGINE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
YUNET = os.path.join(ENGINE, "assets", "face_yunet.onnx")
DML_OOM = (
    "[ONNXRuntimeError] : 1 : FAIL : DmlCommandRecorder.cpp(342) Exception(3) 80004005 Unspecified error "
    "DmlFusedNode_5_19 8007000E Not enough memory resources are available to complete this operation."
)


class _Input:
    name = "input"


class FakeSession:
    def __init__(self, providers, fail=False):
        self._providers = providers
        self.fail = fail
        self.runs = 0

    def get_inputs(self):
        return [_Input()]

    def get_providers(self):
        return list(self._providers)

    def run(self, _outputs, feed):
        self.runs += 1
        if self.fail:
            raise RuntimeError(DML_OOM)
        x = feed["input"]
        return [np.full((1, 1, x.shape[2], x.shape[3]), 4.0, np.float32)]  # logits -> sigmoid ~0.98


class GpuFallbackTest(unittest.TestCase):
    def setUp(self):
        self.calls = []
        self.events = []
        self.gpu = FakeSession(["DmlExecutionProvider", "CPUExecutionProvider"], fail=True)
        self.cpu = FakeSession(["CPUExecutionProvider"])
        self._orig_get = runtime.SESSIONS.get
        self._orig_cb = runtime.on_gpu_fallback

        def fake_get(path, device="auto", threads=None):
            self.calls.append(device)
            blocked = os.path.abspath(path) in runtime.GPU_BLOCKED
            return self.cpu if device == "cpu" or blocked else self.gpu

        runtime.SESSIONS.get = fake_get
        runtime.on_gpu_fallback = lambda p, r: self.events.append((p, r))
        runtime.GPU_BLOCKED.clear()
        segment._segmenters.clear()

    def tearDown(self):
        runtime.SESSIONS.get = self._orig_get
        runtime.on_gpu_fallback = self._orig_cb
        runtime.GPU_BLOCKED.clear()
        segment._segmenters.clear()

    def test_run_failure_on_gpu_retries_same_image_on_cpu(self):
        seg = segment.get_segmenter("/models/birefnet-portrait.onnx", "birefnet", "auto")
        alpha = seg.predict(np.full((300, 240, 3), 127, np.uint8))
        self.assertEqual(alpha.shape, (300, 240))
        self.assertGreater(float(alpha.mean()), 0.9)  # the AI result, not classic
        self.assertEqual(self.gpu.runs, 1)
        self.assertEqual(self.cpu.runs, 1)
        self.assertEqual(seg.providers, ["CPUExecutionProvider"])
        self.assertEqual(seg.gpu_fallback, "the graphics card ran out of memory")
        self.assertIn(os.path.abspath("/models/birefnet-portrait.onnx"), runtime.GPU_BLOCKED)
        self.assertEqual(self.events, [("/models/birefnet-portrait.onnx", "the graphics card ran out of memory")])

    def test_next_photo_goes_straight_to_cpu(self):
        seg = segment.get_segmenter("/models/m.onnx", "birefnet", "auto")
        seg.predict(np.zeros((64, 64, 3), np.uint8))
        seg.predict(np.zeros((64, 64, 3), np.uint8))
        self.assertEqual(self.gpu.runs, 1)  # never retried on the GPU
        self.assertEqual(self.cpu.runs, 2)
        self.assertEqual(len(self.events), 1)  # one notice, not one per photo

    def test_remembered_block_skips_gpu_after_restart(self):
        runtime.set_gpu_blocked(["/models/m.onnx"])
        seg = segment.get_segmenter("/models/m.onnx", "birefnet", "auto")
        seg.predict(np.zeros((64, 64, 3), np.uint8))
        self.assertEqual(self.gpu.runs, 0)
        self.assertEqual(self.events, [])

    def test_cpu_errors_are_not_swallowed(self):
        self.cpu.fail = True
        runtime.set_gpu_blocked(["/models/m.onnx"])
        seg = segment.get_segmenter("/models/m.onnx", "birefnet", "auto")
        with self.assertRaises(RuntimeError):
            seg.predict(np.zeros((64, 64, 3), np.uint8))

    def test_friendly_reasons(self):
        self.assertEqual(runtime.friendly_gpu_reason(RuntimeError(DML_OOM)), "the graphics card ran out of memory")
        self.assertEqual(runtime.friendly_gpu_reason(RuntimeError("DXGI_ERROR_DEVICE_REMOVED 887A0005")), "the graphics driver reset")


@unittest.skipUnless(runtime.available() and os.path.exists(YUNET), "onnxruntime / test model missing")
class SessionCacheTest(unittest.TestCase):
    def tearDown(self):
        runtime.GPU_BLOCKED.clear()
        runtime.SESSIONS.clear()

    def test_blocked_model_loads_with_cpu_key(self):
        runtime.set_gpu_blocked([YUNET])
        sess = runtime.SESSIONS.get(YUNET, "auto")
        self.assertEqual(sess.get_providers(), ["CPUExecutionProvider"])
        self.assertIn((os.path.abspath(YUNET), "cpu"), runtime.SESSIONS._items)
        self.assertNotIn((os.path.abspath(YUNET), "auto"), runtime.SESSIONS._items)

    def test_drop_forgets_every_session_of_a_model(self):
        runtime.SESSIONS.get(YUNET, "auto")
        runtime.SESSIONS.get(YUNET, "cpu")
        runtime.SESSIONS.drop(YUNET)
        self.assertFalse([k for k in runtime.SESSIONS._items if k[0] == os.path.abspath(YUNET)])


if __name__ == "__main__":
    unittest.main()
