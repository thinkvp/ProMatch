/**
 * The UXP plugin's side of the bridge (the panel's side is
 * src/panel/bridge.ts). The panel runs in the <webview> of uxp/index.html
 * and asks for Premiere (premiere.ts), the disk (files.ts) and the shell;
 * this answers each request and sends Premiere's panel colour when it
 * changes.
 */
import { fileOps } from './files.ts'
import { premiereOps, Unsupported } from './premiere.ts'
import { opEnded, opStarted, startEventProbe } from './event-probe.ts'
import { opEnd, opStart, startUnsavedTracking } from './unsaved.ts'

/* eslint-disable @typescript-eslint/no-explicit-any */
declare const require: (id: string) => any

const uxp = require('uxp')
const PLUGIN_ID = 'com.promatch.uxp'
const PANEL_ID = 'promatch'

const webview = document.getElementById('panel') as any

/*
 * A trace of the bridge in the data folder (uxp-host.log), readable without
 * UXP Developer Tools, whose console is the only other place to look. Off
 * unless <data>/uxp-trace exists (checked at load): it rewrites the file as
 * the panel polls.
 */
const trace: string[] = []
let traceTimer: ReturnType<typeof setTimeout> | null = null
let tracing: boolean | null = null // null until the flag file has been checked
let traceDir = ''
function dlog(msg: string): void {
  if (tracing === false) return
  trace.push(`${new Date().toISOString()} ${msg}`)
  if (trace.length > 400) trace.splice(0, trace.length - 400)
  if (tracing === null || traceTimer) return
  traceTimer = setTimeout(async () => {
    traceTimer = null
    try {
      await fileOps.writeText(traceDir + 'uxp-host.log', `${trace.join('\n')}\n`)
    } catch {
      // Tracing must never break the bridge.
    }
  }, 300)
}
void (async () => {
  try {
    const env = (await fileOps.env()) as { appData: string; platform: string }
    const sep = env.platform === 'darwin' ? '/' : '\\'
    traceDir = `${env.appData}${sep}ProMatch${sep}`
    tracing = !!(await fileOps.stat(traceDir + 'uxp-trace'))
  } catch {
    tracing = false
  }
  if (!tracing) trace.length = 0
  else dlog('tracing (uxp-trace exists)')
})()

function send(msg: unknown): void {
  const text = JSON.stringify(msg)
  try {
    webview.postMessage(text)
  } catch (e) {
    dlog(`postMessage(text) threw ${(e as Error)?.message ?? e}; trying with '*'`)
    try {
      // Some UXP versions want a target origin.
      webview.postMessage(text, '*')
    } catch (e2) {
      dlog(`postMessage(text, '*') threw ${(e2 as Error)?.message ?? e2}`)
    }
  }
}

/** News for the panel (bridge.ts `on`). */
function emit(event: string, data: unknown): void {
  send({ pm: 1, event, data })
}

