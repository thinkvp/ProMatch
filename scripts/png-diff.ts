/*
 * Pixel difference of two PNGs (RGB, alpha ignored), for comparing captures
 * (e.g. the CEP and UXP builds' frames of the same playhead).
 * Run: npx tsx scripts/png-diff.ts a.png b.png
 */
import { readPng } from './png.ts'

const [fa, fb] = process.argv.slice(2)
if (!fa || !fb) {
  console.error('usage: npx tsx scripts/png-diff.ts a.png b.png')
  process.exit(2)
}
const a = readPng(fa)
const b = readPng(fb)
console.log(`${a.width}x${a.height} vs ${b.width}x${b.height}`)
if (a.width !== b.width || a.height !== b.height) process.exit(1)
let max = 0
let sum = 0
let differing = 0
for (let i = 0; i < a.data.length; i += 4) {
  let px = 0
  for (let c = 0; c < 3; c++) {
    const d = Math.abs(a.data[i + c] - b.data[i + c])
    px = Math.max(px, d)
    sum += d
  }
  if (px) differing++
  max = Math.max(max, px)
}
const n = a.width * a.height
console.log(`max ${max}/255, mean ${(sum / (n * 3)).toFixed(4)}, ${((differing / n) * 100).toFixed(2)}% of pixels differ`)
