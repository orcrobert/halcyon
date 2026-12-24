import { useCallback, useEffect, useState } from 'react'
import { updateElement } from '../api/elements'
import { apiUrl, authHeaders } from '../api/client'
import { createPatchQueue } from './patchQueue'

export function useDebouncedPatcher() {
  const [queue] = useState(() => createPatchQueue(updateElement))

  const flushAllSync = useCallback(() => {
    for (const [id, patch] of queue.takeAll()) {
      fetch(apiUrl(`/api/elements/${id}`), {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          ...authHeaders(),
        },
        body: JSON.stringify(patch),
        keepalive: true,
      }).catch(() => {})
    }
  }, [queue])

  useEffect(() => queue.cancelTimers, [queue])

  return {
    enqueue: queue.enqueue,
    flushAll: queue.flushAll,
    replaceMix: queue.replaceMix,
    markEdits: queue.mark,
    editsSince: queue.editsSince,
    recordMix: queue.record,
    flushAllSync,
  }
}
