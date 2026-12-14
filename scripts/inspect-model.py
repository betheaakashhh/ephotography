#!/usr/bin/env python
"""Look inside an ONNX model (a segmentation model, or the fine-hair matting add-on): shapes, which operators it uses, how long each takes on the CPU
and on the GPU provider, and how much memory the process needs. Needs only onnxruntime (and psutil if present).

    engine\\.venv\\Scripts\\python scripts\\inspect-model.py "C:\\Users\\<you>\\AppData\\Roaming\\ePhotography Studio\\models\\<model>.onnx"
    engine\\.venv\\Scripts\\python scripts\\inspect-model.py MODEL.onnx --size 1024 --providers cpu,dml --runs 3 --json report.json
    engine\\.venv\\Scripts\\python scripts\\inspect-model.py vitmatte-small.onnx --channels 4 --size 1024     (matting add-on: picture + trimap)

It answers: does this export contain operators that expand into huge tensors (GridSample, Gather chains), and does
the GPU provider really run them on the GPU or hand them back to the CPU? It cannot read graphics memory;
watch Task Manager > Performance > GPU > "Dedicated GPU memory" while it runs for that number.
"""
from __future__ import annotations

import argparse
import json
import os
import statistics
import sys
import threading
import time
from collections import defaultdict

import numpy as np
import onnxruntime as ort

try:
    import psutil
except ImportError:  # memory column is skipped
    psutil = None

PROVIDER_NAMES = {"cpu": "CPUExecutionProvider", "dml": "DmlExecutionProvider", "cuda": "CUDAExecutionProvider",
                  "coreml": "CoreMLExecutionProvider"}
# operators that matter for memory or for GPU support in segmentation exports
WATCH = {
    "GridSample": "sampling grid; deformable convolutions are often exported as chains of these (big tensors)",
    "DeformConv": "native deformable convolution (not supported by the DirectML provider)",
    "Gather": "indexing; long Gather chains are another way deformable convolutions are expanded",
    "GatherND": "indexing",
    "ScatterND": "scatter writes (often slow on GPU providers)",
    "Einsum": "may fall back to the CPU on some providers",
    "LayerNormalization": "attention models (Swin / DINO backbones)",
}
DTYPES = {"tensor(float)": np.float32, "tensor(float16)": np.float16, "tensor(double)": np.float64}


class PeakMemory:
    """Samples the process memory every 20 ms and remembers the highest value."""

    def __init__(self):
        self.peak = 0
        self._stop = threading.Event()
        self._t = None
        self.proc = psutil.Process() if psutil else None

    def __enter__(self):
        if self.proc:
            self.base = self.proc.memory_info().rss
            self.peak = self.base
            self._t = threading.Thread(target=self._run, daemon=True)
            self._t.start()
        return self

    def _run(self):
        while not self._stop.is_set():
            self.peak = max(self.peak, self.proc.memory_info().rss)
            time.sleep(0.02)

    def __exit__(self, *a):
        self._stop.set()
        if self._t:
            self._t.join()
            self.peak = max(self.peak, self.proc.memory_info().rss)

    @property
    def delta_mb(self):
        return round((self.peak - self.base) / 1048576) if self.proc else None


def describe_io(sess):
    def one(x):
        return {"name": x.name, "type": x.type, "shape": [d if isinstance(d, int) else str(d) for d in x.shape]}
    return [one(i) for i in sess.get_inputs()], [one(o) for o in sess.get_outputs()]


def make_input(sess, size, channels=3):
    i = sess.get_inputs()[0]
    shape = []
    for k, d in enumerate(i.shape):
        if isinstance(d, int) and d > 0:
            shape.append(d)
        else:  # dynamic: batch 1, channels 3, picture sides = --size
            shape.append(1 if k == 0 else channels if k == 1 else size)
    rng = np.random.default_rng(0)
    return i.name, rng.random(shape, dtype=np.float32).astype(DTYPES.get(i.type, np.float32)), shape


def parse_profile(path, runs_total):
    """Operators from onnxruntime's profile file: per op type count, ms per run, and where it ran."""
    with open(path) as f:
        events = json.load(f)
    agg = defaultdict(lambda: {"nodes": 0, "us": 0.0, "providers": defaultdict(float)})
    for e in events:
        if e.get("cat") != "Node" or not str(e.get("name", "")).endswith("_kernel_time"):
            continue
        a = e.get("args", {})
        op = a.get("op_name", "?")
        agg[op]["nodes"] += 1
        agg[op]["us"] += e.get("dur", 0)
        agg[op]["providers"][a.get("provider", "?")] += e.get("dur", 0)
    out = {}
    for op, v in agg.items():
        out[op] = {"nodes": round(v["nodes"] / runs_total), "ms_per_run": round(v["us"] / runs_total / 1000, 1),
                   "providers": {p: round(us / runs_total / 1000, 1) for p, us in v["providers"].items()}}
    return out


