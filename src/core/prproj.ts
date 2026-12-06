/**
 * Reading a sequence's colour setup from a saved .prproj (its XML, already
 * gunzipped). The UXP build needs it: Premiere's UXP API has no working
 * colour space, tone mapping or gamut compression (docs/UXP.md), but the
 * project file keeps them per sequence:
 *
 *   <Sequence ObjectUID="<guid>"> … <TrackGroup><First>…</First>
 *     <Second ObjectRef="96"/> …                    (the first is the video group)
 *   <VideoTrackGroup ObjectID="96"> …
 *     <ColorManagementSettings>{"autoToneMapEnabled":true,…}</ColorManagementSettings>
 *     <AllowLinearCompositing>false</AllowLinearCompositing>
 *     <WorkingColorSpace>{"baseColorProfile":{"colorProfileName":"ACEScct"},…}</WorkingColorSpace>
 *     <WorkingColorSpaceConfiguration>{"workingSpaceID":"ACEScct","workingSpaceIsLinearized":0,…}</…>
 *     <AutoInputGamutCompressionEnabled>true</AutoInputGamutCompressionEnabled>
 *
 * No WorkingColorSpace means Rec. 709 (seen in Premiere 26.3). Only as last
 * saved: a change since then isn't in the file.
 */
import type { ColourSetup } from './calibrate.ts'

/** The sequence's colour setup, or null if the file doesn't have that sequence. `name` is tried when the GUID isn't found. */
export function sequenceColourFromProject(xml: string, guid: string | null, name: string | null = null): ColourSetup | null {
  const seq = findSequence(xml, guid, name)
  if (!seq) return null
  const groupRef = /<TrackGroup[^>]*>\s*<First>[^<]*<\/First>\s*<Second ObjectRef="(\d+)"/.exec(seq)?.[1]
  if (!groupRef) return null
  const group = new RegExp(`<VideoTrackGroup ObjectID="${groupRef}"[^>]*>([\\s\\S]*?)</VideoTrackGroup>`).exec(xml)?.[1]
  if (!group) return null
  const tag = (t: string): string | null => new RegExp(`<${t}>([^<]*)</${t}>`).exec(group)?.[1] ?? null
  const json = (t: string): Record<string, unknown> => {
    try {
      return JSON.parse(decodeEntities(tag(t) ?? '{}')) as Record<string, unknown>
    } catch {
      return {}
    }
  }
  const working = json('WorkingColorSpace')
  const config = json('WorkingColorSpaceConfiguration')
  const settings = json('ColorManagementSettings')
  const profile = (working.baseColorProfile as { colorProfileName?: string } | undefined)?.colorProfileName
  const id = typeof config.workingSpaceID === 'string' ? config.workingSpaceID : null
  const workingName = profile || id || 'Rec. 709'
  const linearised = Number(config.workingSpaceIsLinearized) === 1
  return {
    working: {
      name: /^(BT\.?|Rec\.?) ?709\b/i.test(workingName) ? 'Rec. 709' : workingName,
      // ACES spaces (and anything Premiere linearises) are scene-referred;
      // the display-referred ones say so in their profile name.
      isSceneReferred: linearised || /ACES|scene/i.test(workingName),
      // Not in the file: zero, so setups compare by name and switches.
      primaries: 0,
      transfer: 0,
      matrix: 0,
    },
    autoToneMap: settings.autoToneMapEnabled === true,
    gamutCompression: tag('AutoInputGamutCompressionEnabled') === 'true',
    linearComposite: tag('AllowLinearCompositing') === 'true',
  }
}

/*
 * "Color Manage Auto Detected Log and Raw Media" (Project Settings ▸ Color,
 * and per sequence): on, Premiere converts log media into the working space
 * itself; off, it takes log media as Rec. 709 and leaves converting to the
 * editor. Kept as enableLogColorManagement in the ColorManagementSettings
 * JSON of the sequence's video track group and of ProjectSettings: 2 for
 * off (seen in 26.3 and 27.0), 1 for on (seen in 27.0). The sequence's own value
 * first, else the project's; null when neither says.
 */
