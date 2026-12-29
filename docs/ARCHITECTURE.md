# Architecture

```
┌──────────────────────────── Electron app ─────────────────────────────┐
│                                                                        │
│  Renderer (React 19, sandboxed)          Main process (Node, ESM)      │
│  ───────────────────────────────         ─────────────────────────     │
│  workbench / editors / store   ──rpc──▶  ipc.js  (one API table)       │
│  canvas live preview           ◀─event─  services/                     │
│  ephoto://lib/... images                  ├─ db.js       SQLite        │
│                                           ├─ library.js  photos/sheets │
│                                           ├─ batch.js    queue         │
│                                           ├─ models.js   downloads     │
│                                           ├─ print.js    100 % print   │
│                                           ├─ sync/       cloud (opt.)  │
│                                           ├─ updater.js  GitHub updates│
│                                           └─ engine.js ──┐             │
└──────────────────────────────────────────────────────────┼─────────────┘
                                                           │ stdio, line-delimited JSON-RPC
                                       ┌───────────────────▼──────────────┐
                                       │ Python engine (PyInstaller exe)   │
                                       │  face.py     YuNet landmarks      │
                                       │  segment.py  ONNX Runtime (GPU)   │
                                       │  matting.py  guided filter + BF   │
                                       │  pipeline.py crop-first process   │
                                       │  compose.py  print-ready photo    │
                                       │  render.py   sheets → JPG/PDF     │
                                       └───────────────────────────────────┘
```

## Why this shape

- **No server.** Everything a studio needs runs on the counter PC. The old Flask/Node services became a child process and an in-process service layer, so there is nothing to host and no AWS bill.
- **Python stays Python.** OpenCV, NumPy and ONNX Runtime are the fastest practical tools for this work. Rewriting them in JavaScript would make the app slower, not faster. The engine is frozen with PyInstaller (onedir, so it starts fast with no per-launch unpacking) and shipped in `resources/engine`.
- **stdio JSON-RPC instead of HTTP.** There are no ports, no firewall prompts and no localhost attack surface, and the engine exits when the app does. `engine-client.js` restarts it if it crashes, and requests carry ids, timeouts and progress notifications.
- **Two pools in the engine.** "Heavy" methods (AI inference) run one at a time because the model already uses every core or the GPU. "Light" methods (compose, thumbnails, sheet render) run on a separate pool, so the batch queue can compose photo N while photo N+1 is being segmented.

## Processing a photo

```
import ─▶ hash original (sha256, dedupe) ─▶ originals/ab/<hash>.jpg
        └▶ photo row (status=queued) ─▶ batch queue
engine photo.process:
   EXIF-rotate ─▶ 640 px thumb ─▶ YuNet face + 5 landmarks
   ─▶ head-and-shoulders ROI scaled to the quality preset (fast / balanced / max)
   ─▶ ONNX segmentation (BiRefNet / ISNet / U²-Net / MODNet) or GrabCut "classic"
        (max, or ai.hairPass: second pass on a head crop, blended in; max also averages a mirrored run)
   ─▶ guided-filter upsample ─▶ trimap clamp, islands, holes (hair zone kept gentler) ─▶ Blur-Fusion foreground
   ─▶ crown/chin from mask + landmarks, roll angle
   writes photos/<id>/work.jpg, cutout.png (RGBA), mask.png, thumb.jpg
main: computeCrop(face, spec) (shared/crop.js) ─▶ rotated crop {cx,cy,w,h,angle} + warnings
engine photo.compose (on demand / after batch):
   crop at exact mm × DPI ─▶ background (solid / gradient / transparent / original)
   ─▶ adjustments ─▶ optional name/date strip ─▶ sharpen ─▶ final.jpg (DPI tagged)
```

The renderer draws the **same** composite live on a canvas (`renderer/src/lib/composite.js` mirrors `compose.py`), so every slider updates instantly. The engine only renders the high-resolution file when it is needed for print or export. Any edit deletes the cached `final.jpg`, so a stale print can't happen.

## Editing the original (the image editor)

Image edits are applied to the **original** before background removal, so a crop or a lighter exposure also changes what the AI sees. An edit is a small JSON object, the *develop* (`shared/develop.js`), stored in `photos.edit_json.develop`. The original file is never touched.

