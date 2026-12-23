import { describe, expect, it } from 'vitest'
import { isSilent, muteChange, sceneTuning, volumeChange } from '../mixState'

describe('sceneTuning', () => {
  it('reads the stored tuning of the scene', () => {
    expect(sceneTuning([{ tuning_hz: 432 }, { tuning_hz: 432 }])).toBe(432)
  })

  it('falls back to 440 without layers', () => {
    expect(sceneTuning([])).toBe(440)
    expect(sceneTuning(null)).toBe(440)
  })
})

const layer = (muted: boolean, volume: number, original = 0.6) => ({
  muted,
  volume,
  original: { volume: original, pan: 0, depth: 0, eq_json: null },
})

describe('mute', () => {
  it('is silent when muted or faded to zero', () => {
    expect(isSilent(layer(true, 0.8))).toBe(true)
    expect(isSilent(layer(false, 0))).toBe(true)
    expect(isSilent(layer(false, 0.8))).toBe(false)
  })

  it('never writes the volume when muting or unmuting', () => {
    expect(muteChange(layer(false, 0.8), true)).toEqual({ muted: true })
    expect(muteChange(layer(true, 0.8), false)).toEqual({ muted: false })
  })

  it('restores the mixer level of a layer saved at zero', () => {
    expect(muteChange(layer(false, 0), false)).toEqual({ muted: false, volume: 0.6 })
    expect(muteChange(layer(false, 0, 0), false)).toEqual({ muted: false })
  })

  it('unmutes when the fader is raised', () => {
    expect(volumeChange(layer(true, 0), 0.3)).toEqual({ volume: 0.3, muted: false })
    expect(volumeChange(layer(true, 0.5), 0)).toEqual({ volume: 0 })
    expect(volumeChange(layer(false, 0.5), 0.3)).toEqual({ volume: 0.3 })
  })
})
