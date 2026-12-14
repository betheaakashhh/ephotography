"""Real-photo check: run your own photos through the pipeline at several settings, then LOOK at the result.

There is no ground truth for real photos, so this tool does not give a quality score. It gives you
  * time per photo and the peak memory of each setting (measured in a fresh process per setting),
  * three simple measurements of the cut-out (see below) to compare settings on the same photos,
  * one contact sheet per photo: every setting side by side, on white and on grey, cropped to the head.
Judge the hair on the sheets at 100% zoom; use the numbers to decide what a PC can afford.

  cd engine
  .venv\\Scripts\\python -m bench.real --photos D:\\samples --model "%APPDATA%\\ePhotography Studio\\models\\BiRefNet-portrait-epoch_150.onnx"
  .venv\\Scripts\\python -m bench.real --photos D:\\samples --model ... --variants fast,balanced,max --limit 20
  .venv\\Scripts\\python -m bench.real --photos D:\\samples --model ... --matte-model "%APPDATA%\\ePhotography Studio\\models\\vitmatte-small.onnx" --variants max,max+matting
  .venv\\Scripts\\python -m bench.real --memory        # memory of the cleanup stage, no photos or model needed
  .venv\\Scripts\\python -m bench.real --selftest      # the whole flow on 2 drawn photos with a stand-in network

Settings (--variants, comma separated): fast, balanced, balanced-nokeep (Keep fine hair off), balanced+hair
(extra hair pass), max (hair pass and mirrored averaging), max+matting (max, then the fine-hair matting add-on:
needs --matte-model). Default: all of them, max+matting only when --matte-model is given.

Measurements, per photo and setting (all from the finished mask, no truth needed):
  faint hair  - how much faint opacity (0.02-0.5) there is around the head, per head area: more = more strands kept
  edge band   - share of the head crop that is half-transparent: high = soft or hazy outline
  haze        - mean opacity along the top and sides of the picture where the subject is not: should be ~0
Results go to bench/results/real-<time>/ (report.md, report.csv, sheet-<photo>.jpg, one folder per setting).
Your photos are only read; nothing leaves your PC.
"""
from __future__ import annotations

import argparse
import csv
import json
import os
import statistics
import subprocess
import sys
import tempfile
import time
from typing import Any, Dict, List, Optional
from unittest import mock

import cv2
import numpy as np

ENGINE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

VARIANTS: Dict[str, Dict[str, Any]] = {
    "fast": {"quality": "fast"},
    "balanced": {"quality": "balanced"},
    "balanced-nokeep": {"quality": "balanced", "refine": {"hairKeep": False}},
    "balanced+hair": {"quality": "balanced", "hairPass": True},
    "max": {"quality": "max"},
    "max+matting": {"quality": "max", "matting": True},  # "matting" is this tool's own key, see worker()
}


