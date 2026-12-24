import { useEffect, useRef, useState } from 'react'
import { canResetMix, hasMixEdits } from '../hooks/mixState'
import { anyBusy } from '../quality'
import type { Element } from '../types'
import { alpha } from '../theme'

interface Props {
  elements: Element[]
  onReset: () => Promise<void>
}

export function ResetSceneButton({ elements, onReset }: Props) {
  const [confirming, setConfirming] = useState(false)
  const [resetting, setResetting] = useState(false)
  const ref = useRef<HTMLButtonElement>(null)
  const edited = elements.some((el) => canResetMix(el) && hasMixEdits(el))

  if (confirming && !edited) setConfirming(false)

  useEffect(() => {
    if (!confirming) return
    function onPointerDown(e: PointerEvent) {
      if (!ref.current?.contains(e.target as Node)) setConfirming(false)
    }
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape') setConfirming(false)
    }
    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [confirming])

  if (!edited) return null

  async function handleClick() {
    if (!confirming) {
      setConfirming(true)
      return
    }
    setConfirming(false)
    setResetting(true)
    try {
      await onReset()
    } finally {
      setResetting(false)
    }
  }

  return (
    <button
      ref={ref}
      onClick={handleClick}
      onBlur={() => setConfirming(false)}
      disabled={resetting || anyBusy(elements)}
      title="Restore volume, pan, depth, EQ and mute on every layer to the automatic mix"
      aria-live="polite"
      className="disabled:opacity-40 disabled:cursor-not-allowed"
      style={{
        fontSize: 10, fontFamily: 'inherit', letterSpacing: '0.1em',
        padding: '4px 14px', borderRadius: 8, cursor: 'pointer',
        border: `1px solid ${confirming ? alpha('var(--color-danger)', 35) : alpha('var(--color-wash)', 7)}`,
        background: confirming ? alpha('var(--color-danger)', 8) : alpha('var(--color-wash)', 2),
        color: confirming ? 'var(--color-danger-bright)' : 'var(--color-ink-ghost)',
        transition: 'all 0.2s',
      }}
    >
      {confirming ? 'discard all edits?' : 'reset mix'}
    </button>
  )
}
