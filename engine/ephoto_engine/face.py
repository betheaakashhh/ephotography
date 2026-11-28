"""Face detection + head measurements used for spec-accurate passport crops.

Detector: YuNet (OpenCV FaceDetectorYN, ~300 KB ONNX, BSD-3) - a few ms on CPU.
Fallback: OpenCV Haar cascade (bundled with OpenCV) when YuNet is unavailable.

Measurements returned (all in the coordinate system of the image passed in):
  box        [x, y, w, h] tight face box (brows .. chin)
  eyes       right/left eye centres, eyeY = mean eye height, cx = eye midpoint x
  roll       head tilt in degrees (positive = clockwise), used for auto-straighten
  chinY      estimated bottom of chin
  crownY     top of head *including hair* - measured from the cut-out alpha when
             available, otherwise estimated from face proportions
"""
from __future__ import annotations

import math
import os
import sys
from typing import Any, Dict, List, Optional

import cv2
import numpy as np

if getattr(sys, "frozen", False) and hasattr(sys, "_MEIPASS"):  # PyInstaller build
    _ASSETS = os.path.join(sys._MEIPASS, "assets")
else:
    _ASSETS = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "assets")
DEFAULT_YUNET = os.environ.get("EPHOTO_YUNET") or os.path.join(_ASSETS, "face_yunet.onnx")

_detector_cache: Dict[str, Any] = {}


def _yunet(path: str):
    det = _detector_cache.get(path)
    if det is None:
        det = cv2.FaceDetectorYN.create(path, "", (320, 320), 0.6, 0.3, 50)
        _detector_cache[path] = det
    return det


def detect_faces(rgb: np.ndarray, model_path: Optional[str] = None, max_side: int = 640) -> List[Dict[str, Any]]:
    """Return faces sorted by prominence (largest & most confident first)."""
    h, w = rgb.shape[:2]
    scale = min(1.0, max_side / max(h, w))
    small = cv2.resize(rgb, (max(1, int(w * scale)), max(1, int(h * scale))), interpolation=cv2.INTER_AREA) if scale < 1 else rgb
    bgr = cv2.cvtColor(small, cv2.COLOR_RGB2BGR)
    faces: List[Dict[str, Any]] = []
    path = model_path or DEFAULT_YUNET
    used = "yunet"
    try:
        if not os.path.exists(path):
            raise FileNotFoundError(path)
        det = _yunet(path)
        det.setInputSize((bgr.shape[1], bgr.shape[0]))
        _, rows = det.detect(bgr)
        if rows is not None:
            for r in rows:
                r = r / scale
                faces.append(_from_yunet_row(r, scale_score=r[14] * scale))
    except Exception:  # noqa: BLE001
        used = "haar"
        faces = _haar(bgr, scale)
    for f in faces:
        f["detector"] = used
    faces.sort(key=lambda f: f["box"][2] * f["box"][3] * (0.5 + f["score"]), reverse=True)
    return faces


def _from_yunet_row(r: np.ndarray, scale_score: float) -> Dict[str, Any]:
    x, y, bw, bh = (float(v) for v in r[:4])
    # YuNet order: right eye, left eye, nose tip, right mouth corner, left mouth corner
    # ("right" = subject's right = image left)
    reye = (float(r[4]), float(r[5]))
    leye = (float(r[6]), float(r[7]))
    nose = (float(r[8]), float(r[9]))
    rmouth = (float(r[10]), float(r[11]))
    lmouth = (float(r[12]), float(r[13]))
    return _measure(x, y, bw, bh, reye, leye, nose, rmouth, lmouth, float(r[14]) if len(r) > 14 else 1.0)


def _measure(x, y, bw, bh, reye, leye, nose, rmouth, lmouth, score) -> Dict[str, Any]:
    eye_y = (reye[1] + leye[1]) / 2
    cx = (reye[0] + leye[0]) / 2
    mouth_y = (rmouth[1] + lmouth[1]) / 2
    roll = math.degrees(math.atan2(leye[1] - reye[1], leye[0] - reye[0]))
    em = max(1.0, mouth_y - eye_y)
    # chin: blend of landmark proportion and detector box bottom (both are noisy alone)
    chin_lm = mouth_y + 0.78 * em
    chin = 0.5 * chin_lm + 0.5 * (y + bh)
    # crown estimate when no alpha mask: eyes sit ~ at mid head height for adults
    crown_est = eye_y - (chin - eye_y) * 1.02
    return {
        "box": [x, y, bw, bh],
        "score": float(score),
        "landmarks": {"rightEye": reye, "leftEye": leye, "nose": nose, "mouthRight": rmouth, "mouthLeft": lmouth},
        "eyeY": eye_y,
        "cx": cx,
        "mouthY": mouth_y,
        "roll": roll,
        "chinY": chin,
        "crownY": crown_est,
        "crownSource": "estimate",
    }


