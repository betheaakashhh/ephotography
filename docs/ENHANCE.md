# Enhance to 2K (2.7.0)

A small or soft photo that has to be printed large or shown on a big screen does not get better by stretching it. **Enhance to 2K** uses an AI upscaling model that runs on this PC to make the picture bigger and add believable detail. This page says how to use it, what it keeps and drops, what it will not do, and what was and was not tested.

## The short version

1. Download an upscaling model once: **AI Models → Add-ons → Real-ESRGAN General (small)**, about 5 MB. On a strong PC (class A or B) you can also download **Real-ESRGAN x4plus (large)**, about 64 MB, for finer detail.
2. Open **Edit → Enhance to 2K…** (or the command palette).
3. Add pictures: select finished photos in the library and press **Add selected library photos**, and/or press **Add files…** for any picture on the computer.
4. Choose **2×**, **2K** or **4K**, and JPEG or PNG.
5. Press **Preview** to look at one small part (face, hair, centre, clothes) enlarged the ordinary way next to the model's version. It takes a few seconds, not minutes.
6. Press **Enhance**. For one picture you choose the file name; for several you choose a folder. **Your originals and the library are never changed**: every result is a new file. In a folder, a name that is already taken gets `(2)` and nothing is overwritten; with the single-file save dialog, replacing a file happens only if you confirm it there.

## What the model does, and what to watch

The model draws detail that was not in the photo: hair, skin texture, fabric. It usually looks better than a plain resize, but it is a **guess**. Look at faces, eyes, teeth and hair closely before you give the result to a customer. A very soft or very small face can come out with an expression or texture that the person never had. That is why the preview exists, and why ID photos are locked (below).

## Sizes

| Choice | Result |
|---|---|
| **2×** | Both sides doubled. |
| **2K** | The long side becomes 2048 px. |
| **4K** | The long side becomes 4096 px. |

- A picture that is already at least 95 % of the target is **left alone** (it says so; nothing is saved). 2× is never skipped.
- The result is never larger than **8192 px** on the long side or **64 million pixels**. A choice that would go over says so before you start.
- Pictures with a side under 16 px, or a short side under 8 px, are refused: there is nothing to enlarge.
- **2× is exact; 2K and 4K are very slightly softer at tile borders.** The model works in 4× steps and the picture is cut into tiles. At 2× each tile is shrunk by a whole number, so the result is exactly what one piece would give. At 2K and 4K each tile is resized to its own place on its own; compared with resizing the whole picture in one piece, very fine texture can differ a little (at most 9 of 255 levels, 0.14 on average, in a test with blurred random noise and the stand-in network) and a tiny step can sit on a tile border. It has not been looked at with real Real-ESRGAN output.

## Library photos and files from disk

- **A library photo** is enhanced from its **finished result**, composed fresh at your print resolution (**Settings → print DPI**, 300 by default) for the size it has in the library: the background, the crop, the edits and the caption are all included. The library's own files are not touched; the scratch copy is deleted when the run ends. The library must have the photo finished (background removed).
- **A file from disk** can be JPEG, PNG, WebP, BMP or TIFF. Its EXIF rotation is applied. A file that lives inside the app's own library folders (`photos`, `originals`, `sheets`) is refused as a file, so that nobody walks round the ID lock with a copy: add that photo from the library list. Your own `exports` folder is yours and is fine.
- **Where results go.** One picture: you choose the file in a save dialog (it asks before replacing a file, and a name that the dialog completes with `.jpg` or `.png` and that already exists gets `(2)` instead of being replaced). Several: you choose a folder. A result is written under a temporary name and renamed at the end, so a full disk or a removed memory stick never leaves half a picture, and it is never saved over the picture it came from. File names keep the letters of any script (Hindi, Tamil, Bengali and so on); only a real picture ending (`.jpg`, `.png` …) is cut off, so `Dr. Rao` stays `Dr. Rao 2K.jpg`.

## What the result keeps and drops

| | |
|---|---|
| Colour profile (ICC) | **Kept** when it is an RGB profile (written into the new file). A CMYK or grey picture becomes an RGB result, so its profile is dropped rather than written next to colours it does not describe. |
| Print resolution (DPI) | **Kept, scaled by the enlargement** (only when the file really has one; a file without it gets none) so the physical size stays the same: a 4×6 in photo at 300 DPI enlarged 2× is 600 DPI, still 4×6 in. |
| Transparency | **Kept for PNG**, also a PNG whose transparency is one single colour. A JPEG cannot hold transparency, so it is flattened onto white. |
| EXIF (camera, date, location) | **Not copied.** |
| The original | **Never changed.** |

## ID photos are locked, for library photos

Passport, visa and other ID rules ask for the photo as taken, so enhancing is off for them. This is the same lock as the printer colour settings (2.6.0):

- Every built-in size is an ID size, and so is every custom size saved before 2.6.0.
- A custom size is a regular photo only if you turned on **Regular photo (not an ID or passport photo)** in **Settings → Photo sizes**.
- A library photo with an ID size shows **ID photo** in the list and is skipped, whatever you press. The lock is checked again in the main process and the engine is never asked, so it is not only a greyed-out button.

**Files from disk are not locked.** The app cannot tell whether a loose JPEG is an ID photo, so the lock cannot apply. It is your decision; the page says so.

## Which model, and which PCs

