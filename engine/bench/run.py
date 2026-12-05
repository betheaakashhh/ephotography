"""Score pipeline variants on synthetic scenes.   cd engine && python -m bench.run [--json file]"""
from __future__ import annotations

import argparse
import json
import sys
import time
from typing import Callable, Dict

import numpy as np

from ephoto_engine import matting, pipeline

from . import metrics, synth
from .fakenet import FakeNet

BGS = ("plain", "textured", "dark")
# the same options the app sends by default (shared/settings-schema.js)
APP_REFINE = {"hardness": 0.45, "fillHoles": True, "removeIslands": True}


def _hair_opts(sc):
    """What pipeline.process_photo adds when a face is known."""
    return {"headPx": sc.face["chinY"] - sc.face["crownY"], "hairZone": pipeline.hair_zone(sc.face)}


def variants() -> Dict[str, Callable]:
    def raw(sc, coarse, net):
        return coarse

    def refine(opts, hair=False):
        def fn(sc, coarse, net):
            rgb_f = sc.rgb.astype(np.float32) / 255.0
            o = dict(opts)
            if hair:
                o.update(_hair_opts(sc))
            return matting.refine_alpha(rgb_f, coarse, o, seed_box=sc.face["box"])
        return fn

    def with_zoom(fn):
        """Second network pass on the head crop, merged like process_photo does."""
        def inner(sc, coarse, net):
            zb = pipeline.zoom_box(sc.face, sc.rgb.shape)
            cw, ch = zb[2] - zb[0], zb[3] - zb[1]
            net.locate = lambda shape: (zb[0], zb[1]) if shape == (ch, cw) else (_ for _ in ()).throw(ValueError(shape))
            zoom = net.predict(sc.rgb[zb[1]:zb[3], zb[0]:zb[2]])
            head = sc.face["chinY"] - sc.face["crownY"]
            return fn(sc, pipeline.merge_zoom(coarse, zoom, zb, int(0.25 * head)), net)
        return inner

    return {
        "raw_net": raw,
        "legacy": refine({**APP_REFINE, "hairKeep": False}),   # the pipeline before this upgrade
        "hair-keep": refine(APP_REFINE, hair=True),            # new refinement defaults
        "hair-keep + zoom": with_zoom(refine(APP_REFINE, hair=True)),  # + second pass on the head
    }


def run(head: int, seeds, bgs, only=None, size=1024) -> dict:
    vs = variants()
    if only:
        vs = {k: vs[k] for k in only}
    rows: Dict[str, list] = {k: [] for k in vs}
    times: Dict[str, list] = {k: [] for k in vs}
    for seed in seeds:
        for bg in bgs:
            sc = synth.make_scene(head, seed, bg)
            net = FakeNet(sc.alpha, size=size, seed=seed)
            coarse = net.predict(sc.rgb)
            for name, fn in vs.items():
                t = time.perf_counter()
                a = fn(sc, coarse, net)
                times[name].append(time.perf_counter() - t)
                m = metrics.evaluate(a, sc.alpha, sc.strands, sc.solid)
                m["bg"] = bg
                rows[name].append(m)
    out = {"head": head, "scenes": len(seeds) * len(bgs), "net_size": size, "variants": {}}
    for name, rs in rows.items():
        keys = ("mae_band", "grad_err", "strand_recall", "haze")
        avg = {k: float(np.nanmean([r[k] for r in rs])) for k in keys}
        avg["ms"] = float(np.mean(times[name]) * 1000)
        avg["by_bg"] = {bg: {k: float(np.nanmean([r[k] for r in rs if r["bg"] == bg])) for k in keys} for bg in bgs}
        out["variants"][name] = avg
    return out


def table(res: dict) -> str:
    lines = [f"head {res['head']} px, {res['scenes']} scenes, simulated network input {res['net_size']}x{res['net_size']}",
             f"{'variant':<22}{'edge MAE':>10}{'grad err':>10}{'strand recall':>15}{'haze':>8}{'ms':>8}",
             f"{'':<22}{'(lower)':>10}{'(lower)':>10}{'(higher)':>15}{'(lower)':>8}"]
    for name, m in res["variants"].items():
        lines.append(f"{name:<22}{m['mae_band']:>10.1f}{m['grad_err']:>10.1f}{m['strand_recall']:>15.3f}{m['haze']:>8.2f}{m['ms']:>8.0f}")
    return "\n".join(lines)


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--head", type=int, default=700, help="head height in px of the synthetic photo")
    ap.add_argument("--seeds", type=int, default=2)
    ap.add_argument("--bgs", default=",".join(BGS))
    ap.add_argument("--only", default="", help="comma separated variant names")
    ap.add_argument("--net", type=int, default=1024, help="simulated network input size")
    ap.add_argument("--json", default="")
    a = ap.parse_args(argv)
    res = run(a.head, range(a.seeds), a.bgs.split(","), [s for s in a.only.split(",") if s] or None, a.net)
    print(table(res))
    if a.json:
        with open(a.json, "w") as f:
            json.dump(res, f, indent=2)
    return 0


if __name__ == "__main__":
    sys.exit(main())
