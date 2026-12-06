/**
 * File-system access for the panel, the same API on both platforms:
 *   - CEP: CEP's Node (--enable-nodejs --mixed-context), synchronous calls
 *     wrapped in promises;
 *   - UXP: the panel runs in a WebView without disk access, so the plugin
 *     does the work over the message bridge (bridge.ts, src/uxp/files.ts).
 * In a plain browser neither exists: `available` is false and the panel falls
 * back to file pickers and downloads.
 *
 * Anything that touches the disk is async (the bridge is). Path helpers
 * (join, basename…) and the data folder's path stay synchronous: they need
 * only the platform and home folder, which init() reads once at start-up.
 */
import type { ColourSetup } from '../core/calibrate.ts'
import { stripColourChunks } from '../core/png.ts'
import { type ColorModeOp, logColourManagementFromProject, type SavedClip, sequenceClipsFromProject, sequenceColorModeFromProject, sequenceColourFromProject } from '../core/prproj.ts'
import { call, inUxp } from './bridge.ts'

/** What the backend says about where things are. */
export interface Env {
  platform: 'win32' | 'darwin'
  home: string
  /** %APPDATA% on Windows (Roaming), ~/Library/Application Support on macOS. */
  appData: string
  /** OneDrive's root when Windows has one (Documents may live there). */
  oneDrive: string | null
  /** Process id, for unique temp file names. */
  pid: number
}

export interface Stat {
  mtimeMs: number
  size: number
}

/** The primitives each platform provides; everything else is built on them. */
export interface Backend {
  env(): Promise<Env>
  stat(p: string): Promise<Stat | null>
  readText(p: string): Promise<string>
  writeText(p: string, text: string): Promise<void>
  readBase64(p: string): Promise<string>
  writeBase64(p: string, b64: string): Promise<void>
  listDir(dir: string): Promise<string[]>
  /** mkdir -p. */
  mkdirp(dir: string): Promise<void>
  /** Replaces `to` if it exists (Node's rename does on both platforms). */
  rename(from: string, to: string): Promise<void>
  copyFile(from: string, to: string): Promise<void>
  remove(p: string): Promise<void>
  /** Show the file in Explorer / Finder. */
  reveal(p: string): Promise<void>
}

// ------------------------------------------------------------------ CEP

type NodeFs = typeof import('fs')
type NodeOs = typeof import('os')
type NodeCp = typeof import('child_process')

function cepBackend(): Backend | null {
  // Read it off globalThis: a bare `require` is rewritten by esbuild into a shim
  // that always exists, which would make every browser look like CEP.
  const r = (globalThis as { require?: unknown }).require
  if (typeof r !== 'function' || inUxp) return null
  const req = r as (id: string) => unknown
  const fs = req('fs') as NodeFs
  const os = req('os') as NodeOs
  const cp = req('child_process') as NodeCp
  const mac = process.platform === 'darwin'
  return {
    async env() {
      const home = os.homedir()
      return {
        platform: mac ? 'darwin' : 'win32',
        home,
        appData: mac ? `${home}/Library/Application Support` : process.env.APPDATA || `${home}\\AppData\\Roaming`,
        oneDrive: process.env.OneDrive || null,
        pid: process.pid,
      }
    },
    async stat(p) {
      try {
        const s = fs.statSync(p)
        return { mtimeMs: s.mtimeMs, size: s.size }
      } catch {
        return null
      }
    },
    async readText(p) {
      return fs.readFileSync(p, 'utf8')
    },
    async writeText(p, text) {
      fs.writeFileSync(p, text, 'utf8')
    },
    async readBase64(p) {
      return fs.readFileSync(p).toString('base64')
    },
    async writeBase64(p, b64) {
      fs.writeFileSync(p, Buffer.from(b64, 'base64'))
    },
    async listDir(dir) {
      return fs.readdirSync(dir)
    },
    async mkdirp(dir) {
      fs.mkdirSync(dir, { recursive: true })
    },
    async rename(from, to) {
      fs.renameSync(from, to)
    },
    async copyFile(from, to) {
      fs.copyFileSync(from, to)
    },
    async remove(p) {
      fs.unlinkSync(p)
    },
    async reveal(p) {
      if (mac) cp.execFile('open', ['-R', p])
      else cp.exec(`explorer /select,"${p}"`)
    },
  }
}

