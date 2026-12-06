/**
 * Panel controller: owns the state (two frames, the point pairs, the match
 * options), re-fits the match whenever any of it changes, and drives the
 * views. All colour maths lives in core/.
 */
import { type Analysis, analyse } from '../core/analysis.ts'
import { suggestPairs } from '../core/auto.ts'
import { type Vec3, toHex } from '../core/color.ts'
import { type FaceMesh, detectFaces, faceMesh } from '../core/faces.ts'
import { matchFeatures } from '../core/features.ts'
import { findPlanes } from '../core/homography.ts'
import {
  type Qualifier,
  type QualifierPlanes,
  convexHull,
  describeQualifier,
  inQualifier,
  insidePolygon,
  isActive,
  isolate,
  pixelIndices,
  qualifierPlanes,
  strideFor,
} from '../core/scopes.ts'
import { suggestFromMatches } from '../core/geo-auto.ts'
import { type Calibration, type ClipGeometry, type ColourSetup, PROBE_N, type ProbePlacement, chooseShape, isIdentity, needsCalibration, probePlacement, probeText, readProbe, setupKey, setupName, workingLut } from '../core/calibrate.ts'
import { type FracRect, cropBox, turnBack } from '../core/capture.ts'
import { activeOps, checkLogConversion, clipLuts, colorModeAfter, colorModeKey, colorModePhrase, colorModeUnknown, premiereConverts } from '../core/colormode.ts'
import type { ColorModeOp } from '../core/prproj.ts'
import { type LiveRecord, type WithLive, parseLiveRecord, withLive } from '../core/live.ts'
import { type Lut3D, applyLutToPixels, bakeLut, toCube, toEmbeddedText } from '../core/lut.ts'
import {
  DEFAULT_OPTIONS,
  type MatchModel,
  type MatchOptions,
  type PairInput,
  type PairReport,
  applyModel,
  fitMatch,
  identityModel,
  reportPairs,
  crossValidate,
  disagreeing,
} from '../core/match.ts'
import { type RgbaImage, sampleDisc } from '../core/sample.ts'
import { FrameView, type Marker, type ViewMode } from './frame-view.ts'
import * as host from './host.ts'
import { clearErrorBadge, log } from './log.ts'
import * as files from './files.ts'
import { loadFaces, loadOpenCv } from './opencv.ts'
import { type ScopeLayer, ScopesView, type ToneScope } from './scopes-view.ts'

type Role = 'source' | 'target'
const ROLES: Role[] = ['source', 'target']

interface Pt {
  x: number
  y: number
  /** Sample radius in frame px before the Sample size scaling; absent = the frame's default. */
  r?: number
}

interface Pair {
  id: number
  source: Pt | null
  target: Pt | null
  /** Suggested by Auto and not yet touched by hand. */
  auto?: boolean
  /** Switched off: left out of the fit, but still measured against it. */
  off?: boolean
}

type ShowMode = 'both' | 'source' | 'target'
type ScopeArea = 'frame' | 'matched' | 'point'

/** Areas feature matching found in both frames, as hulls in full-res pixels. */
interface MatchedAreas {
  key: string
  source: Array<Array<[number, number]>>
  target: Array<Array<[number, number]>>
}

/** A pair's report plus its tested (held-out) error — see crossValidate. */
type RowReport = PairReport & {
  /** Error here when the match is fitted without this pair; null with < 3 pairs. */
  tested: number | null
  /** The other pairs disagree with this one (see disagreeing). */
  disagrees: boolean
}

interface Frame {
  label: string
  path: string | null
  width: number
  height: number
  pixels: RgbaImage
  full: HTMLCanvasElement
  /** Downscaled copy the live preview is computed on. */
  small: ImageData
  /** Built on first use by Auto. */
  analysis?: Analysis
  /** The sequence's colour setup when it was captured; null when opened from a file or unknown. */
  colour: ColourSetup | null
  /** The clip it shows, with its effects and media colour space then; null when opened from a file. */
  clip: host.CaptureClip | null
}

interface Session {
  version: 1
  frames: Partial<Record<Role, { path: string; label: string; colour?: ColourSetup | null; clip?: host.CaptureClip | null }>>
  pairs: Pair[]
  nextId: number
  opts: MatchOptions
  /** Sample size slider, % (−75…+200). */
  radiusScale?: number
  /** Legacy (sessions before per-point sizes): one radius for every point, px. */
  radius?: number
  lutSize: number
  lutName: string
  lutNameAuto: boolean
  /** The match ID the effect's LUT text carries, so Apply updates the same clips. */
  matchId?: number
  /** 2 = options from after the old defaults (matrix, colour range 0.12, smoothing 0.03). */
  optsVersion?: number
}

/**
 * Options from a saved session, in today's terms. The panel always matches
 * exposure, contrast and colour and rolls off highlights, so a saved model
 * choice or switch is dropped; untouched old defaults move to the new ones.
 */
function migrateOptions(s: Session): MatchOptions {
  const o: MatchOptions = { ...DEFAULT_OPTIONS, ...s.opts }
  o.globalModel = DEFAULT_OPTIONS.globalModel
  o.autoExposure = true
  o.matchContrast = true
  o.highlightRolloff = true
  if ((s.optsVersion ?? 1) < 2) {
    if (o.colourRange === 0.12) o.colourRange = DEFAULT_OPTIONS.colourRange
    if (o.smoothing === 0.03) o.smoothing = DEFAULT_OPTIONS.smoothing
  }
  return o
}

type NumericOption = 'exposureOffset' | 'localStrength' | 'colourRange' | 'shadeSpread' | 'smoothing'

interface SliderSpec {
  key: NumericOption | 'radiusScale'
  /** 'advanced' sliders live under the collapsed Fine-tune section. */
  group: 'main' | 'advanced'
  label: string
  help: string
  min: number
  max: number
  step: number
  fmt: (v: number) => string
}

const pct = (v: number) => `${Math.round(v * 100)}%`

const SLIDERS: SliderSpec[] = [
  { key: 'exposureOffset', group: 'main', label: 'Exposure nudge', help: 'Manual brightness change on top of the match.', min: -2, max: 2, step: 0.05, fmt: (v) => `${v > 0 ? '+' : ''}${v.toFixed(2)} st` },
  { key: 'localStrength', group: 'main', label: 'Per-colour fix', help: 'How much of the point-specific correction to apply after the global match. 0 = global only.', min: 0, max: 1, step: 0.01, fmt: pct },
  { key: 'radiusScale', group: 'main', label: 'Sample size', help: "Grows or shrinks every point's circle together, keeping their relative sizes. To size one point: drag on a frame to draw it, or drag its edge.", min: -75, max: 200, step: 5, fmt: (v) => `${v > 0 ? '+' : ''}${v}%` },
  { key: 'colourRange', group: 'advanced', label: 'Colour range', help: 'How far around each sampled colour its fix reaches. Narrow = only that exact colour; wide = its whole hue family.', min: 0.04, max: 0.3, step: 0.005, fmt: (v) => v.toFixed(3) },
  { key: 'shadeSpread', group: 'advanced', label: 'Shade spread', help: 'How far a fix spreads into lighter and darker shades of the same colour (the shadowed side of the apple).', min: 0, max: 1, step: 0.01, fmt: pct },
  { key: 'smoothing', group: 'advanced', label: 'Smoothing', help: 'Higher trades exactness at each point for a gentler, safer LUT. Raise it if the After view shows banding or odd colours.', min: 0.005, max: 0.3, step: 0.005, fmt: (v) => v.toFixed(3) },
]

const DEV_MODE_KEY = 'promatch.devMode'
const VIEWER_GAMMA_KEY = 'promatch.viewerGamma'
/** What the panel's canvases show untouched: an sRGB display, about 2.2. */
const PANEL_GAMMA = 2.2

/**
 * The viewer-gamma filter's curve, 256 points from 0 to 1 (feFuncX table).
 * `managed` (Premiere's Display Color Management): the Program Monitor
 * shows v as the light v^g, and the panel's pixels are shown as sRGB, so
 * sRGB⁻¹(v^g). Without it Premiere sends v to the screen as it is, whatever
 * the Viewer Gamma, and so does the panel: no curve. Both measured on
 * Windows against the Program Monitor's pixels: within a level.
 */
function viewerCurve(g: number, managed: boolean): number[] {
  const srgb = (y: number) => (y <= 0.0031308 ? 12.92 * y : 1.055 * Math.pow(y, 1 / 2.4) - 0.055)
  return Array.from({ length: 256 }, (_, i) => {
    const v = i / 255
    return managed ? srgb(Math.pow(v, g)) : v
  })
}

/** ΔE bands used everywhere a match error is shown. */
function grade(de: number): 'good' | 'ok' | 'bad' {
  return de < 2 ? 'good' : de < 5 ? 'ok' : 'bad'
}

const MARKER_COLOURS = ['#ffd23f', '#3fd0ff', '#ff6bd6', '#7dff6b', '#ff9b3f', '#b28dff', '#ff4f5e', '#4fffc1']
const PREVIEW_MAX_W = 1280
/** The sequence's colour setup, and whether the effect's own report is in it (core/live.ts). */
type LiveColour = WithLive<Awaited<ReturnType<typeof host.sequenceColour>>>
/**
 * How much older than the capture or Apply that should have refreshed it a
 * report may be: the effect rewrites an unchanged one once a second at most.
 */
const LIVE_SLACK_MS = 1500
/** In a result card (showResult): both frames again where they were captured, points kept, then Apply (App.recapture). */
const RECAPTURE_BUTTON = '<button data-r="recapture" title="Captures the source and target again where they were captured, keeps the points, and applies the match">Recapture both and apply</button>'
const PREVIEW_LUT_SIZE = 33

function $(sel: string, root: ParentNode = document): HTMLElement {
  const el = root.querySelector(sel)
  if (!el) throw new Error(`missing element ${sel}`)
  return el as HTMLElement
}

function canvasOf(w: number, h: number): HTMLCanvasElement {
  const c = document.createElement('canvas')
  c.width = w
  c.height = h
  return c
}

/** Decode an image URL to RGBA pixels (PNG captures carry no colour profile, so none is applied). */
async function decodeImage(url: string): Promise<RgbaImage> {
  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const i = new Image()
    i.onload = () => resolve(i)
    i.onerror = () => reject(new Error('Could not decode the captured frame'))
    i.src = url
  })
  const c = canvasOf(img.naturalWidth, img.naturalHeight)
  const ctx = c.getContext('2d', { willReadFrequently: true })!
  ctx.drawImage(img, 0, 0)
  return ctx.getImageData(0, 0, c.width, c.height)
}

function copyText(text: string): void {
  const ta = document.createElement('textarea')
  ta.value = text
  document.body.appendChild(ta)
  ta.select()
  document.execCommand('copy')
  ta.remove()
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!)
}

/**
 * Crop a captured PNG, in place, to `rect` (fractions of the frame): the
 * clip's own frame within the sequence frame. A pixel in from each edge, off
 * the blend with whatever is around it. Left alone when it is the whole frame.
 * `turn`: Premiere showed the clip turned 90° clockwise, so it is turned back.
 */
async function cropCapture(file: string, rect: FracRect, width: number, height: number, turn = false): Promise<void> {
  const img = await new Promise<HTMLImageElement>((res, rej) => {
    const i = new Image()
    i.onload = () => res(i)
    i.onerror = () => rej(new Error(`could not read the capture ${file}`))
    files.readDataUrl(file).then((url) => (i.src = url), rej)
  })
  const W = img.naturalWidth || width
  const H = img.naturalHeight || height
  const box = cropBox(rect, W, H) ?? (turn ? { x: 0, y: 0, w: W, h: H } : null)
  if (!box) return
  const c = document.createElement('canvas')
  c.width = box.w
  c.height = box.h
  const ctx = c.getContext('2d')!
  ctx.drawImage(img, box.x, box.y, box.w, box.h, 0, 0, box.w, box.h)
  if (turn) {
    // Exact pixels, no resampling: turned in memory, not by a canvas transform.
    const back = turnBack(ctx.getImageData(0, 0, box.w, box.h))
    c.width = back.width
    c.height = back.height
    const out = ctx.createImageData(back.width, back.height)
    out.data.set(back.data)
    ctx.putImageData(out, 0, 0)
  }
  await files.writeBytes(file, files.fromBase64(c.toDataURL('image/png').split(',')[1]))
}

/** For the Log: the clip at the playhead, how it sits in the frame, and where the pattern goes. */
function describePlacement(g: ClipGeometry, p: ProbePlacement): string {
  const pct = (v: number) => `${Math.round(v * 100)}%`
  const m = g.motion!
  const scale = m.uniform ? `${m.scale.toFixed(1)}%` : `${m.scaleWidth.toFixed(1)}% × ${m.scale.toFixed(1)}%`
  const what = `${g.clip?.name ?? 'Clip'} (${g.media!.width}×${g.media!.height}) in ${g.sequence.width}×${g.sequence.height}, Scale ${scale}, Position ${pct(m.position[0])} ${pct(m.position[1])}`
  const c = p.clip
  const s = p.screen
  const whole = (r: typeof c) => r.x0 < 1e-6 && r.y0 < 1e-6 && r.x1 > 1 - 1e-6 && r.y1 > 1 - 1e-6
  return `${what}: pattern ${p.cols}×${p.rows} over ${whole(c) ? 'its whole frame' : `${pct(c.x1 - c.x0)} × ${pct(c.y1 - c.y0)} of its frame`}, ${whole(s) ? 'filling the screen' : `covering ${pct(s.x1 - s.x0)} × ${pct(s.y1 - s.y0)} of the screen`}.`
}

export class App {
  private frames: Record<Role, Frame | null> = { source: null, target: null }
  private views!: Record<Role, FrameView>
  private pairs: Pair[] = []
  private nextId = 1
  private pendingId: number | null = null
  private selectedId: number | null = null
  private opts: MatchOptions = { ...DEFAULT_OPTIONS }
  /** Sample size slider, %: scales every point's radius. */
  private radiusScale = 0
  /**
   * Full-resolution After: the preview is worked out on a copy at most
   * PREVIEW_MAX_W wide, which zooming in shows as blocks (a 4K capture at
   * 100% is 3× magnified). Once a view shows that copy's pixels bigger than
   * ~1.25 screen px, the same LUT is run over the full frame in slices in
   * the background (a 4K frame takes ~0.25 s) and swapped in.
   */
  private viewScale: Record<Role, number> = { source: 0, target: 0 }
  /** Each frame's caption before a capture ("match to this"), for New match. */
  private metaDefault: Record<Role, string> = { source: '', target: '' }
  private previewLut: Record<Role, Lut3D | null> = { source: null, target: null }
  /** Where the last calibration's pattern was placed (calibrate: as asked, or refitted for Scale to Frame Size). */
  private patternPlace: ProbePlacement | undefined
  private detail: Record<Role, { lut: Lut3D; canvas: HTMLCanvasElement } | null> = { source: null, target: null }
  private detailTimer: Record<Role, ReturnType<typeof setTimeout> | null> = { source: null, target: null }
  private detailCanvas: Record<Role, HTMLCanvasElement | null> = { source: null, target: null }
  /** Premiere's major version once connected (27 = Color Mode, Lumetri panel retired), else 0. */
  private premiere = 0
  private lutSize = 33
  private lutName = 'ProMatch'
  private lutNameAuto = true
  private model: MatchModel = identityModel()
  private reports = new Map<number, RowReport>()
  private inputs = new Map<number, PairInput>()
  private preview = canvasOf(1, 1)
  private updateTimer: ReturnType<typeof setTimeout> | null = null
  private saveTimer: ReturnType<typeof setTimeout> | null = null
  private openRole: Role = 'source'
  private lastExport: string | null = null
  /** The native effect's Match ID for the current frame pair; new frames, new ID. */
  private matchId: number | null = null
  private restoring = false
  /** Measure the calibration afresh on the next Apply (set by each new target capture). */
  private recalibrate = false
  /**
   * A sequence's colour setup as Premiere reported it to the effect (core/live.ts),
   * kept while the saved project is older than it: what the file says about
   * that sequence may not be how it is now.
   */
  private liveSeen: { sequence: string; record: LiveRecord } | null = null
  /** The last wait for the effect's report after an Apply ran out (software rendering, or the clip isn't at the playhead). */
  private liveMissed = false
  /** Recapture (both frames again, then Apply) is running. */
  private recapturing = false
  /** Snapshots of `pairs` before each change, for Ctrl+Z / Ctrl+Shift+Z. */
  private undoStack: Pair[][] = []
  private redoStack: Pair[][] = []
  /** A drag is one undo step, not one per mouse move. */
  private dragUndo: { id: number; role: Role } | null = null
  private show: ShowMode = 'both'
  private scopes!: ScopesView
  private scopesOn = false
  private scopeArea: ScopeArea = 'frame'
  /** Also draw the target as shot (grey) on the scopes. */
  private scopeOriginal = false
  /** Matched-area hulls for the current frame pair; 'pending' while OpenCV works. */
  private areas: MatchedAreas | 'pending' | 'failed' | null = null
  /** The matched target preview's pixels (same size as Frame.small). */
  private previewData: ImageData | null = null
  /** Range picked on the scopes; while set (and scopes open) the frames show Color/Gray. */
  private qualifier: Qualifier | null = null
  private planes = new WeakMap<ImageData, QualifierPlanes>()
  private isoCanvases = { source: canvasOf(1, 1), targetBase: canvasOf(1, 1), targetMatched: canvasOf(1, 1) }
  private isolationPending = false
  private markersVisible = true
  /** Viewer gamma picked in the bar; 'auto' follows the project. */
  private gammaChoice: 'auto' | number = 'auto'
  /** The project's Viewer Gamma as last saved (2.4 when never changed), or null if the file couldn't be read. */
  private projectGamma: number | null = null
  /** Premiere's Display Color Management preference as last saved; null when unknown (taken as on, its default). */
  private displayCm: boolean | null = null

