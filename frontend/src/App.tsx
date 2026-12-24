import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useAuth } from './auth/context'
import { AuthView } from './components/AuthView'
import { PromptView, type PromptDraft } from './components/PromptView'
import { GeneratingView } from './components/GeneratingView'
import { StoppedView } from './components/StoppedView'
import { DashboardView } from './components/DashboardView'
import { HistoryPanel } from './components/HistoryPanel'
import { ReviewLayersModal } from './components/ReviewLayersModal'
import { AccountView, type SectionId } from './components/AccountView'
import { DeployToast } from './components/DeployToast'
import { UpdateToast } from './components/UpdateToast'
import { useAudioEngine, buildEQState, isCanonicalBand, sliderBands, type EQState } from './hooks/useAudioEngine'
import { useDebouncedPatcher } from './hooks/useDebouncedPatcher'
import { withEdits } from './hooks/patchQueue'
import { mixOf, muteChange, sceneTuning, volumeChange } from './hooks/mixState'
import type { StyleClip } from './hooks/styleClip'
import {
  cancelAtmosphere,
  confirmDecomposition,
  createAtmosphere,
  deleteAtmosphere,
  dismissQuality,
  errorStatus,
  getAtmosphereSteadily,
  pollAtmosphere,
  regenerateAtmosphere,
  resetAtmosphere,
  retryAtmosphere,
  reviseDecomposition,
  updateAtmosphere,
} from './api/atmospheres'
import { keepNewerDetails } from './hooks/historyList'
import { extractErrors } from './api/errors'
import { addElement, deleteElement, duplicateElement, regenerateElement, resetElement } from './api/elements'
import type { Atmosphere, DecompositionElement, EQBand, Element, ElementMixUpdate } from './types'
import { getSettings } from './api/settings'
import { DEFAULT_THEME, applyTheme, storeTheme } from './themes'
import { applyReduceBlur, storeReduceBlur } from './effects'

const PENDING_KEY = 'halcyon_pending_atmosphere_id'

type View = 'prompt' | 'generating' | 'stopped' | 'dashboard' | 'account'

const EQ_SHELF_Q = 0.7
const EQ_MID_Q = 1.4

function eqStateToBands(eq: EQState, existing: EQBand[] | undefined): EQBand[] {
  const corrective = (existing ?? [])
    .filter((band) => !isCanonicalBand(band))
    .map((band) => ({
      ...band,
      q: band.q ?? (band.type === 'peaking' ? EQ_MID_Q : EQ_SHELF_Q),
    }))
  return [...corrective, ...sliderBands(eq)]
}

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

function reconcileAtmosphere(prev: Atmosphere | null, incoming: Atmosphere): Atmosphere {
  if (!prev || prev.id !== incoming.id) return incoming
  const next = keepNewerDetails(prev, incoming)
  if (sameJson(prev, next)) return prev
  if (!next.elements || !prev.elements) return next
  const previous = new Map(prev.elements.map((el) => [el.id, el]))
  return {
    ...next,
    elements: next.elements.map((el) => {
      const old = previous.get(el.id)
      return old && sameJson(old, el) ? old : el
    }),
  }
}

export default function App() {
  const { state } = useAuth()

  if (state.status === 'loading') {
    return <FullScreenStatus>Loading…</FullScreenStatus>
  }

  if (state.status === 'guest') {
    return (
      <div className="min-h-screen" style={{ background: 'var(--color-bg)' }}>
        <AuthView />
      </div>
    )
  }

  return <AuthedApp />
}

