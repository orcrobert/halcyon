import { describe, expect, it } from 'vitest'
import { canResetMix, exportLevels, hasMixEdits, isSilent, muteChange, sceneTuning, volumeChange } from '../mixState'
import type { EQBand } from '../../types'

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

describe('exportLevels', () => {
  const stored = { muted: false, volume: 0.8, pan: 0.2 }
  const flat = { low: 0, mid: 0, high: 0 }

  it('takes what the user set over what was loaded', () => {
    const intended = { volume: 0.3, pan: -0.5, depth: 0.7, eq: { low: 4, mid: 0, high: -2 } }

    expect(exportLevels(stored, intended, flat)).toEqual(intended)
  })

  it('falls back to the loaded layer', () => {
    expect(exportLevels(stored, {}, flat)).toEqual({ volume: 0.8, pan: 0.2, depth: 0, eq: flat })
  })

  it('silences a muted layer', () => {
    expect(exportLevels(stored, { muted: true, volume: 0.3 }, flat).volume).toBe(0)
    expect(exportLevels({ ...stored, muted: true }, {}, flat).volume).toBe(0)
    expect(exportLevels({ ...stored, muted: true }, { muted: false }, flat).volume).toBe(0.8)
  })
})

const masking: EQBand = { type: 'peaking', freq: 520, q: 1.36, gain: -2.4, source: 'masking' }

const mixed = (changes: object = {}) => ({
  muted: false,
  volume: 0.6,
  pan: -0.2,
  depth: 0.3,
  eq_json: [masking],
  original: { volume: 0.6, pan: -0.2, depth: 0.3, eq_json: [masking] },
  ...changes,
})

describe('hasMixEdits', () => {
  it('is false for the automatic mix, within float noise', () => {
    expect(hasMixEdits(mixed())).toBe(false)
    expect(hasMixEdits(mixed({ volume: 0.6000001, pan: -0.2000001 }))).toBe(false)
  })

  it('ignores flat slider bands and band order', () => {
    const flat: EQBand[] = [
      { type: 'lowshelf', freq: 200, q: 0.7, gain: 0 },
      { type: 'peaking', freq: 1000, q: 1.4, gain: 0 },
    ]
    expect(hasMixEdits(mixed({ eq_json: [...flat, masking] }))).toBe(false)
  })

  it.each([
    { muted: true },
    { volume: 0.7 },
    { pan: 0 },
    { depth: 0.5 },
    { eq_json: [masking, { type: 'lowshelf', freq: 200, q: 0.7, gain: 2 }] },
    { eq_json: [{ ...masking, gain: -1 }] },
    { eq_json: [] },
  ])('notices %o', (change) => {
    expect(hasMixEdits(mixed(change))).toBe(true)
  })
})

describe('canResetMix', () => {
  it('refuses a layer that is regenerating or failed without audio', () => {
    expect(canResetMix({ status: 'ready', audio_url: '/a' })).toBe(true)
    expect(canResetMix({ status: 'failed', audio_url: '/a' })).toBe(true)
    expect(canResetMix({ status: 'failed', audio_url: null })).toBe(false)
    expect(canResetMix({ status: 'regenerating', audio_url: '/a' })).toBe(false)
  })
})
