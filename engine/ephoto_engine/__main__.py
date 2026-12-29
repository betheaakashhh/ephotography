"""ePhotography compute engine.

Run:   python -m ephoto_engine            (stdio JSON-RPC, spawned by the desktop app)
       python -m ephoto_engine --selftest  (quick sanity check, prints JSON)
"""
from __future__ import annotations

import json
import os
import sys

# stdout is the protocol channel - anything a library prints must go to stderr
_PROTOCOL_OUT = sys.stdout.buffer
sys.stdout = sys.stderr

from . import __version__  # noqa: E402
from . import compose as composemod  # noqa: E402
from . import face as facemod  # noqa: E402
from . import adaptive, colour, colour_test, develop, enhance, hardware, imageio, pipeline, render, runtime  # noqa: E402
from .rpc import INVALID_PARAMS as INVALID_PARAMS_CODE  # noqa: E402
from .rpc import Context, RpcError, Server  # noqa: E402

server = Server(out=_PROTOCOL_OUT)

# tell the app when a model had to move from GPU to CPU (it remembers this across restarts)
runtime.on_gpu_fallback = lambda path, reason: server.notify("$/gpuFallback", {"path": path, "reason": reason})


@server.method("engine.ping")
def ping(p, ctx: Context):
    return {"pong": True, "version": __version__}


@server.method("engine.info")
def info(p, ctx: Context):
    hw = hardware.probe()
    hw["summary"] = hardware.describe(hw)  # one line for the Output log
    return {
        "version": __version__,
        "system": runtime.system_info(),
        "hardware": hw,
        "faceModel": os.path.exists(facemod.DEFAULT_YUNET),
        "heif": imageio.HEIF,
        "formats": sorted(imageio.SUPPORTED_EXT),
        "colour": {"lcms": colour.available()},
    }


@server.method("engine.configure", heavy=True)
def configure(p, ctx: Context):
    """Runtime options from the app. gpuBlocked: model paths that must run on CPU.
    gpuAdapter: which graphics card DirectML uses ("auto" or an adapter number).
    resetAdaptive: forget the steps photos were lowered to (see adaptive.py)."""
    from . import matte, segment

    if p.get("resetAdaptive"):
        adaptive.GOVERNOR.reset()

    changed = False
    if "gpuBlocked" in p:
        before = dict(runtime.GPU_BLOCKED)
        runtime.set_gpu_blocked(p.get("gpuBlocked") or [])
        changed = set(before) != set(runtime.GPU_BLOCKED)
    if "gpuAdapter" in p:
        adapter = runtime.parse_adapter(p.get("gpuAdapter"))
        if adapter != runtime.DML_DEVICE:
            runtime.DML_DEVICE = adapter
            changed = True
    if changed:  # models already loaded keep the card they were loaded on, so they are loaded again
        segment._segmenters.clear()
        matte._matters.clear()
        enhance._upscalers.clear()
        runtime.SESSIONS.clear()
    return {"gpuBlocked": sorted(runtime.GPU_BLOCKED), "gpuAdapter": runtime.DML_DEVICE}


@server.method("models.verify", heavy=True)
def models_verify(p, ctx: Context):
    """Load a downloaded model and run one tiny inference (integrity check + warm-up)."""
    from .matte import MATTE_KINDS, get_matter
    from .segment import get_segmenter

    pipeline.require(p, "path", "kind")
    # a matting model (fine-hair add-on) and an upscaling model (Enhance to 2K) are checked the same way as a segmentation model
    getter = get_matter if p["kind"] in MATTE_KINDS else enhance.get_upscaler if p["kind"] in enhance.UPSCALE_KINDS else get_segmenter
    seg = getter(p["path"], p["kind"], p.get("device", "auto"), p.get("threads"))
    import time

    t = time.perf_counter()
    seg.warmup()
    return {
        "ok": True,
        "providers": seg.providers,
        "warmupMs": round((time.perf_counter() - t) * 1000),
        "gpuFallback": seg.gpu_fallback,
    }


@server.method("engine.warmup", heavy=True)
def warmup(p, ctx: Context):
    if not p.get("path") or not os.path.exists(p["path"]):
        return {"ok": False, "reason": "model not installed"}
    return models_verify(p, ctx)


@server.method("engine.unload", heavy=True)
def unload(p, ctx: Context):
    from . import matte, segment

    segment._segmenters.clear()
    matte._matters.clear()
    enhance._upscalers.clear()
    runtime.SESSIONS.clear()
    return True


@server.method("photo.process", heavy=True)
def photo_process(p, ctx: Context):
    pipeline.require(p, "input", "outDir")
    return pipeline.process_photo(p, ctx)


@server.method("photo.refineMask", heavy=True)
def photo_refine(p, ctx: Context):
    pipeline.require(p, "work", "mask")
    return pipeline.refine_mask(p, ctx)


@server.method("photo.compose")
def photo_compose(p, ctx: Context):
    pipeline.require(p, "crop", "out")
    return composemod.compose(p)


@server.method("photo.exportDigital")
def photo_digital(p, ctx: Context):
    pipeline.require(p, "input", "out", "widthPx", "heightPx")
    return composemod.export_digital(p)


