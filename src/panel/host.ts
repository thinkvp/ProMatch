/**
 * Typed bridge to whatever drives Premiere:
 *   - CEP: jsx/host.jsx through evalScript (same transport as Interviewed: the
 *     argument is JSON-stringified twice so it arrives as a safe JS string
 *     literal);
 *   - UXP: the plugin around this page's WebView (bridge.ts), which does the
 *     same jobs with Premiere's UXP API (src/uxp/premiere.ts). Same function
 *     names (PM_*), arguments and replies.
 *
 * Outside both (the panel opened in a plain browser for UI work)
 * `available` is false and every call rejects with a clear message instead
 * of hanging.
 */

import type { ClipGeometry, ColourSetup } from '../core/calibrate.ts'
import type { ColorModeOp, SavedClip } from '../core/prproj.ts'
import * as bridge from './bridge.ts'
import * as files from './files.ts'

interface CSInterfaceLike {
  evalScript(script: string, callback: (result: string) => void): void
  getSystemPath(type: string): string
}

declare const CSInterface: { new (): CSInterfaceLike } | undefined
declare const SystemPath: { EXTENSION: string } | undefined

export interface CaptureInfo {
  timecode: string
  sequence: string
  width: number
  height: number
  clip: CaptureClip | null
}

/** The clip a capture shows, with what was on it then. */
export interface CaptureClip {
  name: string
  track: number
  /** Sequence ticks, to find it in the saved project. */
  start?: number | null
  multicam: boolean
  /** Its effects in order (display names), without Opacity, Motion and ProMatch. */
  effects?: string[]
  /** How many of those are Lumetri Color. */
  lumetri?: number
  /** The LUTs those Lumetris use, as last saved; null or absent when not known (not saved since a Lumetri came or went). */
  luts?: string[] | null
  /** Lumetri vignette amount when one is switched on, else null. */
  vignette?: number | null
  /** Has a Color Mode Effect (Premiere 27): rendered after ProMatch, opaque to scripting, and possibly empty. */
  colorMode?: boolean
  /**
   * That effect's operations, as last saved (core/prproj.ts): [] when it has
   * none (or no effect at all), absent when not known (not in the saved
   * project, or it had no Color Mode Effect then).
   */
  colorModeOps?: ColorModeOp[]
  /** The media's colour space; scene-referred = log or raw. UXP build: as last saved (`fromProject`), else null. */
  media?: { name: string; sceneReferred: boolean; fromProject?: boolean; overridden?: boolean } | null
  /** UXP build: not in the saved project as it is now, so no media colour space or Scale to Frame Size. */
  notSaved?: boolean
  /** Captured alone: its ProMatch effects at 0% and the tracks above it hidden for the capture. */
  raw?: boolean
  /** Tracks (V numbers) hidden for the capture. */
  hidden?: number[]
  /** Its own track was hidden, so shown for the capture. */
  shown?: boolean
  /** Calibration capture: whether this clip shows the test pattern (false: none under the playhead does). */
  pattern?: boolean
  /** ProMatch effects set to 0% for the capture. */
  bypassed?: number
  /** UXP build: the Link number of its ProMatch effect, when it has one (the effect reports under it: core/live.ts). */
  link?: number
  /** UXP build: where in the sequence the frame was captured (ticks), to capture it again there (CaptureWhere). */
  at?: number
  /** ProMatch effects left on because their Amount is keyframed: the capture includes their match. */
  keyedMatch?: number
  /**
   * Where the clip's whole frame is in the captured sequence frame (fractions),
   * and the clip's frame size. `reframed`: Motion was changed for the capture
   * to fit all of it (16:9 footage in a 9:16 sequence); the panel crops to it.
   * `turn` 90: it was also turned 90° clockwise, because it fits bigger that
   * way; the panel turns it back.
   */
  whole?: { rect: { x0: number; y0: number; x1: number; y1: number }; width: number; height: number; reframed: boolean; turn?: number }
  /** Motion is keyframed, so the capture shows the clip as framed. */
  keyframed?: boolean
  /** Fitting the whole clip failed (why); the capture shows it as framed. */
  fitError?: string
}

export interface SelectedClip {
  name: string
  track: number
  hasLumetri: boolean
}

export interface ParamValue {
  type: string
  value: string
  length?: number
  /** First char codes in hex — blob params read back as odd strings. */
  codes?: string
}

export interface EffectDump {
  clip: string
  components: Array<{ index: number; name: string; matchName: string; props: Array<ParamValue & { index: number; name: string }> }>
}

