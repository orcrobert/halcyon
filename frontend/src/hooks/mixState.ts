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