export function logColourManagementFromProject(xml: string, guid: string | null, name: string | null = null): boolean | null {
  const read = (body: string | null | undefined): boolean | null => {
    const raw = body ? tagIn(body, 'ColorManagementSettings') : null
    if (!raw) return null
    try {
      const v = (JSON.parse(decodeEntities(raw)) as { enableLogColorManagement?: unknown }).enableLogColorManagement
      return v === 1 ? true : v === 2 ? false : null
    } catch {
      return null
    }
  }
  const seq = findSequence(xml, guid, name)
  const groupRef = seq ? /<TrackGroup[^>]*>\s*<First>[^<]*<\/First>\s*<Second ObjectRef="(\d+)"/.exec(seq)?.[1] : null
  const group = groupRef ? new RegExp(`<VideoTrackGroup ObjectID="${groupRef}"[^>]*>([\\s\\S]*?)</VideoTrackGroup>`).exec(xml)?.[1] : null
  const project = /<ProjectSettings ObjectID="[^"]*"[^>]*>([\s\S]*?)<\/ProjectSettings>/.exec(xml)?.[1]
  return read(group) ?? read(project)
}

/** A media file's colour space as the project file keeps it. */
export interface SavedMedia {
  /** The override when there is one, else what Premiere detected. */
  name: string
  sceneReferred: boolean
  overridden: boolean
}

/** A clip on one of the sequence's video tracks, as last saved. */
export interface SavedClip {
  /** 1-based, as the panel numbers tracks. */
  track: number
  /** Sequence ticks. */
  start: number
  end: number
  name: string
  scaleToFrame: boolean
  /** Null for a nested sequence, a graphic or anything else without a video stream. */
  media: SavedMedia | null
  /** Lumetri Color effects on it. */
  lumetri: number
  /** The LUT files those Lumetris use (Basic Correction ▸ Input LUT and Creative ▸ Look), in order. */
  luts: string[]
  /** Its Color Mode Effect's operations (Premiere 27); null when it has none. */
  colorMode: ColorModeOp[] | null
}

/** One operation in a Color Mode Effect (Premiere 27), groups flattened. */
export interface ColorModeOp {
  /** As Color mode shows it: the LUT's name for a LUT Transform, else the operation's. */
  name: string
  /** Its match name ("AE.ADBE LUT Transform", "AE.ADBE Color And Contrast", …). */
  kind: string
  /** A LUT Transform's LUT, by name; null for other operations. */
  lut: string | null
  /** Toggled off (Toggle Operation), itself or a group it's in. */
  muted: boolean
  /** Known to leave the picture as it is: at its defaults (see UNTOUCHED), not keyframed. */
  untouched?: boolean
}

/*
 * Operations that do nothing as Premiere 27.0 adds them (an "Adjust" group
 * comes with Color And Contrast, Color Shift, Texture and Unsharp Mask):
 * each kind's parameters (by name, every one of that name) and their
 * default. Kinds not listed always count as changing the picture.
 */
const UNTOUCHED: Record<string, Record<string, string>> = {
  'AE.ADBE Unsharp Mask2': { Amount: '0' },
  'AE.ADBE Color Texture': { Amount: '0' },
  'AE.ADBE Color Shift': { 'Sat Shift': 'false', 'Hue Shift': 'false', 'Lum Shift': 'false' },
  'AE.ADBE Color And Contrast': { Exposure: '0', Saturation: '1', Contrast: '1', Black: '0', Temperature: '0', Tint: '0' },
  'AE.ADBE LUT Transform': { Intensity: '0' },
}

/*
 * Their binary parameters and the default, as base64. Color And Contrast has
 * nine Balance colour wheels (the whole picture and eight tonal zones), each
 * three doubles, 0, 0.5, 0 at rest (27.0). A parameter that isn't there can't
 * have been moved; one that can't be read counts as moved.
 */
const UNTOUCHED_BINARY: Record<string, Record<string, string>> = {
  'AE.ADBE Color And Contrast': { Balance: 'AAAAAAAAAAAAAAAAAADgPwAAAAAAAAAA' },
}

export const LUT_TRANSFORM = 'AE.ADBE LUT Transform'
const COLOR_MODE = 'AE.ADBE CompoundComponent'

