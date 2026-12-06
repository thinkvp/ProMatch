/**
 * The UXP build's counterpart of jsx/host.jsx: the same PM_* jobs, names,
 * arguments and replies (src/panel/host.ts types them), done with Premiere's
 * UXP API (require('premierepro'), Premiere 25.6+).
 *
 * The effect's LUT parameter is off limits: UXP rejects its arbitrary data
 * ("Illegal Parameter type") and reading it crashed Premiere (spikes/SPIKES.md
 * U4). Never touch it here, not even to read it. PM_applyMatch goes through
 * the effect's numeric Link instead (build 13+, lut_engine.h linked LUTs).
 *
 * What Premiere's UXP API has no getter for (the working colour space, a
 * media file's colour space, Scale to Frame Size, a Lumetri's LUTs) the panel
 * reads from the saved project and sends along (`saved`, core/prproj.ts).
 *
 * Script objects can go stale across awaits (U4: "The script object is no
 * longer valid"), so actions are built from a fresh component chain in one
 * synchronous run, straight before their transaction (setParams).
 */
import { fileOps } from './files.ts'

/* eslint-disable @typescript-eslint/no-explicit-any */
declare const require: (id: string) => any

const ppro = require('premierepro')
const uxp = require('uxp')

const EFFECT_MATCH = 'PRMT ProMatch'
const COLOR_MODE_MATCH = 'AE.ADBE CompoundComponent'
const MAC = (() => {
  try {
    return String(require('os').platform()) === 'darwin'
  } catch {
    return false
  }
})()

export class Unsupported extends Error {}

// --------------------------------------------------------------- basics

async function context(): Promise<{ project: any; seq: any }> {
  const project = await ppro.Project.getActiveProject()
  if (!project) throw new Error('No project is open.')
  const seq = await project.getActiveSequence()
  if (!seq) throw new Error('No active sequence. Open the sequence with your interview in the Timeline.')
  return { project, seq }
}

const ticksOf = (t: any): number => (typeof t?.ticksNumber === 'number' ? t.ticksNumber : Number(t?.ticks))
const tickTime = (ticks: number): any => ppro.TickTime.createWithTicks(String(Math.round(ticks)))

/** A parameter value as a plain value: getValueAtTime may wrap it as { value }. */
function plain(v: any): any {
  return v && typeof v === 'object' && 'value' in v ? v.value : v
}

/**
 * One undoable step. The actions are built by `build` inside the project
 * lock and the transaction, as Adobe's samples do: a set-value action
 * created outside them failed with "The script object is no longer valid"
 * (26.3.2; appending a component worked either way).
 */
function transact(project: any, label: string, build: () => any[]): boolean {
  let ok = false
  let error: unknown = null
  project.lockedAccess(() => {
    ok = project.executeTransaction((compound: any) => {
      try {
        for (const a of build()) compound.addAction(a)
      } catch (e) {
        error = e
      }
    }, label)
  })
  if (error) throw error
  return ok
}

interface Clip {
  item: any
  /** 0-based video track. */
  track: number
  name: string
}

/**
 * A clip as the project was last saved (core/prproj.ts SavedClip, sent by the
 * panel: host.ts savedClips), for what this API can't read: Scale to Frame
 * Size and the media's colour space.
 */
interface Saved {
  track: number
  start: number
  end: number
  name: string
  scaleToFrame: boolean
  media: { name: string; sceneReferred: boolean; overridden: boolean } | null
  lumetri: number
  luts: string[]
}

/**
 * The saved entry for live clip `c`: on the same track with the same start,
 * else on the same track under `pos` with the same name (trimmed since).
 * Null when nothing was sent or it has moved since the save.
 */
async function savedFor(saved: Saved[] | undefined, c: Clip, pos: number): Promise<Saved | null> {
  if (!Array.isArray(saved) || !saved.length) return null
  const track = c.track + 1
  const start = ticksOf(await c.item.getStartTime())
  return (
    saved.find((s) => s.track === track && s.start === start) ??
    saved.find((s) => s.track === track && s.name === c.name && s.start <= pos && pos < s.end) ??
    null
  )
}

/** The clip on `track` under sequence time `pos` (ticks), else null. */
async function clipAt(track: any, pos: number, t: number): Promise<Clip | null> {
  const items: any[] = track.getTrackItems(ppro.Constants.TrackItemType.CLIP, false) ?? []
  for (const item of items) {
    const start = ticksOf(await item.getStartTime())
    const end = ticksOf(await item.getEndTime())
    if (start <= pos && pos < end) return { item, track: t, name: String(await item.getName()) }
  }
  return null
}

/**
 * Video tracks by index, fetched afresh on every use: a track object kept
 * across other awaits fails with "The script object is no longer valid"
 * (tested 26.3.2, capturing a clip with a track above it).
 */
interface Tracks {
  count: number
  get(t: number): Promise<any>
}

async function videoTracks(seq: any): Promise<Tracks> {
  return { count: await seq.getVideoTrackCount(), get: (t: number) => seq.getVideoTrack(t) }
}

/** The clip on track `t` under `pos`, looked up again (for the same reason). */
async function refind(tracks: Tracks, c: Clip, pos: number): Promise<any> {
  const again = await clipAt(await tracks.get(c.track), pos, c.track)
  if (!again) throw new Error(`${c.name} is no longer under the playhead.`)
  return again.item
}

/** Topmost visible video clip under the playhead (what the frame shows). */
async function topClip(tracks: Tracks, pos: number): Promise<Clip | null> {
  for (let t = tracks.count - 1; t >= 0; t--) {
    if (await (await tracks.get(t)).isMuted()) continue
    const c = await clipAt(await tracks.get(t), pos, t)
    if (c) return c
  }
  return null
}

/** The camera a capture is of: the topmost selected clip under the playhead, even on a hidden track, else the topmost visible one. */
async function cameraClip(tracks: Tracks, pos: number): Promise<Clip | null> {
  for (let t = tracks.count - 1; t >= 0; t--) {
    const c = await clipAt(await tracks.get(t), pos, t)
    if (c && (await c.item.getIsSelected())) return c
  }
  return topClip(tracks, pos)
}

async function selectedVideo(tracks: Tracks): Promise<Clip[]> {
  const out: Clip[] = []
  for (let t = 0; t < tracks.count; t++) {
    const items: any[] = (await tracks.get(t)).getTrackItems(ppro.Constants.TrackItemType.CLIP, false) ?? []
    for (const item of items) {
      if (await item.getIsSelected()) out.push({ item, track: t, name: String(await item.getName()) })
    }
  }
  return out
}

interface ComponentInfo {
  index: number
  matchName: string
  displayName: string
}

async function components(item: any): Promise<ComponentInfo[]> {
  const chain = await item.getComponentChain()
  const out: ComponentInfo[] = []
  const n = chain.getComponentCount()
  for (let i = 0; i < n; i++) {
    const c = chain.getComponentAtIndex(i)
    out.push({ index: i, matchName: String(await c.getMatchName()), displayName: String(await c.getDisplayName()) })
  }
  return out
}

/** How many of the chain's first components are the clip's fixed ones (Opacity, Motion, Time Remapping), which scripting lists before its effects. */
function leadingFixed(comps: ComponentInfo[]): number {
  const fixed = ['AE.ADBE Opacity', 'AE.ADBE Motion', 'AE.ADBE Time Remapping']
  let n = 0
  while (n < comps.length && fixed.includes(comps[n].matchName)) n++
  return n
}