```
develop = { geometry: { rotate, flipH, flipV, angle, perspective | corners, crop, aspect },
            adjust:   { exposure … vignette, mono },
            retouch:  [ { t: heal | clone | redeye, p: [[x,y]…], r, src? } ] }
```

All positions and sizes are **normalised** (0–1 of the picture, brush radius relative to the long side), so the same edit gives the same picture on the 2400 px preview and on the full-size original.

```
Preview (UI)   engine develop.preview ─▶ 2400 px proxy of the original (+ retouch strokes applied, cached per prefix)
               WebGL shader (renderer/src/lib/developGL.js): geometry + detail + tone + vignette  ─▶ live canvas
Apply          main: developGeometry() ─▶ one 3x3 matrix M + output size
               engine develop.render: retouch at full size ─▶ warpPerspective(M) ─▶ detail, tone in 256-row strips
               ─▶ photos/<id>/edited.jpg ─▶ status back to "queued" ─▶ normal processing starts from edited.jpg
```

- **Geometry exists once.** `shared/develop.js` composes perspective, 90° rotation, flip, straightening and crop into a single homography. The engine and the shader only receive and apply the matrix, so they cannot disagree about what a crop means. `maxCrop`/`fitCrop` keep the crop inside the straightened picture.
- **Tone exists twice, and is checked.** The GLSL in `developGL.js` and the numpy in `develop.py` are line-for-line twins. `node scripts/develop-parity/check.mjs` runs both on the same picture: the tone maths agrees to 1/255, and the blur-based filters (clarity, sharpen, denoise) stay within a few levels.
- **Remove (heal)** picks a source patch from the texture around the stroke (24 directions × distances, scored on the ring of pixels around the hole), then blends it in with Poisson cloning (`seamlessClone`); strokes that touch the picture edge use a colour-matched feathered copy instead, with Telea inpainting as the last resort. The chosen offset is **saved in the stroke**, so the full-size render copies from exactly the patch you saw in the preview.
- **Undo and revert.** The editor keeps an undo history of the develop object while open. Reverting (or applying an empty edit) deletes `edited.jpg` and processes the original again.
- `edited.jpg` is synced with the photo's other files. `saveEdit()` ignores `develop`, so the photo editor can never overwrite image edits with an older copy.

## Sheets and printing

`shared/layout.js` is pure maths and is shared by the UI preview and the main process:

- grid fit with margin, gap and auto orientation;
- mixed sizes packed row by row, with multiple pages;
- paper suggestions ranked by sheets used and waste.

`render.py` draws each page at paper mm × DPI, places every photo at its exact pixel size, and adds cut lines or crop marks. It writes a JPG (quality 95, 4:4:4, DPI tag) and/or one multi-page PDF whose page size equals the paper.

`print.js` prints through Electron's `webContents.print` using an HTML page sized in mm, `margins: none`, `scaleFactor: 100` and `pageSize` set to the paper in microns. It applies the user's calibration (scale % and X/Y offset) as a CSS transform.

### Print colour (colour.py, 2.6.0)

Everything above is plain sRGB, and the sheet the library keeps and the **Print** button prints stays that way: the Windows driver does the colour for it. Colour handling is an optional step on the *export* path only. User-facing description: [PRINT-COLOUR.md](PRINT-COLOUR.md).