export interface LutSpike {
  clip: string
  tried: Array<{ index: number; name: string; before: ParamValue; after: ParamValue; error: string | null }>
}

// CSInterface.js defines its class anywhere; only CEP injects __adobe_cep__.
const inCep = typeof (window as unknown as { __adobe_cep__?: unknown }).__adobe_cep__ !== 'undefined'
const cs: CSInterfaceLike | null = inCep && typeof CSInterface === 'function' ? new CSInterface() : null

/** Which build this is running in: 'cep', 'uxp', or null in a plain browser. */
export const platform: 'cep' | 'uxp' | null = bridge.inUxp ? 'uxp' : cs ? 'cep' : null

export const available = platform !== null

function evalRaw(script: string): Promise<string> {
  return new Promise((resolve, reject) => {
    if (!cs) {
      reject(new Error('Not running inside Premiere Pro.'))
      return
    }
    cs.evalScript(script, resolve)
  })
}

/** No time limit: an export or an Apply on a big project can take a while. */
async function call<T>(fn: string, arg?: unknown): Promise<T> {
  if (platform === 'uxp') return bridge.call<T>('host', fn, arg, 0)
  const script = arg === undefined ? `${fn}()` : `${fn}(${JSON.stringify(JSON.stringify(arg))})`
  const raw = await evalRaw(script)
  if (raw === 'EvalScript error.' || raw === undefined) {
    throw new Error(`${fn}: ExtendScript error (host.jsx failed to load or threw outside its guard)`)
  }
  let parsed: { ok: boolean; data?: T; error?: string; line?: number }
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error(`${fn}: unreadable reply: ${raw.slice(0, 200)}`)
  }
  if (!parsed.ok) throw new Error(`${parsed.error}${parsed.line ? ` (host.jsx line ${parsed.line})` : ''}`)
  return parsed.data as T
}

/** Load sentinel: if PM_ping is missing, host.jsx did not parse; try once to re-evaluate it. */
export async function connect(): Promise<{ app: string; version: string; sequence: string | null }> {
  // The plugin answers PM_ping once its side of the bridge is up.
  if (platform === 'uxp') return bridge.call('host', 'PM_ping', undefined, 5000)
  if (!cs) throw new Error('Not running inside Premiere Pro.')
  const has = await evalRaw('typeof PM_ping')
  if (has !== 'function' && typeof SystemPath !== 'undefined') {
    const ext = cs.getSystemPath(SystemPath.EXTENSION).replace(/\\/g, '/')
    await evalRaw(`$.evalFile("${ext}/jsx/host.jsx")`)
  }
  return call('PM_ping')
}

/**
 * Why host.jsx is not answering, for the Log when connect() gives up. Each
 * check is a separate evalScript of plain ES3, so one failing does not hide
 * the others: is PM_ping defined, is the built-in JSON intact (_pmErr needs
 * it, so a broken JSON throws outside the guard), the Premiere version, and
 * the file's own load error with its line.
 */
export async function diagnose(): Promise<string> {
  if (platform === 'uxp') return 'UXP build: the plugin did not answer PM_ping (open UXP Developer Tools > Debug for its console)'
  if (!cs) return 'not in CEP'
  const ext = typeof SystemPath !== 'undefined' ? cs.getSystemPath(SystemPath.EXTENSION).replace(/\\/g, '/') : '?'
  const jsx = `${ext}/jsx/host.jsx`
  const checks: Array<[string, string]> = [
    ['typeof PM_ping', 'typeof PM_ping'],
    ['JSON', 'typeof JSON === "object" ? (typeof JSON.stringify) + "/" + (typeof JSON.parse) : typeof JSON'],
    ['premiere', 'String(app.version)'],
    ['engine', 'String($.engineName) + " " + String($.version)'],
    ['file', `(function(){var f=new File(${JSON.stringify(jsx)});return f.exists?"exists, "+f.length+" bytes":"missing"})()`],
    ['evalFile', `(function(){try{$.evalFile(${JSON.stringify(jsx)});return "ok, PM_ping is "+(typeof PM_ping)}catch(e){return "threw: "+e.message+" (line "+e.line+")"}})()`],
  ]
  const out: string[] = [`path ${jsx}`]
  for (const [label, script] of checks) {
    const raw = await Promise.race([
      evalRaw(script),
      new Promise<string>((r) => setTimeout(() => r('(no reply in 5 s)'), 5000)),
    ])
    out.push(`${label}: ${raw}`)
  }
  return out.join(' | ')
}

