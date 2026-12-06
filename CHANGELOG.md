# Changelog

Versions follow `major.minor.patch`. The release tag is `v` + the version (for example `v0.2.0`);
the update check compares it with the version the panel was built with.

## Unreleased

- **A match no longer comes out scrambled for some LUT names (effect build 22).** The effect read
  the start of its LUT text 96 characters at a time, and when that cut fell inside the last number
  before the data, the rest of the number was taken as data: wild colours on the clip, while the
  panel's preview was right. It happened for names of about 57 to 65 characters once spaces and
  accented letters are counted as the text stores them (three to six characters each), so a clip
  called `2026-11-30 Smith Interview CamB 001.mp4` was enough. Clips already matched this way
  show the right picture with the new effect; there is nothing to apply again.
- **A match from another computer can't show another project's LUT.** Link numbers are drawn on
  each computer, so a project made elsewhere could bring a number this computer already used for
  another match, and its clip showed that one. The panel now compares the files, puts the open
  project's in place and says so in the Log.
- **A saved project that can't be read is said to be that.** It used to be reported as a sequence
  that isn't saved yet, with Rec. 709 assumed. Apply now warns in its result (and stops when the
  frames were captured under another colour setup it can no longer check), a large project gets
  five minutes to cross to the panel instead of one, and what is read from the file is kept until
  the file changes instead of being worked out again on every capture.
- **The effect's log stays small.** `effect.log` restarts past 1 MB (the previous one is kept as
  `effect.old.log`), and dragging Amount, or two matched clips taking turns, no longer writes a
  line per frame.
- **Change LUT refuses a LUT of more than 129 points a side** instead of storing one the effect
  can't then read, and **Edit LUT** works for LUT names of any length.
- **Effect:** numbers in LUT text and `.cube` files are read the same under any system locale;
  GPU kernels are kept per framework and context, not per device number alone (a renderer changed
  in Project Settings mid-session); the Windows build no longer uses fast floating-point maths,
  which may drop the checks for invalid pixel values; the effect's two version numbers agree
  again (build 21's didn't).
- **Apply checks the sequence's colour setup with Premiere itself (effect build 24).** The panel
  reads the working colour space and tone mapping from the saved project, so a change that wasn't
  saved, or a project it couldn't read, meant a match applied for the wrong setup (an ACEScct
  sequence treated as Rec. 709). The effect now reports both as Premiere has them, and Apply
  compares as soon as the effect is on the clip: when they differ it applies for what Premiere
  reports and says so. Capturing a clip that already has ProMatch on it does the same. It needs
  GPU rendering, and the project still has to be saved for the rest (a clip's colour space, its
  LUTs, Scale to Frame Size).
- **Capturing the same frame again keeps its points.** A capture of the same clip at the same
  timecode, framed the same way, used to clear every point like any new frame. Now the points
  stay where they are and the match is still the same match, so Apply updates the clips that use
  it.
- **Apply recaptures the frames itself when the colour setup changed.** When the frames were
  captured under another colour setup than the sequence has now, Apply used to stop and ask for
  both to be captured again. It now does that: the playhead goes to each frame and comes back,
  the points stay, and the match made from the new frames is applied, with a note saying so. It
  needs frames captured with this version; when it can't (a frame opened from a file, a clip
  that has moved), the message is as before, with a **Recapture both and apply** button to try
  again.
- **Apply puts ProMatch under the clip's other effects again (UXP).** Added to a clip that
  already had a Lumetri or other effect, ProMatch went to the top of Effect Controls, so it
  rendered before them, though the target frame was captured through them: with a conversion LUT
  in that Lumetri, the match landed on the log picture. The CEP panel added it at the bottom. Clips
  matched with 0.4.0 keep their order: drag ProMatch below the Lumetri in Effect Controls.
