import { describe, expect, it } from 'vitest'
import { loopStartOffset, takeSkip } from '../hooks/loopPhase'

describe('loopStartOffset', () => {
  it('leaves a layer that is not a copy at the top of its loop', () => {
    expect(loopStartOffset(0, 4, 0)).toBe(0)
    expect(loopStartOffset(0, 4, 9.3)).toBe(0)
  })

  it('starts a copy part way into the loop', () => {
    expect(loopStartOffset(0.5, 4, 0)).toBe(2)
    expect(loopStartOffset(0.25, 10, 0)).toBe(2.5)
  })

  it('keeps the same distance from the original when it joins later', () => {
    expect(loopStartOffset(0.5, 4, 9)).toBeCloseTo(3)
    expect(loopStartOffset(0.25, 4, 7)).toBeCloseTo(0)
  })
})

describe('takeSkip', () => {
  it('skips into the first take only for a copy', () => {
    expect(takeSkip(0, 10, 2)).toBe(0)
    expect(takeSkip(0.5, 10, 2)).toBe(3)
  })

  it('never skips past the crossfades of a short take', () => {
    expect(takeSkip(0.5, 4, 2)).toBe(0)
  })
})
