"""Fine-hair matting stage (2.5.0).

The segmentation network (BiRefNet and the others) answers "is this pixel person or background" on a
1024 px picture. Strands of hair are thinner than that picture can show, so they come out as a hard edge or
not at all. A *matting* network answers a different question: it is given a trimap (sure foreground, sure
background, "unknown" in between) and works out the exact opacity inside the unknown band only. Where the
segmentation network is unsure about the hair, the matting network looks at the real pixels.

How the stage works (``refine_hair``):

  1. cut the head-and-hair region out of the working picture (scaled down to ``MAX_SIDE`` px at most:
     the memory of the matting network grows with the square of the picture size),
  2. build a trimap from the cut-out we already have: sure foreground = well inside the person, sure
     background = well outside, unknown = a band around the head and hair,
  3. run the matting network,
  4. check its answer against the trimap (in the sure areas it must agree): a model that was fed the
     wrong way, or a broken file, is rejected here and the earlier cut-out is kept,
  5. put its answer into the unknown band only, with a soft edge. Everything else stays as it was.

Nothing here is needed to cut a photo out: any failure keeps the cut-out from before the stage. The model
(about 100 MB) is an optional download, and the stage runs in Maximum quality on PCs that can afford it
(``hardware.py``, ``adaptive.py``).

The numbers below (zone size, band widths, ``MAX_SIDE``) are first estimates that were checked on drawn test
photos only (``tests/test_matte.py``). ``python -m bench.real --matte-model ... --variants balanced,max,max+matting``
shows what they do on real photos.
"""
from __future__ import annotations

from typing import Any, Dict, Optional, Tuple

import cv2
import numpy as np

from . import runtime

# Kinds of matting model the engine can run (the app's shared/models.json uses them in its "matting" list).
MATTE_KINDS: Dict[str, Dict[str, Any]] = {
    # ViTMatte (Yao et al.): input = the picture (mean/std 0.5) and the trimap as a 4th channel, both padded to a
    # multiple of 32; output = alpha. The trimap is 0 / 128 / 255 divided by 255, like the original code.
    "vitmatte": {"mean": (0.5, 0.5, 0.5), "std": (0.5, 0.5, 0.5), "divisor": 32, "unknown": 128.0 / 255.0},
}

MAX_SIDE = 1024          # longest side of the picture the matting network sees
ZONE_HALF_WIDTH = 1.0    # head heights to each side of the head centre where hair can be
ZONE_ABOVE = 0.6         # ... above the crown
ZONE_BELOW = 0.25        # ... below the chin (long hair falls further; shirts and collars start here)
CONTEXT = 0.15           # extra picture around the zone, so the unknown band is not at the picture edge
INNER = 0.025            # sure foreground starts this far (head heights) inside the cut-out
OUTER = 0.06             # sure background starts this far outside it
MIN_UNKNOWN = 0.002      # share of the picture; below this there is nothing to refine
MAX_UNKNOWN = 0.60       # above this the cut-out is too uncertain for a trimap to make sense
AGREE_FG = 0.85          # in the sure foreground the answer must average at least this ...
AGREE_BG = 0.15          # ... and in the sure background at most this


class Rejected(Exception):
    """The stage cannot or should not be used on this photo. The message is for the Output log."""


