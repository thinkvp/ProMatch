# Development

## Setup

```bash
npm install
```

```bash
npm run build:uxp
```

This builds the panel and the UXP plugin into `dist-uxp/`. In **UXP Developer Tools** (Creative
Cloud ▸ Apps): **Add Plugin** → `dist-uxp/manifest.json` → **Load**; after a rebuild, **Reload**
on its row. The plugin's console is under **Debug** there. The panel is under **Window ▸ UXP
Plugins ▸ ProMatch (UXP)**. **Ctrl+Shift+D** (**⌘⇧D** on a Mac) shows the Developer section (API
spikes); the setting is remembered. [UXP.md](UXP.md) has how it works, what Premiere's UXP API
can't do, and what's read from the saved project instead.

The effect: build it and link it into Premiere's plug-in folder once ([below](#the-native-effect);
on a Mac, [MAC.md](MAC.md#dev-install)).

Since 0.4 the panel ships only as the UXP plugin. The CEP files (`CSXS/`, `jsx/`, `npm run link`)
are still in the repo and the shared code still runs there, but CEP isn't built, tested or
installed any more.

## Trying it without Premiere

```bash
npm run fixtures
```

This writes two synthetic frames to `fixtures/`: the same room seen by a wide camera A and a
tighter, darker, warmer camera B. Serve the folder (e.g. `python -m http.server`), open
`index.html`, and load the two frames with **Open…**. Capture and Lumetri buttons are disabled
outside Premiere, and **Apply** downloads the LUT instead.

## Tests and evaluation

`npm test` runs the engine checks on synthetic cameras. The scripts that score settings on
saved real sessions are described in [HOW-IT-WORKS.md](HOW-IT-WORKS.md#checking-the-defaults).

## The native effect

C++ against the After Effects and Premiere Pro SDKs, in `native/`. Toolchain, SDKs and build
steps: [native/PLAN.md](../native/PLAN.md) (Windows), [MAC.md](MAC.md) (macOS).

## Premiere API notes

Frame capture and adding the effect rely partly on Premiere's undocumented QE DOM. What was
tried and what worked is recorded in [spikes/SPIKES.md](../spikes/SPIKES.md), along with the UXP
spikes (U1–U5).

## Releasing

[RELEASING.md](RELEASING.md).
