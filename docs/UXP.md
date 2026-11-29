# The UXP build

Adobe is replacing CEP with UXP in Premiere. It stops accepting new CEP submissions in Dec 2027,
turns CEP off by default in Dec 2028 and removes it in Dec 2029. This branch starts the port. The
CEP panel stays the shipping version until the UXP build can do everything below.

## How it's built

UXP's own canvas can't read or draw pixels (spikes/SPIKES.md U2). So the UXP plugin is a thin shell
around a **WebView**, which is full Chromium, and the panel runs inside it unchanged: the same
`index.html`, `css/` and `dist/panel.js` as the CEP build. Anything that needs Premiere or the
disk goes over UXP's message bridge to the plugin:

```
Premiere ── premierepro API ── src/uxp/ (host.js) ══ message bridge ══ WebView: the panel (src/panel)
                               premiere.ts  PM_*                      host.ts  → bridge.ts
                               files.ts     disk                      files.ts → bridge.ts
                               main.ts      router, theme
```

- `src/panel/bridge.ts`: the page side. It sends requests (`fs`, `host`, `shell`) and matches the
  replies.
- `src/panel/host.ts` runs the same `PM_*` calls on either platform: `evalScript` into
  `jsx/host.jsx` on CEP, the bridge on UXP.
- `src/panel/files.ts` replaces `node.ts`. Every disk call is async now, on both builds: CEP's
  Node wrapped in promises, or the bridge.
- `src/uxp/premiere.ts`: the `PM_*` jobs written with Premiere's UXP API.
- `src/uxp/files.ts`: disk primitives with UXP's `fs`.
- `src/uxp/main.ts`: answers requests, sends Premiere's panel colour, and writes a trace of the
  bridge to `uxp-host.log` in the data folder while a `uxp-trace` file exists there.

Both builds use the same data folder (`%APPDATA%\ProMatch`), so they share the calibrations and
the saved matches. While the UXP build is a preview it's called **ProMatch (UXP)** and keeps its
own session (`session-uxp.json`), so both panels can be open at once. It leaves Edit LUT requests
to the CEP panel while the CEP helper is running. Undo all three once UXP replaces CEP.

## Running it

```bash
npm run build:uxp
```

This builds the panel and the plugin into `dist-uxp/`. In UXP Developer Tools: **Add Plugin** →
`dist-uxp/manifest.json` → **Load**. The panel opens floating; it's also under
**Window ▸ UXP Plugins ▸ ProMatch (UXP)**. After a rebuild, press **Reload** on its row. The plugin's
console is under **Debug** there. To see the bridge traffic without the UI, create an empty
`uxp-trace` file in the data folder and reload: `uxp-host.log` then records every request.

To install it the way users will:

```bash
npm run package:uxp
```