- **A Lumetri's LUT is found when Premiere stored it once for several clips.** Clips cut from
  one graded clip share their Lumetri settings, and Premiere writes them into the project once.
  The panel read the others as a Lumetri with no LUT (in one real project, 71 of 73 in a
  sequence), which could bring a wrong "still log" warning when one camera's Lumetri was read
  and the other's wasn't.
- **A Color Mode colour wheel counts as a colour change (Premiere 27).** A Color And Contrast
  operation with only a Balance wheel moved was taken as doing nothing, so Apply didn't measure
  through it and the match landed under the tint.
- **For testing:** while a file named `live-colour` exists in ProMatch's data folder, the effect
  also writes everything Premiere reports about the sequence's and the clip's colour to
  `effect.log` (docs/UXP.md, "Live colour from the effect").

## 0.4.0

**The panel is now a UXP plugin.** Adobe is retiring CEP, the technology ProMatch's panel was
built on (off by default in Premiere from December 2028, removed in 2029), so the panel has moved
to UXP, its replacement. It looks and works the same, and opens from **Window ▸ UXP Plugins ▸
ProMatch** instead of Window ▸ Extensions.

**Upgrading from 0.3.x:**
- Close Premiere Pro and Media Encoder, and run the new installer over the old version. There's
  no need to uninstall first: it removes the old CEP panel and installs the new one with the
  updated effect. Then restart Premiere.
- **Needs Premiere Pro 25.6 or later** (0.3.x worked back to 2021). On an older Premiere, stay on
  [0.3.2](https://github.com/thinkvp/ProMatch/releases/tag/v0.3.2).
- If a saved workspace had the old panel docked, it shows an empty panel there: close it, open
  Window ▸ UXP Plugins ▸ ProMatch and dock that instead.
- Your last session, calibrations and saved matches carry over, and clips already matched keep
  their match (Edit LUT still opens it).
- Not running the installer? Remove the old panel by hand with Premiere closed: on Windows the
  folder `C:\Program Files (x86)\Common Files\Adobe\CEP\extensions\ProMatch`; on a Mac
  `/Library/Application Support/Adobe/CEP/extensions/ProMatch` (Terminal:
  `sudo rm -rf "/Library/Application Support/Adobe/CEP/extensions/ProMatch"`).

- **The installers install the UXP panel** with the effect, and remove the old CEP panel. The
  panel comes as a `.ccx`, which the installer adds through the Creative Cloud app's plugin
  installer for the signed-in user; if that can't, it keeps `ProMatch.ccx` to double-click and
  says where. Needs Premiere Pro 25.6 or later. A `.ccx` on its own adds only the panel: the
  effect is native code Premiere loads only from a folder shared by all users.
- **The panel is called ProMatch** again (Window ▸ UXP Plugins ▸ ProMatch). The UXP test builds'
  "ProMatch (UXP)" name, separate session and Edit LUT hand-off to the CEP panel are gone: the
  last session carries over, and uninstalling removes either name.
- **Mac uninstaller.** Applications ▸ ProMatch ▸ Uninstall ProMatch removes the panel, the effect
  and itself (one password prompt), and keeps your sessions and LUTs, as on Windows.
- **Save project button (UXP).** ProMatch reads each clip's colour space, LUTs and Color Mode
  from the saved project, so changes not yet saved go unseen. A Save project button beside
  Capture frame saves it from the panel, and the source pane, step hints and Capture tooltips
  say to save first.
- **Calibration looks closer where the picture is squeezed (effect build 21).** A log LUT in a
  Sequence Style over an ACEScct sequence fitted everything visible into a fifth of what the
  effect sees, so the 17-step test pattern and the 33-step LUT had a few steps across it and the
  applied match came out harsh and off-colour. Apply now notices, measures that band again with
  the pattern's levels packed into it, and builds the LUT on the same uneven grid (a domain and
  a power per channel, which the effect applies on the CPU, CUDA, OpenCL and Metal). In a model
  of that setup the average error went from 6.0 to 2.2/255. Other setups are measured as before.
  Restart Premiere after updating the effect.
