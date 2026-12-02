"""Helper for check.mjs.  `gen <dir>` writes a synthetic test picture, `cmp <dir>` compares the browser (WebGL)
output in <dir>/gl.json with the engine's numpy output for every case in cases.json."""
import json
import os
import sys

import cv2
import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "..", "engine"))
from ephoto_engine import develop, imageio  # noqa: E402

# (max, 99th percentile) allowed difference in 8-bit steps. Tone maths must be exact to rounding; the blurred and
# 3x3 detail filters are sampled slightly differently on the GPU (the synthetic picture has hard text edges, which
# is where they differ most), so they get more room. These two limits only guard against drifting further apart.
LIMITS = {"clarity": (12, 6), "detail": (40, 8)}
DEFAULT_LIMIT = (1, 1)


def synthetic(w=640, h=480):
    rng = np.random.default_rng(7)
    yy, xx = np.mgrid[0:h, 0:w].astype(np.float32)
    img = np.dstack([40 + 190 * xx / w, 30 + 190 * yy / h, 220 - 170 * xx / w]).astype(np.uint8)
    cv2.circle(img, (200, 180), 90, (235, 190, 160), -1, cv2.LINE_AA)
    cv2.rectangle(img, (380, 260), (600, 430), (20, 60, 30), -1)
    cv2.putText(img, "EPHOTO", (60, 430), cv2.FONT_HERSHEY_SIMPLEX, 2.0, (250, 250, 250), 4, cv2.LINE_AA)
    return np.clip(img + rng.normal(0, 4, img.shape), 0, 255).astype(np.uint8)


def main():
    mode, d = sys.argv[1], sys.argv[2]
    src = os.path.join(d, "src.png")
    if mode == "gen":
        imageio.save_png(synthetic(), src)
        return 0
    # keep the engine's pixels exactly as computed: JPEG rounding would otherwise blur the comparison
    develop.imageio.save_jpeg = lambda arr, path, quality=95, dpi=None: imageio.save_png(arr, path)
    cases = json.load(open(os.path.join(HERE, "cases.json")))
    gl = json.load(open(os.path.join(d, "gl.json")))
    h, w = imageio.load_rgb(src).shape[:2]
    worst = 0
    for name, adjust in cases.items():
        out = os.path.join(d, f"np_{name}.png")
        develop.render({"input": src, "out": out, "M": [1, 0, 0, 0, 1, 0, 0, 0, 1], "outW": w, "outH": h, "W": w, "H": h,
                        "adjust": adjust, "proxyLong": max(w, h), "quality": 100})
        a = imageio.load_rgb(out).astype(int)
        b = np.array(gl[name], np.uint8).reshape(h, w, 4)[..., :3].astype(int)
        diff = np.abs(a - b)
        mx, p99 = int(diff.max()), float(np.percentile(diff, 99))
        lim = LIMITS.get(name, DEFAULT_LIMIT)
        ok = mx <= lim[0] and p99 <= lim[1]
        worst += 0 if ok else 1
        print(f"{'ok  ' if ok else 'FAIL'} {name:10s} max {mx:3d} (<= {lim[0]})   p99 {p99:.1f} (<= {lim[1]})")
    return 1 if worst else 0


sys.exit(main())
