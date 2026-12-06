# The UXP build

Adobe is replacing CEP with UXP in Premiere. It stops accepting new CEP submissions in Dec 2027,
turns CEP off by default in Dec 2028 and removes it in Dec 2029. Since 0.4 the UXP plugin is the
panel ProMatch ships: the installers install it with the effect ([INSTALL.md](INSTALL.md)), and
the CEP panel isn't built or tested any more.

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

Both builds use the same data folder (`%APPDATA%\ProMatch`): the calibrations, the saved matches
and the session (`session.json`). Before 0.4, while it was a preview beside the CEP panel, the UXP
build was called **ProMatch (UXP)**, kept its own `session-uxp.json` and left Edit LUT to the CEP
panel's helper. Now it's **ProMatch**, restores from the newer of the two session files, and
handles Edit LUT itself; uninstalling removes the plugin under either name.

## Running it

```bash
npm run build:uxp
```

This builds the panel and the plugin into `dist-uxp/`. In UXP Developer Tools: **Add Plugin** →
`dist-uxp/manifest.json` → **Load**. The panel opens floating; it's also under
**Window ▸ UXP Plugins ▸ ProMatch**. After a rebuild, press **Reload** on its row. The plugin's
console is under **Debug** there. To see the bridge traffic without the UI, create an empty
`uxp-trace` file in the data folder and reload: `uxp-host.log` then records every request.

To install it the way users will:

```bash
npm run package:uxp
```

This writes `release/ProMatch-<version>-uxp.ccx`. Creative Cloud installs it on a double-click, or
from the command line `UnifiedPluginInstallerAgent /install <file>.ccx` (in
`C:\Program Files\Common Files\Adobe\Adobe Desktop Common\RemoteComponents\UPI\UnifiedPluginInstallerAgent`).
`/remove "ProMatch"` takes it out (`"ProMatch (UXP)"` for a test build before 0.4). Unsigned, it installed for Premiere 26.3.2 and 27.0, and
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
none. Premiere writes settings that several Lumetris share once and gives the others only a
`BinaryHash` to them (clips cut from one graded clip: 532 of 541 Lumetris in one real project,
27.0), so the reader follows the hash; before 0.4.105 those read as having no LUT. The "still log" check counts any effect as a conversion except a Lumetri known to have no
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

### Saving before a capture

What comes from the saved project is only as last saved, so the source pane has a **Save project**
button beside Capture frame (`PM_saveProject`, `project.save()`), and the empty pane, step hints and
Capture tooltips say to save first. Tracking unsaved changes from Premiere's project events was
tried and rolled back (2026-11-29): in Premiere 27.0 `ProjectEvent.DIRTY` reaches a plugin only
when listened for on the project (`EventManager.addEventListener(project, …)`), fires on every
change and once after a save, and ProMatch's own captures fire it too; a tracker built on that
didn't work in use.

### Live colour from the effect (effect build 24)

The native effect can ask Premiere for the sequence's colour settings as they are now, without a
save (found in the sibling project Gloometri, Premiere 27.0, 2026-12-01). The panel uses that to
check what it read from the saved project, for the two things the effect can see: the working
colour space and auto tone mapping. Everything else still comes from the file.

**The record.** The GPU filter (`LogLive` in `ProMatch_GPU.cpp`, `native/src/live_colour.h`)
writes `<data>/live/<link>.json` for a clip whose Link is set: when Premiere makes the filter
instance, and while the clip renders, whenever it says something new and otherwise once a second
at most. So its `at` (ms since 1970) says how recently the clip rendered. The format is at the top
of `src/core/live.ts`. `working.name` is the media node's `SequenceColorSpace`, which names the
working space as the project file does, so a setup read live has the same key as the same setup
read from the file and finds its stored calibration.

**The panel** (`src/core/live.ts`; `sequenceColour`, `liveRecord`, `liveCorrection` in `app.ts`):

- **Apply.** The first time an Apply puts the effect on the clips (the test pattern, or the LUT
  when nothing needs calibrating), it waits up to 1.5 s for that link's record (0.4 s after a wait
  that ran out) and compares. Agreeing: nothing changes, and a project that couldn't be read is no
  longer a warning. Differing: the Log and the result say what Premiere reports and what the file
  says, the calibration is decided again for what Premiere reports, and frames tagged with the
  file's setup are retagged (the file was presumably as stale when they were captured; the result
  says to capture again if the setting changed after).
- **Capturing a clip that already carries ProMatch.** The capture renders it, so its record is
  fresh; the frame is tagged with what it says.
- **Until the next save,** the last report for a sequence is kept (`liveSeen`) and corrects the
  file's setup for that sequence in later captures and Applies. A project file newer than the
  report takes over again.
- A record is only trusted for the clip just rendered (written since the capture or Apply began,
  less 1.5 s): another clip's record may predate a change the clip hasn't rendered under.