// ------------------------------------------------------------------ UXP

function uxpBackend(): Backend | null {
  if (!inUxp) return null
  const fs = <T>(op: string, args: unknown[], timeoutMs?: number) => call<T>('fs', op, args, timeoutMs)
  return {
    env: () => fs<Env>('env', []),
    stat: (p) => fs<Stat | null>('stat', [p]),
    readText: (p) => fs<string>('readText', [p]),
    writeText: (p, text) => fs<void>('writeText', [p, text]),
    // A project file can be large, and it all crosses the bridge: five minutes, not the usual one.
    readBase64: (p) => fs<string>('readBase64', [p], 300000),
    writeBase64: (p, b64) => fs<void>('writeBase64', [p, b64]),
    listDir: (dir) => fs<string[]>('listDir', [dir]),
    mkdirp: (dir) => fs<void>('mkdirp', [dir]),
    rename: (from, to) => fs<void>('rename', [from, to]),
    copyFile: (from, to) => fs<void>('copyFile', [from, to]),
    remove: (p) => fs<void>('remove', [p]),
    reveal: (p) => fs<void>('reveal', [p]),
  }
}

const backend: Backend | null = uxpBackend() ?? cepBackend()

/** The panel can read and write files (inside Premiere, CEP or UXP). */
export const available = backend !== null

function need(): Backend {
  if (!backend) throw new Error('File access needs Premiere.')
  return backend
}

// ---------------------------------------------------------------- paths

/** Running on macOS. Known before init(): from CEP's Node, else the browser. */
export const isMac =
  typeof process !== 'undefined' && process.platform && !inUxp ? process.platform === 'darwin' : /Mac/.test(navigator.platform)

/** The file manager's name, for "Show in …" buttons. */
export const fileManager = isMac ? 'Finder' : 'Explorer'

const SEP = isMac ? '/' : '\\'

/** Join path parts with the platform's separator, without doubled separators (a leading \\ for UNC stays). */
export function join(...parts: string[]): string {
  const joined = parts.filter((p) => p !== '').join(SEP)
  const unc = !isMac && /^[\\/]{2}[^\\/]/.test(joined)
  const body = joined.replace(isMac ? /\/+/g : /[\\/]+/g, SEP)
  return unc ? SEP + body : body
}

export function isAbsolute(p: string): boolean {
  return isMac ? p.startsWith('/') : /^([A-Za-z]:[\\/]|[\\/]{2})/.test(p)
}

export function basename(p: string): string {
  const m = /[^\\/]*$/.exec(p.replace(/[\\/]+$/, ''))
  return m ? m[0] : p
}

export function dirname(p: string): string {
  const trimmed = p.replace(/[\\/]+$/, '')
  const i = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  if (i < 0) return '.'
  if (i === 0) return trimmed[0]
  // C:\x -> C:\
  return /^[A-Za-z]:$/.test(trimmed.slice(0, i)) ? trimmed.slice(0, i + 1) : trimmed.slice(0, i)
}

export function extname(p: string): string {
  const m = /\.[^.\\/]*$/.exec(basename(p))
  return m ? m[0] : ''
}

export function safeFileName(name: string): string {
  return name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim() || 'ProMatch'
}

// ------------------------------------------------------------ start-up

let env: Env | null = null

/**
 * Read where things are and make the data folder. Must finish before
 * dataDir() and friends are used; a no-op outside Premiere.
 */
export async function init(): Promise<void> {
  if (!backend || env) return
  env = await backend.env()
  await backend.mkdirp(capturesDir())
}

