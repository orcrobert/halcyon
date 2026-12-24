import { useState } from 'react'
import { MAX_TITLE_LENGTH } from '../hooks/historyList'

interface Props {
  initial: string
  onSave: (title: string) => Promise<boolean>
  onClose: () => void
}

export function RenameField({ initial, onSave, onClose }: Props) {
  const start = initial.slice(0, MAX_TITLE_LENGTH)
  const [draft, setDraft] = useState(start)
  const [saving, setSaving] = useState(false)
  const title = draft.trim()

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    if (!title || saving) return
    if (title === start.trim()) {
      onClose()
      return
    }
    setSaving(true)
    const saved = await onSave(title)
    setSaving(false)
    if (saved) onClose()
  }

  return (
    <form
      onSubmit={submit}
      onKeyDown={(e) => {
        e.stopPropagation()
        if (e.key === 'Escape') onClose()
        if (e.key === 'Enter' && e.nativeEvent.isComposing) e.preventDefault()
      }}
      className="flex items-center gap-1 w-full min-w-0"
    >
      <input
        autoFocus
        aria-label="Title"
        value={draft}
        maxLength={MAX_TITLE_LENGTH}
        readOnly={saving}
        onFocus={(e) => e.currentTarget.select()}
        onChange={(e) => setDraft(e.target.value)}
        className="flex-1 min-w-0 bg-surface border border-line rounded-lg text-ink text-[13px] outline-none focus:border-accent/40 transition-colors"
        style={{ padding: '7px 10px', fontFamily: 'inherit' }}
      />
      <button
        type="submit"
        aria-label="Save title"
        aria-disabled={!title || saving}
        className="shrink-0 w-7 h-7 rounded-lg flex items-center justify-center text-accent-bright hover:bg-accent/[0.08] aria-disabled:opacity-40 transition"
      >
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
          <polyline points="20 6 9 17 4 12" />
        </svg>
      </button>
      <button
        type="button"
        aria-label="Cancel rename"
        onClick={onClose}
        className="shrink-0 w-7 h-7 rounded-lg flex items-center justify-center text-ink-muted hover:text-ink hover:bg-wash/[0.04] transition"
      >
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
          <line x1="18" y1="6" x2="6" y2="18" />
          <line x1="6" y1="6" x2="18" y2="18" />
        </svg>
      </button>
    </form>
  )
}
