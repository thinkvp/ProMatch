/*
 * Build the macOS installer: release/ProMatch-<version>-mac.pkg.
 *
 *   npm run package:mac
 *
 * 1. Takes the effect from native/out/ProMatch.plugin (build it first,
 *    docs/MAC.md) and checks it is universal and validly (ad-hoc) signed.
 * 2. Packages the UXP panel as a .ccx (scripts/package-uxp.mjs). The package
 *    puts it in /Library/Application Support/ProMatch, and its postinstall
 *    hands it to Adobe's plugin installer for the signed-in user.
 * 3. Compiles installer/mac/uninstall.applescript into "Uninstall ProMatch.app"
 *    (osacompile, ad-hoc signed); the postinstall puts it in
 *    /Applications/ProMatch.
 * 4. pkgbuild + productbuild. No Apple Developer ID, like Syncitol and
 *    Unphased: the package is not notarized, so macOS asks once before opening
 *    it (docs/INSTALL.md). Files the Installer puts in place carry no
 *    quarantine flag, so Premiere then loads the effect without a prompt.
 *
 * PROMATCH_UXP_VERSION=0.3.215 gives a test build its own panel and package
 * version (Adobe's installer keeps a plugin's old files when the same version
 * is installed again); the effect keeps package.json's.
 */
import { spawnSync } from 'node:child_process'
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { reflowLicence } from './licence.mjs'

const ROOT = resolve('.')
const RELEASE = join(ROOT, 'release')
const STAGE = join(RELEASE, 'stage-mac')
const PAYLOAD = join(STAGE, 'root')
const SCRIPTS = join(STAGE, 'scripts')
const RESOURCES = join(STAGE, 'resources')
// Where versions before 0.4 put the CEP panel: removed on install.
const CEP_DIR = 'Library/Application Support/Adobe/CEP/extensions/ProMatch'
const MEDIACORE_DIR = 'Library/Application Support/Adobe/Common/Plug-ins/7.0/MediaCore'
// The UXP panel's .ccx, kept so it can be double-clicked if the agent isn't there.
const CCX_DIR = 'Library/Application Support/ProMatch'
const UPIA = '/Library/Application Support/Adobe/Adobe Desktop Common/RemoteComponents/UPI/UnifiedPluginInstallerAgent/UnifiedPluginInstallerAgent.app/Contents/MacOS/UnifiedPluginInstallerAgent'
const PLUGIN_ID = 'com.promatch.uxp'
const PLUGIN_NAME = 'ProMatch'
// The uninstaller: Applications ▸ ProMatch ▸ Uninstall ProMatch.
const APPS_DIR = 'Applications/ProMatch'
const UNINSTALLER = 'Uninstall ProMatch.app'
const pkgVersion = JSON.parse(readFileSync('package.json', 'utf8')).version
const version = process.env.PROMATCH_UXP_VERSION || pkgVersion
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


const xml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

if (process.platform !== 'darwin') fail('run this on a Mac (pkgbuild and productbuild are macOS tools).')

// ------------------------------------------------------------- the effect
if (!existsSync(PLUGIN_BIN)) fail(`${PLUGIN} is missing. Build the effect first (docs/MAC.md).`)
const pluginVersion = output('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleShortVersionString', join(PLUGIN, 'Contents', 'Info.plist')])
if (pluginVersion !== pkgVersion) fail(`ProMatch.plugin is version ${pluginVersion}, package.json ${pkgVersion}. Rebuild the effect (cmake --build native/build).`)
const archs = (output('/usr/bin/lipo', ['-archs', PLUGIN_BIN]) ?? '').split(/\s+/)
for (const want of ['arm64', 'x86_64']) if (!archs.includes(want)) fail(`ProMatch.plugin has no ${want} slice (has: ${archs.join(' ')}).`)
run('/usr/bin/codesign', ['--verify', '--strict', PLUGIN])
const sources = ['ProMatch.cpp', 'ProMatch_GPU.cpp', 'lut_engine.cpp', 'metal_lut.mm', 'mac_ui.mm', 'kernels/ProMatchLut.metal']
const newestSource = Math.max(...sources.map((f) => statSync(join(ROOT, 'native', 'src', f)).mtimeMs))
if (statSync(PLUGIN_BIN).mtimeMs < newestSource) console.warn('package-mac: ProMatch.plugin is older than native/src. Rebuild it if that is not intended.')

