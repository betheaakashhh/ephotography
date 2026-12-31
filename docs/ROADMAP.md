# Roadmap

Each version is a small release that can be tested and rolled back on its own. A major version (3.0.0) is kept for a change that breaks something, for example old photos looking different after re-processing.

| Version | Theme | Contents | Status |
|---|---|---|---|
| 2.3.0 | Finer hair, new installer | Keep fine hair, extra hair pass, mirrored averaging in Maximum, cut-out benchmark, new installer, update-check fix | Released |
| 2.3.1 | (not published) | The build of this version failed before it was published, so its contents shipped as 2.3.2 | Skipped |
| 2.3.2 | Release safety | MIT licence in the repo and in `package.json`; every model needs a pinned sha256 before a release; all tests run in GitHub before a release is built and on every pull request; one version number in the app and the engine; a clear message when the engine cannot start; README fixes | Released |
| 2.4.0 | Works on basic PCs | The app checks the PC (class A–D) and keeps the working resolution and the extra passes within it (**Adapt to this PC**); a photo that runs out of memory is retried one step lighter, then with a lighter installed model, then with Classic; a slow photo makes the next ones lighter; a plain-wall check before Classic is trusted; one function decides where a model runs; `engine/bench/real.py` measures time and memory on real photos | Released |
| 2.5.0 | Better hair | A matting pass on the hair edge only (ViTMatte Small, an optional download of about 100 MB): the cut-out becomes a trimap, the model works out the opacity inside the unknown band only, and the result is put back there with a soft edge. Maximum quality, class A and B PCs, plain wall; any failure keeps the earlier cut-out. New setting **Fine-hair matting**; `max+matting` in the real-photo tool | Released |
| 2.5.1 | Graphics card choice | **Settings → Graphics card**: on a laptop with an integrated chip and a real graphics card, DirectML used adapter 0 (often the weak chip) and a large model "ran out of memory" on a card that had the room. Automatic now asks for the strongest card, and a number can be chosen; the engine stops quietly on shutdown (no traceback in the log) | Released |
| 2.6.0 | Printer colour | **Print → Printer Colour…**: printer-type presets (ink-tank glossy, ink-tank matte or plain, print lab), RGB ICC profile import, rendering intent and black point compensation, tone trim that never moves black or white, a soft-proof, an A/B colour test sheet, and a paper-white check. Sheet exports (PDF and JPG) are converted and carry the profile; the Print button is unchanged. Locked off for ID photos (new size flag **Regular photo**). Not tested on real printers; CMYK profiles are not supported. See [PRINT-COLOUR.md](PRINT-COLOUR.md) | Released |
| 2.6.1 | Review fixes | The 28 findings of a code review: a cloud record can no longer write outside the library; printed photos and sheets are never out of date; the batch queue, the engine and the model download no longer hang or restart after quit; a damaged settings file is kept and shown instead of reset; cloud sync validates records, keeps going after one bad record and never deletes a blob younger than 24 hours; ICC profiles (iPhone Display P3, Adobe RGB) are converted to sRGB; the last edit is no longer lost when a tab is closed; the page can only open its own address; a manual workflow run can no longer publish | Released |
| 2.7.0 | Enhance to 2K | **Edit → Enhance to 2K…**: library photos (their finished result at the print resolution) and any picture file are enlarged 2×, to 2K or to 4K with a Real-ESRGAN upscaling model (small, about 5 MB, any PC; large, about 64 MB, class A and B PCs only; both optional downloads). Tiled, so memory follows the result size; a graphics-card or memory problem falls back instead of failing; a tile that does not match the photo is rejected. A preview of one small part first; the original is never changed. Colour profile and print resolution are kept, EXIF is not. Locked off for ID photos in the library (same lock as printer colour); files from disk cannot be told apart and are not locked. The real models were not run in the test environment: see [ENHANCE.md](ENHANCE.md) | Released |
| 2.7.1 | Review fixes, round 2 | Deleting a folder keeps its photos and sheets (it deleted them); the Delete key on a tab or a sidebar row no longer also deletes photos; a new cloud location (or turning on "Upload original photos") now gets everything uploaded; unapplied image edits are kept when you switch or close the tab; cloud cleanup is no longer stopped by desktop.ini or .DS_Store; a removed cloud key no longer stays in settings.json.bak | This release |

Patch versions (2.4.1 and so on) are for bugs found while testing a release. Version numbers are not skipped on purpose; 2.3.1 is the one exception, because its build never reached a release.

## Rules for every release

- `npm run test:all` passes, and the pull request shows a green check.
- `npm run check-models:strict` passes (the release workflow runs it for every `v*` tag).
- A change that touches cut-out quality is scored with `engine/bench` and then looked at on real photos, with the extra settings on and off.
- The installer is built once on Windows before the tag is pushed (`docs/RELEASING.md`).

## Models and licences

The project code is MIT. Each AI model keeps the licence its authors published, and the README lists them. Some training datasets behind matting models carry research-only terms; a model is added only after its terms have been read. The registry check (`scripts/check-models.mjs`) warns when a model's licence is not on its permissive list, so such a model is a visible decision and not a surprise.
