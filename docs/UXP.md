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
  bridge to `uxp-host.log` in the data folder.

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
console is under **Debug** there. `uxp-host.log` shows the bridge traffic without the UI.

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
| Edit LUT request → open match | **Works** in the harness | The panel watches `edit-request.json`. `bringToFront` asks the plugin (`pluginManager…showPanel`), not tried in Premiere |
| Apply | **Partial** | Saves the .cube and the match, then shows the Lumetri / Color Mode steps. **Can't store the LUT in the ProMatch effect** (below) |
| Calibration (ACEScct etc.) | **No** | Goes through the same effect parameter |
| Fit the whole clip for a capture (16:9 in 9:16) | **No** | No UXP getter for Scale to Frame Size; captures show the clip as framed |
| Sequence colour setup | **Partial** | Linear compositing only. Working space, tone mapping and gamut compression aren't in UXP yet, so frames are labelled Rec. 709 |
| Media colour space, Display Color Management | **Partial** | No UXP getter. Display CM falls back to Premiere's prefs file, as in CEP |
| Reveal in Explorer | **Partial** | Opens the folder (UXP can't select the file) |

### The blocker: the LUT in the effect

UXP can't set or read the effect's arbitrary-data LUT parameter (spikes/SPIKES.md U4). One-click
Apply, the portable project (the LUT travels inside it) and calibration all depend on it. The
likely way round it is in the native effect, which UXP doesn't affect:

1. Add a plain numeric parameter (say **Link**, new disk ID 9), which UXP *can* set.
2. On Apply the panel writes the effect text to `%APPDATA%\ProMatch\links\<link>.pmlut` with a
   fresh Link value each time, so setting it re-renders, then sets Link on the clips.
3. The effect renders that file when its Link doesn't match its embedded LUT. To keep projects
   portable it should copy the text into its own LUT parameter the first time
   (`PF_Cmd_USER_CHANGED_PARAM` / `UPDATE_PARAMS_UI`). Whether Premiere sends those for a scripted
   change needs a spike.

Re-run U4 on each Premiere release as well: if Adobe adds arbitrary-data parameters to UXP, none
of this is needed.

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
