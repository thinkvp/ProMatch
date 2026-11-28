/**
 * PNG byte handling the panel needs in any browser (no DOM).
 */

/** PNG chunks that describe colour, which a browser may convert by. */
const COLOUR_CHUNKS = new Set(['cICP', 'iCCP', 'gAMA', 'cHRM', 'sRGB', 'mDCV', 'cLLI'])

/**
 * The PNG without its colour-describing chunks, so it decodes to the values
 * written. Premiere's frame exports carry cICP (BT.709 primaries and
 * transfer, full range); the UXP build's WebView (Chromium 155) converts by
 * it, turning darks about 10 levels darker, where CEP's Chromium 99 ignored
 * it. The panel's maths takes the values as written (tested 26.3: fitted
 * captures differed by 10 levels until this). Unchanged if it isn't a PNG.
 */
export function stripColourChunks(bytes: Uint8Array): Uint8Array {
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
  if (bytes.length < 8 || sig.some((v, i) => bytes[i] !== v)) return bytes
  const keep: Array<[number, number]> = [[0, 8]]
  let dropped = false
  for (let i = 8; i + 12 <= bytes.length; ) {
    const len = ((bytes[i] << 24) | (bytes[i + 1] << 16) | (bytes[i + 2] << 8) | bytes[i + 3]) >>> 0
    const type = String.fromCharCode(bytes[i + 4], bytes[i + 5], bytes[i + 6], bytes[i + 7])
    const end = i + 12 + len
    if (end > bytes.length) return bytes // damaged: leave it to the decoder
    if (COLOUR_CHUNKS.has(type)) dropped = true
    else keep.push([i, end])
    i = end
  }
  if (!dropped) return bytes
  const out = new Uint8Array(keep.reduce((n, [a, b]) => n + b - a, 0))
  let o = 0
  for (const [a, b] of keep) {
    out.set(bytes.subarray(a, b), o)
    o += b - a
  }
  return out
}