- **Premiere 27 Color Mode.** ProMatch now reads Color Mode from the saved project, since
  scripting can't see inside it: each clip's operations (toggled off or not) and the sequence's
  own Color Mode Effect, such as a Sequence Style that converts log for every clip.
  - **Apply calibrates through it.** Color Mode renders after ProMatch, so a match made on the
    captured picture used to land on different values. When the sequence's or the target's
    operations change the picture, Apply now measures through them, as it does for colour
    managed sequences.
  - **The "still log" check counts a Color Mode LUT** as a conversion. When the sequence already
    converts every clip, a LUT on one clip only is flagged as a possible second conversion.
  - **The Color Mode note says what changes colour**: LUTs by name, the rest as a grade.
    Operations left at their defaults (Premiere adds an Adjust group with four), toggled off,
    or that only change detail (Texture, Unsharp Mask) are left out, and so is the note when
    nothing is left (it used to warn whenever the effect was there).
- **A shorter Apply result.** The LUT copy's path moved to the Log (Copy path still has it),
  and the multicam tip shows only for multicam clips.
- **The "still log" check knows when Premiere converts log itself**: with Color Manage Auto
  Detected Log and Raw Media on (read from the saved project, for the sequence or else the
  project), or a clip's colour space set by hand in Modify ▸ Color. A bare clip is then
  converted, and a LUT on the other clip is flagged as a possible second conversion instead of
  calling the bare one "still log".
- **An empty Lumetri isn't a log conversion.** The "still log" check took any effect as one; it
  now reads which LUTs each clip's Lumetri Color uses from the saved project.

## 0.3.2

- **The frames match the Program Monitor with Display Color Management off too.** The panel
  now asks Premiere for the setting as it is (it used to read Premiere's prefs file, which only
  changes when Premiere quits), and again whenever the panel gets focus, so switching it in
  Preferences is picked up straight away. With it off, Premiere shows the picture as it is,
  whatever the Viewer Gamma, and so does the panel now (measured: within a level; before, the
  frames were drawn up to 12/255 darker).

## 0.3.1

- **Calibration sees past the source clip.** With the source clip stacked on a track above the
  target (or a title, caption or adjustment layer there), calibration captured that instead of
  the test pattern and failed with "the captured frame isn't the test pattern". The tracks above
  the target clip are now hidden for the instant of the capture, as they already were for frame
  captures, and the Log says which. The pattern is placed for the target clip's framing, not the
  top clip's, and with the playhead off the target the message now says so.
- **The frames look like the Program Monitor in the shadows too.** With Premiere's Display
  Color Management on (Preferences › General, its default), the panel now draws the frames and
  swatches with Premiere's display curve instead of a plain gamma: measured on screen, within a
  level of the Program Monitor's pixels, where shadows used to show up to 8/255 lighter, so the
  After view looked flatter and less saturated than the Program Monitor. The preference is read
  from Premiere's prefs file as last saved; the Log says which curve is used. Display only: the
  match and the LUT are unchanged.
- The target frame opens in the **After** view (also after **New match**), so the match shows as
  soon as there are points.

## 0.3.0

- **Colour-managed sequences with reframed clips.** Calibration (ACEScct and other
  scene-referred working spaces) works when the clip isn't the sequence's size or is moved
  and scaled with Motion, for example 16:9 footage in a 9:16 sequence. It used to fail with
  "the captured frame isn't the test pattern". The test pattern now goes in the part of the
  clip that shows on screen (effect build 12: restart Premiere after updating).
- Captures of a clip that Motion shows only part of (16:9 footage in a 9:16 sequence, scaled
  up or cropped) are of its whole frame: fitted into the sequence frame for the capture, put
  back straight after, and cropped to the clip. More of the scene to match on. A clip with
  keyframed Motion is captured as framed, and a keyframed ProMatch Amount is left on, with a
  warning in the Log.