/*
 * Each clip on a sequence's video tracks, with Scale to Frame Size and its
 * media's colour space, which Premiere's UXP API can't read either:
 *
 *   VideoTrackGroup … <Track Index="0" ObjectURef="<track>"/>
 *   <VideoClipTrack ObjectUID="<track>"> <ClipItems> … <TrackItem Index="0" ObjectRef="157"/>
 *   <VideoClipTrackItem ObjectID="157"> <TrackItem> <Start>…</Start> <End>…</End> </TrackItem> <SubClip ObjectRef="212"/>
 *   <SubClip ObjectID="212"> <Clip ObjectRef="320"/> <Name>…</Name>
 *   <VideoClip ObjectID="320"> <Source ObjectRef="96"/> <ScaleToFramePolicy>1</ScaleToFramePolicy>   (absent: off)
 *   <VideoMediaSource ObjectID="96"> <Media ObjectURef="<media>"/>
 *   <Media ObjectUID="<media>"> <VideoStream ObjectRef="120"/>
 *   <VideoStream ObjectID="120"> <OriginalColorSpace>{json}</…> <OverriddenColorSpace>{json}</…>
 *     <IsColorSpacOverridden>true</IsColorSpacOverridden>             (sic, Premiere 26.3)
 *
 * Track item Start is left out when it is 0. Its effects:
 *
 *   <VideoClipTrackItem …> <ComponentOwner> <Components ObjectRef="184"/>
 *   <VideoComponentChain ObjectID="184"> … <Component Index="0" ObjectRef="292"/>   (Motion and Opacity left out while default)
 *   <VideoFilterComponent ObjectID="292"> … <MatchName>AE.ADBE Lumetri</MatchName> … <Param Index="0" ObjectRef="293"/>
 *   <ArbVideoComponentParam ObjectID="293"> … <StartKeyframeValue>PEx1bWV0cmk+…   (base64 "<Lumetri>…")
 *
 * and in that Lumetri text each LUT as <LUT>"C:\…\x.cube"</LUT> (Input LUT,
 * then Look; "" when none). An untouched Lumetri has an empty blob. The
 * settings may be there by their hash only (ObjectIndex.binary). A Color
 * Mode Effect (Premiere 27) is a component too: see colorModeOps.
 */
export function sequenceClipsFromProject(xml: string, guid: string | null, name: string | null = null): SavedClip[] | null {
  const seq = findSequence(xml, guid, name)
  if (!seq) return null
  const groupRef = /<TrackGroup[^>]*>\s*<First>[^<]*<\/First>\s*<Second ObjectRef="(\d+)"/.exec(seq)?.[1]
  if (!groupRef) return null
  const objects = new ObjectIndex(xml)
  const group = objects.body(groupRef)
  if (!group) return null
  const out: SavedClip[] = []
  for (const t of group.matchAll(/<Track Index="(\d+)" ObjectURef="([^"]+)"/g)) {
    const items = /<ClipItems[^>]*>([\s\S]*?)<\/ClipItems>/.exec(objects.body(t[2]) ?? '')?.[1] ?? ''
    for (const r of items.matchAll(/<TrackItem Index="\d+" ObjectRef="(\d+)"/g)) {
      const item = objects.body(r[1])
      if (!item) continue
      const span = /<TrackItem Version[^>]*>([\s\S]*?)<\/TrackItem>/.exec(item)?.[1] ?? ''
      const sub = objects.body(ref(item, 'SubClip'))
      const clip = objects.body(ref(sub, 'Clip'))
      if (!sub || !clip) continue
      const stream = objects.body(ref(objects.body(uref(objects.body(ref(clip, 'Source')), 'Media')), 'VideoStream'))
      const comps = chainComponents(objects, ref(item, 'Components'))
      const lumetris = comps.map((c) => c.body).filter((c) => tagIn(c, 'MatchName') === 'AE.ADBE Lumetri')
      out.push({
        track: Number(t[1]) + 1,
        start: Number(tagIn(span, 'Start') ?? 0),
        end: Number(tagIn(span, 'End') ?? 0),
        name: decodeEntities(tagIn(sub, 'Name') ?? ''),
        scaleToFrame: tagIn(clip, 'ScaleToFramePolicy') === '1',
        media: stream ? mediaColour(stream) : null,
        lumetri: lumetris.length,
        luts: lumetris.flatMap((c) => lumetriLuts(c, objects)),
        colorMode: colorModeOps(objects, comps),
      })
    }
  }
  return out
}