function effectNames(comps: ComponentInfo[]): string[] {
  return comps
    .filter((c) => c.matchName !== 'AE.ADBE Opacity' && c.matchName !== 'AE.ADBE Motion' && c.matchName !== COLOR_MODE_MATCH && !c.matchName.includes(EFFECT_MATCH))
    .map((c) => c.displayName)
}

/** Clip time for sequence time `pos`: what a clip's parameters are keyed in. */
async function clipTime(item: any, pos: number): Promise<number> {
  return pos - ticksOf(await item.getStartTime()) + ticksOf(await item.getInPoint())
}

function paramIndex(comp: any, name: string): number {
  const n = comp.getParamCount()
  for (let p = 0; p < n; p++) if (String(comp.getParam(p).displayName) === name) return p
  return -1
}

/**
 * Set parameters on `item` in one undoable step: [component index, param
 * index, value]. Built from a fresh chain with no await in between.
 */
type ParamValue = number | boolean | [number, number]

/** A keyframe for `v`: points as PointF (reads give arrays, 26.3), else a plain array. */
function keyframeFor(param: any, v: ParamValue): any {
  if (!Array.isArray(v)) return param.createKeyframe(v)
  try {
    return param.createKeyframe(new ppro.PointF(v[0], v[1]))
  } catch {
    return param.createKeyframe(v)
  }
}

async function setParams(project: any, item: any, label: string, values: Array<[number, number, ParamValue]>): Promise<boolean> {
  if (!values.length) return true
  const chain = await item.getComponentChain()
  return transact(project, label, () =>
    values.map(([ci, pi, v]) => {
      const param = chain.getComponentAtIndex(ci).getParam(pi)
      return param.createSetValueAction(keyframeFor(param, v), true)
    }),
  )
}

interface Fit {
  /** Motion values to put back, [component, param, value]; null if nothing changed. */
  saved: Array<[number, number, ParamValue]> | null
  rect: { x0: number; y0: number; x1: number; y1: number }
  turn: number
  width: number
  height: number
}

/**
 * As host.jsx _pmFitWhole: for a capture, fit the clip's whole frame into
 * the sequence frame when Motion shows only part of it (16:9 footage in a
 * 9:16 sequence) or smaller than it could, turned 90° when that fits
 * bigger. Motion by index (0 Position, 1 Scale, 2 Scale Width, 3 uniform,
 * 4 Rotation, 5 Anchor Point, 7-10 crops). UXP can't read Scale to Frame
 * Size or switch it, so `stf` comes from the saved project (off when it
 * isn't known). host.jsx switches it off for the refit; here, with it on,
 * Motion's scale is worked out on the fitted frame instead, which puts the
 * clip in the same place (Premiere resamples it to the sequence frame first,
 * so a large clip loses some detail in the capture).
 */
async function fitWhole(project: any, seq: any, item: any, pos: number, stf = false): Promise<Fit | { keyframed: true } | null> {
  const media = await mediaSize(item)
  if (!media) return null
  const chain = await item.getComponentChain()
  let mi = -1
  for (let k = 0; k < chain.getComponentCount(); k++) if ((await chain.getComponentAtIndex(k).getMatchName()) === 'AE.ADBE Motion') mi = k
  if (mi < 0) return null
  const motion = chain.getComponentAtIndex(mi)
  const used = [0, 1, 2, 4, 5, 7, 8, 9, 10].filter((i) => i < motion.getParamCount())
  for (const i of used) if (motion.getParam(i).isTimeVarying()) return { keyframed: true }
  const at = tickTime(await clipTime(item, pos))
  const val = async (i: number) => (i < motion.getParamCount() ? plain(await chain.getComponentAtIndex(mi).getParam(i).getValueAtTime(at)) : 0)
  let spar = 1
  try {
    spar = aspect(await (await seq.getSettings()).getVideoPixelAspectRatio())
  } catch {
    spar = 1
  }
  const size = await seq.getFrameSize()
  // Display units (pixels times pixel aspect), the space Motion works in.
  const Sw = Number(size.width) * spar
  const Sh = Number(size.height)
  const Cw = media.width * media.par
  const Ch = media.height
  // The frame Motion scales: with Scale to Frame Size, the clip's fitted to the sequence's.
  const g = stf ? Math.min(Sw / Cw, Sh / Ch) : 1
  // Never past 100%: upscaling adds no detail.
  const f0 = Math.min(Sw / Cw, Sh / Ch, 1)
  const f90 = Math.abs(spar - 1) < 0.001 ? Math.min(Sw / Ch, Sh / Cw, 1) : 0
  const turn = f90 > f0 * 1.02
  const f = turn ? f90 : f0
  const fw = ((turn ? Ch : Cw) * f) / Sw
  const fh = ((turn ? Cw : Ch) * f) / Sh
  const out: Fit = { saved: null, rect: { x0: (1 - fw) / 2, y0: (1 - fh) / 2, x1: (1 + fw) / 2, y1: (1 + fh) / 2 }, turn: turn ? 90 : 0, width: media.width, height: media.height }
  const p0 = (await val(0)) as number[]
  const a0 = (await val(5)) as number[]
  const sy = Number(await val(1)) / 100
  const uniform = String(await val(3)) !== 'false'
  const sx = uniform ? sy : Number(await val(2)) / 100
  const Fw = Cw * g
  const Fh = Ch * g
  const cx0 = Number(p0[0]) * Sw - sx * Number(a0[0]) * Fw
  const cy0 = Number(p0[1]) * Sh - sy * Number(a0[1]) * Fh
  let cropped = false
  for (const i of [7, 8, 9, 10]) if (Math.abs(Number(await val(i))) > 1e-6) cropped = true
  const turned = Math.abs(Number(await val(4))) > 1e-6
  const tol = 0.5
  const inside = cx0 >= -tol && cy0 >= -tol && cx0 + sx * Fw <= Sw + tol && cy0 + sy * Fh <= Sh + tol
  if (!cropped && !turned && inside && Math.min(sx, sy) * g >= f * 0.98) {
    out.rect = { x0: cx0 / Sw, y0: cy0 / Sh, x1: (cx0 + sx * Fw) / Sw, y1: (cy0 + sy * Fh) / Sh }
    out.turn = 0
    return out
  }
  const wanted: Array<[number, ParamValue]> = [
    [5, [0.5, 0.5]],
    [0, [0.5, 0.5]],
    [1, (f / g) * 100],
    [2, (f / g) * 100],
    [4, turn ? 90 : 0], // positive is clockwise (tested 27.0.0, CEP)
    ...[7, 8, 9, 10].filter((i) => i < motion.getParamCount()).map((i) => [i, 0] as [number, ParamValue]),
  ]
  const saved: Array<[number, number, ParamValue]> = []
  for (const [i] of wanted) {
    const v = await val(i)
    saved.push([mi, i, Array.isArray(v) ? [Number(v[0]), Number(v[1])] : (v as number)])
  }
  if (!(await setParams(project, item, 'ProMatch: fit the whole clip for the capture', wanted.map(([i, v]) => [mi, i, v])))) throw new Error('Premiere refused the Motion change')
  out.saved = saved
  return out
}

/**
 * Lumetri vignette amount when one is switched on, else null. In Lumetri's
 * parameters the Vignette section is a "Vignette" heading, then "Active",
 * then "Amount". Only those two are read: other Lumetri parameters hold
 * arbitrary data, which UXP may not survive reading (U4).
 */