- **Sharper captures in vertical sequences.** When the clip fits bigger on its side (16:9 in
  9:16, 4:5, or 9:16 phone footage in 16:9), it is turned 90° for the capture too and turned
  back in the panel: 16:9 HD in a 9:16 HD sequence is captured at 1920×1080 instead of
  1080×608. A clip shown smaller than it could be (letterboxed, picture in picture) is captured
  at the bigger size, never upscaled past 100%. Scale to Frame Size is now read (through QE):
  captures switch it off for the instant, so its footprint is no longer worked out from the
  wrong size, and calibration places the pattern for it straight away instead of guessing.
- The effect tells Premiere its GPU render keeps up with playback, as the SDK recommends, and
  `effect.log` records the GPU filter's registration, its frame layout and any GPU render that
  can't run, so a switch to CPU rendering can be traced.
- **Rec. 709 sequences with linear compositing are calibrated.** In Premiere 27 the effect
  gets log footage (S-Log3) still as log there, and the colour management turns it into Rec. 709
  after ProMatch, so the applied match looked visibly off from the panel's After view. Apply now
  measures that, as it does for ACEScct, and builds the LUT for it (measured: the Program Monitor
  then matches the After view to 0.6/255). A sequence where the effect sees the displayed picture
  keeps the plain LUT.
- **Premiere 27.** The panel knows which Premiere it's in. In 27, a target clip with a Color
  Mode Effect gets a warning in the Log at capture: if it holds a grade, Premiere applies it
  after ProMatch, so toggle the clip's operations off while capturing and applying. The Apply
  result warns only for the clips that still have one after the Apply: Premiere can leave an
  empty one on a clip (it went once ProMatch was added), and scripting can't see its operations. Without the
  ProMatch effect, Apply explains a Color Mode Clip LUT instead of the retired Lumetri panel.
- **"Host script failed".** The panel's script keeps working when another panel has replaced
  Premiere's shared `JSON` with a broken copy. When it still can't connect, click the red label
  to try again, and the Log adds a `host.jsx diagnostics` line saying why. Troubleshooting steps
  are in docs/INSTALL.md.

## 0.2.0

- Captures are of one camera as shot: the selected clip under the playhead (else the top one),
  with the tracks above it hidden and its ProMatch effects at 0% just for the capture. No more
  muting tracks or switching effects off by hand.
- **New match** in the toolbar starts over: frames, points and settings cleared, and the next
  Apply makes a new effect.
- Split view: drag the divider to wipe between before and after.
- Viewer Gamma (γ in the toolbar): the frames and swatches are shown as the Program Monitor shows
  them at 1.96, 2.2 or 2.4. Auto reads it from the project as last saved. Display only: scopes,
  readouts and the LUT are unchanged.
- Zoomed in on a 4K frame, the After view is worked out at full resolution instead of enlarged
  from the 1280-pixel preview.
- Update check: once a day the panel asks GitHub for the latest release and shows a banner when
  there is a newer one. Click the version at the bottom of the panel to check now.
- Windows installer (`npm run package:win`): installs the panel and the ProMatch effect for all
  users, and stops if Premiere Pro or Media Encoder is open.
- **macOS.** The panel and the ProMatch effect on Mac (Apple Silicon and Intel, macOS 11+): the
  effect renders on Metal, or on the CPU, and the installer (`npm run package:mac`) is a `.pkg`.
  Undo and redo are ⌘Z and ⌘⇧Z there.
- A panel left open when Premiere quit no longer says "Host script failed" when Premiere
  starts: it waits for Premiere to finish loading.
- Edit LUT with the panel open behind Effect Controls brings it forward with the match, instead
  of sometimes closing it and leaving it closed.

## 0.1.0

First working build: point-pair matching, geometric and face-aware Auto, scopes, the native
ProMatch effect (CPU, CUDA, OpenCL) with the LUT stored in the project, Edit LUT round trip.