Nothing comes back, and the panel carries on with the file as before, when the effect is older
than build 24, when Premiere renders in software only (no GPU filter), or when the clip isn't
what the Program Monitor is showing. Source clips, and a target before its first Apply, have no
effect and so no record: the first Apply in a sequence is where a stale file is caught.

First run in Premiere (27.0, Windows, CUDA, 2026-12-02, panel 0.4.102): with the sequence changed
to ACEScct and not saved, Apply read the file as Rec. 709, applied, got the effect's report within
the same second, said so in the Log, calibrated for ACEScct and applied again (three link numbers
in all: the first apply, the pattern, the final one). The source and target captured afterwards
were both tagged ACEScct with `live` set and the file's Rec. 709 kept in `saved`.

Still to run: the re-capture path by itself (in that run Apply had already taken the report, so
the capture agreed with it and logged nothing; change the working space again without saving and
capture the target to see its Log line), and a save taking over from the remembered report.

**Capturing again.** A capture that shows what the frame already does (`sameShot`: the same label,
so clip and timecode, the same track and the same framing) keeps the points and the match ID, so
the next Apply updates the clips using that match. Captures record where they were taken
(`clip.at`, sequence ticks). `PM_captureFrame` with `at`, `track` and `name` takes that frame
again: it moves the playhead there (`setPlayerPosition`), checks Premiere reports it there within
a millisecond, captures that track's clip, and puts the playhead back. Moving the playhead, rather
than exporting at another time, keeps the export the one every capture has used.

