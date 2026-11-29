/*
 * Build the Windows installer: release/ProMatch-<version>-win-setup.exe.
 *
 *   npm run package:win
 *
 * 1. Takes the effect from native/out/ProMatch.aex (build it first, native/PLAN.md).
 * 2. Packages the UXP panel as a .ccx (scripts/package-uxp.mjs); the installer
 *    hands it to Adobe's plugin installer for the signed-in user.
 * 3. Compiles installer/windows/ProMatch.iss with Inno Setup's ISCC.
 *
 * PROMATCH_UXP_VERSION=0.3.215 gives a test build its own version (the panel
 * and the installer both carry it): Adobe's installer keeps a plugin's old
 * files when the same version is installed again.
 */
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { reflowLicence } from './licence.mjs'

const ROOT = resolve('.')
const STAGE = join(ROOT, 'release', 'stage')
const PANEL = join(STAGE, 'panel')
const EFFECT = join(STAGE, 'effect')
const pkgVersion = JSON.parse(readFileSync('package.json', 'utf8')).version
const version = process.env.PROMATCH_UXP_VERSION || pkgVersion
const AEX = join(ROOT, 'native', 'out', 'ProMatch.aex')

function fail(msg) {
  console.error(`package-win: ${msg}`)
  process.exit(1)
}

function run(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, { stdio: 'inherit', ...opts })
  if (res.error) fail(`${cmd}: ${res.error.message}`)
  if (res.status !== 0) fail(`${cmd} exited with code ${res.status}`)
}

function findTool(envVar, name, candidates) {
  if (process.env[envVar] && existsSync(process.env[envVar])) return process.env[envVar]
  for (const c of candidates) if (c && existsSync(c)) return c
  const where = spawnSync('where', [name], { encoding: 'utf8' })
  return where.status === 0 ? where.stdout.split(/\r?\n/)[0].trim() : null
}

if (!existsSync(AEX)) fail(`${AEX} is missing. Build the effect first (native/PLAN.md).`)
// Every file under native/src (headers and GPU kernels too): a stale effect is easy to ship by mistake.
const newestSource = Math.max(...readdirSync(join(ROOT, 'native', 'src'), { recursive: true }).map((f) => statSync(join(ROOT, 'native', 'src', f)).mtimeMs))
if (statSync(AEX).mtimeMs < newestSource) {
  if (!process.env.PROMATCH_ALLOW_STALE_AEX) fail('ProMatch.aex is older than native/src. Rebuild it (native/PLAN.md), or set PROMATCH_ALLOW_STALE_AEX=1.')
  console.warn('package-win: ProMatch.aex is older than native/src (PROMATCH_ALLOW_STALE_AEX is set).')
}

// The changelog section for this version, for `gh release create --notes-file`.
const changelog = readFileSync('CHANGELOG.md', 'utf8')
const section = new RegExp(`^## ${pkgVersion.replace(/\./g, '\\.')}\\s*$([\\s\\S]*?)(?=^## |(?![\\s\\S]))`, 'm').exec(changelog)?.[1].trim()
if (!section) console.warn(`package-win: CHANGELOG.md has no "## ${pkgVersion}" section, so no release notes. Rename Unreleased first (docs/RELEASING.md).`)

// The panel: the UXP plugin as a .ccx (same version as the installer).
run(process.execPath, ['scripts/package-uxp.mjs'], { env: { ...process.env, PROMATCH_UXP_VERSION: version } })
const ccx = join(ROOT, 'release', `ProMatch-${version}-uxp.ccx`)
if (!existsSync(ccx)) fail(`${ccx} was not made`)

rmSync(STAGE, { recursive: true, force: true })
mkdirSync(PANEL, { recursive: true })
mkdirSync(EFFECT, { recursive: true })
cpSync(ccx, join(PANEL, 'ProMatch.ccx'))
cpSync(AEX, join(EFFECT, 'ProMatch.aex'))
// Paragraphs on one line: Inno Setup's licence page wraps to its own width.
writeFileSync(join(STAGE, 'LICENSE.txt'), reflowLicence(readFileSync('LICENSE', 'utf8')))
cpSync('THIRD-PARTY-NOTICES.md', join(STAGE, 'THIRD-PARTY-NOTICES.md'))

const iscc = findTool('ISCC', 'ISCC', [
  join(process.env.LOCALAPPDATA ?? '', 'Programs', 'Inno Setup 6', 'ISCC.exe'),
  'C:\\Program Files (x86)\\Inno Setup 6\\ISCC.exe',
  'C:\\Program Files\\Inno Setup 6\\ISCC.exe',
])
if (!iscc) fail('Inno Setup 6 not found (winget install JRSoftware.InnoSetup), or set $ISCC.')

run(iscc, [`/DAppVersion=${version}`, `/DStageDir=${STAGE}`, `/DOutputDir=${join(ROOT, 'release')}`, '/Qp', join(ROOT, 'installer', 'windows', 'ProMatch.iss')])
if (section) writeFileSync(join(ROOT, 'release', 'release-notes.md'), section + '\n')
console.log(`\nrelease/ProMatch-${version}-win-setup.exe (effect + UXP panel)`)
if (section) console.log('release/release-notes.md')
