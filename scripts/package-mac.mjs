/*
 * Build the macOS installer: release/ProMatch-<version>-mac.pkg.
 *
 *   npm run package:mac
 *
 * 1. Builds the panel and stages only the files it needs at runtime (as
 *    package-win.mjs does).
 * 2. Takes the effect from native/out/ProMatch.plugin (build it first,
 *    docs/MAC.md) and checks it is universal and validly (ad-hoc) signed.
 * 3. Signs the panel with ZXPSignCmd ($ZXPSIGNCMD, tools/ZXPSignCmd, or PATH)
 *    and the same certificate as the Windows build (certs/promatch.p12), so
 *    Premiere loads it without PlayerDebugMode. Unsigned, the package is named
 *    -UNSIGNED and turns PlayerDebugMode on instead (dev builds only).
 *    PROMATCH_REQUIRE_SIGNED=1 (set by CI) makes that an error instead.
 * 4. pkgbuild + productbuild. No Apple Developer ID, like Syncitol and
 *    Unphased: the package is not notarized, so macOS asks once before opening
 *    it (docs/INSTALL.md). Files the Installer puts in place carry no
 *    quarantine flag, so Premiere then loads the effect without a prompt.
 * Before 4, the uninstaller, release/Uninstall-ProMatch.pkg: a payload-free
 *    package whose script removes the panel, the effect, its own installed
 *    copy and the installer's receipt (macOS has no uninstall for a .pkg).
 *    The installer's postinstall puts a copy in /Applications/ProMatch; the
 *    release has it too, for Macs with an older ProMatch. Same for any version,
 *    so its name has none and the docs link
 *    releases/latest/download/Uninstall-ProMatch.pkg.
 */
import { spawnSync } from 'node:child_process'
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const ROOT = resolve('.')
const RELEASE = join(ROOT, 'release')
const STAGE = join(RELEASE, 'stage-mac')
const SCRIPTS = join(STAGE, 'scripts')
const RESOURCES = join(STAGE, 'resources')
const CEP_DIR = 'Library/Application Support/Adobe/CEP/extensions/ProMatch'
const EFFECT_DIR = 'Library/Application Support/Adobe/Common/Plug-ins/7.0/MediaCore/ProMatch.plugin'
// Payload roots: the panel folder's and the bundle's contents (see "packages").
const PANEL = join(STAGE, 'panel-root')
const EFFECT_ROOT = join(STAGE, 'effect-root')
const UNINSTALL_STAGE = join(STAGE, 'uninstall')
const UNINSTALLER_NAME = 'Uninstall-ProMatch.pkg'
const APPS_DIR = 'Applications/ProMatch'
const LOCAL_UNINSTALLER = 'Uninstall ProMatch.pkg'
const version = JSON.parse(readFileSync('package.json', 'utf8')).version

const PANEL_FILES = ['CSXS', 'css', 'jsx', 'vendor', 'index.html', 'helper.html', 'dist/panel.js']
const PLUGIN = join(ROOT, 'native', 'out', 'ProMatch.plugin')
const PLUGIN_BIN = join(PLUGIN, 'Contents', 'MacOS', 'ProMatch')

function fail(msg) {
  console.error(`package-mac: ${msg}`)
  process.exit(1)
}

function run(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, { stdio: 'inherit', ...opts })
  if (res.error) fail(`${cmd}: ${res.error.message}`)
  if (res.status !== 0) fail(`${cmd} exited with code ${res.status}`)
}

function output(cmd, args) {
  const res = spawnSync(cmd, args, { encoding: 'utf8' })
  return res.status === 0 ? res.stdout.trim() : null
}

function findTool(envVar, name, candidates) {
  if (process.env[envVar] && existsSync(process.env[envVar])) return process.env[envVar]
  for (const c of candidates) if (c && existsSync(c)) return c
  return output('/usr/bin/which', [name])
}

const xml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

if (process.platform !== 'darwin') fail('run this on a Mac (pkgbuild and productbuild are macOS tools).')

// Manifest, package.json and the effect's bundle version must agree.
const manifest = readFileSync('CSXS/manifest.xml', 'utf8')
const bundleVersion = /ExtensionBundleVersion="([^"]+)"/.exec(manifest)?.[1]
if (bundleVersion !== version) fail(`manifest says ${bundleVersion}, package.json says ${version}. Run npm run version:set ${version}.`)