/**
 * The sequence's own Color Mode Effect (Premiere 27: a Sequence Style, say),
 * which renders over every clip, after their effects; null when it has none
 * or the file doesn't have the sequence. It's on the video track group:
 *
 *   <VideoTrackGroup …> … <ComponentOwner> <Components ObjectRef="100"/>
 *   <VideoComponentChain ObjectID="100"> … <Component Index="0" ObjectRef="120"/>
 *   <CompoundComponent ObjectID="120"> <ComponentOwner> <Components ObjectRef="143"/> … <CompoundComponentType>65543</…>
 */
export function sequenceColorModeFromProject(xml: string, guid: string | null, name: string | null = null): ColorModeOp[] | null {
  const seq = findSequence(xml, guid, name)
  const groupRef = seq ? /<TrackGroup[^>]*>\s*<First>[^<]*<\/First>\s*<Second ObjectRef="(\d+)"/.exec(seq)?.[1] : null
  if (!groupRef) return null
  const objects = new ObjectIndex(xml)
  return colorModeOps(objects, chainComponents(objects, ref(objects.body(groupRef), 'Components')))
}

/** The components in a component chain, by reference, with their bodies. */
function chainComponents(objects: ObjectIndex, chainRef: string | null): Array<{ id: string; body: string }> {
  const chain = objects.body(chainRef) ?? ''
  return [...chain.matchAll(/<Component Index="\d+" ObjectRef="(\d+)"/g)].flatMap((c) => {
    const body = objects.body(c[1])
    return body ? [{ id: c[1], body }] : []
  })
}

/*
 * The operations in the Color Mode Effects among `comps`, in order; null if
 * none of them is one. A Color Mode Effect is a CompoundComponent whose own
 * chain holds operations (VideoFilterComponents) and groups (more
 * CompoundComponents, "Adjust 1", "Sequence Style 1"), as Premiere 27.0
 * writes them:
 *
 *   <VideoFilterComponent …> <Component> <Node><Properties>
 *       <Color.ComponentMuteStateKey>true</…>      (Toggle Operation; absent when never toggled)
 *     … <DisplayName>LUT Transform</DisplayName> <InstanceName>1_SGamut3CineSLog3_To_LC-709</InstanceName>
 *     </Component> <MatchName>AE.ADBE LUT Transform</MatchName>
 */
function colorModeOps(objects: ObjectIndex, comps: Array<{ id: string; body: string }>): ColorModeOp[] | null {
  // The file gives it no MatchName (scripting calls it AE.ADBE CompoundComponent).
  const effects = comps.filter((c) => tagIn(c.body, 'MatchName') === COLOR_MODE || /<CompoundComponentType>/.test(c.body))
  if (!effects.length) return null
  const out: ColorModeOp[] = []
  const walk = (body: string, muted: boolean, depth: number): void => {
    for (const c of chainComponents(objects, ref(body, 'Components'))) {
      const off = muted || tagIn(c.body, 'Color.ComponentMuteStateKey') === 'true'
      if (/<CompoundComponentType>/.test(c.body)) {
        if (depth < 8) walk(c.body, off, depth + 1)
        continue
      }
      const kind = tagIn(c.body, 'MatchName') ?? ''
      const instance = decodeEntities(tagIn(c.body, 'InstanceName') ?? '')
      const display = decodeEntities(tagIn(c.body, 'DisplayName') ?? kind)
      const lut = kind === LUT_TRANSFORM ? instance || null : null
      out.push({ name: kind === LUT_TRANSFORM ? instance || display : display, kind, lut, muted: off, untouched: untouched(objects, c.body, kind) })
    }
  }
  for (const e of effects) walk(e.body, tagIn(e.body, 'Color.ComponentMuteStateKey') === 'true', 0)
  return out
}

/*
 * Whether an operation is at the defaults UNTOUCHED lists for its kind. A
 * parameter keeps its value as the second field of
 * <StartKeyframe>-91445760000000000,0.,0,…</StartKeyframe> ("0." for 0, "1."
 * for 1, true/false); keyframed ones (IsTimeVarying) never count as default.
 * Binary parameters (UNTOUCHED_BINARY) are compared whole.
 */