| Model | Size | What it is for |
|---|---|---|
| **Real-ESRGAN General (small)** (`realesr-general-x4v3`) | about 5 MB | Fast; runs on any PC, even without a graphics card. |
| **Real-ESRGAN x4plus (large)** (`realesrgan-x4plus`) | about 64 MB | Finer detail in hair, eyes and fabric; about 4 times slower and needs more memory. **Class A and B PCs only**: the engine refuses it on a basic PC even if somebody turns it on. |

The setting **Enhance model** (Settings, or the Model box on the page) is **Automatic** by default: the large model where this PC can run it and it is downloaded, otherwise the small one. The page says which model it will use and why.

Both models are BSD-3-Clause. Neither is bundled in the installer; they are downloads like the other add-ons, so the installer does not get bigger.

## Memory, speed and a basic PC

The picture is enlarged in **tiles**, so the memory used grows with the size of the result, not with the size of the network's view. Each tile is enlarged with a margin of real picture around it that the network sees but whose answer is dropped, so no seams show.

- The page shows, for every picture, the result size and, when it matters, the memory it needs against the memory that is free **now**. If it does not fit it says so, and it does not start.
- Tile size depends on the PC class (A 320, B 256, C 192, D 128 px for the small model; 60 % of that for the large one).
- The graphics card is used when there is one. If it runs out of memory, **that run** continues on the processor (it says so); on the processor, a tile that runs out of memory is halved and the picture is started again, down to 64 px.
- **The honesty check.** Each enlarged tile is shrunk back and compared with the original. If it differs more than it should, that picture is not saved and the page says *"the upscaling model's picture does not look like the original … so it was not used. The model file may be damaged or the wrong one"*, rather than saving something wrong.
- **Known limits.** Stop sent in the second after the engine has crashed and is restarting is only noticed before the next picture, not in the middle of the current one. A crash in the middle of saving can leave a `<name>.part` file in the folder you chose; it is safe to delete. Sizes of 8× and more (a very small picture to 2K) show the tile-border differences described above.
- **Stop** works at any time: before a picture starts, while a library photo is being prepared and in the middle of a picture. Scratch files are removed picture by picture, so a long batch of 4K results does not fill the system drive.

Time depends on the size and the PC. These are first estimates, not measurements: a few seconds for a passport-sized photo on a strong PC, a few minutes for a 4K result on a basic one.

## What was and was not tested

Tested in the repo (automated: 73 engine tests, 24 main-process tests and 6 shared tests for this feature): the size rules and limits; the tiling (at whole-number scales the result is exactly the same as enlarging the whole picture in one piece and no seam appears at tile borders, using a stand-in network that cannot hide a seam; at 2K and 4K the size and the coverage are exact, see above for the small differences); fixed-size and flexible models; 16-bit pictures; transparency; EXIF rotation; colour profile and DPI kept; the honesty check; graphics-card fallback and the memory fallback; cancellation, also while a photo is still being prepared; the ID lock (a mutation test confirmed the tests fail when the lock is removed); that the library files are untouched and the scratch files are removed, also when removal fails; that the tool never stays stuck on "already running"; and that a result is never saved over its source. The model registry check covers both models. Two reviewers who had not seen the work read it, one an earlier version and one the rebuilt code; every real problem they found was fixed and has a test (a missing resolution, a CMYK profile, replacing a file on Linux, upper and lower case in the library-folder guard, the CPU-thread setting, a result that would replace its own source being caught late).

**Not tested here:**

- **The real Real-ESRGAN models were not run.** The tests use a small stand-in ONNX network that enlarges by repeating pixels, because the models cannot be downloaded in the build environment. The quality of the output, the speed and the memory numbers are therefore **unmeasured**. The tile sizes and memory estimates are first guesses.
- Model links, sizes and checksums are **not verified until `npm run pin-models` has been run** on a PC with internet access (see `docs/RELEASING.md`).
- No real graphics card (DirectML) was used.
- The packaged Windows engine (PyInstaller) was not built in this environment.
- The screen was checked on the demo backend, not inside the real Electron app.

## For developers

- Engine: `engine/ephoto_engine/enhance.py` (size plan, tile maths, the `Upscaler` ONNX wrapper, `enhance_array`, the honesty check, file reading and writing, the RPC methods). RPC: `enhance.plan` (light), `enhance.run` and `enhance.preview` (heavy). `models.verify` loads the upscalers too; `engine.unload` drops them. `hardware.TIERS[...].enhance_big` decides who may run the large model, and `engine.info` reports it in `caps.enhanceBig`.
- Model kinds are in `UPSCALE_KINDS` (`srvgg`: the compact network, `rrdb`: the large one). The registry (`shared/models.json`, list `upscale`) has `kind` and `variant` (`small` or `large`); a test checks that the two agree. `scripts/check-models.mjs` reads the engine's kinds.
- Main process: `electron/services/enhance.js` (`EnhanceService`: choice of model, per-item planning, scratch composition of library photos, the run loop and its progress events, cancel, sweep of stale scratch folders), `ModelManager.resolveUpscale`, `Library.finishedSize`, and the `enhance.*` API methods in `electron/ipc.js`.
- Shared: `shared/enhance.js` (targets, the ID lock `enhanceLock`, `chooseModel`, file naming, wording), `shared/model-roles.js`.
- UI: `renderer/src/editors/EnhanceEditor.jsx` and the add-on cards in `ModelsEditor.jsx`. The demo backend (`renderer/src/mock/mockApi.js`) has matching `enhance.*` endpoints.
- Adding a model: put it in `shared/models.json` under `upscale` with the right `kind` and `variant`, run `npm run pin-models`, and run the tests. A new kind of network needs an entry in `UPSCALE_KINDS` (the engine only runs kinds it knows).