# ------------------------------------------------------------------ fake mode
class _FakeSeg:
    """Stand-in network for --selftest and --memory (a drawn scene's true matte, or a plain blob)."""

    providers = ["FakeExecutionProvider"]

    def __init__(self, params: Dict[str, Any]):
        from bench import synth
        from bench.fakenet import FakeNet

        self.params = params
        self.net = None
        if "seed" in params:
            sc = synth.make_scene(params["head"], params["seed"], params["bg"])
            self.net = FakeNet(sc.alpha, seed=0, locate=self._locate)
            self.scene = sc

    def _locate(self, shape):
        from ephoto_engine import pipeline

        zb = pipeline.zoom_box(_face_for_pipeline(self.scene.face), self.scene.rgb.shape)
        if shape == (zb[3] - zb[1], zb[2] - zb[0]):
            return zb[0], zb[1]
        raise ValueError(shape)

    def predict(self, rgb: np.ndarray, flip: bool = False) -> np.ndarray:
        h, w = rgb.shape[:2]
        if self.net is not None:
            try:
                return self.net.predict(rgb)
            except ValueError:
                pass
        a = np.zeros((h, w), np.float32)
        cv2.ellipse(a, (w // 2, h // 2), (int(w * 0.38), int(h * 0.42)), 0, 0, 360, 1.0, -1)
        return cv2.GaussianBlur(a, (0, 0), 2.0)


class _FakeMatter:
    """Stand-in matting network: follows the trimap and gives a drawn scene's true opacity in the unknown band."""

    providers = ["FakeExecutionProvider"]

    def __init__(self, params: Dict[str, Any]):
        from bench import synth

        self.scene = synth.make_scene(params["head"], params["seed"], params["bg"]) if "seed" in params else None

    def predict(self, rgb: np.ndarray, trimap: np.ndarray) -> np.ndarray:
        from ephoto_engine import matte

        unknown = 0.5
        if self.scene is not None:
            x0, y0, x1, y1 = matte.crop_box(_face_for_pipeline(self.scene.face), self.scene.alpha.shape)
            unknown = cv2.resize(self.scene.alpha[y0:y1, x0:x1], (trimap.shape[1], trimap.shape[0]), interpolation=cv2.INTER_AREA)
        return np.where(trimap == 255, 1.0, np.where(trimap == 0, 0.0, unknown)).astype(np.float32)


def _face_for_pipeline(f: Dict[str, Any]) -> Dict[str, Any]:
    return {**f, "score": 0.99, "roll": 0.0, "detector": "fake", "crownSource": "estimate",
            "landmarks": {"rightEye": (f["cx"] - 40, f["eyeY"]), "leftEye": (f["cx"] + 40, f["eyeY"]),
                          "nose": (f["cx"], f["eyeY"] + 60), "mouthRight": (f["cx"] - 30, f["mouthY"]),
                          "mouthLeft": (f["cx"] + 30, f["mouthY"])}}


# --------------------------------------------------------------- measurements
def measure(mask_path: str, face: Optional[Dict[str, Any]]) -> Dict[str, Any]:
    from ephoto_engine import imageio, pipeline

    a = imageio.load_gray(mask_path).astype(np.float32) / 255.0
    h, w = a.shape
    out: Dict[str, Any] = {"faintHair": None, "edgeBand": None, "haze": None, "zone": None}
    ring = np.zeros((h, w), bool)
    ring[: int(h * 0.03), :] = True
    ring[: int(h * 0.6), : int(w * 0.03)] = True
    ring[: int(h * 0.6), int(w * 0.97):] = True
    out["haze"] = round(float(a[ring].mean()) * 1000, 2)
    if face:
        head = max(1.0, face["chinY"] - face["crownY"])
        x0, y0, x1, y1 = (int(max(0, v)) for v in pipeline.hair_zone(face))
        x1, y1 = min(w, x1), min(h, y1)
        crop = a[y0:y1, x0:x1]
        if crop.size:
            out["zone"] = [x0, y0, x1, y1]
            out["faintHair"] = round(float(((crop >= 0.02) & (crop < 0.5)).sum()) / (head * head) * 1000, 1)
            out["edgeBand"] = round(float(((crop > 0.05) & (crop < 0.95)).mean()) * 100, 2)
    return out


# --------------------------------------------------------------------- worker
def worker(args: argparse.Namespace) -> int:
    """One setting, all photos, in this fresh process: so the peak memory belongs to that setting alone."""
    sys.path.insert(0, ENGINE_DIR)
    from ephoto_engine import hardware, matte, pipeline

    photos = json.load(open(args.photos_json, encoding="utf-8"))
    params = dict(VARIANTS[args.variant], framing="portrait", device=args.device)
    use_matting = bool(params.pop("matting", False))  # only the fine-hair setting asks for the add-on
    if args.model and args.model != "fake":
        params["model"] = {"id": os.path.basename(args.model), "path": args.model, "kind": args.kind}
    if use_matting and args.matte_model and args.matte_model != "fake":
        params["matte"] = {"id": os.path.basename(args.matte_model), "path": args.matte_model, "kind": "vitmatte"}
    out_f = open(args.result_jsonl, "a", encoding="utf-8")
    ctx = mock.Mock()
    ctx.progress = lambda *a, **k: None
    ctx.check = lambda: None
    ctx.log = lambda *a, **k: None
    for src in photos:
        rec: Dict[str, Any] = {"photo": os.path.basename(src), "variant": args.variant}
        out_dir = os.path.join(args.out, args.variant, os.path.splitext(os.path.basename(src))[0])
        t = time.perf_counter()
        try:
            call = dict(params, input=src, outDir=out_dir)
            if args.model == "fake":
                side = json.load(open(src + ".fake.json", encoding="utf-8"))
                seg = _FakeSeg(side)
                call["model"] = {"id": "fake", "path": src, "kind": "birefnet"}  # path must exist: the photo itself
                if use_matting:
                    call["matte"] = {"id": "fake-matte", "path": src, "kind": "vitmatte"}
                with mock.patch.object(pipeline.facemod, "detect_faces", return_value=[_face_for_pipeline(side["face"])]), \
                        mock.patch.object(pipeline, "get_segmenter", return_value=seg), \
                        mock.patch.object(matte, "get_matter", return_value=_FakeMatter(side)):
                    res = pipeline.process_photo(call, ctx)
            else:
                res = pipeline.process_photo(call, ctx)
            rec.update(ok=True, seconds=round(time.perf_counter() - t, 2), model=res["model"], plan=res.get("plan"),
                       matte=res.get("matte"), faces=res["faces"], hairPass=res["hairPass"], warnings=[w["code"] for w in res["warnings"]],
                       timings=res["timings"], **measure(res["paths"]["mask"], res.get("face")))
        except Exception as exc:  # noqa: BLE001
            rec.update(ok=False, seconds=round(time.perf_counter() - t, 2), error=f"{type(exc).__name__}: {exc}")
        out_f.write(json.dumps(rec) + "\n")
        out_f.flush()
    out_f.write(json.dumps({"variant": args.variant, "peakGiB": hardware.peak_rss_gib(), "_peak": True}) + "\n")
    out_f.close()
    return 0


# --------------------------------------------------------------------- parent
def list_photos(folder: str, limit: int) -> List[str]:
    sys.path.insert(0, ENGINE_DIR)
    from ephoto_engine import imageio

    files = sorted(os.path.join(folder, f) for f in os.listdir(folder)
                   if os.path.splitext(f)[1].lower() in imageio.SUPPORTED_EXT)
    return files[:limit] if limit else files


def run_variants(photos: List[str], variants: List[str], model: str, kind: str, device: str, out: str,
                 matte_model: str = "") -> List[Dict[str, Any]]:
    os.makedirs(out, exist_ok=True)
    pj = os.path.join(out, "photos.json")
    json.dump(photos, open(pj, "w", encoding="utf-8"))
    records: List[Dict[str, Any]] = []
    for v in variants:
        jl = os.path.join(out, f"raw-{v}.jsonl")
        if os.path.exists(jl):
            os.remove(jl)
        print(f"== {v}: {len(photos)} photo(s)", flush=True)
        cmd = [sys.executable, "-m", "bench.real", "--worker", "--variant", v, "--photos-json", pj, "--out", out,
               "--result-jsonl", jl, "--model", model, "--kind", kind, "--device", device]
        if matte_model:
            cmd += ["--matte-model", matte_model]
        r = subprocess.run(cmd, cwd=ENGINE_DIR)
        if r.returncode != 0:
            print(f"   worker for {v} stopped with code {r.returncode} (out of memory?) - results so far are kept", flush=True)
        if os.path.exists(jl):
            for line in open(jl, encoding="utf-8"):
                if line.strip():
                    records.append(json.loads(line))
    return records


def summarize(records: List[Dict[str, Any]], variants: List[str]) -> str:
    rows = ["| setting | photos ok | failed | median s | slowest s | peak memory GB | hair pass | classic fallback |",
            "|---|---|---|---|---|---|---|---|"]
    for v in variants:
        rs = [r for r in records if r.get("variant") == v and "photo" in r]
        ok = [r for r in rs if r.get("ok")]
        peak = next((r["peakGiB"] for r in records if r.get("_peak") and r["variant"] == v), None)
        secs = [r["seconds"] for r in ok]
        rows.append(f"| {v} | {len(ok)} | {len(rs) - len(ok)} | {statistics.median(secs):.1f} | {max(secs):.1f} | "
                    f"{'?' if peak is None else f'{peak:.2f}'} | {sum(1 for r in ok if r['hairPass'])} | "
                    f"{sum(1 for r in ok if r['model'] == 'classic')} |" if secs else
                    f"| {v} | 0 | {len(rs)} | - | - | {'?' if peak is None else f'{peak:.2f}'} | - | - |")
    return "\n".join(rows)


def _matte_text(m: Optional[Dict[str, Any]]) -> str:
    """'used', 'skipped: <why>' or '' for a setting that does not use the fine-hair add-on."""
    if not m:
        return ""
    return "used" if m.get("used") else f"skipped: {m.get('reason')}"


def write_reports(records: List[Dict[str, Any]], variants: List[str], photos: List[str], out: str) -> None:
    photo_names = [os.path.basename(p) for p in photos]
    with open(os.path.join(out, "report.csv"), "w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        w.writerow(["photo", "setting", "ok", "seconds", "model", "quality", "hairPass", "flip", "fineHairMatting", "faintHair", "edgeBand", "haze", "warnings", "error"])
        for r in records:
            if "photo" not in r:
                continue
            plan = r.get("plan") or {}
            w.writerow([r["photo"], r["variant"], r.get("ok"), r.get("seconds"), r.get("model"), plan.get("quality"),
                        r.get("hairPass"), plan.get("flip"), _matte_text(r.get("matte")), r.get("faintHair"), r.get("edgeBand"), r.get("haze"),
                        ";".join(r.get("warnings") or []), r.get("error", "")])
    lines = ["# Real-photo check", "", f"{len(photos)} photo(s), settings: {', '.join(variants)}.", "",
             "## Time and memory", "", summarize(records, variants), "",
             "Peak memory is the highest the process used for that setting alone, including the AI model. "
             "Seconds are per photo, after the model was loaded.", "",
             "## Per photo (faint hair / edge band % / haze)", "",
             "| photo | " + " | ".join(variants) + " |", "|---|" + "---|" * len(variants)]
    for name in photo_names:
        cells = []
        for v in variants:
            r = next((x for x in records if x.get("photo") == name and x.get("variant") == v), None)
            if r is None:
                cells.append("-")
            elif not r.get("ok"):
                cells.append(f"FAILED: {r['error'][:60]}")
            else:
                cells.append(f"{r.get('faintHair')} / {r.get('edgeBand')} / {r.get('haze')}")
        lines.append(f"| {name} | " + " | ".join(cells) + " |")
    fine = [r for r in records if r.get("variant") == "max+matting" and "photo" in r]
    if fine:
        lines += ["", "## Fine-hair matting (max+matting)", "", "| photo | result |", "|---|---|"]
        for r in fine:
            lines.append(f"| {r['photo']} | {_matte_text(r.get('matte')) if r.get('ok') else 'FAILED'} |")
        lines += ["", "*skipped* means the add-on was not used for that photo and the cut-out is the same as in `max`; the reason says why "
                  "(for example a background that is not a plain wall, or an answer that did not agree with the trimap)."]
    lines += ["", "More faint hair with the same haze means more strands were kept. A setting that keeps more hair "
              "but has more haze may be adding a grey fringe: check the sheet on white. Open `sheet-<photo>.jpg`: "
              "the hair zone at full size (scaled down only above 900 px), top row on white, bottom row on grey, "
              "one column per setting.", ""]
    open(os.path.join(out, "report.md"), "w", encoding="utf-8").write("\n".join(lines))


def contact_sheet(name: str, records: List[Dict[str, Any]], variants: List[str], out: str, cell: int = 900) -> Optional[str]:
    """One picture per photo: a column per setting, the hair zone on white (top) and on grey (bottom).
    Pixels are shown 1:1 unless the zone is taller than ``cell`` px, then it is scaled down to that."""
    from ephoto_engine import imageio

    cols = []
    for v in variants:
        r = next((x for x in records if x.get("photo") == name and x.get("variant") == v and x.get("ok")), None)
        if r is None:
            continue
        path = os.path.join(out, v, os.path.splitext(name)[0], "cutout.png")
        im = cv2.imread(path, cv2.IMREAD_UNCHANGED)
        if im is None or im.ndim != 3 or im.shape[2] != 4:
            continue
        rgba = cv2.cvtColor(im, cv2.COLOR_BGRA2RGBA)
        h, w = rgba.shape[:2]
        x0, y0, x1, y1 = (r.get("zone") or [0, 0, w, h])
        crop = rgba[max(0, y0):min(h, y1), max(0, x0):min(w, x1)].astype(np.float32)
        s = min(1.0, cell / max(crop.shape[:2]))
        if s < 1:
            crop = cv2.resize(crop, (max(1, int(crop.shape[1] * s)), max(1, int(crop.shape[0] * s))), interpolation=cv2.INTER_AREA)
        a = crop[..., 3:4] / 255.0
        cols.append((v, np.vstack([(crop[..., :3] * a + bg * (1 - a)).astype(np.uint8) for bg in (255.0, 128.0)])))
    if not cols:
        return None
    hmax = max(c.shape[0] for _, c in cols)
    padded = []
    for v, c in cols:
        canvas = np.full((hmax + 24, c.shape[1], 3), 40, np.uint8)
        canvas[24:24 + c.shape[0]] = c
        cv2.putText(canvas, v, (6, 17), cv2.FONT_HERSHEY_SIMPLEX, 0.5, (235, 235, 235), 1, cv2.LINE_AA)
        padded.append(canvas)
    path = os.path.join(out, f"sheet-{os.path.splitext(name)[0]}.jpg")
    imageio.save_jpeg(np.hstack(padded), path, 92)
    return path


def memory_run(out: str) -> int:
    """Peak memory of the cleanup stage per working resolution, on a drawn 22 MP head-and-shoulders photo."""
    sys.path.insert(0, ENGINE_DIR)
    from bench import synth
    from ephoto_engine import imageio

    os.makedirs(out, exist_ok=True)
    sc = synth.make_scene(500, 0, "plain")
    k = 3
    big = cv2.resize(sc.rgb, None, fx=k, fy=k, interpolation=cv2.INTER_CUBIC)
    path = os.path.join(out, "big-photo.png")
    imageio.save_png(big, path)
    face = {kk: (vv * k if isinstance(vv, (int, float)) else vv) for kk, vv in sc.face.items() if kk != "box"}
    face["box"] = [v * k for v in sc.face["box"]]
    json.dump({"const": True, "face": face}, open(path + ".fake.json", "w", encoding="utf-8"))
    print(f"photo: {big.shape[1]}x{big.shape[0]} ({big.shape[0] * big.shape[1] / 1e6:.0f} MP), head ~{(face['chinY'] - face['crownY']):.0f} px")
    recs = run_variants([path], ["fast", "balanced", "max"], "fake", "birefnet", "cpu", out)
    print("\n" + summarize(recs, ["fast", "balanced", "max"]))
    print("\n'peak memory' includes Python, OpenCV and the 22 MP photo itself, not the AI model.")
    return 0


def selftest() -> int:
    sys.path.insert(0, ENGINE_DIR)
    from bench import synth
    from ephoto_engine import imageio

    tmp = tempfile.mkdtemp()
    photos = []
    for seed, bg in ((1, "plain"), (2, "textured")):
        sc = synth.make_scene(220, seed, bg)
        p = os.path.join(tmp, f"scene-{seed}-{bg}.png")
        imageio.save_png(sc.rgb, p)
        json.dump({"head": 220, "seed": seed, "bg": bg, "face": {k: v for k, v in sc.face.items()}}, open(p + ".fake.json", "w", encoding="utf-8"))
        photos.append(p)
    out = os.path.join(tmp, "out")
    variants = ["fast", "balanced-nokeep", "max", "max+matting"]
    recs = run_variants(photos, variants, "fake", "birefnet", "cpu", out, "fake")
    ok = [r for r in recs if r.get("ok")]
    # the plain scene must have used the add-on, the busy one must have said why not
    fine = {r["photo"]: r.get("matte") for r in recs if r.get("variant") == "max+matting" and r.get("ok")}
    print("fine-hair matting:", {k: (v or {}).get("used", (v or {}).get("reason")) for k, v in fine.items()})
    matting_ok = any((v or {}).get("used") for v in fine.values()) and all(r.get("matte") is None for r in recs if r.get("variant") == "max" and r.get("ok"))
    write_reports(recs, variants, photos, out)
    sheets = [contact_sheet(os.path.basename(p), recs, variants, out) for p in photos]
    print(summarize(recs, variants))
    good = len(ok) == len(photos) * len(variants) and all(sheets) and matting_ok and os.path.exists(os.path.join(out, "report.md"))
    print("selftest:", "ok" if good else "FAILED", "-", out)
    return 0 if good else 1


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--photos", help="folder with your photos")
    ap.add_argument("--model", help="path to the ONNX model file")
    ap.add_argument("--kind", default="birefnet", choices=["birefnet", "isnet", "u2net", "modnet"])
    ap.add_argument("--matte-model", help="path to the fine-hair add-on (vitmatte-small.onnx) for the max+matting setting")
    ap.add_argument("--device", default="auto", choices=["auto", "gpu", "cpu"])
    ap.add_argument("--variants", default=",".join(VARIANTS))
    ap.add_argument("--limit", type=int, default=0, help="only the first N photos")
    ap.add_argument("--out", help="result folder (default: bench/results/real-<time>)")
    ap.add_argument("--memory", action="store_true", help="measure memory of the cleanup stage on a drawn 22 MP photo")
    ap.add_argument("--selftest", action="store_true")
    ap.add_argument("--worker", action="store_true", help=argparse.SUPPRESS)
    ap.add_argument("--variant", help=argparse.SUPPRESS)
    ap.add_argument("--photos-json", help=argparse.SUPPRESS)
    ap.add_argument("--result-jsonl", help=argparse.SUPPRESS)
    args = ap.parse_args()
    if args.worker:
        return worker(args)
    if args.selftest:
        return selftest()
    stamp = time.strftime("%Y%m%d-%H%M%S")
    out = args.out or os.path.join(ENGINE_DIR, "bench", "results", f"real-{stamp}")
    if args.memory:
        return memory_run(out)
    if not args.photos or not os.path.isdir(args.photos):
        ap.error("--photos needs a folder with photos (or use --memory / --selftest)")
    if not args.model or not os.path.exists(args.model):
        ap.error("--model needs the path to a model file, e.g. BiRefNet-portrait-epoch_150.onnx")
    if args.matte_model and not os.path.exists(args.matte_model):
        ap.error("--matte-model does not exist; download the add-on in AI Models first")
    variants = [v.strip() for v in args.variants.split(",") if v.strip()]
    bad = [v for v in variants if v not in VARIANTS]
    if bad:
        ap.error(f"unknown setting {bad}; choose from {', '.join(VARIANTS)}")
    if "max+matting" in variants and not args.matte_model:
        variants.remove("max+matting") if args.variants == ap.get_default("variants") else ap.error("max+matting needs --matte-model")
    photos = list_photos(args.photos, args.limit)
    if not photos:
        ap.error("no photos found in that folder")
    recs = run_variants(photos, variants, args.model, args.kind, args.device, out, args.matte_model or "")
    write_reports(recs, variants, photos, out)
    for p in photos:
        contact_sheet(os.path.basename(p), recs, variants, out)
    print("\n" + summarize(recs, variants))
    print(f"\nReport and contact sheets: {out}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
