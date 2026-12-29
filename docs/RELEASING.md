# Releasing an update

Every installed copy of ePhotography Studio checks your GitHub releases. It checks 15 seconds after start and then every 6 hours.

When a newer version is published, it works like VS Code:

1. The installer downloads in the background. The status bar shows the progress.
2. A notice says **"Version X is downloaded. Restart to finish updating"** with **Restart now** and **What's new** buttons. The gear icon gets a badge, and the status bar shows **Restart to update**. If the user ignores it, the update installs the next time they close the app.
3. On the first start after the update, a **Release Notes** tab opens by itself. It shows the text you wrote in the GitHub release. If someone skipped versions (2.0.0 → 2.2.0), the notes for 2.1.0 and 2.0.1 appear underneath under **Also in this update**.

So the release text you write on GitHub is exactly what your users read.

---

## One-time setup

1. **Pick the repository that holds the releases.** Open `package.json` → `build.publish` and set `owner` / `repo`:

   ```json
   "publish": [{ "provider": "github", "owner": "betheaakashhh", "repo": "ephotography", "releaseType": "draft" }]
   ```

   The releases must be **public**. The app downloads installers and reads release notes without a password. If you want to keep the source code private, create a separate public repo just for releases (e.g. `ephotography-releases`) and point `repo` at it. The source code does not need to be in it.

2. **Create a token** so electron-builder can upload the installers:
   GitHub → Settings → Developer settings → Personal access tokens.
   - A **fine-grained** token with *Contents: Read and write* on the releases repo, or
   - a **classic** token with the `repo` scope.

   Keep it out of the code. Set it only in the terminal you build from (see below), or as a repository secret for the GitHub Action.

3. Optional: under **Settings → Updates**, users can choose:
   - **Download automatically** (default);
   - **Ask before downloading**;
   - **Off**.

   They can also turn the release-notes tab off there, or turn on **Get beta versions**.

## Every release

1. **Bump the version** in `package.json` (it must be higher than the last release):

   ```bash
   npm version 2.1.0 --no-git-tag-version
   ```

2. **Build and upload on Windows.** The engine is Python and has to be built on the OS it targets.

   ```powershell
   $env:GH_TOKEN = "github_pat_..."     # PowerShell; cmd: set GH_TOKEN=...  bash: export GH_TOKEN=...
   npm run release:win
   ```

   This builds the UI and the engine, makes the installer and creates a **draft** release `v2.1.0` on GitHub. It uploads three files:

   | File | What it is |
   |---|---|
   | `ePhotography-Studio-Setup-2.1.0.exe` | the installer |
   | `ePhotography-Studio-Setup-2.1.0.exe.blockmap` | lets later updates download only the changed parts |
   | `latest.yml` | what installed apps read to find the new version |

   Don't delete or rename these files. Without `latest.yml`, installed apps can't see the update. For macOS / Linux, run `npm run release:mac` / `npm run release:linux` on those machines. They upload into the same draft.

3. **Write the release notes** on GitHub: Releases → the `v2.1.0` draft → Edit.
   - Write normal Markdown: headings, lists, **bold**, links, tables, `- [x]` checklists and images by link.
   - GitHub's **Generate release notes** button works too. The app turns `@user`, PR and compare links into short labels (#12, v2.0.0...v2.1.0).
   - A layout that reads well in the app:

     ```markdown
     ## Highlights
     - **Guided cloud setup** - pick Google Drive or OneDrive and follow the steps.

     ## Improved
     - Faster batch processing on 4-core PCs

     ## Fixed
     - Printing 2×2 in visa photos on A4
     ```

   - Raw HTML is not shown in the app (for safety), so stick to Markdown.

4. **Publish the release.** Until you press *Publish release*, it is a draft, and nobody gets the update. After publishing, installed apps pick it up within 6 hours, or straight away via **Help → Check for Updates…**.

   To test with a few people first, tick **Set as a pre-release**. Only users who turned on *Settings → Updates → Get beta versions* will get it.