- **Engine.** `sheet.render` takes an optional `colour` (`{profile, intent, bpc, adjust}`). With `null` or absent the output is byte-identical to 2.5.1 (PDF timestamps aside). Per page: tone trim in sRGB (black and white never move) → LittleCMS transform sRGB v2 → the printer's RGB profile (Pillow `ImageCms`, transforms cached by the profile file's path, size and modification time) → the profile is embedded. `{adjust: {}}` without a profile only tags the page with an sRGB v2 profile (`icc.py` writes it: Pillow's built-in sRGB is ICC v4, and v2 is the most widely supported version). JPEG and PNG take `icc_profile`; Pillow's PDF writer drops profiles and labels pages DeviceRGB, so `pdfout.py` writes a minimal PDF (one DCT image per page, `/ICCBased`, exact MediaBox, no timestamps). `colour.inspect` accepts only RGB printer/monitor/space profiles (not CMYK, Lab, grey, input classes) of at most 32 MB.
- **Main process.** `ProfileStore` copies a checked profile into `<userData>/profiles/<id>.icc` (id = start of its SHA-256) with a manifest. `Library.sheetColour` turns the settings into the engine dictionary (`shared/print-colour.js`) or says why not (no profile chosen, profile file gone, **ID lock**); `renderSheetColour` renders a converted copy into a scratch folder that the export copies from and deletes. `ColourService` makes the soft-proof picture, the A/B test sheet (`colour_test.py`) and the paper-white check, all in scratch files.
- **ID lock.** A size has `purpose`: `'photo'` or (default, including every built-in size and every custom size saved before 2.6.0) `'id'`. A sheet with any non-`photo` size gets no colour dictionary at all.
- **Settings.** `print.colour*` keys (hidden from the settings list; the Print colour tab owns them). Choosing a preset writes every one of them.

### Enhance to 2K (enhance.py, 2.7.0)

A separate tool, not part of the photo pipeline: it never runs on its own and never changes a library file. User-facing description: [ENHANCE.md](ENHANCE.md).

- **Engine.** `enhance.plan` (light: output size, noop or blocked reason, tile, estimated memory against `hardware.probe()` free memory), `enhance.run`, `enhance.preview` (heavy, one at a time). An `Upscaler` wraps an ONNX session from `runtime.SESSIONS` (same provider choice and GPU-to-CPU fallback as the matting model). The network enlarges 4×; the picture is cut into tiles, each with `PAD` = 16 px of reflected context of which only the middle is used, and each tile's answer is resized straight to the target scale (`INTER_AREA` when the target is below 4×, `INTER_LANCZOS4` above) so memory stays at the target size. Tile edges are the rounded input boundary × scale, so neighbouring tiles meet exactly. A tile that runs out of memory on the processor halves the tile size (down to 64) and restarts. A model with a fixed input size is detected from the session and run at exactly that size.
- **Honesty check.** Each tile is shrunk back and compared with the original input; a tile that differs by more than `TILE_MAX_ERR` (0.20), or a picture that differs on average by more than `MEAN_MAX_ERR` (0.06), raises `Rejected("bad-answer")` and nothing is saved. The app shows the message.
- **Kinds and tiers.** `UPSCALE_KINDS` lists the network kinds the engine can run (`srvgg`, `rrdb`) with their scale, relative cost and whether they are "big". `hardware.TIERS[...].enhance_big` (true for A and B) is enforced in `check_allowed`, so a basic PC is refused the big model even if the app asked.
- **Files.** `load` applies the EXIF rotation and reads alpha, the ICC profile and the DPI; `_save` writes through `imageio._atomic_save` (JPEG quality 95, 4:4:4; PNG with alpha when there was any), writes the profile back, and scales the DPI by the enlargement so the physical size is the same.
- **Main process.** `EnhanceService` plans each item (a library photo is planned from `Library.finishedSize`, without rendering it), runs items one after another in a scratch folder (`tmp/enhance-*`, always removed, stale ones swept at start), composes a library photo fresh at the print DPI with `Library.exportPhoto`, copies each result to the destination (single file from a save dialog, or a folder with `(2)` suffixes), and emits `enhance:progress`. **ID lock:** `shared/enhance.js` `enhanceLock(spec)` uses `specPurpose` from the printer-colour work; the service checks it for every library photo before the engine is asked, and refuses a file path that points into the library's `photos`, `originals` or `sheets` folders so the lock cannot be walked round. `ready(items)` is called by the IPC method before the save dialog, so nobody chooses a folder for a run that cannot start. Each item's scratch files are removed when the item ends; removal retries and only logs a failure, because a file held by antivirus must not turn a finished run into an error; results are copied through `<name>.part` and renamed.
- **Models.** `shared/models.json` has an `upscale` list; `ModelManager.resolveUpscale(pref, bigAllowed)` picks the model (setting `enhance.model`: auto, small, large). `scripts/check-models.mjs` reads `UPSCALE_KINDS` from the engine source (keys must be indented four spaces and be `\w+`).

## Data

The library folder (default: the app's data folder, configurable) holds:

```
ephotography.db           SQLite: folders, photos, sheets, batch_jobs/items, kv, sync_state
originals/ab/<sha>.jpg    content-addressed originals
photos/<id>/              work.jpg, cutout.png, mask.png, thumb.jpg, final.jpg, edited.jpg (only after image edits)
sheets/<id>/              sheet.jpg / sheet_pN.jpg, sheet.pdf
exports/  tmp/
```

- `db.js` uses better-sqlite3 (synchronous and fast). If the native module is missing, it falls back to Node's built-in `node:sqlite`. Migrations are numbered.
- The batch queue lives in the `batch_jobs` and `batch_items` tables, so a crash or restart resumes where it stopped. Failed items retry according to `batch.retries`.
- Settings are stored in `settings.json`. Secrets (the S3 key) are encrypted with `safeStorage`.

## Cloud sync (optional)

Sync is local-first. Only rows the user marks "Available in cloud", or rows inside such a folder, are pushed.

```
<prefix>/v1/meta/<entity>/<id>.json   record + file list (+ tombstones)
<prefix>/v1/blobs/<sha256>.<ext>      originals, uploaded once
<prefix>/v1/files/<entity>/<id>/...   cut-outs, print-ready photos, sheet PDFs
<prefix>/v1/devices/<deviceId>.json
```

There are two providers:

- **Folder**: any directory synced by Google Drive, OneDrive or Dropbox.
  - `sync/detect.js` finds the sync roots and which account each one belongs to:
    - Windows: Google Drive drive letters / `My Drive`, OneDrive from `HKCU\Software\Microsoft\OneDrive\Accounts`, Dropbox from `info.json`;
    - macOS: `~/Library/CloudStorage`.
  - `classifyFolder` tells the UI whether the chosen folder is actually uploaded.
  - The guided **Cloud Setup** tab is `renderer/src/editors/CloudSetupEditor.jsx`.
- **S3**: SigV4 written by hand with no SDK. Tested against the AWS signature test vectors. Supports R2, B2, AWS and MinIO, plus pre-signed share links.

Conflicts are resolved by last writer wins on `updated_at`.

## Updates

`updater.js` wraps electron-updater and uses the GitHub provider from `build.publish`. It has three modes: auto-download, ask first, or off.

After an update, `consumeVersionChange` (kv `app.lastVersion`) yields `{from, to}`. The renderer pulls it with `app.startupActions` and opens a **Release Notes** tab. That tab fetches the GitHub releases between the two versions, caches them for offline use, and renders them with a safe Markdown parser (no raw HTML). See [RELEASING.md](RELEASING.md).

## Security

- The renderer runs with `contextIsolation`, `sandbox` and no Node access. The preload exposes only `invoke`, `on` and `pathForFile`.
- A strict CSP is applied. Images load only from `ephoto:`, `data:` and `blob:`.
- The `ephoto://lib/...` protocol serves files **inside the library folder only** (path containment check). It adds CORS headers so the canvas can read pixels for the brush and live preview.
- New windows and in-app navigation are blocked. `https:` links (release notes, setup guide) open in the system browser.
- Model downloads can be verified by SHA-256 (`npm run pin-models`).

## Performance notes

Rough expectations for a mid-range laptop on CPU. Only the classic path was timed in this build environment, so treat the AI-model rows as estimates and check the Output panel on your own hardware.

| Step | Typical time |
|---|---|
| Face detection (640 px) | ~5 ms |
| BiRefNet Lite, 1024² input | ~0.6–1.5 s (much less on GPU) |
| BiRefNet Portrait | ~1–3 s CPU |
| MODNet | ~0.1–0.3 s |
| Refinement (guided filter + Blur-Fusion) | 40–150 ms |
| Compose print-ready photo | 30–80 ms |
| Render 4×6 sheet @300 DPI | ~100 ms |

The model is loaded once and kept warm (`ai.preload`). Working resolution is chosen from the print need (Fast for passport and 4x6 prints, Balanced up to 600 DPI, Max for large prints), never from the camera's megapixels.

The network always receives a 1024 px square (MODNet: short side 512), whatever the preset. The preset sets the size of the region the refinement works on. So the head is about 306 px tall *inside the network* in every preset. That is why Maximum quality adds a second pass on the head crop: only that pass shows the model the hair at a larger scale. The result of `photo.process` reports `workHead` (head height in the working picture, px) and `hairPass` (whether the second pass ran).

### Hair handling (matting.py, pipeline.py)

- `matting.black_point_map` lowers the alpha black point from about 0.10 to 0.03 inside a hair zone (`pipeline.hair_zone`, around the head and crown), with a soft edge. Faint hair strands survive; the rest of the picture keeps the clean wall.
- `matting.keep_subject` removes detached blobs, but only farther than 0.35 head heights from the kept body (before: about 1% of the short side), so loose strands are not deleted. It uses a distance transform, not a large dilation, so it stays fast.
- `pipeline.zoom_box` / `pipeline.merge_zoom`: the head-crop pass is merged with a smooth-step feather, so there is no visible seam. If this pass fails, the photo is still processed and the log says `Hair pass skipped`.
- Settings: `ai.hairPass` (extra pass, off by default, always on in Maximum) and `refine.keepHair` (on by default). Turn `refine.keepHair` off to get the previous behaviour.

### Matching the work to the PC (hardware.py, adaptive.py, runtime.py)

- `hardware.probe()` reads total and free memory and the physical cores (with `psutil` when it is there, with plain operating-system calls otherwise) and returns a class **A–D**. Rule: total memory below 5 GiB is D, below 10 is C, below 14 is B, otherwise A (the operating system reports a little less than the sticker); two cores or fewer lowers the class by one; unknown memory counts as C. `EPHOTO_TIER=A|B|C|D` forces a class for testing and support. `engine.info` returns the probe and a one-line `summary`, which the app writes to the Output log at start.
- Each class has a ceiling (`hardware.TIERS`): highest working resolution, mirrored averaging yes/no, hair pass yes/no, and a time budget per photo. These are first estimates. What is measured: memory per working-resolution preset for everything except the network (`hardware.MEMORY_GIB`, from `python -m bench.real --memory`). What is an allowance: the network's own memory (`NETWORK_HEADROOM_GIB`).
- `adaptive.py` holds the pure rules: `Plan` (resolution, hair pass, mirrored averaging), `apply_ceiling`, `step_down` (mirrored averaging, then hair pass, then resolution), `lower_quality` (resolution only: the extras do not change the peak memory), `fit_memory` (lowers the resolution until the cleanup stage fits into the free memory right now) and the `Governor` that remembers the lowered plan per (model, requested plan) until the app restarts.
- `pipeline.process_photo` uses them only when the request has `adapt: true` (the app sends it when **Adapt to this PC** is on). It applies the ceiling, checks free memory, then runs `_process_once`; an out-of-memory error (`runtime.is_oom`: `MemoryError` and the messages of NumPy, OpenCV, ONNX Runtime and DirectML) is not turned into Classic any more, it triggers a retry one resolution step lower, then the models in `fallbackModels` (the app passes the lighter installed ones, closest in size first), and only then Classic. A photo slower than the time budget (model loading excluded) lowers the next photos by one step. Without `adapt` nothing changes.
- `runtime.choose_providers(path, device)` is the one place that decides where a model runs (CPU when the user asked for it or the model failed on the GPU before; otherwise the graphics providers that exist, CPU last).
- `matting.background_check` estimates whether the background beside and above the head is a plain wall (the share of pixels with local detail, after blurring away shading and noise). When the result was made without an AI model and the wall is not plain, the photo gets the warning `classic-busy-background`.
- App side: `shared/tiers.js` maps a class to its recommended model (shown as a badge in **AI Models**), `ModelManager.fallbacks()` lists the lighter installed models, `Library.processOptions()` sends `adapt` and `fallbackModels`.

- **Which graphics card (runtime.py).** DirectML uses adapter 0 unless told otherwise, and on a laptop with an integrated chip plus a real card that is often the weak chip, so a large model "runs out of memory" on a card that never had the 6 GB. `runtime.dml_options()` passes `performance_preference: high_performance` (Automatic) or `device_id` (the app's **Graphics card** setting `ai.gpuAdapter`; a chosen number is passed alone). `SessionCache._create` tries, in order: DirectML with those options, DirectML with its own defaults (only if this onnxruntime refused the options; remembered for the rest of the run), then the CPU. `engine.configure` takes `gpuAdapter` and reloads the models only when it changed; the app clears every remembered "ran out of memory" note at the same time. Not verified on real DirectML hardware: which card Automatic picks on a given PC. The engine cannot name the adapter it got, so check Task Manager (Dedicated GPU memory of each card) while a photo is processed.

### Fine-hair matting (matte.py)

The segmentation network sees a 1024 px picture, so strands thinner than that picture can show come out hard-edged or not at all. A *matting* network answers a different question: given a trimap it works out the exact opacity inside the unknown band. `matte.py` runs ViTMatte Small as an optional add-on after the refinement and before the colour decontamination.

- **Where the model is listed.** `shared/models.json` has a second list, `matting`, next to `models`. `shared/model-roles.js` turns both into one flat list with a `role` (`segment` or `matting`); `ModelManager` downloads, verifies, imports and removes both the same way, but `resolve()` and `fallbacks()` only ever look at segmentation models, so an add-on can never become the cut-out model. The renderer keeps them apart in the store (`models` and `matting`). `kind` of an add-on must be a key of `MATTE_KINDS` in `matte.py`; `scripts/check-models.mjs` checks that, and checks the pinned sha256 of add-ons like that of models.
- **When it runs.** The request carries `matte` (`{id, path, kind}`) only when the model is installed and **Fine-hair matting** is on. The plan (`adaptive.Plan.matte`) is on only in Maximum; the hardware class must allow it (`Tier.matte`: A and B); a face must be found; the cut-out must come from a model (not Classic); and `matting.background_check` must call the wall plain (the add-on's trimap logic assumes the area around the hair holds no other objects).
- **What it does** (`refine_hair`). The head-and-hair zone (1.0 head to each side, 0.6 above the crown, 0.25 below the chin, plus 0.15 context) is cut from the working picture and scaled to at most `MAX_SIDE` = 1024 px: the memory of the model's attention grows with the square of the picture. The trimap comes from the cut-out so far: sure foreground = at least 96 % opaque, eroded by 2.5 % of the head height; sure background = nothing above 3 % opacity within 6 % of the head height; the rest inside the zone is unknown. The network runs on picture and trimap, and its answer is checked against the sure areas (foreground at least 0.85, background at most 0.15 on average). Only then it is scaled back and mixed into the cut-out inside the unknown band, with a soft edge.
- **Failure is never loud.** Any exception, a rejected answer, a missing file or a busy wall keeps the cut-out as it was and writes `Fine-hair matting skipped: …` to the Output log; the result carries `matte: {used, reason}`. Out of memory also switches the stage off until the app restarts (`adaptive.GOVERNOR.block_matte`), so a PC that cannot afford it does not fail on every photo. A GPU that fails hands over to the CPU like the main model.
- **Step-down.** A slow photo lowers the next ones in this order: mirrored averaging, hair pass, fine-hair matting, working resolution. Lowering the resolution for memory also drops the stage, because it exists only in Maximum.
- **What was and was not tested.** The tests use a stand-in network that returns the true matte inside the unknown band; they prove the wiring, the trimap, the check and the fall-backs. Whether ViTMatte gives better hair than the main model on real photos is measured with `python -m bench.real --matte-model ... --variants max,max+matting` and judged on the contact sheets. The zone, band widths and picture size are first estimates until then.

### Measuring changes

`engine/bench` scores the cut-out pipeline on synthetic portraits whose true alpha is known (see `engine/bench/README.md`). It is a regression check for the post-processing and merge code. It does not replace looking at real photos, because the stand-in network is a simulation. `engine/bench/real.py` runs your own photos through several settings, measures time and peak memory per setting in a fresh process, and writes a report and one contact sheet per photo to look at. With `--matte-model` it also runs `max+matting`, so the fine-hair add-on can be compared with plain Maximum on the same photos. `scripts/inspect-model.py` shows what a model is made of and how it runs on a given PC (operators, CPU versus GPU time, memory).
