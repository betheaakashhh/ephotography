# Roadmap

Each version is a small release that can be tested and rolled back on its own. A major version (3.0.0) is kept for a change that breaks something, for example old photos looking different after re-processing.

| Version | Theme | Contents | Status |
|---|---|---|---|
| 2.3.0 | Finer hair, new installer | Keep fine hair, extra hair pass, mirrored averaging in Maximum, cut-out benchmark, new installer, update-check fix | Released |
| 2.3.1 | Release safety | MIT licence in the repo and in `package.json`; every model needs a pinned sha256 before a release; all tests run in GitHub before a release is built and on every pull request; one version number in the app and the engine; README fixes | This release |
| 2.4.0 | Works on basic PCs | PC check at first start; automatic step-down (full, single model, MODNet, classic) when memory runs out; a plain-wall check before classic is used; provider selection in one place; a tool to score real photos | Planned |
| 2.5.0 | Better hair | A matting pass on the hair edge only, in Maximum quality; optional model download of about 100–300 MB | Planned |
| 2.6.0 | Printer colour | Printer-type presets, ICC profile import, soft-proof, rendering intent, calibration sheet, paper-white check; locked off for ID photos | Planned |
| 2.7.0 | Enhance to 2K | A separate upscale tool, not available in ID mode | Planned |

Patch versions (2.4.1 and so on) are for bugs found while testing a release. Version numbers are not skipped.

## Rules for every release

- `npm run test:all` passes, and the pull request shows a green check.
- `npm run check-models:strict` passes (the release workflow runs it for every `v*` tag).
- A change that touches cut-out quality is scored with `engine/bench` and then looked at on real photos, with the extra settings on and off.
- The installer is built once on Windows before the tag is pushed (`docs/RELEASING.md`).

## Models and licences

The project code is MIT. Each AI model keeps the licence its authors published, and the README lists them. Some training datasets behind matting models carry research-only terms; a model is added only after its terms have been read. The registry check (`scripts/check-models.mjs`) warns when a model's licence is not on its permissive list, so such a model is a visible decision and not a surprise.