async function vignette(item: any, comps: ComponentInfo[], at: number): Promise<number | null> {
  const chain = await item.getComponentChain()
  for (const info of comps) {
    if (!info.matchName.includes('Lumetri')) continue
    const comp = chain.getComponentAtIndex(info.index)
    let inSection = false
    let active = true
    for (let p = 0; p < comp.getParamCount(); p++) {
      const param = comp.getParam(p)
      const name = String(param.displayName)
      if (name === 'Vignette') {
        inSection = true
        continue
      }
      if (!inSection) continue
      if (name === 'Active') active = String(plain(await param.getValueAtTime(tickTime(at)))) === 'true'
      if (name === 'Amount') {
        const amount = Number(plain(await param.getValueAtTime(tickTime(at))))
        return active && Math.abs(amount) > 0.01 ? amount : null
      }
    }
  }
  return null
}

/** `saved`: the clip as last saved; null when the panel sent clips but this one isn't among them (added or moved since the save). */
async function clipInfo(c: Clip, pos: number, saved?: Saved | null): Promise<Record<string, unknown>> {
  let multicam = false
  try {
    const pi = await c.item.getProjectItem()
    const clipItem = ppro.ClipProjectItem.cast(pi)
    multicam = !!(clipItem && (await clipItem.isMulticamClip()))
  } catch {
    // Not a clip project item.
  }
  let comps: ComponentInfo[] = []
  try {
    comps = await components(c.item)
  } catch {
    // No effects to report.
  }
  const lumetris = comps.filter((x) => x.matchName === 'AE.ADBE Lumetri').length
  let vig: number | null = null
  try {
    vig = await vignette(c.item, comps, await clipTime(c.item, pos))
  } catch {
    vig = null
  }
  let start: number | null = null
  try {
    start = ticksOf(await c.item.getStartTime())
  } catch {
    start = null
  }
  return {
    name: c.name,
    track: c.track + 1,
    start,
    multicam,
    effects: effectNames(comps),
    // UXP has no media colour space getter (CEP: projectItem.getColorSpace()):
    // as last saved, when the panel found the clip in the project file.
    media: saved?.media ? { name: saved.media.name, sceneReferred: saved.media.sceneReferred, overridden: saved.media.overridden, fromProject: true } : null,
    notSaved: saved === null,
    // Its Lumetris' LUTs, which this API can't read: as last saved, and only
    // while it has as many Lumetris as then (else one came or went since).
    lumetri: lumetris,
    luts: saved && Array.isArray(saved.luts) && saved.lumetri === lumetris ? saved.luts : null,
    vignette: vig,
    colorMode: comps.some((x) => x.matchName === COLOR_MODE_MATCH),
  }
}

/** HH:MM:SS:FF for a label; seconds when the frame rate can't be read. */
async function timecode(seq: any, time: any): Promise<string> {
  const secs = Number(time.seconds) || ticksOf(time) / 254016000000
  let fps = 0
  try {
    const fr = (await seq.getSettings()).getVideoFrameRate()
    fps = Number(fr?.value) || (Number(fr?.ticksPerFrame) ? 254016000000 / Number(fr.ticksPerFrame) : 0)
  } catch {
    fps = 0
  }
  const pad = (n: number) => String(Math.floor(n)).padStart(2, '0')
  if (!(fps > 0)) return `${pad(secs / 3600)}:${pad((secs % 3600) / 60)}:${pad(secs % 60)}.${String(Math.round((secs % 1) * 100)).padStart(2, '0')}`
  // Non-drop-frame, as Premiere shows it: whole frames counted at the
  // nominal rate (flooring seconds × fps came out a frame early: 2:16:10 for 2:16:11).
  const nominal = Math.round(fps)
  const frames = Math.round(secs * fps)
  const s = Math.floor(frames / nominal)
  return `${pad(s / 3600)}:${pad((s % 3600) / 60)}:${pad(s % 60)}:${pad(frames % nominal)}`
}

async function exportFrame(seq: any, time: any, base: string, width: number, height: number): Promise<string> {
  // Name and folder apart, the folder with the platform's separators and a
  // trailing one: with forward slashes on Windows it wrote nothing (U1).
  const i = Math.max(base.lastIndexOf('/'), base.lastIndexOf('\\'))
  const name = `${base.slice(i + 1)}.png`
  const dir = base.slice(0, i)
  const folder = MAC ? `${dir.replace(/\\/g, '/')}/` : `${dir.replace(/\//g, '\\')}\\`
  await ppro.Exporter.exportSequenceFrame(seq, time, name, folder, width, height)
  return `${base}.png`
}

/** Premiere may write the frame after the export returns, and its return value can't be trusted (U1). */
async function waitForFile(p: string, ms: number): Promise<boolean> {
  const t0 = Date.now()
  let last = -1
  while (Date.now() - t0 < ms) {
    const s = (await fileOps.stat(p)) as { size: number } | null
    if (s && s.size > 0 && s.size === last) return true
    last = s ? s.size : -1
    await new Promise((r) => setTimeout(r, 150))
  }
  return false
}

// ----------------------------------------------------------- linked LUTs

/** <data>/links, where the effect looks for <link>.pmlut (lut_engine.h). */
async function linksDir(): Promise<string> {
  const env = (await fileOps.env()) as { appData: string; platform: string }
  const sep = env.platform === 'darwin' ? '/' : '\\'
  const dir = `${env.appData}${sep}ProMatch${sep}links`
  await fileOps.mkdirp(dir)
  return dir
}

/** Write the effect text under a fresh link number (via a temp file, so the effect never reads half). */
async function writeLink(text: string): Promise<number> {
  const dir = await linksDir()
  const sep = dir.includes('/') ? '/' : '\\'
  for (let tries = 0; tries < 20; tries++) {
    const link = 1 + Math.floor(Math.random() * 9999998)
    const path = `${dir}${sep}${link}.pmlut`
    if (await fileOps.stat(path)) continue
    await fileOps.writeText(`${path}.tmp`, text)
    await fileOps.rename(`${path}.tmp`, path)
    return link
  }
  throw new Error('Could not pick a free link number.')
}

const linkIds = new Map<number, number>()

/** The match ID in link <link>'s text ("PMLUT3 <id> ..."), 0 if none. */
async function matchIdOfLink(link: number): Promise<number> {
  link = Math.round(link)
  if (!(link > 0)) return 0
  const known = linkIds.get(link)
  if (known !== undefined) return known
  try {
    const dir = await linksDir()
    const sep = dir.includes('/') ? '/' : '\\'
    const head = String(await fileOps.readText(`${dir}${sep}${link}.pmlut`)).slice(0, 40)
    const m = /^PMLUT[23] (\d+) /.exec(head)
    const id = m ? Number(m[1]) : 0
    linkIds.set(link, id)
    return id
  } catch {
    // No file (yet): not remembered, since the panel may still bring it over
    // from beside the project (app.ts syncLinks), and Apply must then find the clip.
    return 0
  }
}

/** The panel replaced link files (app.ts syncLinks): read their match IDs again. */
function forgetLinkIds(links: number[]): void {
  for (const link of links) linkIds.delete(Math.round(Number(link)))
}

/**
 * Every video clip in the sequence whose ProMatch effect links match `id`.
 * Only the Link (a number) is read: never the LUT parameter (U4).
 */