This writes `release/ProMatch-<version>-uxp.ccx`. Creative Cloud installs it on a double-click, or
from the command line `UnifiedPluginInstallerAgent /install <file>.ccx` (in
`C:\Program Files\Common Files\Adobe\Adobe Desktop Common\RemoteComponents\UPI\UnifiedPluginInstallerAgent`).
`/remove "ProMatch (UXP)"` takes it out. Unsigned, it installed for Premiere 26.3.2 and 27.0, and
Premiere loads it at its next start. Unload the development copy in UXP Developer Tools first:
both use the plugin ID `com.promatch.uxp`. Installing removes the development entry from UXP
Developer Tools' list (add `dist-uxp/manifest.json` again afterwards). Reinstalling the same
version seemed to keep the old files (a rebuilt 0.3.2 ran without that day's changes), so bump the
version for each installed test build.

Without Premiere: serve the repo root (the `panel-static` preview) and open `/uxp/harness.html`.
It runs `dist-uxp/panel` with a stand-in plugin: an in-memory disk, plus a fake Premiere that
captures the two fixtures.

## Status (Premiere 26.3.2, 2026-11-28)

| | UXP build | Notes |
| --- | --- | --- |
| Panel UI, frames, loupe, scopes | **Works** | In the WebView |
| Connect, theme | **Works** | |
| Session restore, saved matches, test cases | **Works** | Through the bridge |
| Capture (camera alone) | **Works** | **Pixel-identical** to the CEP capture of the same playhead (0 of 2,073,600 pixels differ). Hides the tracks above, switches ProMatch's Amount off and puts both back, as in CEP. Each change adds undo steps |
| Auto (OpenCV, face models) | **Works** | In the WebView, through a script tag; 22 pairs in ~1.5 s |
| Edit LUT request → open match | **Works, can't come forward** | The UXP panel loads the match (tested with the CEP panel and helper out of the way; while the CEP helper runs, CEP handles it). Premiere's UXP has no way for a plugin to show its own panel (no `pluginManager`, no `entrypoints.getPanel`, 26.3), so a panel behind Effect Controls stays there until its tab is clicked |
| Apply | **Works** | Through the effect's **Link** (effect build 13+, below): adds the effect where missing, updates every clip already on the match, and the effect renders the link file. Another computer gets the LUT through **link files kept beside the project** (`ProMatch LUTs\Links`), which the panel copies in when it opens the project there (below) |
| Calibration (ACEScct etc.) | **Works** (same clip, same ACEScct sequence: the UXP and CEP calibrations are identical, all 14,739 values) | Geometry from Motion (by index) and the media size from project metadata. The pattern goes through the link, and the pattern capture isolates its clip. Scale to Frame Size as last saved (below); for a clip not in the file yet, both placements are tried |
| Fit the whole clip for a capture (16:9 in 9:16) | **Works** | Ported from host.jsx; Motion by index, points as fractions. Matches the reference capture (max 2/255 at edges). Scale to Frame Size as last saved (below), off for a clip not in the file yet. UXP can't switch it off for the capture as CEP does, so with it on Motion is scaled around the fitted frame instead: same framing, a little softer (tested: a 1920×1080 clip in 1080×1920, mean 1.3/255 from the CEP capture) |
| Sequence colour setup | **As last saved** | Linear compositing live; working space, tone mapping and gamut compression from the saved `.prproj` (`core/prproj.ts`), since UXP has none of them. The panel says when a sequence isn't in the file yet |
| Media colour space | **As last saved** | No UXP getter: from the saved `.prproj` (below), so the "still log" hint works. Null for a clip not in the file yet |
| Display Color Management | **Partial** | No UXP getter. Falls back to Premiere's prefs file, as in CEP |
| Reveal in Explorer | **Partial** | Opens the folder (UXP can't select the file) |

### Clips from the saved project

Scale to Frame Size and the media's colour space aren't in Premiere's UXP API, so the panel reads
them from the saved `.prproj` (`core/prproj.ts` `sequenceClipsFromProject`) and sends them with a
capture or a geometry request; the plugin matches them to the live clip by track and start (or by
name under the playhead, if it was trimmed). The chain, as Premiere 26.3 writes it: video track
group → `VideoClipTrack` → `VideoClipTrackItem` (Start, End) → `SubClip` → `VideoClip`
(`ScaleToFramePolicy` 1 when on, absent when off) → `VideoMediaSource` → `Media` → `VideoStream`
(`OriginalColorSpace`, and `OverriddenColorSpace` with `IsColorSpacOverridden`, sic, for an
override). Some media are described by code points ("1012,1001,1,Full,YCC,10-bit,Scene-Referred"
for an A7S III S-Log3 file): known ones are named as CEP names them, the rest by how they're
referred. Both are only as last saved, like the sequence colour setup: a clip added, moved or
changed since then isn't found or shows its old setting. A capture of a clip that isn't found says
so as the hint, in red, until it's captured again (`notSaved`): without its media colour space the
"still log" check can't run, and people don't read the Log.

The same reader gives each clip's Lumetri Color LUTs (Input LUT and Creative ▸ Look), from the
base64 `<Lumetri>` settings in the effect's first parameter: `<LUT>"C:\…\x.cube"</LUT>`, `""` when
none. The "still log" check counts any effect as a conversion except a Lumetri known to have no
LUT, so log media with an empty Lumetri on one side and a LUT on the other is caught. The LUTs
are used only while the clip has as many Lumetris as when last saved.

Whether Premiere converts log media itself also comes from the file: Color Manage Auto Detected
Log and Raw Media is `enableLogColorManagement` in the `ColorManagementSettings` JSON of the
sequence's video track group and of `ProjectSettings` (2 for off, seen in 26.3 and 27.0; 1 for on,
seen in 27.0; `core/prproj.ts` `logColourManagementFromProject`). A clip whose colour space was set by hand
(`IsColorSpacOverridden`) is converted whatever it says. With it off, Premiere takes log media as
Rec. 709 and the editor converts it.

Both builds use this reader for what scripting can't see: the CEP panel matches its captured clip
to the saved one in the panel (`host.ts` `fromProject`, by track and start), since CEP gets the
media colour space live but not Lumetri's LUTs or Color Mode.

### Unsaved changes

What comes from the saved project is only as last saved, so the panel warns when a capture is
taken with changes that aren't saved yet (`src/uxp/unsaved.ts`, `PM_unsavedChanges`). Premiere
27.0's project events, as `src/uxp/event-probe.ts` logged them (2026-11-29):
- `Constants.ProjectEvent.DIRTY` goes to the project, not the application: listen with
  `EventManager.addEventListener(project, …)`, attached when a project opens or becomes active
  (the plugin can load first). A global listener gets none. `eventRoot`, which Adobe's own
  importer plugin uses, isn't in the plugin API.
- It fires on every change, not only the first after a save, and once more about half a
  second after a save. It doesn't say clean or dirty; the project file's time does.
- ProMatch's own captures and Applies fire it too (seen during a capture and 7 ms after).

So a change counts when it isn't during a ProMatch operation or within a second after one,
and the project is unsaved when the last such change came more than 1.5 s after the file was
written. Selecting clips and activating a sequence don't fire it. Not checked in 26.3; where
there are no project events the panel shows only its reminder.

### Premiere 27 Color Mode

A Color Mode Effect is a `CompoundComponent` (scripting: `AE.ADBE CompoundComponent`, no
parameters). Neither API can see inside it live. Probed in Premiere 27.0.0 (`PM_probe`): the UXP
component offers only `getMatchName`, `getDisplayName`, `getParamCount` (0) and `getParam` (throws),
with no child chain. The sequence has no component chain at all, and nor do its video tracks, so
the sequence's own Color Mode Effect isn't visible either. ExtendScript and QE show the same
(`jsx/host.jsx`). So operations changed since the last save are read as they were then. In the file its own chain holds operations (`VideoFilterComponent`s: `AE.ADBE LUT
Transform` named by its LUT in `InstanceName`, `AE.ADBE Color And Contrast`, …) and groups (more
`CompoundComponent`s: "Adjust 1", "Sequence Style 1"). Toggle Operation is
`<Color.ComponentMuteStateKey>` in the component's properties, on an operation or a group (seen
`false` in 27.0.0; `true` taken as off). A clip's is in its track item's chain; the sequence's
own is in the video track group's chain (`core/prproj.ts` `sequenceColorModeFromProject`) and
renders over every clip.

