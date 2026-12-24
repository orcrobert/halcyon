import { useState } from 'react'
import type { Atmosphere } from '../types'
import { extractErrors } from '../api/errors'

interface Props {
  atmosphere: Atmosphere
  onRetry: (freshPlan: boolean) => Promise<void>
  onEditPrompt: () => void
}

export function StoppedView({ atmosphere, onRetry, onEditPrompt }: Props) {
  const [busy, setBusy] = useState(false)
  const [retryError, setRetryError] = useState<string | null>(null)
  const cancelled = atmosphere.status === 'cancelled'

  async function retry(freshPlan: boolean) {
    setBusy(true)
    setRetryError(null)
    try {
      await onRetry(freshPlan)
    } catch (e) {
      setRetryError(extractErrors(e).message)
      setBusy(false)
    }
  }

  return (
    <main className="flex flex-col items-center justify-center min-h-screen" style={{ padding: '64px 24px' }}>
      <div className="flex flex-col items-center gap-6 w-full text-center" style={{ maxWidth: 560 }}>
        <div className="flex flex-col items-center gap-2">
          <span className="text-[10px] uppercase tracking-[0.32em] text-accent-bright/70 font-medium">
            {cancelled ? 'Cancelled' : 'Generation failed'}
          </span>
          {atmosphere.title && (
            <h1 className="text-[20px] text-ink leading-tight" style={{ fontWeight: 400, letterSpacing: '-0.01em' }}>
              {atmosphere.title}
            </h1>
          )}
          <p className="text-[13px] text-ink-muted leading-relaxed line-clamp-3 italic" style={{ fontWeight: 300 }}>
            &ldquo;{atmosphere.prompt}&rdquo;
          </p>
        </div>

        {!cancelled && (
          <p role="alert" className="text-[13px] text-danger-soft leading-relaxed break-words max-w-full">
            {atmosphere.error ?? 'Generation failed.'}
          </p>
        )}

        <div className="flex flex-col gap-2 text-[12px] text-ink-faint leading-relaxed">
          {cancelled && (
            <p>
              A request already sent to the language model or generator cannot be stopped. It may
              finish in the background, and its result is discarded.
            </p>
          )}
          <p>
            {atmosphere.has_plan
              ? 'Retry keeps the layer plan, so the language model is not asked again. Audio cannot be resumed: every layer is generated again.'
              : 'Retry starts again from your prompt.'}
          </p>
          {atmosphere.style && <p>The style clip is kept for a retry, but not when you edit the prompt.</p>}
        </div>

        <div className="flex flex-wrap items-center justify-center gap-3">
          <button
            onClick={() => retry(false)}
            disabled={busy}
            className="text-[12.5px] font-medium text-accent-soft bg-accent/20 border border-accent/55 hover:bg-accent/30 rounded-xl transition disabled:opacity-50"
            style={{ padding: '10px 22px' }}
          >
            {busy ? 'Starting…' : 'Retry'}
          </button>
          {atmosphere.has_plan && (
            <button
              onClick={() => retry(true)}
              disabled={busy}
              className="text-[12.5px] text-ink-dim hover:text-ink border border-line hover:border-line-hover rounded-xl transition disabled:opacity-50"
              style={{ padding: '10px 16px' }}
            >
              Retry with a new plan
            </button>
          )}
        </div>

        {retryError && (
          <p role="alert" className="text-[12px] text-danger-soft">{retryError}</p>
        )}

        <button
          onClick={onEditPrompt}
          disabled={busy}
          className="text-[11px] text-ink-faint hover:text-ink-soft transition tracking-wide disabled:opacity-50"
        >
          ← edit the prompt
        </button>
      </div>
    </main>
  )
}