  async init(): Promise<void> {
    this.views = {
      source: this.makeView('source'),
      target: this.makeView('target'),
    }
    this.scopes = new ScopesView($('#hscope') as HTMLCanvasElement, $('#lscope') as HTMLCanvasElement, $('#scope-readout'))
    this.scopes.onRange = (q) => {
      this.qualifier = q
      this.renderRangeBar()
      this.scheduleIsolation()
    }
    this.bindControls()
    this.bindKeys()
    this.applyLayout()
    // Where the data folder is, before anything reads or writes it.
    await files.init().catch((e) => log(`File access failed: ${(e as Error).message}`, 'error'))
    await this.connectHost()
    await this.restore()
    this.update()
    void this.watchEditRequests()
  }

  // -------------------------------------------------------------- setup

  private frameEl(role: Role): HTMLElement {
    return $(`.frame[data-role="${role}"]`)
  }

  private makeView(role: Role): FrameView {
    const el = this.frameEl(role)
    this.metaDefault[role] = $('[data-meta]', el).textContent ?? ''
    const view = new FrameView($('.canvas-wrap', el), $('canvas', el) as HTMLCanvasElement, {
      pick: (x, y, r) => this.onPick(role, x, y, r),
      move: (id, x, y) => {
        const p = this.pairs.find((q) => q.id === id)
        if (!p) return
        if (this.dragUndo?.id !== id || this.dragUndo.role !== role) {
          this.remember()
          this.dragUndo = { id, role }
        }
        p[role] = { ...p[role], x, y }
        p.auto = false // moved by hand: it is the user's point now
        this.scheduleUpdate()
      },
      resize: (id, r) => {
        const p = this.pairs.find((q) => q.id === id)
        const pt = p?.[role]
        if (!p || !pt) return
        if (this.dragUndo?.id !== id || this.dragUndo.role !== role) {
          this.remember()
          this.dragUndo = { id, role }
        }
        // Stored before the slider's scaling, so the slider keeps working on it.
        p[role] = { ...pt, r: r / this.sizeFactor }
        p.auto = false
        this.scheduleUpdate()
      },
      select: (id) => {
        // Pressing on a point starts a new drag: its moves/resizes are one fresh undo step.
        this.dragUndo = null
        this.selectedId = id
        this.renderMarkers()
        this.renderPoints()
        if (this.scopeArea === 'point') this.renderScopes()
      },
      remove: (id) => this.removePair(id),
      scale: (k) => {
        this.viewScale[role] = k
        this.scheduleDetail(role)
      },
    })
    for (const b of el.querySelectorAll('[data-capture]')) b.addEventListener('click', () => this.capture(role))
    for (const b of el.querySelectorAll<HTMLButtonElement>('[data-save-project]')) {
      // UXP build: Premiere saves the project, so the capture reads it as it is now.
      b.hidden = host.platform !== 'uxp'
      b.addEventListener('click', () => void this.saveProject(b))
    }
    for (const b of el.querySelectorAll('[data-open]')) {
      b.addEventListener('click', () => {
        this.openRole = role
        const input = $('#file-input') as HTMLInputElement
        input.value = ''
        input.click()
      })
    }
    return view
  }

  /** Save the project from the panel (the Save project button beside Capture). */
  private async saveProject(button: HTMLButtonElement): Promise<void> {
    const label = button.textContent
    button.disabled = true
    try {
      const r = await host.saveProject()
      log(`Saved ${r.name}.`)
      button.textContent = 'Saved ✓'
      setTimeout(() => (button.textContent = label), 1500)
    } catch (e) {
      log(`Could not save the project: ${(e as Error).message}`, 'warn')
    } finally {
      button.disabled = false
    }
  }

  private bindControls(): void {
    ;($('#file-input') as HTMLInputElement).addEventListener('change', (e) => {
      const f = (e.target as HTMLInputElement).files?.[0]
      if (f) this.openFile(this.openRole, f).catch((err) => log(String(err.message || err), 'error'))
    })

    for (const b of document.querySelectorAll<HTMLButtonElement>('#view-mode button')) {
      b.addEventListener('click', () => this.setViewMode(b.dataset.mode as ViewMode))
    }
    for (const b of document.querySelectorAll<HTMLButtonElement>('#show-mode button')) {
      b.addEventListener('click', () => this.setShow(b.dataset.show as ShowMode))
    }
    $('#toggle-markers').addEventListener('click', () => this.setMarkersVisible(!this.markersVisible))
    $('#toggle-scopes').addEventListener('click', () => this.setScopes(!this.scopesOn))
    for (const b of document.querySelectorAll<HTMLButtonElement>('#scope-area button')) {
      b.addEventListener('click', () => {
        this.scopeArea = b.dataset.area as ScopeArea
        for (const o of document.querySelectorAll<HTMLButtonElement>('#scope-area button')) o.setAttribute('aria-pressed', String(o === b))
        this.renderScopes()
      })
    }
    $('#hscope-zoom').addEventListener('click', () => {
      this.scopes.zoom = this.scopes.zoom === 1 ? 2 : this.scopes.zoom === 2 ? 4 : 1
      $('#hscope-zoom').textContent = `${this.scopes.zoom}×`
      this.renderScopes()
    })
    for (const b of document.querySelectorAll<HTMLButtonElement>('#tone-scope button')) {
      b.addEventListener('click', () => {
        this.scopes.tone = b.dataset.tone as ToneScope
        for (const o of document.querySelectorAll<HTMLButtonElement>('#tone-scope button')) o.setAttribute('aria-pressed', String(o === b))
        $('#tone-note').textContent = this.scopes.tone === 'luma' ? 'ticks: 5% · 50% · 95%' : 'each image left to right · drag up/down'
        this.renderScopes()
      })
    }
    const orig = $('#scope-original') as HTMLInputElement
    orig.addEventListener('change', () => {
      this.scopeOriginal = orig.checked
      $('#lg-orig-wrap').hidden = !orig.checked
      this.renderScopes()
    })
    $('#scope-range-clear').addEventListener('click', () => this.scopes.setQualifier(null))
    $('#auto-points').addEventListener('click', () => this.runAuto())
    $('#clear-auto').addEventListener('click', () => {
      this.remember()
      this.pairs = this.pairs.filter((p) => !p.auto)
      this.pendingId = null
      this.scheduleUpdate()
    })
    for (const b of document.querySelectorAll<HTMLButtonElement>('.tabs [role="tab"]')) {
      b.addEventListener('click', () => this.selectTab(b.dataset.tab!))
    }

    // Test cases are files in the data folder: Premiere only.
    ;($('#save-test-case') as HTMLButtonElement).hidden = !files.available
    $('#save-test-case').addEventListener('click', () => this.saveTestCase())

    for (const s of SLIDERS) {
      const row = document.createElement('label')
      row.className = 'slider'
      row.title = s.help
      row.innerHTML =
        `<span>${s.label}</span><input type="range" min="${s.min}" max="${s.max}" step="${s.step}" data-key="${s.key}">` +
        `<output></output><button type="button" class="reset" title="Reset to default (or double-click the slider)">↺</button>`
      const input = $('input', row) as HTMLInputElement
      const reset = () => {
        input.value = String(this.sliderDefault(s))
        input.dispatchEvent(new Event('input'))
      }
      input.addEventListener('input', () => {
        const v = parseFloat(input.value)
        this.paintSlider(s, row, v)
        if (s.key === 'radiusScale') {
          this.radiusScale = v
          this.syncViewRadius()
        } else {
          this.opts[s.key] = v
        }
        this.scheduleUpdate()
      })
      input.addEventListener('dblclick', reset)
      $('.reset', row).addEventListener('click', (e) => {
        e.preventDefault()
        reset()
      })
      $(s.group === 'main' ? '#sliders' : '#sliders-advanced').appendChild(row)
    }

    const name = $('#lut-name') as HTMLInputElement
    name.addEventListener('input', () => {
      this.lutName = name.value
      this.lutNameAuto = false
      this.scheduleSave()
    })
    const size = $('#lut-size') as HTMLSelectElement
    size.addEventListener('change', () => {
      this.lutSize = parseInt(size.value, 10)
      this.scheduleSave()
    })

    $('#clear-points').addEventListener('click', () => this.clearPoints(''))
    $('#apply').addEventListener('click', () => this.apply())
    $('#undo').addEventListener('click', () => this.undo())
    // Two clicks: the first arms it for a few seconds.
    const newBtn = $('#new-match') as HTMLButtonElement
    let armed: ReturnType<typeof setTimeout> | null = null
    const disarm = () => {
      if (armed) clearTimeout(armed)
      armed = null
      newBtn.classList.remove('confirm')
      newBtn.textContent = 'New match'
    }
    newBtn.addEventListener('click', () => {
      if (armed) {
        disarm()
        this.newMatch()
        return
      }
      if (!this.frames.source && !this.frames.target && !this.pairs.length) return this.newMatch()
      newBtn.classList.add('confirm')
      newBtn.textContent = 'Clear everything?'
      armed = setTimeout(disarm, 3000)
    })
    $('#redo').addEventListener('click', () => this.redo())
    $('#spike-dump').addEventListener('click', () => this.spikeDump())
    $('#spike-setlut').addEventListener('click', () => this.spikeSetLut())

    $('#log-toggle').addEventListener('click', () => this.showLog($('#log').hidden))

    for (const li of document.querySelectorAll<HTMLElement>('#progress li')) {
      li.addEventListener('click', () => {
        const step = li.dataset.step!
        if (step === 'source' || step === 'target') this.setShow(this.show === 'both' ? 'both' : step)
        else if (step === 'points') this.selectTab('points')
        else ($('#export') as HTMLButtonElement).focus()
      })
    }

    let dev = false
    try {
      dev = localStorage.getItem(DEV_MODE_KEY) === '1'
    } catch {
      // Storage can be unavailable; dev mode just starts off.
    }
    document.body.classList.toggle('dev-mode', dev)

    const gammaSel = $('#viewer-gamma') as HTMLSelectElement
    try {
      const g = localStorage.getItem(VIEWER_GAMMA_KEY)
      if (g && [...gammaSel.options].some((o) => o.value === g)) gammaSel.value = g
    } catch {
      // Storage can be unavailable; Auto it is.
    }
    this.gammaChoice = gammaSel.value === 'auto' ? 'auto' : Number(gammaSel.value)
    gammaSel.addEventListener('change', () => {
      this.gammaChoice = gammaSel.value === 'auto' ? 'auto' : Number(gammaSel.value)
      try {
        localStorage.setItem(VIEWER_GAMMA_KEY, gammaSel.value)
      } catch {
        // Not persisted; the choice still holds for this session.
      }
      if (this.gammaChoice === 'auto') void this.refreshProjectGamma()
      else this.applyViewerGamma()
    })
    // Back from Premiere's Preferences (or a saved project): pick up Display
    // Color Management and the Viewer Gamma as they are now.
    window.addEventListener('focus', () => {
      if (!this.premiere) return
      void this.refreshProjectGamma()
      // Another project may be open now: bring in its link files.
      void this.lutFolder().then((f) => this.syncLinks(f))
    })
    this.applyViewerGamma()

    window.addEventListener('resize', () => this.applyLayout())
  }

  private sliderDefault(s: SliderSpec): number {
    return s.key === 'radiusScale' ? 0 : DEFAULT_OPTIONS[s.key]
  }

  /** A frame's default sample radius: about 1/190 of its width (10 px at 1920). */
  private baseRadius(role: Role): number {
    const f = this.frames[role]
    return f ? Math.max(4, Math.round(f.width / 190)) : 10
  }

  private get sizeFactor(): number {
    return Math.max(0.05, 1 + this.radiusScale / 100)
  }

  /** The radius a point is actually sampled with (frame px). */
  private radiusOf(role: Role, pt: Pt): number {
    return Math.max(1.5, (pt.r ?? this.baseRadius(role)) * this.sizeFactor)
  }

  /** What a plain click would place, shown in each frame's loupe. */
  private syncViewRadius(): void {
    for (const role of ROLES) this.views[role].radius = this.baseRadius(role) * this.sizeFactor
  }

  /** Value label, filled track and the reset button's visibility. */
  private paintSlider(s: SliderSpec, row: HTMLElement, v: number): void {
    $('output', row).textContent = s.fmt(v)
    const input = $('input', row) as HTMLInputElement
    input.style.setProperty('--fill', `${((v - s.min) / (s.max - s.min)) * 100}%`)
    row.classList.toggle('changed', Math.abs(v - this.sliderDefault(s)) > s.step / 2)
  }

  private showLog(open: boolean): void {
    $('#log').hidden = !open
    $('#log-toggle').setAttribute('aria-expanded', String(open))
    if (open) clearErrorBadge()
  }

  /** Push current state into the form controls (after restore). */
  private syncControls(): void {
    for (const s of SLIDERS) {
      const input = $(`.slider input[data-key="${s.key}"]`) as HTMLInputElement
      const v = s.key === 'radiusScale' ? this.radiusScale : this.opts[s.key]
      input.value = String(v)
      this.paintSlider(s, input.parentElement!, v)
    }
    this.syncViewRadius()
    ;($('#lut-name') as HTMLInputElement).value = this.lutName
    ;($('#lut-size') as HTMLSelectElement).value = String(this.lutSize)
  }

  private bindKeys(): void {
    // The shortcuts in tooltips say Ctrl; on macOS undo and redo are Cmd.
    if (files.isMac) {
      for (const el of document.querySelectorAll<HTMLElement>('#undo, #redo, #clear-points')) {
        el.title = el.title.replace(/Ctrl\+/g, '⌘')
      }
      for (const el of document.querySelectorAll<HTMLElement>('[data-save-key]')) el.textContent = 'Cmd+S'
    }
    document.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'd') {
        const on = document.body.classList.toggle('dev-mode')
        try {
          localStorage.setItem(DEV_MODE_KEY, on ? '1' : '0')
        } catch {
          // Not persisted; fine for a developer toggle.
        }
        if (on) ($('#dev-card') as HTMLDetailsElement).open = true
        e.preventDefault()
        return
      }
      const tag = (e.target as HTMLElement).tagName
      if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return
      // Ctrl on Windows, Cmd on macOS.
      if ((files.isMac ? e.metaKey : e.ctrlKey) && !e.altKey && (e.key.toLowerCase() === 'z' || e.key.toLowerCase() === 'y')) {
        if (e.key.toLowerCase() === 'y' || e.shiftKey) this.redo()
        else this.undo()
        e.preventDefault()
        return
      }
      if (e.key.toLowerCase() === 's' && !e.ctrlKey && !e.altKey && !e.metaKey) {
        this.setScopes(!this.scopesOn)
        return
      }
      if (e.key.toLowerCase() === 'h' && !e.ctrlKey && !e.altKey && !e.metaKey) {
        this.setMarkersVisible(!this.markersVisible)
        return
      }
      if ((e.key === 'Delete' || e.key === 'Backspace') && this.selectedId !== null) {
        this.removePair(this.selectedId)
        e.preventDefault()
      } else if (e.key === 'Escape' && this.pendingId === null && isActive(this.qualifier) && this.scopesOn) {
        this.scopes.setQualifier(null)
      } else if (e.key === 'Escape' && this.pendingId !== null) {
        this.removePair(this.pendingId)
      }
    })
  }

  private async connectHost(): Promise<void> {
    const status = $('#status')
    const disable = (why: string) => {
      for (const b of document.querySelectorAll<HTMLButtonElement>('[data-needs-host], [data-capture]')) {
        b.disabled = true
        b.title = why
      }
    }
    if (!host.available) {
      status.textContent = 'Browser preview'
      status.title = 'Not running inside Premiere: Open… loads stills, Apply downloads the LUT.'
      status.className = 'status warn'
      disable('Only available inside Premiere Pro')
      log('Running outside Premiere: use Open… to load stills; Apply downloads the LUT.', 'warn')
      return
    }
    try {
      // A panel left open reopens while Premiere is still starting, before
      // ExtendScript has host.jsx and the project ready: PM_ping then fails
      // for the first few seconds. Retry for about 20 s before saying so.
      const waits = [500, 1000, 1500, 2000, 3000, 4000, 4000, 4000]
      let info: Awaited<ReturnType<typeof host.connect>>
      let tries = 0
      for (;;) {
        try {
          info = await host.connect()
          break
        } catch (e) {
          if (tries >= waits.length) throw e
          if (tries === 0) {
            status.textContent = 'Connecting…'
            status.className = 'status warn'
          }
          await new Promise((r) => setTimeout(r, waits[tries++]))
        }
      }
      if (tries) log(`Connected after waiting ${tries} time(s) for Premiere to finish starting.`)
      this.premiere = parseInt(String(info.version), 10) || 0
      status.textContent = `${info.app} ${info.version}`
      status.title = `Connected to ${info.app} ${info.version}${info.sequence ? ` — sequence "${info.sequence}"` : ''}`
      status.className = 'status ok'
      log(`Connected to ${info.app} ${info.version}${info.sequence ? ` — sequence "${info.sequence}"` : ''}`)
      // The effect's Change LUT browses this project's LUT folder.
      void this.lutFolder().then(async (f) => {
        await files.writeText(files.join(files.dataDir(), 'lut-folder.txt'), f.dir)
        await this.syncLinks(f)
      })
      void this.refreshProjectGamma()
    } catch (e) {
      status.textContent = 'Host script failed'
      status.title = 'jsx/host.jsx did not load — open the Log. Click to try again.'
      status.className = 'status err'
      // Retry without restarting Premiere (say once a project has opened):
      // reloading reruns the whole start-up, buttons included.
      status.style.cursor = 'pointer'
      status.addEventListener('click', () => window.location.reload(), { once: true })
      disable('host.jsx did not load — see Log')
      log(`host.jsx: ${(e as Error).message}`, 'error')
      // So a user's copied Log says why, not only that it failed.
      void host.diagnose().then(
        (d) => log(`host.jsx diagnostics: ${d}`, 'error'),
        (d) => log(`host.jsx diagnostics failed: ${(d as Error).message}`, 'error'),
      )
    }
  }

  // -------------------------------------------------------------- frames

  private async loadImage(
    role: Role,
    url: string,
    label: string,
    path: string | null,
    colour: ColourSetup | null = null,
    clip: host.CaptureClip | null = null,
  ): Promise<void> {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const i = new Image()
      i.onload = () => resolve(i)
      i.onerror = () => reject(new Error(`Could not decode image for ${role}`))
      i.src = url
    })
    const w = img.naturalWidth
    const h = img.naturalHeight
    const full = canvasOf(w, h)
    const fctx = full.getContext('2d', { willReadFrequently: true })!
    fctx.drawImage(img, 0, 0)
    const pixels = fctx.getImageData(0, 0, w, h)
    const sw = Math.min(w, PREVIEW_MAX_W)
    const sh = Math.max(1, Math.round((h * sw) / w))
    const small = canvasOf(sw, sh)
    const sctx = small.getContext('2d', { willReadFrequently: true })!
    sctx.imageSmoothingQuality = 'high'
    sctx.drawImage(img, 0, 0, sw, sh)

    const prev = this.frames[role]
    if (!this.restoring) {
      // A new frame is a new match: the last Apply (its tick and result card) was the old one's.
      this.matchId = null
      this.lastExport = null
      $('#export-result').hidden = true
    }
    this.frames[role] = { label, path, width: w, height: h, pixels, full, small: sctx.getImageData(0, 0, sw, sh), colour, clip }
    if (prev && (prev.width !== w || prev.height !== h)) {
      // Different frame size: rescale this side's points so they stay on the same features.
      for (const p of this.pairs) {
        const q = p[role]
        if (q) p[role] = { x: (q.x * w) / prev.width, y: (q.y * h) / prev.height, r: q.r === undefined ? undefined : (q.r * w) / prev.width }
      }
    }
    this.views[role].setImage(full, w, h)
    this.syncViewRadius()
    this.applyLayout() // the frame's aspect ratio decides side-by-side vs stacked
    const el = this.frameEl(role)
    el.classList.add('loaded')
    this.areas = null
    $('[data-meta]', el).textContent = colour ? `${label} · ${setupName(colour)}` : label
    $('[data-meta]', el).title = `${path ?? label}${colour ? `