def inspect(model, provider_key, size, runs, channels=3):
    wanted = PROVIDER_NAMES[provider_key]
    res = {"provider": wanted}
    if wanted not in ort.get_available_providers():
        res["skipped"] = f"{wanted} is not available in this onnxruntime (available: {', '.join(ort.get_available_providers())})"
        return res
    so = ort.SessionOptions()
    so.enable_profiling = True
    so.enable_mem_pattern = False
    so.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
    so.profile_file_prefix = "ort-profile"  # written to the current folder, read, then deleted
    provs = [wanted] if wanted == "CPUExecutionProvider" else [wanted, "CPUExecutionProvider"]
    try:
        with PeakMemory() as mem:
            t0 = time.perf_counter()
            sess = ort.InferenceSession(model, so, providers=provs)
            res["session_create_s"] = round(time.perf_counter() - t0, 2)
            inputs, outputs = describe_io(sess)
            name, x, shape = make_input(sess, size, channels)
            res["input_used"] = {"name": name, "shape": shape, "dtype": str(x.dtype)}
            times = []
            for _ in range(runs + 1):  # the first run warms up
                t = time.perf_counter()
                sess.run(None, {name: x})
                times.append(time.perf_counter() - t)
            prof = sess.end_profiling()
        res["inputs"], res["outputs"] = inputs, outputs
        res["first_run_s"] = round(times[0], 2)
        res["median_run_s"] = round(statistics.median(times[1:]) if runs else times[0], 2)
        res["peak_memory_mb_over_start"] = mem.delta_mb
        res["active_providers"] = sess.get_providers()
        ops = parse_profile(prof, runs + 1)
        os.remove(prof)
        res["operators"] = dict(sorted(ops.items(), key=lambda kv: -kv[1]["ms_per_run"]))
        total = sum(v["ms_per_run"] for v in ops.values()) or 1.0
        cpu_ms = sum(ms for v in ops.values() for p, ms in v["providers"].items() if p == "CPUExecutionProvider")
        res["share_of_time_on_cpu"] = round(100 * cpu_ms / total)
        res["watch"] = {op: {**ops[op], "why": why} for op, why in WATCH.items() if op in ops}
    except Exception as e:  # out of memory, unsupported operator, driver problem ...
        res["error"] = f"{type(e).__name__}: {str(e)[:600]}"
    return res


def report(model, results):
    print(f"\nModel: {model}  ({os.path.getsize(model) / 1048576:.0f} MB)")
    for r in results:
        print(f"\n=== {r['provider']} ===")
        if "skipped" in r:
            print("  skipped:", r["skipped"])
            continue
        if "error" in r:
            print("  FAILED:", r["error"])
            continue
        print(f"  input {r['inputs'][0]['shape']} {r['inputs'][0]['type']}, tested with {r['input_used']['shape']}")
        static = all(isinstance(d, int) for d in r["inputs"][0]["shape"])
        print(f"  input size is {'fixed (static)' if static else 'flexible (dynamic)'}")
        print(f"  session created in {r['session_create_s']} s; first run {r['first_run_s']} s; typical run {r['median_run_s']} s")
        if r["peak_memory_mb_over_start"] is not None:
            print(f"  extra process memory at peak: {r['peak_memory_mb_over_start']} MB (system RAM; graphics memory is not included)")
        if r["active_providers"][0] != r["provider"]:
            print(f"  NOTE: running on {r['active_providers']}, not {r['provider']}")
        print(f"  {r['share_of_time_on_cpu']}% of the compute time ran on the CPU")
        print("  slowest operators (ms per run, nodes):")
        for op, v in list(r["operators"].items())[:8]:
            where = ", ".join(f"{p.replace('ExecutionProvider', '')} {ms} ms" for p, ms in v["providers"].items())
            print(f"    {op:<22}{v['ms_per_run']:>9} ms  x{v['nodes']:<5} {where}")
        if r["watch"]:
            print("  operators worth a look:")
            for op, v in r["watch"].items():
                print(f"    {op}: {v['nodes']} nodes, {v['ms_per_run']} ms - {v['why']}")
        else:
            print("  no GridSample / DeformConv / Gather-style operators found")


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("model")
    ap.add_argument("--size", type=int, default=1024, help="picture side for models with a flexible input (default 1024)")
    ap.add_argument("--providers", default="cpu,dml", help="comma separated: cpu, dml, cuda, coreml")
    ap.add_argument("--channels", type=int, default=3, help="input channels for models with a flexible channel count (3 for segmentation, 4 for the fine-hair matting add-on)")
    ap.add_argument("--runs", type=int, default=2, help="timed runs after one warm-up run (default 2)")
    ap.add_argument("--json", default="", help="also write the numbers to this file (send it along when asking for help)")
    a = ap.parse_args()
    if not os.path.isfile(a.model):
        sys.exit(f"File not found: {a.model}")
    results = [inspect(a.model, p.strip(), a.size, a.runs, a.channels) for p in a.providers.split(",") if p.strip() in PROVIDER_NAMES]
    report(a.model, results)
    if a.json:
        with open(a.json, "w") as f:
            json.dump({"model": os.path.basename(a.model), "onnxruntime": ort.__version__, "results": results}, f, indent=2)
        print(f"\nSaved {a.json}")


if __name__ == "__main__":
    main()