function untouched(objects: ObjectIndex, body: string, kind: string): boolean {
  const want = UNTOUCHED[kind]
  if (!want) return false
  const seen = new Set<string>()
  for (const p of body.matchAll(/<Param Index="\d+" ObjectRef="(\d+)"/g)) {
    const param = objects.body(p[1]) ?? ''
    const name = tagIn(param, 'Name')
    const rest = name ? UNTOUCHED_BINARY[kind]?.[name] : undefined
    if (rest !== undefined) {
      if (tagIn(param, 'IsTimeVarying') === 'true') return false
      // Held here, or only named by its hash (ObjectIndex.binary).
      const value =
        /<StartKeyframeValue[^>]*[^/]>\s*([^<\s][^<]*)</.exec(param)?.[1] ??
        objects.binary(/<StartKeyframeValue[^>]*\bBinaryHash="([^"]+)"[^>]*\/>/.exec(param)?.[1] ?? null, rest)
      if (value?.replace(/\s+/g, '') !== rest) return false
      continue
    }
    if (!name || !(name in want)) continue
    if (tagIn(param, 'IsTimeVarying') === 'true') return false
    const raw = tagIn(param, 'StartKeyframe')?.split(',')[1]
    if (raw === undefined) return false
    const value = /^-?[\d.]+(e-?\d+)?$/i.test(raw) ? String(Number(raw)) : raw
    if (value !== want[name]) return false
    seen.add(name)
  }
  // Every listed parameter found: a kind whose parameters were renamed isn't taken as default.
  return Object.keys(want).every((n) => seen.has(n))
}

/** How the base64 of a Lumetri's settings starts: "<Lumetri". */
const LUMETRI_START = 'PEx1bWV0cmk'

/** The LUT paths a Lumetri component's settings name (see sequenceClipsFromProject). */
function lumetriLuts(component: string, objects: ObjectIndex): string[] {
  const out: string[] = []
  for (const p of component.matchAll(/<Param Index="\d+" ObjectRef="(\d+)"/g)) {
    const param = objects.body(p[1]) ?? ''
    // Held here, or (a value another parameter in the file has too) only named by its hash.
    const value =
      /<StartKeyframeValue[^>]*>\s*(PEx1bWV0cmk[^<]*)</.exec(param)?.[1] ??
      objects.binary(/<StartKeyframeValue[^>]*\bBinaryHash="([^"]+)"[^>]*\/>/.exec(param)?.[1] ?? null, LUMETRI_START)
    if (!value) continue
    let text: string
    try {
      text = new TextDecoder().decode(Uint8Array.from(atob(value.replace(/\s+/g, '')), (ch) => ch.charCodeAt(0)))
    } catch {
      continue
    }
    for (const m of text.matchAll(/<LUT>"([^"]+)"<\/LUT>/g)) out.push(decodeEntities(m[1]))
  }
  return out
}

function mediaColour(stream: string): SavedMedia | null {
  const profile = (t: string): string | null => {
    try {
      const v = JSON.parse(decodeEntities(tagIn(stream, t) ?? 'null')) as { baseColorProfile?: { colorProfileName?: string } } | null
      return v?.baseColorProfile?.colorProfileName ?? null
    } catch {
      return null
    }
  }
  const overridden = tagIn(stream, 'IsColorSpacOverridden') === 'true' || tagIn(stream, 'IsColorSpaceOverridden') === 'true'
  const raw = (overridden ? profile('OverriddenColorSpace') : null) ?? profile('OriginalColorSpace')
  if (!raw) return null
  return { ...describeColourSpace(raw), overridden }
}

/*
 * Premiere names most spaces ("Sony S-Log3/S-Gamut3.Cine", "ACEScct"), but
 * some media it describes by code points instead:
 * "<primaries>,<transfer>,<matrix>,<range>,YCC,<bits>,Scene-Referred". The
 * ones CEP's getColorSpace() has been seen to name are listed; the rest are
 * named by how they're referred.
 */
const CODED: Record<string, string> = {
  '1012,1001': 'Sony S-Log3/S-Gamut3.Cine', // C0779.MP4 (A7S III), Premiere 26.3
}

export function describeColourSpace(raw: string): { name: string; sceneReferred: boolean } {
  const coded = /^(\d+),(\d+),\d+,[^,]*,[^,]*,[^,]*,(Scene|Display)-Referred$/i.exec(raw.trim())
  if (coded) {
    const scene = coded[3].toLowerCase() === 'scene'
    return { name: CODED[`${coded[1]},${coded[2]}`] ?? (scene ? 'scene-referred (log) media' : 'display-referred media'), sceneReferred: scene }
  }
  const named = /(Scene|Display)-Referred/i.exec(raw)
  if (named) return { name: raw.replace(/,.*$/, ''), sceneReferred: named[1].toLowerCase() === 'scene' }
  // Log curves, ACES and linear spaces are scene-referred; Rec. 709, sRGB, P3,
  // HLG and PQ display-referred (as CEP's isSceneReferred reports them).
  return { name: raw, sceneReferred: /log|aces|linear|scene/i.test(raw) }
}