export const projectInfo = () => call<{ name: string | null; path: string | null }>('PM_projectInfo')
/** UXP build: save the active project (PM_saveProject), so captures read it as it is now. */
export const saveProject = () => call<{ name: string }>('PM_saveProject')

/**
 * UXP build: the active sequence's video clips as the project was last saved
 * (files.ts projectSequenceClips), for what Premiere's UXP API can't read:
 * Scale to Frame Size and the media's colour space. The plugin matches them
 * to the live clips by track and start (premiere.ts savedFor). Empty in CEP,
 * or when the project or the sequence isn't saved.
 */
async function savedClips(): Promise<SavedClip[]> {
  try {
    const path = (await projectInfo()).path
    if (!path) return []
    const live = await call<{ sequence: string; guid?: string | null }>('PM_sequenceColour')
    return (await files.projectSequenceClips(path, live.guid ?? null, live.sequence)) ?? []
  } catch {
    return []
  }
}

/** A frame captured before: its place in the sequence (ticks), its clip, and the sequence's name when known. */
export interface CaptureWhere {
  at: number
  track: number
  name: string
  sequence?: string
}

/**
 * The frame at the playhead: the camera's clip alone, without ProMatch
 * (PM_captureFrame). With `where` (UXP build), that frame again instead: the
 * playhead goes there for the capture and comes back.
 */
export async function captureFrame(path: string, where?: CaptureWhere): Promise<CaptureInfo> {
  const saved = await savedClips()
  const info = await call<CaptureInfo>('PM_captureFrame', { path, raw: true, saved: platform === 'uxp' ? saved : undefined, ...(where ?? {}) })
  if (info.clip) fromProject(info.clip, saved)
  return info
}

/**
 * What scripting can't see on a captured clip, from the saved project when
 * it's there as it is now (same track and start): its Lumetris' LUTs (the
 * UXP plugin fills them in itself) and its Color Mode operations.
 */
export function fromProject(clip: CaptureClip, saved: SavedClip[]): void {
  if (!clip.colorMode) clip.colorModeOps = []
  const s =
    saved.find((x) => x.track === clip.track && clip.start != null && x.start === clip.start) ??
    (saved.filter((x) => x.track === clip.track && x.name === clip.name).length === 1 ? saved.find((x) => x.track === clip.track && x.name === clip.name) : undefined)
  if (!s) return
  if (clip.luts === undefined && clip.lumetri !== undefined && s.lumetri === clip.lumetri) clip.luts = s.luts
  if (clip.colorMode && s.colorMode) clip.colorModeOps = s.colorMode
  // Set by hand (Modify ▸ Color): Premiere converts it whatever the log setting (CEP's getColorSpace doesn't say).
  if (clip.media && s.media && clip.media.overridden === undefined) clip.media.overridden = s.media.overridden
}
/**
 * The frame at the playhead for calibration: the clip showing match `id`'s
 * test pattern with the tracks above it hidden, otherwise as the Program
 * Monitor shows it (PM_captureFrame `pattern`).
 */
export const capturePattern = (path: string, id: number) => call<CaptureInfo>('PM_captureFrame', { path, pattern: id })
export const selection = () => call<SelectedClip[]>('PM_selection')
export const addLumetri = () => call<{ added: number; failed: string[] }>('PM_addLumetri')
export const dumpEffects = () => call<EffectDump>('PM_dumpEffects')
export const trySetLut = (params: string[], value: string | number) => call<LutSpike>('PM_trySetLut', { params, value })

export interface ApplyResult {
  /** The ProMatch effect is not installed (Premiere did not find it by name). */
  missingEffect: boolean
  /** Only for build-1 effects, which re-render through a Revision slider. */
  revision?: number | null
  /** UXP build: the link number the clips were set to (effect build 13+, lut_engine.h linked LUTs). */
  link?: number
  clips: Array<{
    name: string
    track: number
    added: boolean
    previousId: number
    /** The LUT is stored in the effect (saved with the project), not only read from AppData. */
    embedded: boolean
    /** UXP build: set through the effect's Link instead; the effect stores the LUT itself (app.ts checkLinkCopied). */
    linked?: boolean
    /** Why it was not embedded. */
    lutNote: string | null
    /** The clip's effects listed before ProMatch (display names). Not the real order: see app.ts apply. */
    before: string[]
    /** All the clip's effects but ProMatch, Opacity and Motion. */
    effects: string[]
    /** It has a Color Mode Effect now, after the Apply (it may be empty: see app.ts colourModeGraded). */
    colorMode?: boolean
  }>
  failed?: string[]
}

