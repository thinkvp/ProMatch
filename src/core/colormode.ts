/**
 * Premiere 27's Color Mode, as far as it matters to a match: what renders
 * after ProMatch (a clip's Color Mode Effect and the sequence's own), and
 * which log conversions each frame had. The operations come from the saved
 * project (core/prproj.ts): scripting sees neither.
 */
import { type ColorModeOp, LUT_TRANSFORM } from './prproj.ts'

/** The operations that render: not toggled off. */
export const activeOps = (ops: ColorModeOp[] | null | undefined): ColorModeOp[] => (ops ?? []).filter((o) => !o.muted)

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
  media?: { name: string; sceneReferred: boolean } | null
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
  /** The sequence converts every clip, and `clip` has a LUT of its own too (the other side doesn't). */
  | { kind: 'twice'; clip: Role; other: Role; sequenceLuts: string[] }

/*
 * Both frames log media, and their conversions don't agree. Without a
 * sequence LUT: converted = a LUT (Lumetri or Color Mode) or any other
 * effect, as before Color Mode; a Lumetri known to have no LUT isn't one.
 * With one (a Color Mode Sequence Style, say), both are converted by it, so
 * a clip LUT on one side only may be a second conversion. Null when fine or
 * not known (a Color Mode Effect whose operations ProMatch can't see).
 */
export function checkLogConversion(s: ConvClip | null | undefined, t: ConvClip | null | undefined, sequenceOps: ColorModeOp[] | null | undefined): LogCheck | null {
  if (!s?.effects || !t?.effects || !s.media?.sceneReferred || !t.media?.sceneReferred) return null
  const seq = activeLuts(sequenceOps)
  if (seq.length) {
    const ls = clipLuts(s).length
    const lt = clipLuts(t).length
    if (ls && !lt && !colorModeUnknown(t)) return { kind: 'twice', clip: 'source', other: 'target', sequenceLuts: seq }
    if (lt && !ls && !colorModeUnknown(s)) return { kind: 'twice', clip: 'target', other: 'source', sequenceLuts: seq }
    return null
  }
  const converted = (c: ConvClip): boolean => c.effects!.length - (c.luts ? (c.lumetri ?? 0) : 0) > 0 || clipLuts(c).length > 0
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
