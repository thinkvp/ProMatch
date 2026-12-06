/**
 * The sequence's colour setup as Premiere itself reports it to the ProMatch
 * effect (effect build 24+, native/src/live_colour.h): no save needed, unlike
 * the .prproj the UXP build otherwise reads it from (prproj.ts).
 *
 * The effect's GPU filter writes <data>/live/<link>.json when Premiere makes
 * a filter instance and, once a second at most, while the clip renders:
 *
 *   {"v":1,"build":24,"link":5068213,
 *    "working":{"name":"ACEScct","icc":"","type":"SEI","primaries":1001,"transfer":900,"matrix":0,"full":true,"rgb":true,"scene":true},
 *    "autoToneMap":false,"sdrGamma":240,"graphicsWhite":203,
 *    "clip":{"name":"111_3939.MXF","input":"Media","stream":"1012,1001,1,Full,YCC,10-bit,Scene-Referred"},
 *    "at":1796161237000}
 *
 * `working.name` is the media node's SequenceColorSpace, the name the project
 * file uses for the working space ("ACEScct", "BT.709 RGB Full"); `icc` the
 * description in its ICC profile, read only when that name is missing. The
 * codes are Premiere's own (ACEScct is 1001/900, not in the SDK's list), so
 * they don't name a space by themselves. `clip.stream` is the clip's colour
 * space as it is used: the override when the editor set one, with nothing to
 * tell it from a detected space. `at` is ms since 1970: a record is only as
 * fresh as the clip's last render.
 *
 * Only clips that carry the effect report (the target, after Apply), and only
 * on the GPU: software-only rendering writes nothing. Gamut compression,
 * "Color manage log media" and linear compositing aren't in it.
 */
import type { ColourSetup } from './calibrate.ts'

export interface LiveRecord {
  link: number
  build: number
  /** When the effect wrote it, ms since 1970. */
  at: number
  working: {
    /** As the project file names it; '' when the clip's media node didn't say. */
    name: string
    /** The ICC profile's description; '' when not read. */
    icc: string
    /** Null when Premiere gave no codes. */
    codes: { primaries: number; transfer: number; matrix: number; scene: boolean } | null
  }
  /** Null when Premiere didn't say. */
  autoToneMap: boolean | null
  clip: { name: string; stream: string }
}

/** The record in `text`, or null if it isn't one (missing, half-written by an older build, not JSON). */
export function parseLiveRecord(text: string): LiveRecord | null {
  let o: any
  try {
    o = JSON.parse(text)
  } catch {
    return null
  }
  if (!o || typeof o !== 'object' || o.v !== 1 || !Number.isFinite(o.link) || !Number.isFinite(o.at)) return null
  const w = o.working && typeof o.working === 'object' ? o.working : {}
  const str = (v: unknown): string => (typeof v === 'string' ? v : '')
  const codes =
    Number.isFinite(w.primaries) && Number.isFinite(w.transfer)
      ? { primaries: Number(w.primaries), transfer: Number(w.transfer), matrix: Number.isFinite(w.matrix) ? Number(w.matrix) : 0, scene: w.scene === true }
      : null
  return {
    link: Number(o.link),
    build: Number.isFinite(o.build) ? Number(o.build) : 0,
    at: Number(o.at),
    working: { name: str(w.name), icc: str(w.icc), codes },
    autoToneMap: typeof o.autoToneMap === 'boolean' ? o.autoToneMap : null,
    clip: { name: str(o.clip?.name), stream: str(o.clip?.stream) },
  }
}

/** The working space's name as ProMatch writes it: every Rec. 709 spelling as "Rec. 709" (as prproj.ts). */
export function workingName(name: string): string {
  return /^(BT\.?|Rec\.?) ?709\b/i.test(name.trim()) ? 'Rec. 709' : name.trim()
}

/** Rec. 709 primaries with one of the transfer codes Premiere treats as the Rec. 709 curve (PrSDKColorSEICodes.h). */
function isRec709(codes: { primaries: number; transfer: number }): boolean {
  return codes.primaries === 1 && [1, 6, 14, 15].includes(codes.transfer)
}

/**
 * `saved` (the setup from the project file, or the Rec. 709 stand-in when
 * there was none) as the record corrects it: the working space and tone
 * mapping from Premiere, the rest as it was. Null when the record doesn't
 * name the working space and says nothing about tone mapping.
 *
 * A working space of the same name is kept exactly as `saved` has it, so the
 * setup's key (calibrate.ts setupKey) only changes when the setup did.
 */
export function liveSetup<T extends ColourSetup>(saved: T, rec: LiveRecord): T | null {
  const w = rec.working
  const name = workingName(w.name || (w.codes && isRec709(w.codes) ? 'Rec. 709' : '') || w.icc)
  if (!name && rec.autoToneMap === null) return null
  const working =
    !name || name === saved.working.name
      ? saved.working
      : { name, isSceneReferred: !!w.codes?.scene || /ACES|scene/i.test(name), primaries: 0, transfer: 0, matrix: 0 }
  return { ...saved, working, autoToneMap: rec.autoToneMap ?? saved.autoToneMap }
}

/** What the record changes in `saved`, for a message: "ACEScct (tone mapping)" style names of both; null when nothing. */
export function liveChange(saved: ColourSetup, live: ColourSetup): { workingChanged: boolean; toneMapChanged: boolean } | null {
  const workingChanged = live.working.name !== saved.working.name
  const toneMapChanged = live.autoToneMap !== saved.autoToneMap
  return workingChanged || toneMapChanged ? { workingChanged, toneMapChanged } : null
}

/**
 * A colour setup and what a report did to it. `live`: its working space and
 * tone mapping are as Premiere reported them. `saved`: what it said before
 * (the project file's setup, or the Rec. 709 stand-in), when that differs.
 */
export type WithLive<T extends ColourSetup> = T & { live?: boolean; saved?: ColourSetup }

/** `colour` with `rec` taken in (liveSetup), from what the file said even when an earlier report is already in it. Unchanged when the record says nothing usable. */
export function withLive<T extends ColourSetup>(colour: WithLive<T>, rec: LiveRecord): WithLive<T> {
  const base: WithLive<T> = colour.saved ? { ...colour, working: colour.saved.working, autoToneMap: colour.saved.autoToneMap } : colour
  const live = liveSetup(base, rec)
  if (!live) return colour
  const saved: ColourSetup | undefined = liveChange(base, live)
    ? { working: base.working, autoToneMap: base.autoToneMap, gamutCompression: base.gamutCompression, linearComposite: base.linearComposite }
    : undefined
  return { ...live, live: true, saved }
}