// ------------------------------------------------------------- the effect
if (!existsSync(PLUGIN_BIN)) fail(`${PLUGIN} is missing. Build the effect first (docs/MAC.md).`)
const pluginVersion = output('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleShortVersionString', join(PLUGIN, 'Contents', 'Info.plist')])
if (pluginVersion !== version) fail(`ProMatch.plugin is version ${pluginVersion}, package.json ${version}. Rebuild the effect (cmake --build native/build).`)
const archs = (output('/usr/bin/lipo', ['-archs', PLUGIN_BIN]) ?? '').split(/\s+/)
for (const want of ['arm64', 'x86_64']) if (!archs.includes(want)) fail(`ProMatch.plugin has no ${want} slice (has: ${archs.join(' ')}).`)
run('/usr/bin/codesign', ['--verify', '--strict', PLUGIN])
const sources = ['ProMatch.cpp', 'ProMatch_GPU.cpp', 'lut_engine.cpp', 'metal_lut.mm', 'mac_ui.mm', 'kernels/ProMatchLut.metal']
const newestSource = Math.max(...sources.map((f) => statSync(join(ROOT, 'native', 'src', f)).mtimeMs))
if (statSync(PLUGIN_BIN).mtimeMs < newestSource) console.warn('package-mac: ProMatch.plugin is older than native/src. Rebuild it if that is not intended.')

// -------------------------------------------------------------- the panel
run(process.execPath, ['esbuild.mjs'])
rmSync(STAGE, { recursive: true, force: true })
mkdirSync(join(PANEL, 'dist'), { recursive: true })
mkdirSync(EFFECT_ROOT, { recursive: true })
mkdirSync(SCRIPTS, { recursive: true })
mkdirSync(RESOURCES, { recursive: true })
for (const f of PANEL_FILES) {
  if (!existsSync(f)) fail(`missing ${f}`)
  cpSync(f, join(PANEL, f), { recursive: true })
}
// Inside the panel folder, so the signature covers them (see package-win.mjs).
cpSync('THIRD-PARTY-NOTICES.md', join(PANEL, 'THIRD-PARTY-NOTICES.md'))
cpSync('LICENSE', join(PANEL, 'LICENSE.txt'))
// ditto keeps the bundle exactly as signed (no extended attributes added). It
// copies the bundle's contents: EFFECT_ROOT/Contents/..., installed as the bundle.
run('/usr/bin/ditto', ['--norsrc', '--noextattr', PLUGIN, EFFECT_ROOT])

let signed = false
const signCmd = findTool('ZXPSIGNCMD', 'ZXPSignCmd', [join(ROOT, 'tools', 'ZXPSignCmd')])
const cert = process.env.ZXP_CERT || join(ROOT, 'certs', 'promatch.p12')
if (signCmd && existsSync(cert)) {
  const passwordFile = `${cert}.password`
  const password = process.env.ZXP_CERT_PASSWORD || (existsSync(passwordFile) ? readFileSync(passwordFile, 'utf8').trim() : '')
  if (!password) fail(`No password for ${cert}: set ZXP_CERT_PASSWORD or write it to ${passwordFile}.`)
  const zxp = join(RELEASE, `ProMatch-${version}-mac.zxp`)
  rmSync(zxp, { force: true })
  const tsa = process.env.ZXP_TSA ? ['-tsa', process.env.ZXP_TSA] : []
  run(signCmd, ['-sign', PANEL, zxp, cert, password, ...tsa])
  run(signCmd, ['-verify', zxp])
  rmSync(PANEL, { recursive: true, force: true })
  mkdirSync(PANEL, { recursive: true })
  run('/usr/bin/ditto', ['-x', '-k', zxp, PANEL])
  signed = true
} else if (signCmd) {
  // Not created here: releases should keep the Windows build's certificate
  // (docs/RELEASING.md). Copy certs/ over from the build PC.
  console.warn(`package-mac: ${cert} not found (copy certs/ from the Windows build machine). Building UNSIGNED.`)
} else {
  console.warn('package-mac: ZXPSignCmd not found (tools/ZXPSignCmd, docs/RELEASING.md). Building UNSIGNED.')
}
// CI (.github/workflows/mac-pkg.yml) sets this: a release must never fall back to unsigned.
if (!signed && process.env.PROMATCH_REQUIRE_SIGNED) fail('PROMATCH_REQUIRE_SIGNED is set, but the panel could not be signed (see above).')
if (!signed) console.warn('package-mac: the UNSIGNED package turns on PlayerDebugMode. Do not ship it.')