async function clipsWithMatch(tracks: Tracks, id: number): Promise<Clip[]> {
  const out: Clip[] = []
  for (let t = 0; t < tracks.count; t++) {
    const items: any[] = (await tracks.get(t)).getTrackItems(ppro.Constants.TrackItemType.CLIP, false) ?? []
    for (const item of items) {
      const chain = await item.getComponentChain()
      for (let k = 0; k < chain.getComponentCount(); k++) {
        const comp = chain.getComponentAtIndex(k)
        if (!String(await comp.getMatchName()).includes(EFFECT_MATCH)) continue
        const li = paramIndex(comp, 'Link')
        if (li < 0) break
        const at = tickTime(ticksOf(await item.getInPoint()))
        const link = Number(plain(await chain.getComponentAtIndex(k).getParam(li).getValueAtTime(at)))
        if ((await matchIdOfLink(link)) === id) out.push({ item, track: t, name: String(await item.getName()) })
        break
      }
    }
  }
  return out
}

// ------------------------------------------------------------ calibration

/** "1:1", "2:1" or "1.0" as a number, else 1 (host.jsx _pmAspect). */
function aspect(v: unknown): number {
  const s = String(v)
  const m = /^\s*([\d.]+)\s*[:/]\s*([\d.]+)\s*$/.exec(s)
  const r = m ? Number(m[1]) / Number(m[2]) : Number(s)
  return r > 0.1 && r < 10 ? r : 1
}

/** The clip's media frame size from its project metadata (host.jsx _pmMediaSize), or null. */
async function mediaSize(item: any): Promise<{ width: number; height: number; par: number } | null> {
  try {
    const pi = await item.getProjectItem()
    const m = /VideoInfo>\s*(\d+)\s*x\s*(\d+)\s*(?:\(([\d.]+)\))?/.exec(String(await ppro.Metadata.getProjectMetadata(pi)))
    if (!m) return null
    let par = m[3] ? Number(m[3]) : 1
    try {
      par = Number(await ppro.ClipProjectItem.cast(pi).getFootageInterpretation().then((f: any) => f.getPixelAspectRatio())) || par
    } catch {
      // Keep the metadata's.
    }
    return { width: Number(m[1]), height: Number(m[2]), par: par > 0.1 && par < 10 ? par : 1 }
  } catch {
    return null
  }
}

/**
 * The clip calibration reads the pattern from (host.jsx _pmPatternClip):
 * the topmost clip under the playhead that shows it, even on a hidden track
 * (selected, or its ProMatch links match `id`), else the topmost visible
 * one with `pattern` false.
 */
async function patternClip(tracks: Tracks, pos: number, id: number): Promise<(Clip & { pattern: boolean }) | null> {
  for (let t = tracks.count - 1; t >= 0; t--) {
    const c = await clipAt(await tracks.get(t), pos, t)
    if (!c) continue
    if (await c.item.getIsSelected()) return { ...c, pattern: true }
    if (id && (await linkedMatchOf(c.item)) === id) return { ...c, pattern: true }
  }
  const top = await topClip(tracks, pos)
  return top ? { ...top, pattern: false } : null
}

/** The match ID a clip's ProMatch links (0 if none). */
async function linkedMatchOf(item: any): Promise<number> {
  const chain = await item.getComponentChain()
  for (let k = 0; k < chain.getComponentCount(); k++) {
    const comp = chain.getComponentAtIndex(k)
    if (!String(await comp.getMatchName()).includes(EFFECT_MATCH)) continue
    const li = paramIndex(comp, 'Link')
    if (li < 0) return 0
    const at = tickTime(ticksOf(await item.getInPoint()))
    return matchIdOfLink(Number(plain(await chain.getComponentAtIndex(k).getParam(li).getValueAtTime(at))))
  }
  return 0
}

/**
 * As host.jsx PM_captureFrame `pattern`: the clip showing the pattern with
 * the tracks above it hidden and its own shown, otherwise as the Program
 * Monitor shows it.
 */
async function capturePattern(seq: any, base: string, id: number): Promise<Record<string, any>> {
  const time = await seq.getPlayerPosition()
  const pos = ticksOf(time)
  const size = await seq.getFrameSize()
  const width = Math.round(Number(size.width))
  const height = Math.round(Number(size.height))
  const tracks = await videoTracks(seq)
  const pick = await patternClip(tracks, pos, id)
  const info: Record<string, any> = { timecode: await timecode(seq, time), sequence: String(seq.name), width, height, clip: pick ? await clipInfo(pick, pos) : null }
  if (!pick || !pick.pattern) {
    if (info.clip) info.clip.pattern = false
    await exportFrame(seq, time, base, width, height)
    return info
  }
  const changed: Array<{ track: number; muted: boolean; n: number }> = []
  try {
    for (let t = pick.track + 1; t < tracks.count; t++) {
      if (!(await (await tracks.get(t)).isMuted()) && (await clipAt(await tracks.get(t), pos, t))) {
        await (await tracks.get(t)).setMute(true)
        changed.push({ track: t, muted: false, n: t + 1 })
      }
    }
    if (await (await tracks.get(pick.track)).isMuted()) {
      await (await tracks.get(pick.track)).setMute(false)
      changed.push({ track: pick.track, muted: true, n: pick.track + 1 })
    }
    await waitForFile(await exportFrame(seq, time, base, width, height), 15000)
  } finally {
    for (let j = changed.length - 1; j >= 0; j--) {
      try {
        await (await tracks.get(changed[j].track)).setMute(changed[j].muted)
      } catch {
        // Reported through `hidden`.
      }
    }
  }
  info.clip.hidden = changed.filter((c) => !c.muted).map((c) => c.n)
  info.clip.shown = changed.length > 0 && changed[changed.length - 1].muted
  info.clip.pattern = true
  return info
}

// ---------------------------------------------------------- entry points

