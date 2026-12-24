"""Print colour: printer-profile checks, sRGB -> printer conversion, tone trim, soft-proof.

How it is used (see docs/PRINT-COLOUR.md): the studio *exports* a sheet that has already been converted to the
printer's paper profile, with that profile embedded, and prints it with the driver's own colour management turned
off (or sends it to a lab). So the colour is decided here, once, and not a second time by the driver.

The app sends one plain dictionary, ``colour``; ``None`` means "as before": untouched sRGB values and no profile
tag, so a sheet without colour settings is byte for byte what older versions wrote.

    {
      "profile": "C:/.../Epson-Glossy.icc" | None,   # printer/paper profile (RGB only)
      "intent":  "relative" | "perceptual" | "saturation" | "absolute",
      "bpc":     True,                               # black point compensation
      "adjust":  {"gamma": 1.0, "brightness": 0, "contrast": 0, "saturation": 0},   # tone trim, in sRGB, before the profile
    }

Only RGB printer profiles are accepted. (Printer drivers for ink-tank printers and most paper makers use RGB
profiles; CMYK ones are left out of this version on purpose, because there is no way to test them here.)
"""
from __future__ import annotations

import hashlib
import io
import os
from typing import Any, Dict, List, Optional, Tuple

import numpy as np
from PIL import Image, ImageCms

from . import icc

MAX_PROFILE_BYTES = 32 * 1024 * 1024
INTENTS = ("perceptual", "relative", "saturation", "absolute")
_INTENT_ENUM = {
    "perceptual": ImageCms.Intent.PERCEPTUAL,
    "relative": ImageCms.Intent.RELATIVE_COLORIMETRIC,
    "saturation": ImageCms.Intent.SATURATION,
    "absolute": ImageCms.Intent.ABSOLUTE_COLORIMETRIC,
}
# What a profile may be: a printer profile, or an RGB colour space a lab asks for. Never an input device or a link.
_OK_CLASSES = {"prtr", "mntr", "spac"}
_CLASS_NAMES = {"prtr": "printer", "mntr": "display", "spac": "colour space", "scnr": "scanner", "link": "device link",
                "abst": "abstract", "nmcl": "named colour"}

ADJUST_LIMITS = {"gamma": (0.5, 2.0), "brightness": (-40.0, 40.0), "contrast": (-50.0, 50.0), "saturation": (-60.0, 60.0)}


class ProfileRejected(Exception):
    """The file is not a profile this version can use. ``code`` is stable (the app translates it); ``message`` is plain English."""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code
        self.message = message


def available() -> bool:
    """True when this Pillow has LittleCMS (every normal wheel does)."""
    try:
        from PIL import features

        return bool(features.check("littlecms2"))
    except Exception:  # noqa: BLE001
        return False


# --------------------------------------------------------------------------- reading a profile
def _read_bytes(path: str) -> bytes:
    try:
        size = os.path.getsize(path)
    except OSError as exc:
        raise ProfileRejected("unreadable", f"The profile file cannot be read ({exc.strerror or exc}).")
    if size > MAX_PROFILE_BYTES:
        raise ProfileRejected("too-big", "That file is too large to be a printer profile.")
    if size < 128:
        raise ProfileRejected("not-icc", "That file is not an ICC colour profile.")
    with open(path, "rb") as f:
        return f.read()


def _open(data: bytes) -> ImageCms.ImageCmsProfile:
    if data[36:40] != b"acsp":
        raise ProfileRejected("not-icc", "That file is not an ICC colour profile.")
    try:
        return ImageCms.getOpenProfile(io.BytesIO(data))
    except Exception as exc:  # noqa: BLE001 - lcms reports many different errors
        raise ProfileRejected("not-icc", f"That file is not a usable ICC colour profile ({exc}).")


def _lab_of_white(p: ImageCms.ImageCmsProfile) -> Optional[Dict[str, float]]:
    """The paper colour of a profile (its media white point) as Lab, relative to D50 - or None when it has none."""
    try:
        mw = p.profile.media_white_point
        x, y, z = (mw[0] if isinstance(mw[0], (tuple, list)) else mw)[:3]
    except Exception:  # noqa: BLE001
        return None

    def f(t: float) -> float:
        return t ** (1 / 3) if t > 216 / 24389 else (24389 / 27 * t + 16) / 116

    fx, fy, fz = f(x / 0.9642), f(y / 1.0), f(z / 0.8249)
    return {"L": round(116 * fy - 16, 1), "a": round(500 * (fx - fy), 1), "b": round(200 * (fy - fz), 1)}