Both render after ProMatch and are in every capture, so a match made on the captured picture
would land on other values. When operations that render are there (the sequence's, or the target
clip's, or a target Color Mode Effect ProMatch can't see into), Apply calibrates through them like
a colour-managed sequence (`core/colormode.ts`), keyed by those operations. A Color Mode LUT
Transform counts as a log conversion; with a sequence LUT, a clip LUT on one side only is flagged
as a possible second conversion.

Object IDs aren't unique in the file: objects nested in a property block have their own, and one
can come before the top-level object it shares an ID with (a bin `StringColumn` 120 ahead of
`VideoTrackGroup` 120). The reader takes the least indented.

### Apply: the effect's Link

UXP can't set or read the effect's arbitrary-data LUT parameter (spikes/SPIKES.md U4), so the
effect has a numeric **Link** too (build 13+, disk ID 9, hidden in Effect Controls):

1. On Apply the UXP build writes the effect text to `%APPDATA%\ProMatch\links\<link>.pmlut`,
   under a fresh link number each time so the change re-renders, and sets Link on the clips
   (src/uxp/premiere.ts `PM_applyMatch`). It finds the clips already on a match by reading their
   Link and the match ID at the start of that file.
2. While Link names a file that exists, the effect renders that file (lut_engine.h linked LUTs,
   CPU and GPU). Otherwise it renders its LUT parameter.
3. The CEP build's Apply resets Link to 0, so the LUT it stores wins.

Tested in Premiere 26.3.2 (effect builds 13 and 14): Link is set, saved with the project, and the
effect renders the linked LUT (`effect.log`: `link=… linked … id=<match>`).

**Carrying the LUT in the project: the effect's sequence data (builds 16–18).** The first plan
was to copy the file into the LUT parameter, but that can't work. Premiere sends no
`USER_CHANGED_PARAM` for a value a script sets. A value written during `UPDATE_PARAMS_UI` is
dropped (build 14). What works instead:

- On `UPDATE_PARAMS_UI` (Effect Controls showing the clip) the effect keeps `PMSQ1 <link>` plus the
  text in its **sequence data**. The UXP build deselects and reselects the clips after Apply
  (`PM_refreshEffectControls`, through `TrackItemSelection.createEmptySelection(callback)`), so this
  happens straight away.
- Premiere saves that with the project without calling the effect (no `SEQUENCE_FLATTEN` or
  `GET_FLATTENED_SEQUENCE_DATA` on save, build 17). **But only the first store is saved**: the one
  made when the clip had no sequence data yet. Later stores from `UPDATE_PARAMS_UI` never reach the
  saved copy. That held whether the effect wrote the handle in place (builds 16–17) or handed over
  a new one (build 18). Newer AE SDKs treat sequence data as read-only in that call, which fits.
