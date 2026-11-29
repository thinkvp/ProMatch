/*
 * Build the UXP plugin into dist-uxp/, the folder UXP Developer Tools loads
 * (Add Plugin -> dist-uxp/manifest.json -> Load):
 *
 *   manifest.json, index.html   uxp/ (version from package.json, or
 *                               PROMATCH_UXP_VERSION for a test build: a
 *                               reinstall of the same version keeps old files)
 *   host.js                     src/uxp bundled: the plugin's side of the bridge
 *   panel/                      the CEP panel's runtime files, unchanged: it
 *                               runs inside the plugin's WebView
 *
 * Builds the panel first (esbuild.mjs), so dist/panel.js is current and its
 * version label (Log header) says the same as the manifest.
 * Run: npm run build:uxp   (add --watch to rebuild host.js on change)
 */
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { build, context } from 'esbuild'

const OUT = 'dist-uxp'
const version = process.env.PROMATCH_UXP_VERSION || JSON.parse(readFileSync('package.json', 'utf8')).version
if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`UXP versions are x.y.z numbers, not ${version}`)

execFileSync(process.execPath, ['esbuild.mjs'], { stdio: 'inherit', env: { ...process.env, PROMATCH_VERSION: version } })

rmSync(OUT, { recursive: true, force: true })
mkdirSync(`${OUT}/panel/dist`, { recursive: true })

const manifest = JSON.parse(readFileSync('uxp/manifest.json', 'utf8'))
manifest.version = version
writeFileSync(`${OUT}/manifest.json`, JSON.stringify(manifest, null, 2))
cpSync('uxp/index.html', `${OUT}/index.html`)

// The panel as CEP ships it, minus CSInterface (no CEP in a WebView).
cpSync('index.html', `${OUT}/panel/index.html`)
cpSync('css', `${OUT}/panel/css`, { recursive: true })
cpSync('dist/panel.js', `${OUT}/panel/dist/panel.js`)
mkdirSync(`${OUT}/panel/vendor`, { recursive: true })
for (const f of ['opencv.js', 'face_detection_yunet_2023mar.onnx', 'face_landmark.tflite']) {
  if (!existsSync(`vendor/${f}`)) throw new Error(`vendor/${f} is missing: run npm install and npm run build`)
  cpSync(`vendor/${f}`, `${OUT}/panel/vendor/${f}`)
}
const html = readFileSync(`${OUT}/panel/index.html`, 'utf8').replace(/\s*<script src="vendor\/CSInterface\.js"><\/script>/, '')
writeFileSync(`${OUT}/panel/index.html`, html)

/** @type {import('esbuild').BuildOptions} */
const options = {
  entryPoints: ['src/uxp/main.ts'],
  outfile: `${OUT}/host.js`,
  bundle: true,
  format: 'iife',
  platform: 'neutral',
  // UXP's own JS engine, not the WebView's Chromium: stay conservative.
  target: 'es2019',
  // UXP's built-in modules, require()d at run time.
  external: ['premierepro', 'uxp', 'fs', 'os'],
  logLevel: 'info',
  charset: 'utf8',
}

if (process.argv.includes('--watch')) {
  const ctx = await context(options)
  await ctx.watch()
  console.log(`[uxp] watching src/uxp; reload the plugin in UXP Developer Tools to pick up changes`)
} else {
  await build(options)
  console.log(`[uxp] ${OUT}/ ready (v${version}): load ${OUT}/manifest.json in UXP Developer Tools`)
}