const page = (body) => `<!doctype html><html><body style="font-family:-apple-system,sans-serif;font-size:13px">
${body}
</body></html>
`
// Installer and uninstaller: same checks (macOS 11+, Premiere and Media Encoder closed).
// `opener` names it in the "close Premiere, then open ... again" message.
// `pkgs` ({ id, file }) are installed in order, as one hidden choice.
function distributionXml({ title, opener, license, choiceId, pkgs }) {
  return `<?xml version="1.0" encoding="utf-8"?>
<installer-gui-script minSpecVersion="2">
    <title>${xml(title)}</title>
    <welcome file="welcome.html" mime-type="text/html"/>
${license ? '    <license file="LICENSE.txt" mime-type="text/plain"/>\n' : ''}    <conclusion file="conclusion.html" mime-type="text/html"/>
    <options customize="never" require-scripts="false" hostArchitectures="arm64,x86_64"/>
    <domains enable_anywhere="false" enable_currentUserHome="false" enable_localSystem="true"/>
    <volume-check>
        <allowed-os-versions><os-version min="11.0"/></allowed-os-versions>
    </volume-check>
    <installation-check script="pmAdobeClosed()"/>
    <script><![CDATA[
    // Like the Windows installer: Premiere and Media Encoder hold the effect
    // open and only load new panels and effects at start-up. Any version
    // (com.adobe.PremierePro.26, com.adobe.ame.application.26, ...).
    function pmAdobeClosed() {
        var apps = [];
        try { apps = system.applications.all(); } catch (e) { return true; }
        for (var i = 0; i < apps.length; i++) {
            var id = String(apps[i].bundleIdentifier || '');
            if (id.indexOf('com.adobe.PremierePro') == 0 || id.indexOf('com.adobe.ame') == 0) {
                my.result.title = 'Close Premiere Pro and Media Encoder';
                my.result.message = 'Quit Premiere Pro and Adobe Media Encoder, then open ${xml(opener)} again.';
                my.result.type = 'Fatal';
                return false;
            }
        }
        return true;
    }
    ]]></script>
    <choices-outline><line choice="default"><line choice="${choiceId}"/></line></choices-outline>
    <choice id="default"/>
    <choice id="${choiceId}" visible="false">${pkgs.map((p) => `<pkg-ref id="${p.id}"/>`).join('')}</choice>
${pkgs.map((p) => `    <pkg-ref id="${p.id}" version="${xml(version)}" onConclusion="none">${p.file}</pkg-ref>`).join('\n')}
</installer-gui-script>
`
}

