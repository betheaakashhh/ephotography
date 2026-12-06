# The Windows installer

Dark neutral background, one emerald accent. Steps: **Welcome → License (must accept) → Options → Installing → Finish**. The uninstaller has Welcome → Removing → Done. Done steps show a green check, the current step is white, upcoming steps are dim.

## Files

| File | What it does |
|---|---|
| `build/installer.nsh` | All NSIS customisation: colours, pages, progress bar, uninstaller. **Keep it saved as UTF-8 with BOM** (see below). |
| `build/installerSidebar.bmp`, `uninstallerSidebar.bmp`, `installerHeader.bmp` | Artwork. Made from `build/icon.png` by `npm run installer:art`. Committed, so building needs no Python. |
| `scripts/build-installer-art.py` / `.mjs` | Makes the three BMPs. Needs Pillow (`python -m pip install pillow`). |
| `scripts/apply-installer-config.mjs` | Adds the installer settings to `package.json` and changes nothing else. Safe to run twice. |
| `electron/test/installer.test.mjs` | Part of `npm test`. Checks the BOM, balanced blocks, page functions, artwork and `package.json`. |
| `.editorconfig` | Tells editors to keep the BOM on `*.nsh` files. |

## Apply to a project

```bash
node scripts/apply-installer-config.mjs     # edits package.json: build.nsis + the installer:art script
npm test
npm run dist:win                            # builds the installer in release/
```

The installer and uninstaller exe icons come from `win.icon` (`build/icon.png`).

## The UTF-8 marker (BOM)

`installer.nsh` contains the symbols ✓ ● ○ and ·. NSIS reads a source file as ANSI unless it starts with the three bytes `EF BB BF`. Without them the symbols show as `âœ“`. Some editors and upload tools remove the marker when they save, so `npm test` fails if it is missing.

In VS Code: open the file, click **UTF-8** in the status bar → **Save with Encoding** → **UTF-8 with BOM**. Or install the EditorConfig extension, which reads `.editorconfig`.

## Decisions that change behaviour

- **Per-user install only.** The "Anyone / Only me" page is skipped (`customInstallMode`). Delete that macro, both spellings, to get it back.
- **The folder is chosen on our Options page**, so `allowToChangeInstallationDirectory` is `false`. The page always keeps the `\ePhotography Studio` sub-folder so the uninstaller can never remove a folder you chose. It shows the folder of an existing install when there is one.
- **All three first pages come from one hook** (`customWelcomePage`). An earlier draft put the Options page in `customPageAfterChangeDir`, which electron-builder may only call when the stock folder page is on. That would have dropped the page.
- **Launch after install** starts the installed program, not a shortcut, so it still works when both shortcuts were switched off.
- **License text** comes from the repo `LICENSE`, which is the MIT licence (`package.json` says `"license": "MIT"`; `npm test` fails if the two disagree). If the file is missing the License step is skipped and the build prints a warning. To show another text, change `EP_LICENSE_FILE` at the top of `installer.nsh` (plain ASCII, under 8000 characters, which is the NSIS string limit). Do **not** add `build/license.txt`: electron-builder would then add its own license page as well.
- **Silent installs and auto-updates** skip the custom pages and keep both shortcuts.
- **English only.** The wizard text is not translated.
- `warningsAsErrors` is `false` while you iterate. Read the build output for `warning` lines, fix them, then set it to `true`.

## Status

The NSIS script has never been compiled by the person who wrote it: it was checked for balanced blocks and written against the electron-builder hooks, but only a Windows build proves it. The tests in `installer.test.mjs` catch the cheap mistakes only.

### First build: what to look at

1. `npm run dist:win` ends without an `error` line. If not, send the first `error` line.
2. Run the installer (not silently). The wizard shows Welcome → License → Options → Installing → Finish, the symbols ✓ ● ○ are drawn correctly, and the window has dark buttons and a dark title bar. Dark buttons need Windows 10 1809 or newer.
3. **Next stays disabled on the License page until the box is ticked.** Going Back from Options and Next again keeps the tick.
4. **The Options page shows your existing folder** when you install over an older version. If it shows a different folder, stop: a second copy would be installed.
5. Switch both shortcuts off, finish, press **Launch**: the app must start.
6. The uninstaller shows its own dark pages and removes only the program folder. Photos and settings stay.
7. Install a build with a higher version over it silently (the auto-updater does this): no custom pages appear, shortcuts stay.

If a control stays light or unreadable on one page, tell me which page. If the outer window is not dark at all, the `MUI_CUSTOMFUNCTION_GUIINIT` hook was already taken by electron-builder and the skin needs another entry point.

## If the build fails

| Message | Fix |
|---|---|
| `macro "customInstallmode" already defined` | Delete the second `customInstallMode` block (the lower-case one). |
| `Variable "$x" not referenced` or `not declared` | A name changed in your electron-builder version. Send the line. |
| Symbols show as `âœ“` | The BOM is missing. See above. |
