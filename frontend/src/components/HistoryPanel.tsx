import { useEffect, useMemo, useRef, useState } from 'react'
import { deleteAtmosphere, retryAtmosphere, updateAtmosphere } from '../api/atmospheres'
import { extractErrors } from '../api/errors'
import { useHistoryList } from '../hooks/useHistoryList'
import type { Atmosphere } from '../types'
import { resolveStage } from '../stages'
import { PencilIcon, StarIcon } from './Icons'
import { RenameField } from './RenameField'

const SEARCH_DEBOUNCE_MS = 250

interface Props {
  open: boolean
  onClose: () => void
  onOpenAtmosphere: (id: number) => void
  onRenamed: (atmosphere: Atmosphere) => void
}

interface Group {
  label: string
  items: Atmosphere[]
}

function timestampOf(a: Atmosphere): number {
  return new Date(a.created_at).getTime()
}

function formatBuild(seconds: number): string {
  if (seconds < 60) return `${Math.round(seconds)}s`
  return `${Math.floor(seconds / 60)}m ${Math.round(seconds % 60).toString().padStart(2, '0')}s`
}

function groupByDate(items: Atmosphere[]): Group[] {
  const now = new Date()
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  const startOfYesterday = startOfToday - 24 * 60 * 60_000
  const startOfWeek = startOfToday - 7 * 24 * 60 * 60_000
  const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1).getTime()

  const buckets: Record<string, Atmosphere[]> = {
    Today: [],
    Yesterday: [],
    'Previous 7 days': [],
    'This month': [],
    Older: [],
  }

  for (const a of items) {
    const t = timestampOf(a)
    if (t >= startOfToday) buckets.Today.push(a)
    else if (t >= startOfYesterday) buckets.Yesterday.push(a)
    else if (t >= startOfWeek) buckets['Previous 7 days'].push(a)
    else if (t >= startOfMonth) buckets['This month'].push(a)
    else buckets.Older.push(a)
  }

  return Object.entries(buckets)
    .filter(([, list]) => list.length > 0)
    .map(([label, list]) => ({ label, items: list }))
}