export interface SequenceColour extends ColourSetup {
  sequence: string
  /** Premiere 27: the sequence's own Color Mode Effect's operations, as last saved; null when none (or not known). */
  colorMode?: ColorModeOp[] | null
  /** Color Manage Auto Detected Log and Raw Media, as last saved: Premiere converts log media itself; null when not known. */
  logColourManagement?: boolean | null
}

/**
 * The active sequence's colour setup. The UXP build's API only has linear
 * compositing, so the rest comes from the saved .prproj (files.ts
 * projectSequenceColour): `fromProject` says so, `stale` that it couldn't be
 * had from the file (Rec. 709 assumed): the sequence isn't in it yet, or,
 * with `readError`, the file couldn't be read.
 */
export async function sequenceColour(): Promise<SequenceColour & { fromProject?: boolean; stale?: boolean; readError?: string }> {
  const live = await call<SequenceColour & { guid?: string | null }>('PM_sequenceColour')
  const path = (await projectInfo().catch(() => ({ path: '' }))).path
  // Premiere 27: the sequence's own Color Mode Effect, as last saved (both builds).
  const colorMode = path ? await files.projectSequenceColorMode(path, live.guid ?? null, live.sequence).catch(() => null) : null
  const logColourManagement = path ? await files.projectLogColourManagement(path, live.guid ?? null, live.sequence).catch(() => null) : null
  if (platform !== 'uxp') return { ...live, colorMode, logColourManagement }
  let readError: string | undefined
  const saved = path
    ? await files.projectSequenceColour(path, live.guid ?? null, live.sequence).catch((e) => {
        readError = (e as Error)?.message || String(e)
        return null
      })
    : null
  if (!saved) return { ...live, stale: true, readError }
  return { ...saved, sequence: live.sequence, linearComposite: live.linearComposite, fromProject: true, colorMode, logColourManagement }
}
/** Premiere's Display Color Management preference as it is now; null when it can't be read. */
export const displayColourManagement = () => call<boolean | null>('PM_displayColourManagement')
/** How the clip that will show match `id`'s calibration pattern sits in the sequence frame (PM_clipGeometry). */
export const clipGeometry = async (id: number) => call<ClipGeometry>('PM_clipGeometry', { id, saved: platform === 'uxp' ? await savedClips() : undefined })

/** UXP build: every link the project's clips use (PM_linksInUse), for pruning old link files. */
export const linksInUse = () => call<number[]>('PM_linksInUse')
/** UXP build: the files under these link numbers were replaced, so the plugin reads their match IDs again. */
export const linksReplaced = async (links: number[]): Promise<void> => {
  if (platform === 'uxp') await call<null>('PM_linksReplaced', { links })
}

/** Reselect the selected clips so Effect Controls redraws (the effect's LUT name). */
export const refreshEffectControls = () => call<number>('PM_refreshEffectControls')

/** Open this panel, or bring it forward if it is open behind another. */
export function bringToFront(): void {
  if (platform === 'uxp') {
    void bridge.call('shell', 'showPanel').catch(() => {})
    window.focus()
    return
  }
  try {
    ;(cs as unknown as { requestOpenExtension(id: string, params: string): void } | null)?.requestOpenExtension('com.promatch.panel.main', '')
  } catch {
    // Not in CEP: nothing to bring forward.
  }
  window.focus()
}

/** Open a web page in the user's browser (a new window outside CEP). */
export function openExternal(url: string): void {
  if (platform === 'uxp') {
    void bridge.call('shell', 'openExternal', [url]).catch(() => window.open(url, '_blank'))
    return
  }
  const open = (cs as unknown as { openURLInDefaultBrowser?(url: string): void } | null)?.openURLInDefaultBrowser
  if (open) open.call(cs, url)
  else window.open(url, '_blank')
}

/** Close this panel (the helper reopens it, see app.ts watchEditRequests). */
export function closeSelf(): void {
  if (platform === 'uxp') return
  ;(cs as unknown as { closeExtension(): void } | null)?.closeExtension()
}

/** `lut`: the effect's LUT text (toEmbeddedText in core/lut.ts, or the calibration pattern). */
export const applyMatch = (id: number, lut: string) => call<ApplyResult>('PM_applyMatch', { id, lut })