- When Effect Controls first shows the clip in a reopened project, the effect gets the data back
  (`SEQUENCE_RESETUP`). If the link file is missing, it writes it back (tested: link files moved
  away, project reopened, `Link 3031510: restored its file from the project -> ok`).

So the restore itself works, but a project only carries the first match applied to each clip.
Build 19 stores nothing; it only restores files for projects builds 16–18 saved.

**What carries it instead: link files beside the project (panel, both builds).** After a UXP
Apply the panel copies the new link file to `ProMatch LUTs\Links` beside the `.prproj`
(`keepLinkWithProject`), the folder that already holds the LUT copies and Matches and travels with
the project. Whenever either build's panel connects, or gets focus (another project may be open),
it copies that folder's link files the data folder lacks into `%APPDATA%\ProMatch\links`
(`syncLinks`). The effect renders them: the CPU path on its next frame, the GPU path too from
build 18, which looks again while its link file is missing.

Tested in Premiere 26.3.2 (effect build 18): Apply wrote `D:\OneEighty Test\ProMatch LUTs\Links\8775456.pmlut`.
The data folder's links were removed and the project reopened: the clip first rendered its old
stored LUT (`embedded … id=9294909`). The open panel copied the link in, and the next render was the
match (`link=8775456 linked … id=6167843`).

Limits:
- On another computer the panel has to run once with the project open (a docked panel does).
- A project never saved has no `ProMatch LUTs` beside it. Its link goes to
  `Documents\ProMatch LUTs\Links` and the panel says to move it.
- One link file is written per Apply (about 290 KB). After a UXP Apply the panel deletes this
  match's link files over a day old that no clip in any sequence uses (`pruneLinks`, plugin
  `PM_linksInUse`). Tested in Premiere: two such files went, the current and other matches' stayed.

Re-run U4 on each Premiere release as well: if Adobe adds arbitrary-data parameters to UXP, none
of this is needed.

### What UXP offers (probe, 26.3.2)

`PM_probe` (runs at load when `%APPDATA%\ProMatch\uxp-probe-request` exists, writes
`uxp-probe.json`) lists the objects' methods and reads their plain getters:

- `SequenceSettings`: bit depth, render quality, audio, frame rate/rect, pixel aspect,
  `getCompositeInLinearColor`, editing mode, preview format. **No working colour space, tone mapping
  or gamut compression.** `Project.getColorSettings()` only has the graphics white luminance.
- `ClipProjectItem`: input/embedded LUT IDs, footage interpretation (frame rate, PAR, alpha,
  fields), media path, proxy, `createSetScaleToFrameSizeAction` (no getter; on the project item, not the clip in the sequence, so it isn't used). **No media colour space
  or frame size**; `Media` only has start and duration.
- `Metadata.getProjectMetadata(projectItem)` gives the project-panel columns, including
  `Column.Intrinsic.VideoInfo` ("1920 x 1080 (1.0)"): the media size.
- `AppPreference.getValue` refuses Premiere's own preference keys ("not valid"); only the three in
  `Constants.PreferenceKey` work. `Properties` holds nothing of the colour setup.
- Motion's parameters read fine by index: Position and Anchor Point (points), Scale, Scale Width,
  the uniform switch (named "  " in UXP), Rotation, Anti-flicker, Crop Left/Top/Right/Bottom.

### UXP quirks found (26.3.2)

- **The bridge double-encodes.** A string the page posts arrives at the plugin JSON-encoded once
  more. Both sides unwrap until they get an object.
- **Build actions inside the lock.** `param.createSetValueAction(...)` made before
  `project.lockedAccess` / `executeTransaction` threw "The script object is no longer valid";
  made inside them it works. Appending a component worked either way. `transact()` takes a
  builder for this reason.
- **Fetch track objects fresh.** A `VideoTrack` kept across other awaits went invalid. Fetch the
  track (`seq.getVideoTrack(t)`) and the clip again where they're used.
- **Timecode.** `TickTime` has no timecode before 27.0. Count whole frames at the nominal rate;
  flooring seconds × fps came out a frame early.
- **Manifest.** `"icons": []` is refused ("Expected at least a single entry"); leave the key out.
- **WebView.** It needs `allowLocalRendering` for `plugin:/` pages.
- **Colour-managed image decoding.** Premiere's frame exports carry a `cICP` chunk (BT.709
  primaries and transfer, full range). The WebView's Chromium 155 converts by it, darks about 10
  levels darker; CEP's Chromium 99 ignores it. So every capture the UXP panel decoded was off until
  `files.readDataUrl` started dropping PNG colour chunks (`core/png.ts`). Captures measured before
  that (the first UXP calibration, early UXP matches) were wrong. Found because fitted captures,
  re-saved by the panel's canvas, differed from CEP's while untouched exports were identical.
