"""Neural background segmentation (ONNX).

Supported model families (all permissively licensed, all run offline):

  kind        example file                                   input      licence
  ---------   --------------------------------------------   --------   --------
  birefnet    BiRefNet-portrait-epoch_150.onnx (best hair)   1024x1024  MIT
  birefnet    BiRefNet-general-bb_swin_v1_tiny (lite/fast)   1024x1024  MIT
  isnet       isnet-general-use.onnx                         1024x1024  Apache-2
  u2net       u2net_human_seg.onnx                           320x320    Apache-2
  modnet      modnet.onnx (portrait matting, very fast)      ~512 /32   Apache-2

Models are downloaded by the desktop app on first use (see shared/models.json);
the engine only needs a path and a ``kind``.
"""
from __future__ import annotations

from typing import Any, Dict, Optional

import cv2
import numpy as np

from . import runtime

IMAGENET_MEAN = (0.485, 0.456, 0.406)
IMAGENET_STD = (0.229, 0.224, 0.225)

KIND_DEFAULTS: Dict[str, Dict[str, Any]] = {
    "birefnet": {"size": 1024, "mean": IMAGENET_MEAN, "std": IMAGENET_STD, "post": "sigmoid"},
    "isnet": {"size": 1024, "mean": (0.5, 0.5, 0.5), "std": (1.0, 1.0, 1.0), "post": "minmax"},
    "u2net": {"size": 320, "mean": IMAGENET_MEAN, "std": IMAGENET_STD, "post": "minmax"},
    "modnet": {"size": 512, "mean": (0.5, 0.5, 0.5), "std": (0.5, 0.5, 0.5), "post": "clip", "dynamic": True},
}


class Segmenter:
    def __init__(self, model_path: str, kind: str, device: str = "auto", threads: Optional[int] = None,
                 overrides: Optional[Dict[str, Any]] = None):
        if kind not in KIND_DEFAULTS:
            raise ValueError(f"Unknown model kind '{kind}'")
        self.path = model_path
        self.kind = kind
        self.cfg = {**KIND_DEFAULTS[kind], **(overrides or {})}
        self.threads = threads
        self.gpu_fallback: Optional[str] = None  # reason, if this model was moved to CPU
        self.session = runtime.SESSIONS.get(model_path, device, threads)
        self.input_name = self.session.get_inputs()[0].name
        self.providers = self.session.get_providers()

    # --------------------------------------------------------------- public
    def predict(self, rgb: np.ndarray, flip: bool = False) -> np.ndarray:
        """rgb: HxWx3 uint8 -> alpha HxW float32 in [0,1] at the same size.

        flip=True also runs the mirrored picture and averages the two: random errors of the network
        cancel a little (test-time augmentation), at the price of a second run."""
        h, w = rgb.shape[:2]
        tensor, (tw, th) = self._preprocess(rgb)
        out = self._run(tensor)
        pred = self._postprocess(out)
        if flip:
            tensor_f, _ = self._preprocess(np.ascontiguousarray(rgb[:, ::-1]))
            pred_f = self._postprocess(self._run(tensor_f))[:, ::-1]
            if pred_f.shape == pred.shape:
                pred = 0.5 * (pred + pred_f)
        if pred.shape != (h, w):
            interp = cv2.INTER_CUBIC if pred.shape[0] < h else cv2.INTER_AREA
            pred = cv2.resize(pred, (w, h), interpolation=interp)
        return np.clip(pred, 0.0, 1.0).astype(np.float32)

    def warmup(self) -> None:
        self.predict(np.full((256, 256, 3), 127, np.uint8))

    # ------------------------------------------------------------- internal
    def _run(self, tensor: np.ndarray):
        try:
            return self.session.run(None, {self.input_name: tensor})
        except Exception as exc:  # noqa: BLE001
            if not runtime.has_gpu(self.providers):
                raise
            # GPU failed while running (typically DirectML "not enough memory" on an integrated
            # GPU with a large model). Free the GPU session and redo this image on the CPU.
            reason = runtime.friendly_gpu_reason(exc)
            self.session = None
            runtime.block_gpu(self.path, reason)
            self.session = runtime.SESSIONS.get(self.path, "cpu", self.threads)
            self.input_name = self.session.get_inputs()[0].name
            self.providers = self.session.get_providers()
            self.gpu_fallback = reason
            return self.session.run(None, {self.input_name: tensor})

    def _target_size(self, h: int, w: int):
        size = int(self.cfg["size"])
        if not self.cfg.get("dynamic"):
            return size, size
        # MODNet: short side = size, both sides multiple of 32
        if h < w:
            th, tw = size, int(w * size / h)
        else:
            tw, th = size, int(h * size / w)
        return max(32, tw - tw % 32), max(32, th - th % 32)

    def _preprocess(self, rgb: np.ndarray):
        h, w = rgb.shape[:2]
        tw, th = self._target_size(h, w)
        interp = cv2.INTER_AREA if (tw < w or th < h) else cv2.INTER_CUBIC
        x = cv2.resize(rgb, (tw, th), interpolation=interp).astype(np.float32) / 255.0
        x = (x - np.array(self.cfg["mean"], np.float32)) / np.array(self.cfg["std"], np.float32)
        x = np.ascontiguousarray(x.transpose(2, 0, 1)[None])
        return x, (tw, th)

    def _postprocess(self, outputs) -> np.ndarray:
        pred = np.asarray(outputs[0], dtype=np.float32)
        while pred.ndim > 2:
            pred = pred[0]
        post = self.cfg["post"]
        if post == "sigmoid":
            # some exports already apply the sigmoid - detect by range
            if pred.min() < -0.01 or pred.max() > 1.01:
                pred = 1.0 / (1.0 + np.exp(-pred))
        elif post == "minmax":
            mn, mx = float(pred.min()), float(pred.max())
            pred = (pred - mn) / (mx - mn) if mx - mn > 1e-6 else np.zeros_like(pred)
        return np.clip(pred, 0, 1)


_segmenters: Dict[tuple, Segmenter] = {}


def get_segmenter(model_path: str, kind: str, device: str = "auto", threads: Optional[int] = None) -> Segmenter:
    key = (model_path, kind, device, threads)
    seg = _segmenters.get(key)
    if seg is None:
        if len(_segmenters) >= 2:
            _segmenters.clear()
        seg = Segmenter(model_path, kind, device, threads)
        _segmenters[key] = seg
    return seg