const shellOps: Record<string, (...args: any[]) => Promise<unknown>> = {
  async openExternal(url: string) {
    if (!/^https:\/\//.test(url)) throw new Error('Only https links open from the panel.')
    await uxp.shell.openExternal(url)
  },
  /** Show this panel (Edit LUT asks while it is behind another one). */
  async showPanel() {
    const tried: string[] = []
    const plugins = uxp.pluginManager?.plugins
    tried.push(`pluginManager ${typeof uxp.pluginManager}, plugins ${plugins ? [...plugins].map((p: any) => p.id).join('|') : 'none'}`)
    for (const p of plugins ?? []) {
      if (p.id !== PLUGIN_ID) continue
      tried.push(`methods ${Object.getOwnPropertyNames(Object.getPrototypeOf(p)).join(',')}`)
      if (typeof p.showPanel === 'function') {
        try {
          await p.showPanel(PANEL_ID)
          dlog(`showPanel: ${tried.join('; ')}; shown`)
          return true
        } catch (e) {
          tried.push(`showPanel threw ${(e as Error).message}`)
        }
      }
    }
    try {
      const panel = uxp.entrypoints?.getPanel?.(PANEL_ID)
      tried.push(`entrypoints.getPanel ${panel ? Object.getOwnPropertyNames(Object.getPrototypeOf(panel)).join(',') : 'none'}`)
      if (panel && typeof panel.show === 'function') {
        await panel.show()
        dlog(`showPanel: ${tried.join('; ')}; shown through entrypoints`)
        return true
      }
    } catch (e) {
      tried.push(`entrypoints threw ${(e as Error).message}`)
    }
    dlog(`showPanel: ${tried.join('; ')}; not shown`)
    return false
  },
}

async function handle(req: { id: number; channel: string; op: string; args?: unknown }): Promise<unknown> {
  if (req.channel === 'host') {
    const fn = premiereOps[req.op]
    if (!fn) throw new Error(`${req.op} is not in the UXP build.`)
    // The event probe notes which events ProMatch's own operations set off.
    opStarted(req.op)
    // Changes ProMatch makes itself don't count as unsaved (unsaved.ts).
    opStart()
    try {
      return await fn(req.args)
    } finally {
      opEnd()
      opEnded(req.op)
    }
  }
  const table = req.channel === 'fs' ? fileOps : req.channel === 'shell' ? shellOps : null
  const fn = table?.[req.op]
  if (!fn) throw new Error(`Unknown request ${req.channel}.${req.op}.`)
  return fn(...((req.args as unknown[]) ?? []))
}

webview.addEventListener('message', (e: any) => {
  let req: any
  try {
    // UXP hands the page's string over JSON-encoded once more (tested 26.3.2).
    req = e.message ?? e.data
    for (let i = 0; i < 3 && typeof req === 'string'; i++) req = JSON.parse(req)
  } catch {
    return
  }
  if (!req || req.pm !== 1 || typeof req.id !== 'number') {
    dlog(`ignored message: ${String(e.message ?? e.data).slice(0, 120)}`)
    return
  }
  dlog(`<- ${req.id} ${req.channel}.${req.op}`)
  handle(req).then(
    (data) => {
      dlog(`-> ${req.id} ok`)
      send({ pm: 1, id: req.id, ok: true, data: data === undefined ? null : data })
    },
    (err) => {
      const stack = err?.stack ? String(err.stack).split('\n').slice(0, 6).join('\n') : ''
      dlog(`-> ${req.id} error: ${err?.message ?? err}${stack ? `\n${stack}` : ''}`)
      const msg = err instanceof Unsupported ? err.message : err?.message ? String(err.message) : String(err)
      if (!(err instanceof Unsupported)) console.error(`ProMatch ${req.channel}.${req.op}:`, err)
      send({ pm: 1, id: req.id, ok: false, error: msg })
    },
  )
})

// ------------------------------------------------------------------ theme

/** "rgb(35, 35, 35)" or "#232323" -> [r, g, b]. */
function parseColour(s: string): [number, number, number] | null {
  const t = s.trim()
  let m = /^rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)/i.exec(t)
  if (m) return [Number(m[1]), Number(m[2]), Number(m[3])]
  m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})/i.exec(t)
  if (m) return [parseInt(m[1], 16), parseInt(m[2], 16), parseInt(m[3], 16)]
  return null
}

let lastTheme = ''
function sendTheme(force = false): void {
  try {
    const bg = parseColour(getComputedStyle(document.body).getPropertyValue('--uxp-host-background-color'))
    const key = bg ? bg.join(',') : ''
    if (bg && (force || key !== lastTheme)) {
      lastTheme = key
      emit('theme', bg)
    }
  } catch {
    // No theme variables: the panel keeps its dark defaults.
  }
}

// The page sends nothing until it has loaded; tell it the colour then, and
// whenever Premiere's brightness changes.
webview.addEventListener('loadstop', () => {
  dlog('webview loadstop')
  sendTheme(true)
})
webview.addEventListener('loaderror', (e: any) => dlog(`webview loaderror ${e?.code ?? ''} ${e?.message ?? ''}`))
// Unsaved changes since the last save (unsaved.ts), for the panel's "save first" warning.
startUnsavedTracking()
// Project events probe (event-probe.ts): while <data>/uxp-events-request exists.
void (async () => {
  try {
    const env = (await fileOps.env()) as { appData: string; platform: string }
    const sep = env.platform === 'darwin' ? '/' : '\\'
    await startEventProbe(`${env.appData}${sep}ProMatch`, sep, async () => {
      try {
        return ((await premiereOps.PM_projectInfo()) as { path: string | null }).path
      } catch {
        return null
      }
    })
  } catch (e) {
    dlog(`event probe failed: ${(e as Error)?.message ?? e}`)
  }
})()
// Developer probe (premiere.ts PM_probe): runs at load when
// <data>/uxp-probe-request exists, and writes <data>/uxp-probe.json.
void (async () => {
  try {
    const env = (await fileOps.env()) as { appData: string; platform: string }
    const sep = env.platform === 'darwin' ? '/' : '\\'
    const dir = `${env.appData}${sep}ProMatch`
    if (!(await fileOps.stat(`${dir}${sep}uxp-probe-request`))) return
    await fileOps.remove(`${dir}${sep}uxp-probe-request`)
    // The plugin can load before a project is open: wait (10 min at most) for a sequence.
    let report: unknown = null
    for (let i = 0; i < 120 && report === null; i++) {
      try {
        report = await premiereOps.PM_probe()
      } catch (e) {
        dlog(`probe waiting: ${(e as Error)?.message ?? e}`)
        await new Promise((r) => setTimeout(r, 5000))
      }
    }
    if (report === null) return
    await fileOps.writeText(`${dir}${sep}uxp-probe.json`, JSON.stringify(report, null, 1))
    dlog('probe written')
  } catch (e) {
    dlog(`probe failed: ${(e as Error)?.message ?? e}`)
  }
})()
dlog(`host.js loaded; webview ${webview ? webview.tagName : 'missing'}, postMessage ${typeof webview?.postMessage}`)
setInterval(() => sendTheme(), 2000)