def inspect(path: str) -> Dict[str, Any]:
    """Check a profile file and describe it. Raises ``ProfileRejected`` for anything this version cannot use."""
    data = _read_bytes(path)
    prof = _open(data)
    cp = prof.profile
    space = str(getattr(cp, "xcolor_space", "") or "").strip()
    klass = str(getattr(cp, "device_class", "") or "").strip()
    if space != "RGB":
        what = {"CMYK": "CMYK", "GRAY": "grey-scale", "Lab": "Lab"}.get(space, space or "unknown")
        extra = " Most labs and ink-tank printers use RGB profiles; if your lab sent a CMYK one, send them an sRGB file instead." if space == "CMYK" else ""
        raise ProfileRejected("not-rgb", f"This is a {what} profile. Only RGB printer profiles are supported in this version.{extra}")
    if klass not in _OK_CLASSES:
        raise ProfileRejected("wrong-class", f"This is a {_CLASS_NAMES.get(klass, klass or 'unknown')} profile, not a printer profile.")
    supported = {}
    for name in INTENTS:
        try:
            supported[name] = bool(ImageCms.isIntentSupported(prof, _INTENT_ENUM[name], ImageCms.Direction.OUTPUT))
        except Exception:  # noqa: BLE001
            supported[name] = False
    if not any(supported.values()):
        raise ProfileRejected("no-output", "This profile cannot be used to print to (it has no output colour table).")
    # prove it converts at all, so a damaged profile is refused now and not in the middle of an export
    try:
        t = ImageCms.buildTransform(_srgb(), prof, "RGB", "RGB", _INTENT_ENUM["relative"], ImageCms.Flags.NONE)
        ImageCms.applyTransform(Image.new("RGB", (2, 2), (128, 128, 128)), t)
    except Exception as exc:  # noqa: BLE001
        raise ProfileRejected("broken", f"This profile did not work in a test conversion ({exc}).")
    desc = (ImageCms.getProfileDescription(prof) or "").strip() or os.path.splitext(os.path.basename(path))[0]
    out = {
        "description": desc,
        "colourSpace": space,
        "deviceClass": klass,
        "deviceClassName": _CLASS_NAMES.get(klass, klass),
        "version": str(getattr(cp, "version", "")),
        "sizeBytes": len(data),
        "sha256": hashlib.sha256(data).hexdigest(),
        "intents": supported,
        "paperWhite": _lab_of_white(prof),
        "warning": None,
    }
    if klass != "prtr":
        out["warning"] = f"This is a {_CLASS_NAMES.get(klass, klass)} profile, not a printer profile. Use it only if your lab asks for this colour space."
    return out


# --------------------------------------------------------------------------- caches
_SRGB: Optional[ImageCms.ImageCmsProfile] = None
_printers: Dict[Tuple[str, float, int], Tuple[ImageCms.ImageCmsProfile, bytes]] = {}  # keyed by file stamp
_transforms: Dict[Tuple, Any] = {}


def _srgb() -> ImageCms.ImageCmsProfile:
    global _SRGB
    if _SRGB is None:
        _SRGB = ImageCms.getOpenProfile(io.BytesIO(icc.srgb_v2()))
    return _SRGB


def clear_caches() -> None:
    _printers.clear()
    _transforms.clear()


def _printer(path: str) -> Tuple[ImageCms.ImageCmsProfile, bytes, Tuple[str, float, int]]:
    """The opened profile, its bytes, and a stamp that changes when the file does (the conversion caches use it)."""
    try:
        st = os.stat(path)
    except OSError:
        raise ProfileRejected("missing", "The printer profile file is not there any more. Import it again, or choose another profile.")
    stamp = (os.path.abspath(path), st.st_mtime, st.st_size)
    hit = _printers.get(stamp)
    if hit is None:
        inspect(path)  # the same checks as at import: a file that changed on disk is not trusted
        data = _read_bytes(path)
        hit = (_open(data), data)
        if len(_printers) > 8:
            _printers.clear()
            _transforms.clear()
        _printers[stamp] = hit
    return hit[0], hit[1], stamp


def _flags(bpc: bool, proof: bool = False) -> ImageCms.Flags:
    f = ImageCms.Flags.HIGHRESPRECALC
    if bpc:
        f |= ImageCms.Flags.BLACKPOINTCOMPENSATION
    if proof:
        f |= ImageCms.Flags.SOFTPROOFING
    return f


# --------------------------------------------------------------------------- the config
def _num(v: Any, default: float, lo: float, hi: float) -> float:
    try:
        x = float(v)
    except (TypeError, ValueError):
        return default
    if x != x:  # NaN
        return default
    return max(lo, min(hi, x))


