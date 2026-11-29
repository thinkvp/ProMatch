/**
 * Whether the project has changes since it was last saved, for the panel's
 * "save first" warning: ProMatch reads clip settings from the saved .prproj
 * (core/prproj.ts), so changes since then aren't seen.
 *
 * Premiere 27.0 (probed with event-probe.ts, 2026-11-29):
 * - ProjectEvent.DIRTY goes to the project, not the application: it needs
 *   EventManager.addEventListener(project, …), attached once a project opens
 *   (the plugin can load before one is open).
 * - It fires on every change, not just the first after a save.
 * - Saving sends one too (about half a second after the file is written),
 *   and the event doesn't say clean or dirty; the file's time tells.
 * - ProMatch's own captures and Applies fire it (muting tracks, Motion, the
 *   effect): those are left out, since they don't touch what ProMatch reads.
 *
 * So: unsaved = an outside change came after the last save (plus the save's
 * own event a moment later).
 */
// Loaded when first used, so tests can stand in for it (setForTest).
let api: any = null
const ppro = (): any => (api ??= require('premierepro'))
let now = (): number => Date.now()

/** Tests: a stand-in for require('premierepro') and a clock; resets all state. */
export function setForTest(fake: any, clock: () => number): void {
  api = fake
  now = clock
  lastChange.clear()
  attached.clear()
  ops = 0
  opEndedAt = 0
  working = false
}

/** After a ProMatch operation ends, its last events still arrive (seen 7 ms later). */
const AFTER_OP_MS = 1000
/** A save's own Dirty event arrives after the file is written (seen 0.47 s). */
const AFTER_SAVE_MS = 1500

/** Per project (guid or name): when an outside change last came. */
const lastChange = new Map<string, number>()
const attached = new Set<string>()
let ops = 0
let opEndedAt = 0
let working = false

export function opStart(): void {
  ops++
}
export function opEnd(): void {
  ops = Math.max(0, ops - 1)
  opEndedAt = now()
}

const keyOf = (proj: any): string => String(proj?.guid ?? proj?.name ?? '')

async function attach(fresh: boolean): Promise<void> {
  try {
    const proj = await ppro().Project.getActiveProject()
    if (!proj) return
    const key = keyOf(proj)
    // Just opened: nothing unsaved yet.
    if (fresh) lastChange.delete(key)
    if (attached.has(key)) return
    ppro().EventManager.addEventListener(proj, ppro().Constants.ProjectEvent.DIRTY, () => {
      if (ops > 0 || now() - opEndedAt < AFTER_OP_MS) return
      lastChange.set(key, now())
    })
    attached.add(key)
    working = true
  } catch {
    // No events here (older Premiere): the panel falls back to its reminder.
  }
}

/** Start tracking (plugin load). Does nothing where Premiere has no project events. */
export function startUnsavedTracking(): void {
  const ev = ppro().Constants?.ProjectEvent
  if (!ppro().EventManager?.addGlobalEventListener || !ppro().EventManager?.addEventListener || !ev?.DIRTY) return
  try {
    ppro().EventManager.addGlobalEventListener(ev.OPENED, () => void attach(true))
    ppro().EventManager.addGlobalEventListener(ev.ACTIVATED, () => void attach(false))
  } catch {
    return
  }
  void attach(false)
}

/**
 * The active project's state: `unsaved` when an outside change came after
 * the file was last written (`savedAt`, ms). Null when it can't be told
 * (no project events, or no project file yet).
 */
export async function unsavedState(savedAt: (path: string) => Promise<number | null>): Promise<{ unsaved: boolean; changedAt: number | null; savedAt: number | null } | null> {
  if (!working) return null
  const proj = await ppro().Project.getActiveProject()
  if (!proj) return null
  if (!attached.has(keyOf(proj))) await attach(false)
  const path = String(proj.path ?? '')
  const saved = path ? await savedAt(path) : null
  const changed = lastChange.get(keyOf(proj)) ?? null
  return { unsaved: changed !== null && (saved === null || changed > saved + AFTER_SAVE_MS), changedAt: changed, savedAt: saved }
}