// -------------------------------------------------------------- the panel
run(process.execPath, ['scripts/package-uxp.mjs'], { env: { ...process.env, PROMATCH_UXP_VERSION: version } })
const ccx = join(RELEASE, `ProMatch-${version}-uxp.ccx`)
if (!existsSync(ccx)) fail(`${ccx} was not made`)
rmSync(STAGE, { recursive: true, force: true })
mkdirSync(join(PAYLOAD, MEDIACORE_DIR), { recursive: true })
mkdirSync(join(PAYLOAD, CCX_DIR), { recursive: true })
mkdirSync(SCRIPTS, { recursive: true })
mkdirSync(RESOURCES, { recursive: true })
cpSync(ccx, join(PAYLOAD, CCX_DIR, 'ProMatch.ccx'))
cpSync('THIRD-PARTY-NOTICES.md', join(PAYLOAD, CCX_DIR, 'THIRD-PARTY-NOTICES.md'))
cpSync('LICENSE', join(PAYLOAD, CCX_DIR, 'LICENSE.txt'))
// ditto keeps the bundle exactly as signed (no extended attributes added).
run('/usr/bin/ditto', ['--norsrc', '--noextattr', PLUGIN, join(PAYLOAD, MEDIACORE_DIR, 'ProMatch.plugin')])

// ---------------------------------------------------------- uninstaller
// An AppleScript app (installer/mac/uninstall.applescript). It travels in the
// package's scripts, not its payload: a payload entry for /Applications
// would carry that folder's ownership and permissions with it. Ad-hoc signed,
// as Apple Silicon needs, like the effect.
const uninstaller = join(SCRIPTS, UNINSTALLER)
run('/usr/bin/osacompile', ['-o', uninstaller, join(ROOT, 'installer', 'mac', 'uninstall.applescript')])
run('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', uninstaller])
run('/usr/bin/codesign', ['--verify', '--strict', uninstaller])

// -------------------------------------------------------- install scripts
// preinstall: remove the old effect and the CEP panel of versions before 0.4.
// rm on the paths themselves, so a developer's symlink is removed, not followed.
writeFileSync(
  join(SCRIPTS, 'preinstall'),
  `#!/bin/sh
# ProMatch ${version}: clear the previous install.
rm -rf "/${CEP_DIR}"
rm -rf "/${MEDIACORE_DIR}/ProMatch.plugin"
exit 0
`,
)
// postinstall: the uninstaller into Applications ▸ ProMatch (mkdir -p leaves
// /Applications itself as it is; scripts run from their own folder), then
// the panel for the signed-in user with Adobe's agent (UXP plugins are per
// user). The agent exits 0 even when it fails (tested on Windows), so
// success is the plugin's folder appearing; otherwise show the .ccx in the
// Finder to double-click.
writeFileSync(
  join(SCRIPTS, 'postinstall'),
  `#!/bin/sh
# ProMatch ${version}: Applications > ProMatch > Uninstall ProMatch.
mkdir -p "/${APPS_DIR}"
rm -rf "/${APPS_DIR}/${UNINSTALLER}"
/usr/bin/ditto "$(dirname "$0")/${UNINSTALLER}" "/${APPS_DIR}/${UNINSTALLER}"
# Add the UXP panel to Premiere Pro.
ccx="/${CCX_DIR}/ProMatch.ccx"
user=$(stat -f%Su /dev/console)
[ -n "$user" ] && [ "$user" != "root" ] || exit 0
home=$(dscl . -read "/Users/$user" NFSHomeDirectory | awk '{print $2}')
agent="${UPIA}"
if [ -x "$agent" ]; then
  sudo -u "$user" "$agent" --install "$ccx" >/dev/null 2>&1
fi
if [ ! -d "$home/Library/Application Support/Adobe/UXP/Plugins/External/${PLUGIN_ID}_${version}" ]; then
  sudo -u "$user" /usr/bin/open -R "$ccx"
fi
exit 0
`,
)
chmodSync(join(SCRIPTS, 'preinstall'), 0o755)
chmodSync(join(SCRIPTS, 'postinstall'), 0o755)