def normalise(cfg: Optional[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
    """Clean the dictionary from the app. ``None`` (or an empty one) stays ``None``: no colour handling at all."""
    if not cfg:
        return None
    adj_in = cfg.get("adjust") or {}
    adjust = {k: _num(adj_in.get(k), 1.0 if k == "gamma" else 0.0, *ADJUST_LIMITS[k]) for k in ADJUST_LIMITS}
    intent = str(cfg.get("intent") or "relative").lower()
    if intent not in INTENTS:
        intent = "relative"
    return {"profile": cfg.get("profile") or None, "intent": intent, "bpc": bool(cfg.get("bpc", True)), "adjust": adjust}


def is_identity(adjust: Dict[str, float]) -> bool:
    return abs(adjust["gamma"] - 1.0) < 1e-6 and not (adjust["brightness"] or adjust["contrast"] or adjust["saturation"])


# --------------------------------------------------------------------------- tone trim (in sRGB, before the profile)
def tone_lut(adjust: Dict[str, float]) -> np.ndarray:
    """One 256-entry table for gamma, brightness and contrast. Black stays black and white stays white in all of it,
    so paper white is never greyed by a trim."""
    x = np.arange(256, dtype=np.float64) / 255.0
    gamma = adjust["gamma"] * 2.0 ** (-adjust["brightness"] / 40.0)   # +brightness -> lighter mid-tones
    y = x ** gamma
    a = adjust["contrast"] / 100.0
    if a:
        s = y * y * (3.0 - 2.0 * y)                                   # smoothstep: the S-curve
        y = y + a * (s - y)
    return np.clip(np.rint(y * 255.0), 0, 255).astype(np.uint8)


def apply_adjust(img: Image.Image, adjust: Dict[str, float]) -> Image.Image:
    if is_identity(adjust):
        return img
    arr = np.asarray(img.convert("RGB"))
    lut = tone_lut(adjust)
    arr = lut[arr]
    sat = adjust["saturation"] / 100.0
    if sat:
        f = arr.astype(np.float32)
        luma = (f[..., 0] * 0.2126 + f[..., 1] * 0.7152 + f[..., 2] * 0.0722)[..., None]
        f = luma + (f - luma) * (1.0 + sat)
        arr = np.clip(np.rint(f), 0, 255).astype(np.uint8)
    return Image.fromarray(arr, "RGB")


# --------------------------------------------------------------------------- converting for print
def _transform_to_printer(path: str, intent: str, bpc: bool):
    prof, _, stamp = _printer(path)
    key = ("print", stamp, intent, bpc)
    t = _transforms.get(key)
    if t is None:
        t = ImageCms.buildTransform(_srgb(), prof, "RGB", "RGB", _INTENT_ENUM[intent], _flags(bpc))
        _transforms[key] = t
    return t


def prepare(img: Image.Image, cfg: Optional[Dict[str, Any]]) -> Tuple[Image.Image, Optional[bytes], Dict[str, Any]]:
    """Apply the colour settings to a finished RGB image.

    Returns ``(image, icc_profile_bytes_to_embed, info)``. With no settings the image comes back untouched and
    nothing is embedded."""
    c = normalise(cfg)
    if c is None:
        return img, None, {"mode": "off"}
    img = apply_adjust(img.convert("RGB"), c["adjust"])
    info: Dict[str, Any] = {"intent": c["intent"], "bpc": c["bpc"], "adjust": c["adjust"]}
    if c["profile"]:
        t = _transform_to_printer(c["profile"], c["intent"], c["bpc"])
        out = ImageCms.applyTransform(img, t)
        info.update(mode="profile", profile=os.path.basename(c["profile"]))
        return out, _printer(c["profile"])[1], info
    info["mode"] = "srgb"
    return img, icc.srgb_v2(), info


def device_white(cfg: Optional[Dict[str, Any]]) -> Tuple[int, int, int]:
    """What pure white (255, 255, 255) becomes in the file for these settings: the value the printer is sent."""
    out, _, _ = prepare(Image.new("RGB", (4, 4), (255, 255, 255)), cfg)
    return tuple(int(v) for v in np.asarray(out)[0, 0])  # type: ignore[return-value]


# --------------------------------------------------------------------------- soft-proof
def softproof(img: Image.Image, cfg: Optional[Dict[str, Any]], simulate_paper: bool = False) -> Tuple[Image.Image, Dict[str, Any]]:
    """How the print will look, drawn for an sRGB screen.

    With a printer profile: the image goes to the printer's colours with the chosen intent and comes back to the screen.
    ``simulate_paper`` shows the paper's own tint and the ink's real black (absolute colorimetric); without it the paper
    is drawn as white and black as black (what most people want to judge a photo). Without a profile the tone trim alone is shown."""
    c = normalise(cfg)
    if c is None:
        return img, {"mode": "off"}
    img = apply_adjust(img.convert("RGB"), c["adjust"])
    if not c["profile"]:
        return img, {"mode": "tone-only", "note": "No printer profile is selected, so only the tone trim is shown."}
    prof, _, stamp = _printer(c["profile"])
    key = ("proof", stamp, c["intent"], c["bpc"], bool(simulate_paper))
    t = _transforms.get(key)
    if t is None:
        proof_intent = _INTENT_ENUM["absolute"] if simulate_paper else _INTENT_ENUM["relative"]
        t = ImageCms.buildProofTransform(_srgb(), _srgb(), prof, "RGB", "RGB", _INTENT_ENUM[c["intent"]], proof_intent,
                                         _flags(c["bpc"] and not simulate_paper, proof=True))
        _transforms[key] = t
    return ImageCms.applyTransform(img, t), {"mode": "profile", "simulatePaper": bool(simulate_paper), "intent": c["intent"], "bpc": c["bpc"]}


# --------------------------------------------------------------------------- paper white
_WHITE_OK = 250      # a background at or above this prints as paper (almost no ink)
_WHITE_TINT = 235    # between this and OK it prints as a visible light tone


def background_level(rgb: np.ndarray) -> Dict[str, Any]:
    """Estimate the wall colour of a finished photo from patches at its edges (the head is in the middle).

    Returns the median colour, how even it is, and whether it is a white-ish wall at all (a blue or red ID background is
    not meant to be paper white, so it is never judged)."""
    h, w = rgb.shape[:2]
    pw, ph = max(2, int(w * 0.06)), max(2, int(h * 0.08))
    patches = [rgb[:ph, :pw], rgb[:ph, w - pw:], rgb[int(h * 0.25):int(h * 0.25) + ph, :pw], rgb[int(h * 0.25):int(h * 0.25) + ph, w - pw:]]
    px = np.concatenate([p.reshape(-1, 3) for p in patches]).astype(np.float32)
    med = np.median(px, axis=0)
    spread = float(np.mean(np.std(px, axis=0)))
    whiteish = bool(med.min() >= 200 and (med.max() - med.min()) <= 24)
    return {"rgb": [int(round(v)) for v in med], "spread": round(spread, 2), "whiteish": whiteish}


def judge_background(level: Dict[str, Any], printed_rgb: Optional[Tuple[int, int, int]] = None) -> Dict[str, Any]:
    """Turn a background reading into a verdict. ``printed_rgb`` is the same colour after conversion for print."""
    rgb = level["rgb"]
    if not level["whiteish"]:
        return {"verdict": "coloured", "message": "A coloured background: not judged against paper white."}
    shown = printed_rgb or tuple(rgb)
    low = min(shown)
    if low >= _WHITE_OK:
        return {"verdict": "ok", "message": "The background prints as paper white."}
    if low >= _WHITE_TINT:
        return {"verdict": "tint", "message": f"The background is {low}/255: it prints as a faint grey-ish tone against the paper, not as paper white."}
    return {"verdict": "grey", "message": f"The background is {low}/255: it prints noticeably grey. Check the exposure or the background colour."}


def check_photos(paths: List[str], cfg: Optional[Dict[str, Any]]) -> Dict[str, Any]:
    """The paper-white check for finished photos (read only: it never changes a file)."""
    from . import imageio

    white = device_white(cfg)
    photos = []
    for p in paths:
        rgb = imageio.load_rgb(p)
        lvl = background_level(rgb)
        printed = None
        if lvl["whiteish"]:
            patch = Image.new("RGB", (4, 4), tuple(lvl["rgb"]))
            out, _, _ = prepare(patch, cfg)
            printed = tuple(int(v) for v in np.asarray(out)[0, 0])
        photos.append({"path": p, "background": lvl["rgb"], "printedBackground": list(printed) if printed else None, "spread": lvl["spread"], **judge_background(lvl, printed)})
    problems = sum(1 for x in photos if x["verdict"] in ("tint", "grey"))
    return {
        "whiteSendsAs": list(white),
        "whiteOk": min(white) >= _WHITE_OK,
        "photos": photos,
        "problems": problems + (0 if min(white) >= _WHITE_OK else 1),
    }
