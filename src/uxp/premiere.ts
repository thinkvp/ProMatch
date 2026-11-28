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
 * What UXP can't do yet is said plainly by the call rather than faked:
 *   - calibration (no clip geometry or pattern capture yet): PM_clipGeometry
 *     and PM_captureFrame `pattern`;
 *   - fitting the whole clip into the frame for a capture (QE's Scale to
 *     Frame Size has no UXP getter): captures show the clip as framed.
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
async function setParams(project: any, item: any, label: string, values: Array<[number, number, number | boolean]>): Promise<boolean> {
  if (!values.length) return true
  const chain = await item.getComponentChain()
  return transact(project, label, () =>
    values.map(([ci, pi, v]) => {
      const param = chain.getComponentAtIndex(ci).getParam(pi)
      return param.createSetValueAction(param.createKeyframe(v), true)
    }),
  )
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

async function clipInfo(c: Clip, pos: number): Promise<Record<string, unknown>> {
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
  let vig: number | null = null
  try {
    vig = await vignette(c.item, comps, await clipTime(c.item, pos))
  } catch {
    vig = null
  }
  return {
    name: c.name,
    track: c.track + 1,
    multicam,
    effects: effectNames(comps),
    // UXP has no media colour space getter yet (CEP: projectItem.getColorSpace()).
    media: null,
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
  let id = 0
  try {
    const dir = await linksDir()
    const sep = dir.includes('/') ? '/' : '\\'
    const head = String(await fileOps.readText(`${dir}${sep}${link}.pmlut`)).slice(0, 40)
    const m = /^PMLUT[23] (\d+) /.exec(head)
    id = m ? Number(m[1]) : 0
  } catch {
    id = 0
  }
  linkIds.set(link, id)
  return id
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
  async PM_captureFrame(a: { path: string; raw?: boolean; pattern?: number }) {
    if (a.pattern) throw new Unsupported('Calibration is not in the UXP build yet.')
    const { project, seq } = await context()
    const time = await seq.getPlayerPosition()
    const pos = ticksOf(time)
    const size = await seq.getFrameSize()
    const width = Math.round(Number(size.width))
    const height = Math.round(Number(size.height))
    const tracks = await videoTracks(seq)
    const pick = a.raw ? await cameraClip(tracks, pos) : await topClip(tracks, pos)
    const info: Record<string, any> = {
      timecode: await timecode(seq, time),
      sequence: String(seq.name),
      width,
      height,
      clip: pick ? await clipInfo(pick, pos) : null,
    }
    if (!a.raw || !pick) {
      await exportFrame(seq, time, a.path, width, height)
      return info
    }

    const changed: Array<{ track: number; muted: boolean; n: number }> = []
    const restore: Array<[number, number, number]> = []
    let keyed = 0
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
      const file = await exportFrame(seq, time, a.path, width, height)
      // Put things back only once the frame is on disk.
      await waitForFile(file, 15000)
    } finally {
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
    if (keyed) clip.keyedMatch = keyed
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
          if (!transact(project, 'ProMatch: add the effect', () => [chain.createAppendComponentAction(comp)])) throw new Error('not added')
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
   * sends the effect UPDATE_PARAMS_UI, where it relabels its LUT button and
   * keeps the linked LUT in its sequence data (native ProMatch.cpp
   * StoreLinkInSequence), which is how the project carries the LUT.
   */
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

  async PM_sequenceColour() {
    const { seq } = await context()
    let linear = false
    try {
      linear = !!(await (await seq.getSettings()).getCompositeInLinearColor())
    } catch {
      linear = false
    }
    // UXP doesn't expose the working colour space yet: report Rec.709, which
    // is what the UXP build applies for (it has no calibration).
    return {
      sequence: String(seq.name),
      working: { name: 'Rec. 709', isSceneReferred: false, primaries: 1, transfer: 1, matrix: 0 },
      autoToneMap: false,
      gamutCompression: false,
      linearComposite: linear,
    }
  },

  /** No preference API in UXP: the panel falls back to Premiere's prefs file. */
  async PM_displayColourManagement() {
    return null
  },

  async PM_clipGeometry() {
    throw new Unsupported('Calibration is not in the UXP build yet.')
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

  async PM_trySetLut() {
    throw new Unsupported('The set-LUT spike is CEP only.')
  },
}
