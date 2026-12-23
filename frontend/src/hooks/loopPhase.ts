export function loopStartOffset(phase: number, length: number, elapsed: number): number {
  if (length <= 0) return 0
  const turns = (elapsed / length + phase) % 1
  return phase ? turns * length : 0
}

export function takeSkip(phase: number, length: number, crossfade: number): number {
  return phase * Math.max(0, length - 2 * crossfade)
}
