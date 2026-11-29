# Installing ProMatch

ProMatch has two parts, and the installer puts in both:

- **the panel**, a UXP plugin (`ProMatch.ccx`) that Premiere shows under **Window ▸ UXP Plugins**;
- **the ProMatch effect**, which applies the match on your clips. It's native code that Premiere
  only loads from a folder shared by all users, so it needs an installer: a `.ccx` on its own
  can't put it there.

The installer adds the panel through the Creative Cloud desktop app's plugin installer, for the
user who runs it. If that doesn't work (no Creative Cloud app, say), it keeps `ProMatch.ccx` on
the computer and tells you where: double-click it to add the panel.

## Windows

**Needs:** Windows 10 or 11 (64-bit) and Premiere Pro 25.6 or later. A GPU is optional: the
effect renders on CUDA or OpenCL when Premiere's renderer is GPU-accelerated, and on the CPU
otherwise.

1. Close Premiere Pro and Media Encoder.
2. Download `ProMatch-<version>-win-setup.exe` from the
   [latest release](https://github.com/thinkvp/ProMatch/releases/latest).
3. Run it and accept the Windows administrator prompt. The installer needs it because Premiere
   only loads effects from `Program Files`.
4. Start Premiere Pro and open **Window ▸ UXP Plugins ▸ ProMatch**.

| What | Where |
| --- | --- |
| The panel | `%APPDATA%\Adobe\UXP\Plugins\External\com.promatch.uxp_<version>` (installed by Creative Cloud) |
| Its installer file | `C:\Program Files\ProMatch\ProMatch.ccx` |
| The ProMatch effect | `C:\Program Files\Adobe\Common\Plug-ins\7.0\MediaCore\ProMatch\ProMatch.aex` |

Installing removes the CEP panel of versions before 0.4 (Window ▸ Extensions ▸ ProMatch). Your
sessions (`%APPDATA%\ProMatch`) and the LUTs saved beside your projects are not touched by
installing, updating, or uninstalling.

### Updating

When a new version is out, the panel shows a banner under its title bar. Press **Download** and
run the new installer over the old one; there's no need to uninstall first. To check by hand,
click the version number at the bottom right of the panel (next to **Log**).

### Uninstalling

**Settings ▸ Apps ▸ Installed apps ▸ ProMatch ▸ Uninstall** removes the effect and the panel.
Projects that use the ProMatch effect still open afterwards, but those clips show as "missing
effect" until it is installed again.

## macOS

**Needs:** macOS 11 or later, on Apple Silicon or Intel, and Premiere Pro 25.6 or later. The
effect renders on Metal when Premiere's renderer is GPU-accelerated, and on the CPU otherwise.

1. Close Premiere Pro and Media Encoder.
2. Download `ProMatch-<version>-mac.pkg` from the
   [latest release](https://github.com/thinkvp/ProMatch/releases/latest).
3. Open it. ProMatch isn't registered with Apple (that costs a yearly fee), so the first time
   macOS says it can't check the installer for malicious software:
   - **macOS 15 or later:** click **Done**, open **System Settings ▸ Privacy & Security**,
     scroll to the message about ProMatch, click **Open Anyway** and confirm.
   - **macOS 14 or earlier:** Control-click the `.pkg`, choose **Open**, then **Open** again.
4. Follow the installer and enter your Mac's password when it asks: the effect goes in a folder
   shared by all users. If the Finder then opens a folder showing `ProMatch.ccx`, the panel
   couldn't be added automatically: double-click it.
5. Start Premiere Pro and open **Window ▸ UXP Plugins ▸ ProMatch**.

| What | Where |
| --- | --- |
| The panel | `~/Library/Application Support/Adobe/UXP/Plugins/External/com.promatch.uxp_<version>` (installed by Creative Cloud) |
| Its installer file | `/Library/Application Support/ProMatch/ProMatch.ccx` |
| The ProMatch effect | `/Library/Application Support/Adobe/Common/Plug-ins/7.0/MediaCore/ProMatch.plugin` |
| Its uninstaller | `/Applications/ProMatch/Uninstall ProMatch.app` |

Installing removes the CEP panel of versions before 0.4. Your sessions
(`~/Library/Application Support/ProMatch`) and the LUTs saved beside your projects are not touched
by installing, updating, or uninstalling.

### Updating

As on Windows: press **Download** on the panel's banner and run the new `.pkg` over the old one.

### Uninstalling

Open **Applications ▸ ProMatch ▸ Uninstall ProMatch**. It asks you to quit Premiere Pro and
Media Encoder if they're open, removes the panel, then asks for your Mac's password once to remove
the effect and itself. Projects that use the ProMatch effect still open afterwards, but those
clips show as "missing effect" until it is installed again.

Installed a version before 0.4, which had no uninstaller? Install the new version first (it
removes the old panel and adds the uninstaller), then run the uninstaller. Or, in Terminal:

```bash
sudo rm -rf "/Library/Application Support/Adobe/Common/Plug-ins/7.0/MediaCore/ProMatch.plugin" "/Library/Application Support/Adobe/CEP/extensions/ProMatch" "/Library/Application Support/ProMatch" "/Applications/ProMatch" && sudo pkgutil --forget com.promatch.pkg
```

## Upgrading from 0.3.x (the CEP panel)

Up to 0.3.2 the panel was a CEP extension, under **Window ▸ Extensions ▸ ProMatch**. From 0.4.0
it's a UXP plugin, under **Window ▸ UXP Plugins ▸ ProMatch**, because Adobe is retiring CEP.

- Close Premiere Pro and Media Encoder and run the 0.4 installer over the old version; there's no
  need to uninstall first. It removes the CEP panel and installs the UXP one with the updated
  effect.
- 0.4 needs **Premiere Pro 25.6 or later**. On an older Premiere, stay on
  [0.3.2](https://github.com/thinkvp/ProMatch/releases/tag/v0.3.2).
- A saved workspace that had the old panel docked shows an empty panel in its place: close it,
  open Window ▸ UXP Plugins ▸ ProMatch and dock that.
- Your last session, calibrations and saved matches carry over, and clips already matched keep
  their match.
- To remove the old panel by hand instead (Premiere closed), delete its folder:
  - Windows: `C:\Program Files (x86)\Common Files\Adobe\CEP\extensions\ProMatch`
  - macOS, in Terminal:

    ```bash
    sudo rm -rf "/Library/Application Support/Adobe/CEP/extensions/ProMatch"
    ```

## Projects on other computers

The match is stored inside the effect, so a project opens matched on any computer that has
ProMatch installed, with no LUT files to copy.

## If something doesn't appear

- **The panel:** check **Window ▸ UXP Plugins** after a full restart of Premiere (not just closing
  the project). Not there? Double-click `ProMatch.ccx` (where the tables above say) to add it
  through Creative Cloud, then restart Premiere.
- **The panel is listed but blank:** open the **Log** at the bottom of the panel and send us what
  it shows.
- **Apply says the ProMatch effect is not installed,** or it's missing from **Effects ▸ Video
  Effects ▸ ProMatch**: run the installer again with Premiere closed. The `.ccx` alone adds only
  the panel.
- **macOS, a red render bar instead of yellow:** check **File ▸ Project Settings ▸ General ▸
  Renderer** is *Mercury Playback Engine GPU Acceleration (Metal)*.
