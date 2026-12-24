import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEBOUNCE_MS, createPatchQueue } from '../patchQueue'
import type { ElementMixUpdate } from '../../types'

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((r) => { resolve = r })
  return { promise, resolve }
}

function recorder() {
  const log: string[] = []
  const gates: ReturnType<typeof deferred>[] = []
  const send = async (id: number, patch: ElementMixUpdate) => {
    log.push(`send ${id} ${JSON.stringify(patch)}`)
    const gate = deferred()
    gates.push(gate)
    await gate.promise
    log.push(`done ${id}`)
  }
  return { log, gates, send }
}

const tick = () => vi.advanceTimersByTimeAsync(0)

describe('createPatchQueue replaceMix', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('sends a debounced edit and waits for it before acting', async () => {
    const { log, gates, send } = recorder()
    const queue = createPatchQueue(send)
    queue.enqueue(1, { pan: 0.5 })

    const done = queue.replaceMix([1], async () => { log.push('reset') })
    await tick()
    expect(log).toEqual(['send 1 {"pan":0.5}'])

    gates[0].resolve()
    await done
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS * 2)
    expect(log).toEqual(['send 1 {"pan":0.5}', 'done 1', 'reset'])
  })

  it('waits for an edit in flight and the one queued behind it', async () => {
    const { log, gates, send } = recorder()
    const queue = createPatchQueue(send)
    queue.enqueue(1, { volume: 1 })
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS)
    queue.enqueue(1, { volume: 2 })

    const done = queue.replaceMix([1], async () => { log.push('reset') })
    gates[0].resolve()
    await tick()
    expect(log).not.toContain('reset')
    gates[1].resolve()
    await done

    expect(log).toEqual(['send 1 {"volume":1}', 'done 1', 'send 1 {"volume":2}', 'done 1', 'reset'])
  })

  it('drops mix edits made during the action but keeps the rest', async () => {
    const { log, gates, send } = recorder()
    const queue = createPatchQueue(send)
    const gate = deferred()

    const done = queue.replaceMix([1], () => gate.promise)
    await tick()
    queue.enqueue(1, { pan: 0.4, tuning_hz: 432 })
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS * 2)
    expect(log).toEqual([])

    gate.resolve()
    await tick()
    gates[0].resolve()
    await done
    expect(log).toEqual(['send 1 {"tuning_hz":432}', 'done 1'])
  })

  it('keeps every held edit when the action fails', async () => {
    const { log, gates, send } = recorder()
    const queue = createPatchQueue(send)
    const gate = deferred()

    const done = queue.replaceMix([1], async () => {
      await gate.promise
      throw new Error('offline')
    })
    const failure = expect(done).rejects.toThrow('offline')
    await tick()
    queue.enqueue(1, { pan: 0.4 })
    gate.resolve()
    await tick()
    gates[0].resolve()
    await failure
    expect(log).toEqual(['send 1 {"pan":0.4}', 'done 1'])
  })

  it('leaves other layers alone', async () => {
    const { log, send } = recorder()
    const queue = createPatchQueue(send)
    const gate = deferred()

    void queue.replaceMix([1], () => gate.promise)
    queue.enqueue(2, { pan: 1 })
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS)

    expect(log).toEqual(['send 2 {"pan":1}'])
  })
})

describe('createPatchQueue edits', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('flushes an edit queued behind one in flight', async () => {
    const { log, gates, send } = recorder()
    const queue = createPatchQueue(send)
    queue.enqueue(1, { volume: 1 })
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS)
    queue.enqueue(1, { volume: 2 })

    let flushed = false
    const done = queue.flushAll().then(() => { flushed = true })
    await tick()
    gates[0].resolve()
    await tick()
    expect(flushed).toBe(false)
    gates[1].resolve()
    await done
    expect(log).toEqual(['send 1 {"volume":1}', 'done 1', 'send 1 {"volume":2}', 'done 1'])
  })

  it('reports edits a request started before cannot include', async () => {
    const { gates, send } = recorder()
    const queue = createPatchQueue(send)
    queue.enqueue(1, { pan: 0.5 })
    const before = queue.mark()
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS)
    gates[0].resolve()
    await tick()

    expect(queue.editsSince(before).get(1)).toEqual({ pan: 0.5 })
    expect(queue.editsSince(queue.mark()).size).toBe(0)
  })

  it('replaces older edits with a reset mix', async () => {
    const { gates, send } = recorder()
    const queue = createPatchQueue(send)
    const before = queue.mark()
    queue.enqueue(1, { pan: 0.5 })
    const done = queue.replaceMix([1], async () => {})
    await tick()
    gates[0].resolve()
    await done
    queue.record(1, { pan: 0 })

    expect(queue.editsSince(before).get(1)).toEqual({ pan: 0 })
  })
})