export const premiereOps: Record<string, (arg?: any) => Promise<unknown>> = {
  async PM_ping() {
    const project = await ppro.Project.getActiveProject().catch(() => null)
    const seq = project ? await project.getActiveSequence().catch(() => null) : null
    return {
      app: 'Premiere Pro',
      version: String(uxp.host?.version ?? ''),
      hasActiveSequence: !!seq,
      sequence: seq ? String(seq.name) : null,
    }
  },

  /**
   * Save the active project (the panel's Save project button): ProMatch
   * reads clip settings from the saved file, so saving before a capture
   * means it sees what's on screen. A project never saved has no file to
   * save to: Premiere's own Save (Ctrl+S) asks where.
   */
  async PM_saveProject() {
    const project = await ppro.Project.getActiveProject().catch(() => null)
    if (!project) throw new Error('No project is open.')
    if (!project.path) throw new Error("This project has never been saved: save it once in Premiere (File > Save), then ProMatch's button can save it.")
    if (typeof project.save !== 'function') {
      const methods = new Set<string>()
      for (let p = project; p && p !== Object.prototype; p = Object.getPrototypeOf(p)) for (const k of Object.getOwnPropertyNames(p)) methods.add(k)
      throw new Unsupported(`This Premiere can't save the project from a plugin (its project offers: ${[...methods].filter((k) => k !== 'constructor').join(', ')}). Save it with Ctrl+S.`)
    }
    const ok = await project.save()
    if (ok === false) throw new Error('Premiere did not save the project.')
    return { name: String(project.name) }
  },

  async PM_projectInfo() {
    const project = await ppro.Project.getActiveProject().catch(() => null)
    if (!project) return { name: null, path: null }
    // UXP gives the path in Windows' long form (\\?\D:\...); the panel wants the plain one.
    const path = project.path ? String(project.path).replace(/^\\\\\?\\/, '') : null
    return { name: String(project.name), path }
  },

  /**
   * As host.jsx PM_captureFrame: with `raw`, the camera alone, the tracks
   * above it hidden, its own track shown and its ProMatch Amounts at 0 for
   * the export, all put back after it.
   */
  async PM_captureFrame(a: { path: string; raw?: boolean; pattern?: number; saved?: Saved[]; at?: number; track?: number; name?: string; sequence?: string }) {
    const { project, seq } = await context()
    if (a.pattern) return capturePattern(seq, a.path, Math.round(Number(a.pattern)))
    /*
     * A frame captured before, again (`at`: its sequence ticks then, `track`
     * and `name`: its clip): the playhead goes there for the capture and comes
     * back after it, so the export is the one every capture uses, at the
     * playhead. That Premiere took the playhead there is checked, not assumed.
     */
    if (a.at !== undefined) {
      if (a.sequence && String(seq.name) !== a.sequence) throw new Error(`The frame was captured in sequence ${a.sequence}: open it in the Timeline first.`)
      const want = Math.round(Number(a.at))
      const back = ticksOf(await seq.getPlayerPosition())
      try {
        await seq.setPlayerPosition(tickTime(want))
        const t0 = Date.now()
        // Within a millisecond (254016000 ticks): the same frame at any frame rate.
        while (Math.abs(ticksOf(await seq.getPlayerPosition()) - want) > 254016000) {
          if (Date.now() - t0 > 2000) throw new Error("Premiere didn't move the playhead to where the frame was captured.")
          await new Promise((r) => setTimeout(r, 50))
        }
        return await premiereOps.PM_captureFrame({ ...a, at: undefined })
      } finally {
        try {
          await seq.setPlayerPosition(tickTime(back))
        } catch {
          // The playhead stays on the captured frame.
        }
      }
    }
    const time = await seq.getPlayerPosition()
    const pos = ticksOf(time)
    const size = await seq.getFrameSize()
    const width = Math.round(Number(size.width))
    const height = Math.round(Number(size.height))
    const tracks = await videoTracks(seq)
    let pick: Clip | null
    if (a.track) {
      // The clip it was captured from, selected or not.
      const t = Math.round(Number(a.track)) - 1
      pick = t >= 0 && t < tracks.count ? await clipAt(await tracks.get(t), pos, t) : null
      if (!pick || (a.name && pick.name !== a.name)) throw new Error(`${a.name ?? 'The clip'} is no longer on V${t + 1} where the frame was captured.`)
    } else pick = a.raw ? await cameraClip(tracks, pos) : await topClip(tracks, pos)
    const saved = pick ? await savedFor(a.saved, pick, pos) : null
    const info: Record<string, any> = {
      timecode: await timecode(seq, time),
      sequence: String(seq.name),
      width,
      height,
      clip: pick ? await clipInfo(pick, pos, saved) : null,
    }
    // Where it was taken, to take it again there (the `at` above).
    if (info.clip) info.clip.at = pos
    if (!a.raw || !pick) {
      await exportFrame(seq, time, a.path, width, height)
      return info
    }

    const changed: Array<{ track: number; muted: boolean; n: number }> = []
    const restore: Array<[number, number, number]> = []
    let fit: Awaited<ReturnType<typeof fitWhole>> = null
    let fitError: string | null = null
    let keyed = 0
    let link = 0
    try {
      for (let t = pick.track + 1; t < tracks.count; t++) {
        if (!(await (await tracks.get(t)).isMuted()) && (await clipAt(await tracks.get(t), pos, t))) {
          await (await tracks.get(t)).setMute(true)
          changed.push({ track: t, muted: false, n: t + 1 })
        }
      }
      if (await (await tracks.get(pick.track)).isMuted()) {
        await (await tracks.get(pick.track)).setMute(false)
        changed.push({ track: pick.track, muted: true, n: pick.track + 1 })
      }
      // ProMatch's Amount to 0 (its LUT parameter is never touched).
      const item = await refind(tracks, pick, pos)
      const at = await clipTime(item, pos)
      const chain = await item.getComponentChain()
      for (let k = 0; k < chain.getComponentCount(); k++) {
        const comp = chain.getComponentAtIndex(k)
        if (!String(await comp.getMatchName()).includes(EFFECT_MATCH)) continue
        // Its Link number: the effect reports the sequence's colour setup under it (core/live.ts).
        const li = paramIndex(comp, 'Link')
        if (li >= 0 && !link) link = Math.round(Number(plain(await comp.getParam(li).getValueAtTime(tickTime(at))))) || 0
        const pi = paramIndex(comp, 'Amount')
        if (pi < 0) continue
        const amount = comp.getParam(pi)
        // Keyframed: setting it would touch the keyframes, so it stays on.
        if (amount.isTimeVarying()) {
          keyed++
          continue
        }
        const v = Number(plain(await amount.getValueAtTime(tickTime(at))))
        if (v) restore.push([k, pi, v])
      }
      await setParams(project, await refind(tracks, pick, pos), 'ProMatch: capture without the match', restore.map(([k, pi]) => [k, pi, 0]))
      try {
        fit = await fitWhole(project, seq, await refind(tracks, pick, pos), pos, saved?.scaleToFrame === true)
      } catch (e) {
        fitError = (e as Error).message
      }
      const file = await exportFrame(seq, time, a.path, width, height)
      // Put things back only once the frame is on disk.
      await waitForFile(file, 15000)
    } finally {
      if (fit && 'saved' in fit && fit.saved) {
        try {
          await setParams(project, await refind(tracks, pick, pos), 'ProMatch: restore Motion after the capture', fit.saved)
        } catch {
          // The Log says the clip was refitted; Undo puts it back.
        }
      }
      try {
        if (restore.length) await setParams(project, await refind(tracks, pick, pos), 'ProMatch: restore the match', restore)
      } catch {
        // Reported by the Amount still being 0; nothing better to do here.
      }
      for (let j = changed.length - 1; j >= 0; j--) {
        try {
          await (await tracks.get(changed[j].track)).setMute(changed[j].muted)
        } catch {
          // Leave it; the panel's Log says which tracks were touched.
        }
      }
    }
    const clip = info.clip
    clip.hidden = changed.filter((c) => !c.muted).map((c) => c.n)
    clip.shown = changed.length > 0 && changed[changed.length - 1].muted
    clip.bypassed = restore.length
    if (link > 0) clip.link = link
    if (keyed) clip.keyedMatch = keyed
    if (fit && 'keyframed' in fit) clip.keyframed = true
    else if (fit && 'rect' in fit) clip.whole = { rect: fit.rect, width: fit.width, height: fit.height, reframed: !!fit.saved, turn: fit.turn }
    if (fitError) clip.fitError = fitError
    clip.raw = true
    return info
  },

  async PM_selection() {
    const { seq } = await context()
    const out = []
    for (const c of await selectedVideo(await videoTracks(seq))) {
      const comps = await components(c.item)
      out.push({ name: c.name, track: c.track + 1, hasLumetri: comps.some((x) => x.matchName.includes('Lumetri')) })
    }
    return out
  },

  async PM_addLumetri() {
    const { project, seq } = await context()
    const sel = await selectedVideo(await videoTracks(seq))
    if (!sel.length) throw new Error("Select the target camera's clip(s) in the Timeline first.")
    const names: string[] = await ppro.VideoFilterFactory.getMatchNames()
    const lumetri = names.find((n) => n === 'AE.ADBE Lumetri') ?? names.find((n) => /Lumetri/.test(n))
    if (!lumetri) throw new Error('Lumetri Color is not among Premiere\'s video effects.')
    let added = 0
    const failed: string[] = []
    for (const c of sel) {
      try {
        const comp = await ppro.VideoFilterFactory.createComponent(lumetri)
        const chain = await c.item.getComponentChain()
        if (transact(project, 'ProMatch: add Lumetri Color', () => [chain.createAppendComponentAction(comp)])) added++
        else failed.push(c.name)
      } catch {
        failed.push(c.name)
      }
    }
    return { added, failed }
  },

  /**
   * As host.jsx PM_applyMatch, through the effect's Link (build 13+): UXP
   * can't set the LUT parameter, so the text goes to <data>/links/<link>.pmlut
   * and Link is set to <link> on the selected clips (the effect added where
   * missing) and on every clip already using match `id`. The effect renders
   * the file, and copies it into its LUT parameter when Link changes, if
   * Premiere tells it (the panel checks effect.log: linkCopied).
   */
  async PM_applyMatch(a: { id: number; lut: string }) {
    const id = Math.round(Number(a.id))
    if (!(id > 0)) throw new Error('Bad match id.')
    if (!a.lut) throw new Error('No LUT to apply.')
    const { project, seq } = await context()
    const names: string[] = await ppro.VideoFilterFactory.getMatchNames()
    const matchName = names.find((n) => n.includes(EFFECT_MATCH))
    if (!matchName) return { missingEffect: true, clips: [] }
    const tracks = await videoTracks(seq)
    const pos = ticksOf(await seq.getPlayerPosition())
    const sel = await selectedVideo(tracks)
    const existing = await clipsWithMatch(tracks, id)
    if (!sel.length && !existing.length) throw new Error("Select the target camera's clip(s) in the Timeline first.")

    const link = await writeLink(a.lut)
    // The calibration pattern's text carries no ID: remember whose it is.
    linkIds.set(link, id)

    // Targets: the selection and the clips already on this match, once each.
    const targets: Array<Clip & { start: number }> = []
    for (const c of [...sel, ...existing]) {
      const start = ticksOf(await c.item.getStartTime())
      if (!targets.some((t) => t.track === c.track && t.start === start)) targets.push({ ...c, start })
    }
    const fresh = async (c: Clip & { start: number }) => {
      const items: any[] = (await tracks.get(c.track)).getTrackItems(ppro.Constants.TrackItemType.CLIP, false) ?? []
      for (const item of items) if (ticksOf(await item.getStartTime()) === c.start) return item
      throw new Error(`${c.name} moved`)
    }

    const clips = []
    const failed: string[] = []
    for (const c of targets) {
      try {
        let comps = await components(await fresh(c))
        let added = false
        if (!comps.some((x) => x.matchName.includes(EFFECT_MATCH))) {
          const comp = await ppro.VideoFilterFactory.createComponent(matchName)
          const chain = await (await fresh(c)).getComponentChain()
          /*
           * Last in Effect Controls, so it renders after the clip's Lumetri
           * and other effects, which the target frame was captured through.
           * Append puts it first instead, under Motion and Opacity (27.0,
           * seen 2026-12-06): scripting lists the clip's effects the other
           * way round from Effect Controls, after Opacity and Motion. So it
           * goes in straight after those; when Premiere puts it anywhere
           * else, it is appended as before.
           */
          const at = leadingFixed(comps)
          let inserted = false
          if (at < comps.length && typeof chain.createInsertComponentAction === 'function') {
            try {
              inserted = transact(project, 'ProMatch: add the effect', () => [chain.createInsertComponentAction(comp, at)])
            } catch {
              inserted = false
            }
          }
          if (inserted) {
            const now = await components(await fresh(c))
            if (now.findIndex((x) => x.matchName.includes(EFFECT_MATCH)) !== at) {
              const wrong = (await (await fresh(c)).getComponentChain()).getComponentAtIndex(now.findIndex((x) => x.matchName.includes(EFFECT_MATCH)))
              const again = await (await fresh(c)).getComponentChain()
              transact(project, 'ProMatch: add the effect', () => [again.createRemoveComponentAction(wrong)])
              inserted = false
            }
          }
          if (!inserted) {
            const comp2 = await ppro.VideoFilterFactory.createComponent(matchName)
            const chain2 = await (await fresh(c)).getComponentChain()
            if (!transact(project, 'ProMatch: add the effect', () => [chain2.createAppendComponentAction(comp2)])) throw new Error('not added')
          }
          added = true
          comps = await components(await fresh(c))
        }
        const fx = comps.find((x) => x.matchName.includes(EFFECT_MATCH))!
        const item = await fresh(c)
        const chain = await item.getComponentChain()
        const linkIndex = paramIndex(chain.getComponentAtIndex(fx.index), 'Link')
        let previousId = 0
        let lutNote: string | null = null
        if (linkIndex < 0) {
          lutNote = 'this ProMatch effect has no Link (build 13+): restart Premiere after updating ProMatch'
        } else {
          previousId = await matchIdOfLink(Number(plain(await chain.getComponentAtIndex(fx.index).getParam(linkIndex).getValueAtTime(tickTime(await clipTime(item, pos))))))
          await setParams(project, item, 'ProMatch: apply match', [[fx.index, linkIndex, link]])
        }
        clips.push({
          name: c.name,
          track: c.track + 1,
          added,
          previousId,
          embedded: false,
          linked: linkIndex >= 0,
          lutNote,
          before: effectNames(comps.slice(0, fx.index)),
          effects: effectNames(comps),
          colorMode: comps.some((x) => x.matchName === COLOR_MODE_MATCH),
        })
      } catch {
        failed.push(c.name)
      }
    }
    return { missingEffect: false, link, clips, failed }
  },

  /**
   * Deselect and reselect the selected clips, as host.jsx does: Premiere then
   * sends the effect UPDATE_PARAMS_UI, where it relabels its LUT button with
   * the new LUT's name.
   */
  /**
   * Every link the project's clips use, in every sequence: what pruning old
   * link files must keep (app.ts pruneLinks). Reads only Link (a number).
   */
  async PM_linksInUse() {
    const project = await ppro.Project.getActiveProject()
    if (!project) throw new Error('No project is open.')
    const used = new Set<number>()
    for (const seq of (await project.getSequences()) ?? []) {
      const tracks = await videoTracks(seq)
      for (let t = 0; t < tracks.count; t++) {
        const items: any[] = (await tracks.get(t)).getTrackItems(ppro.Constants.TrackItemType.CLIP, false) ?? []
        for (const item of items) {
          const chain = await item.getComponentChain()
          for (let k = 0; k < chain.getComponentCount(); k++) {
            const comp = chain.getComponentAtIndex(k)
            if (!String(await comp.getMatchName()).includes(EFFECT_MATCH)) continue
            const li = paramIndex(comp, 'Link')
            if (li < 0) continue
            const v = Math.round(Number(plain(await chain.getComponentAtIndex(k).getParam(li).getValueAtTime(tickTime(ticksOf(await item.getInPoint()))))))
            if (v > 0) used.add(v)
          }
        }
      }
    }
    return [...used]
  },

  /** The panel put other files under these link numbers (app.ts syncLinks). */
  async PM_linksReplaced(a: { links: number[] }) {
    forgetLinkIds(Array.isArray(a?.links) ? a.links : [])
    return null
  },

  async PM_refreshEffectControls() {
    const { seq } = await context()
    const items: any[] = ((await (await seq.getSelection()).getTrackItems()) ?? []).slice()
    if (!items.length) return 0
    await seq.clearSelection()
    await new Promise((r) => setTimeout(r, 150))
    // The selection getSelection gives is live (clearing empties it), so build
    // a new one; createEmptySelection's selection is valid only inside its
    // callback, synchronously (Adobe's reference).
    let set = false
    ppro.TrackItemSelection.createEmptySelection((again: any) => {
      for (const it of items) again.addItem(it, true)
      set = !!seq.setSelection(again)
    })
    if (!set) throw new Error('Premiere did not take the selection back; select the clips again.')
    return items.length
  },

  /**
   * What UXP knows of the colour setup: linear compositing, live. The
   * working space and the other switches come from the saved .prproj on the
   * panel's side (host.ts sequenceColour), found by this GUID.
   */
  async PM_sequenceColour() {
    const { seq } = await context()
    let linear = false
    try {
      linear = !!(await (await seq.getSettings()).getCompositeInLinearColor())
    } catch {
      linear = false
    }
    let guid: string | null = null
    try {
      const g = seq.guid
      guid = g ? String(typeof g.toString === 'function' ? g.toString() : g) : null
      if (guid && !/^[0-9a-f-]{20,}$/i.test(guid)) guid = null
    } catch {
      guid = null
    }
    return {
      sequence: String(seq.name),
      guid,
      working: { name: 'Rec. 709', isSceneReferred: false, primaries: 0, transfer: 0, matrix: 0 },
      autoToneMap: false,
      gamutCompression: false,
      linearComposite: linear,
    }
  },

  /** No preference API in UXP: the panel falls back to Premiere's prefs file. */
  async PM_displayColourManagement() {
    return null
  },

  /**
   * As host.jsx PM_clipGeometry: how the clip that will show match `id`'s
   * pattern sits in the sequence frame. Media size from the clip's project
   * metadata (VideoInfo, as host.jsx); Scale to Frame Size has no UXP getter,
   * so it comes from the saved project (`saved`), and is null when the clip
   * isn't found there: the panel then tries both placements.
   */
  async PM_clipGeometry(a: { id?: number; saved?: Saved[] }) {
    const { seq } = await context()
    const size = await seq.getFrameSize()
    let par = 1
    try {
      par = aspect(await (await seq.getSettings()).getVideoPixelAspectRatio())
    } catch {
      par = 1
    }
    const out: Record<string, unknown> = {
      sequence: { width: Math.round(Number(size.width)), height: Math.round(Number(size.height)), par },
      clip: null,
      media: null,
      motion: null,
      scaleToFrame: null,
    }
    const tracks = await videoTracks(seq)
    const pos = ticksOf(await seq.getPlayerPosition())
    const pick = a.id ? await patternClip(tracks, pos, Math.round(Number(a.id))) : await topClip(tracks, pos)
    if (!pick) return out
    out.clip = { name: pick.name, track: pick.track + 1 }
    const saved = await savedFor(a.saved, pick, pos)
    if (saved) out.scaleToFrame = saved.scaleToFrame
    const item = await refind(tracks, pick, pos)
    out.media = await mediaSize(item)
    try {
      const at = tickTime(await clipTime(item, pos))
      const chain = await item.getComponentChain()
      for (let k = 0; k < chain.getComponentCount(); k++) {
        const comp = chain.getComponentAtIndex(k)
        if ((await comp.getMatchName()) !== 'AE.ADBE Motion') continue
        // By index: the uniform-scale switch has no name in UXP (26.3), and
        // other languages name the rest differently.
        const value = async (index: number) => plain(await comp.getParam(index).getValueAtTime(at))
        const point = (v: any, w: number, h: number): [number, number] => {
          const x = Number(v?.x ?? v?.[0])
          const y = Number(v?.y ?? v?.[1])
          // ExtendScript gives fractions of the frame; pixels are taken as such.
          return Math.abs(x) > 2 || Math.abs(y) > 2 ? [x / w, y / h] : [x, y]
        }
        const seqW = Number(size.width) || 1
        const seqH = Number(size.height) || 1
        const md = out.media as { width: number; height: number } | null
        const crop: number[] = []
        for (let c = 7; c <= 10; c++) crop.push(k >= 0 && comp.getParamCount() > c ? Number(await value(c)) || 0 : 0)
        out.motion = {
          position: point(await value(0), seqW, seqH),
          scale: Number(await value(1)),
          scaleWidth: Number(await value(2)),
          uniform: String(await value(3)) === 'true',
          rotation: Number(await value(4)),
          anchor: point(await value(5), md?.width || seqW, md?.height || seqH),
          crop,
        }
        break
      }
    } catch {
      out.motion = null
    }
    return out
  },

  /** Developer dump: components and parameter names, no values (reading some parameter types crashes Premiere). */
  async PM_dumpEffects() {
    const { seq } = await context()
    const sel = await selectedVideo(await videoTracks(seq))
    if (!sel.length) throw new Error('Select one video clip first.')
    const chain = await sel[0].item.getComponentChain()
    const comps = []
    for (let i = 0; i < chain.getComponentCount(); i++) {
      const c = chain.getComponentAtIndex(i)
      const props = []
      for (let p = 0; p < c.getParamCount(); p++) props.push({ index: p, name: String(c.getParam(p).displayName), type: 'unread', value: '' })
      comps.push({ index: i, name: String(await c.getDisplayName()), matchName: String(await c.getMatchName()), props })
    }
    return { clip: sel[0].name, components: comps }
  },

  /**
   * Developer probe: what the colour, media and Motion objects offer in this
   * Premiere, with the values of their plain getters (get*, is*, has*
   * taking no arguments). Never touches effect parameters other than Motion's.
   */
  async PM_probe() {
    const methods = (o: any): string[] => {
      const out = new Set<string>()
      for (let p = o; p && p !== Object.prototype; p = Object.getPrototypeOf(p)) for (const k of Object.getOwnPropertyNames(p)) out.add(k)
      return [...out].filter((k) => k !== 'constructor')
    }
    const plainValue = (v: any): any => {
      if (v === null || v === undefined || typeof v !== 'object') return v
      if (Array.isArray(v)) return v.slice(0, 8).map(plainValue)
      const o: Record<string, unknown> = {}
      for (const k of Object.keys(v).slice(0, 20)) {
        const x = v[k]
        o[k] = typeof x === 'object' ? (x === null ? null : '[object]') : typeof x === 'function' ? '[fn]' : x
      }
      return { keys: o, methods: methods(v).slice(0, 40) }
    }
    const getters = async (o: any, depth = 1): Promise<Record<string, unknown>> => {
      const out: Record<string, unknown> = { _methods: methods(o) }
      if (!o) return out
      for (const k of methods(o)) {
        if (!/^(get|is|has)/.test(k) || typeof o[k] !== 'function' || o[k].length !== 0) continue
        try {
          const v = await Promise.race([o[k](), new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 2000))])
          out[k] = depth > 0 && v && typeof v === 'object' && !Array.isArray(v) ? await getters(v, depth - 1) : plainValue(v)
        } catch (e) {
          out[k] = `threw ${(e as Error).message}`
        }
      }
      return out
    }
    const report: Record<string, unknown> = {}
    const { project, seq } = await context()
    try {
      // The frame as it is, nothing changed: compare with CEP's QE export.
      const t = await seq.getPlayerPosition()
      const sz = await seq.getFrameSize()
      const env = (await fileOps.env()) as { appData: string }
      const base = `${env.appData}\\ProMatch\\captures\\probe-export`
      await exportFrame(seq, t, base, Math.round(Number(sz.width)), Math.round(Number(sz.height)))
      report.export = `${base}.png ${sz.width}x${sz.height} in ${String(seq.name)}`
    } catch (e) {
      report.export = `threw ${(e as Error).message}`
    }
    const statics = (c: any) => (c ? Object.getOwnPropertyNames(c).filter((k) => typeof c[k] === 'function') : 'none')
    report.metadataStatics = statics(ppro.Metadata)
    report.appPreferenceStatics = statics(ppro.AppPreference)
    report.propertiesStatics = statics(ppro.Properties)
    report.sequenceUtilsStatics = statics(ppro.SequenceUtils)
    report.preferenceKeys = ppro.Constants?.PreferenceKey ? Object.keys(ppro.Constants.PreferenceKey) : 'none'
    const tryCall = async (label: string, fn: () => any) => {
      try {
        const v = await fn()
        report[label] = typeof v === 'string' ? v.slice(0, 6000) : v && typeof v === 'object' ? JSON.stringify(v).slice(0, 2000) : v
      } catch (e) {
        report[label] = `threw ${(e as Error).message}`
      }
    }
    await tryCall('appPrefDisplayCm', () => ppro.AppPreference.getValue('BE.Prefs.DisplayColorSpace.EnableDisplayColorManagement'))
    try {
      const seqItem = await seq.getProjectItem()
      await tryCall('seqProjectMetadata', () => ppro.Metadata.getProjectMetadata(seqItem))
      await tryCall('seqXMPMetadata', () => ppro.Metadata.getXMPMetadata(seqItem))
      const props = await ppro.Properties.getProperties(seq)
      for (const k of ['MZ.Sequence.WorkingColorSpace', 'WorkingColorSpace', 'MZ.Sequence.ColorSpace', 'colorSpace']) {
        await tryCall(`seqProp ${k}`, () => (props.hasValue(k) ? props.getValue(k) : '(none)'))
      }
    } catch (e) {
      report.seqMeta = `threw ${(e as Error).message}`
    }
    try {
      report.sequenceSettings = await getters(await seq.getSettings())
    } catch (e) {
      report.sequenceSettings = `threw ${(e as Error).message}`
    }
    try {
      report.projectColorSettings = await getters(await project.getColorSettings())
    } catch (e) {
      report.projectColorSettings = `threw ${(e as Error).message}`
    }
    const tracks = await videoTracks(seq)
    const pos = ticksOf(await seq.getPlayerPosition())
    const top = await topClip(tracks, pos)
    if (top) {
      report.clip = top.name
      try {
        const pi = await top.item.getProjectItem()
        const cpi = ppro.ClipProjectItem.cast(pi)
        report.clipProjectItem = Object.keys(await getters(cpi)).length
        await tryCall('clipProjectMetadata', () => ppro.Metadata.getProjectMetadata(pi))
        try {
          report.media = await getters(await cpi.getMedia())
        } catch (e) {
          report.media = `threw ${(e as Error).message}`
        }
        try {
          report.footage = await getters(await cpi.getFootageInterpretation())
        } catch (e) {
          report.footage = `threw ${(e as Error).message}`
        }
      } catch (e) {
        report.clipProjectItem = `threw ${(e as Error).message}`
      }
      try {
        const chain = await top.item.getComponentChain()
        const at = tickTime(await clipTime(top.item, pos))
        for (let i = 0; i < chain.getComponentCount(); i++) {
          const comp = chain.getComponentAtIndex(i)
          if ((await comp.getMatchName()) !== 'AE.ADBE Motion') continue
          const params: Record<string, unknown> = {}
          for (let p = 0; p < comp.getParamCount(); p++) {
            const param = comp.getParam(p)
            try {
              const raw = plain(await param.getValueAtTime(at))
              const xy = raw && typeof raw === 'object' ? { x: raw.x ?? raw[0], y: raw.y ?? raw[1], ctor: raw.constructor?.name } : undefined
              params[`${p} ${param.displayName}`] = { value: xy ?? plainValue(raw), keyed: param.isTimeVarying() }
            } catch (e) {
              params[`${p} ${param.displayName}`] = `threw ${(e as Error).message}`
            }
          }
          report.motion = params
        }
      } catch (e) {
        report.motion = `threw ${(e as Error).message}`
      }
    }
    // Premiere 27 Color Mode: whether this API can see a Color Mode Effect's
    // operations live (the saved project has them; ExtendScript can't). The
    // top clip's and the camera clip's, and anything the sequence or its
    // tracks offer as a component chain. Reads only.
    const describe = async (comp: any, at: any, depth: number): Promise<Record<string, unknown>> => {
      const out: Record<string, unknown> = { ...(await getters(comp, 0)) }
      try {
        const n = comp.getParamCount()
        const params: Record<string, unknown> = {}
        for (let p = 0; p < Math.min(n, 40); p++) {
          const param = comp.getParam(p)
          let value: unknown
          try {
            value = plainValue(plain(await param.getValueAtTime(at)))
          } catch (e) {
            try {
              value = `start: ${JSON.stringify(plainValue(plain(await param.getStartValue())))}`
            } catch (e2) {
              value = `threw ${(e as Error).message}`
            }
          }
          params[`${p} ${param.displayName}`] = { value, methods: p === 0 ? methods(param) : undefined }
        }
        out.paramCount = n
        out.params = params
      } catch (e) {
        out.params = `threw ${(e as Error).message}`
      }
      // Anything that might lead to the operations inside.
      for (const k of methods(comp)) {
        if (!/component|chain|child|operation|sub|group|node/i.test(k) || typeof comp[k] !== 'function') continue
        try {
          const v = await Promise.race([comp[k](), new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 2000))])
          if (v && typeof v === 'object' && typeof (v as any).getComponentCount === 'function' && depth < 3) {
            const kids: unknown[] = []
            for (let i = 0; i < (v as any).getComponentCount(); i++) kids.push(await describe((v as any).getComponentAtIndex(i), at, depth + 1))
            out[`${k}()`] = kids
          } else out[`${k}()`] = plainValue(v)
        } catch (e) {
          out[`${k}()`] = `threw ${(e as Error).message}`
        }
      }
      return out
    }
    const colorModeOf = async (c: Clip | null): Promise<unknown> => {
      if (!c) return 'no clip'
      try {
        const chain = await c.item.getComponentChain()
        const at = tickTime(await clipTime(c.item, pos))
        const found: Record<string, unknown> = { clip: c.name, chainMethods: methods(chain) }
        for (let i = 0; i < chain.getComponentCount(); i++) {
          const comp = chain.getComponentAtIndex(i)
          const mn = String(await comp.getMatchName())
          found[`${i} ${mn}`] = mn === COLOR_MODE_MATCH ? await describe(comp, at, 0) : String(await comp.getDisplayName())
        }
        return found
      } catch (e) {
        return `threw ${(e as Error).message}`
      }
    }
    report.colorModeTop = await colorModeOf(top)
    report.colorModeCamera = await colorModeOf(await cameraClip(tracks, pos))
    report.sequenceMethods = methods(seq)
    for (const k of methods(seq)) {
      if (!/component|chain|color|effect|operation/i.test(k) || typeof seq[k] !== 'function' || seq[k].length !== 0) continue
      try {
        const v = await Promise.race([seq[k](), new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 2000))])
        report[`sequence.${k}()`] = v && typeof v === 'object' && typeof (v as any).getComponentCount === 'function' ? { count: (v as any).getComponentCount() } : plainValue(v)
      } catch (e) {
        report[`sequence.${k}()`] = `threw ${(e as Error).message}`
      }
    }
    try {
      const track = await tracks.get(0)
      report.videoTrackMethods = methods(track)
    } catch (e) {
      report.videoTrackMethods = `threw ${(e as Error).message}`
    }
    return report
  },

  async PM_trySetLut() {
    throw new Unsupported('The set-LUT spike is CEP only.')
  },
}