// ------------------------------------------------------------- packages
// The plug-in must land where the payload says, not be "relocated" by the
// Installer to some other copy of the bundle it finds (a dev build, say).
const components = join(STAGE, 'components.plist')
run('/usr/bin/pkgbuild', ['--analyze', '--root', PAYLOAD, components])
const plist = readFileSync(components, 'utf8')
writeFileSync(
  components,
  plist
    .replace(/<key>BundleIsRelocatable<\/key>\s*<true\/>/g, '<key>BundleIsRelocatable</key>\n\t\t<false/>')
    .replace(/<key>BundleIsVersionChecked<\/key>\s*<true\/>/g, '<key>BundleIsVersionChecked</key>\n\t\t<false/>'),
)
const component = join(STAGE, 'ProMatch-component.pkg')
run('/usr/bin/pkgbuild', [
  '--root', PAYLOAD,
  '--component-plist', components,
  '--scripts', SCRIPTS,
  '--identifier', 'com.promatch.pkg',
  '--version', version,
  '--install-location', '/',
  '--ownership', 'recommended',
  component,
])

// The licence with each paragraph on one line: the Installer wraps it to its
// own width, so LICENSE's 80-column breaks made every other line short.
writeFileSync(join(RESOURCES, 'LICENSE.txt'), reflowLicence(readFileSync('LICENSE', 'utf8')))
// Declared UTF-8, and the arrows as entities: without a charset the Installer
// read the page as Mac Roman and showed "▸" as "â–¸".
const arrow = '&#x25B8;'
writeFileSync(
  join(RESOURCES, 'welcome.html'),
  `<!doctype html><html><head><meta charset="utf-8"></head><body style="font-family:-apple-system,sans-serif;font-size:13px">
<p><b>ProMatch ${xml(version)}</b>: matches one camera angle's colour to another in Premiere Pro.</p>
<p>Close Premiere Pro and Media Encoder before installing. This installs:</p>
<ul><li>the ProMatch panel (Window ${arrow} UXP Plugins ${arrow} ${xml(PLUGIN_NAME)}), through the Creative Cloud app's plugin installer</li>
<li>the ProMatch effect (Effects ${arrow} Video Effects ${arrow} ProMatch)</li>
<li>its uninstaller (Applications ${arrow} ProMatch ${arrow} Uninstall ProMatch)</li></ul>
<p>Needs Premiere Pro 25.6 or later and macOS 11 or later. If the panel doesn't appear, double-click ProMatch.ccx in /Library/Application Support/ProMatch (the Finder opens it there for you).</p>
</body></html>
`,
)
const distribution = join(STAGE, 'distribution.xml')
writeFileSync(
  distribution,
  `<?xml version="1.0" encoding="utf-8"?>
<installer-gui-script minSpecVersion="2">
    <title>ProMatch ${xml(version)}</title>
    <welcome file="welcome.html" mime-type="text/html"/>
    <license file="LICENSE.txt" mime-type="text/plain"/>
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
                my.result.message = 'Quit Premiere Pro and Adobe Media Encoder, then open the ProMatch installer again.';
                my.result.type = 'Fatal';
                return false;
            }
        }
        return true;
    }
    ]]></script>
    <choices-outline><line choice="default"><line choice="com.promatch.pkg"/></line></choices-outline>
    <choice id="default"/>
    <choice id="com.promatch.pkg" visible="false"><pkg-ref id="com.promatch.pkg"/></choice>
    <pkg-ref id="com.promatch.pkg" version="${xml(version)}" onConclusion="none">ProMatch-component.pkg</pkg-ref>
</installer-gui-script>
`,
)
const out = join(RELEASE, `ProMatch-${version}-mac.pkg`)
rmSync(out, { force: true })
run('/usr/bin/productbuild', ['--distribution', distribution, '--resources', RESOURCES, '--package-path', STAGE, out])
console.log(`\n${out.slice(ROOT.length + 1)} (effect + UXP panel)`)
