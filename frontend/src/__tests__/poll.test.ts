import { AxiosError, type AxiosResponse } from 'axios'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MAX_POLL_FAILURES, getAtmosphereSteadily, pollAtmosphere } from '../api/atmospheres'
import { api } from '../api/client'

const reply = (status: string) => ({ data: { data: { id: 1, status } } }) as AxiosResponse

function httpError(status?: number) {
  const response = status ? ({ status } as AxiosResponse) : undefined
  return new AxiosError('failed', undefined, undefined, undefined, response)
}

afterEach(() => vi.restoreAllMocks())

describe('polling', () => {
  it('rides out network blips and server errors', async () => {
    const get = vi.spyOn(api, 'get')
      .mockResolvedValueOnce(reply('generating'))
      .mockRejectedValueOnce(httpError())
      .mockRejectedValueOnce(httpError(502))
      .mockResolvedValueOnce(reply('ready'))

    const done = await pollAtmosphere(1, { intervalMs: 0 })

    expect(done.status).toBe('ready')
    expect(get).toHaveBeenCalledTimes(4)
  })

  it('gives up after several consecutive failures', async () => {
    const get = vi.spyOn(api, 'get').mockRejectedValue(httpError())

    await expect(getAtmosphereSteadily(1, { retryMs: 0 })).rejects.toThrow('failed')
    expect(get).toHaveBeenCalledTimes(MAX_POLL_FAILURES)
  })

  it.each([401, 404])('stops at once on %i', async (status) => {
    const get = vi.spyOn(api, 'get').mockRejectedValue(httpError(status))

    await expect(getAtmosphereSteadily(1, { retryMs: 0 })).rejects.toThrow('failed')
    expect(get).toHaveBeenCalledTimes(1)
  })

  it('stops when aborted, even if an answer arrives', async () => {
    const controller = new AbortController()
    const onTick = vi.fn()
    vi.spyOn(api, 'get').mockImplementation(async () => {
      controller.abort()
      return reply('generating')
    })

    await expect(
      pollAtmosphere(1, { intervalMs: 0, signal: controller.signal, onTick }),
    ).rejects.toThrow('Aborted')
    expect(onTick).not.toHaveBeenCalled()
  })

  it('treats a cancelled job as finished', async () => {
    vi.spyOn(api, 'get').mockResolvedValue(reply('cancelled'))

    expect((await pollAtmosphere(1, { intervalMs: 0 })).status).toBe('cancelled')
  })
})
