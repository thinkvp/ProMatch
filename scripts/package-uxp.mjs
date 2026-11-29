/*
 * Package the UXP plugin as release/ProMatch-<version>-uxp.ccx, the file
 * Creative Cloud installs (double-click) and Adobe's Unified Plugin Installer
 * Agent takes on the command line:
 *
 *   UnifiedPluginInstallerAgent /install release\ProMatch-<version>-uxp.ccx
 *
 * A .ccx is a zip of the plugin folder with manifest.json at its root:
 * dist-uxp/ as npm run build:uxp makes it. Not signed: Adobe signs plugins
 * distributed through Exchange.
 * Run: npm run package:uxp   (PROMATCH_UXP_VERSION=0.3.201 for a test build: the
 * installer keeps a plugin's old files when the same version is installed again)
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'

const ROOT = resolve('.')
const version = process.env.PROMATCH_UXP_VERSION || JSON.parse(readFileSync('package.json', 'utf8')).version
const out = join(ROOT, 'release', `ProMatch-${version}-uxp.ccx`)

execFileSync(process.execPath, ['scripts/build-uxp.mjs'], { stdio: 'inherit' })
if (!existsSync('dist-uxp/manifest.json')) throw new Error('dist-uxp/manifest.json is missing')

mkdirSync(join(ROOT, 'release'), { recursive: true })
rmSync(out, { force: true })
if (process.platform === 'win32') {
  // Windows' own bsdtar writes a zip for -a and a .zip name (Git Bash's GNU tar can't);
  // top-level entries by name, as "." would prefix every path with "./".
  const zip = `${out}.zip`
  rmSync(zip, { force: true })
  execFileSync(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe'), ['-a', '-c', '-f', zip, '-C', join(ROOT, 'dist-uxp'), ...readdirSync('dist-uxp')], { stdio: 'inherit' })
  execFileSync(process.execPath, ['-e', `require('fs').renameSync(${JSON.stringify(zip)}, ${JSON.stringify(out)})`])
} else {
  execFileSync('ditto', ['-c', '-k', join(ROOT, 'dist-uxp'), out], { stdio: 'inherit' })
}
console.log(`[uxp] ${out} (${(statSync(out).size / 1e6).toFixed(1)} MB)`)