Captured in ${setupName(colour)} colour management` : ''}`
    const other = this.frames[role === 'source' ? 'target' : 'source']
    // (Recapture takes the other frame next.)
    if (!this.restoring && !this.recapturing && colour && other?.colour && setupKey(colour) !== setupKey(other.colour)) {
      const fix = this.canRecapture() ? 'Apply captures both again where they were, with their points' : 'recapture it so both see the same colour management'
      log(`The ${role} was captured in ${setupName(colour)} but the ${role === 'source' ? 'target' : 'source'} in ${setupName(other.colour)}: ${fix}.`, 'warn')
    }
    const raw = this.unconverted()
    // (Not again for each frame Apply recaptures: the hint still says it.)
    if (!this.restoring && !this.recapturing && raw) log(raw.replace(/<[^>]+>/g, ''), 'warn')
    if (!this.restoring && !this.recapturing && clip?.notSaved) log(this.notSaved()!.replace(/<[^>]+>/g, ''), 'warn')
    if (!this.restoring && clip?.vignette) log(`The ${role} has a Lumetri vignette (amount ${clip.vignette.toFixed(2)}): see the hint.`, 'warn')
    if (!this.restoring && role === 'target' && clip?.colorMode) {
      const note = this.colourModeNote(clip)
      if (note) log(note.text.replace(/<[^>]+>/g, ''), note.warn ? 'warn' : 'info')
    }
    $('[data-empty]', el).hidden = true
    this.scheduleUpdate()
  }

  /**
   * Log footage converted on one side only: one clip has effects (a Lumetri
   * with the camera LUT), the other has none, and both are log media. The
   * bare one is still log, and a match can't stand in for a log conversion:
   * its contrast hits the limit and the colours can't follow. Null if fine.
   */
  private unconverted(): string | null {
    const seqOps = this.sequenceColorMode()
    const logCm = this.logColourManagement()
    const check = checkLogConversion(this.frames.source?.clip, this.frames.target?.clip, seqOps, logCm)
    if (!check) return null
    // Its LUTs, saying where each is.
    const where = (c: host.CaptureClip) => {
      const luts = clipLuts(c)
      const lum = luts.filter((l) => l.where === 'lumetri').map((l) => escapeHtml(l.name))
      const cm = luts.filter((l) => l.where === 'colorMode').map((l) => escapeHtml(l.name))
      return [lum.length ? `${lum.join(', ')} in its Lumetri Color` : '', cm.length ? `${cm.join(', ')} in its Color Mode Effect` : ''].filter(Boolean).join(' and ')
    }
    if (check.kind === 'twice') {
      const c = this.frames[check.clip]!.clip!
      const o = this.frames[check.other]!.clip!
      const seqName = (this.frames.target?.colour as host.SequenceColour | undefined)?.sequence ?? 'The sequence'
      const first =
        check.by === 'sequence'
          ? `${escapeHtml(seqName)}'s Color Mode Effect converts every clip (${check.sequenceLuts.map(escapeHtml).join(', ')})`
          : logCm
            ? `Premiere already converts log media in ${escapeHtml(seqName)} (<b>Color Manage Auto Detected Log and Raw Media</b> is on)`
            : `Premiere already converts both clips (their colour space is set by hand, Modify ▸ Color)`
      return (
        `<b>The ${check.clip} may be converted from log twice.</b> ${first}, ` +
        `and ${escapeHtml(c.name)} also has ${where(c)}; ${escapeHtml(o.name)} has only ${check.by === 'sequence' ? "the sequence's" : "Premiere's"} (as the project was last saved). ` +
        `If that's a log conversion too, take it off ${escapeHtml(c.name)}, save the project and capture the ${check.clip} again.`
      )
    }
    const has = this.frames[check.has]!.clip!
    const bare = this.frames[check.bare]!.clip!
    const lut = clipLuts(has)[0]
    // Converted by Premiere: its colour space set by hand (the log setting is the same for both).
    const byPremiere = !lut && !(has.effects ?? []).length && premiereConverts(has, logCm)
    const bareEmpty = (bare.effects ?? []).length > 0 || (bare.colorModeOps?.length ?? 0) > 0
    return (
      `<b>The ${check.bare} is still log.</b> ` +
      (lut
        ? `${escapeHtml(has.name)} has ${where(has)}, `
        : byPremiere
          ? `Premiere converts ${escapeHtml(has.name)} (its colour space is set to ${escapeHtml(has.media!.name)} in Modify ▸ Color), `
          : `${escapeHtml(has.name)} has ${escapeHtml(has.effects!.join(', '))} on it, `) +
      (bareEmpty ? `${escapeHtml(bare.name)} has no LUT (as the project was last saved)` : `${escapeHtml(bare.name)} has nothing`) +
      `, and both are ${escapeHtml(bare.media!.name)}. Give ${escapeHtml(bare.name)} the same conversion ` +
      `(${lut ? `${escapeHtml(lut.name)} in ${lut.where === 'colorMode' ? 'a Color Mode LUT operation' : 'Lumetri'}` : byPremiere ? `set its colour space the same way` : this.premiere >= 27 ? 'the same LUT, or the same colour setup' : 'e.g. the same LUT in Lumetri'}), ` +
      `${bareEmpty ? 'save the project, ' : ''}then capture the ${check.bare} again: ProMatch matches two cameras, it can't do the log conversion as well.`
    )
  }

  /** Whether Premiere converted log media itself when the frames were captured (target first); null when not known. */
  private logColourManagement(): boolean | null {
    const of = (r: Role) => (this.frames[r]?.colour as host.SequenceColour | null | undefined)?.logColourManagement ?? null
    return of('target') ?? of('source')
  }

  /** The sequence's own Color Mode operations, as when the frames were captured (target first). */
  private sequenceColorMode(): ColorModeOp[] | null {
    const of = (r: Role) => (this.frames[r]?.colour as host.SequenceColour | null | undefined)?.colorMode ?? null
    return of('target') ?? of('source')
  }

  /**
   * The target's Color Mode Effect (Premiere 27), said at capture. It renders
   * after ProMatch (Effect Controls lists it last, and it can't be moved),
   * and the capture includes it, so Apply measures through it (calibrates):
   * the match then fits the target as its operations are now. Scripting sees
   * the effect but not its operations; the saved project has them
   * (core/prproj.ts), toggled off or not. Null when it has none that render.
   */
  private colourModeNote(clip: host.CaptureClip): { text: string; warn: boolean } | null {
    if (colorModeUnknown(clip))
      return {
        text: `<b>${escapeHtml(clip.name)} has a Color Mode Effect</b> that isn't in the saved project as it is now, so ProMatch can't see its operations. Apply measures through it anyway. Save the project and capture again to let ProMatch check them.`,
        warn: true,
      }
    const ops = activeOps(clip.colorModeOps)
    if (!ops.length) return null
    return {
      text: `${escapeHtml(colorModePhrase(`${clip.name}'s`, ops).replace(/^the/, 'The'))} renders after ProMatch: Apply measures through it, so the match fits it as it is now. Change it later and capture the target again.`,
      warn: false,
    }
  }

  /**
   * Applied clips other than the target with a Color Mode Effect now (as
   * Apply found them): the match was measured through the target's, which
   * may differ. Said as "may": scripting can't see their operations.
   */
  private otherGraded(names: string[]): string {
    const list = names.map(escapeHtml).join(', ')
    return (
      `<b>${list} ${names.length === 1 ? 'has its own' : 'have their own'} Color Mode Effect.</b> The match was measured through the target's, so if ${names.length === 1 ? 'its operations differ' : 'theirs differ'}, ` +
      `check ${names.length === 1 ? 'it' : 'them'} in the Program Monitor, or capture ${names.length === 1 ? 'it' : 'each'} as the target and apply separately.`
    )
  }

  /**
   * UXP build: captured clips that aren't in the project as last saved
   * (never saved, or added or moved since). Premiere's UXP API has no media
   * colour space or Scale to Frame Size, so ProMatch reads them from the
   * saved file; without them it can't check for an unconverted log clip and
   * may frame a scaled clip wrongly. Shown as the hint, since it needs doing
   * before anything else. Null if fine.
   */
  private notSaved(): string | null {
    const on = ROLES.filter((r) => this.frames[r]?.clip?.notSaved)
    if (!on.length) return null
    const which = on.length === 2 ? 'both frames' : `the ${on[0]}`
    const names = on.map((r) => escapeHtml(this.frames[r]!.clip!.name)).join(' and ')
    return (
      `<b>Save the project (${files.isMac ? "Cmd" : "Ctrl"}+S), then capture ${which} again.</b> ${names} ${on.length === 2 ? "aren't" : "isn't"} in the project as last saved, ` +
      `and this version of Premiere only lets ProMatch read a clip's colour space and Scale to Frame Size from the saved file. ` +
      `Without them it can't warn you if one side is still log, and a scaled clip may be framed wrongly.`
    )
  }

  /**
   * A vignette on either clip when it was captured: it darkens (or lightens)
   * the edges, which no LUT can copy, and skews every point near them.
   */
  private vignetted(): string | null {
    const on = ROLES.filter((r) => this.frames[r]?.clip?.vignette)
    if (!on.length) return null
    const names = on.map((r) => `the ${r} (${escapeHtml(this.frames[r]!.clip!.name)})`).join(' and ')
    return (
      `<b>Vignette on ${names}.</b> It changes the edges of the frame, which a LUT can't copy, so points near the edges mislead the match. ` +
      `Switch it off while you capture (Lumetri ▸ Vignette), capture again, then switch it back on.`
    )
  }

  /** Remove every point (undoable). `why` goes in the log line. */
  private clearPoints(why: string): void {
    const n = this.pairs.length
    if (!n) return
    this.remember()
    log(`Cleared ${n} point(s)${why}. Ctrl+Z or Undo brings them back.`)
    this.pairs = []
    this.pendingId = null
    this.selectedId = null
    this.scheduleUpdate()
  }

  /**
   * Whether a capture labelled `label` of `clip` shows what `prev` does: the
   * same clip at the same place in the sequence, framed the same way. Then
   * the points are still on the things they were put on.
   */
  private sameShot(prev: Frame, label: string, clip: host.CaptureClip | null): boolean {
    if (!prev.clip || !clip || prev.label !== label || prev.clip.track !== clip.track) return false
    const a = prev.clip.whole
    const b = clip.whole
    if (!a || !b) return !a && !b
    const near = (x: number, y: number) => Math.abs(x - y) < 1e-4
    return (
      a.width === b.width && a.height === b.height && (a.turn ?? 0) === (b.turn ?? 0) &&
      near(a.rect.x0, b.rect.x0) && near(a.rect.y0, b.rect.y0) && near(a.rect.x1, b.rect.x1) && near(a.rect.y1, b.rect.y1)
    )
  }

  /** Both frames were captured from clips at places ProMatch can go back to (UXP build, captured by 0.4.103 or later). */
  private canRecapture(): boolean {
    return host.platform === 'uxp' && ROLES.every((role) => this.frames[role]?.clip?.at !== undefined)
  }

  /**
   * Both frames again where they were captured, points kept, and the match
   * made from them: for frames captured under another colour setup than the
   * sequence has now. False when either couldn't be (the Log says why).
   */
  private async recaptureFrames(): Promise<boolean> {
    if (this.recapturing) return false
    this.recapturing = true
    try {
      // The target first: with ProMatch on it, its capture brings the effect's
      // report, and the source is then tagged with the setup as it is now.
      for (const role of ['target', 'source'] as const) if (!(await this.capture(role, true))) return false
      // The match from the new frames, not the one the next tick would bring.
      if (this.updateTimer) {
        clearTimeout(this.updateTimer)
        this.updateTimer = null
      }
      this.update()
      return true
    } finally {
      this.recapturing = false
    }
  }

  /** The Recapture button: recaptureFrames, then Apply. Apply does this by itself when it can; the button is for when that failed. */
  private async recapture(): Promise<void> {
    if (await this.recaptureFrames()) await this.apply({ note: '' })
  }

  /**
   * The frame at the playhead as `role`'s. `again`: the frame it has now,
   * where it was captured, instead. Says whether it got one.
   */
  private async capture(role: Role, again = false): Promise<boolean> {
    try {
      const prev = this.frames[role]
      const from = prev?.clip
      const where = again && from && from.at !== undefined ? { at: from.at, track: from.track, name: from.name, sequence: (prev!.colour as { sequence?: string } | null)?.sequence } : undefined
      if (again && !where) throw new Error(`ProMatch doesn't know where the ${role} was captured, so capture it by hand.`)
      const base = files.join(files.capturesDir(), `${role}-${Date.now()}`)
      log(again ? `Capturing the ${role} again (${prev!.label})…` : `Capturing ${role} frame…`)
      const since = Date.now()
      const info = await host.captureFrame(base, where)
      // The colour setup it was captured under: Apply checks it hasn't changed since.
      let colour = await this.sequenceColour().catch(() => null)
      // A clip that carries ProMatch rendered for this capture, so its effect
      // (build 24+) has just reported the setup as Premiere has it now.
      if (colour && info.clip?.link && host.platform === 'uxp') {
        const rec = await this.liveRecord(info.clip.link, since, 300)
        if (rec) {
          const was = colour
          colour = withLive(colour, rec)
          if (colour.live) this.liveSeen = { sequence: colour.sequence, record: rec }
          if (colour.live && setupKey(colour) !== setupKey(was))
            log(`Premiere reports ${colour.sequence} as ${setupName(colour)}${colour.saved ? `; the saved project says ${setupName(colour.saved)}, so it hasn't been saved since that changed` : ''}. This frame is taken as captured in ${setupName(colour)}.`)
        }
      }
      if (colour?.readError && !colour.live)
        log(`Could not read the saved project (${colour.readError}), so this frame is taken as captured in Rec. 709, and what ProMatch reads from the file about its clip (its colour space, its LUTs) is missing.`, 'warn')
      void this.refreshProjectGamma()
      const file = await files.waitForFile([`${base}.png`, base])
      // Just the clip: the bars around a clip fitted whole show the tracks below.
      const whole = info.clip?.whole
      if (whole) await cropCapture(file, whole.rect, info.width, info.height, whole.turn === 90)
      const who = info.clip ? info.clip.name : info.sequence
      const label = `${who} @ ${info.timecode}${info.clip?.multicam ? ' (multicam)' : ''}`
      // The same frame again (after a change in Premiere: the colour setup, a
      // grade) is the same match, with its points where they were.
      const same = !!prev && this.sameShot(prev, label, info.clip)
      const match = this.matchId
      await this.loadImage(role, await files.readDataUrl(file), label, file, colour, info.clip)
      if (same) {
        this.matchId = match
        this.scheduleSave()
        if (this.pairs.length) log(`The same ${role} frame as before: kept the ${this.pairs.length} point(s) on it.`)
      }
      // A new frame shows other things in other places: the old points don't belong on it.
      else this.clearPoints(` for the new ${role} frame`)
      // A new target may be a new clip or setup: measure afresh on the next Apply.
      if (role === 'target') this.recalibrate = true
      if (role === 'target' && info.clip) this.autoName(info.clip.name)
      log(`${role}: ${label}${this.leftOut(info.clip)}`)
      if (info.clip?.keyedMatch)
        log(`${info.clip.name}'s ProMatch Amount is keyframed, so ProMatch didn't switch it off (that would change the keyframes): this capture includes its match. Remove the Amount keyframes, or capture where it's at 0%.`, 'warn')
      return true
    } catch (e) {
      log(`Capture failed: ${(e as Error).message}`, 'error')
      return false
    }
  }

  /**
   * Start over: no frames or points, every setting at its default, and the
   * next Apply makes a new effect. Clips already matched keep their effect,
   * whose Edit LUT brings that match back. The LUT size is kept.
   */
  private newMatch(): void {
    this.opts = { ...DEFAULT_OPTIONS }
    this.radiusScale = 0
    this.lutName = 'ProMatch'
    this.lutNameAuto = true
    ;($('#lut-name') as HTMLInputElement).value = this.lutName
    this.matchId = null
    this.lastExport = null
    this.recalibrate = true
    this.pairs = []
    this.nextId = 1
    this.pendingId = null
    this.selectedId = null
    this.undoStack = []
    this.redoStack = []
    this.frames = { source: null, target: null }
    this.areas = null
    this.previewData = null
    for (const role of ROLES) {
      this.previewLut[role] = null
      this.detail[role] = null
      this.views[role].setImage(null)
      const el = this.frameEl(role)
      el.classList.remove('loaded')
      $('[data-meta]', el).textContent = this.metaDefault[role]
      $('[data-meta]', el).title = ''
      $('[data-empty]', el).hidden = false
    }
    $('#export-result').hidden = true
    this.scopes.setQualifier(null)
    this.setViewMode('matched')
    this.syncControls()
    this.applyLayout()
    log('New match: frames, points and settings cleared.')
    this.update()
  }

  /** What a capture left out to show the camera alone, for its log line. */
  private leftOut(clip: host.CaptureClip | null): string {
    if (!clip?.raw) return ''
    const parts: string[] = []
    if (clip.whole?.reframed) parts.push(`the whole ${clip.whole.width}×${clip.whole.height} frame, fitted${clip.whole.turn === 90 ? ' turned on its side (more of its pixels fit)' : ''} for the capture`)
    if (clip.keyframed) parts.push('Motion is keyframed, so as framed')
    if (clip.fitError) parts.push(`as framed (couldn't fit the whole clip: ${clip.fitError})`)
    if (clip.hidden?.length) parts.push(`without ${clip.hidden.map((t) => `V${t}`).join(', ')} above it`)
    if (clip.shown) parts.push(`V${clip.track} shown for it`)
    if (clip.bypassed) parts.push(`its ProMatch off`)
    if (clip.keyedMatch) parts.push(`its ProMatch left on, as its Amount is keyframed`)
    return parts.length ? ` (${parts.join('; ')})` : ''
  }

  async openFile(role: Role, f: File): Promise<void> {
    let path: string | null = null
    if (files.available) {
      // Keep a copy so the session can be restored after a panel reload.
      const ext = (f.name.match(/\.[a-z0-9]+$/i)?.[0] ?? '.png').toLowerCase()
      path = files.join(files.capturesDir(), `${role}-${Date.now()}${ext}`)
      await files.writeBytes(path, await f.arrayBuffer())
    }
    await this.loadImage(role, URL.createObjectURL(f), f.name, path)
    this.clearPoints(` for the new ${role} frame`)
    if (role === 'target') this.autoName(f.name.replace(/\.[^.]+$/, ''))
  }

  private autoName(targetName: string): void {
    if (!this.lutNameAuto) return
    this.lutName = `ProMatch - ${targetName}`
    ;($('#lut-name') as HTMLInputElement).value = this.lutName
  }

  /**
   * Narrow panels scroll, so frames get an explicit share of the window
   * height (the viewer is pinned, and the controls need the rest). Wide
   * panels ignore this: CSS gives the frames the viewer column's full height.
   */
  private applyLayout(): void {
    const frames = $('.frames')
    const share = this.show === 'both' ? 0.25 : 0.5
    frames.style.setProperty('--frame-h', `${Math.max(140, Math.round(window.innerHeight * share))}px`)
    frames.dataset.arrange = window.innerWidth >= 900 && this.show === 'both' ? this.bestArrangement(frames) : ''
    for (const role of ROLES) this.views[role].layout()
  }

  /**
   * Wide layout with both frames: side by side or stacked, whichever gives
   * the bigger pictures in the space the viewer column has. A short, wide
   * panel wants side by side; a tall one wants them stacked.
   */
  private bestArrangement(frames: HTMLElement): 'side' | 'stack' {
    const f = this.frames.source ?? this.frames.target
    const aspect = f ? f.width / f.height : 16 / 9
    const el = this.frameEl('source')
    const wrap = $('.canvas-wrap', el)
    // Space a frame's own chrome (header, padding, border) takes around the canvas.
    const cw = el.offsetWidth - wrap.clientWidth
    const ch = el.offsetHeight - wrap.clientHeight
    const gap = 8
    const W = frames.clientWidth
    const H = frames.clientHeight
    const side = Math.min((W - gap) / 2 - cw, (H - ch) * aspect)
    const stack = Math.min(W - cw, ((H - gap) / 2 - ch) * aspect)
    return stack > side ? 'stack' : 'side'
  }

  private setShow(show: ShowMode): void {
    this.show = show
    $('.frames').dataset.show = show
    for (const b of document.querySelectorAll<HTMLButtonElement>('#show-mode button')) {
      b.setAttribute('aria-pressed', String(b.dataset.show === show))
    }
    this.applyLayout()
  }

  private setMarkersVisible(on: boolean): void {
    this.markersVisible = on
    $('#toggle-markers').setAttribute('aria-pressed', String(on))
    for (const role of ROLES) this.views[role].setMarkersVisible(on)
  }

  private selectTab(tab: string): void {
    for (const b of document.querySelectorAll<HTMLButtonElement>('.tabs [role="tab"]')) {
      b.setAttribute('aria-selected', String(b.dataset.tab === tab))
    }
    for (const panel of document.querySelectorAll<HTMLElement>('.tab-panel')) panel.hidden = panel.dataset.panel !== tab
  }

  /**
   * Replace any previous Auto pairs with fresh suggestions; hand-placed
   * pairs are kept.
   *
   * First choice is geometric (geo-auto.ts): feature matching finds the same
   * physical spots in both frames, so every pair can be checked by eye. On a
   * real interview it scored ΔE 2.85 alone vs 4.35 for the colour method
   * (spikes/SPIKES.md). Faces add skin pairs from the face mesh (faces.ts);
   * if the face models fail, Auto carries on without them. Plain scenes with
   * too little texture to match, or an OpenCV load failure, fall back to the
   * colour method (auto.ts).
   */
  private async runAuto(): Promise<void> {
    const src = this.frames.source
    const tgt = this.frames.target
    if (!src || !tgt) {
      log('Auto needs both frames: capture the source and the target first.', 'warn')
      return
    }
    const btn = $('#auto-points') as HTMLButtonElement
    btn.classList.add('busy')
    btn.disabled = true
    // Let the busy state paint before the (sub-second) work blocks the thread.
    await new Promise((r) => setTimeout(r, 30))
    try {
      const t0 = performance.now()
      let sug: Array<{ source: Pt; target: Pt }> = []
      let how = ''
      try {
        const cv = await loadOpenCv()
        const matches = matchFeatures(cv, src.pixels, tgt.pixels)
        let faces: { source: FaceMesh[]; target: FaceMesh[] } | undefined
        try {
          const models = await loadFaces(cv)
          const meshes = (img: RgbaImage) => detectFaces(cv, models, img).slice(0, 4).map((f) => faceMesh(cv, models, img, f))
          faces = { source: meshes(src.pixels), target: meshes(tgt.pixels) }
        } catch (e) {
          log(`Auto: face models unavailable (${(e as Error).message}); no skin pairs from faces.`, 'warn')
        }
        const geo = suggestFromMatches(matches, src.pixels, tgt.pixels, undefined, faces)
        const skin = geo.suggestions.filter((g) => g.plane < 0).length
        how = `matched ${matches.length} features into ${geo.planes.length} area(s)${geo.faces ? `, ${skin} on ${geo.faces === 1 ? 'the face' : `${geo.faces} faces`}` : ''}`
        if (geo.suggestions.length >= 3) sug = geo.suggestions
        else log(`Auto: only ${geo.suggestions.length} pair(s) from feature matching (${how}); using colour matching instead.`, 'warn')
      } catch (e) {
        log(`Auto: feature matching unavailable (${(e as Error).message}); using colour matching instead.`, 'warn')
      }
      if (!sug.length) {
        src.analysis ??= analyse(src.pixels)
        tgt.analysis ??= analyse(tgt.pixels)
        sug = suggestPairs(src.analysis, tgt.analysis)
        how = 'by colour (pairs may be on different objects)'
      }
      this.remember()
      this.pairs = this.pairs.filter((p) => !p.auto)
      for (const g of sug) this.pairs.push({ id: this.nextId++, source: g.source, target: g.target, auto: true })
      this.pendingId = null
      this.selectTab('points')
      log(`Auto suggested ${sug.length} pair(s) ${how}, in ${Math.round(performance.now() - t0)} ms.`)
      if (!sug.length) log('Auto found nothing the two frames clearly share. Place points by hand.', 'warn')
      this.update()
    } catch (e) {
      log(`Auto failed: ${(e as Error).message}`, 'error')
    } finally {
      btn.classList.remove('busy')
      btn.disabled = false
    }
  }

  private setScopes(on: boolean): void {
    this.scopesOn = on
    $('#scopes').hidden = !on
    $('#toggle-scopes').setAttribute('aria-pressed', String(on))
    this.applyLayout()
    this.renderScopes()
    // The range lives on the scopes: closing them shows the full picture again.
    this.applyIsolation()
  }

  private renderRangeBar(): void {
    const active = isActive(this.qualifier)
    $('#scope-range').classList.toggle('active', active)
    $('#scope-range-text').textContent = active ? describeQualifier(this.qualifier!) : 'Drag on a scope to isolate a range'
    ;($('#scope-range-clear') as HTMLButtonElement).hidden = !active
  }

  /** At most one Color/Gray rebuild per animation frame while a range is dragged. */
  private scheduleIsolation(): void {
    if (this.isolationPending) return
    this.isolationPending = true
    requestAnimationFrame(() => {
      this.isolationPending = false
      this.applyIsolation()
    })
  }

  /**
   * Color/Gray both frames for the picked range: each frame qualified on its
   * own pixels as displayed (source; target as shot and matched), so a good
   * match lights up the same parts of the picture in both.
   */
  private applyIsolation(): void {
    const src = this.frames.source
    const tgt = this.frames.target
    const q = this.qualifier
    if (!this.scopesOn || !isActive(q) || !src || !tgt || !this.previewData) {
      for (const role of ROLES) this.views[role].setIsolation(null, null)
      if (this.scopes.shares) this.renderScopes()
      return
    }
    const iso = (img: ImageData, canvas: HTMLCanvasElement): HTMLCanvasElement => {
      const pl = this.planesOf(img)
      if (canvas.width !== img.width || canvas.height !== img.height) {
        canvas.width = img.width
        canvas.height = img.height
      }
      const out = new ImageData(img.width, img.height)
      isolate(img.data, pl, q, out.data)
      canvas.getContext('2d')!.putImageData(out, 0, 0)
      return canvas
    }
    this.views.source.setIsolation(iso(src.small, this.isoCanvases.source), null)
    this.views.target.setIsolation(iso(tgt.small, this.isoCanvases.targetBase), iso(this.previewData, this.isoCanvases.targetMatched))
    // The "In range" shares follow the scope area; recompute them with the scopes.
    this.renderScopes()
  }

  /** Luma/hue/saturation planes of an image, computed once per image. */
  private planesOf(img: ImageData): QualifierPlanes {
    let pl = this.planes.get(img)
    if (!pl) {
      pl = qualifierPlanes(img)
      this.planes.set(img, pl)
    }
    return pl
  }

  /**
   * Source vs MATCHED target on the scopes, over the chosen area, plus the
   * target as shot when "Original" is on. Deliberately independent of the
   * image's Before / Split / After view, so the key always describes what is
   * drawn.
   */
  private renderScopes(): void {
    if (!this.scopesOn) return
    const src = this.frames.source
    const tgt = this.frames.target
    if (!src || !tgt) {
      this.scopes.clear('Capture both frames to compare them.')
      return
    }
    // The matched preview is rebuilt on every update; it can lag a frame
    // behind a freshly loaded target, in which case wait for the next one.
    const tPx = this.previewData
    if (!tPx || tPx.width !== tgt.small.width || tPx.height !== tgt.small.height) {
      this.scopes.clear('Preparing the matched target…')
      return
    }
    const oPx = tgt.small
    const sPx = src.small
    const ks = sPx.width / src.width
    const kt = tPx.width / tgt.width
    let sKeep: ((x: number, y: number) => boolean) | undefined
    let tKeep: ((x: number, y: number) => boolean) | undefined
    let note = ''
    if (this.scopeArea === 'matched') {
      const areas = this.matchedAreas(src, tgt)
      if (areas === 'pending') {
        this.scopes.clear('Finding matched areas…')
        return
      }
      if (!areas) note = 'No matched areas found — whole frame shown.'
      else {
        const sh = areas.source.map((h) => h.map(([x, y]) => [x * ks, y * ks] as [number, number]))
        const th = areas.target.map((h) => h.map(([x, y]) => [x * kt, y * kt] as [number, number]))
        sKeep = (x, y) => sh.some((h) => insidePolygon(h, x, y))
        tKeep = (x, y) => th.some((h) => insidePolygon(h, x, y))
      }
    } else if (this.scopeArea === 'point') {
      const p = this.pairs.find((q) => q.id === this.selectedId && q.source && q.target) ?? this.pairs.find((q) => q.source && q.target)
      if (!p) {
        this.scopes.clear('Select a point to scope just its circles.')
        return
      }
      const disc = (pt: Pt, r: number, k: number) => {
        const cx = pt.x * k
        const cy = pt.y * k
        const rr = Math.max(4, r * k)
        return (x: number, y: number) => (x - cx) ** 2 + (y - cy) ** 2 <= rr * rr
      }
      sKeep = disc(p.source!, this.radiusOf('source', p.source!), ks)
      tKeep = disc(p.target!, this.radiusOf('target', p.target!), kt)
    }
    // Small areas: sample every pixel; whole frames: ~60k of them.
    const sStep = this.scopeArea === 'point' ? 1 : strideFor(sPx.width, sPx.height)
    const tStep = this.scopeArea === 'point' ? 1 : strideFor(tPx.width, tPx.height)
    const si = pixelIndices(sPx.width, sPx.height, sStep, sKeep)
    // Same pixels for matched and original: the preview is the original, matched.
    const ti = pixelIndices(tPx.width, tPx.height, tStep, tKeep)
    if (!si.length || !ti.length) {
      this.scopes.clear('Nothing to show for this area.')
      return
    }
    // Share of the SCOPED area inside the picked range: whole frames framed
    // differently (close-up vs wide) would differ for framing reasons alone.
    if (isActive(this.qualifier)) {
      const q = this.qualifier
      const share = (img: ImageData, idx: number[]) => {
        const pl = this.planesOf(img)
        let n = 0
        for (const i of idx) {
          const p = i >> 2
          if (inQualifier(q, pl.y[p], pl.hue[p], pl.sat[p])) n++
        }
        return n / idx.length
      }
      this.scopes.shares = { source: share(sPx, si), matched: share(tPx, ti), original: share(oPx, ti) }
    } else this.scopes.shares = null
    const layer = (img: ImageData, idx: number[]): ScopeLayer => ({ px: img.data, width: img.width, planes: this.planesOf(img), idx })
    this.scopes.render(layer(sPx, si), layer(tPx, ti), this.scopeOriginal ? layer(oPx, ti) : null)
    if (note) $('#scope-readout').insertAdjacentHTML('beforeend', `<p class="scope-empty">${note}</p>`)
  }

  /**
   * Hulls of the planes feature matching finds in both frames (face,
   * picture, shirt…). Computed once per frame pair, on first use; until then
   * returns 'pending' and re-renders the scopes when done.
   */
  private matchedAreas(src: Frame, tgt: Frame): MatchedAreas | 'pending' | null {
    const key = `${src.label}|${src.width}|${tgt.label}|${tgt.width}`
    if (this.areas && this.areas !== 'pending' && this.areas !== 'failed' && this.areas.key === key) return this.areas
    if (this.areas === 'pending') return 'pending'
    if (this.areas === 'failed') return null
    this.areas = 'pending'
    ;(async () => {
      try {
        await new Promise((r) => setTimeout(r, 20)) // let "Finding…" paint
        const cv = await loadOpenCv()
        const planes = findPlanes(matchFeatures(cv, src.pixels, tgt.pixels), 0.004 * tgt.width)
        this.areas = planes.length
          ? {
              key,
              source: planes.map((pl) => convexHull(pl.members.map((m) => m.a))),
              target: planes.map((pl) => convexHull(pl.members.map((m) => m.b))),
            }
          : 'failed'
        if (!planes.length) log('Scopes: no matched areas found between the frames.', 'warn')
      } catch (e) {
        this.areas = 'failed'
        log(`Scopes: matched areas unavailable (${(e as Error).message}).`, 'warn')
      }
      this.renderScopes()
    })()
    return 'pending'
  }

  /** Re-read the project's Viewer Gamma (cheap unless the .prproj was saved since). */
  private async refreshProjectGamma(): Promise<void> {
    if (!host.available || !files.available) return
    let g: number | null = null
    try {
      const path = (await host.projectInfo()).path
      if (path) g = await files.projectViewerGamma(path)
    } catch (e) {
      log(`Could not read the project's Viewer Gamma (${(e as Error).message}).`, 'warn')
    }
    // Live from Premiere; else its prefs file (written on quit); else its default, on.
    let cm: boolean | null = await host.displayColourManagement().catch(() => null)
    if (cm === null) {
      try {
        cm = await files.premiereDisplayColourManagement(this.premiere)
      } catch {
        cm = null
      }
    }
    if (g !== this.projectGamma || cm !== this.displayCm) {
      this.projectGamma = g
      this.displayCm = cm
      if (cm === false) log('Display Color Management is off in Premiere: the frames are shown as they are, as the Program Monitor shows them.')
      else if (this.gammaChoice === 'auto') {
        const how = `Display Color Management ${cm === null ? 'taken as on' : 'on'}`
        log(
          g
            ? `Viewer Gamma ${g} (project as last saved), ${how}: the frames are shown as the Program Monitor shows them.`
            : `The project's Viewer Gamma is unknown: frames are shown at ${PANEL_GAMMA}. Pick one in the bar if the Program Monitor looks different.`,
        )
      }
    }
    this.applyViewerGamma()
  }

  /**
   * Show the frames as the Program Monitor does. With Display Color
   * Management on, Premiere shows a Rec.709 value v as the light v^g (Viewer
   * Gamma g) through the display's ICC profile; the panel's pixels are shown
   * as sRGB, so the panel draws sRGB⁻¹(v^g). Measured on Windows with an sRGB
   * display profile: within a level of the Program Monitor's pixels, where
   * v^(g/2.2) left the shadows up to 6/255 light. With it off, Premiere sends
   * v to the screen untouched (measured: within 0.3 of a level), so the
   * frames are drawn as they are. Display only: scopes, readouts and the
   * match use the real values.
   */
  private applyViewerGamma(): void {
    const auto = this.gammaChoice === 'auto'
    const g = auto ? (this.projectGamma ?? PANEL_GAMMA) : (this.gammaChoice as number)
    const table = viewerCurve(g, this.displayCm !== false)
    // Chromium turns the table into 8-bit by truncating, half a level dark on
    // average (measured: -0.49); half a level up makes that rounding (0.00).
    const values = table.map((v) => Math.min(1, v + 0.5 / 255).toFixed(5)).join(' ')
    for (const f of document.querySelectorAll('#viewer-gamma-filter feComponentTransfer > *')) {
      f.setAttribute('type', 'table')
      f.setAttribute('tableValues', values)
    }
    const identity = table.every((v, i) => Math.abs(v - i / (table.length - 1)) < 0.5 / 255)
    const filter = identity ? 'none' : 'url(#viewer-gamma-filter)'
    document.documentElement.style.setProperty('--viewer-filter', filter)
    for (const role of ROLES) this.views[role].setDisplayFilter(filter)
    const sel = $('#viewer-gamma') as HTMLSelectElement
    sel.options[0].textContent = this.projectGamma ? `γ Auto · ${this.projectGamma}` : 'γ Auto'
  }

  private setViewMode(mode: ViewMode): void {
    this.views.target.mode = mode
    for (const b of document.querySelectorAll<HTMLButtonElement>('#view-mode button')) {
      b.setAttribute('aria-pressed', String(b.dataset.mode === mode))
    }
    this.views.target.render()
  }

  // -------------------------------------------------------------- points

  private onPick(role: Role, x: number, y: number, drawnR?: number): void {
    this.remember()
    const other: Role = role === 'source' ? 'target' : 'source'
    // A drawn point keeps its size; stored before the slider's scaling.
    const pt: Pt = drawnR === undefined ? { x, y } : { x, y, r: drawnR / this.sizeFactor }
    const pending = this.pairs.find((p) => p.id === this.pendingId)
    if (pending) {
      pending[role] = pt
      // A second click on the same side re-places the half-made point;
      // a click on the other side completes it.
      if (pending[other]) this.pendingId = null
      this.selectedId = pending.id
    } else {
      const p: Pair = { id: this.nextId++, source: null, target: null }
      p[role] = pt
      this.pairs.push(p)
      this.pendingId = p.id
      this.selectedId = p.id
      // If the other frame is identical framing (same camera re-captured), the
      // user still has to click it — we never guess correspondences.
    }
    this.scheduleUpdate()
  }

  /** Call before changing `pairs`. Starting a new branch drops the redo history. */
  private remember(): void {
    this.undoStack.push(JSON.parse(JSON.stringify(this.pairs)))
    if (this.undoStack.length > 100) this.undoStack.shift()
    this.redoStack = []
    this.dragUndo = null
  }

  private undo(): void {
    const prev = this.undoStack.pop()
    if (!prev) return
    this.redoStack.push(JSON.parse(JSON.stringify(this.pairs)))
    this.restorePairs(prev)
  }

  private redo(): void {
    const next = this.redoStack.pop()
    if (!next) return
    this.undoStack.push(JSON.parse(JSON.stringify(this.pairs)))
    this.restorePairs(next)
  }

  private restorePairs(pairs: Pair[]): void {
    this.pairs = pairs
    this.dragUndo = null
    if (!pairs.some((p) => p.id === this.pendingId)) this.pendingId = null
    if (!pairs.some((p) => p.id === this.selectedId)) this.selectedId = null
    // A pair that is half-made after undo is the one being placed.
    const half = pairs.find((p) => !p.source || !p.target)
    if (half) this.pendingId = half.id
    this.scheduleUpdate()
  }

  private removePair(id: number): void {
    this.remember()
    this.pairs = this.pairs.filter((p) => p.id !== id)
    if (this.pendingId === id) this.pendingId = null
    if (this.selectedId === id) this.selectedId = null
    this.scheduleUpdate()
  }

  private colourFor(id: number): string {
    const i = this.pairs.findIndex((p) => p.id === id)
    return MARKER_COLOURS[(i < 0 ? 0 : i) % MARKER_COLOURS.length]
  }

  // -------------------------------------------------------------- match

  private scheduleUpdate(): void {
    if (this.updateTimer) clearTimeout(this.updateTimer)
    this.updateTimer = setTimeout(() => {
      this.updateTimer = null
      this.update()
    }, 30)
  }

  private update(): void {
    const src = this.frames.source
    const tgt = this.frames.target
    this.inputs.clear()
    if (src && tgt) {
      for (const p of this.pairs) {
        if (!p.source || !p.target) continue
        this.inputs.set(p.id, {
          source: sampleDisc(src.pixels, p.source.x, p.source.y, this.radiusOf('source', p.source)),
          target: sampleDisc(tgt.pixels, p.target.x, p.target.y, this.radiusOf('target', p.target)),
        })
      }
    }
    const on = this.pairs.filter((p) => !p.off && this.inputs.has(p.id)).map((p) => p.id)
    const off = this.pairs.filter((p) => p.off && this.inputs.has(p.id)).map((p) => p.id)
    const inputs = on.map((id) => this.inputs.get(id)!)
    try {
      this.model = fitMatch(inputs, this.opts)
    } catch (e) {
      log(`Fit failed: ${(e as Error).message}`, 'error')
      this.model = identityModel()
    }
    this.reports.clear()
    let tested: number[] | null = null
    try {
      tested = crossValidate(inputs, this.opts)
    } catch {
      tested = null
    }
    const disagree = new Set(tested ? disagreeing(inputs, this.opts).map((i) => on[i]) : [])
    reportPairs(this.model, inputs).forEach((r, i) =>
      this.reports.set(on[i], { ...r, tested: tested ? tested[i] : null, disagrees: disagree.has(on[i]) }),
    )
    // Switched-off pairs are scored against a fit they took no part in —
    // exactly the "how good is the match there without it?" comparison.
    reportPairs({ ...this.model, ignored: [] }, off.map((id) => this.inputs.get(id)!)).forEach((r, i) =>
      this.reports.set(off[i], { ...r, used: false, reason: 'off', tested: r.after, disagrees: false }),
    )

    if (tgt) this.renderPreview(tgt)
    this.renderMarkers()
    this.renderPoints()
    this.renderSummary()
    this.renderHint()
    this.renderProgress()
    this.renderScopes()
    this.applyIsolation()
    this.scheduleSave()
  }

  /** Build the full-resolution After for `role` once the view is zoomed in far enough to need it (see viewScale). */
  private scheduleDetail(role: Role): void {
    const t = this.detailTimer[role]
    if (t) clearTimeout(t)
    this.detailTimer[role] = null
    const f = this.frames[role]
    const lut = this.previewLut[role]
    if (!f || !lut || this.detail[role]?.lut === lut) return
    // How big one pixel of the small copy shows on screen.
    if (this.viewScale[role] * (f.width / f.small.width) <= 1.25) return
    this.detailTimer[role] = setTimeout(() => void this.buildDetail(role, f, lut), 250)
  }

  private async buildDetail(role: Role, f: Frame, lut: Lut3D): Promise<void> {
    this.detailTimer[role] = null
    const stale = () => this.previewLut[role] !== lut || this.frames[role] !== f
    const px = new Uint8ClampedArray(f.pixels.data)
    const stride = f.width * 4
    // In slices, so the panel stays responsive; a newer preview cancels it.
    for (let y = 0; y < f.height; y += 240) {
      if (stale()) return
      applyLutToPixels(lut, px.subarray(y * stride, Math.min(f.height, y + 240) * stride))
      await new Promise((r) => setTimeout(r, 0))
    }
    if (stale()) return
    let canvas = this.detailCanvas[role]
    if (!canvas || canvas.width !== f.width || canvas.height !== f.height) canvas = this.detailCanvas[role] = canvasOf(f.width, f.height)
    canvas.getContext('2d')!.putImageData(new ImageData(px, f.width, f.height), 0, 0)
    this.detail[role] = { lut, canvas }
    this.views[role].setOverlay(canvas)
  }

  private renderPreview(tgt: Frame): void {
    const lut = bakeLut(PREVIEW_LUT_SIZE, (c) => applyModel(this.model, c))
    this.previewLut.target = lut
    this.detail.target = null
    const img = new ImageData(new Uint8ClampedArray(tgt.small.data), tgt.small.width, tgt.small.height)
    applyLutToPixels(lut, img.data)
    this.previewData = img
    if (this.preview.width !== img.width || this.preview.height !== img.height) {
      this.preview = canvasOf(img.width, img.height)
    }
    this.preview.getContext('2d', { willReadFrequently: true })!.putImageData(img, 0, 0)
    this.views.target.setOverlay(this.preview)
    this.scheduleDetail('target')
  }

  // -------------------------------------------------------------- render

  private renderMarkers(): void {
    for (const role of ROLES) {
      const markers: Marker[] = []
      this.pairs.forEach((p, i) => {
        const pt = p[role]
        if (!pt) return
        const r = this.reports.get(p.id)
        markers.push({
          id: p.id,
          label: String(i + 1),
          x: pt.x,
          y: pt.y,
          r: this.radiusOf(role, pt),
          colour: this.colourFor(p.id),
          selected: p.id === this.selectedId,
          pending: p.id === this.pendingId,
          ignored: !!r && !r.used,
          auto: !!p.auto,
          off: !!p.off,
        })
      })
      this.views[role].setMarkers(markers)
    }
  }

  private renderPoints(): void {
    const list = $('#points')
    list.innerHTML = ''
    const complete = this.pairs.filter((p) => p.source && p.target).length
    const reps = [...this.reports.values()]
    const nOff = this.pairs.filter((p) => p.off).length
    const nIgnored = reps.filter((r) => !r.used && r.reason !== 'off').length
    const nCheck = reps.filter((r) => r.disagrees).length
    $('#point-count').innerHTML = this.pairs.length
      ? `${complete} pair${complete === 1 ? '' : 's'}` +
        (nOff ? ` · ${nOff} off` : '') +
        (nIgnored ? ` · ${nIgnored} ignored` : '') +
        (nCheck ? ` · <span class="tc-warn">${nCheck} to check</span>` : '')
      : ''
    $('#points-head').hidden = !this.reports.size
    ;($('#clear-points') as HTMLButtonElement).hidden = !this.pairs.length
    ;($('#clear-auto') as HTMLButtonElement).hidden = !this.pairs.some((p) => p.auto)
    ;($('#undo') as HTMLButtonElement).disabled = !this.undoStack.length
    ;($('#redo') as HTMLButtonElement).disabled = !this.redoStack.length
    if (!this.pairs.length) {
      list.innerHTML = '<li class="points-empty">No points yet. Click the same thing in both frames to add one.</li>'
      return
    }
    const rgb = (c: number[]) => c.map((v) => Math.round(v * 255)).join(', ')
    const sw = (c: Vec3, label: string) => `<span class="sw" style="background:${toHex(c)}" title="${label}: ${rgb(c)}"></span>`
    this.pairs.forEach((p, i) => {
      const li = document.createElement('li')
      li.className = 'point'
      if (p.id === this.selectedId) li.classList.add('selected')
      const r = this.reports.get(p.id)
      const inp = this.inputs.get(p.id)
      const who = p.auto ? 'Suggested by Auto' : 'Placed by hand'
      const dotTip = p.off ? `${who}. Off: left out of the match. Click to switch it back on.` : `${who}. Click to switch it off and compare the match without it.`
      const dot = `<button class="dot${p.auto ? ' auto' : ''}${p.off ? ' off' : ''}" style="--c:${this.colourFor(p.id)}" title="${dotTip}" aria-pressed="${!p.off}">${i + 1}</button>`
      let body: string
      if (!p.source || !p.target) {
        body = `<span class="wait">Now click the same spot on the ${p.source ? 'target' : 'source'}…</span>`
      } else if (!r || !inp) {
        body = '<span class="wait">Load both frames</span>'
      } else {
        if (r?.disagrees) li.classList.add('suspect')
        if (p.off) li.classList.add('off')
        else if (!r.used) li.classList.add('ignored')
        body =
          sw(inp.source.rgb, 'Source') +
          sw(inp.target.rgb, 'Target') +
          sw(r.matched, 'Target after match') +
          (r.used
            ? this.errorCell(r)
            : p.off
              ? `<span class="de" title="Off: not used in the match. This is how close the match gets here without it.">off · ${r.before.toFixed(1)} → <span class="pill muted">${r.after.toFixed(1)}</span></span>`
              : `<span class="de ignored" title="This pair is left out of the fit">Ignored: ${escapeHtml(r.reason ?? '')}</span>`)
      }
      li.innerHTML = `${dot}${body}<button class="x" title="Delete point (Del)">✕</button>`
      li.addEventListener('click', (e) => {
        if ((e.target as HTMLElement).classList.contains('x')) {
          this.removePair(p.id)
          return
        }
        if ((e.target as HTMLElement).classList.contains('dot')) {
          this.remember()
          p.off = !p.off
          this.scheduleUpdate()
          return
        }
        this.selectedId = p.id
        this.renderMarkers()
        this.renderPoints()
        if (this.scopeArea === 'point') this.renderScopes()
      })
      list.appendChild(li)
    })
  }

  /** Before → tested error for a pair in the fit, flagged when the others disagree with it. */
  private errorCell(r: RowReport): string {
    const v = r.tested ?? r.after
    const tip = r.disagrees
      ? "The other points disagree with this one: the match can't get close here without it. Check it's the same surface in both frames, in focus in both (a soft background blurs neighbouring colours together), and not in shadow on one side. Click its number to switch it off and compare."
      : r.tested === null
        ? 'Before: how far apart the frames are here. After: the fitted error — add 3+ points to get a tested one.'
        : 'Before: how far apart the frames are here. After: how close the match gets here when fitted WITHOUT this point — an honest test. Under ~2 is hard to see.'
    return (
      `<span class="de" title="${tip}">${r.before.toFixed(1)} → ` +
      `<span class="pill ${r.disagrees ? 'bad' : grade(v)}">${r.disagrees ? '! ' : ''}${v.toFixed(1)}</span></span>`
    )
  }

  private renderSummary(): void {
    const m = this.model
    const el = $('#quality')
    const used = [...this.reports.values()].filter((r) => r.used)
    if (!m.used || !used.length) {
      el.hidden = true
      return
    }
    const before = used.reduce((a, r) => a + r.before, 0) / used.length
    const withTest = used.filter((r) => r.tested !== null)
    const isTested = withTest.length > 0
    const after = isTested ? withTest.reduce((a, r) => a + r.tested!, 0) / withTest.length : used.reduce((a, r) => a + r.after, 0) / used.length
    const st = m.exposureStops + this.opts.exposureOffset
    const g = m.balance
    const chips = [`Exposure ${st >= 0 ? '+' : '−'}${Math.abs(st).toFixed(2)} st`]
    // Always the same chips, so the list below never jumps when a point is toggled.
    chips.push(`Contrast ×${m.contrast.toFixed(2)}`, `R ${g[0].toFixed(2)} · G ${g[1].toFixed(2)} · B ${g[2].toFixed(2)}`)
    el.innerHTML =
      `<div class="q-main" title="${
        isTested
          ? 'Tested error: each point is scored by a match fitted without it, then averaged (Oklab ΔE×100). Over-tuning cannot fake it: bending the match around each point makes this worse. Under ~2 is hard to see.'
          : 'Fitted error over the points. With fewer than 3 points there is nothing to test against, so this is optimistic.'
      }">` +
      `<span class="q-label">${isTested ? 'Tested error' : 'Fitted error'}</span><span class="q-before">${before.toFixed(1)}</span><span class="q-arrow">→</span>` +
      `<span class="q-after ${grade(after)}">${after.toFixed(1)}</span></div>` +
      `<div class="chips">${chips.map((c) => `<span class="chip">${c}</span>`).join('')}` +
      '</div>'
    el.hidden = false
  }

  /** Header steps: done / current / to do. */
  private renderProgress(): void {
    const done: Record<string, boolean> = {
      source: !!this.frames.source,
      target: !!this.frames.target,
      points: this.model.used > 0,
      export: !!this.lastExport,
    }
    let current = false
    for (const li of document.querySelectorAll<HTMLElement>('#progress li')) {
      const d = done[li.dataset.step!]
      li.classList.toggle('done', d)
      li.classList.toggle('current', !d && !current)
      if (!d) current = true
    }
  }

  private renderHint(): void {
    const el = $('#hint')
    const pending = this.pairs.find((p) => p.id === this.pendingId)
    const n = pending ? this.pairs.indexOf(pending) + 1 : 0
    let html: string
    // ProMatch reads clip settings from the saved project: saving before capturing is part of the steps.
    const save = `${files.isMac ? 'Cmd' : 'Ctrl'}+S`
    if (!this.frames.source) html = `<span><b>Step 1.</b> Save the project (${save}), then capture the <b>source</b>: the camera angle you want to match to.</span>`
    else if (this.notSaved()) html = `<span>${this.notSaved()}</span>`
    else if (!this.frames.target) html = `<span><b>Step 2.</b> Capture the <b>target</b>: the angle you want to fix. Changed anything since saving? Save again (${save}) first.</span>`
    else if (this.unconverted()) html = `<span>${this.unconverted()}</span>`
    else if (this.vignetted()) html = `<span>${this.vignetted()}</span>`
    else if (pending && !pending.target) html = `<span>Now click the same spot on the <b>target</b> for point ${n}. <kbd>Esc</kbd> cancels.</span>`
    else if (pending && !pending.source) html = `<span>Now click the same spot on the <b>source</b> for point ${n}. <kbd>Esc</kbd> cancels.</span>`
    else if (!this.pairs.length)
      html = '<span><b>Step 3.</b> Press <b>Auto</b> for a starting set, or click something on the source and then the same thing on the target. Good picks: skin, a neutral wall, a strongly coloured object, dark clothing.</span>'
    else if (this.pairs.every((p) => p.auto))
      html = '<span>Auto pairs are dashed. Check them, delete any that look wrong, then add <b>a few of your own</b>, especially on plain areas Auto can’t reach.</span>'
    else if (!this.lastExport)
      html = '<span>Click to add a point, or drag out to draw a bigger one. Drag a point to move it, drag its edge to resize, right-click or <kbd>Del</kbd> to remove. <kbd>Space</kbd>+drag pans. When <b>After</b> looks right, select the target clip in the Timeline and press <b>Apply</b>.</span>'
    else html = '<span>Applied. Keep refining and press <b>Apply</b> again; the clips using this match update in place.</span>'
    el.innerHTML = html
    el.classList.toggle('warn', !!this.notSaved() || (!!this.frames.source && !!this.frames.target && !!(this.unconverted() || this.vignetted())))
  }

  // -------------------------------------------------------------- output

  private bakedLut(): Lut3D {
    return bakeLut(this.lutSize, (c) => applyModel(this.model, c))
  }

  private cubeText(lut = this.bakedLut()): string {
    const m = this.model
    const comments = [
      'Generated by ProMatch',
      // Read by the effect's Change LUT, so Edit LUT still finds this match.
      ...(this.matchId === null ? [] : [`ProMatch match ${this.matchId}`]),
      `Created ${new Date().toISOString()}`,
      `Source: ${this.frames.source?.label ?? '-'}`,
      `Target: ${this.frames.target?.label ?? '-'}`,
      `Pairs used: ${m.used}${m.ignored.length ? ` (${m.ignored.length} ignored)` : ''}`,
      `Exposure: ${(m.exposureStops + this.opts.exposureOffset).toFixed(3)} stops, contrast ${m.contrast.toFixed(3)}`,
      `Options: ${JSON.stringify(this.opts)}`,
    ]
    return toCube(lut, this.lutName, comments)
  }

  /** The open project's LUT folder (see files.lutDir). */
  private async lutFolder(): Promise<{ dir: string; withProject: boolean }> {
    let projectPath: string | null = null
    if (host.available) {
      try {
        projectPath = (await host.projectInfo()).path
      } catch (e) {
        log(`Could not read the project path: ${(e as Error).message}`, 'warn')
      }
    }
    return await files.lutDir(projectPath)
  }

  /**
   * Calibrations by sequence colour setup (working space and its switches),
   * saved in calibration.json in the data folder: measured once, then reused.
   */
  private async calibrations(): Promise<Record<string, Calibration>> {
    try {
      const p = files.join(files.dataDir(), 'calibration.json')
      return (await files.exists(p)) ? JSON.parse(await files.readText(p)) : {}
    } catch {
      return {}
    }
  }

  /**
   * Measure what Premiere does after the effect in this sequence
   * (calibrate.ts): the effect on the target clips draws the test pattern
   * (the caller has set it, placed as `place`), the Program Monitor frame is
   * captured and read. If that fails and Premiere couldn't say whether the
   * clip has Scale to Frame Size on, the pattern is placed for it being on
   * and read again. The clips keep showing the pattern until the caller applies the
   * real LUT.
   */
  private async calibrate(id: number, geometry: ClipGeometry | null, place: ProbePlacement | undefined): Promise<Calibration> {
    this.patternPlace = place
    try {
      return await this.readPattern(id, place, true)
    } catch (e) {
      let fitted: ProbePlacement | undefined
      try {
        // Only a guess when Premiere couldn't say (QE item not found).
        const unknown = geometry?.scaleToFrame === null || geometry?.scaleToFrame === undefined
        fitted = geometry && place && unknown ? probePlacement(geometry, PROBE_N, true) : undefined
      } catch {
        fitted = undefined
      }
      if (fitted && place && probeText(PROBE_N, fitted) !== probeText(PROBE_N, place)) {
        log(`Test pattern not found (${(e as Error).message.split('.')[0]}); trying again as for a clip with Scale to Frame Size on…`)
        await host.applyMatch(id, probeText(PROBE_N, fitted))
        try {
          const cal = await this.readPattern(id, fitted, false)
          this.patternPlace = fitted
          return cal
        } catch {
          // Report the first: it's the likelier setup.
        }
      }
      throw new Error((e as Error).message + (await this.effectBuildHint(place)))
    }
  }

  /**
   * Capture the clip showing the pattern, with the tracks above it hidden for
   * the instant (host capturePattern), and read it. `report`: say in the Log
   * what was hidden (once per calibration).
   */
  private async readPattern(id: number, place: ProbePlacement | undefined, report: boolean): Promise<Calibration> {
    const base = files.join(files.capturesDir(), `calibration-${Date.now()}`)
    const info = await host.capturePattern(base, id)
    const file = await files.waitForFile([`${base}.png`, base])
    const clip = info.clip
    if (report && clip?.pattern) {
      const parts: string[] = []
      if (clip.hidden?.length) parts.push(`${clip.hidden.map((t) => `V${t}`).join(', ')} above it hidden`)
      if (clip.shown) parts.push(`V${clip.track} shown for it`)
      if (parts.length) log(`  Pattern captured from ${clip.name} (V${clip.track}), ${parts.join(', ')} for the instant.`)
    }
    try {
      if (clip && clip.pattern === false) {
        throw new Error(`the playhead is over ${clip.name} (V${clip.track}), which doesn't have this match. Put the playhead over the target clip`)
      }
      return readProbe(await decodeImage(await files.readDataUrl(file)), PROBE_N, place)
    } finally {
      void files.remove(file)
    }
  }

  /**
   * A placed pattern needs effect build 12; an older one draws it over the
   * whole frame and the read fails. Premiere loads the effect at start-up, so
   * after an update it runs the old one until restarted. The effect logs its
   * build when it loads (native ProMatch.cpp GlobalSetup).
   */
  private async effectBuildHint(place: ProbePlacement | undefined): Promise<string> {
    if (!place) return ''
    const build = await this.effectBuild()
    if (build !== null && build < 12) return `. Premiere is running ProMatch effect build ${build}, which can't place the pattern on a reframed clip: restart Premiere to load the updated effect`
    return ''
  }

  /**
   * The active sequence's colour setup: host.sequenceColour (UXP: from the
   * saved project), corrected by what the effect last reported for this
   * sequence if the project hasn't been saved since.
   */
  private async sequenceColour(): Promise<LiveColour> {
    const colour: LiveColour = await host.sequenceColour()
    const seen = this.liveSeen
    if (!seen || seen.sequence !== colour.sequence) return colour
    // Saved since: the file has the setup again, and more of it.
    if (!colour.readError && !colour.stale) {
      const path = (await host.projectInfo().catch(() => ({ path: '' }))).path
      if (path && (await files.mtime(path)) > seen.record.at) {
        this.liveSeen = null
        return colour
      }
    }
    return withLive(colour, seen.record)
  }

  /**
   * The effect's report for `link` (<data>/live/<link>.json, effect build
   * 24+), if it was written since `since`: the clip rendered after that, so
   * it says how the sequence is now. Waits up to `waitMs` for it; null when
   * none comes (an older effect, software-only rendering, or the clip isn't
   * what Premiere is showing).
   */
  private async liveRecord(link: number, since: number, waitMs: number): Promise<LiveRecord | null> {
    const p = files.join(files.dataDir(), 'live', `${link}.json`)
    const until = Date.now() + waitMs
    for (;;) {
      const rec = parseLiveRecord(await files.readText(p).catch(() => ''))
      if (rec && rec.link === link && rec.at >= since - LIVE_SLACK_MS) return rec
      if (Date.now() >= until) return null
      await new Promise((r) => setTimeout(r, 120))
    }
  }

  /**
   * After an Apply put the effect on the clips: `colour` with the effect's
   * report for `link` taken in, and whether that changed the setup; null
   * when no report came. Remembers the report for the captures that follow.
   */
  private async liveCorrection(link: number | undefined, since: number, colour: LiveColour): Promise<{ colour: LiveColour; changed: boolean } | null> {
    if (host.platform !== 'uxp' || !link) return null
    const rec = await this.liveRecord(link, since, this.liveMissed ? 400 : 1500)
    this.liveMissed = !rec
    if (!rec) return null
    const live = withLive(colour, rec)
    if (!live.live) return null
    this.liveSeen = { sequence: colour.sequence, record: rec }
    return { colour: live, changed: setupKey(live) !== setupKey(colour) }
  }

  /** The effect build Premiere loaded last (effect.log's last GlobalSetup line), or null when there's no log. */
  private async effectBuild(): Promise<number | null> {
    try {
      const builds = [...(await files.readText(files.join(files.dataDir(), 'effect.log'))).matchAll(/GlobalSetup build (\d+)/g)]
      return builds.length ? Number(builds[builds.length - 1][1]) : null
    } catch {
      return null
    }
  }

  /**
   * One click: save the LUT beside the project, then put the effect on the
   * selected clips, or update the clips already using this match. In a
   * scene-referred sequence (ACEScct...), or with linear compositing, the
   * effect gets a LUT calibrated for what it sees (needsCalibration). Without the effect installed, fall back to the
   * Lumetri Browse… steps.
   */
  private async apply(again?: { note: string }): Promise<void> {
    if (!this.model.used) {
      log('Nothing to apply yet: add at least one complete point pair (source + target).', 'warn')
      this.showResult('<div class="er-title">Nothing to apply yet</div><p class="small">Add at least one point on both frames.</p>', 'warn')
      return
    }
    if (!files.available || !host.available) return this.exportLut()
    if (this.matchId === null) {
      this.matchId = files.newMatchId()
      this.scheduleSave() // a reload must keep updating the same clips
    }
    const lut = this.bakedLut()
    const text = this.cubeText(lut)
    const fileName = `${files.safeFileName(this.lutName)}.cube`
    try {
      // The frames show the picture under the colour setup they were captured
      // in. Under another one the same match would land on a different picture.
      let colour: LiveColour | null = await this.sequenceColour().catch((e) => {
        log(`Could not read the sequence's colour settings (${(e as Error).message}); applying for Rec.709.`, 'warn')
        return null
      })
      // UXP build: the colour setup comes from the saved project (host.ts sequenceColour).
      // A file that couldn't be read is not a sequence that isn't in it: say which.
      let colourWarn: string | null = null
      // Unless the effect has reported it since the last save (sequenceColour): then that is how it is now.
      if (colour?.live)
        log(`Colour setup of ${colour.sequence} as Premiere reports it: ${setupName(colour)}${colour.saved ? ` (the saved project says ${setupName(colour.saved)}: not saved since that changed)` : ''}.`)
      else if (colour?.readError) {
        log(`Could not read the saved project (${colour.readError}), so ProMatch can't see the colour setup of ${colour.sequence} and takes it as Rec. 709.`, 'warn')
        colourWarn = `ProMatch could not read the saved project (${escapeHtml(colour.readError)}), so it took this sequence's colour setup as <b>Rec. 709</b>. If the sequence uses another one (ACEScct, HLG…) the match will look wrong: save the project and press <b>Apply</b> again.`
      } else if (colour?.stale) log(`Sequence ${colour.sequence} isn't in the saved project yet, so ProMatch takes its colour setup as Rec. 709. Save the project if it uses another one.`, 'warn')
      else if (colour?.fromProject) log(`Colour setup of ${colour.sequence} as last saved: ${setupName(colour)}. Save the project after changing it.`)
      const atStart = colour
      const stale = atStart ? ROLES.filter((role) => this.frames[role]?.colour && setupKey(this.frames[role]!.colour!) !== setupKey(atStart)) : []
      if (colour && stale.length) {
        const was = this.frames[stale[0]]!.colour!
        // The setup hasn't changed as far as anyone knows: it just can't be checked.
        if (colour.readError && !colour.live) {
          log(`Not applied: the frames were captured in ${setupName(was)}, and the saved project couldn't be read to check ${colour.sequence} still uses it.`, 'warn')
          this.showResult(
            '<div class="er-title">Could not read the saved project</div>' +
              `<p class="small">The frames were captured with <b>${escapeHtml(setupName(was))}</b>. ProMatch reads the saved project to check sequence ${escapeHtml(colour.sequence)} still uses that, and couldn't (${escapeHtml(colour.readError)}). ` +
              'Save the project in Premiere, then press <b>Apply</b> again.</p>',
            'warn',
          )
          return
        }
        const what = stale.length === 2 ? 'Both frames were' : `The ${stale[0]} was`
        // Capture them again as the sequence is now and apply that, when ProMatch can find them.
        if (!again && this.canRecapture()) {
          log(`${what} captured in ${setupName(was)}, but ${colour.sequence} is now ${setupName(colour)}: capturing both again where they were, with their points.`, 'warn')
          if (await this.recaptureFrames())
            return await this.apply({
              note:
                `${what} captured with <b>${escapeHtml(setupName(was))}</b>, but sequence ${escapeHtml(colour.sequence)} now uses <b>${escapeHtml(setupName(colour))}</b>. ` +
                'ProMatch captured both again where they were, kept the points, and applied the match made from those.',
            })
        }
        log(`Not applied: ${what.toLowerCase()} captured in ${setupName(was)}, but ${colour.sequence} is now ${setupName(colour)}.`, 'warn')
        this.showResult(
          '<div class="er-title">Colour management changed</div>' +
            `<p class="small">${what} captured with <b>${escapeHtml(setupName(was))}</b>, but sequence ${escapeHtml(colour.sequence)} now uses <b>${escapeHtml(setupName(colour))}</b>, so the match was made on a different-looking picture. ` +
            `Capture the ${stale.length === 2 ? 'source and target' : stale[0]} again${stale.length === 2 ? '' : ' (and check the other frame looks right)'}, then press <b>Apply</b>.</p>` +
            this.recaptureRow(),
          'warn',
        )
        return
      }
      const folder = await this.lutFolder()
      const p = files.join(await files.ensureDir(folder.dir), fileName)
      await files.writeText(p, text)
      this.lastExport = p
      log(`LUT copy: ${p}`)
      const id = this.matchId
      try {
        await this.saveMatch(folder.dir)
      } catch (e) {
        log(`Could not save the match for Edit LUT: ${(e as Error).message}`, 'warn')
      }
      // The effect's LUT button browses this folder (native lut_engine.cpp lutFolder).
      await files.writeText(files.join(files.dataDir(), 'lut-folder.txt'), folder.dir)
      let effectText = ''
      // Colour-managed sequence: the effect sees working-space values.
      let calNote: string | null = null
      let calWarn: string | null = null
      // Premiere 27: Color Mode operations after ProMatch (the sequence's, the
      // target's) change what it shows too, so measure through them.
      const target = this.frames.target?.clip ?? null
      const build = await this.effectBuild()
      /*
       * The colour setup above is the saved project's (UXP build). Once the
       * effect is on a clip, effect build 24+ reports the working space and
       * tone mapping as Premiere has them now (core/live.ts), so the first
       * time this Apply puts it there, that report is checked, and when it
       * says otherwise (a change not saved, a file that couldn't be read)
       * everything below is decided again for what Premiere reports.
       */
      let liveNote: string | null = null
      let checked = (build ?? 0) < 24
      /*
       * When the report corrects the setup, the frames may show the picture
       * as it was under another one (certainly, when they were tagged from an
       * earlier report; when from the file, nobody knows which it had at
       * capture). Capturing them again settles it: Apply starts over with the
       * picture as Premiere shows it now. False when it can't (then `took`).
       */
      const recapturedFor = async (was: LiveColour, fix: { colour: LiveColour; changed: boolean }, before?: () => Promise<unknown>): Promise<boolean> => {
        if (!fix.changed || again || !this.canRecapture()) return false
        const now = fix.colour
        const file = was.readError ? "the saved project couldn't be read" : was.live ? `it was ${setupName(was)} when the frames were captured` : now.saved ? `the saved project says ${setupName(now.saved)}` : ''
        log(`Premiere reports ${now.sequence} as ${setupName(now)}${file ? `; ${file}` : ''}. Capturing both frames again where they were, with their points.`, 'warn')
        if (before) await before()
        if (!(await this.recaptureFrames())) return false
        await this.apply({
          note:
            `Premiere reports sequence ${escapeHtml(now.sequence)} as <b>${escapeHtml(setupName(now))}</b>` +
            (was.readError
              ? `, and the saved project couldn't be read (${escapeHtml(was.readError)})`
              : was.live
                ? `; it was <b>${escapeHtml(setupName(was))}</b> when the frames were captured`
                : now.saved
                  ? `, but the saved project says <b>${escapeHtml(setupName(now.saved))}</b>: it hasn't been saved since that changed`
                  : '') +
            '. ProMatch captured both frames again where they were, kept the points, and applied the match made from those.' +
            (was.live ? '' : ' Save the project so ProMatch can read the rest of its colour settings as they are.'),
        })
        return true
      }
      const took = (was: LiveColour, fix: { colour: LiveColour; changed: boolean }): LiveColour => {
        const now = fix.colour
        if (!fix.changed) {
          if (was.readError || was.stale) {
            log(`Premiere reports ${now.sequence} as ${setupName(now)}, which is what was assumed.`)
            colourWarn = null
          }
          return now
        }
        const file = was.readError ? "the saved project couldn't be read" : was.stale && !was.live ? "it isn't in the saved project yet" : now.saved ? `the saved project says ${setupName(now.saved)}` : ''
        log(`Premiere reports ${now.sequence} as ${setupName(now)}${file ? `; ${file}` : ''}${was.live ? `; it was ${setupName(was)} when ProMatch last looked` : ''}. Applying for what Premiere reports.`, 'warn')
        colourWarn = null
        const tagged = ROLES.filter((role) => this.frames[role]?.colour && setupKey(this.frames[role]!.colour!) !== setupKey(now))
        if (was.live) {
          // The frames were tagged from an earlier report: the setup did change since.
          liveNote =
            `Premiere now reports sequence ${escapeHtml(now.sequence)} as <b>${escapeHtml(setupName(now))}</b>; it was <b>${escapeHtml(setupName(was))}</b> when the frames were captured, so the match was made on a different-looking picture. ` +
            `It was applied for the new setup: capture the source and target again, then press <b>Apply</b>${this.canRecapture() ? ' (<b>Recapture both and apply</b> below does both)' : ''}.`
        } else {
          // Tagged from the file, which wasn't up to date then either as far as anyone knows.
          for (const role of tagged) this.frames[role]!.colour = now
          if (tagged.length) this.scheduleSave()
          liveNote =
            `Premiere reports sequence ${escapeHtml(now.sequence)} as <b>${escapeHtml(setupName(now))}</b>` +
            (was.readError
              ? `, and the saved project couldn't be read (${escapeHtml(was.readError)})`
              : now.saved
                ? `, but the saved project says <b>${escapeHtml(setupName(now.saved))}</b>: it hasn't been saved since that changed`
                : '') +
            `. The match was applied for what Premiere reports. If you changed the sequence's colour settings after capturing the frames, capture both again${this.canRecapture() ? ' (<b>Recapture both and apply</b> below)' : ''}. ` +
            'Save the project so ProMatch can read the rest of its colour settings as they are.'
        }
        return now
      }
      let r: host.ApplyResult
      for (;;) {
        effectText = toEmbeddedText(lut, id, this.lutName)
        calNote = null
        calWarn = null
        const cmAfter = !!colour && colorModeAfter(colour.colorMode, target)
        if (colour && (needsCalibration(colour) || cmAfter)) {
          const key = setupKey(colour) + colorModeKey(colour.colorMode, target)
          const through = [
            needsCalibration(colour) ? setupName(colour) : '',
            activeOps(colour.colorMode).length ? colorModePhrase("the sequence's", activeOps(colour.colorMode)) : '',
            target && colorModeUnknown(target) ? `${target.name}'s Color Mode Effect` : '',
            target && activeOps(target.colorModeOps).length ? colorModePhrase(`${target.name}'s`, activeOps(target.colorModeOps)) : '',
          ].filter(Boolean)
          const what = through.join(' and ')
          const saved = await this.calibrations()
          // Measured afresh after each new target capture (another clip, or
          // something after the effect may have changed), else reused.
          // A shaped calibration needs effect build 21+ to show its pattern and read its LUT.
          // And one measured evenly that a closer look would improve is measured again (made before build 21).
          const usable = (c: Calibration | undefined) =>
            !c ? null : c.shape ? ((build ?? 0) >= 21 ? c : null) : (build ?? 0) >= 21 && chooseShape(c) ? null : c
          let cal: Calibration | null = this.recalibrate ? null : usable(saved[key])
          if (!cal) {
            // The pattern goes where the clip at the playhead shows on screen.
            let geometry: ClipGeometry | null = null
            let place: ProbePlacement | undefined
            let placeError: Error | null = null
            try {
              geometry = await host.clipGeometry(id)
              place = probePlacement(geometry)
            } catch (e) {
              if (geometry) placeError = e as Error
              else log(`Could not read where the clip sits in the frame (${(e as Error).message}); showing the test pattern over its whole frame.`, 'warn')
            }
            // Puts the effect on the clips too, showing the pattern for now.
            const since = Date.now()
            const probe = await host.applyMatch(id, probeText(PROBE_N, place))
            if (!probe.missingEffect && !checked) {
              // Before measuring: is this the setup Premiere has? If not, decide again for that one.
              checked = true
              const fix = await this.liveCorrection(probe.link, since, colour)
              if (fix) {
                // The clip shows the pattern, whatever Amount says (effect): the plain match first, so the target is captured as it is.
                if (await recapturedFor(colour, fix, () => host.applyMatch(id, effectText))) return
                colour = took(colour, fix)
                if (fix.changed) continue
              }
            }
            if (!probe.missingEffect) {
              log(`Calibrating for ${what} (sequence ${colour.sequence}): reading the test pattern…`)
              if (geometry && place) log(`  ${describePlacement(geometry, place)}`)
              try {
                if (placeError) throw placeError
                cal = await this.calibrate(id, geometry, place)
                // Something after ProMatch squeezes the picture: measure again where it changes (build 21+).
                const shape = (build ?? 0) >= 21 ? chooseShape(cal) : null
                if (shape) {
                  log(`  The picture after ProMatch only changes over working values ${shape.lo[0].toFixed(3)}–${shape.hi[0].toFixed(3)}: measuring that part more closely…`)
                  await host.applyMatch(id, probeText(PROBE_N, this.patternPlace, shape))
                  try {
                    cal = { ...(await this.readPattern(id, this.patternPlace, false)), shape }
                  } catch (e) {
                    log(`  Couldn't measure it more closely (${(e as Error).message}); using the first measurement.`, 'warn')
                  }
                }
                saved[key] = cal
                await files.writeTextAtomic(files.join(files.dataDir(), 'calibration.json'), JSON.stringify(saved))
                this.recalibrate = false
                log(`Calibrated for ${what}: pattern read ${(cal.fit * 100).toFixed(1)}% consistent${cal.flipped ? ' (upside down)' : ''}.`)
              } catch (e) {
                log(`Calibration failed: ${(e as Error).message}`, 'error')
                // Any earlier one the effect can use, even if a closer look would have been better.
                const earlier = saved[key]
                cal = earlier && (!earlier.shape || (build ?? 0) >= 21) ? earlier : null
                calWarn = cal
                  ? `Could not calibrate afresh (${escapeHtml((e as Error).message)}), so the calibration measured earlier for ${escapeHtml(what)} was used.`
                  : `Could not calibrate for ${escapeHtml(what)}: ${escapeHtml((e as Error).message)}. The match was applied as for Rec.709, so it will look wrong in this sequence until it is calibrated: fix that and press <b>Apply</b> again.`
              }
            }
          }
          if (cal && isIdentity(cal)) {
            // Premiere shows the effect's output as it is: the plain LUT is exact.
            log(`${what}: the effect sees the picture as displayed, so the LUT is applied as is.`)
            cal = null
          }
          if (cal) {
            const t0 = performance.now()
            effectText = toEmbeddedText(workingLut(cal, (c) => applyModel(this.model, c), this.lutSize), id, this.lutName)
            calNote = `Calibrated for <b>${escapeHtml(what)}</b>.`
            log(`Working-space LUT for ${colour.working.name} baked in ${Math.round(performance.now() - t0)} ms.`)
          }
        }
        const since = Date.now()
        r = await host.applyMatch(id, effectText)
        if (!checked && colour && !r.missingEffect) {
          checked = true
          const fix = await this.liveCorrection(r.link, since, colour)
          if (fix) {
            if (await recapturedFor(colour, fix)) return
            colour = took(colour, fix)
            if (fix.changed) continue
          }
        }
        break
      }
      // Reselecting makes Effect Controls show the LUT's new name, but only
      // once Premiere has taken the change in: straight after, nothing
      // happens; 0.6 s later it relabels (tested).
      if (!r.missingEffect) setTimeout(() => void host.refreshEffectControls().catch(() => 0), 800)
      if (r.missingEffect) {
        const via = this.premiere >= 27 ? 'a Color Mode LUT operation' : 'Lumetri'
        log(`The ProMatch effect is not installed in Premiere: showing the ${via} steps instead.`, 'warn')
        this.showLumetriSteps(p, folder.withProject, `<b>The ProMatch effect is not installed</b>, so apply it with ${via}:`)
        return
      }
      if (!r.clips.length) throw new Error(`Premiere did not add the ProMatch effect${r.failed?.length ? ` to ${r.failed.join(', ')}` : ''}.`)
      const names = r.clips.map((c) => `${escapeHtml(c.name)} (V${c.track}${c.added ? ', added' : ''})`)
      log(`Applied match ${this.matchId}${r.revision === null || r.revision === undefined ? '' : ` rev ${r.revision}`}${r.clips.every((c) => c.embedded) ? ' (LUT stored in the effect)' : ''} to ${r.clips.length} clip(s): ${r.clips.map((c) => c.name).join(', ')}` +
        (r.failed?.length ? `; could not reach: ${r.failed.join(', ')}` : ''))
      const warnings: string[] = []
      if (colourWarn) warnings.push(colourWarn)
      if (liveNote) warnings.push(liveNote)
      if (again?.note) warnings.push(again.note)
      if (calWarn) warnings.push(calWarn)
      // UXP: linked, the effect copies the LUT in itself (checked below).
      const loose = r.clips.filter((c) => !c.embedded && !c.linked)
      if (loose.length) {
        log(`LUT not stored in the effect on ${loose.map((c) => `${c.name} (${c.lutNote})`).join(', ')}.`, 'warn')
        warnings.push(`The LUT could not be stored in the effect on ${loose.map((c) => escapeHtml(c.name)).join(', ')}, so it is not matched. Is the ProMatch effect up to date (build 7)?`)
      }
      // The target was captured with the effects it had then, so ProMatch must
      // come after exactly those. Scripting lists the clip's effects the other
      // way round from Effect Controls, but a ProMatch just added goes under
      // all of them (premiere.ts, leadingFixed): effects added to the clip
      // since the capture then sit under the match.
      const captured = this.frames.target?.clip
      if (captured?.effects) {
        for (const c of r.clips.filter((c) => c.added && c.name === captured.name)) {
          const since = c.effects.filter((n) => !captured.effects!.includes(n))
          if (since.length)
            warnings.push(`${escapeHtml(since.join(', '))} was added to ${escapeHtml(c.name)} after the target was captured, so the match lands on top of it. Capture the target again, or drag ProMatch above it in Effect Controls.`)
        }
      }
      // As the clips are now, not as the target was at capture.
      const graded = r.clips.filter((c) => c.colorMode && c.name !== captured?.name).map((c) => c.name)
      if (graded.length) warnings.push(this.otherGraded([...new Set(graded)]))
      if (r.failed?.length) warnings.push(`Could not reach: ${r.failed.map(escapeHtml).join(', ')}.`)
      if (!folder.withProject) warnings.push('<b>This project has never been saved</b>, so its LUT copy went to Documents.')
      this.showResult(
        `<div class="er-title">Applied to ${r.clips.length} clip${r.clips.length === 1 ? '' : 's'}</div>` +
          `<p class="small">${names.join(', ')}.${calNote ? ` ${calNote}` : ''}</p>` +
          warnings.map((w) => `<p class="small">${w}</p>`).join('') +
          (this.frames.target?.clip?.multicam
            ? `<p class="small"><b>Multicam:</b> apply to the angle's clip inside the multicam <i>source</i> sequence, so every cut to that camera inherits it.</p>`
            : '') +
          `<div class="button-row">${liveNote && this.canRecapture() ? RECAPTURE_BUTTON : ''}<button data-r="reveal">Show in ${files.fileManager}</button><button data-r="copy">Copy path</button></div>`,
        warnings.length ? 'warn' : 'ok',
      )
      this.renderProgress()
      this.renderHint()
      if (r.link && r.clips.some((c) => c.linked)) {
        await this.keepLinkWithProject(r.link, folder)
        void this.pruneLinks(id, r.link, folder)
      }
    } catch (e) {
      log(`Apply: ${(e as Error).message}`, 'error')
      this.showResult(`<div class="er-title">Not applied</div><p class="small">${escapeHtml((e as Error).message)}</p>`, 'warn')
    }
  }

  /**
   * UXP build: the effect renders <data>/links/<link>.pmlut (effect build
   * 13+), which only this computer has. A copy goes beside the project, in
   * ProMatch LUTs\Links, which travels with the .prproj like the LUT copies
   * and Matches; the panel copies it back into the data folder on any
   * computer that opens the project (syncLinks). The project itself can't
   * carry it: UXP can't set the effect's LUT parameter, and the effect's
   * sequence data keeps only its first store (docs/UXP.md).
   */
  private async keepLinkWithProject(link: number, folder: { dir: string; withProject: boolean }): Promise<void> {
    const name = `${link}.pmlut`
    try {
      const dir = await files.ensureDir(files.join(folder.dir, 'Links'))
      await files.copyFile(files.join(files.dataDir(), 'links', name), files.join(dir, name))
      if (folder.withProject) log(`Link ${link}: kept beside the project too (${files.join(folder.dir, 'Links')}), so the match shows on other computers once ProMatch opens the project there.`)
      else log(`Link ${link}: this project has never been saved, so its link went to ${dir}; move it to ProMatch LUTs\\Links beside the project once it is saved, or other computers won't show the match.`, 'warn')
    } catch (e) {
      log(`Link ${link}: could not keep it beside the project (${(e as Error).message}): other computers won't show this match.`, 'warn')
    }
  }

  /**
   * Delete link files of match `id` that no clip in the project uses any
   * more, from the data folder and beside the project: one is written per
   * Apply (about 290 KB). Only files over a day old (undo within a session
   * can bring an older link back), only this match's (the data folder is
   * shared by every project), and the project's clips are only scanned
   * (host linksInUse, every sequence) when there is something to delete.
   */
  private async pruneLinks(id: number, keep: number, folder: { dir: string; withProject: boolean }): Promise<void> {
    try {
      const dayAgo = Date.now() - 24 * 60 * 60 * 1000
      const candidates: string[] = []
      for (const dir of [files.join(files.dataDir(), 'links'), ...(folder.withProject ? [files.join(folder.dir, 'Links')] : [])]) {
        for (const name of await files.listDir(dir)) {
          const m = /^(\d+)\.pmlut$/.exec(name)
          if (!m || Number(m[1]) === keep) continue
          const p = files.join(dir, name)
          if ((await files.mtime(p)) > dayAgo) continue
          const head = (await files.readText(p)).slice(0, 40)
          if (new RegExp(`^PMLUT[23] ${id} `).test(head)) candidates.push(p)
        }
      }
      if (!candidates.length) return
      const used = new Set(await host.linksInUse())
      let removed = 0
      for (const p of candidates) {
        const link = Number(/(\d+)\.pmlut$/.exec(p)![1])
        if (used.has(link)) continue
        await files.remove(p)
        // And what the effect reported for it (core/live.ts).
        await files.remove(files.join(files.dataDir(), 'live', `${link}.json`)).catch(() => {})
        removed++
      }
      if (removed) log(`Removed ${removed} old link file(s) of this match that no clip uses any more.`)
    } catch (e) {
      log(`Could not tidy old link files: ${(e as Error).message}`, 'warn')
    }
  }

  /**
   * Copy the open project's link files (ProMatch LUTs\Links) into the data
   * folder where the effect looks for them, those this computer lacks:
   * a project made elsewhere then shows its matches here.
   */
  private async syncLinks(folder: { dir: string; withProject: boolean }): Promise<void> {
    if (!files.available || !folder.withProject) return
    const from = files.join(folder.dir, 'Links')
    const names = (await files.listDir(from)).filter((n) => /^\d+\.pmlut$/.test(n))
    if (!names.length) return
    const to = await files.ensureDir(files.join(files.dataDir(), 'links'))
    let copied = 0
    const replaced: number[] = []
    for (const name of names) {
      const src = files.join(from, name)
      const dst = files.join(to, name)
      try {
        const there = await files.stat(dst)
        if (!there) {
          await files.copyFile(src, dst)
          copied++
          continue
        }
        // A file with this number is here already. Link numbers are drawn
        // per computer (premiere.ts writeLink), so a project made elsewhere
        // can bring a number that another project's match has here, and its
        // clip would show that match. The open project's file wins. Each pair
        // is compared once while neither file changes: this runs on every focus.
        const mine = await files.stat(src)
        if (!mine) continue
        const stamp = `${mine.size}:${mine.mtimeMs}:${there.size}:${there.mtimeMs}`
        if (this.linksChecked.get(src) === stamp) continue
        if (mine.size === there.size && (await files.readText(src)) === (await files.readText(dst))) {
          this.linksChecked.set(src, stamp)
          continue
        }
        // Through a temp file: the effect may be reading the old one.
        await files.copyFile(src, `${dst}.tmp`)
        await files.rename(`${dst}.tmp`, dst)
        replaced.push(Number(name.replace('.pmlut', '')))
      } catch (e) {
        log(`Could not copy the link ${name} from this project: ${(e as Error).message}`, 'warn')
      }
    }
    if (copied) log(`Copied ${copied} link file(s) from this project's ProMatch LUTs\\Links, so its clips show their matches on this computer.`)
    if (replaced.length) {
      // The plugin remembers each link's match ID: these have another now.
      void host.linksReplaced(replaced).catch(() => {})
      log(
        `Link ${replaced.join(', ')}: this computer had another match under ${replaced.length === 1 ? 'that number' : 'those numbers'} (from another project), so this project's clips showed the wrong one. ` +
          "This project's file is in place now, and the other project gets its own back when ProMatch opens it. Pressing Apply on either match gives it a number of its own for good.",
        'warn',
      )
    }
  }

  /** Link files already compared with this computer's (syncLinks): the project's copy, and both files' sizes and times then. */
  private linksChecked = new Map<string, string>()

  private showLumetriSteps(p: string, withProject: boolean, intro: string): void {
    copyText(p)
    this.showResult(
      `<div class="er-title">Saved ${escapeHtml(files.basename(p))}</div>` +
        `<p class="small"><code>${escapeHtml(p)}</code><br>${intro} Path copied to the clipboard.</p>` +
        '<ol class="steps">' +
        // Premiere 27 retired the Lumetri panel; Color Mode has LUT operations.
        (this.premiere >= 27
          ? "<li>Open the <b>Color</b> tab and select the target camera's clip.</li>" +
            '<li>Under <b>Clip</b>, press <b>+</b> ▸ <b>Add Clip LUT</b>, then open its LUT list ▸ <b>Add LUT…</b> and paste the path.</li>'
          : "<li>Select the target camera's clip in the Timeline. No Lumetri yet? <button data-r=\"lumetri\">Add Lumetri</button></li>" +
            '<li>Lumetri Color ▸ <b>Basic Correction</b> ▸ <b>Input LUT</b> ▸ <b>Browse…</b>, then paste the path.</li>') +
        "<li><b>Multicam:</b> apply it to the angle's clip inside the multicam <i>source</i> sequence, so every cut to that camera inherits it.</li>" +
        '</ol>' +
        `<div class="button-row"><button data-r="reveal">Show in ${files.fileManager}</button><button data-r="copy">Copy path</button></div>`,
      withProject ? 'ok' : 'warn',
    )
    $('#export-result').querySelector('[data-r="lumetri"]')?.addEventListener('click', () => this.addLumetri())
    this.renderProgress()
    this.renderHint()
  }

  /** Without Premiere: download the .cube. */
  private async exportLut(): Promise<void> {
    const text = this.cubeText()
    const fileName = `${files.safeFileName(this.lutName)}.cube`
    const a = document.createElement('a')
    a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' }))
    a.download = fileName
    a.click()
    this.lastExport = fileName
    log(`Downloaded ${fileName}`)
    this.renderProgress()
  }

  /** The Recapture button on a line of its own, for a result card; '' when the frames can't be captured again by ProMatch. */
  private recaptureRow(): string {
    return this.canRecapture() ? `<div class="button-row">${RECAPTURE_BUTTON}</div>` : ''
  }

  private showResult(html: string, tone: 'ok' | 'warn' = 'ok'): void {
    const box = $('#export-result')
    box.innerHTML = `${html}<button class="close" title="Dismiss">✕</button>`
    box.classList.toggle('warn', tone === 'warn')
    box.hidden = false
    box.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
    box.querySelector('.close')?.addEventListener('click', () => (box.hidden = true))
    box.querySelector('[data-r="recapture"]')?.addEventListener('click', (e) => {
      ;(e.currentTarget as HTMLButtonElement).disabled = true
      void this.recapture()
    })
    box.querySelector('[data-r="reveal"]')?.addEventListener('click', () => this.lastExport && files.reveal(this.lastExport))
    box.querySelector('[data-r="copy"]')?.addEventListener('click', () => {
      if (this.lastExport) copyText(this.lastExport)
      log('Path copied')
    })
  }

  private async addLumetri(): Promise<void> {
    try {
      const r = await host.addLumetri()
      log(`Added Lumetri Color to ${r.added} clip(s)${r.failed.length ? `; could not reach: ${r.failed.join(', ')}` : ''}`)
    } catch (e) {
      log(`Add Lumetri: ${(e as Error).message}`, 'error')
    }
  }

  private async spikeDump(): Promise<void> {
    try {
      const d = await host.dumpEffects()
      // Full values go to a file (blob params can be long); the log gets the
      // LUT-related ones, which are what the set-LUT spike is about.
      let where = ''
      if (files.available) {
        const file = files.join(await files.ensureDir(files.join(files.dataDir(), 'spikes')), `dump-${files.safeFileName(d.clip)}-${Date.now()}.json`)
        await files.writeText(file, JSON.stringify(d, null, 1))
        where = ` — full dump: ${file}`
      }
      const lines: string[] = []
      for (const c of d.components) {
        lines.push(`[${c.index}] ${c.name} (${c.matchName}), ${c.props.length} params`)
        for (const p of c.props) {
          if (!/LUT|Look|Asset|Blob/i.test(p.name)) continue
          const v = p.value.length > 160 ? `${p.value.slice(0, 160)}… (${p.length} chars)` : p.value
          lines.push(`    #${p.index} ${p.name} [${p.type}] = ${JSON.stringify(v)}${p.codes ? `  codes: ${p.codes}` : ''}`)
        }
      }
      log(`Effects on "${d.clip}"${where}\n${lines.join('\n')}`)
      this.showLog(true)
    } catch (e) {
      log(`Dump: ${(e as Error).message}`, 'error')
    }
  }

  private async spikeSetLut(): Promise<void> {
    const params = ($('#spike-params') as HTMLInputElement).value
      .split(',')
      .map((p) => p.trim())
      .filter(Boolean)
    const raw = ($('#spike-value') as HTMLInputElement).value.trim()
    const value: string | number | null =
      raw === ''
        ? this.lastExport ?? (files.available ? await files.newestCube((await this.lutFolder()).dir) : null)
        : /^-?\d+(\.\d+)?$/.test(raw)
          ? parseFloat(raw)
          : raw
    if (value === null) {
      log('No value: export a LUT first or type a value.', 'warn')
      return
    }
    if (!params.length) {
      log('Name at least one parameter to set.', 'warn')
      return
    }
    try {
      const r = await host.trySetLut(params, value)
      if (!r.tried.length) log(`No Lumetri parameter matched ${params.join(', ')}.`, 'warn')
      for (const t of r.tried) {
        const short = (v: host.ParamValue) => JSON.stringify(v.value.length > 120 ? `${v.value.slice(0, 120)}…` : v.value)
        log(`Set #${t.index} ${t.name} on "${r.clip}" to ${JSON.stringify(value)}: ${t.error ?? 'accepted'}; ${short(t.before)} -> ${short(t.after)}`, t.error ? 'warn' : 'info')
      }
      log('Now look at the Program Monitor and the Lumetri panel: did the LUT actually take effect? (Ctrl+Z reverts.)')
      this.showLog(true)
    } catch (e) {
      log(`Set-LUT spike: ${(e as Error).message}`, 'error')
    }
  }

  // -------------------------------------------------------------- session

  /** The last session: frames, points and settings, restored when the panel opens. */
  private sessionPath(): string {
    return files.join(files.dataDir(), 'session.json')
  }

  /**
   * Where to restore from. The UXP build kept its own session-uxp.json while
   * it was a preview beside the CEP panel (before 0.4): the newer of the two
   * wins, so the frames and points carry over.
   */
  private async restorePath(): Promise<string | null> {
    const main = this.sessionPath()
    const preview = files.join(files.dataDir(), 'session-uxp.json')
    const [m, p] = await Promise.all([files.mtime(main), files.mtime(preview)])
    if (!m && !p) return null
    return p > m ? preview : main
  }

  private scheduleSave(): void {
    if (!files.available || this.restoring) return
    if (this.saveTimer) clearTimeout(this.saveTimer)
    this.saveTimer = setTimeout(() => void this.save(), 400)
  }

  private async save(): Promise<void> {
    const frames: Session['frames'] = {}
    for (const role of ROLES) {
      const f = this.frames[role]
      if (f?.path) frames[role] = { path: f.path, label: f.label, colour: f.colour, clip: f.clip }
    }
    const s: Session = {
      version: 1,
      frames,
      pairs: this.pairs,
      nextId: this.nextId,
      opts: this.opts,
      radiusScale: this.radiusScale,
      lutSize: this.lutSize,
      lutName: this.lutName,
      lutNameAuto: this.lutNameAuto,
      matchId: this.matchId ?? undefined,
      optsVersion: 2,
    }
    try {
      await files.writeText(this.sessionPath(), JSON.stringify(s, null, 1))
    } catch (e) {
      log(`Could not save session: ${(e as Error).message}`, 'warn')
    }
  }

  /**
   * Copy both frames and the points into eval/ in the data folder, where
   * scripts/eval-options.ts and eval-grid.ts score settings on them. Every
   * camera pair and lighting set added makes the defaults more trustworthy.
   */
  private async saveTestCase(): Promise<void> {
    const src = this.frames.source
    const tgt = this.frames.target
    const pairs = this.pairs.filter((p) => p.source && p.target && !p.auto && !p.off)
    if (!src?.path || !tgt?.path) {
      log('Save as test case needs both frames captured or opened from disk.', 'warn')
      return
    }
    if (pairs.length < 3) {
      log('Save as test case needs at least 3 of your own points (Auto points are left out).', 'warn')
      return
    }
    try {
      const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')
      const name = files.safeFileName(`${src.label.split(' @')[0]} vs ${tgt.label.split(' @')[0]} ${stamp} ${pairs.length}pts`).replace(/\s+/g, '-')
      const dir = await files.ensureDir(files.join(files.dataDir(), 'eval', name))
      const frames: Session['frames'] = {}
      for (const [role, f] of [
        ['source', src],
        ['target', tgt],
      ] as const) {
        const to = files.join(dir, `${role}${f.path!.slice(f.path!.lastIndexOf('.'))}`)
        await files.copyFile(f.path!, to)
        frames[role] = { path: to, label: f.label, colour: f.colour, clip: f.clip }
      }
      const s: Session = {
        version: 1,
        frames,
        pairs,
        nextId: this.nextId,
        opts: this.opts,
        radiusScale: this.radiusScale,
        lutSize: this.lutSize,
        lutName: this.lutName,
        lutNameAuto: this.lutNameAuto,
        optsVersion: 2,
      }
      const file = files.join(files.dataDir(), 'eval', `${name}.json`)
      await files.writeText(file, JSON.stringify(s, null, 1))
      log(`Saved test case: ${pairs.length} points, frames copied beside it (${file}).`)
    } catch (e) {
      log(`Could not save the test case: ${(e as Error).message}`, 'warn')
    }
  }

  // ------------------------------------------------- saved matches (Edit LUT)

  /** The folder a match is kept in: <LUT folder>\Matches\<name> [<id>]. */
  private async matchDir(lutDir: string, id: number): Promise<string | null> {
    const root = files.join(lutDir, 'Matches')
    const found = (await files.listDir(root)).find((n) => n.endsWith(` [${id}]`))
    return found ? files.join(root, found) : null
  }

  /**
   * Keep this match beside its LUT: both frames, the points and settings, so
   * the effect's Edit LUT can bring it back into the panel. Renamed with the
   * LUT, replaced on every Apply.
   */
  private async saveMatch(lutDir: string): Promise<void> {
    const src = this.frames.source
    const tgt = this.frames.target
    if (!src?.path || !tgt?.path || this.matchId === null) return
    const want = files.join(await files.ensureDir(files.join(lutDir, 'Matches')), `${files.safeFileName(this.lutName)} [${this.matchId}]`)
    const had = await this.matchDir(lutDir, this.matchId)
    if (had && had !== want) await files.rename(had, want)
    const dir = await files.ensureDir(want)
    const frames: Session['frames'] = {}
    for (const [role, f] of [
      ['source', src],
      ['target', tgt],
    ] as const) {
      const name = `${role}${f.path!.slice(f.path!.lastIndexOf('.'))}`
      if (files.join(dir, name) !== f.path) await files.copyFile(f.path!, files.join(dir, name))
      frames[role] = { path: name, label: f.label, colour: f.colour, clip: f.clip }
    }
    const s: Session = {
      version: 1,
      frames,
      pairs: this.pairs,
      nextId: this.nextId,
      opts: this.opts,
      radiusScale: this.radiusScale,
      lutSize: this.lutSize,
      lutName: this.lutName,
      lutNameAuto: this.lutNameAuto,
      matchId: this.matchId,
      optsVersion: 2,
    }
    await files.writeTextAtomic(files.join(dir, 'match.json'), JSON.stringify(s, null, 1))
  }

  /**
   * The effect's Edit LUT writes edit-request.json in the data folder with a
   * match ID (and the helper extension opens this panel if it is closed).
   * Load that match, and mark the request handled. A request from the last
   * minute is honoured at start-up too: that is the helper opening the panel.
   */
  private async watchEditRequests(): Promise<void> {
    if (!files.available) return
    const file = files.join(files.dataDir(), 'edit-request.json')
    const opened = Date.now()
    const first = await files.mtime(file)
    let seen = Date.now() - first < 60_000 ? 0 : first
    let closing = false
    // A tick reads and writes files (async in UXP): never two at once.
    let busy = false
    const tick = async () => {
      const m = await files.mtime(file)
      if (closing || !m || m <= seen) return
      seen = m
      let r: { id: number; name?: string; handled?: boolean; reopened?: boolean }
      try {
        r = JSON.parse(await files.readText(file))
      } catch {
        return
      }
      if (r.handled || !(r.id > 0)) return
      // Premiere won't bring an open panel forward from behind another tab
      // (Effect Controls, in the same group), but it does show a panel it
      // opens. So close, and let the helper reopen this panel; the new one
      // loads the match. Only while the helper is alive, or the panel would
      // just vanish. CEP only: the UXP build has no helper (bringToFront asks
      // the plugin instead).
      // A panel that has just opened is in front already.
      if (host.platform === 'cep' && !r.reopened && Date.now() - opened > 5000 && (await this.helperAlive())) {
        await this.save()
        await files.writeText(file, JSON.stringify({ ...r, reopened: true }))
        // Closing can take longer than a tick: without this, the next tick read
        // its own write as a request, marked it handled and stayed open, so
        // the helper's reopen did nothing and the panel then closed for good.
        closing = true
        seen = await files.mtime(file)
        host.closeSelf()
        return
      }
      try {
        await files.writeText(file, JSON.stringify({ ...r, handled: true }))
      } catch {
        // Another reader has it open; it will be seen as handled next time.
      }
      seen = await files.mtime(file)
      void this.openMatch(r.id, r.name ?? '')
    }
    setInterval(() => {
      if (busy) return
      busy = true
      tick()
        .catch(() => {})
        .finally(() => (busy = false))
    }, 700)
  }

  /** The helper extension (helper.html) touches this file every 2 s. */
  private async helperAlive(): Promise<boolean> {
    return Date.now() - (await files.mtime(files.join(files.dataDir(), 'helper-alive'))) < 6000
  }

  private async openMatch(id: number, name: string): Promise<void> {
    // Show the panel, also when it is open behind another one.
    host.bringToFront()
    const folder = await this.lutFolder()
    const dir = await this.matchDir(folder.dir, id)
    if (!dir || !(await files.exists(files.join(dir, 'match.json')))) {
      log(`Edit LUT: no saved match ${id}${name ? ` (${name})` : ''} in ${files.join(folder.dir, 'Matches')}.`, 'warn')
      this.showResult(
        `<div class="er-title">Can't open ${escapeHtml(name || 'that LUT')}</div><p class="small">Its match isn't saved in <code>${escapeHtml(files.join(folder.dir, 'Matches'))}</code>. Matches are kept from Apply onwards: one applied before, or with another project, isn't there.</p>`,
        'warn',
      )
      return
    }
    if (this.matchId !== id && this.pairs.length && !window.confirm(`Open the match for ${name || 'this LUT'}? It replaces the frames and points in the panel now.`)) return
    const s = JSON.parse(await files.readText(files.join(dir, 'match.json'))) as Session
    await this.loadSession(s, dir)
    // Undo can't step back across frames.
    this.undoStack = []
    this.redoStack = []
    this.selectTab('points')
    this.update()
    log(`Opened the match for ${s.lutName} (${dir}). Change it and press Apply to update the clips using it.`)
  }

  private async restore(): Promise<void> {
    if (!files.available) return
    const from = await this.restorePath()
    if (!from) return
    try {
      const s = JSON.parse(await files.readText(from)) as Session
      if (s.version !== 1) return
      await this.loadSession(s, null)
      if (this.pairs.length) log(`Restored ${this.pairs.length} point pair(s) from the last session.`)
    } catch (e) {
      log(`Could not restore session: ${(e as Error).message}`, 'warn')
    }
  }

  /** Load a saved session or match. Frame paths may be relative to `dir`. */
  private async loadSession(s: Session, dir: string | null): Promise<void> {
    this.restoring = true
    try {
      this.opts = migrateOptions(s)
      this.radiusScale = s.radiusScale ?? 0
      this.lutSize = s.lutSize ?? this.lutSize
      this.lutName = s.lutName ?? this.lutName
      this.lutNameAuto = s.lutNameAuto ?? true
      this.matchId = s.matchId ?? null
      this.pairs = (s.pairs ?? []).filter((p) => p.source && p.target)
      if (s.radiusScale === undefined && typeof s.radius === 'number') {
        // Older session: one pixel radius for everything. Keep each point's size.
        for (const p of this.pairs) for (const role of ROLES) if (p[role] && p[role]!.r === undefined) p[role]!.r = s.radius
      }
      this.nextId = s.nextId ?? this.pairs.length + 1
      // Fresh frames: loadImage would otherwise rescale the points to the old ones' size.
      this.frames = { source: null, target: null }
      for (const role of ROLES) {
        const f = s.frames?.[role]
        if (!f) continue
        const p = dir && !files.isAbsolute(f.path) ? files.join(dir, f.path) : f.path
        if (await files.exists(p)) await this.loadImage(role, await files.readDataUrl(p), f.label, p, f.colour ?? null, f.clip ?? null)
      }
    } finally {
      this.restoring = false
      this.syncControls()
    }
  }
}
