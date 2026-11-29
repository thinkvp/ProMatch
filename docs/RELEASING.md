# Releasing

Releases are GitHub releases on [thinkvp/ProMatch](https://github.com/thinkvp/ProMatch). The
panel's update check (`src/panel/update.ts`) asks GitHub's API for the latest one without
signing in, so **the repo has to stay public**: GitHub answers 404 for a private repo.

## One-time setup

- **Inno Setup 6:** `winget install JRSoftware.InnoSetup`.
- **The panel** is the UXP plugin, packaged as a `.ccx` (`npm run package:uxp`, which both
  installers run). Since 0.4 there's no CEP panel, so no ZXPSignCmd or certificate: a `.ccx`
  isn't signed by us (Adobe signs plugins distributed through Exchange). The installers hand it
  to Adobe's Unified Plugin Installer Agent for the signed-in user, check the plugin's folder
  appeared (the agent exits 0 even when it fails), and otherwise point to the `.ccx` to
  double-click.
- **The effect:** see `native/PLAN.md` for the SDKs and toolchain.
- **macOS** (on the Mac): the Command Line Tools (`xcode-select --install`), CMake, Node, and the
  macOS AE and Premiere Pro SDKs in `native/sdk/` ([MAC.md](MAC.md)).
- **No Apple Developer ID**, like Syncitol and Unphased: the effect carries an ad-hoc signature
  and the `.pkg` isn't notarized, so users allow it once ([INSTALL.md](INSTALL.md#macos)).

### Mac installer on GitHub Actions

[`.github/workflows/mac-pkg.yml`](../.github/workflows/mac-pkg.yml) builds the `.pkg` on a
GitHub-hosted Mac, so a release needs no Mac of our own. Publishing a release builds its tag and
attaches `ProMatch-<version>-mac.pkg`. It can also be run by hand (Actions ▸ Mac installer ▸ Run
workflow) on any branch; the `.pkg` is then a workflow artifact. It runs the typecheck and tests,
builds the universal effect (and stops if the Metal path is missing), checks the Metal kernel
against the CPU, and packages the effect with the UXP panel. A test build can carry its own
version (`-f test_version=0.3.215`). It can't run the effect, so a Mac is still needed for the
install test.

Set it up once, all from the Windows PC:

1. **The SDKs, in a private repo** (done 2026-11-05: `thinkvp/promatch-mac-sdk`, the
   `PROMATCH_SDK_REPO` in the workflow). Adobe's licence keeps them out of this public one. It
   holds `aesdk/` and `prsdk/` as in `native/sdk/` on the PC: those downloads include the Mac
   files (Xcode projects, `.metal`, `AE_General.r`). To update it, copy a new `native/sdk/` over
   a clone (`git config core.longpaths true` first: some SDK paths are long), commit and push.
2. **A read-only token for it:** on GitHub, Settings ▸ Developer settings ▸ Fine-grained tokens,
   with repository access to `promatch-mac-sdk` only and **Contents: Read-only**. Save it as a
   secret of this repo (it asks for the value):

   ```bash
   gh secret set PROMATCH_SDK_TOKEN --repo thinkvp/ProMatch
   ```

   Fine-grained tokens expire: renew it (same command) when the job says it can't check out
   the SDKs.
3. **A trial run** from `main`, before the first release:

   ```bash
   gh workflow run mac-pkg.yml --repo thinkvp/ProMatch -f ref=main
   ```

   ```bash
   gh run watch --repo thinkvp/ProMatch
   ```

   The `.pkg` is under the run's artifacts.

## Each release

1. Update `CHANGELOG.md`: rename **Unreleased** to the new version.
2. Set the version (package.json; the UXP manifest and the effect take it from there):

   ```bash
   npm run version:set 0.2.0
   ```

3. Build and test the effect (`native/PLAN.md`; on the Mac, [MAC.md](MAC.md)), then run the checks:

   ```bash
   npm test
   ```

4. Build the installer:

   ```bash
   npm run package:win
   ```

   This writes `release/ProMatch-0.2.0-win-setup.exe`, and `release/release-notes.md` from the
   version's changelog section. It stops if `native/out/ProMatch.aex` is older than anything in
   `native/src` (rebuild it, or set `PROMATCH_ALLOW_STALE_AEX=1` if that's intended). It also
   makes `release/ProMatch-0.2.0-uxp.ccx`, the panel on its own, for panel-only updates.

   The Mac `.pkg` is built by GitHub Actions when the release is published (step 7). To build
   it on a Mac instead, from the same commit: build the effect (`cmake --build native/build`),
   then

   ```bash
   npm run package:mac
   ```

   This writes `release/ProMatch-0.2.0-mac.pkg`.
5. Install it on a clean machine (or a VM) with no dev junctions, and check: the panel opens,
   Capture, Auto and Apply work, the effect renders, and the uninstaller removes both. Also
   check an upgrade over a pre-0.4 install removes the CEP panel. On the
   Mac, download the `.pkg` from a draft release (so it is quarantined, as for users), allow it
   as INSTALL.md says, and check the render bar is yellow.
6. Commit, tag and push the source:

   ```bash
   git commit -am "Release 0.2.0"
   ```

   ```bash
   git tag v0.2.0
   ```

   ```bash
   git push origin main --tags
   ```

7. Publish the release, with the changelog section as notes:

   ```bash
   gh release create v0.2.0 release/ProMatch-0.2.0-win-setup.exe --title "ProMatch 0.2.0" --notes-file release/release-notes.md
   ```

   Publishing starts the **Mac installer** workflow, which attaches
   `ProMatch-0.2.0-mac.pkg` to the release in about ten minutes:

   ```bash
   gh run watch --repo thinkvp/ProMatch
   ```

   (A `.pkg` built on a Mac instead goes up with
   `gh release upload v0.2.0 release/ProMatch-0.2.0-mac.pkg`.)

   The tag must be `v` + the version. Panels see it within a day, or at once when the version
   number at the bottom of the panel is clicked.

## Dev machine notes

On the Mac, `npm run link` makes `~/Library/Application Support/Adobe/CEP/extensions/ProMatch`,
and the effect is linked as `/Library/…/MediaCore/ProMatch.plugin` → `native/out/ProMatch.plugin`
([MAC.md](MAC.md)). The `.pkg` replaces that link with a real copy, so before testing an
installer, remove the user-folder link (or Premiere sees two panels), and afterwards put both
links back; the commands are in [MAC.md](MAC.md#dev-install).

On Windows, `npm run link` makes a per-user junction `%APPDATA%\Adobe\CEP\extensions\ProMatch`, and
`native/PLAN.md` a junction `MediaCore\ProMatch` → `native\out`. With the installer also
installed, Premiere sees two copies of the panel with the same ID. Remove the junction (or
uninstall) before testing an installer build, and put it back afterwards.
