# ePhotography Studio

<!-- readme-sync-bot:toc:start -->
## Table of Contents

- [What's new compared with the web version](#whats-new-compared-with-the-web-version)
- [Interface](#interface)
- [System requirements](#system-requirements)
- [Quick start (development)](#quick-start-development)
- [Building installers](#building-installers)
- [Tests](#tests)
- [Project structure](#project-structure)
- [How background removal reaches remove.bg quality offline](#how-background-removal-reaches-removebg-quality-offline)
- [Cloud (optional)](#cloud-optional)
- [Updates](#updates)
- [Troubleshooting](#troubleshooting)
- [Licence](#licence)
- [📋 Recommended Sections Checklist](#-recommended-sections-checklist)
<!-- readme-sync-bot:toc:end -->

ePhotography Studio is an offline desktop app for photo studios. It removes the background from a photo, crops it to the correct Indian passport/visa/PAN size, places as many copies as you want on 4×6 or A4 paper, and prints at the true physical size, with no PhotoScape X step in between.

It is the desktop successor to the three repos `ephotografyNodeBackend`, `ephotograpfyFrontend` and `ephotografyPythonBackend`. The web stack (React → Node → Flask + rembg) has been replaced by a single installable Electron app with a local Python engine. It needs no server, no paid API and no AWS bill.

---

## What's new compared with the web version

| | Web version | Studio desktop app |
|---|---|---|
| Background removal | rembg `u2net_human_seg` at 320 px | Choice of BiRefNet Portrait (best hair), BiRefNet Lite, IS-Net, U²-Net or MODNet. Runs on a head-and-shoulders crop at up to 1500 px head height, then guided-filter edge refinement and Blur-Fusion colour decontamination (no halo). In Maximum quality an optional ViTMatte add-on (about 100 MB) works out fine hair strands. Brush touch-up for the last 1 %. |
| Speed | Whole 12–24 MP photo through the network on a server | Face found first, then only the head region is processed. GPU via DirectML on any Windows DX12 GPU. Model stays loaded. Batch overlaps AI and compositing. |
| Crop | Fixed resize | Face landmarks give crown, chin, eyes and tilt. Auto-straighten. Head size per official spec. Live guides and compliance warnings. |
| Sizes | Passport only | India passport (ICAO 2025), visa/OCI 2×2 in, PAN, stamp, exam forms, plus Schengen/UK/US/UAE/Canada/China. Custom sizes in Settings. |
| Background | White | Any colour, gradients, transparent PNG, or keep the original. Spec warnings, e.g. "Passport needs white". |
| Sheets | 3/6/9/12 fixed | Any count on any paper, mixed sizes and people on one sheet, multi-page. Paper suggestions, cut lines or crop marks, 300/360/600/720 DPI, JPG + PDF. |
| Printing | Download, then print from another app | Direct print at 100 % scale with paper size set, plus a calibration page so 35×45 mm prints as 35×45 mm. |
| Print colour | None | Optional, off by default: export sheets converted for your printer (RGB ICC profile, rendering intent, tone trim) or tagged for a print lab, with a soft-proof, an A/B colour test sheet and a paper-white check. Never applied to ID photos. See [docs/PRINT-COLOUR.md](docs/PRINT-COLOUR.md). |
| Enhance | None | **Edit → Enhance to 2K…**: make a small or soft photo 2×, 2K or 4K with an AI upscaling model that runs on your PC (small model about 5 MB; a larger one for strong PCs). Library photos and any picture file; a preview of one small part first; the original is never changed. Locked off for ID photos in the library. See [docs/ENHANCE.md](docs/ENHANCE.md). |
| Storage | MongoDB / server disk | Local SQLite library on your PC. Optional cloud sync per folder or photo (Google Drive/OneDrive/Dropbox folder, or S3-compatible such as Cloudflare R2). |
| Editing | None | Crop, rotate, straighten and perspective on the original photo, light and colour adjustments, and a retouch brush that removes fingers, blemishes and small objects. Works before or after background removal. The original is never changed. |
| Many photos | One at a time | Persistent batch queue that survives restarts, with pause, resume and retry. Drop a whole folder. |

## Interface

The interface is a dark workbench in the style of VS Code:

- **Activity bar**: Library, Queue, Print, Cloud and AI Models. **Account** and **Manage** (gear) sit at the bottom left, with popups for profile, today's stats, settings, accent colour, density, reduce motion and print calibration.
- **Side bar**: folders and photos (drag to move, multi-select), batch queue, print sheets, cloud setup and models.
- **Editor tabs** with preview behaviour (single-click previews, double-click pins), breadcrumbs, a **Photo editor** (Final, Cut-out brush, Original and Compare views), an **Image editor** (crop and rotate, adjust, retouch) and a **Sheet editor** with a true-scale paper preview.
- **Bottom panel**: Output log, Queue table and Problems.
- **Status bar**: engine and GPU state, sync, batch progress, DPI and printer.
- **Command palette** (`Ctrl+Shift+P`) and quick open (`Ctrl+E`). Every action is a command with a keyboard shortcut (`Ctrl+/` lists them).
- **Image editor** (`Ctrl+I`, or **Edit Image…** in the photo editor, the gallery menu and the command palette): crop with the shape of the photo size, 1:1, 4:5 and more; rotate, flip, straighten and fix perspective, with 4 corner points for documents; exposure, contrast, highlights, shadows, whites, blacks, temperature, tint, vibrance, saturation, sharpness, clarity, noise reduction, vignette, styles and Auto, with a histogram; a **Remove** brush for fingers and blemishes, a clone stamp and red-eye. In the photo editor's **Original** view, **Crop & rotate** opens just the crop tools right there. Pressing **Apply** saves the edit and removes the background again; head-size framing for the print is worked out afresh.
- **Guide tabs**: **Cloud Setup** (step-by-step for Google Drive, OneDrive and Dropbox) and **Release Notes**, which opens by itself after an update.

---

## System requirements

- **Windows 10 or 11 (64-bit).** The app is built on Electron 37, which does not run on Windows 7, 8 or 8.1.
- A graphics card is optional. Without one, the app runs the AI model on the CPU.
- **Memory:** the app checks this PC when it starts and keeps the processing within it (**Settings → Processing → Adapt to this PC**, on by default). The design: about 4 GB works with the small MODNet model and the Fast setting, about 8 GB with BiRefNet Lite, 16 GB and more with every setting. These limits are first estimates; **AI Models** shows the class the app found and which model it recommends.
- AI models are downloaded inside the app (25–930 MB each). See [Licence](#licence) for what each model's terms are.

## Quick start (development)

Requirements: **Node.js 20.11+** and **Python 3.10–3.13**.

```bash
npm install                 # also rebuilds better-sqlite3 for Electron
npm run setup:engine        # creates engine/.venv and installs numpy, opencv, onnxruntime...
npm run dev                 # Vite dev server + Electron
```

On first launch, open **AI Models** in the activity bar and download **BiRefNet Portrait** (about 930 MB, once). On older laptops, use **BiRefNet Lite** (about 215 MB). Until a model is installed, the app uses the built-in *Classic* remover, which works on plain studio walls only.

Preview the UI in a browser with demo data (no Electron or Python needed):

```bash
npm run ui:demo
```

## Building installers

Build on the OS you are targeting. Python cannot be cross-compiled, so build the Windows installer on Windows.

```bash
npm run dist:win     # release/ePhotography-Studio-Setup-<version>.exe   (NSIS installer)
npm run dist:mac     # release/ePhotography-Studio-<version>-<arch>.dmg
npm run dist:linux   # release/*.AppImage and *.deb
```

`npm run dist` performs three steps:

1. `build:ui`: Vite bundles the React UI into `renderer/dist`.
2. `build:engine` (`scripts/build-engine.mjs`): creates `engine/.venv`, installs `engine/requirements.txt`, freezes the engine with PyInstaller (onedir) into `engine/dist/ephoto-engine/` and runs `--selftest`.
3. electron-builder packages everything, with the engine placed under `resources/engine`.

To publish an installer as an auto-update, use `npm run release:win` instead (see [Updates](#updates)).

AI models are **not** bundled. Users download the one they want inside the app (25–930 MB each), which keeps the installer small. To install offline, copy the `.onnx` file on a USB stick and use **AI Models → Import from file**.

Before publishing a release, pin the model checksums so downloads are verified:

```bash
npm run pin-models   # downloads each model once and writes sha256 into shared/models.json
npm run check-models:strict   # fails if any model has no pinned sha256
```

This check is a release gate: `npm run release:win` runs it first, and so does the GitHub release workflow for every `v*` tag.

## Tests

```bash
npm run test:all     # everything below except test:engine and develop-parity, in one go (this is what GitHub runs)
npm test             # crop maths, sheet layout, database, library, batch queue, cloud sync, installer files, model registry, licence
npm run test:engine  # end-to-end: real photo -> engine -> cut-out -> sheet (needs the venv)
cd engine && .venv/Scripts/python -m unittest discover tests   # engine unit tests (macOS/Linux: .venv/bin/python)
node scripts/develop-parity/check.mjs   # image editor: live preview (WebGL) and saved photo (numpy) give the same pixels; needs Playwright
```

---

## Project structure

```
electron/            main process (ESM)
  main.js            window, ephoto:// protocol, CSP, IPC
  preload.cjs        sandboxed bridge -> window.ephoto
  ipc.js             the API the UI calls (photos.*, sheets.*, batch.*, sync.*, models.*, print.*, colour.*, enhance.*)
  services/          db (SQLite), library, batch queue, engine client, models, print, settings, printer colour (profiles, colour), enhance, sync/
renderer/            React 19 UI (Vite)
  src/workbench/     title bar, activity bar, side bar, editor area, panel, status bar, overlays
  src/editors/       Photo, Image (crop / adjust / retouch), Sheet, Welcome, Gallery, Settings, Models, Print colour, Enhance, Profile, Shortcuts
  src/mock/          in-browser demo backend
shared/              used by both UI and main: crop.js, develop.js (image edits: crop geometry, adjustments), layout.js, print-colour.js, enhance.js, specs.json, papers.json, models.json, settings schema
engine/              Python compute engine (stdio JSON-RPC)
  bench/             quality benchmark for the cut-out pipeline (see engine/bench/README.md)
  ephoto_engine/     face (YuNet), segment (ONNX), matting (refinement), pipeline, compose, render, colour (print colour), develop (image editor), enhance (upscaling)
  assets/            face_yunet.onnx (bundled, 300 KB)
scripts/             build-engine.mjs, pin-model-hashes.mjs, check-models.mjs, test-all.mjs, sync-version.mjs, inspect-model.py, build-installer-art.*, apply-*-config.mjs, develop-parity/
docs/                ARCHITECTURE.md, PRINTING_INDIA.md, PRINT-COLOUR.md, ENHANCE.md
build/               app icon
```

Details are in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). The Windows installer is described in [docs/INSTALLER.md](docs/INSTALLER.md). The printing standards and their sources are in [docs/PRINTING_INDIA.md](docs/PRINTING_INDIA.md). Print colour is described in [docs/PRINT-COLOUR.md](docs/PRINT-COLOUR.md). Enhance to 2K is described in [docs/ENHANCE.md](docs/ENHANCE.md).

## How background removal reaches remove.bg quality offline

1. **Find the face** on a 640 px thumbnail with YuNet (about 5 ms).
2. **Crop first, segment second.** Cut a generous head-and-shoulders region and scale it to the working resolution of the chosen quality. The subject fills the network input, so edges are sharper, and the rest of the work runs on about 2 MP instead of 24 MP. The AI model itself always looks at a 1024 px picture; the quality setting changes how finely the edge is cleaned afterwards.
3. **Segment** with the chosen ONNX model (BiRefNet Portrait is trained for human hair detail). In Maximum quality, or with **Extra hair pass** turned on, the head is cropped again and shown to the model a second time at larger scale, and the two results are blended smoothly. Maximum also averages the picture with its mirror image.
4. **Refine.** A colour guided filter snaps the mask to real edges and recovers hair strands. Trimap clamping makes walls fully transparent and clothes fully opaque. Islands are removed and holes filled. Around the head the refinement is gentler (**Keep fine hair**, on by default), so thin loose hairs are not cleaned away as haze.
5. **Fine hair (optional add-on, Maximum quality only).** With the ViTMatte add-on downloaded (**AI Models → Add-ons**) and **Fine-hair matting** on (Settings → Processing, on by default), the cut-out so far becomes a trimap: sure foreground, sure background, and an unknown band around the head and hair. ViTMatte looks at the real pixels of that band and works out the exact opacity of the thin strands the main model cannot see. Its answer replaces the cut-out only inside the unknown band, with a soft edge. It runs only on a plain wall and only on PCs of class A and B; if the add-on is missing, fails or its answer does not agree with the trimap's sure areas, the photo keeps the cut-out from step 4 and the Output log says why.
6. **Decontaminate colour.** Blur-Fusion foreground estimation removes the old wall colour from semi-transparent hair, so there is no green or purple glow on the new background.

**Adapt to this PC** (Settings → Processing, on by default). The engine measures the PC's memory and cores and puts it in a class from A (strong) to D (minimal). The class caps the working resolution and the extra passes: for example a PC with 8 GB runs Maximum as Balanced. If a photo still runs out of memory it is retried one working-resolution step lower, then with each lighter installed model, and only then with the Classic method; a photo that takes much longer than expected makes the next ones one step lighter (first the mirrored averaging, then the hair pass, then the resolution). Every change is written to **Help → Show Output Log** (`Adapted to this PC: …`) and kept in the photo's result. Turn the setting off to run exactly what you chose. The step a PC was lowered to is remembered until the app restarts.
7. **Touch up** (rarely needed). Erase or restore brushes in the Cut-out view. The brush mask is re-refined by the engine.

Every model in the list is MIT, Apache-2.0 or BSD-3-Clause licensed (see [Licence](#licence)). BRIA RMBG is deliberately not included because its licence is non-commercial.

## Cloud (optional)

Everything is local by default. To make some work reachable from another PC or a phone:

- **Synced folder**: point the app at a folder that Google Drive, OneDrive or Dropbox desktop already syncs. This costs nothing extra.
  - The app finds these folders on the PC by itself and shows which account each one belongs to:
    - Google Drive's `G:\My Drive`, or `~/Library/CloudStorage/GoogleDrive-<email>` on a Mac;
    - OneDrive Personal and Business accounts, read from the Windows registry;
    - Dropbox, read from its `info.json`.
  - Choosing **Google Drive** or **OneDrive** in the Cloud view opens a **Cloud Setup** tab with the steps: install the desktop app, sign in, then pick the folder. One click on **Use this folder** creates `ephotography/v1/…` there.
  - The account the photos go to is whichever account is signed in to that desktop app.
  - If the chosen folder isn't uploaded by any cloud app, the Cloud view warns you.
- **S3-compatible**: Cloudflare R2 (generous free tier), Backblaze B2, AWS S3 or MinIO. Enter the endpoint, bucket and keys. The secret key is encrypted with the OS keychain (Electron `safeStorage`).

Then right-click a folder or photo and choose **Available in cloud**. Only those items upload. Originals are content-addressed, so they never upload twice. **Share** creates a time-limited link to a sheet PDF (S3 only).

## Updates

The app updates itself from this project's GitHub releases, like VS Code:

- it downloads in the background;
- a **Restart to update** notice appears;
- after the restart, a **Release Notes** tab shows what you wrote in the release.

You can also use **Help → Check for Updates…** at any time. Users choose automatic, ask-first or off in **Settings → Updates**.

To publish an update:

1. Bump `version`.
2. Run `npm run release:win` with `GH_TOKEN` set.
3. Write the notes on the draft GitHub release.
4. Press **Publish release**.

The full guide is in [docs/RELEASING.md](docs/RELEASING.md); it covers the token, a public releases repo, signing and the optional GitHub Action. Before your first release, set `owner`/`repo` under `build.publish` in `package.json`.

## Troubleshooting

| Problem | Fix |
|---|---|
| "Processing engine failed to start" | In dev, run `npm run setup:engine`. In an installed app, reinstall, because antivirus software sometimes quarantines `resources/engine`. Check **Panel → Output**. |
| Busy backgrounds leave clutter | Install an AI model (**AI Models**). *Classic* only handles plain walls. |
| Slow on an old PC | Keep **Adapt to this PC** on, use the model that **AI Models** recommends (BiRefNet Lite or MODNet), set **Settings → Working resolution** to Fast, and keep **Preload model** on. |
| The log says `Adapted to this PC`, or a photo is softer than the resolution I chose | The app lowered the settings because this PC has little memory or the photo ran out of memory. The log line says what was lowered and why. To run exactly what you chose, turn off **Settings → Processing → Adapt to this PC**. A photo that then runs out of memory fails instead of being retried. |
| Hair looks the same with the add-on downloaded | The add-on runs only in **Maximum** quality, only on PCs of class A and B, only on a plain wall and only with **Fine-hair matting** on. **AI Models → Add-ons** says which of these is missing, and **Help → Show Output Log** has a line `Fine-hair matting skipped: …` when it was tried and not used. |
| Warning *The background is not a plain wall…* | No AI model was used (none is installed, or none fitted into memory), and the Classic method cannot handle this background. Install a model in **AI Models** (the recommended one for this PC is marked). |
| Print comes out the wrong size | Print the calibration sheet (**Print → Calibrate**). Make sure the driver's paper size matches and "fit to page" is off. |
| Prints look dark, flat or dull compared with the screen | **Print → Printer Colour…**: choose a preset, print the colour test sheet on your paper and adjust the tone trim, or import a printer profile. Export the sheet as PDF/JPG and print that file with the driver's colour management **off**. The Print button is unchanged and cannot use a profile. Regular-photo sizes only: ID photos are never adjusted. |
| The white background prints grey or tinted | **Colour → Check paper white** in the sheet editor (or **Print colour → Paper-white check**) reads the photo and says whether the wall is paper white. For an ID photo fix the exposure or background, not the printer. |
| Importing a printer profile fails | Only RGB printer profiles (`.icc`, `.icm`) are accepted. CMYK, scanner and damaged files are refused with a message that says why. |
| Enhance to 2K says it needs a model | **AI Models → Add-ons**: download *Real-ESRGAN General (small)* (about 5 MB). The large model is for class A and B PCs only. |
| Enhance to 2K skipped a photo | *ID photo*: passport, visa and other ID sizes are locked. Choose a regular-photo size for it (**Settings → Photo sizes**), or enhance a file from disk. *Already big enough*: a picture that is nearly 2K or 4K is left alone; choose 2× or 4K. |
| Enhance to 2K says it needs more memory than is free | Close other programs, or choose a smaller size (2× or 2K instead of 4K). The page shows the memory needed and the memory free now. |
| GPU not used | **Settings → Compute device = GPU**. On Windows this needs DirectX 12 (most GPUs from 2016 onwards). The status bar shows the active provider. |
| "Not enough memory" / DirectML errors, or a model shows **runs on CPU** | The model is bigger than this PC's graphics memory (common on laptops with Intel/AMD integrated graphics). The app re-runs that photo on the CPU automatically and remembers this for that model, so the quality stays the same and it is only slower. BiRefNet Lite or MODNet often fit on the GPU. After a driver update or new graphics card, use **AI Models → Retry GPU**. |
| BiRefNet says the graphics card ran out of memory on a laptop that has an NVIDIA/AMD card **and** an Intel chip | Windows may have given the app the small integrated chip (Task Manager → Performance lists them as GPU 0, GPU 1). **Settings → Graphics card** is Automatic (asks for the strongest card); if that still picks the wrong one, try Card 1, Card 2. Changing it lets every model try the graphics card again. If it is still the same on the strong card, the model really is too big for its memory and the CPU result is identical, only slower. |
| "Couldn't check for updates" | *No installable release has been published yet* means the release is still a draft or is missing `latest.yml`. Publish it. A 404 means the releases repo is private or `build.publish` points at the wrong repo. |
| `better-sqlite3` error after updating Electron | `npx electron-builder install-app-deps`. The app falls back to Node's built-in SQLite meanwhile. |

## Licence

ePhotography Studio is released under the **MIT licence**. The text is in [LICENSE](LICENSE), and the installer shows it before installing.

AI models are not part of this repository. The app downloads each one on request, and each keeps the licence its authors published:

| Model | Licence | Notes |
|---|---|---|
| BiRefNet Portrait | MIT | Best hair detail, about 930 MB |
| BiRefNet Lite | MIT | Smaller, about 215 MB |
| IS-Net General | Apache-2.0 | |
| U²-Net Human | Apache-2.0 | |
| MODNet Portrait Matting | Apache-2.0 | About 25 MB, the model for basic PCs |
| ViTMatte Small (fine hair) | Apache-2.0 | Optional add-on, about 100 MB. The model card says Apache-2.0; it was trained on the Distinctions-646 matting dataset, whose own terms are for research use (see below) |
| Real-ESRGAN General (small) | BSD-3-Clause | Optional add-on of Enhance to 2K, about 5 MB. The licence of the Real-ESRGAN code and weights; the file is a community ONNX conversion, hosted on Hugging Face |
| Real-ESRGAN x4plus (large) | BSD-3-Clause | Optional add-on of Enhance to 2K for strong PCs, about 64 MB (to be confirmed when the hash is pinned). Same licence and the same kind of conversion |

The weights are used under the licence on each model's page. Some of the training datasets behind matting models carry research-only terms of their own. That is a grey area for the models themselves and does not change the licence of this project's code, but read a model's terms before you add it, and take advice before you distribute the app commercially. BRIA RMBG is not included because its weights are non-commercial.

<!-- readme-sync-bot:checklist:start -->
## 📋 Recommended Sections Checklist

_The bot can't write these automatically — they need your judgment, not a diff. This list updates itself as you add them:_

- [ ] Author / Contact
- [ ] Contributing Guidelines
- [ ] Acknowledgements
- [ ] Deployment
<!-- readme-sync-bot:checklist:end -->
