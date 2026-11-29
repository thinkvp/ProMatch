/**
 * Developer probe of Premiere's project events (unsaved-changes tracking):
 * runs while <data>/uxp-events-request exists at load, and logs to
 * <data>/uxp-events.log every project event Premiere sends, with when the
 * project file was last saved and which ProMatch operation (if any) was
 * running, so it shows whether EVENT_DIRTY fires on every change or once per
 * save, whether saving sends anything, and whether ProMatch's own captures
 * and Applies set it off. Reads only.
 *
 * Adobe's importer plugin (Premiere 27.0) listens with
 * require('premierepro').eventRoot.addEventListener(ProjectEvent.EVENT_DIRTY, …);
 * EventManager is tried too, as the docs describe it.
 */
import { fileOps } from './files.ts'

const ppro = require('premierepro')

let lines: string[] = []
let timer: ReturnType<typeof setTimeout> | null = null
let logPath = ''
let projectPath: () => Promise<string | null> = async () => null
/** The ProMatch host operation running now, if any (main.ts handle). */
export let currentOp: string | null = null
let active = false

/** Operations that change the project (the rest only read, and would flood the log). */
const CHANGES = /^PM_(captureFrame|applyMatch|addLumetri|clipGeometry)$/
export function opStarted(op: string): void {
  currentOp = op
  if (active && CHANGES.test(op)) write(`op start ${op}`)
}
export function opEnded(op: string): void {
  if (currentOp === op) currentOp = null
  if (active && CHANGES.test(op)) write(`op end   ${op}`)
}

function write(msg: string): void {
  lines.push(`${new Date().toISOString()} ${msg}`)
  if (lines.length > 3000) lines = lines.slice(-3000)
  if (timer) return
  timer = setTimeout(async () => {
    timer = null
    try {
      await fileOps.writeText(logPath, `${lines.join('\n')}\n`)
    } catch {
      // Diagnostics only.
    }
  }, 500)
}

const shallow = (v: any): string => {
  if (v === null || v === undefined || typeof v !== 'object') return String(v)
  const out: string[] = []
  for (let p = v; p && p !== Object.prototype; p = Object.getPrototypeOf(p)) {
    for (const k of Object.getOwnPropertyNames(p)) {
      if (k === 'constructor' || out.some((o) => o.startsWith(`${k}=`))) continue
      let x: any
      try {
        x = v[k]
      } catch (e) {
        x = `threw ${(e as Error).message}`
      }
      out.push(`${k}=${typeof x === 'function' ? 'fn' : typeof x === 'object' && x !== null ? (x.name ?? x.constructor?.name ?? 'obj') : String(x)}`)
      if (out.length > 24) break
    }
  }
  return `{${out.join(', ')}}`
}

