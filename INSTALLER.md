# ePhotography Studio installer redesign

Dark neutral background, one emerald accent, no neon.
Flow: Welcome -> License (must accept) -> Options -> Installing -> Finish. Uninstall: Welcome -> Removing -> Done.
Done steps show a green check; the current step is white; upcoming steps are dim.

## Files (paths are relative to the repo root)
| File | What it does |
|---|---|
| `build/installer.nsh` | All NSIS customisation (colours, pages, progress bar, uninstaller). Keep it saved as UTF-8 **with BOM**. |
| `scripts/build-installer-art.py` / `.mjs` | Builds `installerSidebar.bmp`, `uninstallerSidebar.bmp`, `installerHeader.bmp` from `build/icon.png`. |
| `package.nsis.json` | The `nsis` block and npm script to merge into `package.json`. |

## Apply
1. Copy the files into the repo and merge `package.nsis.json` into `package.json`.
2. `python -m pip install pillow` (once), then `npm run installer:art`. Commit the three generated `build/*.bmp` files.
3. `npm run dist:win`.

The installer and uninstaller exe icons come from `win.icon` (`build/icon.png`) automatically.

## Decisions that change behaviour
- **Per-user install only.** The "Anyone / Only me" page is skipped via `customInstallMode`. Delete that macro (both spellings) to get it back.
- **Folder choice moved to the Options page**, so `allowToChangeInstallationDirectory` is now `false`. The page always keeps the `\ePhotography Studio` sub-folder so the uninstaller can never remove a user folder.
- **License text** is read from the repo `LICENSE` (MIT). `package.json` says `"license": "UNLICENSED"`, so decide which one is true. To show an EULA instead, change `EP_LICENSE_FILE` at the top of `installer.nsh` (ASCII .txt, about 4000 characters max). Do **not** add `build/license.txt`: electron-builder would then add its own license page too.
- Silent installs and auto-updates skip the custom pages and keep both shortcuts.
- Installer text is English only (electron-builder builds a multi-language installer by default).
- `warningsAsErrors` is `false` while you iterate. Read the build output for `warning` lines, fix them, then remove that line.

## Status
Not compiled on Windows. I checked the hook names against electron-builder's NSIS templates and linted the file for balanced blocks, but the NSIS build itself is untested. The art script was run and its BMPs inspected (24-bit, correct sizes). If the first build fails, send me the first `error` line.

Likely first-build problems:
- `macro "customInstallmode" already defined` -> delete the second `customInstallMode` block.
- Dark buttons need Windows 10 1809+ or 11; older Windows keeps light buttons.
- A control that stays light or unreadable on one page -> tell me which page.
