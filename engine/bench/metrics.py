"""Scores for a predicted matte against the true one, measured where it matters: the edge band."""
from __future__ import annotations

from typing import Dict

import cv2
import numpy as np


def _grad(a: np.ndarray) -> np.ndarray:
    gx = cv2.Sobel(a, cv2.CV_32F, 1, 0, ksize=3)
    gy = cv2.Sobel(a, cv2.CV_32F, 0, 1, ksize=3)
    return np.sqrt(gx * gx + gy * gy)


def evaluate(alpha: np.ndarray, gt: np.ndarray, strands: np.ndarray, solid: np.ndarray) -> Dict[str, float]:
    """All numbers: lower is better, except strand_recall (higher is better).

    mae_band     mean |alpha - truth| over the edge band (truth strictly between 0 and 1, grown 5 px), x1000
    grad_err     mean difference of the alpha gradients in the same band, x1000 (sharpness / ghosting)
    strand_recall  how much of the strands' own opacity survives (1 = all), only where strands stand free
    haze         mean alpha where the truth is exactly background and no strand is near, x1000 (leakage)
    """
    band = ((gt > 0.01) & (gt < 0.99)).astype(np.uint8)
    band = cv2.dilate(band, np.ones((11, 11), np.uint8)).astype(bool)
    mae = float(np.abs(alpha - gt)[band].mean()) * 1000
    ge = float(np.abs(_grad(alpha) - _grad(gt))[band].mean()) * 1000
    free = (strands > 0.15) & (solid < 0.05)
    recall = float(np.clip(alpha[free] / np.maximum(strands[free], 1e-3), 0, 1).mean()) if free.any() else float("nan")
    near = cv2.dilate((gt > 0.001).astype(np.uint8), np.ones((15, 15), np.uint8)).astype(bool)
    haze = float(alpha[~near].mean()) * 1000 if (~near).any() else 0.0
    return {"mae_band": mae, "grad_err": ge, "strand_recall": recall, "haze": haze}
