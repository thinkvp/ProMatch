/**
 * Premiere 27's Color Mode, as far as it matters to a match: what renders
 * after ProMatch (a clip's Color Mode Effect and the sequence's own), and
 * which log conversions each frame had. The operations come from the saved
 * project (core/prproj.ts): scripting sees neither.
 */
import { type ColorModeOp, LUT_TRANSFORM } from './prproj.ts'

/** Operations that change detail, not colour: a LUT can't follow them, and calibration doesn't see them. */
const DETAIL_ONLY = new Set(['AE.ADBE Color Texture', 'AE.ADBE Unsharp Mask2'])

/** The operations that change the picture's colour: not toggled off, not at their defaults, not detail-only. */
export const activeOps = (ops: ColorModeOp[] | null | undefined): ColorModeOp[] => (ops ?? []).filter((o) => !o.muted && !o.untouched && !DETAIL_ONLY.has(o.kind))

/**
 * What `owner`'s ("C0779.MP4's", "the sequence's") Color Mode does, for a
 * sentence: LUTs by name, the rest as its grade (operation names say little).
 * "the 1_SGamut3CineSLog3_To_LC-709 LUT in C0779.MP4's Color Mode",
 * "C0779.MP4's Color Mode grade", "C0779.MP4's Color Mode grade and 1_S… LUT".
 */
export function colorModePhrase(owner: string, ops: ColorModeOp[]): string {
  const luts = ops.filter((o) => o.kind === LUT_TRANSFORM).map((o) => o.lut ?? o.name)
  const grade = ops.some((o) => o.kind !== LUT_TRANSFORM)
  const lutText = `${luts.join(' and ')} LUT${luts.length > 1 ? 's' : ''}`
  if (!luts.length) return `${owner} Color Mode grade`
  return grade ? `${owner} Color Mode grade and ${lutText}` : `the ${lutText} in ${owner} Color Mode`
}

/** The LUTs the operations that render apply, by name. */
export const activeLuts = (ops: ColorModeOp[] | null | undefined): string[] => activeOps(ops).filter((o) => o.kind === LUT_TRANSFORM).map((o) => o.lut ?? o.name)

/** What a capture says about its clip (host.ts CaptureClip). */
export interface ConvClip {
  name: string
  effects?: string[]
  lumetri?: number
  luts?: string[] | null
  colorMode?: boolean
  colorModeOps?: ColorModeOp[]
  media?: { name: string; sceneReferred: boolean; overridden?: boolean } | null
}

/** A clip whose Color Mode Effect's operations aren't known (not in the saved project as it is now). */
export const colorModeUnknown = (c: ConvClip): boolean => !!c.colorMode && c.colorModeOps === undefined

/** The clip's own LUTs: its Lumetris' (file names) and its Color Mode LUT Transforms that render. */
export function clipLuts(c: ConvClip): Array<{ name: string; where: 'lumetri' | 'colorMode' }> {
  return [
    ...(c.luts ?? []).map((p) => ({ name: p.replace(/^.*[\\/]/, ''), where: 'lumetri' as const })),
    ...activeLuts(c.colorModeOps).map((name) => ({ name, where: 'colorMode' as const })),
  ]
}

export type Role = 'source' | 'target'

export type LogCheck =
  /** Log on both, converted on one side only: `bare` is still log. */
  | { kind: 'unconverted'; has: Role; bare: Role }
  /**
   * Premiere already converts both (`by`: the sequence's Color Mode LUT, or
   * its colour management: the log setting, or the media's colour space set
   * by hand), and `clip` has a LUT of its own too (the other side doesn't).
   */
  | { kind: 'twice'; clip: Role; other: Role; by: 'sequence' | 'premiere'; sequenceLuts: string[] }

/** Premiere converts this clip's log itself: its colour space set by hand, else the sequence's log setting. */
export const premiereConverts = (c: ConvClip, logColourManagement: boolean | null | undefined): boolean =>
  c.media?.overridden ? !!c.media.sceneReferred : logColourManagement === true

/*
 * Both frames log media, and their conversions don't agree. A clip is
 * converted before ProMatch sees it by Premiere (premiereConverts), by the
 * sequence's Color Mode LUT, or by its own effects: a LUT (Lumetri or Color
 * Mode) or any other effect, as before Color Mode; a Lumetri known to have
 * no LUT isn't one. Converted on one side only: the other is still log.
 * Converted by Premiere or the sequence on both, with a clip LUT on one side
 * only: that may be a second conversion. Null when fine or not known (a
 * Color Mode Effect whose operations ProMatch can't see).
 */
export function checkLogConversion(
  s: ConvClip | null | undefined,
  t: ConvClip | null | undefined,
  sequenceOps: ColorModeOp[] | null | undefined,
  logColourManagement: boolean | null = null,
): LogCheck | null {
  if (!s?.effects || !t?.effects || !s.media?.sceneReferred || !t.media?.sceneReferred) return null
  const seq = activeLuts(sequenceOps)
  const base = (c: ConvClip) => seq.length > 0 || premiereConverts(c, logColourManagement)
  const by = seq.length ? 'sequence' : 'premiere'
  if (base(s) && base(t)) {
    const ls = clipLuts(s).length
    const lt = clipLuts(t).length
    if (ls && !lt && !colorModeUnknown(t)) return { kind: 'twice', clip: 'source', other: 'target', by, sequenceLuts: seq }
    if (lt && !ls && !colorModeUnknown(s)) return { kind: 'twice', clip: 'target', other: 'source', by, sequenceLuts: seq }
    return null
  }
  const converted = (c: ConvClip): boolean => base(c) || c.effects!.length - (c.luts ? (c.lumetri ?? 0) : 0) > 0 || clipLuts(c).length > 0
  if (converted(s) && !converted(t) && !colorModeUnknown(t)) return { kind: 'unconverted', has: 'source', bare: 'target' }
  if (converted(t) && !converted(s) && !colorModeUnknown(s)) return { kind: 'unconverted', has: 'target', bare: 'source' }
  return null
}

/**
 * Whether something after ProMatch changes the target's picture, so Apply
 * must measure through it (calibrate): the sequence's Color Mode operations,
 * the target's own, or a Color Mode Effect on it that ProMatch can't see into.
 */
export function colorModeAfter(sequenceOps: ColorModeOp[] | null | undefined, target: ConvClip | null | undefined): boolean {
  return activeOps(sequenceOps).length > 0 || (!!target && (activeOps(target.colorModeOps).length > 0 || colorModeUnknown(target)))
}

/** Tells calibrations apart by the Color Mode they were measured through ('' when none). */
export function colorModeKey(sequenceOps: ColorModeOp[] | null | undefined, target: ConvClip | null | undefined): string {
  if (!colorModeAfter(sequenceOps, target)) return ''
  const ops = (o: ColorModeOp[] | null | undefined) => activeOps(o).map((x) => `${x.kind}:${x.name}`).join(',')
  return `|cm:${ops(sequenceOps)}|${target ? (colorModeUnknown(target) ? `?${target.name}` : `${target.name}:${ops(target.colorModeOps)}`) : ''}`
}