export function HistoryPanel({ open, onClose, onOpenAtmosphere, onRenamed }: Props) {
  const [actionError, setActionError] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const [search, setSearch] = useState('')
  const [favouritesOnly, setFavouritesOnly] = useState(false)
  const [confirmingDelete, setConfirmingDelete] = useState<number | null>(null)
  const [editing, setEditing] = useState<number | null>(null)
  const busyFavourites = useRef(new Set<number>())
  const filterRef = useRef<HTMLButtonElement>(null)
  const history = useHistoryList(open, search, favouritesOnly)
  const { items, total, loading, error, hasMore } = history
  const [visible, setVisible] = useState(false)
  const [mounted, setMounted] = useState(false)
  const [isMobile, setIsMobile] = useState(false)

  useEffect(() => {
    function check() { setIsMobile(window.innerWidth < 640) }
    check()
    window.addEventListener('resize', check)
    return () => window.removeEventListener('resize', check)
  }, [])

  useEffect(() => {
    if (open) {
      setMounted(true)
      let inner = 0
      const outer = requestAnimationFrame(() => {
        inner = requestAnimationFrame(() => setVisible(true))
      })
      return () => {
        cancelAnimationFrame(outer)
        cancelAnimationFrame(inner)
      }
    } else {
      setVisible(false)
      const t = setTimeout(() => {
        setMounted(false)
        setEditing(null)
        setConfirmingDelete(null)
        setActionError(null)
      }, 260)
      return () => clearTimeout(t)
    }
  }, [open])

  useEffect(() => {
    const t = setTimeout(() => setSearch(query.trim()), SEARCH_DEBOUNCE_MS)
    return () => clearTimeout(t)
  }, [query])

  useEffect(() => {
    if (!open) return
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onClose])

  const groups = useMemo(() => groupByDate(items), [items])
  const filtering = search !== '' || favouritesOnly

  async function handleDelete(item: Atmosphere) {
    setConfirmingDelete(null)
    setActionError(null)
    if (items.length === 1 && hasMore) void history.loadMore()
    history.remove(item.id)
    try {
      await deleteAtmosphere(item.id)
    } catch (e) {
      history.restore(item)
      setActionError(extractErrors(e).message)
    }
  }

  async function handleFavourite(item: Atmosphere) {
    if (busyFavourites.current.has(item.id)) return
    busyFavourites.current.add(item.id)
    setActionError(null)
    const favourite = !item.favourite
    const leaving = favouritesOnly && !favourite
    if (leaving) {
      history.drop(item.id)
      filterRef.current?.focus()
    } else {
      history.patch(item.id, { favourite })
    }
    try {
      await updateAtmosphere(item.id, { favourite })
    } catch (e) {
      if (leaving) history.restore(item)
      else history.patch(item.id, { favourite: item.favourite })
      setActionError(extractErrors(e).message)
    } finally {
      busyFavourites.current.delete(item.id)
    }
  }

  async function handleRename(id: number, title: string) {
    setActionError(null)
    try {
      const updated = await updateAtmosphere(id, { title })
      history.patch(id, { title: updated.title, updated_at: updated.updated_at })
      onRenamed(updated)
      return true
    } catch (e) {
      setActionError(extractErrors(e).message)
      return false
    }
  }

  async function handleRetry(id: number) {
    setActionError(null)
    try {
      await retryAtmosphere(id)
      onOpenAtmosphere(id)
    } catch (e) {
      setActionError(extractErrors(e).message)
    }
  }

  if (!mounted) return null

  const panelStyle: React.CSSProperties = isMobile
    ? {
        top: 12,
        bottom: 12,
        left: 12,
        right: 12,
        width: 'auto',
        borderRadius: '20px',
        transform: visible ? 'translateX(0)' : 'translateX(-110%)',
      }
    : {
        top: 16,
        bottom: 16,
        left: 16,
        width: 380,
        borderRadius: '20px',
        transform: visible ? 'translateX(0)' : 'translateX(calc(-100% - 24px))',
      }

  return (
    <>
      <div
        onClick={onClose}
        className="fixed inset-0 z-40 transition-opacity duration-200"
        style={{
          background: 'color-mix(in srgb, var(--color-shade) 55%, transparent)',
          backdropFilter: 'blur(3px)',
          WebkitBackdropFilter: 'blur(3px)',
          opacity: visible ? 1 : 0,
        }}
      />
      <aside
        className="fixed z-50 flex flex-col bg-surface-sunken border border-surface-hover overflow-hidden"
        style={{
          ...panelStyle,
          transition: 'transform 0.26s cubic-bezier(0.32, 0.72, 0, 1)',
          boxShadow: '0 30px 80px color-mix(in srgb, var(--color-shade) 60%, transparent), 0 0 0 1px color-mix(in srgb, var(--color-accent) 4%, transparent)',
        }}
      >
        <header className="flex items-center justify-between gap-3" style={{ padding: '22px 22px 18px 22px' }}>
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-xl flex items-center justify-center bg-accent/[0.08] border border-accent/20">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" className="text-accent-bright">
                <circle cx="12" cy="12" r="10" />
                <polyline points="12 6 12 12 16 14" />
              </svg>
            </div>
            <h2 className="text-[15px] font-semibold text-wash/90 tracking-tight">History</h2>
          </div>
          <button
            onClick={onClose}
            className="w-8 h-8 rounded-lg flex items-center justify-center text-ink-muted hover:text-ink hover:bg-wash/[0.04] transition"
            aria-label="Close"
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
        </header>

        <div className="flex items-center gap-2" style={{ padding: '0 22px 18px 22px' }}>
          <div className="relative flex-1 min-w-0">
            <svg
              className="absolute left-3.5 top-1/2 -translate-y-1/2 text-ink-faint pointer-events-none"
              width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"
            >
              <circle cx="11" cy="11" r="8" />
              <line x1="21" y1="21" x2="16.65" y2="16.65" />
            </svg>
            <input
              type="text"
              value={query}
              maxLength={200}
              onChange={(e) => setQuery(e.target.value)}
              aria-label="Search atmospheres"
              placeholder="Search atmospheres..."
              className="w-full bg-surface border border-line rounded-xl text-ink placeholder:text-ink-ghost text-[13px] outline-none focus:border-accent/40 transition-colors"
              style={{ padding: '10px 14px 10px 38px', fontFamily: 'inherit' }}
            />
          </div>
          <button
            ref={filterRef}
            onClick={() => setFavouritesOnly((v) => !v)}
            aria-pressed={favouritesOnly}
            aria-label="Show favourites only"
            title="Show favourites only"
            className="shrink-0 w-10 h-10 rounded-xl flex items-center justify-center border border-line text-ink-muted hover:text-ink aria-pressed:border-accent/40 aria-pressed:bg-accent/[0.08] aria-pressed:text-accent-bright transition"
          >
            <StarIcon filled={favouritesOnly} size={14} />
          </button>
        </div>

        {actionError && (
          <p role="alert" className="text-[12px] text-danger-bright" style={{ padding: '0 22px 10px 22px' }}>{actionError}</p>
        )}

        <div
          className="flex-1 overflow-y-auto"
          style={{ scrollbarWidth: 'thin', scrollbarColor: 'var(--color-line) transparent', padding: '4px 14px 14px 14px' }}
        >
          {loading && items.length === 0 && (
            <div className="flex flex-col gap-2.5 px-2 pt-2" role="status" aria-label="Loading history">
              {[0, 1, 2].map((i) => (
                <div key={i} className="h-[60px] rounded-xl animate-pulse" style={{ background: 'color-mix(in srgb, var(--color-wash) 2.5%, transparent)' }} />
              ))}
            </div>
          )}

          {error && (
            <div className="flex flex-col items-start gap-2" style={{ padding: '16px 8px' }}>
              <p role="alert" className="text-[13px] text-danger-bright">{error}</p>
              <button
                onClick={history.retry}
                className="text-[12px] text-ink-dim hover:text-ink border border-line rounded-lg transition"
                style={{ padding: '6px 12px', fontFamily: 'inherit' }}
              >
                Try again
              </button>
            </div>
          )}

          {!loading && !error && !hasMore && items.length === 0 && !filtering && (
            <div className="px-4 pt-16 flex flex-col items-center text-center gap-4">
              <div className="w-14 h-14 rounded-2xl bg-surface border border-line flex items-center justify-center">
                <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" className="text-ink-ghost">
                  <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
                </svg>
              </div>
              <div>
                <p className="text-[14px] text-ink-soft mb-1.5">No atmospheres yet</p>
                <p className="text-[12px] text-ink-faint leading-relaxed">Generate one to start your history.</p>
              </div>
            </div>
          )}

          {!loading && !error && !hasMore && items.length === 0 && filtering && (
            <p className="px-4 py-10 text-center text-[12px] text-ink-faint break-words">
              {search
                ? `No ${favouritesOnly ? 'favourites' : 'matches'} for "${search}"`
                : 'No favourites yet. Star a scene to keep it here.'}
            </p>
          )}

          <div className={loading ? 'opacity-50 transition-opacity' : 'transition-opacity'} aria-busy={loading}>
          {groups.map((group) => (
            <section key={group.label} className="pb-3">
              <div style={{ padding: '14px 10px 8px 10px' }}>
                <span className="text-[10px] uppercase tracking-[0.16em] text-ink-ghost font-semibold">
                  {group.label}
                </span>
              </div>
              <div className="flex flex-col gap-1">
                {group.items.map((a) => (
                  <HistoryRow
                    key={a.id}
                    atmosphere={a}
                    confirming={confirmingDelete === a.id}
                    editing={editing === a.id}
                    onOpen={() => onOpenAtmosphere(a.id)}
                    onFavourite={() => handleFavourite(a)}
                    onRequestRename={() => setEditing(a.id)}
                    onCloseRename={() => setEditing(null)}
                    onRename={(title) => handleRename(a.id, title)}
                    onRetry={() => handleRetry(a.id)}
                    onRequestDelete={() => setConfirmingDelete(a.id)}
                    onCancelDelete={() => setConfirmingDelete(null)}
                    onConfirmDelete={() => handleDelete(a)}
                  />
                ))}
              </div>
            </section>
          ))}
          </div>

          {hasMore && !error && !loading && (
            <div className="flex flex-col items-center gap-2" style={{ padding: '4px 8px 8px 8px' }}>
              {history.moreError && (
                <p role="alert" className="text-[12px] text-danger-bright">{history.moreError}</p>
              )}
              <button
                onClick={() => void history.loadMore()}
                aria-disabled={history.loadingMore}
                className="w-full text-[12px] text-ink-dim hover:text-ink border border-line rounded-xl aria-disabled:opacity-50 transition"
                style={{ padding: '9px 12px', fontFamily: 'inherit' }}
              >
                {history.loadingMore ? 'Loading…' : 'Load more'}
              </button>
            </div>
          )}
        </div>

        {!error && total > 0 && (
          <footer
            aria-live="polite"
            className="border-t border-line-soft text-[11px] text-ink-ghost"
            style={{ padding: '14px 22px' }}
          >
            {countLabel(total, search !== '', favouritesOnly)}
          </footer>
        )}
      </aside>
    </>
  )
}

