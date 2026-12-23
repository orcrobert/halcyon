import type { EQState } from './useAudioEngine'
import type { Element, ElementMixUpdate } from '../types'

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