### Fixing a bad release

- Notes typo: edit the release on GitHub. The tab always fetches the current text (and keeps a copy for offline use).
- Broken build: publish a new, higher version (e.g. 2.1.1). Users only move forward, so deleting a release does not uninstall it from PCs that already updated.

## Optional: let GitHub build it for you

`.github/workflows/release.yml` builds the Windows installer on GitHub's servers when you push a tag:

```bash
npm version 2.1.0 --no-git-tag-version
git commit -am "v2.1.0" && git tag v2.1.0 && git push && git push --tags
```

The workflow checks that the tag matches `package.json`, then runs `npm run release:win` and leaves a draft release for you to write up and publish.
Running it by hand (**Run workflow**) on a branch only builds the installer; nothing is uploaded.

- **Releases in the same repo as the workflow:** nothing to set up.
- **Releases in a separate repo:** add your token as a repository secret named `RELEASE_TOKEN`.

## What is checked before a release is built

The `Release` workflow stops before it builds anything if one of these fails:

1. **Model hashes** (`node scripts/check-models.mjs --strict`): every model in `shared/models.json` needs a pinned sha256. Fix: `npm run pin-models` on your PC, then commit `shared/models.json`.
2. **All tests** (`npm run test:all`): the JavaScript tests, the engine unit tests and the model registry check. The same tests run on every pull request into `main` (`.github/workflows/ci.yml`), so a problem shows up before the merge.

`npm run release:win` on your own PC runs the hash check first as well. The tag must still match the version in `package.json`. Bump the version with `npm version x.y.z --no-git-tag-version`: it also writes the version into the engine (`scripts/sync-version.mjs`).

## The installer

The installer's look and pages are described in [INSTALLER.md](INSTALLER.md). Two things matter when you release:

- **Build it once on Windows before you tag.** `npm run dist:win` compiles the installer script. The GitHub build does the same, so a mistake in `build/installer.nsh` would only show up there, after the tag.
- **Check the BOM.** `npm test` fails if `build/installer.nsh` lost its UTF-8 marker.

## Platform notes

- **Windows** auto-update works without code signing. Without a certificate, SmartScreen shows "Windows protected your PC" on the *first* install. Users click *More info → Run anyway*. Later updates install silently. A code-signing certificate removes the warning; set `CSC_LINK` / `CSC_KEY_PASSWORD` when building.
- **macOS** auto-update needs the app to be **signed and notarized** (an Apple Developer account). Unsigned Mac builds still run, but users must download each new version themselves. The Release Notes tab and the "new version available" notice still work.
- **Linux**: the AppImage updates itself. `.deb` users install the new `.deb`.
- The app reads release notes from the public GitHub API. That API allows 60 requests per hour per network without a token. The app only asks when the tab opens and caches the answer, so this is never an issue in practice.

## How it works (for developers)

- `electron/services/updater.js` wraps `electron-updater`:
  - states: idle → checking → available → downloading → ready, plus none, error and disabled;
  - it finds the repo in `resources/app-update.yml` (written from `build.publish` at build time), then in `build.publish`, then in the `repository` field of `package.json`. The Output log shows which one was used (`updates: owner/repo (from ...)`).
- Running from source (`npm run dev`), it can't install. It still checks the GitHub API and reports a newer release with a link.
- The first start after a version change is detected in `consumeVersionChange` (kv `app.lastVersion`). The renderer pulls it with `app.startupActions` and opens the `releaseNotes` tab.
- Release notes are fetched from `GET /repos/{owner}/{repo}/releases` (drafts never shown) and cached in `userData/release-notes.json`. They are rendered by the small safe Markdown parser in `renderer/src/lib/markdown.js`, which allows no raw HTML and only `http(s)`/`mailto` links.
- Tests: `electron/test/updater.test.mjs`, `renderer/test/markdown.test.mjs`.
