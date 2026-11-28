/**
 * The disk, for the panel in the WebView (src/panel/files.ts `uxpBackend`):
 * the same primitives as its CEP backend, with UXP's fs module. Binary data
 * crosses the bridge as base64.
 *
 * UXP's fs takes native paths (no scheme = file:) and plugin:/ paths, needs
 * "localFileSystem": "fullAccess" for paths outside the plugin, and mirrors
 * Node's fs/promises; what it lacks is filled in here (mkdir -p, replacing
 * rename, copy).
 */
import type { Env, Stat } from '../panel/files.ts'

/* eslint-disable @typescript-eslint/no-explicit-any */
declare const require: (id: string) => any

const fs = require('fs')
const os = require('os')
const uxp = require('uxp')

const platform: 'win32' | 'darwin' = String(os.platform()) === 'darwin' ? 'darwin' : 'win32'
const SEP = platform === 'darwin' ? '/' : '\\'

function parent(p: string): string {
  const t = p.replace(/[\\/]+$/, '')
  const i = Math.max(t.lastIndexOf('/'), t.lastIndexOf('\\'))
  return i <= 0 ? t : t.slice(0, i)
}

async function stat(p: string): Promise<Stat | null> {
  try {
    const s = await fs.lstat(p)
    const m = typeof s.mtimeMs === 'number' ? s.mtimeMs : s.mtime instanceof Date ? s.mtime.getTime() : Number(s.mtime) || 0
    return { mtimeMs: m, size: Number(s.size) || 0 }
  } catch {
    return null
  }
}

async function mkdirp(dir: string): Promise<void> {
  if (await stat(dir)) return
  try {
    await fs.mkdir(dir, { recursive: true })
  } catch {
    // Older UXP without `recursive`: one level at a time.
    const up = parent(dir)
    if (up !== dir) await mkdirp(up)
    if (!(await stat(dir))) await fs.mkdir(dir)
  }
}

function toBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf)
  let s = ''
  const CHUNK = 0x8000
  for (let i = 0; i < bytes.length; i += CHUNK) s += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + CHUNK)))
  return btoa(s)
}

function fromBase64(b64: string): ArrayBuffer {
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out.buffer
}

async function readBinary(p: string): Promise<ArrayBuffer> {
  // No encoding: an ArrayBuffer.
  return fs.readFile(p)
}

export const fileOps: Record<string, (...args: any[]) => Promise<unknown>> = {
  async env(): Promise<Env> {
    const home = String(os.homedir()).replace(/[\\/]+$/, '')
    return {
      platform,
      home,
      appData: platform === 'darwin' ? `${home}/Library/Application Support` : `${home}${SEP}AppData${SEP}Roaming`,
      // UXP has no environment variables; OneDrive's usual place.
      oneDrive: platform === 'darwin' ? null : `${home}${SEP}OneDrive`,
      pid: 1 + Math.floor(Math.random() * 99999),
    }
  },
  stat,
  async readText(p: string) {
    return fs.readFile(p, { encoding: 'utf-8' })
  },
  async writeText(p: string, text: string) {
    await fs.writeFile(p, text, { encoding: 'utf-8' })
  },
  async readBase64(p: string) {
    return toBase64(await readBinary(p))
  },
  async writeBase64(p: string, b64: string) {
    await fs.writeFile(p, fromBase64(b64))
  },
  async listDir(dir: string) {
    return fs.readdir(dir)
  },
  mkdirp,
  async rename(from: string, to: string) {
    try {
      await fs.rename(from, to)
    } catch (e) {
      // Node replaces an existing target; UXP may not.
      if (!(await stat(to))) throw e
      await fs.unlink(to)
      await fs.rename(from, to)
    }
  },
  async copyFile(from: string, to: string) {
    try {
      await fs.copyFile(from, to)
    } catch {
      await fs.writeFile(to, await readBinary(from))
    }
  },
  async remove(p: string) {
    await fs.unlink(p)
  },
  /** Open the folder holding `p` (UXP can't select the file in it). */
  async reveal(p: string) {
    await uxp.shell.openPath(parent(p))
  },
  /** One of the plugin's own files, for a WebView that can't fetch plugin:/ (opencv.ts). */
  async readPluginBase64(rel: string) {
    return toBase64(await readBinary(`plugin:/panel/${rel}`))
  },
}