function needEnv(): Env {
  if (!env) throw new Error('File access is not ready yet (files.init() has not finished).')
  return env
}

/**
 * Captures and the saved session: %APPDATA%\ProMatch on Windows,
 * ~/Library/Application Support/ProMatch on macOS. The native effect uses the
 * same folder (lut_engine.cpp dataPath), and so does helper.html. init()
 * creates it.
 */
export function dataDir(): string {
  return join(needEnv().appData, 'ProMatch')
}

/** Inside dataDir(); init() creates it. */
export function capturesDir(): string {
  return join(dataDir(), 'captures')
}

// --------------------------------------------------------------- files

export async function ensureDir(dir: string): Promise<string> {
  await need().mkdirp(dir)
  return dir
}

export async function exists(p: string): Promise<boolean> {
  return !!backend && (await backend.stat(p)) !== null
}

/** Size and modification time, or null if missing. */
export async function stat(p: string): Promise<Stat | null> {
  return backend ? backend.stat(p) : null
}

/** Modification time in ms, or 0 if missing. */
export async function mtime(p: string): Promise<number> {
  if (!backend) return 0
  return (await backend.stat(p))?.mtimeMs ?? 0
}

export function readText(p: string): Promise<string> {
  return need().readText(p)
}

export function writeText(p: string, text: string): Promise<void> {
  return need().writeText(p, text)
}

/** Write via a temp file and rename, so a reader (the native effect) never sees half a file. */
export async function writeTextAtomic(p: string, text: string): Promise<void> {
  const b = need()
  const tmp = `${p}.${needEnv().pid}.tmp`
  await b.writeText(tmp, text)
  await b.rename(tmp, p)
}

/** Folder entries (names), or [] if it doesn't exist. */
export async function listDir(dir: string): Promise<string[]> {
  try {
    return await need().listDir(dir)
  } catch {
    return []
  }
}

export function rename(from: string, to: string): Promise<void> {
  return need().rename(from, to)
}

export function copyFile(from: string, to: string): Promise<void> {
  return need().copyFile(from, to)
}

export function writeBytes(p: string, bytes: ArrayBuffer | Uint8Array): Promise<void> {
  return need().writeBase64(p, toBase64(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)))
}

export async function readBytes(p: string): Promise<Uint8Array> {
  return fromBase64(await need().readBase64(p))
}

export async function readDataUrl(p: string): Promise<string> {
  const ext = extname(p).slice(1).toLowerCase()
  const mime = ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : ext === 'tif' || ext === 'tiff' ? 'image/tiff' : ext === 'bmp' ? 'image/bmp' : 'image/png'
  const b64 = await need().readBase64(p)
  if (mime !== 'image/png') return `data:${mime};base64,${b64}`
  return `data:${mime};base64,${toBase64(stripColourChunks(fromBase64(b64)))}`
}


/**
 * Wait for the first of `candidates` to exist AND stop growing: Premiere writes
 * the frame asynchronously and a half-written file decodes as a broken image.
 */
export async function waitForFile(candidates: string[], timeoutMs = 15000): Promise<string> {
  const b = need()
  const start = Date.now()
  let lastSize = -1
  let lastPath = ''
  while (Date.now() - start < timeoutMs) {
    for (const p of candidates) {
      const s = await b.stat(p)
      if (!s) continue
      if (s.size > 0 && p === lastPath && s.size === lastSize) return p
      lastPath = p
      lastSize = s.size
    }
    await new Promise((r) => setTimeout(r, 150))
  }
  throw new Error('Premiere did not write the frame (timed out). Is the Program Monitor showing a frame?')
}

/** Most recently modified .cube in a folder, or null. */
export async function newestCube(dir: string): Promise<string | null> {
  const b = need()
  let best: string | null = null
  let bestT = -1
  for (const name of await listDir(dir)) {
    if (!name.toLowerCase().endsWith('.cube')) continue
    const p = join(dir, name)
    const t = (await b.stat(p))?.mtimeMs ?? -1
    if (t > bestT) {
      best = p
      bestT = t
    }
  }
  return best
}

