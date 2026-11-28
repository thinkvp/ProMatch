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