function countLabel(total: number, searching: boolean, favouritesOnly: boolean): string {
  const one = total === 1
  if (searching) return `${total} ${one ? 'match' : 'matches'}${favouritesOnly ? ' in favourites' : ''}`
  if (favouritesOnly) return `${total} ${one ? 'favourite' : 'favourites'}`
  return `${total} atmosphere${one ? '' : 's'}`
}

const ROW_ACTION =
  'w-7 h-7 rounded-lg flex items-center justify-center text-ink-muted opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 max-sm:opacity-100 [@media(hover:none)]:opacity-100 transition'

interface RowProps {
  atmosphere: Atmosphere
  confirming: boolean
  editing: boolean
  onOpen: () => void
  onFavourite: () => void
  onRequestRename: () => void
  onCloseRename: () => void
  onRename: (title: string) => Promise<boolean>
  onRetry: () => Promise<void>
  onRequestDelete: () => void
  onCancelDelete: () => void
  onConfirmDelete: () => void
}

function HistoryRow({
  atmosphere: a, confirming, editing, onOpen, onFavourite, onRequestRename, onCloseRename, onRename,
  onRetry, onRequestDelete, onCancelDelete, onConfirmDelete,
}: RowProps) {
  const [retrying, setRetrying] = useState(false)
  const renameRef = useRef<HTMLButtonElement>(null)
  const wasEditing = useRef(false)

  useEffect(() => {
    if (wasEditing.current && !editing) renameRef.current?.focus()
    wasEditing.current = editing
  }, [editing])
  const isReady = a.status === 'ready'
  const isFailed = a.status === 'failed'
  const isWorking = a.status === 'pending' || a.status === 'generating'
  const isReviewing = a.status === 'awaiting_review'
  const isCancelled = a.status === 'cancelled'

  if (confirming) {
    return (
      <div
        className="relative rounded-xl overflow-hidden"
        style={{
          background: 'color-mix(in srgb, var(--color-danger) 6%, transparent)',
          border: '1px solid color-mix(in srgb, var(--color-danger) 18%, transparent)',
        }}
      >
        <div className="flex items-center gap-3" style={{ padding: '10px 12px' }}>
          <div
            className="shrink-0 w-9 h-9 rounded-xl flex items-center justify-center"
            style={{
              background: 'color-mix(in srgb, var(--color-danger) 10%, transparent)',
              border: '1px solid color-mix(in srgb, var(--color-danger) 22%, transparent)',
            }}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" className="text-danger-bright">
              <polyline points="3 6 5 6 21 6" />
              <path d="M19 6l-2 14a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2L5 6" />
              <path d="M10 11v6M14 11v6" />
            </svg>
          </div>

          <div className="flex-1 min-w-0">
            <div className="text-[12px] text-danger-soft/80 leading-tight" style={{ letterSpacing: '0.01em' }}>
              Delete this atmosphere?
            </div>
            <div className="text-[11px] text-ink-muted truncate" style={{ marginTop: '2px' }}>
              {a.title ?? a.prompt}
            </div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            <button
              onClick={(e) => { e.stopPropagation(); onCancelDelete() }}
              className="text-[11px] text-ink-dim hover:text-ink rounded-lg transition"
              style={{ padding: '6px 12px', fontFamily: 'inherit' }}
            >
              Cancel
            </button>
            <button
              onClick={(e) => { e.stopPropagation(); onConfirmDelete() }}
              className="text-[11px] font-semibold text-wash rounded-lg transition"
              style={{
                padding: '6px 14px',
                background: 'var(--color-danger-deep)',
                fontFamily: 'inherit',
                boxShadow: '0 0 0 1px color-mix(in srgb, var(--color-danger) 35%, transparent), 0 4px 12px color-mix(in srgb, var(--color-danger) 18%, transparent)',
              }}
              onMouseEnter={(e) => { e.currentTarget.style.background = 'var(--color-danger)' }}
              onMouseLeave={(e) => { e.currentTarget.style.background = 'var(--color-danger-deep)' }}
            >
              Delete
            </button>
          </div>
        </div>
      </div>
    )
  }

  if (editing) {
    return (
      <div className="rounded-xl bg-wash/[0.03]" style={{ padding: '10px 12px' }}>
        <RenameField initial={a.title ?? a.prompt} onSave={onRename} onClose={onCloseRename} />
      </div>
    )
  }

  return (
    <div
      className="group relative rounded-xl transition-colors"
      style={{ padding: '10px 12px', background: 'transparent' }}
      onMouseEnter={(e) => { e.currentTarget.style.background = 'color-mix(in srgb, var(--color-wash) 3%, transparent)' }}
      onMouseLeave={(e) => { e.currentTarget.style.background = 'transparent' }}
    >
      <div className="flex items-center gap-1">
        <button
          onClick={onOpen}
          className="flex-1 min-w-0 text-left flex items-start gap-3"
        >
          <div
            className="shrink-0 w-9 h-9 rounded-xl flex items-center justify-center mt-0.5"
            style={{
              background: isReady ? 'color-mix(in srgb, var(--color-accent) 8%, transparent)' : isFailed ? 'color-mix(in srgb, var(--color-danger) 6%, transparent)' : 'color-mix(in srgb, var(--color-band-gamma) 6%, transparent)',
              border: `1px solid ${isReady ? 'color-mix(in srgb, var(--color-accent) 15%, transparent)' : isFailed ? 'color-mix(in srgb, var(--color-danger) 15%, transparent)' : 'color-mix(in srgb, var(--color-band-gamma) 15%, transparent)'}`,
            }}
          >
            {isReviewing ? (
              <span className="w-1.5 h-1.5 rounded-full bg-accent-bright animate-pulse" />
            ) : isWorking ? (
              <span className="w-1.5 h-1.5 rounded-full bg-warn animate-pulse" />
            ) : isFailed ? (
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" className="text-danger-bright/70">
                <circle cx="12" cy="12" r="10" />
                <line x1="12" y1="8" x2="12" y2="12" />
                <line x1="12" y1="16" x2="12.01" y2="16" />
              </svg>
            ) : isCancelled ? (
              <span className="w-2.5 h-0.5 rounded-full bg-ink-faint" />
            ) : (
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" className="text-accent-bright">
                <path d="M9 18V5l12-2v13" />
                <circle cx="6" cy="18" r="3" />
                <circle cx="18" cy="16" r="3" />
              </svg>
            )}
          </div>

          <div className="flex-1 min-w-0">
            <div className={`text-[13px] truncate leading-snug ${isReady ? 'text-ink' : 'text-ink-muted'}`}>
              {a.title ?? a.prompt}
            </div>
            <div className="text-[11px] text-ink-faint truncate" style={{ marginTop: '3px' }}>
              {isReady && new Date(a.generated_at ?? a.created_at).toLocaleString(undefined, {
                hour: 'numeric', minute: '2-digit', hour12: false,
                month: 'short', day: 'numeric',
              })}
              {isReady && a.timings?.total_s != null && ` · built in ${formatBuild(a.timings.total_s)}`}
              {isFailed && (a.error ?? 'Failed')}
              {isCancelled && 'Cancelled'}
              {isReviewing && 'Awaiting review · click to open'}
              {isWorking && (a.status === 'generating' ? `Generating · ${resolveStage(a).label.toLowerCase()}` : 'Queued · click to follow')}
            </div>
          </div>
        </button>

        <div className="flex items-center shrink-0">
          <button
            onClick={onFavourite}
            aria-pressed={a.favourite}
            aria-label={`Favourite ${a.title ?? a.prompt}`}
            title="Favourite"
            className={`${ROW_ACTION} aria-pressed:opacity-100 aria-pressed:text-accent-bright hover:text-accent-bright hover:bg-accent/[0.08]`}
          >
            <StarIcon filled={a.favourite} />
          </button>
          <button
            ref={renameRef}
            onClick={onRequestRename}
            disabled={isWorking}
            aria-label={`Rename ${a.title ?? a.prompt}`}
            title={isWorking ? 'Rename once it has finished generating' : 'Rename'}
            className={`${ROW_ACTION} hover:text-ink hover:bg-wash/[0.04] disabled:invisible`}
          >
            <PencilIcon />
          </button>
          <button
            onClick={onRequestDelete}
            aria-label={`Delete ${a.title ?? a.prompt}`}
            title="Delete"
            className={`${ROW_ACTION} hover:text-danger-bright hover:bg-danger/[0.08]`}
          >
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
              <polyline points="3 6 5 6 21 6" />
              <path d="M19 6l-2 14a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2L5 6" />
              <path d="M10 11v6M14 11v6" />
            </svg>
          </button>
        </div>
      </div>

      {(isFailed || isCancelled) && (
        <button
          onClick={async () => {
            setRetrying(true)
            await onRetry()
            setRetrying(false)
          }}
          disabled={retrying}
          aria-label={`Retry ${a.title ?? a.prompt}`}
          className="text-[11px] text-accent-bright hover:text-accent-pale transition disabled:opacity-50"
          style={{ marginLeft: 48, marginTop: 4, padding: '2px 0' }}
        >
          {retrying ? 'Retrying…' : 'Retry'}
        </button>
      )}
    </div>
  )
}