// ----------------------------------------------------------- uninstaller
// No payload, just a script, so the Installer has nothing to put in place and
// writes no files. rm on the paths themselves, as in preinstall, so a dev
// symlink is removed, not followed. Sessions and LUTs are kept, as on Windows.
// Built first: the installer puts a copy in /Applications/ProMatch, and the
// uninstaller removes that copy too (only it, then the folder if empty).
const unScripts = join(UNINSTALL_STAGE, 'scripts')
const unResources = join(UNINSTALL_STAGE, 'resources')
mkdirSync(unScripts, { recursive: true })
mkdirSync(unResources, { recursive: true })
writeFileSync(
  join(unScripts, 'postinstall'),
  `#!/bin/sh
# Uninstall ProMatch (any version): the panel, the effect, this uninstaller's installed
# copy and the installer's receipts.
# Kept: sessions in ~/Library/Application Support/ProMatch and LUTs beside projects.
rm -rf "/${CEP_DIR}"
rm -rf "/${EFFECT_DIR}"
rm -f "/${APPS_DIR}/${LOCAL_UNINSTALLER}"
rmdir "/${APPS_DIR}" 2>/dev/null
for id in com.promatch.pkg com.promatch.pkg.panel; do
  /usr/sbin/pkgutil --forget "$id" >/dev/null 2>&1
done
exit 0
`,
)
chmodSync(join(unScripts, 'postinstall'), 0o755)
const unComponent = join(UNINSTALL_STAGE, 'Uninstall-component.pkg')
run('/usr/bin/pkgbuild', [
  '--nopayload',
  '--scripts', unScripts,
  '--identifier', 'com.promatch.uninstall',
  '--version', version,
  unComponent,
])
writeFileSync(
  join(unResources, 'welcome.html'),
  page(`<p><b>Uninstall ProMatch</b></p>
<p>This removes ProMatch from this Mac, whichever version is installed:</p>
<ul><li>the ProMatch panel: /${xml(CEP_DIR)}</li>
<li>the ProMatch effect: /${xml(EFFECT_DIR)}</li>
<li>this uninstaller's copy in Applications ▸ ProMatch, if there is one</li></ul>
<p>Nothing else is touched. Your ProMatch sessions and the LUTs saved beside your projects are kept.
Projects that use the ProMatch effect still open, with the effect shown as missing until it is installed again.</p>
<p>Close Premiere Pro and Media Encoder first. macOS calls the last step <b>Install</b>: click it and enter your Mac's password to remove ProMatch.</p>`),
)
writeFileSync(
  join(unResources, 'conclusion.html'),
  page(`<p><b>ProMatch is removed.</b> Start Premiere Pro as usual.</p>
<p>The ProMatch effect and panel are gone from Premiere. To use ProMatch again, run its installer.</p>`),
)
const unDistribution = join(UNINSTALL_STAGE, 'distribution.xml')
writeFileSync(
  unDistribution,
  distributionXml({
    title: 'Uninstall ProMatch',
    opener: 'Uninstall ProMatch',
    license: false,
    choiceId: 'com.promatch.uninstall',
    pkgs: [{ id: 'com.promatch.uninstall', file: 'Uninstall-component.pkg' }],
  }),
)
const unOut = join(RELEASE, UNINSTALLER_NAME)
rmSync(unOut, { force: true })
run('/usr/bin/productbuild', ['--distribution', unDistribution, '--resources', unResources, '--package-path', UNINSTALL_STAGE, unOut])
console.log(unOut.slice(ROOT.length + 1))
// The copy on the Mac (Applications ▸ ProMatch ▸ Uninstall ProMatch) goes in
// the installer's scripts, and postinstall puts it in place. Not in the
// payload: that would carry an /Applications entry (root:wheel, the real one is
// root:admin), and the payload holds nothing ProMatch doesn't own (see
// "packages"). Copied by a root script, it isn't quarantined: it opens without
// the "can't check for malicious software" step.
cpSync(unOut, join(SCRIPTS, LOCAL_UNINSTALLER))

// -------------------------------------------------------- install scripts
// preinstall: empty the panel folder (CEP refuses a signed panel with files
// its signature doesn't list) and remove the old effect. rm on the paths
// themselves, so a developer's symlink is removed, not followed.
writeFileSync(
  join(SCRIPTS, 'preinstall'),
  `#!/bin/sh
# ProMatch ${version}: clear the previous install.
rm -rf "/${CEP_DIR}"
rm -rf "/${EFFECT_DIR}"
exit 0
`,
)
// postinstall: the uninstaller into Applications (mkdir -p leaves the
// Applications folder itself as it is; scripts run from their own folder),
// and for unsigned builds only, PlayerDebugMode for the signed-in user.
const debugMode = `# UNSIGNED development build: let Premiere load the unsigned panel.
user=$(stat -f%Su /dev/console)
if [ -n "$user" ] && [ "$user" != "root" ]; then
  for v in 9 10 11 12 13 14; do sudo -u "$user" defaults write "com.adobe.CSXS.$v" PlayerDebugMode 1; done
fi
`
writeFileSync(
  join(SCRIPTS, 'postinstall'),
  `#!/bin/sh
# ProMatch ${version}: Applications > ProMatch > Uninstall ProMatch.
mkdir -p "/${APPS_DIR}"
cp -f "$(dirname "$0")/${LOCAL_UNINSTALLER}" "/${APPS_DIR}/${LOCAL_UNINSTALLER}"
chmod 755 "/${APPS_DIR}"
chmod 644 "/${APPS_DIR}/${LOCAL_UNINSTALLER}"
${signed ? '' : debugMode}exit 0
`,
)
chmodSync(join(SCRIPTS, 'preinstall'), 0o755)
chmodSync(join(SCRIPTS, 'postinstall'), 0o755)

