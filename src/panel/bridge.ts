/**
 * The UXP build runs this panel inside a <webview> in the UXP plugin
 * (uxp/index.html), because UXP's own canvas has no pixel access
 * (spikes/SPIKES.md U2). The page can't reach Premiere or the disk itself, so
 * it asks the plugin over UXP's message bridge: src/uxp/main.ts answers.
 *
 *   page -> plugin: window.uxpHost.postMessage(JSON string)
 *   plugin -> page: webview.postMessage(JSON string), a `message` event here
 *
 * Request  { pm: 1, id, channel: 'fs' | 'host' | 'shell', op, args }
 * Reply    { pm: 1, id, ok: true, data } | { pm: 1, id, ok: false, error }
 * Event    { pm: 1, event, data } (the plugin's own news, e.g. the theme)
 *
 * In CEP or a plain browser there is no window.uxpHost and `inUxp` is false.
 */

interface UxpHost {
  postMessage(message: string): void
}

const uxpHost = (window as unknown as { uxpHost?: UxpHost }).uxpHost

export const inUxp = !!uxpHost && typeof uxpHost.postMessage === 'function'

export type Channel = 'fs' | 'host' | 'shell'

interface Pending {
  resolve(data: unknown): void
  reject(e: Error): void
  timer: ReturnType<typeof setTimeout> | null
}

const pending = new Map<number, Pending>()
const listeners = new Map<string, Array<(data: unknown) => void>>()
let nextId = 1

if (inUxp) {
  window.addEventListener('message', (e: MessageEvent) => {
    let m: { pm?: number; id?: number; ok?: boolean; data?: unknown; error?: string; event?: string }
    try {
      // Unwrap until it's an object: UXP may JSON-encode a message once more on the way.
      m = e.data
      for (let i = 0; i < 3 && typeof m === 'string'; i++) m = JSON.parse(m as unknown as string)
    } catch {
      return
    }
    if (!m || m.pm !== 1) return
    if (m.event) {
      for (const fn of listeners.get(m.event) ?? []) fn(m.data)
      return
    }
    const p = m.id === undefined ? undefined : pending.get(m.id)
    if (!p) return
    pending.delete(m.id!)
    if (p.timer) clearTimeout(p.timer)
    if (m.ok) p.resolve(m.data)
    else p.reject(new Error(m.error ?? 'The UXP plugin gave no reason.'))
  })
}

/**
 * Ask the plugin. `timeoutMs` 0 waits for ever (a frame export or an Apply
 * can take a while on a big project); the default catches a plugin that
 * never loaded its side of the bridge.
 */
export function call<T>(channel: Channel, op: string, args?: unknown, timeoutMs = 60000): Promise<T> {
  if (!uxpHost) return Promise.reject(new Error('Not running inside the ProMatch UXP plugin.'))
  return new Promise<T>((resolve, reject) => {
    const id = nextId++
    const timer = timeoutMs
      ? setTimeout(() => {
          pending.delete(id)
          reject(new Error(`${channel}.${op}: the UXP plugin did not answer in ${Math.round(timeoutMs / 1000)} s.`))
        }, timeoutMs)
      : null
    pending.set(id, { resolve: resolve as (d: unknown) => void, reject, timer })
    try {
      uxpHost.postMessage(JSON.stringify({ pm: 1, id, channel, op, args }))
    } catch (e) {
      pending.delete(id)
      if (timer) clearTimeout(timer)
      reject(e as Error)
    }
  })
}

/** News the plugin sends unasked (see src/uxp/main.ts `emit`). */
export function on(event: string, fn: (data: unknown) => void): void {
  const list = listeners.get(event) ?? []
  list.push(fn)
  listeners.set(event, list)
}