Apply uses it (`recaptureFrames`, target first so its effect's report tags the source too) in the
two places it finds the frames and the sequence disagree: before applying, when the frames' setup
isn't the one read now ("Colour management changed"), and after the first apply, when the
effect's report corrects the setup. In the second, frames tagged from the file may or may not
show the picture under the reported setup (nobody knows which the sequence had at capture);
capturing again settles it. Apply then starts over once with the new frames and says what it did
in the result. When a capture fails, or a frame has no `clip.at` (opened from a file, captured
before 0.4.103), it does what it did before: the card, or the retagged frames and the note, now
with a **Recapture both and apply** button.

Run in Premiere (27.0, Windows, CUDA, 2026-12-03, panel 0.4.106), the first of the two places: the
file said ACEScct, the sequence had been changed to Rec. 709 and not saved. The source (no effect
on it) was tagged ACEScct from the file; the target, with ProMatch on it from an earlier match,
Rec. 709 from the effect's report, with the capture's Log line saying so (the re-capture path
"still to run" above). Apply found the source's setup wasn't the sequence's, captured the target
(1 s) and the source (2 s) again, kept the 20 points on each, and applied; a second Apply updated
the same match. A later Apply, after a save and a change back to ACEScct, ended with both frames
tagged ACEScct, a calibration and the same match ID (from the files; its Log wasn't kept).
`setPlayerPosition` was called and Premiere reported the playhead there, but both frames were at
the timecode the playhead was probably already on.

Second run (27.0, 2026-12-06, panel 0.4.105, in a copy of the sequence, not saved): frames at
00:05:20:21, playhead parked at 00:02:00:00, setup changed from Disable Color Management to Wide
Gamut (Tone Mapped). Apply applied, got the report (ACEScct), recaptured target and source at
00:05:20:21 (the labels matched, so all 22 points stayed: the playhead did move) and put the
playhead back at 00:02:00:00; then calibrated and applied. The first place ran too: frames tagged
ACEScct, the sequence back on Rec. 709 and already reported, Apply recaptured before applying.

It found one gap, fixed in 0.4.109: when the frames' setup is colour-managed, Apply checks the
report while showing the calibration pattern, and that path only retagged and left the note with
the button (`recapturedFor` now serves both). Also: each recaptured frame repeated the "not in
the saved project" warning in the Log; no longer.

Third run (27.0, 2026-12-06, panels 0.4.109 and 0.4.110, in a copy of the sequence, not saved):
frames captured on Wide Gamut (tagged ACEScct, 22 points), ProMatch taken off the target and a
Lumetri Color added, the copy set to Disable Color Management, playhead at 00:02:00:00. On 0.4.109
the calibration-path recapture ran, but the target frame came back as the calibration pattern: the
effect draws the pattern whatever Amount says (`ProMatch_GPU.cpp`), so the capture's "ProMatch
off" doesn't hide it. 0.4.110 applies the plain match before recapturing (`recapturedFor`'s
`before`); run again, the note said the frames were captured again, both frames showed the
picture, tagged Rec. 709, and the playhead was back at 00:02:00:00. Effect Controls listed the
offline Gloometri filter, Lumetri Color, then ProMatch.

**Where Apply puts the effect.** Seen in the same run: `createAppendComponentAction` puts ProMatch
at the top of Effect Controls, under Motion, Opacity and Time Remapping, above a Lumetri Color and
another effect already on the clip, so it renders before them. The CEP panel's QE
`addVideoEffect` put it at the bottom. Scripting lists Opacity, Motion, then the clip's effects
(dumps in the data folder's `spikes`), and a ProMatch just appended is listed last, so the list of
effects runs the other way round from Effect Controls. 0.4.109 inserts it straight after the
fixed components (`createInsertComponentAction(comp, leadingFixed(comps))`, which should be the
bottom of Effect Controls) and appends as before if Premiere lists it anywhere else. Seen in the
third run: ProMatch went under the Lumetri Color. A clip matched with 0.4.0 keeps ProMatch where
it was: drag it below the Lumetri.

**The probe (build 23).** While a file named `live-colour` (empty, no extension) exists in the
data folder, the effect's GPU filter also writes two lines to `effect.log` for each clip that
carries ProMatch, each distinct line once:

- `live seq <init|render> link=<n> timeline=<id> working: ...`: the working colour space's ID, its
  type (SEI codes, ICC, predefined, undefined), the codes (primaries, transfer, matrix, range,
  scene- or display-referred) or the error asking for them, the name in its ICC profile when it
  has one, then `autoToneMap`, `sdrGamma` (240, 220 or 196), `graphicsWhite` and
  `lutInterpolation`.
- `live clip <init|render> link=<n> owner=... name="..." input0=... stream="..." sequence="..."
  inputLut="..."`: the clip that owns the effect and, from its media node, `StreamColorSpace`,
  `SequenceColorSpace` and `StreamInputLUTID`, with how each string arrived (`utf16` or `bytes`).

`init` is read when Premiere makes the filter instance, `render` when a frame is drawn (twice a
second at most), so a setting that changes under an existing instance shows as a new `render`
line without a new `init` line. Software-only rendering has no GPU filter and writes nothing.
Delete the file to stop.

First run (Premiere 27.0, Windows, CUDA, 2026-12-02; one S-Log3 clip, `ProMatch Test_Pr27`,
nothing saved between the changes):

| Question | Result |
|---|---|
| ACEScct working space: codes, a name, or only an ID? | **Both.** Type SEI, `primaries=1001 transfer=900`, full, RGB, scene-referred; neither code is in `PrSDKColorSEICodes.h`, so the codes alone don't name it. The ICC equivalent's description is `ACEScct`, and the media node's `SequenceColorSpace` says `{"colorProfileName":"ACEScct"}` |
| Rec. 709 working space | Type SEI, `primaries=1 transfer=1`, full, RGB, display-referred; ICC name `Rec.709 Gamma 2.4`; `SequenceColorSpace` `BT.709 RGB Full` |
| A change without a save | **Seen at once.** Each change (working space, tone mapping, the clip's override) came with a new filter instance: every new value appeared in an `init` line first, never only in a `render` line. Reading in `Initialize` is enough |
| Auto tone mapping | `autoToneMap` went 0 to 1 with the setting. Not isolated: it changed in the same step as the working space, so whether the toggle alone makes a new instance isn't shown |
| A clip's colour space set by hand | `stream` gives **the override** (`BT.709 RGB Full` in place of `1012,1001,1,Full,YCC,10-bit,Scene-Referred`), with nothing to tell it from a detected space. Back to the detected one when the override is removed |
| Strings | UTF-8 bytes on Windows (the SDK header's promise), not UTF-16 |
| Timeline ID | Not stable: one sequence was reported under nine IDs in a minute (78736, 80578, 80579, ...). It can't key anything; the Link number can |
| Other values | `sdrGamma=240`, `graphicsWhite=203`, `lutInterpolation=0` throughout |

The calls made on Premiere's render threads caused no trouble in this run.

Still to answer: a second wide-gamut working space (Rec. 2020, or a wide-gamut linear one); a clip
with an input LUT; tone mapping toggled on its own; and a Mac (the same lines, and whether strings
arrive as `utf16` or `bytes`).

Limits already known: only clips that carry the effect are seen (the target, after Apply; not the
source, nor the target before Apply); "Color manage log media", gamut compression, Scale to Frame
and Lumetri's LUTs have no property here, so the saved project stays the source for those; and the
CPU effect is built against the After Effects SDK and doesn't include this reader.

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
- Link numbers are drawn per computer (1 to 9,999,998, free in that computer's data folder), so a
  project made elsewhere can bring a number another project's match has here. `syncLinks`
  compares each of the project's link files with the data folder's (once, while neither changes),
  puts the open project's in place when they differ, warns in the Log and has the plugin forget
  that link's match ID (`PM_linksReplaced`). The other project gets its file back when the panel
  next opens it; an Apply on either match draws a fresh number. Not yet tested in Premiere.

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