/** Start logging if <dir>/uxp-events-request exists. */
export async function startEventProbe(dir: string, sep: string, project: () => Promise<string | null>): Promise<void> {
  if (!(await fileOps.stat(`${dir}${sep}uxp-events-request`))) return
  logPath = `${dir}${sep}uxp-events.log`
  projectPath = project
  active = true
  write('event probe started')
  // What the module offers for events.
  const eventish = Object.keys(ppro).filter((k) => /event/i.test(k))
  write(`premierepro keys with "event": ${eventish.join(', ') || '(none)'}`)
  const constants: Array<{ group: string; name: string; value: any }> = []
  for (const k of eventish) {
    const v = ppro[k]
    if (v && typeof v === 'object') {
      const own = Object.keys(v)
      write(`  ${k}: ${own.map((n) => `${n}=${typeof v[n] === 'function' ? 'fn' : JSON.stringify(v[n])}`).join(', ').slice(0, 1500)}`)
      for (const n of own) if (typeof v[n] === 'string' || typeof v[n] === 'number') constants.push({ group: k, name: n, value: v[n] })
    } else {
      write(`  ${k}: ${typeof v}`)
    }
  }
  if (ppro.Constants) {
    for (const k of Object.keys(ppro.Constants).filter((n) => /event/i.test(n))) {
      const v = ppro.Constants[k]
      write(`  Constants.${k}: ${v && typeof v === 'object' ? Object.keys(v).map((n) => `${n}=${JSON.stringify(v[n])}`).join(', ').slice(0, 1500) : typeof v}`)
      if (v && typeof v === 'object') for (const n of Object.keys(v)) constants.push({ group: `Constants.${k}`, name: n, value: v[n] })
    }
  }
  write(`eventRoot: ${ppro.eventRoot ? shallow(ppro.eventRoot) : '(none)'}`)
  write(`EventManager: ${ppro.EventManager ? shallow(ppro.EventManager) : '(none)'}`)

  // Project events only (saving, dirtying, opening, closing).
  const wanted = constants.filter((c) => (/project/i.test(c.group) || /dirty|save|close|open|activat|project/i.test(String(c.value))) && !/Selection/i.test(String(c.value)))
  const seen = new Set<string>()
  const handler = (via: string, label: string) => async (e: any) => {
    let mtime = 'unknown'
    try {
      const p = await projectPath()
      const st = (p ? await fileOps.stat(p) : null) as { mtimeMs: number } | null
      mtime = st ? new Date(st.mtimeMs).toISOString() : 'no file'
    } catch (err) {
      mtime = `stat threw ${(err as Error).message}`
    }
    write(`EVENT ${label} via ${via} | during ${currentOp ?? '(no ProMatch op)'} | project saved ${mtime} | ${shallow(e)}`)
  }
  for (const c of wanted) {
    const label = `${c.group}.${c.name}`
    if (seen.has(`${c.value}`)) continue
    seen.add(`${c.value}`)
    if (ppro.eventRoot?.addEventListener) {
      try {
        ppro.eventRoot.addEventListener(c.value, handler('eventRoot', label))
        write(`listening (eventRoot) ${label} = ${JSON.stringify(c.value)}`)
      } catch (e) {
        write(`eventRoot.addEventListener ${label} threw ${(e as Error).message}`)
      }
    }
    if (ppro.EventManager?.addGlobalEventListener) {
      try {
        ppro.EventManager.addGlobalEventListener(c.value, handler('EventManager global', label))
        write(`listening (EventManager global) ${label}`)
      } catch (e) {
        write(`EventManager.addGlobalEventListener ${label} threw ${(e as Error).message}`)
      }
    }
  }
  // Per project too (EventManager.addEventListener(target, event, fn)): Dirty
  // may go to the project, not the application. The plugin can load before a
  // project is open, so attach whenever one opens or becomes active.
  const attached = new Set<string>()
  const attach = async (why: string) => {
    try {
      const proj = await ppro.Project.getActiveProject()
      if (!proj) return write(`attach (${why}): no active project`)
      const id = String(proj.guid ?? proj.id ?? proj.name)
      if (attached.has(id)) return
      attached.add(id)
      for (const c of wanted) {
        try {
          ppro.EventManager.addEventListener(proj, c.value, handler('project', `${c.group}.${c.name}`))
        } catch (e) {
          write(`EventManager.addEventListener(project) ${c.group}.${c.name} threw ${(e as Error).message}`)
        }
      }
      write(`listening on project ${String(proj.name)} (${why})`)
    } catch (e) {
      write(`attach (${why}) threw ${(e as Error).message}`)
    }
  }
  if (ppro.EventManager?.addGlobalEventListener) {
    for (const ev of [ppro.Constants?.ProjectEvent?.OPENED, ppro.Constants?.ProjectEvent?.ACTIVATED].filter(Boolean)) {
      try {
        ppro.EventManager.addGlobalEventListener(ev, () => void attach(String(ev)))
      } catch {
        // Logged above for the same event.
      }
    }
  }
  await attach('at start')
}