@server.method("image.inspect")
def image_inspect(p, ctx: Context):
    """Fast import step: dimensions + content hash + small thumbnail."""
    pipeline.require(p, "input")
    out = {"hash": pipeline.file_hash(p["input"])}
    if p.get("thumb"):
        import cv2

        rgb = imageio.load_rgb(p["input"])
        h, w = rgb.shape[:2]
        s = int(p.get("size", 320)) / max(h, w)
        small = cv2.resize(rgb, (max(1, int(w * s)), max(1, int(h * s))), interpolation=cv2.INTER_AREA)
        imageio.save_jpeg(small, p["thumb"], 85)
        out.update(width=w, height=h, thumb=p["thumb"])
    else:
        w, h = imageio.image_size(p["input"])
        out.update(width=w, height=h)
    return out


@server.method("develop.preview")
def develop_preview(p, ctx: Context):
    """Image editor proxy + retouch strokes (heal / clone / red-eye) applied to it."""
    pipeline.require(p, "input", "rawOut", "retouchedOut")
    return develop.preview(p, ctx)


@server.method("develop.render")
def develop_render(p, ctx: Context):
    """Full-size render of an image-editor edit (retouch, geometry, tone) into a JPEG."""
    pipeline.require(p, "input", "out", "M", "outW", "outH")
    return develop.render(p, ctx)


def _profile_error(exc: "colour.ProfileRejected") -> RpcError:
    return RpcError(INVALID_PARAMS_CODE, exc.message, {"code": exc.code})


@server.method("colour.inspect")
def colour_inspect(p, ctx: Context):
    """Check a printer profile file before the app keeps a copy of it."""
    pipeline.require(p, "path")
    try:
        return colour.inspect(p["path"])
    except colour.ProfileRejected as exc:
        raise _profile_error(exc)


@server.method("colour.softproof")
def colour_softproof(p, ctx: Context):
    """Draw an image the way the print will look (for an sRGB screen) into ``out`` (a JPEG)."""
    pipeline.require(p, "src", "out")
    import cv2

    rgb = imageio.load_rgb(p["src"])
    side = int(p.get("maxSide") or 0)
    h, w = rgb.shape[:2]
    if side and max(h, w) > side:
        s = side / max(h, w)
        rgb = cv2.resize(rgb, (max(1, round(w * s)), max(1, round(h * s))), interpolation=cv2.INTER_AREA)
    from PIL import Image

    try:
        proofed, info = colour.softproof(Image.fromarray(rgb, "RGB"), p.get("colour"), bool(p.get("simulatePaper")))
    except colour.ProfileRejected as exc:
        raise _profile_error(exc)
    import numpy as np

    imageio.save_jpeg(np.asarray(proofed), p["out"], 92)
    return {"out": p["out"], "width": proofed.width, "height": proofed.height, **info}


@server.method("colour.check")
def colour_check(p, ctx: Context):
    """The paper-white check for finished photos (read only)."""
    pipeline.require(p, "photos")
    try:
        return colour.check_photos(list(p["photos"]), p.get("colour"))
    except colour.ProfileRejected as exc:
        raise _profile_error(exc)


@server.method("colour.testsheet")
def colour_testsheet(p, ctx: Context):
    """The A/B colour test sheet: plain sRGB on the left, the current colour settings on the right."""
    pipeline.require(p, "paper", "outDir")
    try:
        return colour_test.render_test_sheet(p, ctx)
    except colour.ProfileRejected as exc:
        raise _profile_error(exc)
    except ValueError as exc:
        raise RpcError(INVALID_PARAMS_CODE, str(exc), {"code": "paper-too-small"})


def _enhance_error(exc: "enhance.Rejected") -> RpcError:
    return RpcError(INVALID_PARAMS_CODE, exc.message, {"code": exc.code})


@server.method("enhance.plan")
def enhance_plan(p, ctx: Context):
    """What a size would make of a picture (its size, the memory it needs) without running anything.
    Give ``input`` (a file) or ``width`` and ``height`` (a library photo that does not exist at that size yet)."""
    if not (p.get("width") and p.get("height")):
        pipeline.require(p, "input")
    try:
        return enhance.plan(p)
    except enhance.Rejected as exc:
        raise _enhance_error(exc)
    except ValueError as exc:
        raise RpcError(INVALID_PARAMS_CODE, str(exc), {"code": "bad-target"})


@server.method("enhance.run", heavy=True)
def enhance_run(p, ctx: Context):
    """Enlarge a picture with the upscaling model (Enhance to 2K)."""
    pipeline.require(p, "input", "output", "model")
    try:
        return enhance.run(p, ctx)
    except enhance.Rejected as exc:
        raise _enhance_error(exc)
    except ValueError as exc:
        raise RpcError(INVALID_PARAMS_CODE, str(exc), {"code": "bad-target"})


@server.method("enhance.preview", heavy=True)
def enhance_preview(p, ctx: Context):
    """A small before/after of one part of the picture, at the scale the result would have."""
    pipeline.require(p, "input", "outDir", "model")
    try:
        return enhance.preview(p, ctx)
    except enhance.Rejected as exc:
        raise _enhance_error(exc)


@server.method("sheet.render")
def sheet_render(p, ctx: Context):
    pipeline.require(p, "paper", "pages", "outDir")
    try:
        return render.render_sheet(p, ctx)
    except colour.ProfileRejected as exc:
        raise _profile_error(exc)


def _selftest() -> int:
    import numpy as np

    rgb = np.full((480, 360, 3), 200, np.uint8)
    faces = facemod.detect_faces(rgb)
    print(json.dumps({"version": __version__, "system": runtime.system_info(), "faces": len(faces),
                      "faceModel": os.path.exists(facemod.DEFAULT_YUNET)}), file=sys.stderr)
    return 0


def main() -> int:
    if "--selftest" in sys.argv:
        return _selftest()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
