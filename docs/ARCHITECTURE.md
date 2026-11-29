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
   ─▶ head-and-shoulders ROI scaled to target head height (700/1000/1500 px)
   ─▶ ONNX segmentation (BiRefNet / ISNet / U²-Net / MODNet) or GrabCut "classic"
   ─▶ guided-filter upsample ─▶ trimap clamp, islands, holes ─▶ Blur-Fusion foreground
   ─▶ crown/chin from mask + landmarks, roll angle
   writes photos/<id>/work.jpg, cutout.png (RGBA), mask.png, thumb.jpg
main: computeCrop(face, spec) (shared/crop.js) ─▶ rotated crop {cx,cy,w,h,angle} + warnings
engine photo.compose (on demand / after batch):
   crop at exact mm × DPI ─▶ background (solid / gradient / transparent / original)
   ─▶ adjustments ─▶ optional name/date strip ─▶ sharpen ─▶ final.jpg (DPI tagged)
```

The renderer draws the **same** composite live on a canvas (`renderer/src/lib/composite.js` mirrors `compose.py`), so every slider updates instantly. The engine only renders the high-resolution file when it is needed for print or export. Any edit deletes the cached `final.jpg`, so a stale print can't happen.

## Sheets and printing

`shared/layout.js` is pure maths and is shared by the UI preview and the main process:

- grid fit with margin, gap and auto orientation;
- mixed sizes packed row by row, with multiple pages;
- paper suggestions ranked by sheets used and waste.

`render.py` draws each page at paper mm × DPI, places every photo at its exact pixel size, and adds cut lines or crop marks. It writes a JPG (quality 95, 4:4:4, DPI tag) and/or one multi-page PDF whose page size equals the paper.

`print.js` prints through Electron's `webContents.print` using an HTML page sized in mm, `margins: none`, `scaleFactor: 100` and `pageSize` set to the paper in microns. It applies the user's calibration (scale % and X/Y offset) as a CSS transform.

## Data

The library folder (default: the app's data folder, configurable) holds:

```
ephotography.db           SQLite: folders, photos, sheets, batch_jobs/items, kv, sync_state
originals/ab/<sha>.jpg    content-addressed originals
photos/<id>/              work.jpg, cutout.png, mask.png, thumb.jpg, final.jpg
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

The model is loaded once and kept warm (`ai.preload`). Working resolution is chosen from the print need (Fast for 300 DPI, Balanced for 600 DPI, Max for large prints), never from the camera's megapixels.
