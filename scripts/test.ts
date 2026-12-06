/**
 * Engine tests against synthetic "second cameras" whose difference from the
 * first is known exactly, so "did the match undo it?" has a number for an
 * answer. Run: npm test
 */
import {
  type Vec3,
  decodeRgb,
  deltaE,
  encodedToOklab,
  luminance,
} from '../src/core/color.ts'
import { DEFAULT_OPTIONS, type MatchOptions, type PairInput, applyModel, crossValidate, disagreeing, fitMatch, reportPairs } from '../src/core/match.ts'
import { bakeLut, embeddedId, embeddedName, parseCube, parseEmbeddedText, quantiseShape, sampleLut, sampleLutTetra, shapeAt, toCube, toEmbeddedText } from '../src/core/lut.ts'
import { sampleDisc } from '../src/core/sample.ts'
import { analyse } from '../src/core/analysis.ts'
import { type Qualifier, SKIN_HUE_DEG, convexHull, hueMap, hueToX, inQualifier, insidePolygon, isolate, lumaStats, parade, pixelIndices, qualifierPlanes, xToHue, ycbcr } from '../src/core/scopes.ts'
import { suggestPairs } from '../src/core/auto.ts'
import type { FaceMesh } from '../src/core/faces.ts'
import { facing, pairFaces, suggestFromMatches } from '../src/core/geo-auto.ts'
import { type Correspondence, type Homography, type Pt, applyH, findPlanes, ransacHomography } from '../src/core/homography.ts'
import { type Calibration, type ClipGeometry, PROBE_N, chooseShape, isIdentity, needsCalibration, probeColour, probeLayout, probePlacement, probeText, readProbe, setupKey, workingLut } from '../src/core/calibrate.ts'
import { type ColorModeOp, describeColourSpace, logColourManagementFromProject, sequenceClipsFromProject, sequenceColorModeFromProject, sequenceColourFromProject } from '../src/core/prproj.ts'
import { activeOps, checkLogConversion, colorModeAfter, colorModeKey, colorModePhrase } from '../src/core/colormode.ts'
import { liveSetup, parseLiveRecord, withLive } from '../src/core/live.ts'
import { stripColourChunks } from '../src/core/png.ts'
import { captureFitTests } from './capture-fit.ts'
import { cameraB } from './synthetic.ts'

