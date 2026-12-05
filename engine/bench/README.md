# Cut-out benchmark

A quick, repeatable score for the part of the background-removal pipeline that comes **after** the AI model: refinement, hair handling, merging the head pass. Run it before and after you change `matting.py` or `pipeline.py`.

```bash
cd engine
.venv\Scripts\python -m bench.run                 # Windows (macOS/Linux: .venv/bin/python)
.venv\Scripts\python -m bench.run --seeds 4 --json bench\results\mine.json
.venv\Scripts\python -m bench.run --only legacy,hair-keep --head 500
```

It takes about 15 s with the default two seeds on the cloud machine it was built on; a slower laptop needs a few times longer.

## What it does

1. `synth.py` draws a portrait with hair, loose strands and a shoulder line. Because we draw it, the true alpha matte is known exactly. Three backgrounds: plain, textured, dark.
2. `fakenet.py` stands in for the AI model. It sees the picture at 1024 px, like BiRefNet does, and gives back a matte that is softened, with faint strands flattened. It is a simulation of the model's limits, not the model.
3. `run.py` runs each pipeline variant on that matte and `metrics.py` compares the result with the truth.

| Variant | Meaning |
|---|---|
| `raw_net` | the stand-in network output, no refinement |
| `legacy` | the pipeline before the 2.3 upgrade (`hairKeep` off) |
| `hair-keep` | current refinement defaults |
| `hair-keep + zoom` | plus the second pass on the head crop |

| Number | Meaning |
|---|---|
| edge MAE | mean error of the matte in a band around the true edge (×1000, lower is better) |
| grad err | difference in edge sharpness (×1000, lower is better) |
| strand recall | how much of loose strands' opacity survives, 1 = all (higher is better) |
| haze | mean alpha where the truth is clean background (×1000, lower is better) |

## Results of the upgrade (head 700 px, 6 scenes)

| Variant | edge MAE | grad err | strand recall | haze | time per photo |
|---|---|---|---|---|---|
| raw_net | 74.8 | 432.6 | 0.479 | 8.94 | 0 ms |
| legacy | 56.4 | 328.5 | 0.299 | 0.01 | 317 ms |
| hair-keep | 43.6 | 245.0 | 0.569 | 0.05 | 339 ms |
| hair-keep + zoom | 35.6 | 187.2 | 0.702 | 0.05 | 379 ms |

Stored in `results/baseline-before-upgrade.json` and `results/after-phase1.json`. The times cover the post-processing only. The extra network run (about as long as the first one) comes on top.

## What this does and does not prove

- It proves the code does what it is meant to: loose strands are no longer deleted by the black-point step or the "remove detached objects" step, the head-pass merge has no seam, and nothing leaks into the clean background (haze stays near zero).
- It does **not** measure the real model. BiRefNet may find more or fewer strands than the stand-in. Judge real quality by looking at your own photos on a light background, at 100% zoom, with **Keep fine hair** on and off.
- It does not test the mirrored (flip) averaging. A simulated network has no random errors to average away, so that feature is covered by a unit test for correctness only.
- Watch one thing on real photos: a light grey fringe around the hair on a **white** background. If you see it, turn off **Keep fine hair** in Settings → Processing, and tell me, because the hair-zone black point (`hairBlackPoint`, default 0.03) may need to go up.

## Files

```
bench/synth.py     synthetic scenes with known alpha
bench/fakenet.py   stand-in network (1024 px input, softening, strand flattening)
bench/metrics.py   the four scores
bench/run.py       variants, table, --json output
bench/results/     stored runs
```

Unit tests for the same code: `engine/tests/test_hair_pipeline.py`.
