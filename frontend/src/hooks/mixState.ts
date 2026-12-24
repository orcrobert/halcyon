import type { EQState } from './useAudioEngine'
import type { EQBand, Element, ElementMixUpdate } from '../types'

export const DEFAULT_TUNING_HZ = 440

export function sceneTuning(elements: Pick<Element, 'tuning_hz'>[] | null | undefined): number {
  return elements?.[0]?.tuning_hz ?? DEFAULT_TUNING_HZ
}

type LayerLevel = Pick<Element, 'muted' | 'volume' | 'original'>

export function isSilent({ muted, volume }: Pick<Element, 'muted' | 'volume'>): boolean {
  return muted || volume <= 0
}

export function muteChange(element: LayerLevel, muted: boolean): ElementMixUpdate {
  if (muted) return { muted }
  if (element.volume <= 0 && element.original.volume > 0) {
    return { muted, volume: element.original.volume }
  }
  return { muted }
}

export function volumeChange(element: Pick<Element, 'muted'>, volume: number): ElementMixUpdate {
  return element.muted && volume > 0 ? { volume, muted: false } : { volume }
}

export interface IntendedMix {
  muted?: boolean
  volume?: number
  eq?: EQState
  pan?: number
  depth?: number
}

export function exportLevels(
  element: Pick<Element, 'muted' | 'volume' | 'pan'>,
  intended: IntendedMix,
  storedEQ: EQState,
) {
  return {
    volume: (intended.muted ?? element.muted) ? 0 : (intended.volume ?? element.volume),
    eq: intended.eq ?? storedEQ,
    pan: intended.pan ?? element.pan ?? 0,
    depth: intended.depth ?? 0,
  }
}

const TOLERANCE = 0.005
const AUDIBLE_DB = 0.1
const PEAKING_Q = 1.4

function near(a: number, b: number): boolean {
  return Math.abs(a - b) <= TOLERANCE
}

function audibleBands(bands: EQBand[] | null): EQBand[] {
  return (bands ?? [])
    .filter((band) => Math.abs(band.gain) >= AUDIBLE_DB)
    .sort((a, b) => a.type.localeCompare(b.type) || a.freq - b.freq || a.gain - b.gain)
}

function sameEQ(a: EQBand[] | null, b: EQBand[] | null): boolean {
  const left = audibleBands(a)
  const right = audibleBands(b)
  return (
    left.length === right.length &&
    left.every((band, i) => {
      const other = right[i]
      return (
        band.type === other.type &&
        !band.source === !other.source &&
        near(band.freq, other.freq) &&
        near(band.gain, other.gain) &&
        (band.type !== 'peaking' || near(band.q ?? PEAKING_Q, other.q ?? PEAKING_Q))
      )
    })
  )
}

export function hasMixEdits(
  element: Pick<Element, 'muted' | 'volume' | 'pan' | 'depth' | 'eq_json' | 'original'>,
): boolean {
  const { original } = element
  return (
    element.muted ||
    !near(element.volume, original.volume) ||
    !near(element.pan, original.pan) ||
    !near(element.depth, original.depth) ||
    !sameEQ(element.eq_json, original.eq_json)
  )
}

export function canResetMix(element: Pick<Element, 'status' | 'audio_url'>): boolean {
  if (element.status === 'regenerating') return false
  return element.status !== 'failed' || element.audio_url !== null
}

export function mixOf({ volume, pan, depth, eq_json, muted }: Element) {
  return { volume, pan, depth, eq_json, muted }
}