export function reveal(p: string): void {
  void need()
    .reveal(p)
    .catch(() => {})
}

/** Delete, quietly: already gone or locked, a stray capture is harmless. */
export async function remove(p: string): Promise<void> {
  try {
    await need().remove(p)
  } catch {
    // See above.
  }
}

/**
 * Where LUTs are saved: a "ProMatch LUTs" folder beside the saved .prproj, so
 * they travel and get backed up with the project. Documents\ProMatch LUTs
 * when the project has never been saved (its path is not on disk yet).
 * Only the path: callers that write create it, so opening the panel leaves
 * no empty folder beside the project.
 */
export async function lutDir(projectPath: string | null = null): Promise<{ dir: string; withProject: boolean }> {
  if (projectPath && /\.prproj$/i.test(projectPath) && (await exists(projectPath))) {
    return { dir: join(dirname(projectPath), 'ProMatch LUTs'), withProject: true }
  }
  return { dir: join(needEnv().home, 'Documents', 'ProMatch LUTs'), withProject: false }
}

/** A fresh match ID (1…9,999,999); it travels in the effect's LUT text. */
export function newMatchId(): number {
  return 1 + Math.floor(Math.random() * 9999998)
}

// ------------------------------------------------- Premiere's own files

/**
 * Premiere's Preferences › General › Display Color Management for version
 * `major` (26 for 26.x), as Premiere last wrote its prefs file (it writes it
 * on quit): Documents/Adobe/Premiere Pro/<major>.0/Profile-<user>/Adobe
 * Premiere Pro Prefs, key BE.Prefs.DisplayColorSpace.EnableDisplayColorManagement.
 * null when there's no such file or key.
 */
export async function premiereDisplayColourManagement(major: number): Promise<boolean | null> {
  if (!backend || !env || !(major > 0)) return null
  const roots = [join(env.home, 'Documents'), ...(env.oneDrive ? [join(env.oneDrive, 'Documents')] : [])]
  let best: { t: number; on: boolean } | null = null
  for (const root of roots) {
    const dir = join(root, 'Adobe', 'Premiere Pro', `${major}.0`)
    for (const prof of (await listDir(dir)).filter((d) => d.startsWith('Profile-'))) {
      const p = join(dir, prof, 'Adobe Premiere Pro Prefs')
      try {
        const m = /<BE\.Prefs\.DisplayColorSpace\.EnableDisplayColorManagement>\s*(true|false)/.exec(await backend.readText(p))
        const t = await mtime(p)
        if (m && (!best || t > best.t)) best = { t, on: m[1] === 'true' }
      } catch {
        // Not this profile.
      }
    }
  }
  return best ? best.on : null
}

/** Premiere's Viewer Gamma when the project has never changed it. */
export const DEFAULT_VIEWER_GAMMA = 2.4

/**
 * The project file as last read: its XML, or why it couldn't be read, and
 * what has been parsed out of it since (fromProject).
 */
let projectCache: { path: string; mtime: number; xml: string | null; error: Error | null; at: number; parsed: Map<string, unknown> } | null = null

/** How long a failed read stands before the file is tried again. */
const PROJECT_RETRY_MS = 30_000

/**
 * The .prproj's XML (gunzipped), re-read only when the file changes. Throws
 * if it can't be read, and again without retrying for the next half minute:
 * one capture or Apply asks for several things from the file, and each would
 * otherwise wait out its own failed read of a large project.
 */
