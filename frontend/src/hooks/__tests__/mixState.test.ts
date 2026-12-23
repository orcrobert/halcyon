import { describe, expect, it } from 'vitest'
import { sceneTuning } from '../mixState'

describe('sceneTuning', () => {
  it('reads the stored tuning of the scene', () => {
    expect(sceneTuning([{ tuning_hz: 432 }, { tuning_hz: 432 }])).toBe(432)
  })

  it('falls back to 440 without layers', () => {
    expect(sceneTuning([])).toBe(440)
    expect(sceneTuning(null)).toBe(440)
  })
})