// ------------------------------------------------------------- packages
// One component per item, rooted at the item itself: the payload's top entry
// is ProMatch.plugin (or the panel folder), never a folder above it. A payload
// rooted at / carried every parent folder (/Library/Application Support/Adobe,
// CEP/extensions, MediaCore, ...) as root:wheel 0755, with pkgbuild's
// overwrite-permissions. The Installer left existing ones alone on macOS 14
// (docs/MAC.md), but that isn't documented, and those folders belong to Adobe
// and other plug-ins. Missing parents are created as needed.
// The effect's component runs the scripts and comes first: preinstall clears
// both old items before either is put in place.
function componentPkg({ root, id, location, file, scripts }) {
  // Never "relocated" to another copy of a bundle the Installer finds (a dev
  // build, say). Rooted inside the bundle there is none to find; kept anyway.
  const plistPath = join(STAGE, `${id}.plist`)
  run('/usr/bin/pkgbuild', ['--analyze', '--root', root, plistPath])
  writeFileSync(
    plistPath,
    readFileSync(plistPath, 'utf8')
      .replace(/<key>BundleIsRelocatable<\/key>\s*<true\/>/g, '<key>BundleIsRelocatable</key>\n\t\t<false/>')
      .replace(/<key>BundleIsVersionChecked<\/key>\s*<true\/>/g, '<key>BundleIsVersionChecked</key>\n\t\t<false/>'),
  )
  run('/usr/bin/pkgbuild', [
    '--root', root,
    '--component-plist', plistPath,
    ...(scripts ? ['--scripts', scripts] : []),
    '--identifier', id,
    '--version', version,
    '--install-location', location,
    '--ownership', 'recommended',
    join(STAGE, file),
  ])
  return { id, file }
}
const components = [
  componentPkg({ root: EFFECT_ROOT, id: 'com.promatch.pkg', location: `/${EFFECT_DIR}`, file: 'ProMatch-effect.pkg', scripts: SCRIPTS }),
  componentPkg({ root: PANEL, id: 'com.promatch.pkg.panel', location: `/${CEP_DIR}`, file: 'ProMatch-panel.pkg' }),
]

cpSync('LICENSE', join(RESOURCES, 'LICENSE.txt'))
writeFileSync(
  join(RESOURCES, 'welcome.html'),
  page(`<p><b>ProMatch ${xml(version)}</b>: matches one camera angle's colour to another in Premiere Pro.</p>
<p>Close Premiere Pro and Media Encoder before installing. This installs:</p>
<ul><li>the ProMatch panel (Window ▸ Extensions ▸ ProMatch)</li>
<li>the ProMatch effect (Effects ▸ Video Effects ▸ ProMatch)</li>
<li>its uninstaller (Applications ▸ ProMatch ▸ Uninstall ProMatch)</li></ul>
<p>Needs Premiere Pro 2021 (15.0) or later and macOS 11 or later.</p>
${signed ? '' : '<p><b>Development build:</b> the panel is unsigned and this turns on PlayerDebugMode.</p>'}`),
)
writeFileSync(
  join(RESOURCES, 'conclusion.html'),
  page(`<p><b>ProMatch ${xml(version)} is installed.</b> Start Premiere Pro and open Window ▸ Extensions ▸ ProMatch.</p>
<p>To remove it later, open <b>Applications ▸ ProMatch ▸ Uninstall ProMatch</b>.</p>`),
)
const distribution = join(STAGE, 'distribution.xml')
writeFileSync(
  distribution,
  distributionXml({
    title: `ProMatch ${version}`,
    opener: 'the ProMatch installer',
    license: true,
    choiceId: 'com.promatch',
    pkgs: components,
  }),
)
const out = join(RELEASE, `ProMatch-${version}-mac${signed ? '' : '-UNSIGNED'}.pkg`)
rmSync(out, { force: true })
run('/usr/bin/productbuild', ['--distribution', distribution, '--resources', RESOURCES, '--package-path', STAGE, out])
console.log(`\n${out.slice(ROOT.length + 1)} (${signed ? 'signed panel' : 'UNSIGNED panel'})`)