/**
 * Where each top-level object (ObjectID / ObjectUID) starts; bodies are cut
 * out when asked for. IDs aren't unique: objects nested in a property block
 * (the bin's StringColumns, say) have their own, and one can come before the
 * top-level object with the same ID ("ProMatch Test.prproj", Premiere 26.3:
 * a StringColumn 120 ahead of VideoTrackGroup 120). So the least indented
 * wins, then the first.
 */
class ObjectIndex {
  private readonly at = new Map<string, { tag: string; start: number; depth: number }>()
  constructor(private readonly xml: string) {
    for (const m of xml.matchAll(/<(\w+) Object(?:ID|UID)="([^"]+)"[^>]*>/g)) {
      const line = xml.slice(xml.lastIndexOf('\n', m.index!) + 1, m.index!)
      const depth = /^\s*$/.test(line) ? line.length : Infinity
      const had = this.at.get(m[2])
      if (!had || depth < had.depth) this.at.set(m[2], { tag: m[1], start: m.index! + m[0].length, depth })
    }
  }
  body(id: string | null): string | null {
    const o = id ? this.at.get(id) : undefined
    if (!o) return null
    const end = this.xml.indexOf(`</${o.tag}>`, o.start)
    return end < 0 ? null : this.xml.slice(o.start, end)
  }

  /** Where each hashed binary value's text starts (see `binary`); made on first use. */
  private hashed: Map<string, number> | null = null

  /**
   * The base64 text of the binary value with this hash, when it starts with
   * `prefix`; else null. Premiere writes a binary value that several
   * parameters share once,
   *
   *   <StartKeyframeValue Encoding="base64" BinaryHash="9069…3b25">PEx1bWV0cmk…</StartKeyframeValue>
   *
   * and everywhere else only its hash (<StartKeyframeValue Encoding="base64"
   * BinaryHash="9069…3b25"/>): in a project of 541 Lumetris, 532 of them
   * (27.0; clips cut from one graded clip all have the same settings).
   */
  binary(hash: string | null, prefix: string): string | null {
    if (!hash) return null
    if (!this.hashed) {
      this.hashed = new Map()
      for (const m of this.xml.matchAll(/\bBinaryHash="([^"]+)"\s*>/g)) if (!this.hashed.has(m[1])) this.hashed.set(m[1], m.index! + m[0].length)
    }
    const at = this.hashed.get(hash)
    if (at === undefined) return null
    let start = at
    while (/\s/.test(this.xml[start] ?? '')) start++
    if (!this.xml.startsWith(prefix, start)) return null
    const end = this.xml.indexOf('<', start)
    return end < 0 ? null : this.xml.slice(start, end)
  }
}

function ref(body: string | null, tag: string): string | null {
  return body ? (new RegExp(`<${tag} ObjectRef="(\\d+)"`).exec(body)?.[1] ?? null) : null
}

function uref(body: string | null, tag: string): string | null {
  return body ? (new RegExp(`<${tag} ObjectURef="([^"]+)"`).exec(body)?.[1] ?? null) : null
}

function tagIn(body: string, tag: string): string | null {
  return new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(body)?.[1] ?? null
}

function findSequence(xml: string, guid: string | null, name: string | null): string | null {
  const re = /<Sequence ObjectUID="([^"]+)"[^>]*>([\s\S]*?)<\/Sequence>/g
  let byName: string | null = null
  for (let m = re.exec(xml); m; m = re.exec(xml)) {
    if (guid && m[1].toLowerCase() === guid.toLowerCase()) return m[2]
    if (name && !byName && new RegExp(`<Name>${escapeRe(encodeEntities(name))}</Name>`).test(m[2])) byName = m[2]
  }
  return byName
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function encodeEntities(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function decodeEntities(s: string): string {
  return s.replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&apos;/g, "'").replace(/&amp;/g, '&')
}