async function projectXml(projectPath: string): Promise<string> {
  const t = await mtime(projectPath)
  const c = projectCache
  if (c && c.path === projectPath && c.mtime === t) {
    if (c.xml !== null) return c.xml
    if (c.error && Date.now() - c.at < PROJECT_RETRY_MS) throw c.error
  }
  try {
    let bytes = await readBytes(projectPath)
    if (bytes[0] === 0x1f && bytes[1] === 0x8b) bytes = await gunzip(bytes)
    const xml = new TextDecoder().decode(bytes)
    projectCache = { path: projectPath, mtime: t, xml, error: null, at: Date.now(), parsed: new Map() }
    return xml
  } catch (e) {
    const error = e instanceof Error ? e : new Error(String(e))
    projectCache = { path: projectPath, mtime: t, xml: null, error, at: Date.now(), parsed: new Map() }
    throw error
  }
}

/**
 * `parse` of the project's XML, kept under `key` until the file changes:
 * every capture asks again, and each parse walks the whole file. What comes
 * back is shared between callers, so it is only ever read.
 */
async function fromProject<T>(projectPath: string, key: string, parse: (xml: string) => T): Promise<T> {
  const xml = await projectXml(projectPath)
  const parsed = projectCache!.parsed
  if (!parsed.has(key)) parsed.set(key, parse(xml))
  return parsed.get(key) as T
}

/**
 * A sequence's colour setup as the project was last saved (core/prproj.ts),
 * for the UXP build, whose API doesn't have it. null when the file doesn't
 * have the sequence (never saved since it was made).
 */
export async function projectSequenceColour(projectPath: string, guid: string | null, name: string | null): Promise<ColourSetup | null> {
  return fromProject(projectPath, `colour|${guid}|${name}`, (xml) => sequenceColourFromProject(xml, guid, name))
}

/**
 * The sequence's video clips as last saved, with Scale to Frame Size and
 * their media's colour space (core/prproj.ts sequenceClipsFromProject), for
 * the UXP build. null when the file doesn't have the sequence.
 */
export async function projectSequenceClips(projectPath: string, guid: string | null, name: string | null): Promise<SavedClip[] | null> {
  return fromProject(projectPath, `clips|${guid}|${name}`, (xml) => sequenceClipsFromProject(xml, guid, name))
}

/** Whether Premiere converts log media in the sequence itself, as last saved (core/prproj.ts); null when the file doesn't say. */
export async function projectLogColourManagement(projectPath: string, guid: string | null, name: string | null): Promise<boolean | null> {
  return fromProject(projectPath, `log|${guid}|${name}`, (xml) => logColourManagementFromProject(xml, guid, name))
}

/** The sequence's own Color Mode Effect's operations as last saved (Premiere 27), else null. */
export async function projectSequenceColorMode(projectPath: string, guid: string | null, name: string | null): Promise<ColorModeOp[] | null> {
  return fromProject(projectPath, `colorMode|${guid}|${name}`, (xml) => sequenceColorModeFromProject(xml, guid, name))
}

/**
 * The project's Viewer Gamma (1.96, 2.2 or 2.4) as last saved: scripting
 * doesn't expose it, but the .prproj (gzipped XML) keeps it in
 * ColorManagementSettings as "sdrGamma":220. Premiere only writes it once it
 * differs from the default (a project showing 2.4 in Project Settings › Color
 * has no sdrGamma), so a missing key means 2.4. Throws if the file can't be read.
 */
export async function projectViewerGamma(projectPath: string): Promise<number> {
  const m = /"sdrGamma"\s*:\s*(\d+)/.exec(await projectXml(projectPath))
  return m ? Number(m[1]) / 100 : DEFAULT_VIEWER_GAMMA
}

/** Chromium's own gunzip (CEP's Chromium 99 and UXP's WebView both have it). */
async function gunzip(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([bytes as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new DecompressionStream('gzip'))
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

// ---------------------------------------------------------------- base64

export function toBase64(bytes: Uint8Array): string {
  let s = ''
  const CHUNK = 0x8000
  for (let i = 0; i < bytes.length; i += CHUNK) s += String.fromCharCode(...bytes.subarray(i, i + CHUNK))
  return btoa(s)
}

export function fromBase64(b64: string): Uint8Array {
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}