let failures = 0
function check(name: string, ok: boolean, detail = ''): void {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`)
  if (!ok) failures++
}

// Deterministic PRNG so the numbers in the output are stable run to run.
let seed = 12345
function rand(): number {
  seed = (seed * 1664525 + 1013904223) >>> 0
  return seed / 4294967296
}

/** Plausible scene colours as camera A renders them: nothing clipped, nothing black. */
function sceneColours(n: number): Vec3[] {
  const out: Vec3[] = []
  while (out.length < n) {
    const c: Vec3 = [0.08 + rand() * 0.8, 0.08 + rand() * 0.8, 0.08 + rand() * 0.8]
    out.push(c)
  }
  return out
}

const sample = (rgb: Vec3) => ({ rgb, spread: 0, clipped: false })

function meanDE(pairs: Array<[Vec3, Vec3]>): number {
  return pairs.reduce((a, [x, y]) => a + deltaE(encodedToOklab(x), encodedToOklab(y)), 0) / pairs.length
}

function pairsFrom(colours: Vec3[], cam: (c: Vec3) => Vec3): PairInput[] {
  return colours.map((c) => ({ source: sample(c), target: sample(cam(c)) }))
}

/**
 * The match at its tightest: matrix for the synthetic camera's crosstalk, a
 * narrow colour range and little smoothing. For tests of a mechanism (the
 * local layer, Auto's pairs) rather than of the defaults, which trade
 * exactness at the points for smoother results between them.
 */
const TIGHT: MatchOptions = { ...DEFAULT_OPTIONS, globalModel: 'matrix', colourRange: 0.12, smoothing: 0.03 }

function heldOutError(opts: MatchOptions, train: Vec3[], test: Vec3[], cam: (c: Vec3) => Vec3) {
  const model = fitMatch(pairsFrom(train, cam), opts)
  const before = meanDE(test.map((c) => [cam(c), c]))
  const after = meanDE(test.map((c) => [applyModel(model, cam(c)), c]))
  return { model, before, after }
}

// ---------------------------------------------------------------------------

{
  const cs = sceneColours(5)
  const model = fitMatch(cs.map((c) => ({ source: sample(c), target: sample(c) })))
  const test = sceneColours(200)
  const worst = Math.max(...test.map((c) => deltaE(encodedToOklab(applyModel(model, c)), encodedToOklab(c))))
  check('identical cameras -> identity', worst < 0.05, `worst ΔE ${worst.toFixed(4)}`)
}

{
  const model = fitMatch([])
  const c: Vec3 = [0.3, 0.6, 0.9]
  const o = applyModel(model, c)
  check('no pairs -> identity', deltaE(encodedToOklab(o), encodedToOklab(c)) < 1e-6)
}

{
  const cam = (c: Vec3) => cameraB(c, { exposure: -1, wb: [1, 1, 1], cross: 0, redShift: 0 })
  const r = heldOutError({ ...DEFAULT_OPTIONS, globalModel: 'exposure' }, [[0.5, 0.45, 0.4]], sceneColours(200).map((c) => c.map((v) => v * 0.8) as Vec3), cam)
  check('one pair recovers a pure exposure change', r.after < 0.3, `ΔE ${r.before.toFixed(2)} -> ${r.after.toFixed(3)}, ${r.model.exposureStops.toFixed(3)} stops`)
  check('  ...and reports it as +1 stop', Math.abs(r.model.exposureStops - 1) < 0.01)
}

{
  const cam = (c: Vec3) => cameraB(c, { redShift: 0 })
  const train = sceneColours(6)
  const test = sceneColours(300).map((c) => c.map((v) => v * 0.85) as Vec3)
  const ex = heldOutError({ ...DEFAULT_OPTIONS, globalModel: 'exposure', localStrength: 0 }, train, test, cam)
  const bal = heldOutError({ ...DEFAULT_OPTIONS, globalModel: 'balance', localStrength: 0 }, train, test, cam)
  const mat = heldOutError({ ...DEFAULT_OPTIONS, globalModel: 'matrix', localStrength: 0 }, train, test, cam)
  console.log(`      exposure+WB+crosstalk camera, 6 pairs, held-out ΔE: none ${ex.before.toFixed(2)} | exposure ${ex.after.toFixed(2)} | +balance ${bal.after.toFixed(2)} | +matrix ${mat.after.toFixed(2)}`)
  check('each global model improves on the simpler one', ex.after < ex.before && bal.after < ex.after && mat.after < bal.after)
  // Contrast matching is on by default; on a camera with no contrast
  // difference it fits a small spurious curve, which costs a little here.
  check('full matrix gets held-out colours close', mat.after < 2, `ΔE ${mat.after.toFixed(2)}`)
}

{
  // Real cameras differ in picture profile: a flatter camera lifts its darks.
  const cam = (c: Vec3) => cameraB(c, { redShift: 0, contrast: 0.75 })
  const train = sceneColours(6)
  const test = sceneColours(300).map((c) => c.map((v) => v * 0.85) as Vec3)
  const off = heldOutError({ ...DEFAULT_OPTIONS, matchContrast: false, localStrength: 0 }, train, test, cam)
  const on = heldOutError({ ...DEFAULT_OPTIONS, localStrength: 0 }, train, test, cam)
  console.log(`      flat-profile camera, held-out ΔE: none ${on.before.toFixed(2)} | no contrast stage ${off.after.toFixed(2)} | with contrast ${on.after.toFixed(2)}, contrast ${on.model.contrast.toFixed(3)} (true 1.333)`)
  check('contrast stage fixes a flatter picture profile', on.after < off.after * 0.75, `ΔE ${off.after.toFixed(2)} -> ${on.after.toFixed(2)}`)
  check('  ...and recovers the contrast difference', Math.abs(on.model.contrast - 1 / 0.75) < 0.08)
}

{
  // Two pairs: not enough to pin a 3x3 matrix. Ridge must keep it sane.
  const cam = (c: Vec3) => cameraB(c, { redShift: 0 })
  const test = sceneColours(300).map((c) => c.map((v) => v * 0.85) as Vec3)
  const two = heldOutError({ ...DEFAULT_OPTIONS, localStrength: 0 }, [[0.6, 0.55, 0.5], [0.3, 0.5, 0.25]], test, cam)
  check('two pairs: matrix fit still helps held-out colours', two.after < two.before * 0.5, `ΔE ${two.before.toFixed(2)} -> ${two.after.toFixed(2)}`)
}

{
  // The apple. Global layer alone cannot fix a hue-specific twist; local must.
  const cam = (c: Vec3) => cameraB(c)
  const apple: Vec3 = [0.75, 0.12, 0.1]
  const train: Vec3[] = [apple, [0.62, 0.6, 0.57], [0.3, 0.45, 0.6], [0.35, 0.55, 0.3], [0.85, 0.7, 0.55]]
  const pairs = pairsFrom(train, cam)
  const globalOnly = fitMatch(pairs, { ...TIGHT, localStrength: 0 })
  const full = fitMatch(pairs, TIGHT)
  const byDefault = fitMatch(pairs, DEFAULT_OPTIONS)
  const de = (m: typeof full, c: Vec3) => deltaE(encodedToOklab(applyModel(m, cam(c))), encodedToOklab(c))
  console.log(`      apple ΔE: uncorrected ${deltaE(encodedToOklab(cam(apple)), encodedToOklab(apple)).toFixed(2)} | global ${de(globalOnly, apple).toFixed(2)} | global+local ${de(full, apple).toFixed(2)}`)
  check('local layer nails the sampled apple', de(full, apple) < 1, `ΔE ${de(full, apple).toFixed(2)}`)
  const nearApple: Vec3 = [0.65, 0.1, 0.09] // darker side of the same apple
  check('  ...and the shadowed side of it', de(full, nearApple) < de(globalOnly, nearApple) * 0.6, `ΔE ${de(globalOnly, nearApple).toFixed(2)} -> ${de(full, nearApple).toFixed(2)}`)
  const sky: Vec3 = [0.4, 0.6, 0.85]
  const skyShift = deltaE(encodedToOklab(applyModel(full, cam(sky))), encodedToOklab(applyModel(globalOnly, cam(sky))))
  check('  ...without dragging unrelated colours around', skyShift < 1.5, `blue moved ΔE ${skyShift.toFixed(2)} by the local layer`)
  const rep = reportPairs(full, pairs)
  check('report: every pair improves', rep.every((r) => r.after <= r.before), rep.map((r) => `${r.before.toFixed(1)}->${r.after.toFixed(1)}`).join(' '))
  const raw = deltaE(encodedToOklab(cam(apple)), encodedToOklab(apple))
  check('  ...and the defaults still fix most of it', de(byDefault, apple) < raw * 0.2, `ΔE ${raw.toFixed(2)} -> ${de(byDefault, apple).toFixed(2)}`)
}

{
  // Disagreeing pairs at nearly the same colour must not explode.
  const pairs: PairInput[] = [
    { source: sample([0.6, 0.3, 0.3]), target: sample([0.55, 0.3, 0.3]) },
    { source: sample([0.5, 0.35, 0.3]), target: sample([0.55, 0.31, 0.3]) },
  ]
  const model = fitMatch(pairs)
  const test = sceneColours(500)
  const worst = Math.max(...test.map((c) => deltaE(encodedToOklab(applyModel(model, c)), encodedToOklab(c))))
  check('conflicting near-duplicate pairs stay bounded', worst < 25, `worst move ΔE ${worst.toFixed(1)}`)
}

{
  const pairs: PairInput[] = [
    { source: { rgb: [1, 1, 1], spread: 0, clipped: true }, target: sample([0.7, 0.7, 0.7]) },
    { source: sample([0.5, 0.4, 0.3]), target: sample([0.4, 0.32, 0.24]) },
  ]
  const model = fitMatch(pairs)
  check('clipped pair is ignored and reported', model.used === 1 && model.ignored[0]?.reason === 'clipped')
}

{
  const cam = (c: Vec3) => cameraB(c, { redShift: 0 })
  const model = fitMatch(pairsFrom(sceneColours(6), cam), { ...DEFAULT_OPTIONS, autoExposure: false })
  check('auto exposure off keeps brightness', Math.abs(model.exposureStops) < 0.02, `${model.exposureStops.toFixed(3)} stops`)
}

{
  // Grey ramp must stay monotonic after a strong brighten (roll-off engaged).
  const cam = (c: Vec3) => cameraB(c, { exposure: -1.3, redShift: 0 })
  const model = fitMatch(pairsFrom(sceneColours(6).map((c) => c.map((v) => v * 0.6) as Vec3), cam))
  let ok = true
  let prev = -1
  for (let i = 0; i <= 255; i++) {
    const o = applyModel(model, [i / 255, i / 255, i / 255])
    const y = luminance(decodeRgb(o))
    if (y < prev - 1e-6) ok = false
    prev = y
  }
  check('grey ramp stays monotonic with roll-off', ok, `headroom ${model.headroom.toFixed(2)}`)
  const top = applyModel(model, [1, 1, 1])
  check('  ...and white lands at (not past) white', Math.max(...top) <= 1 && Math.min(...top) > 0.9, top.map((v) => v.toFixed(3)).join(' '))
  const mid = applyModel({ ...model, rolloff: false }, [0.4, 0.4, 0.4])
  const midR = applyModel(model, [0.4, 0.4, 0.4])
  check('  ...and roll-off leaves midtones alone', deltaE(encodedToOklab(mid), encodedToOklab(midR)) < 1e-6)
}

{
  const cam = (c: Vec3) => cameraB(c)
  const model = fitMatch(pairsFrom(sceneColours(6), cam))
  const lut = bakeLut(33, (c) => applyModel(model, c))
  const back = parseCube(toCube(lut, 'test', ['comment']))
  let maxDiff = 0
  for (let i = 0; i < lut.data.length; i++) maxDiff = Math.max(maxDiff, Math.abs(lut.data[i] - back.data[i]))
  check('.cube round-trips', back.size === 33 && maxDiff < 1e-6, `max diff ${maxDiff.toExponential(1)}`)
  let worst = 0
  const tmp: Vec3 = [0, 0, 0]
  for (const c of sceneColours(500)) {
    const exact = applyModel(model, c)
    sampleLut(lut, c[0], c[1], c[2], tmp)
    worst = Math.max(worst, deltaE(encodedToOklab(exact), encodedToOklab(tmp)))
  }
  check('33³ LUT reproduces the model', worst < 1.5, `worst interpolation ΔE ${worst.toFixed(2)}`)
  const id = bakeLut(17, (c) => c)
  sampleLut(id, 0.123, 0.456, 0.789, tmp)
  check('identity LUT samples exactly', Math.abs(tmp[0] - 0.123) + Math.abs(tmp[1] - 0.456) + Math.abs(tmp[2] - 0.789) < 1e-6)
  sampleLutTetra(id, 0.123, 0.456, 0.789, tmp)
  check('identity LUT samples exactly (tetrahedral)', Math.abs(tmp[0] - 0.123) + Math.abs(tmp[1] - 0.456) + Math.abs(tmp[2] - 0.789) < 1e-6)
  // The native effect and the preview interpolate tetrahedrally. A fixed grid
  // of colours, so the shared PRNG sequence (and later tests) stay unchanged.
  let worstTetra = 0
  for (let r = 0.1; r < 0.9; r += 0.07) {
    for (let g = 0.1; g < 0.9; g += 0.07) {
      for (let b = 0.1; b < 0.9; b += 0.07) {
        const c: Vec3 = [r, g, b]
        sampleLutTetra(lut, r, g, b, tmp)
        worstTetra = Math.max(worstTetra, deltaE(encodedToOklab(applyModel(model, c)), encodedToOklab(tmp)))
      }
    }
  }
  const embedded = toEmbeddedText(lut, 4242, 'ProMatch – C0779 (A)')
  const unpacked = parseEmbeddedText(embedded)!
  let embedDiff = 0
  for (let i = 0; i < lut.data.length; i++) embedDiff = Math.max(embedDiff, Math.abs(lut.data[i] - unpacked.data[i]))
  check('embedded LUT text round-trips, match ID included', unpacked.size === 33 && embedDiff * 255 < 0.01 && embeddedId(embedded) === 4242 && embeddedName(embedded) === 'ProMatch – C0779 (A)', `max ${(embedDiff * 255).toFixed(4)}/255, ${(embedded.length / 1024).toFixed(0)} KB vs .cube ${(toCube(lut, 't').length / 1024).toFixed(0)} KB`)
  check('33³ LUT reproduces the model (tetrahedral)', worstTetra < 1.5, `worst interpolation ΔE ${worstTetra.toFixed(2)}`)
  check('  ...and an unshaped LUT carries no S block (older effects read it as before)', !/ S \d/.test(embedded.slice(0, 80)) && !unpacked.shape)
}

{
  // The shaped domain (effect build 21+): the grid where the picture changes, as the effect reads it.
  const shape = quantiseShape({ lo: [0.05, 0.1, 0], hi: [0.6, 0.7, 0.5625], p: [2.5, 1, 1.5] })
  const f = (x: Vec3): Vec3 => [x[0] ** 2, x[1] * 0.5 + 0.1, 1 - x[2]]
  const lut = bakeLut(9, f, shape)
  const tmp: Vec3 = [0, 0, 0]
  let worst = 0
  for (let i = 0; i < 9; i++) {
    const w: Vec3 = [shapeAt(shape, 0, i / 8), shapeAt(shape, 1, (8 - i) / 8), shapeAt(shape, 2, Math.floor(i / 2) / 8)]
    sampleLutTetra(lut, w[0], w[1], w[2], tmp)
    worst = Math.max(worst, ...f(w).map((v, c) => Math.abs(v - tmp[c])))
  }
  check('shaped LUT: baked at the shaped points, exact there', worst < 1e-6, `worst ${worst}`)
  sampleLutTetra(lut, 0.9, 0, 0.3, tmp)
  check('  ...inputs outside the domain clamp to its edges', Math.abs(tmp[0] - shape.hi[0] ** 2) < 1e-6 && Math.abs(tmp[1] - (shape.lo[1] * 0.5 + 0.1)) < 1e-6)
  const text = toEmbeddedText(lut, 7, 'shaped')
  const back = parseEmbeddedText(text)!
  check('  ...its text carries the domain in millionths, as the effect reads it', text.includes(' S 50000 100000 0 600000 700000 562500 2500000 1000000 1500000 ') && JSON.stringify(back.shape) === JSON.stringify(shape) && embeddedId(text) === 7 && embeddedName(text) === 'shaped')
  let diff = 0
  for (let i = 0; i < lut.data.length; i++) diff = Math.max(diff, Math.abs(lut.data[i] - back.data[i]))
  check('  ...and its data unchanged by it', diff * 255 < 0.01)
  check('pattern levels follow the shape (pm::probeColour)', probeText(17, undefined, shape) === 'PMLUTP 17 S 50000 100000 0 600000 700000 562500 2500000 1000000 1500000' &&
    Math.abs(probeColour(17, 8, shape)[0] - (0.05 + 0.55 * 0.5 ** (1 / 2.5))) < 1e-6 && Math.abs(probeColour(17, 16 * 17, shape)[1] - 0.7) < 1e-6 && probeColour(17, 0, shape)[2] === 0)
  // A squeezed chain (a log LUT over ACEScct, as measured: greys 0.114, 0.251, 0.502, 0.714 a step apart, nothing over 0.749).
  const X = [0, 0.0625, 0.125, 0.1875, 0.25, 0.3125, 0.375, 0.4375, 0.5, 0.5625, 1]
  const Y = [0.008, 0.0085, 0.016, 0.027, 0.051, 0.114, 0.251, 0.502, 0.714, 0.749, 0.749]
  const curve = (x: number) => {
    let i = 0
    while (i < X.length - 2 && x > X[i + 1]) i++
    return Y[i] + ((Y[i + 1] - Y[i]) * (x - X[i])) / (X[i + 1] - X[i])
  }
  const measured = (fn: (x: number) => number): Calibration => {
    const table: number[] = []
    for (let idx = 0; idx < 17 ** 3; idx++) table.push(...probeColour(17, idx).map(fn))
    return { n: 17, table, flipped: false, fit: 1 }
  }
  const squeezed = chooseShape(measured(curve))
  check('chooseShape: a squeezed picture gets a domain where it changes, points packed towards the top', !!squeezed && squeezed.lo[0] === 0.0625 && squeezed.hi[0] === 0.5625 && squeezed.p[0] > 1.5, JSON.stringify(squeezed))
  check('  ...an even one (or the display itself) gets none', chooseShape(measured((x) => x)) === null && chooseShape(measured((x) => x ** (1 / 2.2))) === null && chooseShape({ ...measured(curve), shape: squeezed! }) === null)
}

{
  // Patch with a specular glint and a dark seam: trimmed mean should ignore both.
  const w = 40
  const h = 40
  const data = new Uint8ClampedArray(w * h * 4)
  for (let i = 0; i < w * h; i++) {
    data[i * 4] = 180
    data[i * 4 + 1] = 40
    data[i * 4 + 2] = 30
    data[i * 4 + 3] = 255
  }
  for (const [x, y] of [[20, 20], [21, 20], [20, 21], [21, 21]]) data.set([255, 255, 255, 255], (y * w + x) * 4)
  for (let y = 10; y < 30; y++) data.set([5, 5, 5, 255], (y * w + 12) * 4)
  const s = sampleDisc({ width: w, height: h, data }, 20, 20, 9)
  const err = deltaE(encodedToOklab(s.rgb), encodedToOklab([180 / 255, 40 / 255, 30 / 255]))
  check('disc sample rejects glint and seam', err < 1, `ΔE ${err.toFixed(2)}, clipped=${s.clipped}`)
  check('  ...and is not flagged clipped', !s.clipped)
}

{
  // Auto on a synthetic room: blocks of colour, camera B framed tighter and
  // offset, with the full set of camera errors. No points given.
  const W = 480
  const H = 270
  const blocks: Array<[number, number, number, number, Vec3]> = [
    [0, 0, 1, 1, [0.55, 0.53, 0.5]], // wall
    [0.1, 0.15, 0.3, 0.45, [0.85, 0.72, 0.18]], // book
    [0.45, 0.2, 0.75, 0.7, [0.82, 0.6, 0.5]], // skin
    [0.4, 0.7, 0.8, 1, [0.18, 0.3, 0.55]], // shirt
    [0.15, 0.6, 0.32, 0.9, [0.75, 0.12, 0.1]], // apple
    [0.8, 0.4, 0.97, 0.8, [0.25, 0.48, 0.2]], // plant
  ]
  const scene = (u: number, v: number): Vec3 => {
    let c: Vec3 = blocks[0][4]
    for (const [u0, v0, u1, v1, col] of blocks) if (u >= u0 && u < u1 && v >= v0 && v < v1) c = col
    return c
  }
  const render = (cam: (c: Vec3) => Vec3, u0: number, v0: number, span: number) => {
    const data = new Uint8ClampedArray(W * H * 4)
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const c = cam(scene(u0 + (x / W) * span, v0 + (y / H) * span))
        data.set([Math.round(c[0] * 255), Math.round(c[1] * 255), Math.round(c[2] * 255), 255], (y * W + x) * 4)
      }
    }
    return { width: W, height: H, data }
  }
  const camB = (c: Vec3) => cameraB(c, { contrast: 0.8 })
  const src = render((c) => c, 0, 0, 1)
  const tgt = render(camB, 0.08, 0.05, 0.85)
  const sug = suggestPairs(analyse(src), analyse(tgt))
  // Scores the pairs, not the defaults.
  const model = fitMatch(
    sug.map((g) => ({ source: sampleDisc(src, g.source.x, g.source.y, 3), target: sampleDisc(tgt, g.target.x, g.target.y, 3) })),
    TIGHT,
  )
  const cols = blocks.map((b) => b[4])
  const before = meanDE(cols.map((c) => [camB(c), c]))
  const after = meanDE(cols.map((c) => [applyModel(model, camB(c)), c]))
  check('auto finds pairs with no clicks', sug.length >= 4, `${sug.length} suggestions`)
  check('  ...and they fix the scene colours', after < before * 0.3, `ΔE ${before.toFixed(2)} -> ${after.toFixed(2)}`)
}

{
  // Homography RANSAC: a zoomed, rotated, slightly perspective view, noisy
  // matches, plus 30% garbage.
  const H: Homography = [1.3, 0.08, -150, -0.06, 1.28, -60, 0.00004, -0.00002, 1]
  const good: Correspondence[] = []
  for (let i = 0; i < 70; i++) {
    const a: Pt = [100 + rand() * 1700, 80 + rand() * 900]
    const b = applyH(H, a)
    good.push({ a, b: [b[0] + (rand() - 0.5) * 0.8, b[1] + (rand() - 0.5) * 0.8] })
  }
  const junk: Correspondence[] = Array.from({ length: 30 }, () => ({ a: [rand() * 1920, rand() * 1080] as Pt, b: [rand() * 1920, rand() * 1080] as Pt }))
  const r = ransacHomography([...good, ...junk], 3)
  const found = r ? r.inliers.slice(0, 70).filter(Boolean).length : 0
  const junkIn = r ? r.inliers.slice(70).filter(Boolean).length : 99
  const worst = r ? Math.max(...good.map((c) => Math.hypot(applyH(r.H, c.a)[0] - applyH(H, c.a)[0], applyH(r.H, c.a)[1] - applyH(H, c.a)[1]))) : 99
  check('RANSAC homography recovers the true mapping', found >= 68 && junkIn <= 2 && worst < 1, `${found}/70 inliers, ${junkIn} junk, worst error ${worst.toFixed(2)} px`)

  // Two different planes (wall vs person at another depth) come out as two.
  const H2: Homography = [1.1, 0, 300, 0, 1.1, 40, 0, 0, 1]
  const other: Correspondence[] = Array.from({ length: 40 }, () => {
    const a: Pt = [500 + rand() * 400, 200 + rand() * 500]
    return { a, b: applyH(H2, a) }
  })
  const planes = findPlanes([...good, ...other, ...junk], 3)
  check('sequential RANSAC separates two planes', planes.length === 2 && planes[0].members.length >= 68 && planes[1].members.length >= 38, planes.map((p) => p.members.length).join(' + '))
}

{
  // Geometric Auto on a synthetic room seen through a known homography by
  // camera B. Matches are synthesised (no OpenCV), with junk mixed in.
  const W = 640
  const H = 360
  const blocks: Array<[number, number, number, number, Vec3]> = [
    [0, 0, 1, 1, [0.55, 0.53, 0.5]],
    [0.08, 0.12, 0.3, 0.42, [0.85, 0.72, 0.18]],
    [0.42, 0.18, 0.72, 0.66, [0.82, 0.6, 0.5]],
    [0.38, 0.7, 0.82, 1, [0.18, 0.3, 0.55]],
    [0.12, 0.58, 0.3, 0.88, [0.75, 0.12, 0.1]],
    [0.8, 0.36, 0.96, 0.8, [0.25, 0.48, 0.2]],
  ]
  const scene = (x: number, y: number): Vec3 => {
    const u = x / W
    const v = y / H
    let c: Vec3 = blocks[0][4]
    for (const [u0, v0, u1, v1, col] of blocks) if (u >= u0 && u < u1 && v >= v0 && v < v1) c = col
    return c
  }
  const camB = (c: Vec3) => cameraB(c, { contrast: 0.8 })
  // Target sees the scene zoomed 1.25x and shifted: target point = Hs(scene point).
  const Hs: Homography = [1.25, 0, -60, 0, 1.25, -30, 0, 0, 1]
  const Hinv: Homography = [0.8, 0, 48, 0, 0.8, 24, 0, 0, 1]
  const render = (map: (x: number, y: number) => Pt, cam: (c: Vec3) => Vec3) => {
    const data = new Uint8ClampedArray(W * H * 4)
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const [sx, sy] = map(x + 0.5, y + 0.5)
        const c = cam(scene(sx, sy))
        data.set([Math.round(c[0] * 255), Math.round(c[1] * 255), Math.round(c[2] * 255), 255], (y * W + x) * 4)
      }
    }
    return { width: W, height: H, data }
  }
  const src = render((x, y) => [x, y], (c) => c)
  const tgt = render((x, y) => applyH(Hinv, [x, y]), camB)
  const matches: Correspondence[] = []
  for (let i = 0; i < 120; i++) {
    const a: Pt = [rand() * W, rand() * H]
    const b = applyH(Hs, a)
    if (b[0] > 0 && b[1] > 0 && b[0] < W && b[1] < H) matches.push({ a, b })
  }
  for (let i = 0; i < 30; i++) matches.push({ a: [rand() * W, rand() * H], b: [rand() * W, rand() * H] })
  const res = suggestFromMatches(matches, src, tgt)
  const mapErr = Math.max(...res.suggestions.map((g) => Math.hypot(applyH(Hs, [g.source.x, g.source.y])[0] - g.target.x, applyH(Hs, [g.source.x, g.source.y])[1] - g.target.y)))
  const flat = res.suggestions.every((g) => sampleDisc(src, g.source.x, g.source.y, 4).spread < 0.02)
  const model = fitMatch(
    res.suggestions.map((g) => ({ source: sampleDisc(src, g.source.x, g.source.y, 4), target: sampleDisc(tgt, g.target.x, g.target.y, 5) })),
    TIGHT,
  )
  const cols = blocks.map((b) => b[4])
  const before = meanDE(cols.map((c) => [camB(c), c]))
  const after = meanDE(cols.map((c) => [applyModel(model, camB(c)), c]))
  check('geometric auto: pairs are the same physical spot', res.suggestions.length >= 5 && mapErr < 1.5, `${res.suggestions.length} pairs from ${res.planes.length} plane(s), worst ${mapErr.toFixed(2)} px off`)
  check('  ...on flat patches, not edges', flat)
  check('  ...and they fix the scene colours', after < before * 0.3, `ΔE ${before.toFixed(2)} -> ${after.toFixed(2)}`)
}

{
  // Calibration (calibrate.ts): a stand-in for an ACEScct sequence. The
  // effect sees ACEScct-like log values; after it, "Premiere" decodes them,
  // mixes the gamut, tone-maps and gamma-encodes for the display.
  const toLinear = (v: number) => (v <= 0.155251 ? (v - 0.0729055) / 10.5402377 : 2 ** (v * 17.52 - 9.72))
  const fromLinear = (l: number) => (l <= 0.0078125 ? 10.5402377 * l + 0.0729055 : (Math.log2(l) + 9.72) / 17.52)
  const tone = (x: number) => Math.max(0, (x * 1.2) / (x + 0.2))
  const gamut = [[1.45, -0.32, -0.13], [-0.08, 1.2, -0.12], [0.0, -0.1, 1.1]]
  const display = (w: Vec3): Vec3 => {
    const l = w.map(toLinear)
    return gamut.map((row) => Math.min(1, tone(row[0] * l[0] + row[1] * l[1] + row[2] * l[2]) ** (1 / 2.4))) as Vec3
  }
  // The pattern as the effect draws it (lut_engine.cpp probeColour), seen through
  // "Premiere", captured 8-bit and upside down (as a bottom-up GPU frame could be).
  const W = 1920
  const H = 1080
  const { cols, rows } = probeLayout(PROBE_N, W, H)
  const px = new Uint8ClampedArray(W * H * 4)
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const idx = Math.floor((y * rows) / H) * cols + Math.floor((x * cols) / W)
      const c = idx < PROBE_N ** 3 ? display(probeColour(PROBE_N, idx)) : display([0, 0, 0])
      px.set([Math.round(c[0] * 255), Math.round(c[1] * 255), Math.round(c[2] * 255), 255], ((H - 1 - y) * W + x) * 4)
    }
  }
  const cal = readProbe({ width: W, height: H, data: px })
  // A match made on display values: a stop down, warmer, a little less contrast.
  const match = (d: Vec3): Vec3 => cameraB(d, { exposure: -1, contrast: 0.9 })
  const lut = workingLut(cal, match, 33)
  // Footage-like working values: S-Log3 in ACEScct sits about 0.1-0.6, and
  // real colours are near neutral (±0.08 per channel is already strongly
  // saturated in ACEScct).
  let before = 0
  let after = 0
  const errs: number[] = []
  let k = 0
  const out: Vec3 = [0, 0, 0]
  for (let v = 0.15; v < 0.55; v += 0.05) {
    for (let dr = -0.08; dr <= 0.081; dr += 0.04) {
      for (let db = -0.08; db <= 0.081; db += 0.04) {
        const w: Vec3 = [v + dr, v, v + db]
        const [r, g, b] = w
        const want = match(display(w))
        sampleLutTetra(lut, r, g, b, out)
        const e = deltaE(encodedToOklab(display(out)), encodedToOklab(want))
        before += deltaE(encodedToOklab(match(w)), encodedToOklab(want)) // the display LUT applied to working values
        after += e
        errs.push(e)
        k++
      }
    }
  }
  check('calibration: reads the pattern back, upside down', cal.flipped && cal.fit > 0.95, `fit ${cal.fit.toFixed(3)}`)
  const p95 = [...errs].sort((x, y) => x - y)[Math.floor(0.95 * errs.length)]
  check('  ...and the working-space LUT shows what the match asked for', after / k < 1 && p95 < 2.5, `ΔE ${(before / k).toFixed(1)} with the display LUT -> ${(after / k).toFixed(2)} (95% under ${p95.toFixed(2)}, worst ${Math.max(...errs).toFixed(1)} on a colour the display clips)`)
  let refused = false
  try {
    readProbe({ width: 640, height: 360, data: new Uint8ClampedArray(640 * 360 * 4).map((_, i) => (i * 2654435761) % 251) })
  } catch {
    refused = true
  }
  check('  ...a frame that is not the pattern is refused', refused)
  const rec709 = { name: 'Rec. 709', isSceneReferred: false }
  check(
    '  ...Rec.709 needs none, ACEScct does, Rec.709 with linear compositing does',
    !needsCalibration({ working: rec709 }) && !needsCalibration({ working: rec709, linearComposite: false }) &&
      needsCalibration({ working: { name: 'ACEScct', isSceneReferred: true } }) && needsCalibration({ working: rec709, linearComposite: true }),
  )
  const flat = (f: (v: number) => number, noise = 0): number[] => {
    const t: number[] = []
    for (let idx = 0; idx < PROBE_N ** 3; idx++) for (const v of probeColour(PROBE_N, idx)) t.push(Math.min(1, Math.max(0, f(v) + noise * Math.sin(idx * 12.9898 + v * 78.233))))
    return t
  }
  const asCal = (table: number[]) => ({ n: PROBE_N, table, flipped: false, fit: 1 })
  check(
    '  ...a display that shows the effect as is counts as identity (capture noise too); linear light does not',
    isIdentity(asCal(flat((v) => v))) && isIdentity(asCal(flat((v) => Math.round(v * 255) / 255 + 0.4 / 255, 1 / 255))) && !isIdentity(asCal(flat((v) => v ** (1 / 2.2)))),
  )

  // A reframed clip (the bug report: 16:9 UHD footage in a 9:16 ACEScct
  // sequence). Premiere hands the effect the clip's own frame and Motion
  // puts a slice of it on screen, so a pattern over the whole clip frame
  // can't be read; placed in the slice that shows, it can.
  const SW = 1080
  const SH = 1920
  const CW = 3840
  const CH = 2160
  const shot = (g: ClipGeometry, stf = false, oldWholeFrame = false) => {
    const place = probePlacement(g, PROBE_N, stf)!
    // The effect (lut_engine.cpp probeArea/probeColour) on the frame Premiere
    // hands it: the clip's, or fitted to the sequence with Scale to Frame Size.
    const m = probeText(PROBE_N, place).split(' ').map(Number)
    if (oldWholeFrame) m.splice(2, 6, probeLayout(PROBE_N, CW, CH).cols, probeLayout(PROBE_N, CW, CH).rows, 0, 0, 1e6, 1e6)
    const f = stf ? Math.min(SW / CW, SH / CH) : 1
    const fw = Math.round(CW * f)
    const fh = Math.round(CH * f)
    const [cols, rows] = [m[2], m[3]]
    const ax0 = Math.round((m[4] / 1e6) * fw)
    const ay0 = Math.round((m[5] / 1e6) * fh)
    const ax1 = Math.max(ax0 + 1, Math.round((m[6] / 1e6) * fw))
    const ay1 = Math.max(ay0 + 1, Math.round((m[7] / 1e6) * fh))
    // Motion, as it really is (g), takes clip pixels to the screen.
    const mo = g.motion!
    const sx = (mo.uniform ? mo.scale : mo.scaleWidth) / 100
    const sy = mo.scale / 100
    const px = new Uint8ClampedArray(SW * SH * 4)
    for (let y = 0; y < SH; y++) {
      for (let x = 0; x < SW; x++) {
        const cx = Math.floor((x + 0.5 - mo.position[0] * SW) / sx + mo.anchor[0] * fw)
        const cy = Math.floor((y + 0.5 - mo.position[1] * SH) / sy + mo.anchor[1] * fh)
        let c: Vec3 = [0.3, 0.3, 0.3] // the tracks below
        if (cx >= 0 && cy >= 0 && cx < fw && cy < fh) {
          c = [0, 0, 0]
          if (cx >= ax0 && cx < ax1 && cy >= ay0 && cy < ay1) {
            const idx = Math.floor(((cy - ay0) * rows) / (ay1 - ay0)) * cols + Math.floor(((cx - ax0) * cols) / (ax1 - ax0))
            if (idx < PROBE_N ** 3) c = probeColour(PROBE_N, idx)
          }
          c = display(c)
        }
        px.set([Math.round(c[0] * 255), Math.round(c[1] * 255), Math.round(c[2] * 255), 255], (y * SW + x) * 4)
      }
    }
    return { img: { width: SW, height: SH, data: px }, place }
  }
  const reframed = (motion: Partial<NonNullable<ClipGeometry['motion']>>): ClipGeometry => ({
    sequence: { width: SW, height: SH, par: 1 },
    clip: { name: 'A001', track: 1 },
    media: { width: CW, height: CH, par: 1 },
    motion: { position: [0.5, 0.5], scale: 100, scaleWidth: 100, uniform: true, rotation: 0, anchor: [0.5, 0.5], ...motion },
  })
  const fit = (fn: () => number) => {
    try {
      return fn()
    } catch {
      return 0
    }
  }
  const asDefault = shot(reframed({}))
  const filled = shot(reframed({ scale: 100 * (SH / CH), position: [0.38, 0.5] }))
  const zoomed = shot(reframed({ scale: 140, position: [0.6, 0.45], anchor: [0.3, 0.55] }))
  const wholeFrame = fit(() => readProbe(shot(reframed({ scale: 100 * (SH / CH), position: [0.38, 0.5] }), false, true).img).fit)
  const reads = [asDefault, filled, zoomed].map((s) => fit(() => readProbe(s.img, PROBE_N, s.place).fit))
  check('calibration, reframed clip: the old whole-frame read fails', wholeFrame < 0.95, `fit ${wholeFrame.toFixed(3)}`)
  check('  ...the placed pattern reads at default Motion, filled and offset, zoomed with a moved anchor', reads.every((f) => f > 0.95), reads.map((f) => f.toFixed(3)).join(', '))
  // Smaller than the frame (fitted, letterboxed): the pattern covers only the clip.
  const boxed = shot(reframed({ scale: 100 * (SW / CW) }))
  check('  ...and a letterboxed clip, read from the strip it covers', fit(() => readProbe(boxed.img, PROBE_N, boxed.place).fit) > 0.95, `screen ${boxed.place.screen.y0.toFixed(3)}..${boxed.place.screen.y1.toFixed(3)}`)
  // Scale to Frame Size: Premiere fits the frame first; the panel's retry places for that.
  const stfGeo = reframed({ scale: 100 * (SH / CH) / Math.min(SW / CW, SH / CH), position: [0.42, 0.5] })
  const stfShot = shot(stfGeo, true)
  check('  ...and Scale to Frame Size, placed for it', fit(() => readProbe(stfShot.img, PROBE_N, stfShot.place).fit) > 0.95)
  let rotated = ''
  try {
    probePlacement(reframed({ rotation: 90 }))
  } catch (e) {
    rotated = (e as Error).message
  }
  check('  ...a rotated clip is refused, saying why', /rotated 90/.test(rotated))
  check('  ...without the clip size or Motion, the whole frame as before', probePlacement({ ...reframed({}), media: null }) === undefined && probeText(PROBE_N) === 'PMLUTP 17')
}

{
  // Face meshes: a flat 468-point sheet stands in for the mesh, seen square
  // on and turned 60° away (screen x shrinks by cos 60°, depth grows).
  const sheet = (turn: number, ox = 0): FaceMesh => {
    const pts: Pt[] = []
    const z: number[] = []
    for (let i = 0; i < 468; i++) {
      const u = (i % 22) * 4
      const v = Math.floor(i / 22) * 4
      pts.push([ox + u * Math.cos(turn), v])
      z.push(u * Math.sin(turn))
    }
    return { face: { box: [ox, 0, 88, 88], marks: [], score: 1 }, pts, z }
  }
  const square = facing(sheet(0), 200)
  const turned = facing(sheet(Math.PI / 3), 200)
  check('face mesh: facing is 1 square on, cos(angle) when turned', Math.abs(square - 1) < 1e-6 && Math.abs(turned - 0.5) < 0.02, `${square.toFixed(3)}, ${turned.toFixed(3)} at 60°`)
  const one = pairFaces([sheet(0)], [sheet(0.2)], [])
  const two = pairFaces([sheet(0), sheet(0, 500)], [sheet(0), sheet(0, 500)], [])
  check('  ...one face each pairs them; several with no plane to place them pairs none', one.length === 1 && two.length === 0)
}

{
  // Tested error flags a pair the others disagree with (here: a "blurred"
  // background pick whose target colour belongs to a different surface).
  const cam = (c: Vec3) => cameraB(c, { redShift: 0 })
  const good = sceneColours(8)
  const pairs: PairInput[] = good.map((c) => ({ source: sample(c), target: sample(cam(c)) }))
  pairs.push({ source: sample([0.45, 0.44, 0.33]), target: sample(cam([0.62, 0.62, 0.6])) })
  const tested = crossValidate(pairs)!
  const flagged = disagreeing(pairs)
  check('tested error flags the odd pair out', flagged.length === 1 && flagged[0] === 8, `flagged ${flagged.map((i) => i + 1).join(',') || 'none'}; its tested error ${tested[8].toFixed(1)}`)
  check('  ...and needs 3 pairs to say anything', crossValidate(pairs.slice(0, 2)) === null)
}

{
  // Scopes: the maths a colourist would sanity-check.
  const [yG, cbG, crG] = ycbcr(128, 128, 128)
  check('Rec.709 luma of grey, with no chroma', Math.abs(cbG) < 1e-9 && Math.abs(crG) < 1e-9 && Math.abs(yG - 128 / 255) < 1e-9)
  // Luma ramp 0..255 across 256 pixels: percentiles land where they should.
  const ramp = new Uint8ClampedArray(256 * 4)
  for (let i = 0; i < 256; i++) ramp.set([i, i, i, 255], i * 4)
  const rampIdx = pixelIndices(256, 1, 1)
  const rampPl = qualifierPlanes({ width: 256, height: 1, data: ramp })
  const st = lumaStats(rampPl, rampIdx)
  check('luma percentiles on a ramp', Math.abs(st.p05 - 5) <= 1 && Math.abs(st.p50 - 50) <= 1 && Math.abs(st.p95 - 95) <= 1, `${st.p05} / ${st.p50} / ${st.p95}`)
  check('  ...and a grey ramp has no saturation, so nothing on the hue map', st.saturation < 0.01 && hueMap(rampPl, rampIdx, 36, 16, 16).max === 0)
  // Hue map: skin lands on the skin marker, left of centre; more saturated sits higher.
  const skin = new Uint8ClampedArray([224, 172, 140, 255, 198, 134, 104, 255, 141, 85, 60, 255, 240, 130, 90, 255])
  const skinPl = qualifierPlanes({ width: 4, height: 1, data: skin })
  const skinHues = [...skinPl.hue]
  check('hue map: skin tones sit on the skin line', skinHues.every((h) => Math.abs(h - SKIN_HUE_DEG) < 12), skinHues.map((h) => h.toFixed(0)).join(', '))
  check('  ...left of centre, unsplit by the seam', hueToX(SKIN_HUE_DEG) > 0.1 && hueToX(SKIN_HUE_DEG) < 0.4 && Math.abs(xToHue(hueToX(123)) - 123) < 1e-9)
  const hm = hueMap(skinPl, pixelIndices(4, 1, 1), 36, 16, 16)
  const rowOf = (i: number) => {
    const col = Math.floor(hueToX(skinPl.hue[i]) * 36)
    for (let y = 0; y < 16; y++) if (hm.counts[y * 36 + col]) return y
    return -1
  }
  check('  ...and a more saturated orange plots higher than pale skin', rowOf(3) < rowOf(0) && rowOf(0) >= 0, `rows ${rowOf(3)} vs ${rowOf(0)}`)
  // Parade: a left-dark, right-bright frame rises left to right in every channel.
  const pd = parade(ramp, 256, rampIdx, 8, 11)
  const top = (d: (typeof pd)[0], x: number) => {
    for (let y = 0; y < d.height; y++) if (d.counts[y * d.width + x]) return y
    return -1
  }
  check('RGB parade: level up, image left to right', pd.every((d) => top(d, 0) >= 9 && top(d, 0) > top(d, 3) && top(d, 3) > top(d, 7) && top(d, 7) === 0))
  const hull = convexHull([[0, 0], [10, 0], [10, 10], [0, 10], [5, 5], [2, 8]])
  check('convex hull drops interior points', hull.length === 4 && insidePolygon(hull, 5, 5) && !insidePolygon(hull, 11, 5))
}

{
  // "Exposure only" must not change colour, even with the per-colour layer at 100%:
  // the camera here differs in white balance and reds as well as exposure.
  const cam = (c: Vec3) => cameraB(c)
  const train = sceneColours(10)
  const model = fitMatch(pairsFrom(train, cam), { ...DEFAULT_OPTIONS, globalModel: 'exposure', localStrength: 1 })
  let worst = 0
  for (const c of sceneColours(200)) {
    const t = cam(c)
    const [L0, a0, b0] = encodedToOklab(t)
    const [L1, a1, b1] = encodedToOklab(applyModel(model, t))
    if (L0 < 0.15 || L1 < 0.15 || L1 > 0.95) continue
    // Hue angle and chroma relative to lightness: what "colour" means once brightness changes.
    const dh = Math.abs(Math.atan2(b1, a1) - Math.atan2(b0, a0)) * (Math.hypot(a0, b0) > 0.02 ? 1 : 0)
    const dr = Math.abs(Math.hypot(a1, b1) / L1 - Math.hypot(a0, b0) / L0)
    worst = Math.max(worst, dr + Math.min(dh, 2 * Math.PI - dh) * 0.1)
  }
  check('Exposure-only model leaves hue and saturation alone (per-colour at 100%)', worst < 0.02, `worst colour change ${worst.toFixed(4)}`)
}

{
  // Scope ranges (Color/Gray): luma band, hue wedge across 0°, grey has no hue.
  const px = new Uint8ClampedArray([
    200, 40, 40, 255, // red: Oklab hue ~ 28°
    200, 40, 120, 255, // pink: Oklab hue ~ 358°, just under 0°/360°
    128, 128, 128, 255, // grey: no hue
    20, 20, 20, 255, // near black
  ])
  const pl = qualifierPlanes({ width: 4, height: 1, data: px })
  const out = new Uint8ClampedArray(16)
  const keepIdx = (q: Qualifier) => {
    isolate(px, pl, q, out)
    return [0, 1, 2, 3].filter((i) => out[i * 4] === px[i * 4] && out[i * 4 + 1] === px[i * 4 + 1] && out[i * 4 + 2] === px[i * 4 + 2] && !(px[i * 4] === px[i * 4 + 1] && px[i * 4 + 1] === px[i * 4 + 2]))
  }
  const redHue = pl.hue[0]
  const pinkHue = pl.hue[1]
  check('range: a hue range keeps only that colour', keepIdx({ hue: [redHue - 10, redHue + 10] }).join() === '0', `red at ${redHue.toFixed(0)}°, pink at ${pinkHue.toFixed(0)}°`)
  check('  ...a range across 0°/360° works', pinkHue > 350 && keepIdx({ hue: [350, 5] }).join() === '1')
  check('  ...and saturation limits it', keepIdx({ sat: [0, 5] }).join() === '' && keepIdx({ sat: [15, 100] }).join() === '0,1')
  const share = isolate(px, pl, { luma: [40, 60] }, out)
  check('  ...a luma band keeps only that brightness, and greys the rest by their own luma', share === 0.25 && out[8] === 128 && out[12] === Math.round(pl.y[3] * 2.55), `share ${share}`)
  check('  ...grey pixels never fall in a hue range', !inQualifier({ hue: [0, 359] }, pl.y[2], pl.hue[2], pl.sat[2]))
}

{
  // Colour setup from a saved .prproj (UXP build): shapes as Premiere 26.3 writes them.
  const group = (id: number, inner: string) => `<VideoTrackGroup ObjectID="${id}" ClassID="x" Version="13">
		<TrackGroup Version="1"></TrackGroup>
${inner}
	</VideoTrackGroup>`
  const seq = (guid: string, name: string, ref: number) =>
    `<Sequence ObjectUID="${guid}" ClassID="y" Version="11">
		<Name>${name}</Name>
		<TrackGroups Version="1">
			<TrackGroup Version="1" Index="0">
				<First>{a}</First>
				<Second ObjectRef="${ref}"/>
			</TrackGroup>
		</TrackGroups>
	</Sequence>`
  const aces = group(122, [
    '		<ColorManagementSettings>{"colorAwareEffectsEnabled":1,"enableLogColorManagement":1,"graphicsWhiteLuminance":203}</ColorManagementSettings>',
    '		<AllowLinearCompositing>false</AllowLinearCompositing>',
    '		<WorkingColorSpaceConfiguration>{"workingSpaceConfigVersion":1,"workingSpaceID":"ACEScct","workingSpaceIsLinearized":0}</WorkingColorSpaceConfiguration>',
    '		<WorkingColorSpace>{"baseColorProfile":{"colorProfileName":"ACEScct"},"baseProfileType":1}</WorkingColorSpace>',
    '		<AutoInputGamutCompressionEnabled>true</AutoInputGamutCompressionEnabled>',
  ].join('\n'))
  const rec = group(127, [
    '		<ColorManagementSettings>{"autoToneMapEnabled":true,"enableLogColorManagement":1,"graphicsWhiteLuminance":203}</ColorManagementSettings>',
    '		<OutputColorSpace>{"baseColorProfile":{"colorProfileName":"BT.709,8-bit,Display-Referred"},"baseProfileType":1}</OutputColorSpace>',
    '		<AllowLinearCompositing>true</AllowLinearCompositing>',
  ].join('\n'))
  const xml = `<PremiereData>${seq('7CF79840-aaaa', 'Sequence 01', 122)}${seq('42731dfd-bbbb', 'Interview &amp; B-roll', 127)}${aces}${rec}</PremiereData>`
  const a = sequenceColourFromProject(xml, '7cf79840-AAAA')
  check('prproj colour: an ACEScct sequence is scene-referred, its switches read', !!a && a.working.name === 'ACEScct' && a.working.isSceneReferred && a.gamutCompression && !a.autoToneMap && !a.linearComposite, JSON.stringify(a))
  const r = sequenceColourFromProject(xml, '42731dfd-bbbb')
  check('  ...no WorkingColorSpace means Rec. 709, with tone mapping and linear compositing', !!r && r.working.name === 'Rec. 709' && !r.working.isSceneReferred && r.autoToneMap && r.linearComposite && !r.gamutCompression, JSON.stringify(r))
  check('  ...found by name when the GUID is not (entities in names too)', sequenceColourFromProject(xml, null, 'Interview & B-roll')?.working.name === 'Rec. 709')
  check('  ...and null for a sequence the file does not have', sequenceColourFromProject(xml, 'nope', 'Nope') === null)
  check('  ...ACEScct needs calibrating, plain Rec. 709 does not', needsCalibration(a!) && !needsCalibration({ ...r!, linearComposite: false }))
  const off = xml.replace('"autoToneMapEnabled":true,"enableLogColorManagement":1', '"autoToneMapEnabled":true,"enableLogColorManagement":2')
  const project = (v: number) => `<ProjectSettings ObjectID="5" ClassID="ps" Version="21"><ColorManagementSettings>{"enableLogColorManagement":${v},"graphicsWhiteLuminance":203}</ColorManagementSettings></ProjectSettings>`
  const bare = xml.replace('"autoToneMapEnabled":true,"enableLogColorManagement":1,', '"autoToneMapEnabled":true,')
  check("log colour management: the sequence's own setting (1 on, 2 off), else the project's, else not known",
    logColourManagementFromProject(xml, '42731dfd-bbbb') === true && logColourManagementFromProject(off, '42731dfd-bbbb') === false &&
    logColourManagementFromProject(bare.replace('</PremiereData>', project(2) + '</PremiereData>'), '42731dfd-bbbb') === false && logColourManagementFromProject(bare, '42731dfd-bbbb') === null)
}

{
  // The effect's own report of the colour setup (core/live.ts), records as effect build 24 writes them (Premiere 27.0).
  const record = (working: string, more = '') =>
    `{"v":1,"build":24,"link":5068213,"working":${working}${more},"sdrGamma":240,"graphicsWhite":203,"clip":{"name":"111_3939.MXF","input":"Media","stream":"1012,1001,1,Full,YCC,10-bit,Scene-Referred"},"at":1796161237000}\n`
  const aces = parseLiveRecord(record('{"name":"ACEScct","icc":"","type":"SEI","primaries":1001,"transfer":900,"matrix":0,"full":true,"rgb":true,"scene":true}', ',"autoToneMap":false'))
  const rec709 = parseLiveRecord(record('{"name":"BT.709 RGB Full","icc":"","type":"SEI","primaries":1,"transfer":1,"matrix":0,"full":true,"rgb":true,"scene":false}', ',"autoToneMap":true'))
  check('live record: read as the effect writes it', !!aces && aces.link === 5068213 && aces.at === 1796161237000 && aces.working.name === 'ACEScct' && aces.working.codes?.transfer === 900 && aces.working.codes.scene && aces.autoToneMap === false && aces.clip.stream.startsWith('1012,1001'), JSON.stringify(aces))
  check('  ...and anything else is no record', parseLiveRecord('') === null && parseLiveRecord('{"v":1,"link":5') === null && parseLiveRecord('{"v":2,"link":5,"at":1}') === null && parseLiveRecord('null') === null)
  const file = { working: { name: 'Rec. 709', isSceneReferred: false, primaries: 0, transfer: 0, matrix: 0 }, autoToneMap: false, gamutCompression: true, linearComposite: true, sequence: 'Seq' }
  const a = withLive(file, aces!)
  check('live: an unsaved change to ACEScct replaces the file\'s Rec. 709, and says what the file had', a.live === true && a.working.name === 'ACEScct' && a.working.isSceneReferred && a.saved?.working.name === 'Rec. 709' && a.gamutCompression && a.linearComposite && a.sequence === 'Seq' && needsCalibration(a), JSON.stringify(a))
  const same = withLive(file, parseLiveRecord(record('{"name":"BT.709 RGB Full","icc":"","type":"SEI","primaries":1,"transfer":1,"matrix":0,"full":true,"rgb":true,"scene":false}', ',"autoToneMap":false'))!)
  check('  ...a report that agrees leaves the setup and its key as the file has them', same.live === true && same.saved === undefined && setupKey(same) === setupKey(file) && same.working === file.working)
  const tone = withLive(file, rec709!)
  check('  ...tone mapping alone counts as a change', tone.working === file.working && tone.autoToneMap && tone.saved?.autoToneMap === false && setupKey(tone) !== setupKey(file))
  const back = withLive(a, parseLiveRecord(record('{"name":"BT.709 RGB Full","icc":"","type":"SEI","primaries":1,"transfer":1,"matrix":0,"full":true,"rgb":true,"scene":false}', ',"autoToneMap":false'))!)
  check('  ...a later report is taken from what the file said, not from the earlier report', back.working.name === 'Rec. 709' && back.saved === undefined && setupKey(back) === setupKey(file), JSON.stringify(back))
  const acesFile = { ...file, working: { name: 'ACEScct', isSceneReferred: true, primaries: 0, transfer: 0, matrix: 0 } }
  check('  ...the same working space keeps the file\'s key, so its calibration is found again', setupKey(withLive(acesFile, aces!)) === setupKey(acesFile))
  const noName = parseLiveRecord(record('{"name":"","icc":"","type":"SEI","primaries":1,"transfer":1,"matrix":0,"full":true,"rgb":true,"scene":false}'))!
  const icc = parseLiveRecord(record('{"name":"","icc":"ACEScct","type":"SEI","primaries":1001,"transfer":900,"matrix":0,"full":true,"rgb":true,"scene":true}'))!
  const nothing = parseLiveRecord(record('{"name":"","icc":"","type":"undefined"}'))!
  check('  ...without the media node\'s name: Rec. 709 from its codes, else the profile\'s name, else nothing is changed',
    liveSetup(acesFile, noName)?.working.name === 'Rec. 709' && liveSetup(file, icc)?.working.name === 'ACEScct' && liveSetup(file, nothing) === null && withLive(file, nothing) === file)
}

{
  // Clips from a saved .prproj (UXP build): Scale to Frame Size and media colour, shapes as Premiere 26.3 writes them.
  const item = (id: number, sub: number, start: number | null, end: number, chain?: number) => `	<VideoClipTrackItem ObjectID="${id}" ClassID="c" Version="8">
		<ClipTrackItem Version="8">
${chain ? `			<ComponentOwner Version="1"><Components ObjectRef="${chain}"/></ComponentOwner>\n` : ''}
			<TrackItem Version="4">
				<Node Version="1"><ID>1</ID></Node>
${start === null ? '' : `				<Start>${start}</Start>\n`}				<End>${end}</End>
			</TrackItem>
			<SubClip ObjectRef="${sub}"/>
		</ClipTrackItem>
	</VideoClipTrackItem>`
  const sub = (id: number, clip: number, name: string) => `	<SubClip ObjectID="${id}" ClassID="s" Version="6"><Clip ObjectRef="${clip}"/><Name>${name}</Name></SubClip>`
  const clip = (id: number, source: number, stf: boolean) => `	<VideoClip ObjectID="${id}" ClassID="v" Version="11">
		<Clip Version="18"><Source ObjectRef="${source}"/><InPoint>0</InPoint></Clip>
${stf ? '		<ScaleToFramePolicy>1</ScaleToFramePolicy>\n' : ''}	</VideoClip>`
  const source = (id: number, media: string) => `	<VideoMediaSource ObjectID="${id}" ClassID="m" Version="2"><MediaSource Version="4"><Content Version="10"></Content><Media ObjectURef="${media}"/></MediaSource></VideoMediaSource>`
  const media = (uid: string, stream: number) => `	<Media ObjectUID="${uid}" ClassID="md" Version="30"><VideoStream ObjectRef="${stream}"/><Title>x</Title></Media>`
  const stream = (id: number, original: string, override?: string) => `	<VideoStream ObjectID="${id}" ClassID="vs" Version="22">
${override ? `		<OverriddenColorSpace>{"baseColorProfile":{"colorProfileName":"${override}"},"baseProfileType":1}</OverriddenColorSpace>\n` : ''}		<OriginalColorSpace>{"baseColorProfile":{"colorProfileData":"AQAAAP////8=","colorProfileName":"${original}"},"baseProfileType":1}</OriginalColorSpace>
${override ? '		<IsColorSpacOverridden>true</IsColorSpacOverridden>\n' : ''}	</VideoStream>`
  const track = (uid: string, items: number[]) => `	<VideoClipTrack ObjectUID="${uid}" ClassID="t" Version="1"><ClipTrack Version="2">
			<ClipItems Version="3"><TrackItems Version="1">${items.map((r, i) => `<TrackItem Index="${i}" ObjectRef="${r}"/>`).join('')}</TrackItems></ClipItems>
			<TransitionItems Version="3"><TrackItems Version="1"><TrackItem Index="0" ObjectRef="999"/></TrackItems></TransitionItems>
		</ClipTrack></VideoClipTrack>`
  const chain = (id: number, comps: number[]) => `	<VideoComponentChain ObjectID="${id}" ClassID="cc" Version="3"><ComponentChain Version="3"><Components Version="1">${comps.map((c, i) => `<Component Index="${i}" ObjectRef="${c}"/>`).join('')}</Components></ComponentChain></VideoComponentChain>`
  const filter = (id: number, match: string, param: number) => `	<VideoFilterComponent ObjectID="${id}" ClassID="f" Version="9"><Component Version="7"><Params Version="1"><Param Index="0" ObjectRef="${param}"/></Params><DisplayName>x</DisplayName></Component><MatchName>${match}</MatchName></VideoFilterComponent>`
  const blob = (id: number, text: string) => `	<ArbVideoComponentParam ObjectID="${id}" ClassID="a" Version="3"><ArbComponentParam Version="2"><Name>Blob</Name><StartKeyframeValue Encoding="base64">${Buffer.from(text).toString('base64')}</StartKeyframeValue></ArbComponentParam></ArbVideoComponentParam>`
  // Premiere 27 Color Mode Effects: a CompoundComponent (no MatchName) whose chain holds operations and groups.
  const compound = (id: number, chain: number, muted = false) => `	<CompoundComponent ObjectID="${id}" ClassID="cc" Version="1"><ComponentOwner Version="1"><Components ObjectRef="${chain}"/></ComponentOwner><Component Version="7"><Node Version="1"><Properties Version="1">${muted ? '<Color.ComponentMuteStateKey>true</Color.ComponentMuteStateKey>' : ''}</Properties></Node><ID>1</ID></Component><CompoundComponentType>65538</CompoundComponentType></CompoundComponent>`
  const op = (id: number, match: string, display: string, instance?: string, muteKey?: boolean) => `	<VideoFilterComponent ObjectID="${id}" ClassID="f" Version="9"><Component Version="7"><Node Version="1"><Properties Version="1">${muteKey === undefined ? '' : `<Color.ComponentMuteStateKey>${muteKey}</Color.ComponentMuteStateKey>`}</Properties></Node><Params Version="1"></Params><ID>2</ID><DisplayName>${display}</DisplayName>${instance ? `<InstanceName>${instance}</InstanceName>` : ''}</Component><MatchName>${match}</MatchName></VideoFilterComponent>`
  const opWith = (id: number, match: string, display: string, params: Array<[number, string, string]>, instance?: string, keyed = false) =>
    `	<VideoFilterComponent ObjectID="${id}" ClassID="f" Version="9"><Component Version="7"><Params Version="1">${params.map(([pid], i) => `<Param Index="${i}" ObjectRef="${pid}"/>`).join('')}</Params><DisplayName>${display}</DisplayName>${instance ? `<InstanceName>${instance}</InstanceName>` : ''}</Component><MatchName>${match}</MatchName></VideoFilterComponent>\n` +
    params.map(([pid, name, v]) => `	<VideoComponentParam ObjectID="${pid}" ClassID="p" Version="10"><ComponentParam Version="1"><Name>${name}</Name>${keyed ? '<IsTimeVarying>true</IsTimeVarying>' : ''}</ComponentParam><StartKeyframe>-91445760000000000,${v},0,0,0,0,0,0</StartKeyframe></VideoComponentParam>`).join('\n')
  // A nested object can carry a top-level object's ID, and come first (Premiere 26.3: a bin StringColumn 120 ahead of VideoTrackGroup 120).
  const xml = `<PremiereData>
	<Project ObjectID="1" ClassID="p" Version="1"><Node Version="1"><Properties Version="1">
					<StringColumn ObjectID="50" ClassID="sc" Version="1"><Column.Name>Content Credentials</Column.Name></StringColumn>
				</Properties></Node></Project>
	<Sequence ObjectUID="seq-1" ClassID="y" Version="12"><Name>Edit</Name><TrackGroups Version="1"><TrackGroup Version="1" Index="0"><First>{a}</First><Second ObjectRef="50"/></TrackGroup></TrackGroups></Sequence>
	<VideoTrackGroup ObjectID="50" ClassID="g" Version="13"><TrackGroup Version="1"><Tracks Version="1"><Track Index="0" ObjectURef="t-1"/><Track Index="1" ObjectURef="t-2"/></Tracks></TrackGroup><ComponentOwner Version="1"><Components ObjectRef="74"/></ComponentOwner></VideoTrackGroup>
${track('t-1', [10])}
${track('t-2', [11, 12])}
${item(10, 20, null, 1000, 70)}
${item(11, 21, 100, 500, 71)}
${chain(70, [80, 81])}
${chain(71, [82, 83])}
${compound(83, 72)}
${chain(72, [84, 85, 300, 301, 302])}
${opWith(300, 'AE.ADBE Unsharp Mask2', 'Unsharp Mask', [[310, 'Amount', '0.'], [311, 'Radius', '1.']])}
${opWith(301, 'AE.ADBE Color Shift', 'Color Shift', [[312, 'Sat Shift', 'false'], [313, 'Hue Shift', 'true'], [314, 'Lum Shift', 'false']])}
${opWith(302, 'AE.ADBE LUT Transform', 'LUT Transform', [[315, 'Intensity', '0.']], 'Faded', true)}
${op(84, 'AE.ADBE LUT Transform', 'LUT Transform', 'Creative &amp; Log')}
${compound(85, 73, true)}
${chain(73, [86])}
${op(86, 'AE.ADBE Color And Contrast', 'Color And Contrast')}
${chain(74, [87])}
${compound(87, 75)}
${chain(75, [88])}
${op(88, 'AE.ADBE LUT Transform', 'LUT Transform', '1_SGamut3CineSLog3_To_LC-709', false)}
${filter(80, 'AE.ADBE Lumetri', 90)}
${filter(81, 'AE.ADBE Gaussian Blur 2', 91)}
${filter(82, 'AE.ADBE Lumetri', 92)}
${blob(90, '<Lumetri>\n  <LUT>""</LUT>\n  <__Preset>"C:\\Program Files\\Adobe\\Common\\LUTs\\Creative\\1_SGamut3CineSLog3_To_LC-709.cube"</__Preset>\n  <LUT>"C:\\Program Files\\Adobe\\Common\\LUTs\\Creative\\1_SGamut3CineSLog3_To_LC-709.cube"</LUT>\n</Lumetri>')}
${blob(91, '')}
${blob(92, '')}
${item(12, 22, 600, 900)}
${sub(20, 30, 'A001.MXF')}
${sub(21, 31, 'C0779.MP4')}
${sub(22, 32, 'Title &amp; logo')}
${clip(30, 40, false)}
${clip(31, 41, true)}
${clip(32, 42, false)}
${source(40, 'm-1')}
${source(41, 'm-2')}
	<SequenceSource ObjectID="42" ClassID="ss" Version="1"><Sequence ObjectURef="seq-1"/></SequenceSource>
${media('m-1', 60)}
${media('m-2', 61)}
${stream(60, 'Sony S-Log3/S-Gamut3.Cine')}
${stream(61, '1012,1001,1,Full,YCC,10-bit,Scene-Referred', 'Rec. 709')}
</PremiereData>`
  const clips = sequenceClipsFromProject(xml, 'seq-1')
  const [a, b, c] = clips ?? []
  check('prproj clips: every video clip, by track, start (absent = 0) and end, past a nested object with the same ID', clips?.length === 3 && a.track === 1 && a.start === 0 && a.end === 1000 && b.track === 2 && b.start === 100 && c.start === 600, JSON.stringify(clips))
  check('  ...Scale to Frame Size from ScaleToFramePolicy', !a.scaleToFrame && b.scaleToFrame && !c.scaleToFrame)
  check('  ...the detected colour space, scene-referred for log', a.media?.name === 'Sony S-Log3/S-Gamut3.Cine' && a.media.sceneReferred && !a.media.overridden, JSON.stringify(a.media))
  check('  ...an override wins over what was detected', b.media?.name === 'Rec. 709' && !b.media.sceneReferred && b.media.overridden, JSON.stringify(b.media))
  check('  ...a nest has no media colour; names lose their entities', c.media === null && c.name === 'Title & logo')
  check('  ...Lumetri LUTs from its settings (empty and preset entries skipped), other effects not counted', a.lumetri === 1 && a.luts.length === 1 && a.luts[0].endsWith('\\1_SGamut3CineSLog3_To_LC-709.cube'), JSON.stringify([a.lumetri, a.luts]))
  check('  ...an untouched Lumetri has no LUT; no effects, no Lumetri', b.lumetri === 1 && !b.luts.length && c.lumetri === 0 && !c.luts.length)
  // Premiere writes a value several parameters share once, and elsewhere only its hash.
  const held = /<StartKeyframeValue Encoding="base64">(PEx1[^<]+)<\/StartKeyframeValue>/.exec(xml)!
  const none = '<Name>Blob</Name><StartKeyframeValue Encoding="base64"></StartKeyframeValue>'
  const shared = xml
    .replace(held[0], `<StartKeyframeValue Encoding="base64" BinaryHash="h-1">${held[1]}</StartKeyframeValue>`)
    .replace(none, '<Name>Blob</Name><StartKeyframeValue Encoding="base64" BinaryHash="h-2"/>')
    .replace(none, '<Name>Blob</Name><StartKeyframeValue Encoding="base64" BinaryHash="h-1"/>')
  const [a2, b2] = sequenceClipsFromProject(shared, 'seq-1') ?? []
  check('  ...Lumetri settings held elsewhere in the file and named here by their hash; an unknown hash is no LUT', a2?.luts.length === 1 && b2?.luts.length === 1 && b2.luts[0] === a2.luts[0], JSON.stringify([a2?.luts, b2?.luts]))
  // A Color And Contrast operation at its defaults, but for its Balance wheels (binary, shared by hash like the Lumetri's settings).
  const wheelAtRest = 'AAAAAAAAAAAAAAAAAADgPwAAAAAAAAAA'
  const sliders: Array<[number, string, string]> = [[410, 'Exposure', '0.'], [411, 'Saturation', '1.'], [412, 'Contrast', '1.'], [413, 'Black', '0.'], [414, 'Temperature', '0.'], [415, 'Tint', '0.']]
  const wheels = (values: string[]) => {
    const ids = [...sliders.map((s) => s[0]), ...values.map((_, i) => 420 + i)]
    const x = `<PremiereData>
	<Sequence ObjectUID="seq-9" ClassID="y" Version="12"><Name>S</Name><TrackGroups Version="1"><TrackGroup Version="1" Index="0"><First>{a}</First><Second ObjectRef="400"/></TrackGroup></TrackGroups></Sequence>
	<VideoTrackGroup ObjectID="400" ClassID="g" Version="13"><ComponentOwner Version="1"><Components ObjectRef="401"/></ComponentOwner></VideoTrackGroup>
${chain(401, [402])}
${compound(402, 403)}
${chain(403, [404])}
	<VideoFilterComponent ObjectID="404" ClassID="f" Version="9"><Component Version="7"><Params Version="1">${ids.map((id, i) => `<Param Index="${i}" ObjectRef="${id}"/>`).join('')}</Params><DisplayName>Color And Contrast</DisplayName></Component><MatchName>AE.ADBE Color And Contrast</MatchName></VideoFilterComponent>
${sliders.map(([id, name, v]) => `	<VideoComponentParam ObjectID="${id}" ClassID="p" Version="10"><ComponentParam Version="1"><Name>${name}</Name></ComponentParam><StartKeyframe>-91445760000000000,${v},0,0,0,0,0,0</StartKeyframe></VideoComponentParam>`).join('\n')}
${values.map((v, i) => `	<ArbVideoComponentParam ObjectID="${420 + i}" ClassID="a" Version="3">\n		<Name>Balance</Name>\n		<StartKeyframePosition>-91445760000000000</StartKeyframePosition>\n		${v}\n	</ArbVideoComponentParam>`).join('\n')}
</PremiereData>`
    return sequenceColorModeFromProject(x, 'seq-9')?.[0]?.untouched
  }
  const heldWheel = (v: string, hash: string) => `<StartKeyframeValue Encoding="base64" BinaryHash="${hash}">${v}</StartKeyframeValue>`
  const sharedWheel = (hash: string) => `<StartKeyframeValue Encoding="base64" BinaryHash="${hash}"/>`
  check('  ...Color And Contrast with every slider and Balance wheel at rest does nothing (wheels held or named by hash)', wheels([heldWheel(wheelAtRest, 'w-1'), sharedWheel('w-1'), sharedWheel('w-1')]) === true && wheels([]) === true)
  check('  ...a moved Balance wheel changes the picture, held or by hash; so does one that can\'t be read', wheels([heldWheel(wheelAtRest, 'w-1'), heldWheel('AAAAAAAA8D8AAAAAAADgPwAAAAAAAAAA', 'w-2')]) === false && wheels([heldWheel('AAAAAAAA8D8AAAAAAADgPwAAAAAAAAAA', 'w-2'), sharedWheel('w-2')]) === false && wheels([sharedWheel('w-3')]) === false)
  const cmShape = (b.colorMode ?? []).map((o) => [o.name, o.lut, o.muted])
  check('  ...Color Mode operations in order, groups flattened, a LUT Transform by its LUT, a toggled-off group mutes its operations', JSON.stringify(cmShape.slice(0, 2)) === JSON.stringify([['Creative & Log', 'Creative & Log', false], ['Color And Contrast', null, true]]), JSON.stringify(b.colorMode))
  const untouched = (b.colorMode ?? []).map((o) => o.untouched)
  check('  ...operations at their defaults are untouched; one parameter off its default, a keyframed one, or an unread kind is not', JSON.stringify(untouched) === JSON.stringify([false, false, true, false, false]), JSON.stringify(untouched))
  check('  ...no Color Mode Effect: null', a.colorMode === null && c.colorMode === null)
  const seqCm = sequenceColorModeFromProject(xml, 'seq-1')
  check("  ...the sequence's own Color Mode Effect, on its video track group", seqCm?.length === 1 && seqCm[0].lut === '1_SGamut3CineSLog3_To_LC-709' && !seqCm[0].muted && sequenceColorModeFromProject(xml, 'nope') === null, JSON.stringify(seqCm))
  check('  ...found by name too, null for a sequence the file does not have', sequenceClipsFromProject(xml, null, 'Edit')?.length === 3 && sequenceClipsFromProject(xml, 'nope', 'Nope') === null)
  const coded = describeColourSpace('1012,1001,1,Full,YCC,10-bit,Scene-Referred')
  const unknown = describeColourSpace('9,9,1,Full,YCC,10-bit,Scene-Referred')
  check('colour space names: code points named when known, else by how they are referred', coded.name === 'Sony S-Log3/S-Gamut3.Cine' && coded.sceneReferred && unknown.sceneReferred && /scene-referred/.test(unknown.name), JSON.stringify([coded, unknown]))
  check('  ...display-referred spaces are not scene-referred', !describeColourSpace('BT.709,8-bit,Display-Referred').sceneReferred && describeColourSpace('BT.709,8-bit,Display-Referred').name === 'BT.709' && !describeColourSpace('Rec. 2100 HLG').sceneReferred && describeColourSpace('ARRI LogC3').sceneReferred)
}

{
  // Premiere's PNGs carry cICP; the panel drops colour chunks so every Chromium decodes the values written.
  const chunk = (type: string, data: number[]) => {
    const len = data.length
    return [len >>> 24, (len >>> 16) & 255, (len >>> 8) & 255, len & 255, ...[...type].map((c) => c.charCodeAt(0)), ...data, 1, 2, 3, 4]
  }
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...chunk('IHDR', Array(13).fill(7)), ...chunk('cICP', [1, 1, 0, 1]), ...chunk('pHYs', Array(9).fill(5)), ...chunk('IDAT', [9, 9, 9]), ...chunk('IEND', [])])
  const out = stripColourChunks(png)
  const types = (b: Uint8Array) => {
    const t: string[] = []
    for (let i = 8; i + 12 <= b.length; ) {
      const len = (b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]
      t.push(String.fromCharCode(b[i + 4], b[i + 5], b[i + 6], b[i + 7]))
      i += 12 + len
    }
    return t.join(',')
  }
  check('PNG colour chunks: cICP dropped, the rest kept in order', types(out) === 'IHDR,pHYs,IDAT,IEND' && out.length === png.length - 16, types(out))
  check('  ...a PNG without them, or not a PNG, comes back as is', stripColourChunks(out) === out && stripColourChunks(new Uint8Array([1, 2, 3])).length === 3)
}

{
  // Color Mode (Premiere 27) and log conversions: what each frame had, and what renders after ProMatch.
  const slog = { name: 'Sony S-Log3/S-Gamut3.Cine', sceneReferred: true }
  const lutOp = (name: string, muted = false): ColorModeOp => ({ name, kind: 'AE.ADBE LUT Transform', lut: name, muted })
  const grade: ColorModeOp = { name: 'Color And Contrast', kind: 'AE.ADBE Color And Contrast', lut: null, muted: false }
  const lumLut = { name: 'A', effects: ['Lumetri Color'], lumetri: 1, luts: ['C:\\L\\x.cube'], colorMode: false, colorModeOps: [], media: slog }
  const lumEmpty = { name: 'B', effects: ['Lumetri Color'], lumetri: 1, luts: [], colorMode: false, colorModeOps: [], media: slog }
  const bare = { name: 'B', effects: [], colorMode: false, colorModeOps: [], media: slog }
  const cmLut = { name: 'B', effects: [], colorMode: true, colorModeOps: [lutOp('x')], media: slog }
  const cmLutOff = { name: 'B', effects: [], colorMode: true, colorModeOps: [lutOp('x', true)], media: slog }
  const cmUnknown = { name: 'B', effects: [], colorMode: true, media: slog }
  check('log check: a Lumetri LUT on one side, an empty Lumetri on the other: the other is still log', checkLogConversion(lumLut, lumEmpty, null)?.kind === 'unconverted' && (checkLogConversion(lumLut, lumEmpty, null) as { bare: string }).bare === 'target')
  check('  ...a Color Mode LUT Transform is a conversion; one toggled off is not', checkLogConversion(lumLut, cmLut, null) === null && checkLogConversion(cmLut, bare, null)?.kind === 'unconverted' && checkLogConversion(lumLut, cmLutOff, null)?.kind === 'unconverted')
  check('  ...a Color Mode Effect ProMatch cannot see into: no verdict', checkLogConversion(lumLut, cmUnknown, null) === null)
  check('  ...Lumetri LUTs unknown (not saved since): any effect counts, as before', checkLogConversion(lumLut, { ...lumEmpty, luts: null }, null) === null)
  const twice = checkLogConversion(lumLut, bare, [lutOp('seq')])
  check('  ...the sequence converts: a clip LUT on one side only may be a second conversion', twice?.kind === 'twice' && (twice as { clip: string }).clip === 'source', JSON.stringify(twice))
  check('  ...the sequence converts, neither or both clips have a LUT: fine; a toggled-off sequence LUT converts nothing', checkLogConversion(bare, bare, [lutOp('seq')]) === null && checkLogConversion(lumLut, cmLut, [lutOp('seq')]) === null && checkLogConversion(lumLut, bare, [lutOp('seq', true)])?.kind === 'unconverted')
  const auto = checkLogConversion(lumLut, bare, null, true)
  check('  ...Premiere converts log itself (log setting on): a bare clip is converted, a LUT on the other may be a second conversion', auto?.kind === 'twice' && (auto as { by: string; clip: string }).by === 'premiere' && (auto as { clip: string }).clip === 'source' && checkLogConversion(bare, bare, null, true) === null, JSON.stringify(auto))
  const setLog = { ...bare, name: 'S', media: { ...slog, overridden: true } }
  check('  ...a colour space set by hand to log is converted by Premiere whatever the setting', checkLogConversion(setLog, bare, null, false)?.kind === 'unconverted' && (checkLogConversion(setLog, bare, null, false) as { bare: string }).bare === 'target')
  check('  ...display-referred media: no check', checkLogConversion({ ...lumLut, media: { name: 'Rec. 709', sceneReferred: false } }, { ...bare, media: { name: 'Rec. 709', sceneReferred: false } }, null) === null)
  check('Color Mode after ProMatch: the sequence\'s or the target\'s operations that render, or one ProMatch cannot see into', colorModeAfter([lutOp('seq')], bare) && colorModeAfter(null, cmLut) && colorModeAfter(null, cmUnknown) && colorModeAfter(null, { ...cmLut, colorModeOps: [grade] }))
  check('  ...nothing, or everything toggled off: no calibration for it, and no key', !colorModeAfter(null, bare) && !colorModeAfter([lutOp('seq', true)], cmLutOff) && colorModeKey(null, bare) === '')
  const unsharp: ColorModeOp = { name: 'Unsharp Mask', kind: 'AE.ADBE Unsharp Mask2', lut: null, muted: false }
  check('  ...detail-only operations (Texture, Unsharp Mask) and untouched ones change no colour', activeOps([unsharp, { ...grade, untouched: true }, lutOp('x')]).length === 1 && !colorModeAfter(null, { ...cmLut, colorModeOps: [unsharp, { ...grade, untouched: true }] }))
  check('  ...said as LUTs by name and the rest as a grade', colorModePhrase("C0779's", [lutOp('L')]) === "the L LUT in C0779's Color Mode" && colorModePhrase("C0779's", [grade]) === "C0779's Color Mode grade" && colorModePhrase("the sequence's", [grade, lutOp('L')]) === "the sequence's Color Mode grade and L LUT")
  check('  ...calibrations measured through different Color Mode are kept apart', colorModeKey([lutOp('seq')], bare) !== colorModeKey([lutOp('seq2')], bare) && colorModeKey(null, cmLut) !== colorModeKey(null, { ...cmLut, colorModeOps: [grade] }))
}

captureFitTests(check)

console.log(failures ? `\n${failures} FAILED` : '\nall passed')
process.exit(failures ? 1 : 0)