function AuthedApp() {
  const [view, setView] = useState<View>('prompt')
  const [atmosphere, setAtmosphere] = useState<Atmosphere | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [playing, setPlaying] = useState(false)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [accountReturnView, setAccountReturnView] = useState<View>('prompt')
  const [accountSection, setAccountSection] = useState<{ id: SectionId; key: number }>({ id: 'model', key: 0 })
  const [binauralActive, setBinauralActive] = useState(false)
  const [binauralBeatHz, setBinauralBeatHz] = useState(8)
  const [binauralLeftHz, setBinauralLeftHz] = useState(200)
  const [binauralRightHz, setBinauralRightHz] = useState(208)
  const [actionError, setActionError] = useState<string | null>(null)
  const [draft, setDraft] = useState<PromptDraft | null>(null)

  useEffect(() => {
    let cancelled = false
    getSettings()
      .then((res) => {
        if (cancelled) return
        const active = res.theme ?? DEFAULT_THEME
        applyTheme(active)
        storeTheme(active)
        applyReduceBlur(res.reduce_blur)
        storeReduceBlur(res.reduce_blur)
      })
      .catch(() => {})
    return () => { cancelled = true }
  }, [])

  const pollAbortRef = useRef<AbortController | null>(null)
  const regenAbortRef = useRef<AbortController | null>(null)
  const playingRef = useRef(false)
  const watchedRef = useRef(new Set<number>())

  const {
    load, join, start, pause, setVolume, setMuted, setEQ, setPan, setDepth,
    setTuning, setEventInterval, applyMix, stop, forget, exportMix, getAnalyser,
    startAnimate, stopAnimate,
    startBinaural, stopBinaural, setBinauralFreqs,
  } = useAudioEngine()


  const { enqueue, flushAll, replaceMix, markEdits, editsSince, recordMix, flushAllSync } = useDebouncedPatcher()

  const labelToId = useMemo(() => {
    const map = new Map<string, number>()
    for (const el of atmosphere?.elements ?? []) {
      map.set(el.label, el.id)
    }
    return map
  }, [atmosphere])

  const labelToElement = useMemo(() => {
    const map = new Map<string, Element>()
    for (const el of atmosphere?.elements ?? []) {
      map.set(el.label, el)
    }
    return map
  }, [atmosphere])

  const elementIds = useMemo(
    () => (atmosphere?.elements ?? []).map((e) => e.id),
    [atmosphere],
  )

  const labelToBands = useMemo(() => {
    const map = new Map<string, EQBand[]>()
    for (const el of atmosphere?.elements ?? []) {
      map.set(el.label, el.eq_json ?? [])
    }
    return map
  }, [atmosphere])

  useEffect(() => {
    playingRef.current = playing
  }, [playing])

  const applyElementMix = useCallback((el: Element) => {
    setVolume(el.label, el.volume)
    setMuted(el.label, el.muted)
    setPan(el.label, el.pan)
    setDepth(el.label, el.depth)
    setEQ(el.label, buildEQState(el.eq_json ?? undefined))
    if (el.playback === 'oneshot' && el.interval_min_s !== null && el.interval_max_s !== null) {
      setEventInterval(el.label, el.interval_min_s, el.interval_max_s)
    }
  }, [setVolume, setMuted, setPan, setDepth, setEQ, setEventInterval])

  const loadAtmosphereIntoEngine = useCallback(async (a: Atmosphere, resume = true) => {
    if (!a.elements) return
    setTuning(sceneTuning(a.elements))
    await load(a.elements, resume)
    a.elements.forEach(applyElementMix)
  }, [load, setTuning, applyElementMix])

  const watchRegeneration = useCallback(async (atmosphereId: number) => {
    regenAbortRef.current?.abort()
    const controller = new AbortController()
    regenAbortRef.current = controller

    try {
      for (;;) {
        await new Promise((r) => setTimeout(r, 1500))
        if (controller.signal.aborted) return

        const since = markEdits()
        const fetched = await getAtmosphereSteadily(atmosphereId, { signal: controller.signal })
        if (controller.signal.aborted) return
        const latest = withEdits(fetched, editsSince(since))
        setAtmosphere((prev) => reconcileAtmosphere(prev, latest))

        const busy = (latest.elements ?? []).filter((e) => e.status === 'regenerating')
        busy.forEach((e) => watchedRef.current.add(e.id))
        if (busy.length > 0) continue

        const watched = (latest.elements ?? []).filter((e) => watchedRef.current.has(e.id))
        watchedRef.current.clear()
        const failed = watched.find((e) => e.status === 'failed')
        if (failed) setActionError(failed.error ?? 'Generating that layer failed.')
        if (watched.length > 0 && watched.every((e) => e.status === 'failed' && !e.audio_url)) return

        await loadAtmosphereIntoEngine(latest, playingRef.current)
        if (!playingRef.current) await pause()
        return
      }
    } catch (err) {
      if (controller.signal.aborted) return
      setActionError(err instanceof Error ? err.message : 'Regeneration failed.')
    }
  }, [loadAtmosphereIntoEngine, pause, markEdits, editsSince])

  const activatePollFor = useCallback(async (id: number) => {
    pollAbortRef.current?.abort()
    const controller = new AbortController()
    pollAbortRef.current = controller

    try {
      const initial = await getAtmosphereSteadily(id, { signal: controller.signal })
      setAtmosphere(initial)

      if (initial.status === 'ready' && initial.elements) {
        localStorage.removeItem(PENDING_KEY)
        await loadAtmosphereIntoEngine(initial)
        setPlaying(true)
        setView('dashboard')
        watchedRef.current.clear()
        if (initial.elements.some((e) => e.status === 'regenerating')) watchRegeneration(initial.id)
        return
      }

      localStorage.setItem(PENDING_KEY, String(id))

      if (initial.status === 'failed' || initial.status === 'cancelled') {
        setView('stopped')
        return
      }

      setView('generating')

      if (initial.status === 'awaiting_review') return

      const final = await pollAtmosphere(id, {
        signal: controller.signal,
        onTick: (a) => setAtmosphere((prev) => reconcileAtmosphere(prev, a)),
      })

      if (final.status === 'awaiting_review') return

      if (final.status === 'failed' || final.status === 'cancelled') {
        setView('stopped')
        return
      }

      localStorage.removeItem(PENDING_KEY)

      if (final.elements) {
        await loadAtmosphereIntoEngine(final)
        setPlaying(true)
        setView('dashboard')
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return
      if (errorStatus(err) === 404) localStorage.removeItem(PENDING_KEY)
      setError(err instanceof Error ? err.message : 'Polling failed.')
      setView('prompt')
    }
  }, [loadAtmosphereIntoEngine, watchRegeneration])

  useEffect(() => {
    const stored = localStorage.getItem(PENDING_KEY)
    if (!stored) return
    const id = parseInt(stored, 10)
    if (!Number.isFinite(id)) {
      localStorage.removeItem(PENDING_KEY)
      return
    }
    activatePollFor(id)
    return () => {
      pollAbortRef.current?.abort()
    }
  }, [activatePollFor])

  const handleGenerate = useCallback(async (
    prompt: string,
    durationS: number,
    useEvents: boolean,
    style: StyleClip | null,
  ) => {
    setSubmitting(true)
    setError(null)
    try {
      const created = await createAtmosphere({
        prompt,
        duration_s: durationS,
        use_events: useEvents,
        style: style
          ? { audio_b64: style.audioB64, name: style.name, start_s: style.start, end_s: style.end }
          : undefined,
      })
      localStorage.setItem(PENDING_KEY, String(created.id))
      setDraft(null)
      setAtmosphere(created)
      setView('generating')
      activatePollFor(created.id)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not start generation.')
    } finally {
      setSubmitting(false)
    }
  }, [activatePollFor])

  const handleRegenerateElement = useCallback(async (element: Element, feedback: string) => {
    if (!atmosphere) return
    setActionError(null)
    try {
      const updated = await regenerateElement(element.id, feedback)
      forget([element.label])
      watchedRef.current.add(updated.id)
      setAtmosphere((prev) =>
        prev
          ? {
              ...prev,
              elements: (prev.elements ?? []).map((e) =>
                e.id === updated.id ? updated : e,
              ),
            }
          : prev,
      )
      watchRegeneration(atmosphere.id)
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Could not start regeneration.')
    }
  }, [atmosphere, forget, watchRegeneration])

  const appendElement = useCallback((created: Element) => {
    setAtmosphere((prev) =>
      prev && !prev.elements?.some((e) => e.id === created.id)
        ? { ...prev, elements: [...(prev.elements ?? []), created] }
        : prev,
    )
  }, [])

  const handleAddElement = useCallback(async (description: string) => {
    if (!atmosphere) return
    setActionError(null)
    try {
      const created = await addElement(atmosphere.id, description)
      watchedRef.current.add(created.id)
      appendElement(created)
      watchRegeneration(atmosphere.id)
    } catch (err) {
      throw new Error(extractErrors(err).message, { cause: err })
    }
  }, [atmosphere, appendElement, watchRegeneration])

  const handleDuplicateElement = useCallback(async (element: Element) => {
    setActionError(null)
    try {
      await flushAll()
      const created = await duplicateElement(element.id)
      forget([created.label])
      applyElementMix(created)
      try {
        await join(created)
      } finally {
        appendElement(created)
      }
    } catch (err) {
      setActionError(extractErrors(err).message)
    }
  }, [flushAll, forget, applyElementMix, appendElement, join])

  const handleQualityChoice = useCallback(async (rerender: Element[]) => {
    if (!atmosphere) return
    setActionError(null)
    try {
      const since = markEdits()
      const updated = await dismissQuality(atmosphere.id)
      const latest = withEdits(updated, editsSince(since))
      setAtmosphere((prev) => reconcileAtmosphere(prev, latest))
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Could not save your choice.')
      return
    }
    for (const element of rerender) await handleRegenerateElement(element, '')
  }, [atmosphere, handleRegenerateElement, markEdits, editsSince])

  const handleDeleteElement = useCallback(async (element: Element) => {
    setActionError(null)
    try {
      await deleteElement(element.id)
      forget([element.label])
      setAtmosphere((prev) =>
        prev
          ? { ...prev, elements: (prev.elements ?? []).filter((e) => e.id !== element.id) }
          : prev,
      )
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Could not delete that layer.')
    }
  }, [forget])

  const handleRegenerateScene = useCallback(async () => {
    if (!atmosphere) return
    setActionError(null)
    try {
      const created = await regenerateAtmosphere(atmosphere.id)
      regenAbortRef.current?.abort()
      await flushAll()
      stop()
      setPlaying(false)
      localStorage.setItem(PENDING_KEY, String(created.id))
      setAtmosphere(created)
      setView('generating')
      activatePollFor(created.id)
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Could not start a new take.')
    }
  }, [atmosphere, flushAll, stop, activatePollFor])

  const handleConfirmReview = useCallback(async (elements: DecompositionElement[]) => {
    if (!atmosphere) return
    const updated = await confirmDecomposition(atmosphere.id, elements)
    setAtmosphere(updated)
    activatePollFor(updated.id)
  }, [atmosphere, activatePollFor])

  const handleReviseReview = useCallback(async (feedback: string, elements: DecompositionElement[]) => {
    if (!atmosphere) return elements
    const updated = await reviseDecomposition(atmosphere.id, feedback, elements)
    setAtmosphere(updated)
    return updated.decomposition ?? elements
  }, [atmosphere])

  const handleDiscardReview = useCallback(async () => {
    if (!atmosphere) return
    pollAbortRef.current?.abort()
    await deleteAtmosphere(atmosphere.id)
    localStorage.removeItem(PENDING_KEY)
    setAtmosphere(null)
    setView('prompt')
  }, [atmosphere])

  const handleCancelGenerating = useCallback(() => {
    pollAbortRef.current?.abort()
    setView('prompt')
  }, [])

  const handleCancelRun = useCallback(async () => {
    if (!atmosphere) return
    const updated = await cancelAtmosphere(atmosphere.id)
    pollAbortRef.current?.abort()
    setAtmosphere(updated)
    setView('stopped')
  }, [atmosphere])

  const handleRetry = useCallback(async (freshPlan: boolean) => {
    if (!atmosphere) return
    try {
      const updated = await retryAtmosphere(atmosphere.id, freshPlan)
      setError(null)
      setAtmosphere(updated)
      setView('generating')
    } catch (err) {
      if (errorStatus(err) !== 409) throw err
    }
    activatePollFor(atmosphere.id)
  }, [atmosphere, activatePollFor])

  const handleEditPrompt = useCallback(() => {
    if (!atmosphere) return
    localStorage.removeItem(PENDING_KEY)
    setDraft({
      prompt: atmosphere.prompt,
      durationS: atmosphere.duration_s,
      useEvents: atmosphere.use_events,
    })
    setError(null)
    setAtmosphere(null)
    setView('prompt')
  }, [atmosphere])

  const handlePlayPause = useCallback(async () => {
    if (playing) {
      await pause()
      setPlaying(false)
    } else {
      await start()
      setPlaying(true)
    }
  }, [playing, pause, start])

  const handleNewAtmosphere = useCallback(async () => {
    pollAbortRef.current?.abort()
    regenAbortRef.current?.abort()
    await flushAll()
    stop()
    setPlaying(false)
    setDraft(null)
    setAtmosphere(null)
    setView('prompt')
  }, [stop, flushAll])

  const handleOpenFromHistory = useCallback(async (id: number) => {
    regenAbortRef.current?.abort()
    await flushAll()
    stop()
    setPlaying(false)
    setHistoryOpen(false)
    activatePollFor(id)
  }, [stop, flushAll, activatePollFor])

  const adoptTitle = useCallback((updated: Atmosphere) => {
    setAtmosphere((prev) =>
      prev?.id === updated.id
        ? { ...prev, title: updated.title, updated_at: updated.updated_at }
        : prev,
    )
  }, [])

  const handleRenameScene = useCallback(async (title: string) => {
    if (!atmosphere) return false
    setActionError(null)
    try {
      adoptTitle(await updateAtmosphere(atmosphere.id, { title }))
      return true
    } catch (err) {
      setActionError(extractErrors(err).message)
      return false
    }
  }, [atmosphere, adoptTitle])

  const patchElement = useCallback((id: number, changes: Partial<Element>) => {
    setAtmosphere((prev) =>
      prev
        ? {
            ...prev,
            elements: (prev.elements ?? []).map((e) =>
              e.id === id ? { ...e, ...changes } : e,
            ),
          }
        : prev,
    )
  }, [])

  const applyLevel = useCallback((element: Element, changes: ElementMixUpdate) => {
    if (changes.volume !== undefined) setVolume(element.label, changes.volume)
    if (changes.muted !== undefined) setMuted(element.label, changes.muted)
    enqueue(element.id, changes)
    patchElement(element.id, changes)
  }, [setVolume, setMuted, enqueue, patchElement])

  const handleVolumeChange = useCallback((label: string, volume: number) => {
    const element = labelToElement.get(label)
    if (element) applyLevel(element, volumeChange(element, volume))
  }, [applyLevel, labelToElement])

  const handleMuteChange = useCallback((label: string, muted: boolean) => {
    const element = labelToElement.get(label)
    if (element) applyLevel(element, muteChange(element, muted))
  }, [applyLevel, labelToElement])

  const handleEQChange = useCallback((label: string, eq: EQState) => {
    setEQ(label, eq)
    const id = labelToId.get(label)
    if (id !== undefined) {
      const eq_json = eqStateToBands(eq, labelToBands.get(label))
      enqueue(id, { eq_json })
      patchElement(id, { eq_json })
    }
  }, [setEQ, enqueue, patchElement, labelToId, labelToBands])

  const handlePanChange = useCallback((label: string, pan: number) => {
    setPan(label, pan)
    const id = labelToId.get(label)
    if (id !== undefined) {
      enqueue(id, { pan })
      patchElement(id, { pan })
    }
  }, [setPan, enqueue, patchElement, labelToId])

  const handleDepthChange = useCallback((label: string, depth: number) => {
    setDepth(label, depth)
    const id = labelToId.get(label)
    if (id !== undefined) {
      enqueue(id, { depth })
      patchElement(id, { depth })
    }
  }, [setDepth, enqueue, patchElement, labelToId])

  const handleIntervalChange = useCallback((label: string, minS: number, maxS: number) => {
    setEventInterval(label, minS, maxS)
    const id = labelToId.get(label)
    if (id !== undefined) enqueue(id, { interval_min_s: minS, interval_max_s: maxS })
  }, [setEventInterval, enqueue, labelToId])

  const handleTuningChange = useCallback((freqHz: number) => {
    setTuning(freqHz)
    const tuning_hz = Math.round(freqHz)
    for (const id of elementIds) {
      enqueue(id, { tuning_hz })
    }
    setAtmosphere((prev) =>
      prev?.elements?.some((e) => e.tuning_hz !== tuning_hz)
        ? { ...prev, elements: prev.elements.map((e) => ({ ...e, tuning_hz })) }
        : prev,
    )
  }, [setTuning, enqueue, elementIds])

  const showMix = useCallback((elements: Element[]) => {
    for (const element of elements) {
      applyMix(element)
      patchElement(element.id, mixOf(element))
      recordMix(element.id, mixOf(element))
    }
  }, [applyMix, patchElement, recordMix])

  const resetMix = useCallback(async (
    atmosphereId: number,
    ids: number[],
    request: () => Promise<Element[]>,
  ) => {
    setActionError(null)
    try {
      showMix(await replaceMix(ids, request))
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Could not reset the mix.')
      try {
        showMix((await getAtmosphereSteadily(atmosphereId)).elements ?? [])
      } catch {}
    }
  }, [replaceMix, showMix])

  const handleResetElement = useCallback(async (element: Element) => {
    if (!atmosphere) return
    await resetMix(atmosphere.id, [element.id], async () => [await resetElement(element.id)])
  }, [atmosphere, resetMix])

  const handleResetScene = useCallback(async () => {
    if (!atmosphere) return
    await resetMix(atmosphere.id, elementIds, async () =>
      (await resetAtmosphere(atmosphere.id)).elements ?? [],
    )
  }, [atmosphere, elementIds, resetMix])

  const handleBinauralToggle = useCallback(() => {
    if (binauralActive) {
      stopBinaural()
      setBinauralActive(false)
    } else {
      startBinaural()
      setBinauralActive(true)
    }
  }, [binauralActive, startBinaural, stopBinaural])

  const handleBinauralPreset = useCallback((beatHz: number) => {
    setBinauralBeatHz(beatHz)
    const newRight = binauralLeftHz + beatHz
    setBinauralRightHz(newRight)
    setBinauralFreqs(binauralLeftHz, newRight)
  }, [binauralLeftHz, setBinauralFreqs])

  const handleBinauralLeftHz = useCallback((hz: number) => {
    setBinauralLeftHz(hz)
    const newRight = hz + binauralBeatHz
    setBinauralRightHz(newRight)
    setBinauralFreqs(hz, newRight)
  }, [binauralBeatHz, setBinauralFreqs])

  const handleBinauralRightHz = useCallback((hz: number) => {
    setBinauralRightHz(hz)
    setBinauralFreqs(binauralLeftHz, hz)
  }, [binauralLeftHz, setBinauralFreqs])

  useEffect(() => {
    function onUnload() { flushAllSync() }
    window.addEventListener('beforeunload', onUnload)
    return () => window.removeEventListener('beforeunload', onUnload)
  }, [flushAllSync])

  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      if (view !== 'dashboard' || !atmosphere) return
      if (e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLInputElement) return
      if (e.code === 'Space') {
        e.preventDefault()
        handlePlayPause()
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [view, atmosphere, handlePlayPause])

  return (
    <div
      className="min-h-screen"
      style={{ background: 'var(--color-bg)', paddingBottom: 'var(--deploy-toast-offset, 0px)' }}
    >
      {view === 'prompt' && (
        <PromptView
          onSubmit={handleGenerate}
          loading={submitting}
          error={error}
          initial={draft}
          onOpenAccount={() => {
            setAccountReturnView('prompt')
            setAccountSection((s) => ({ id: 'model', key: s.key + 1 }))
            setView('account')
          }}
          onOpenHistory={() => setHistoryOpen(true)}
        />
      )}
      {view === 'account' && (
        <AccountView
          key={accountSection.key}
          initialSection={accountSection.id}
          onBack={() => setView(accountReturnView)}
        />
      )}
      {view === 'generating' && atmosphere && (
        <GeneratingView atmosphere={atmosphere} onBack={handleCancelGenerating} onStop={handleCancelRun} />
      )}
      {view === 'stopped' && atmosphere && (
        <StoppedView
          key={atmosphere.id}
          atmosphere={atmosphere}
          onRetry={handleRetry}
          onEditPrompt={handleEditPrompt}
        />
      )}
      {view === 'generating' && atmosphere?.status === 'awaiting_review' && (
        <ReviewLayersModal
          key={atmosphere.id}
          atmosphere={atmosphere}
          onConfirm={handleConfirmReview}
          onRevise={handleReviseReview}
          onDiscard={handleDiscardReview}
          onStop={handleCancelRun}
        />
      )}
      {view === 'dashboard' && atmosphere && (
        <DashboardView
          session={atmosphere}
          playing={playing}
          getAnalyser={getAnalyser}
          onPlayPause={handlePlayPause}
          onVolumeChange={handleVolumeChange}
          onMuteChange={handleMuteChange}
          onEQChange={handleEQChange}
          onPanChange={handlePanChange}
          onDepthChange={handleDepthChange}
          onIntervalChange={handleIntervalChange}
          onTuningChange={handleTuningChange}
          onExport={(seconds) => exportMix(atmosphere.title ?? `atmosphere-${atmosphere.id}`, seconds)}
          onReset={handleNewAtmosphere}
          onResetElement={handleResetElement}
          onResetScene={handleResetScene}
          onRegenerateElement={handleRegenerateElement}
          onDeleteElement={handleDeleteElement}
          onAddElement={handleAddElement}
          onDuplicateElement={handleDuplicateElement}
          onRegenerateScene={handleRegenerateScene}
          onRename={handleRenameScene}
          onQualityChoice={handleQualityChoice}
          actionError={actionError}
          onDismissActionError={() => setActionError(null)}
          onStartAnimate={startAnimate}
          onStopAnimate={stopAnimate}
          binauralActive={binauralActive}
          binauralBeatHz={binauralBeatHz}
          binauralLeftHz={binauralLeftHz}
          binauralRightHz={binauralRightHz}
          onBinauralToggle={handleBinauralToggle}
          onBinauralPreset={handleBinauralPreset}
          onBinauralLeftHz={handleBinauralLeftHz}
          onBinauralRightHz={handleBinauralRightHz}
        />
      )}
      <DeployToast
        onOpenSettings={() => {
          if (view !== 'account') setAccountReturnView(view)
          setAccountSection((s) => ({ id: 'generator', key: s.key + 1 }))
          setView('account')
        }}
      />
      <UpdateToast
        onOpenSettings={() => {
          if (view !== 'account') setAccountReturnView(view)
          setAccountSection((s) => ({ id: 'updates', key: s.key + 1 }))
          setView('account')
        }}
      />
      <HistoryPanel
        open={historyOpen}
        onClose={() => setHistoryOpen(false)}
        onOpenAtmosphere={handleOpenFromHistory}
        onRenamed={adoptTitle}
      />
    </div>
  )
}

function FullScreenStatus({ children }: { children: React.ReactNode }) {
  return (
    <div className="min-h-screen flex items-center justify-center" style={{ background: 'var(--color-bg)' }}>
      <div className="text-wash/30 text-sm">{children}</div>
    </div>
  )
}
