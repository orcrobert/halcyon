import { describe, expect, it } from 'vitest'
import type { Atmosphere, PaginatedResponse } from '../../types'
import {
  EMPTY_HISTORY,
  firstPage,
  keepNewerDetails,
  nextPage,
  patchItem,
  withItem,
  withoutItem,
} from '../historyList'

function scene(id: number, extra: Partial<Atmosphere> = {}): Atmosphere {
  const at = new Date(Date.UTC(2026, 0, 1, 0, id)).toISOString()
  return {
    id, title: `Scene ${id}`, favourite: false, prompt: 'p', duration_s: 10, use_events: true,
    status: 'ready', progress: 100, current_stage: null, stage_detail: null, error: null,
    has_plan: false, started_at: at, generated_at: at, created_at: at, updated_at: at, ...extra,
  }
}

function page(ids: number[], total: number, cursor: string | null): PaginatedResponse<Atmosphere> {
  return {
    data: ids.map((id) => scene(id)),
    meta: { current_page: 1, last_page: 1, per_page: 20, total, next_cursor: cursor },
  }
}

const ids = (items: Atmosphere[]) => items.map((a) => a.id)
const none = new Set<number>()

describe('history list', () => {
  const start = firstPage('k', page([5, 4], 4, 'c1'), none)

  it('appends the next page without repeating rows', () => {
    const list = nextPage(start, 'c1', page([4, 3, 2], 4, null), none)
    expect(ids(list.items)).toEqual([5, 4, 3, 2])
    expect(list.cursor).toBeNull()
  })

  it('ignores a page requested for a cursor that is no longer current', () => {
    expect(nextPage(start, 'old', page([1], 9, null), none)).toBe(start)
  })

  it('keeps deleted rows out of a late response', () => {
    expect(ids(nextPage(start, 'c1', page([3, 2], 3, null), new Set([3])).items)).toEqual([5, 4, 2])
    expect(ids(firstPage('k', page([5, 4], 1, null), new Set([4])).items)).toEqual([5])
  })

  it('keeps the count with removals and puts a restored row back in date order', () => {
    const removed = withoutItem(start, 5)
    expect([ids(removed.items), removed.total]).toEqual([[4], 3])
    const restored = withItem(removed, scene(5))
    expect([ids(restored.items), restored.total]).toEqual([[5, 4], 4])
    expect(withoutItem(EMPTY_HISTORY, 1)).toBe(EMPTY_HISTORY)
    expect(withItem(restored, scene(5))).toBe(restored)
  })

  it('patches a row in place', () => {
    const list = patchItem(start, 4, { favourite: true })
    expect(ids(list.items)).toEqual([5, 4])
    expect(list.items[1].favourite).toBe(true)
  })
})

describe('keepNewerDetails', () => {
  const renamed = scene(1, { title: 'Mine', favourite: true, updated_at: '2026-02-01T00:00:00Z' })

  it('does not let an older poll response undo a rename', () => {
    const merged = keepNewerDetails(renamed, scene(1, { progress: 40 }))
    expect([merged.title, merged.favourite, merged.progress]).toEqual(['Mine', true, 40])
  })

  it('takes a newer response as it is', () => {
    const next = scene(1, { updated_at: '2026-03-01T00:00:00Z' })
    expect(keepNewerDetails(renamed, next)).toBe(next)
  })
})
