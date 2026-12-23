import type { ElementMixUpdate } from '../types'

export const DEBOUNCE_MS = 250

const MIX_KEYS = ['volume', 'pan', 'depth', 'eq_json', 'muted'] as const

interface PendingEntry {
  patch: ElementMixUpdate
  timer: ReturnType<typeof setTimeout> | null
  sending: Promise<void> | null
}

export type SendPatch = (id: number, patch: ElementMixUpdate) => Promise<unknown>

export function createPatchQueue(send: SendPatch) {
  const entries = new Map<number, PendingEntry>()
  const held = new Set<number>()
  let lock: Promise<unknown> = Promise.resolve()

  function clearTimer(entry: PendingEntry) {
    if (entry.timer) clearTimeout(entry.timer)
    entry.timer = null
  }

  function schedule(id: number) {
    const entry = entries.get(id)
    if (!entry) return
    clearTimer(entry)
    entry.timer = setTimeout(() => flush(id), DEBOUNCE_MS)
  }

  function transmit(id: number, entry: PendingEntry): Promise<void> {
    const patch = entry.patch
    if (Object.keys(patch).length === 0) return Promise.resolve()
    entry.patch = {}
    clearTimer(entry)
    entry.sending = (async () => {
      try {
        await send(id, patch)
      } catch (err) {
        console.error(`PATCH /elements/${id} failed`, err)
      } finally {
        entry.sending = null
        if (Object.keys(entry.patch).length > 0) schedule(id)
      }
    })()
    return entry.sending
  }

  function flush(id: number): Promise<void> {
    const entry = entries.get(id)
    if (!entry || held.has(id)) return Promise.resolve()
    return entry.sending ?? transmit(id, entry)
  }

  async function drain(id: number) {
    const entry = entries.get(id)
    if (!entry) return
    clearTimer(entry)
    while (entry.sending) await entry.sending
    await transmit(id, entry)
  }

  function enqueue(id: number, patch: ElementMixUpdate) {
    let entry = entries.get(id)
    if (!entry) {
      entry = { patch: {}, timer: null, sending: null }
      entries.set(id, entry)
    }
    Object.assign(entry.patch, patch)
    schedule(id)
  }

  async function flushAll() {
    await Promise.all(
      Array.from(entries, ([id, entry]) => {
        clearTimer(entry)
        return flush(id)
      }),
    )
  }

  async function holdWhile<T>(ids: number[], action: () => Promise<T>): Promise<T> {
    await Promise.all(ids.map(drain))
    ids.forEach((id) => held.add(id))
    try {
      const result = await action()
      for (const id of ids) {
        const entry = entries.get(id)
        if (entry) for (const key of MIX_KEYS) delete entry.patch[key]
      }
      return result
    } finally {
      ids.forEach((id) => held.delete(id))
      await Promise.all(ids.map(drain))
    }
  }

  function replaceMix<T>(ids: number[], action: () => Promise<T>): Promise<T> {
    const run = lock.then(() => holdWhile(ids, action))
    lock = run.catch(() => {})
    return run
  }

  function takeAll(): [number, ElementMixUpdate][] {
    const taken: [number, ElementMixUpdate][] = []
    entries.forEach((entry, id) => {
      if (entry.sending || Object.keys(entry.patch).length === 0) return
      taken.push([id, entry.patch])
      entry.patch = {}
      clearTimer(entry)
    })
    return taken
  }

  function cancelTimers() {
    entries.forEach(clearTimer)
  }

  return { enqueue, flushAll, replaceMix, takeAll, cancelTimers }
}
