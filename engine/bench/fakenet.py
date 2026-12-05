"""A stand-in for the segmentation network, for tests that cannot load a 930 MB model.

It returns the TRUE matte as seen through the network's two real limits:
  * resolution: the input is squeezed to size x size (1024), so thin strands are averaged away
  * confidence: real networks output near-binary masks, which flattens faint alpha (mix of a hard S-curve)
plus a little smooth error in the uncertain pixels.

It follows Segmenter.predict(rgb) -> alpha at the input size, so pipeline code can use it unchanged.
It is a SIMULATION of the resolution limit. It shows whether a pipeline step recovers detail the network
could not see; it does not show how a real BiRefNet behaves. Final judgement must be made on real photos.
"""
from __future__ import annotations

from typing import Callable, Optional, Tuple

import cv2
import numpy as np


class FakeNet:
    providers = ["FakeExecutionProvider"]

    def __init__(self, gt: np.ndarray, size: int = 1024, blur: float = 0.8, sharp: float = 0.5, k: float = 8.0,
                 noise: float = 0.05, seed: int = 0,
                 locate: Optional[Callable[[Tuple[int, int]], Tuple[int, int]]] = None):
        self.gt, self.size, self.blur, self.sharp, self.k, self.noise = gt, size, blur, sharp, k, noise
        self.rng = np.random.default_rng(seed)
        self.locate = locate  # crop shape -> (x0, y0) of that crop inside the full picture
        self.calls = []

    def predict(self, rgb: np.ndarray) -> np.ndarray:
        h, w = rgb.shape[:2]
        if (h, w) == self.gt.shape:
            x0 = y0 = 0
        elif self.locate is not None:
            x0, y0 = self.locate((h, w))
        else:
            raise ValueError(f"FakeNet cannot place a {w}x{h} crop")
        self.calls.append((x0, y0, w, h))
        gt = self.gt[y0:y0 + h, x0:x0 + w]
        s = self.size
        small = cv2.resize(gt, (s, s), interpolation=cv2.INTER_AREA)
        small = cv2.GaussianBlur(small, (0, 0), self.blur)
        hard = 1.0 / (1.0 + np.exp(-self.k * (small - 0.5)))
        small = (1 - self.sharp) * small + self.sharp * hard
        err = cv2.resize(self.rng.normal(0, 1, (s // 24, s // 24)).astype(np.float32), (s, s), interpolation=cv2.INTER_CUBIC)
        small = np.clip(small + 4 * small * (1 - small) * err * self.noise, 0, 1)
        interp = cv2.INTER_CUBIC if s < h or s < w else cv2.INTER_AREA
        return np.clip(cv2.resize(small, (w, h), interpolation=interp), 0, 1).astype(np.float32)
