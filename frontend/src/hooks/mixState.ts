import type { Element } from '../types'

export const DEFAULT_TUNING_HZ = 440

export function sceneTuning(elements: Pick<Element, 'tuning_hz'>[] | null | undefined): number {
  return elements?.[0]?.tuning_hz ?? DEFAULT_TUNING_HZ
}
