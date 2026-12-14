"""High-level photo processing: original photo -> clean cut-out + measurements.

Speed design ("crop first, segment second"):
  A passport photo only needs the head & shoulders, and the printed photo is at
  most ~1100 px tall even at 600 DPI. So instead of running the network on a
  24 MP camera frame we:
    1. find the face on a 640 px thumbnail          (~5 ms)
    2. cut a generous head-and-shoulders ROI         (no quality loss)
    3. scale that ROI so the head is ~1000 px tall   (enough for 600 DPI)
    4. segment + refine only that working image
  The subject fills the network input, so edges are *more* precise, and the
  refinement runs on ~2 MP instead of 24 MP, so it is several times faster.
"""
from __future__ import annotations

import hashlib
import os
import time
from typing import Any, Dict, Optional

import cv2
import numpy as np

from . import adaptive, hardware
from . import face as facemod
from . import imageio
from . import matte, matting
from . import runtime
from .rpc import Cancelled, Context, RpcError
from .segment import get_segmenter

QUALITY = {
    # target head height in working px, max working long side
    "fast": (700, 1600),
    "balanced": (1000, 2400),
    "max": (1500, 4096),
}


def file_hash(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _roi_for_face(face: Dict[str, Any], w: int, h: int):
    """Head-and-shoulders region wide enough for every supported spec
    (35x45 passport up to 2x2in visa / 50x70 Canada)."""
    x, y, bw, bh = face["box"]
    head = max(1.0, face["chinY"] - face["crownY"])
    cx = face["cx"]
    x0 = cx - 1.45 * head
    x1 = cx + 1.45 * head
    y0 = face["crownY"] - 0.75 * head
    y1 = face["chinY"] + 1.6 * head
    x0, y0 = int(max(0, x0)), int(max(0, y0))
    x1, y1 = int(min(w, x1)), int(min(h, y1))
    return x0, y0, x1, y1


def hair_zone(face: Dict[str, Any]):
    """Where hair and loose strands can be, in the same pixels as ``face``: a box around the head that also
    reaches down to the shoulders (long hair). Used to keep faint strands during refinement."""
    head = max(1.0, face["chinY"] - face["crownY"])
    cx = face["cx"]
    return (cx - 1.0 * head, face["crownY"] - 0.6 * head, cx + 1.0 * head, face["chinY"] + 0.6 * head)


def zoom_box(face: Dict[str, Any], shape):
    """The tight head crop for the second network pass: 1.9 x 1.7 head heights. The network squeezes its input
    to 1024 px, so in this crop the head is ~2x larger than in the full head-and-shoulders crop and thin
    hair is ~2x less likely to be averaged away. Returns (x0, y0, x1, y1) inside ``shape`` (h, w)."""
    h, w = shape[:2]
    head = max(1.0, face["chinY"] - face["crownY"])
    cx = face["cx"]
    x0, x1 = cx - 0.95 * head, cx + 0.95 * head
    y0, y1 = face["crownY"] - 0.35 * head, face["chinY"] + 0.35 * head
    return int(max(0, round(x0))), int(max(0, round(y0))), int(min(w, round(x1))), int(min(h, round(y1)))


def merge_zoom(coarse: np.ndarray, zoom: np.ndarray, box, feather: int) -> np.ndarray:
    """Blend the head-crop prediction into the full prediction. Inside the crop the zoomed result wins; it
    fades out over ``feather`` px towards crop edges that are not also the picture edge, because the crop
    has lost the surrounding context (the shoulders are cut) and is least reliable there."""
    x0, y0, x1, y1 = box
    h, w = coarse.shape
    cw, ch = x1 - x0, y1 - y0
    if cw < 8 or ch < 8 or zoom.shape != (ch, cw):
        return coarse
    f = max(1, min(int(feather), cw // 3, ch // 3))
    ramp = lambda n, lo_on, hi_on: np.minimum(  # noqa: E731
        np.clip(np.arange(n, dtype=np.float32) / f, 0, 1) if lo_on else np.ones(n, np.float32),
        np.clip((n - 1 - np.arange(n, dtype=np.float32)) / f, 0, 1) if hi_on else np.ones(n, np.float32))
    wy = ramp(ch, y0 > 0, y1 < h)
    wx = ramp(cw, x0 > 0, x1 < w)
    wgt = (wy[:, None] * wx[None, :]).astype(np.float32)
    wgt = wgt * wgt * (3 - 2 * wgt)  # smoothstep
    out = coarse.copy()
    out[y0:y1, x0:x1] = coarse[y0:y1, x0:x1] * (1 - wgt) + zoom * wgt
    return out


def effective_head(face_head_px: float, roi_w: int, roi_h: int, quality: str) -> float:
    """The head height (px) a quality preset really delivers: the asked-for head size is capped so that the
    working image stays within the preset's maximum long side (memory and speed)."""
    head_target, max_side = QUALITY.get(quality, QUALITY["balanced"])
    scale = min(1.0, head_target / max(face_head_px, 1.0))
    scale = min(scale, max_side / max(roi_w, roi_h))
    return face_head_px * min(scale, 1.0)


def _model_ok(m: Optional[Dict[str, Any]]) -> bool:
    return bool(m and m.get("path") and os.path.exists(m["path"]))


def process_photo(p: Dict[str, Any], ctx: Context) -> Dict[str, Any]:
    """Cut one photo out. With ``adapt`` in the request (the app sends it unless the user switched
    "Adapt to this PC" off) the work is matched to this PC (``adaptive.py``):

      * the PC's tier caps the working resolution and the extras the user asked for,
      * a photo that runs out of memory is retried one working-resolution step lower, then with each lighter
        installed model in ``fallbackModels``, and only then with the classic method,
      * a photo that took longer than the time budget lowers the next photos by one step.

    Without ``adapt`` the request runs exactly as asked, as before."""
    if not p.get("adapt"):
        plan = adaptive.requested_plan(p)
        return _process_once(p, ctx, plan, p.get("model") or {}, strict_memory=False)

    requested = adaptive.requested_plan(p)
    info = hardware.probe()
    tier = hardware.tier_for(info["ramGiB"], info["cores"])  # type: ignore[arg-type]
    budget = float(p["timeBudget"]) if p.get("timeBudget") is not None else float(tier.budget_s)
    capped, cap_notes = adaptive.apply_ceiling(requested, tier)
    models = [m for m in [p.get("model") or {}] + list(p.get("fallbackModels") or []) if _model_ok(m)] or [p.get("model") or {}]
    if not _model_ok(models[0]):  # classic cut-out: no network, so the extras are not a question
        cap_notes = [n for n in cap_notes if n.startswith("working resolution")]
    notes: list = []
    result: Optional[Dict[str, Any]] = None

    for mi, model in enumerate(models):
        key = str(model.get("id") or model.get("path") or "classic")
        base = capped
        plan = adaptive.GOVERNOR.current(key, base)
        if plan != base:
            notes.append(f"{model.get('id') or 'model'}: earlier photos on this PC were slow or ran out of memory, starting at {plan.describe()}")
        fitted, why = adaptive.fit_memory(plan, hardware.available_gib())
        if why:
            notes.append(f"{why}: working resolution {adaptive.QUALITY_NAME[plan.quality]} -> {adaptive.QUALITY_NAME[fitted.quality]}")
            plan = fitted
        while True:
            try:
                t_try = time.perf_counter()
                result = _process_once(p, ctx, plan, model, strict_memory=True)
                elapsed = time.perf_counter() - t_try - result["timings"].get("modelLoad", 0) / 1000.0
                if adaptive.is_slow(elapsed, budget):
                    lighter = adaptive.step_down(plan)
                    if lighter is not None:
                        adaptive.GOVERNOR.remember(key, base, lighter)
                        notes.append(f"this photo took {elapsed:.0f} s (limit {budget:.0f} s): next photos use {lighter.describe()}")
                break
            except Cancelled:
                raise
            except Exception as exc:  # noqa: BLE001
                if not runtime.is_oom(exc):
                    raise
                lower = adaptive.lower_quality(plan)
                if lower is None:
                    notes.append(f"out of memory at {plan.describe()}")
                    capped = plan  # a lighter model starts from the lightest setting that was tried
                    break
                notes.append(f"out of memory at {plan.describe()}: retrying at {lower.describe()}")
                adaptive.GOVERNOR.remember(key, base, lower)
                plan = lower
        if result is not None:
            break
        if mi + 1 < len(models):
            notes.append(f"switching to the lighter model {models[mi + 1].get('id') or 'model'}")

    if result is None:  # nothing fitted: the classic method needs almost no memory
        notes.append("no AI model fitted into memory: classic cut-out used")
        result = _process_once(p, ctx, adaptive.Plan("fast", False, False), {}, strict_memory=False)

    steps = cap_notes + notes
    for line in steps:
        _log_once(ctx, f"Adapted to this PC: {line}", "warn" if "memory" in line else "info")
    result["adapt"] = {"tier": tier.letter, "steps": steps} if steps else None
    return result


_LOGGED: set = set()


def _log_once(ctx: Context, line: str, level: str) -> None:
    """A batch of 50 photos would repeat the same note 50 times; every photo still keeps it in its result."""
    if line not in _LOGGED:
        _LOGGED.add(line)
        ctx.log(line, level)


def _process_once(p: Dict[str, Any], ctx: Context, plan: "adaptive.Plan", model: Dict[str, Any], strict_memory: bool) -> Dict[str, Any]:
    t0 = time.perf_counter()
    timings: Dict[str, float] = {}
    src = p["input"]
    out_dir = p["outDir"]
    os.makedirs(out_dir, exist_ok=True)
    quality = plan.quality
    head_target, max_side = QUALITY.get(quality, QUALITY["balanced"])
    framing = p.get("framing", "portrait")

    ctx.progress("load", 2)
    rgb = imageio.load_rgb(src)
    H, W = rgb.shape[:2]
    timings["load"] = time.perf_counter() - t0
    ctx.check()

    # ---- 1. face ----------------------------------------------------------
    t = time.perf_counter()
    faces = facemod.detect_faces(rgb, p.get("faceModel"))
    face = faces[0] if faces else None
    timings["face"] = time.perf_counter() - t
    ctx.progress("face", 10, faces=len(faces))
    ctx.check()

    # ---- 2. ROI + working scale -------------------------------------------
    if face is not None and framing == "portrait":
        x0, y0, x1, y1 = _roi_for_face(face, W, H)
        head_px = face["chinY"] - face["crownY"]
        scale = min(1.0, head_target / max(head_px, 1.0))
    else:
        x0, y0, x1, y1 = 0, 0, W, H
        scale = 1.0
    rw, rh = x1 - x0, y1 - y0
    scale = min(scale, max_side / max(rw, rh))
    work = rgb[y0:y1, x0:x1]
    if scale < 0.999:
        work = cv2.resize(work, (max(1, int(round(rw * scale))), max(1, int(round(rh * scale)))),
                          interpolation=cv2.INTER_AREA)
    else:
        scale = 1.0
    wh, ww = work.shape[:2]
    wface = facemod.scale_face(face, scale, x0, y0) if face is not None else None

    # ---- 3. segmentation ---------------------------------------------------
    t = time.perf_counter()
    used_model = "classic"
    providers = []
    zoomed = False
    # extra passes cost one more network run each: the hair pass is always on in "max", opt-in elsewhere;
    # averaging with a mirrored copy is "max" only (the plan holds the answer, see adaptive.requested_plan)
    zoom_pass = plan.hair_pass
    flip_avg = plan.flip
    if _model_ok(model):
        try:
            t_load = time.perf_counter()
            seg = get_segmenter(model["path"], model.get("kind", "birefnet"), p.get("device", "auto"), p.get("threads"))
            timings["modelLoad"] = time.perf_counter() - t_load
            ctx.progress("segment", 20, model=model.get("id"))
            coarse = seg.predict(work, flip=flip_avg)
            used_model = model.get("id") or os.path.basename(model["path"])
            providers = seg.providers
            if zoom_pass and wface is not None:
                # second look at the head, ~2x larger inside the network: recovers fine hair.
                # A failure here keeps the first result instead of dropping to classic mode.
                tz = time.perf_counter()
                try:
                    zb = zoom_box(wface, work.shape)
                    crop = work[zb[1]:zb[3], zb[0]:zb[2]]
                    if crop.shape[0] >= 64 and crop.shape[1] >= 64:
                        ctx.progress("segment", 45, model=model.get("id"))
                        zoom = seg.predict(crop, flip=flip_avg)
                        head_w = wface["chinY"] - wface["crownY"]
                        coarse = merge_zoom(coarse, zoom, zb, int(0.25 * head_w))
                        zoomed = True
                except Exception as exc:  # noqa: BLE001
                    ctx.log(f"Hair pass skipped ({exc})", "warn")
                timings["zoom"] = time.perf_counter() - tz
        except Cancelled:
            raise
        except Exception as exc:  # noqa: BLE001
            if strict_memory and runtime.is_oom(exc):
                raise  # process_photo retries one step lighter instead of falling back to classic
            ctx.log(f"AI model failed ({exc}); using classic segmentation", "warn")
            coarse = matting.classic_segment(work, wface)
    else:
        ctx.progress("segment", 20, model="classic")
        coarse = matting.classic_segment(work, wface)
    timings["segment"] = time.perf_counter() - t
    ctx.progress("segment", 70)
    ctx.check()

    # ---- 4. refine ---------------------------------------------------------
    t = time.perf_counter()
    rgb_f = work.astype(np.float32) / 255.0
    seed = wface["box"] if wface else None
    refine_opts = dict(p.get("refine") or {})
    if wface is not None:  # hair-friendly refinement needs to know where the head is (see matting.refine_alpha)
        refine_opts.setdefault("headPx", float(wface["chinY"] - wface["crownY"]))
        refine_opts.setdefault("hairZone", hair_zone(wface))
    alpha = matting.refine_alpha(rgb_f, coarse, refine_opts, seed_box=seed)
    timings["refine"] = time.perf_counter() - t
    ctx.progress("refine", 82)
    ctx.check()

    # ---- 4b. fine-hair matting: optional model, Maximum only, falls back to the cut-out above ------------
    matte_info: Optional[Dict[str, Any]] = None
    matte_model = p.get("matte") or {}
    if plan.matte and quality == "max" and wface is not None and used_model != "classic" and _model_ok(matte_model):
        alpha, matte_info = _fine_hair(work, alpha, wface, matte_model, p, ctx, timings)
        ctx.progress("refine", 88)
        ctx.check()

    # ---- 5. decontaminate edge colours --------------------------------------
    t = time.perf_counter()
    fg = matting.estimate_foreground(rgb_f, alpha)
    timings["foreground"] = time.perf_counter() - t
    ctx.progress("foreground", 92)

    # ---- 6. measurements -----------------------------------------------------
    warnings = []
    if wface is not None:
        wface = facemod.refine_with_alpha(wface, alpha)
        warnings = facemod.face_quality(wface, work.shape)
    else:
        warnings.append({"code": "no-face", "message": "No face found - centre crop is used, adjust manually"})
    if used_model == "classic":
        wall = matting.background_check(work, wface)
        if not wall["plain"]:
            warnings.append({"code": "classic-busy-background",
                             "message": "The background is not a plain wall, and no AI model was used, so the cut-out may be wrong. "
                                        "Download or select an AI model in Settings > Processing (AI model)."})

    # ---- 7. write outputs ------------------------------------------------------
    t = time.perf_counter()
    a8 = (alpha * 255 + 0.5).astype(np.uint8)
    rgba = np.dstack([(fg * 255 + 0.5).astype(np.uint8), a8])
    paths = {
        "work": imageio.save_jpeg(work, os.path.join(out_dir, "work.jpg"), 95),
        "cutout": imageio.save_png(rgba, os.path.join(out_dir, "cutout.png"), compress=1),
        "mask": imageio.save_png(a8, os.path.join(out_dir, "mask.png"), compress=1),
    }
    thumb = _thumb(rgba, 320)
    paths["thumb"] = imageio.save_jpeg(thumb, os.path.join(out_dir, "thumb.jpg"), 85)
    timings["save"] = time.perf_counter() - t
    timings["total"] = time.perf_counter() - t0
    ctx.progress("done", 100)

    return {
        "paths": paths,
        "original": {"width": W, "height": H},
        "work": {"width": ww, "height": wh},
        "roi": {"x": x0, "y": y0, "w": rw, "h": rh, "scale": scale},
        "face": _face_json(wface),
        "faces": len(faces),
        "warnings": warnings,
        "model": used_model,
        "plan": {"quality": quality, "hairPass": zoomed, "flip": bool(flip_avg and used_model != "classic"),
                 "matte": bool(matte_info and matte_info.get("used"))},
        "hairPass": zoomed,
        "matte": matte_info,
        "workHead": round(wface["chinY"] - wface["crownY"]) if wface is not None else None,
        "providers": providers,
        "timings": {k: round(v * 1000) for k, v in timings.items()},
    }


def _fine_hair(work: np.ndarray, alpha: np.ndarray, wface: Dict[str, Any], model: Dict[str, Any], p: Dict[str, Any],
               ctx: Context, timings: Dict[str, float]):
    """Run the fine-hair matting stage. Any problem keeps ``alpha`` as it was and says why (the photo is never lost
    because of this optional stage). Returns (alpha, info for the result)."""
    key = str(model.get("path"))
    if adaptive.GOVERNOR.matte_blocked(key):
        return alpha, {"used": False, "reason": "it ran out of memory earlier in this session"}
    t = time.perf_counter()
    try:
        wall = matting.background_check(work, wface)
        if wall["checked"] and not wall["plain"]:
            # said once per session (a batch of photos on one busy wall would repeat it); every photo keeps it in its result
            _log_once(ctx, "Fine-hair matting skipped: the background is not a plain wall (it is used on plain walls only)", "info")
            return alpha, {"used": False, "reason": "the background is not a plain wall"}
        t_load = time.perf_counter()
        matter = matte.get_matter(model["path"], model.get("kind", "vitmatte"), p.get("device", "auto"), p.get("threads"))
        timings["modelLoad"] = timings.get("modelLoad", 0.0) + (time.perf_counter() - t_load)
        out, info = matte.refine_hair(work, alpha, wface, matter)
        return out, {"used": True, "model": model.get("id"), "providers": matter.providers, **info}
    except Cancelled:
        raise
    except matte.Rejected as exc:
        ctx.log(f"Fine-hair matting skipped: {exc}", "warn")
        return alpha, {"used": False, "reason": str(exc)}
    except Exception as exc:  # noqa: BLE001
        if runtime.is_oom(exc):
            adaptive.GOVERNOR.block_matte(key)
            ctx.log("Fine-hair matting ran out of memory and is off until the app restarts", "warn")
            return alpha, {"used": False, "reason": "out of memory"}
        ctx.log(f"Fine-hair matting skipped ({exc})", "warn")
        return alpha, {"used": False, "reason": str(exc)}
    finally:
        timings["matte"] = time.perf_counter() - t


def refine_mask(p: Dict[str, Any], ctx: Context) -> Dict[str, Any]:
    """Re-run edge decontamination after the operator touched up the mask with
    the Erase / Restore brush in the editor."""
    work = imageio.load_rgb(p["work"])
    a = imageio.load_gray(p["mask"]).astype(np.float32) / 255.0
    if a.shape != work.shape[:2]:
        a = cv2.resize(a, (work.shape[1], work.shape[0]), interpolation=cv2.INTER_LINEAR)
    rgb_f = work.astype(np.float32) / 255.0
    if p.get("snapEdges", True):
        # gentle guided filter only near edges so brush strokes follow hair/cloth edges
        q = np.clip(matting.fast_guided_filter_color(rgb_f, a, max(2, min(a.shape) // 300), 1e-4,
                                                     max(1, min(a.shape) // 900)), 0, 1)
        edge = cv2.dilate(((a > 0.02) & (a < 0.98)).astype(np.uint8), np.ones((5, 5), np.uint8)).astype(bool)
        a = np.where(edge, q, a).astype(np.float32)
    ctx.check()
    fg = matting.estimate_foreground(rgb_f, a)
    a8 = (a * 255 + 0.5).astype(np.uint8)
    rgba = np.dstack([(fg * 255 + 0.5).astype(np.uint8), a8])
    out_dir = p.get("outDir") or os.path.dirname(p["mask"])
    paths = {
        "cutout": imageio.save_png(rgba, os.path.join(out_dir, "cutout.png"), compress=1),
        "mask": imageio.save_png(a8, os.path.join(out_dir, "mask.png"), compress=1),
        "thumb": imageio.save_jpeg(_thumb(rgba, 320), os.path.join(out_dir, "thumb.jpg"), 85),
    }
    return {"paths": paths}


def _thumb(rgba: np.ndarray, size: int) -> np.ndarray:
    h, w = rgba.shape[:2]
    s = size / max(h, w)
    small = cv2.resize(rgba, (max(1, int(w * s)), max(1, int(h * s))), interpolation=cv2.INTER_AREA).astype(np.float32)
    a = small[..., 3:4] / 255.0
    bg = np.full_like(small[..., :3], 255.0)
    return (small[..., :3] * a + bg * (1 - a)).astype(np.uint8)


def _face_json(f: Optional[Dict[str, Any]]):
    if f is None:
        return None
    return {
        "box": [round(v, 2) for v in f["box"]],
        "score": round(f["score"], 3),
        "landmarks": {k: [round(v[0], 2), round(v[1], 2)] for k, v in f["landmarks"].items()},
        "eyeY": round(f["eyeY"], 2),
        "cx": round(f["cx"], 2),
        "mouthY": round(f["mouthY"], 2),
        "chinY": round(f["chinY"], 2),
        "crownY": round(f["crownY"], 2),
        "crownSource": f.get("crownSource"),
        "roll": round(f["roll"], 2),
        "detector": f.get("detector"),
    }


def require(p: Dict[str, Any], *keys: str) -> None:
    missing = [k for k in keys if k not in p]
    if missing:
        raise RpcError(-32602, f"Missing params: {', '.join(missing)}")