# ----------------------------------------------------------------------- model
class Matter:
    """A matting network in an ONNX session (the counterpart of ``segment.Segmenter``)."""

    def __init__(self, model_path: str, kind: str = "vitmatte", device: str = "auto", threads: Optional[int] = None,
                 overrides: Optional[Dict[str, Any]] = None):
        if kind not in MATTE_KINDS:
            raise ValueError(f"Unknown matting model kind '{kind}'")
        self.path = model_path
        self.kind = kind
        self.cfg = {**MATTE_KINDS[kind], **(overrides or {})}
        self.threads = threads
        self.gpu_fallback: Optional[str] = None
        self.session = runtime.SESSIONS.get(model_path, device, threads)
        self._bind()

    def _bind(self) -> None:
        inp = self.session.get_inputs()[0]
        self.input_name = inp.name
        self.half = "float16" in str(getattr(inp, "type", ""))
        shape = list(getattr(inp, "shape", None) or [])
        if len(shape) == 4 and isinstance(shape[1], int) and shape[1] != 4:
            raise ValueError(f"this model takes {shape[1]} input channels, a matting model takes 4 (picture + trimap)")
        self.providers = self.session.get_providers()

    # --------------------------------------------------------------- public
    def predict(self, rgb: np.ndarray, trimap: np.ndarray) -> np.ndarray:
        """rgb: HxWx3 uint8, trimap: HxW uint8 (0 background, 128 unknown, 255 foreground) -> alpha HxW float32."""
        h, w = rgb.shape[:2]
        if trimap.shape != (h, w):
            raise ValueError("picture and trimap differ in size")
        out = self._run(self._preprocess(rgb, trimap))
        pred = np.asarray(out[0], dtype=np.float32)
        while pred.ndim > 2:
            pred = pred[0]
        pred = pred[:h, :w]
        if pred.shape != (h, w) or not np.isfinite(pred).all():
            raise Rejected("the matting model gave an unusable answer")
        return np.clip(pred, 0.0, 1.0).astype(np.float32)

    def warmup(self) -> None:
        rgb = np.full((128, 128, 3), 127, np.uint8)
        tri = np.zeros((128, 128), np.uint8)
        tri[:, 64:] = 255
        tri[:, 48:80] = 128
        self.predict(rgb, tri)

    # ------------------------------------------------------------- internal
    def _preprocess(self, rgb: np.ndarray, trimap: np.ndarray) -> np.ndarray:
        x = (rgb.astype(np.float32) / 255.0 - np.array(self.cfg["mean"], np.float32)) / np.array(self.cfg["std"], np.float32)
        t = (trimap.astype(np.float32) / 255.0)[..., None]
        x = np.concatenate([x, t], axis=2)
        d = int(self.cfg["divisor"])
        h, w = x.shape[:2]
        ph, pw = (-h) % d, (-w) % d
        if ph or pw:
            x = cv2.copyMakeBorder(x, 0, ph, 0, pw, cv2.BORDER_REFLECT_101)
        x = np.ascontiguousarray(x.transpose(2, 0, 1)[None])
        return x.astype(np.float16) if self.half else x

    def _run(self, tensor: np.ndarray):
        try:
            return self.session.run(None, {self.input_name: tensor})
        except Exception as exc:  # noqa: BLE001
            if not runtime.has_gpu(self.providers):
                raise
            # same as the segmentation network: a graphics card that cannot do it hands over to the CPU
            reason = runtime.friendly_gpu_reason(exc)
            self.session = None
            runtime.block_gpu(self.path, reason)
            self.session = runtime.SESSIONS.get(self.path, "cpu", self.threads)
            self._bind()
            self.gpu_fallback = reason
            return self.session.run(None, {self.input_name: tensor})


_matters: Dict[tuple, Matter] = {}


def get_matter(model_path: str, kind: str = "vitmatte", device: str = "auto", threads: Optional[int] = None) -> Matter:
    key = (model_path, kind, device, threads)
    m = _matters.get(key)
    if m is None:
        _matters.clear()  # one matting model at a time
        m = Matter(model_path, kind, device, threads)
        _matters[key] = m
    return m


# ----------------------------------------------------------------------- stage
def zone_box(face: Dict[str, Any]) -> Tuple[float, float, float, float]:
    """Where the unknown band may be: around the head and the hair, down to just below the chin."""
    head = max(1.0, face["chinY"] - face["crownY"])
    cx = face["cx"]
    return (cx - ZONE_HALF_WIDTH * head, face["crownY"] - ZONE_ABOVE * head,
            cx + ZONE_HALF_WIDTH * head, face["chinY"] + ZONE_BELOW * head)


def crop_box(face: Dict[str, Any], shape) -> Tuple[int, int, int, int]:
    """The part of the working picture given to the matting network: the zone plus some context."""
    h, w = shape[:2]
    head = max(1.0, face["chinY"] - face["crownY"])
    x0, y0, x1, y1 = zone_box(face)
    m = CONTEXT * head
    return (int(max(0, round(x0 - m))), int(max(0, round(y0 - m))), int(min(w, round(x1 + m))), int(min(h, round(y1 + m))))


