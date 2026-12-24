import { useCallback, useEffect, useRef, useState } from 'react'
import { listAtmospheres } from '../api/atmospheres'
import { extractErrors } from '../api/errors'
import type { Atmosphere } from '../types'
import {
  EMPTY_HISTORY,
  firstPage,
  nextPage,
  patchItem,
  withItem,
  withoutItem,
  type HistoryList,
} from './historyList'

export function useHistoryList(open: boolean, q: string, favourite: boolean) {
  const [list, setList] = useState<HistoryList>(EMPTY_HISTORY)
  const [attempt, setAttempt] = useState(0)
  const [pending, setPending] = useState<string | null>(null)
  const [moreError, setMoreError] = useState<{ cursor: string; message: string } | null>(null)
  const removed = useRef(new Set<number>())
  const key = JSON.stringify([q, favourite, attempt])

  useEffect(() => {
    if (!open) return
    let cancelled = false
    listAtmospheres({ q, favourite })
      .then((page) => {
        if (cancelled) return
        setList(firstPage(key, page, removed.current))
        setPending(null)
        setMoreError(null)
      })
      .catch((error) => {
        if (cancelled) return
        setList({ ...EMPTY_HISTORY, key, error: extractErrors(error).message })
      })
    return () => { cancelled = true }
  }, [open, q, favourite, key])

  const loading = open && list.key !== key
  const { cursor } = list

  const loadMore = useCallback(async () => {
    if (!cursor || loading || pending === cursor) return
    setPending(cursor)
    setMoreError(null)
    try {
      const page = await listAtmospheres({ q, favourite, cursor })
      setList((current) => nextPage(current, cursor, page, removed.current))
    } catch (error) {
      setMoreError({ cursor, message: extractErrors(error).message })
    } finally {
      setPending((current) => (current === cursor ? null : current))
    }
  }, [cursor, loading, pending, q, favourite])

  const remove = useCallback((id: number) => {
    removed.current.add(id)
    setList((current) => withoutItem(current, id))
  }, [])

  const restore = useCallback((item: Atmosphere) => {
    removed.current.delete(item.id)
    setList((current) => (current.key === key ? withItem(current, item) : current))
  }, [key])

  const patch = useCallback((id: number, changes: Partial<Atmosphere>) => {
    setList((current) => patchItem(current, id, changes))
  }, [])

  const drop = useCallback((id: number) => {
    setList((current) => withoutItem(current, id))
  }, [])

  return {
    items: list.items,
    total: list.total,
    hasMore: cursor !== null,
    error: loading ? null : list.error,
    loading,
    loadingMore: pending !== null && pending === cursor,
    moreError: moreError && moreError.cursor === cursor ? moreError.message : null,
    retry: () => setAttempt((n) => n + 1),
    loadMore,
    remove,
    restore,
    patch,
    drop,
  }
}