def _haar(bgr: np.ndarray, scale: float) -> List[Dict[str, Any]]:
    gray = cv2.cvtColor(bgr, cv2.COLOR_BGR2GRAY)
    gray = cv2.equalizeHist(gray)
    casc = cv2.CascadeClassifier(os.path.join(cv2.data.haarcascades, "haarcascade_frontalface_default.xml"))
    rects = casc.detectMultiScale(gray, scaleFactor=1.1, minNeighbors=6, minSize=(40, 40))
    out = []
    for (x, y, w, h) in rects:
        x, y, w, h = x / scale, y / scale, w / scale, h / scale
        # Haar box covers forehead..chin; place landmarks by average proportions
        reye = (x + 0.32 * w, y + 0.40 * h)
        leye = (x + 0.68 * w, y + 0.40 * h)
        nose = (x + 0.50 * w, y + 0.60 * h)
        rm = (x + 0.36 * w, y + 0.78 * h)
        lm = (x + 0.64 * w, y + 0.78 * h)
        f = _measure(x, y + 0.08 * h, w, h * 0.95, reye, leye, nose, rm, lm, 0.7)
        out.append(f)
    return out


def scale_face(face: Dict[str, Any], sx: float, ox: float = 0.0, oy: float = 0.0) -> Dict[str, Any]:
    """Map a face measured in image coords into a cropped+scaled working image."""

    def p(pt):
        return ((pt[0] - ox) * sx, (pt[1] - oy) * sx)

    x, y, w, h = face["box"]
    out = dict(face)
    out["box"] = [(x - ox) * sx, (y - oy) * sx, w * sx, h * sx]
    out["landmarks"] = {k: p(v) for k, v in face["landmarks"].items()}
    for k in ("eyeY", "mouthY", "chinY", "crownY"):
        out[k] = (face[k] - oy) * sx
    out["cx"] = (face["cx"] - ox) * sx
    return out


def refine_with_alpha(face: Dict[str, Any], alpha: np.ndarray) -> Dict[str, Any]:
    """Measure the real top of the head (hair included) from the cut-out mask."""
    h, w = alpha.shape[:2]
    x, y, bw, bh = face["box"]
    cx = face["cx"]
    half = max(4, int(bw * 0.30))
    x0, x1 = max(0, int(cx - half)), min(w, int(cx + half))
    y_limit = int(max(1, min(h, face["eyeY"])))
    if x1 <= x0 or y_limit <= 1:
        return face
    band = alpha[:y_limit, x0:x1]
    # a row belongs to the head when a meaningful fraction of the column band is opaque
    frac = (band > 0.5).mean(axis=1)
    rows = np.where(frac > 0.18)[0]
    if rows.size == 0:
        return face
    # walk up from the eyes while rows stay "head": stops at the first gap of background
    top = int(rows[-1])
    contiguous = rows[::-1]
    for r in contiguous:
        if top - r > max(3, int(0.02 * h)):
            break
        top = int(r)
    out = dict(face)
    est = face["crownY"]
    # sanity: hair can add volume, but crown far above the estimate means we hit something else
    head = face["chinY"] - top
    face_len = face["chinY"] - face["eyeY"]
    if face_len > 0 and 1.6 * face_len <= head <= 3.2 * face_len:
        out["crownY"] = float(top)
        out["crownSource"] = "mask"
    else:
        out["crownY"] = float(est)
    return out


def face_quality(face: Dict[str, Any], img_shape) -> List[Dict[str, str]]:
    """Light-weight checks shown to the operator (not a hard rejection)."""
    warnings: List[Dict[str, str]] = []
    h, w = img_shape[:2]
    if abs(face["roll"]) > 8:
        warnings.append({"code": "tilt", "message": f"Head is tilted {face['roll']:.0f}° in the original photo"})
    head_px = face["chinY"] - face["crownY"]
    if head_px < 300:
        warnings.append({"code": "lowres", "message": f"Face is small ({head_px:.0f}px head height) - print may look soft"})
    x, y, bw, bh = face["box"]
    if face["crownY"] < 0:
        warnings.append({"code": "cropped-top", "message": "Top of the head is cut off in the original photo"})
    if face["chinY"] + 0.6 * (face["chinY"] - face["crownY"]) > h:
        warnings.append({"code": "tight-bottom", "message": "Shoulders are cut tight - leave more space below the chin when shooting"})
    if face.get("score", 1) < 0.75:
        warnings.append({"code": "weak-face", "message": "Face detection confidence is low - check the crop"})
    return warnings
