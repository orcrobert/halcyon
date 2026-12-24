import type { Atmosphere, DecompositionElement, PaginatedResponse, StyleReferenceUpload } from '../types'
import { api } from './client'

interface AtmosphereResponse {
  data: Atmosphere
}

export async function listAtmospheres({ q, favourite, cursor }: {
  q?: string
  favourite?: boolean
  cursor?: string
} = {}): Promise<PaginatedResponse<Atmosphere>> {
  const { data } = await api.get<PaginatedResponse<Atmosphere>>('/api/atmospheres', {
    params: { q: q || undefined, favourite: favourite || undefined, cursor },
  })
  return data
}

export async function updateAtmosphere(
  id: number,
  changes: { title?: string; favourite?: boolean },
): Promise<Atmosphere> {
  const { data } = await api.patch<AtmosphereResponse>(`/api/atmospheres/${id}`, changes)
  return data.data
}

export async function createAtmosphere(payload: {
  prompt: string
  title?: string
  duration_s?: number
  use_events?: boolean
  style?: StyleReferenceUpload
}): Promise<Atmosphere> {
  const { data } = await api.post<AtmosphereResponse>('/api/atmospheres', payload)
  return data.data
}

export async function getAtmosphere(id: number): Promise<Atmosphere> {
  const { data } = await api.get<AtmosphereResponse>(`/api/atmospheres/${id}`)
  return data.data
}

export async function regenerateAtmosphere(id: number): Promise<Atmosphere> {
  const { data } = await api.post<AtmosphereResponse>(
    `/api/atmospheres/${id}/regenerate`,
  )
  return data.data
}

export async function resetAtmosphere(id: number): Promise<Atmosphere> {
  const { data } = await api.post<AtmosphereResponse>(`/api/atmospheres/${id}/reset`)
  return data.data
}

export async function confirmDecomposition(
  id: number,
  elements: DecompositionElement[],
): Promise<Atmosphere> {
  const { data } = await api.put<AtmosphereResponse>(
    `/api/atmospheres/${id}/decomposition`,
    { elements },
  )
  return data.data
}

export async function reviseDecomposition(
  id: number,
  feedback: string,
  elements: DecompositionElement[],
): Promise<Atmosphere> {
  const { data } = await api.post<AtmosphereResponse>(
    `/api/atmospheres/${id}/decomposition/revise`,
    { feedback, elements },
  )
  return data.data
}

export async function dismissQuality(id: number): Promise<Atmosphere> {
  const { data } = await api.post<AtmosphereResponse>(
    `/api/atmospheres/${id}/quality/dismiss`,
  )
  return data.data
}

export async function deleteAtmosphere(id: number): Promise<void> {
  await api.delete(`/api/atmospheres/${id}`)
}

const TERMINAL: ReadonlyArray<Atmosphere['status']> = ['ready', 'failed', 'awaiting_review']

export async function pollAtmosphere(
  id: number,
  options: {
    intervalMs?: number
    timeoutMs?: number
    stuckPendingMs?: number
    onTick?: (a: Atmosphere) => void
    signal?: AbortSignal
  } = {},
): Promise<Atmosphere> {
  const interval = options.intervalMs ?? 1500
  const timeout = options.timeoutMs ?? 10 * 60_000
  const stuckPendingMs = options.stuckPendingMs ?? 120_000
  const start = Date.now()
  let leftPendingAt: number | null = null

  for (;;) {
    if (options.signal?.aborted) throw new DOMException('Aborted', 'AbortError')

    const atmosphere = await getAtmosphere(id)
    options.onTick?.(atmosphere)
    if (TERMINAL.includes(atmosphere.status)) return atmosphere

    if (atmosphere.status !== 'pending') {
      leftPendingAt = Date.now()
    }
    const stuckSince = leftPendingAt ?? start
    if (atmosphere.status === 'pending' && Date.now() - stuckSince > stuckPendingMs) {
      throw new Error(
        'Job queued but never picked up.' 
      )
    }

    if (Date.now() - start > timeout) {
      throw new Error(`Polling timed out after ${timeout}ms`)
    }
    await new Promise((r) => setTimeout(r, interval))
  }
}
