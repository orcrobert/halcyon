import type { Atmosphere, PaginatedResponse } from '../types'

export const MAX_TITLE_LENGTH = 120

export interface HistoryList {
  key: string
  items: Atmosphere[]
  total: number
  cursor: string | null
  error: string | null
}

export const EMPTY_HISTORY: HistoryList = {
  key: '',
  items: [],
  total: 0,
  cursor: null,
  error: null,
}

function newestFirst(a: Atmosphere, b: Atmosphere): number {
  return Date.parse(b.created_at) - Date.parse(a.created_at) || b.id - a.id
}

export function firstPage(
  key: string,
  page: PaginatedResponse<Atmosphere>,
  removed: ReadonlySet<number>,
): HistoryList {
  return {
    key,
    items: page.data.filter((a) => !removed.has(a.id)),
    total: page.meta.total,
    cursor: page.meta.next_cursor,
    error: null,
  }
}

export function nextPage(
  list: HistoryList,
  cursor: string,
  page: PaginatedResponse<Atmosphere>,
  removed: ReadonlySet<number>,
): HistoryList {
  if (list.cursor !== cursor) return list
  const known = new Set(list.items.map((a) => a.id))
  return {
    ...list,
    items: [...list.items, ...page.data.filter((a) => !known.has(a.id) && !removed.has(a.id))],
    total: page.meta.total,
    cursor: page.meta.next_cursor,
  }
}

export function withoutItem(list: HistoryList, id: number): HistoryList {
  if (!list.items.some((a) => a.id === id)) return list
  return { ...list, items: list.items.filter((a) => a.id !== id), total: Math.max(0, list.total - 1) }
}

export function withItem(list: HistoryList, item: Atmosphere): HistoryList {
  if (list.items.some((a) => a.id === item.id)) return list
  return { ...list, items: [...list.items, item].sort(newestFirst), total: list.total + 1 }
}

export function patchItem(list: HistoryList, id: number, changes: Partial<Atmosphere>): HistoryList {
  return { ...list, items: list.items.map((a) => (a.id === id ? { ...a, ...changes } : a)) }
}

export function keepNewerDetails(previous: Atmosphere, next: Atmosphere): Atmosphere {
  if (Date.parse(next.updated_at) >= Date.parse(previous.updated_at)) return next
  return {
    ...next,
    title: previous.title,
    favourite: previous.favourite,
    updated_at: previous.updated_at,
  }
}