def build_trimap(alpha: np.ndarray, head_px: float, zone: Tuple[int, int, int, int]) -> Tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Trimap from a cut-out. ``alpha`` HxW float, ``head_px`` the head height in the same pixels, ``zone`` the
    (x0, y0, x1, y1) box in which the unknown band is allowed. Returns (trimap uint8, sure_fg, sure_bg)."""
    inner = max(2, int(round(INNER * head_px)))
    outer = max(3, int(round(OUTER * head_px)))
    ell = lambda r: cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (2 * r + 1, 2 * r + 1))  # noqa: E731
    solid = (alpha >= 0.96).astype(np.uint8)
    sure_fg = cv2.erode(solid, ell(inner)).astype(bool)
    reach = cv2.dilate((alpha > 0.03).astype(np.uint8), ell(outer)).astype(bool)
    sure_bg = ~reach
    unknown = ~(sure_fg | sure_bg)
    zx0, zy0, zx1, zy1 = zone
    inside = np.zeros(alpha.shape, bool)
    inside[max(0, zy0):max(0, zy1), max(0, zx0):max(0, zx1)] = True
    unknown &= inside
    # outside the zone nothing is unknown: those pixels keep what the cut-out says
    sure_fg = sure_fg | (~inside & (alpha >= 0.5))
    sure_bg = sure_bg | (~inside & (alpha < 0.5))
    trimap = np.full(alpha.shape, 128, np.uint8)
    trimap[sure_fg & ~unknown] = 255
    trimap[sure_bg & ~unknown] = 0
    return trimap, trimap == 255, trimap == 0


def check_agreement(matte: np.ndarray, sure_fg: np.ndarray, sure_bg: np.ndarray) -> Optional[str]:
    """None when the answer agrees with the sure areas, otherwise the reason it cannot be trusted."""
    if sure_fg.sum() < 50 or sure_bg.sum() < 50:
        return "too little sure foreground or background to check the answer"
    fg, bg = float(matte[sure_fg].mean()), float(matte[sure_bg].mean())
    if fg < AGREE_FG or bg > AGREE_BG:
        return f"the answer disagrees with the sure areas (foreground {fg:.2f}, background {bg:.2f})"
    return None


def refine_hair(rgb: np.ndarray, alpha: np.ndarray, face: Dict[str, Any], matter: Matter,
                max_side: int = MAX_SIDE) -> Tuple[np.ndarray, Dict[str, Any]]:
    """Replace the hair edge of ``alpha`` by the matting network's answer. ``rgb`` is the working picture (uint8),
    ``alpha`` its cut-out (float 0..1), ``face`` the face in the same pixels. Returns (new alpha, info).
    Raises ``Rejected`` when the stage cannot be used; the caller keeps ``alpha`` then."""
    cx0, cy0, cx1, cy1 = crop_box(face, alpha.shape)
    cw, ch = cx1 - cx0, cy1 - cy0
    if cw < 64 or ch < 64:
        raise Rejected("the head is too close to the picture edge")
    head = max(1.0, face["chinY"] - face["crownY"])
    crop_rgb = rgb[cy0:cy1, cx0:cx1]
    crop_alpha = alpha[cy0:cy1, cx0:cx1]
    s = min(1.0, float(max_side) / max(cw, ch))
    nw, nh = max(32, int(round(cw * s))), max(32, int(round(ch * s)))
    if s < 1.0:
        net_rgb = cv2.resize(crop_rgb, (nw, nh), interpolation=cv2.INTER_AREA)
        net_alpha = cv2.resize(crop_alpha, (nw, nh), interpolation=cv2.INTER_AREA)
    else:
        net_rgb, net_alpha = crop_rgb, crop_alpha
        nh, nw = net_alpha.shape
    zx0, zy0, zx1, zy1 = zone_box(face)
    zone = (int(round((zx0 - cx0) * s)), int(round((zy0 - cy0) * s)), int(round((zx1 - cx0) * s)), int(round((zy1 - cy0) * s)))
    trimap, sure_fg, sure_bg = build_trimap(net_alpha, head * s, zone)
    unknown = trimap == 128
    share = float(unknown.mean())
    if share < MIN_UNKNOWN:
        raise Rejected("there is no edge to refine")
    if share > MAX_UNKNOWN:
        raise Rejected("the cut-out is too uncertain to refine")

    matte = matter.predict(net_rgb, trimap)
    why = check_agreement(matte, sure_fg, sure_bg)
    if why:
        raise Rejected(why)

    # back to the working resolution, and into the unknown band only, with a soft edge
    if matte.shape != (ch, cw):
        matte = np.clip(cv2.resize(matte, (cw, ch), interpolation=cv2.INTER_CUBIC), 0.0, 1.0)
        weight = cv2.resize(unknown.astype(np.float32), (cw, ch), interpolation=cv2.INTER_LINEAR)
    else:
        weight = unknown.astype(np.float32)
    sigma = max(1.0, 0.004 * head)
    weight = np.clip(cv2.GaussianBlur(weight, (0, 0), sigma), 0.0, 1.0)
    out = alpha.copy()
    out[cy0:cy1, cx0:cx1] = crop_alpha * (1.0 - weight) + matte * weight
    return np.clip(out, 0.0, 1.0).astype(np.float32), {
        "side": [int(nw), int(nh)],
        "unknownPercent": round(100.0 * share, 1),
        "changedPercent": round(100.0 * float((np.abs(out - alpha) > 0.05).mean()), 2),
    }
