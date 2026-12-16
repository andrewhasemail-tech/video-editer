import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { findNode, listScenes } from '../../shared/binder'
import { newShot, type Shot } from '../../shared/shots'
import type { ProjectInfo, ProjectMeta } from '../../shared/types'

export type SaveState = 'saved' | 'saving' | 'error'

interface ProjectStore {
  root: string
  meta: ProjectMeta
  wordCounts: Record<string, number>
  selectedId: string | null
  saveState: SaveState
  error: string | null
  select(id: string | null): void
  /** Changes the project; the binder and files on disk are saved in the background. */
  updateMeta(fn: (meta: ProjectMeta) => ProjectMeta): void
  setWords(sceneId: string, words: number): void
  close(): void
  /** Shots of the selected scene; null while loading or when no scene is selected. */
  shots: Shot[] | null
  shotsError: string | null
  updateShots(fn: (shots: Shot[]) => Shot[]): void
  /** Adds a shot to the selected scene and returns its id. */
  addShot(partial?: Partial<Shot>): string | null
  selectedShotId: string | null
  selectShot(id: string | null): void
  /** Asks the editor to find and select these words in the scene. */
  revealQuote(quote: string): void
  quoteRequest: { quote: string; seq: number } | null
  /** Writes any unsaved shot changes now (before an export, for instance). */
  flushShots(): Promise<void>
}

const Ctx = createContext<ProjectStore | null>(null)

export function useProject(): ProjectStore {
  const v = useContext(Ctx)
  if (!v) throw new Error('useProject outside ProjectProvider')
  return v
}

export function ProjectProvider(props: { info: ProjectInfo; onClose(): void; children: ReactNode }): ReactNode {
  const { root } = props.info
  const [meta, setMeta] = useState(props.info.meta)
  const [wordCounts, setWordCounts] = useState(props.info.wordCounts)
  const [selectedId, setSelectedId] = useState<string | null>(() => listScenes(props.info.meta.binder)[0]?.id ?? null)
  const [saveState, setSaveState] = useState<SaveState>('saved')
  const [error, setError] = useState<string | null>(null)

  // One save in flight at a time; the newest meta wins. File names come back from the main
  // process and are merged in by scene id, so edits made during a save are kept.
  const pending = useRef<ProjectMeta | null>(null)
  const running = useRef(false)
  const timer = useRef<number | undefined>(undefined)

  const flush = useCallback(async () => {
    if (running.current || !pending.current) return
    running.current = true
    const toSave = pending.current
    pending.current = null
    setSaveState('saving')
    try {
      const saved = await window.storyframe.saveProject(root, toSave)
      const files = new Map(listScenes(saved.binder).map((s) => [s.id, s.file]))
      setMeta((cur) => {
        const next = structuredClone(cur)
        for (const s of listScenes(next.binder)) s.file = files.get(s.id) ?? s.file
        return next
      })
      setError(null)
      setSaveState(pending.current ? 'saving' : 'saved')
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
      setSaveState('error')
    } finally {
      running.current = false
      if (pending.current) void flush()
    }
  }, [root])

  const updateMeta = useCallback(
    (fn: (m: ProjectMeta) => ProjectMeta) => {
      setMeta((cur) => {
        const next = fn(cur)
        pending.current = next
        return next
      })
      setSaveState('saving')
      window.clearTimeout(timer.current)
      timer.current = window.setTimeout(() => void flush(), 400)
    },
    [flush]
  )

  useEffect(() => () => window.clearTimeout(timer.current), [])

  // Shots of the selected scene: loaded on selection, saved shortly after each change.
  const sceneId = selectedId && findNode(meta.binder, selectedId)?.kind === 'scene' ? selectedId : null
  const [shots, setShots] = useState<Shot[] | null>(null)
  const [shotsError, setShotsError] = useState<string | null>(null)
  const [selectedShotId, setSelectedShotId] = useState<string | null>(null)
  const [quoteRequest, setQuoteRequest] = useState<{ quote: string; seq: number } | null>(null)
  const shotsFor = useRef<string | null>(null)
  const shotsTimer = useRef<number | undefined>(undefined)
  const shotsPending = useRef<{ scene: string; shots: Shot[] } | null>(null)

  const flushShots = useCallback(async () => {
    window.clearTimeout(shotsTimer.current)
    const p = shotsPending.current
    if (!p) return
    shotsPending.current = null
    try {
      await window.storyframe.writeShots(root, p.scene, p.shots)
      setShotsError(null)
    } catch (e) {
      setShotsError(e instanceof Error ? e.message : String(e))
    }
  }, [root])

  useEffect(() => {
    let cancelled = false
    void (async () => {
      await flushShots()
      shotsFor.current = null
      setShots(null)
      setSelectedShotId(null)
      if (!sceneId) return
      try {
        const list = await window.storyframe.readShots(root, sceneId)
        if (cancelled) return
        shotsFor.current = sceneId
        setShots(list)
        setShotsError(null)
      } catch (e) {
        if (!cancelled) setShotsError(e instanceof Error ? e.message : String(e))
      }
    })()
    return () => {
      cancelled = true
    }
    // Reload when the scene changes, or when its folder was renamed (file changes).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [root, sceneId, flushShots])

  useEffect(() => () => void flushShots(), [flushShots])

  const updateShots = useCallback((fn: (s: Shot[]) => Shot[]) => {
    const scene = shotsFor.current
    if (!scene) return
    setShots((cur) => {
      if (!cur) return cur
      const next = fn(cur)
      shotsPending.current = { scene, shots: next }
      return next
    })
    window.clearTimeout(shotsTimer.current)
    shotsTimer.current = window.setTimeout(() => void flushShots(), 500)
  }, [flushShots])

  const addShot = useCallback((partial?: Partial<Shot>) => {
    if (!shotsFor.current) return null
    const id = Math.random().toString(36).slice(2, 10)
    updateShots((list) => [...list, newShot(id, partial)])
    setSelectedShotId(id)
    return id
  }, [updateShots])

  // Keep the selection on a node that still exists.
  useEffect(() => {
    if (selectedId && !findNode(meta.binder, selectedId)) setSelectedId(listScenes(meta.binder)[0]?.id ?? null)
  }, [meta.binder, selectedId])

  const value = useMemo<ProjectStore>(
    () => ({
      root,
      meta,
      wordCounts,
      selectedId,
      saveState,
      error,
      select: setSelectedId,
      updateMeta,
      setWords: (id, words) => setWordCounts((c) => (c[id] === words ? c : { ...c, [id]: words })),
      close: props.onClose,
      shots,
      shotsError,
      updateShots,
      addShot,
      selectedShotId,
      selectShot: setSelectedShotId,
      revealQuote: (quote) => setQuoteRequest((q) => ({ quote, seq: (q?.seq ?? 0) + 1 })),
      quoteRequest,
      flushShots
    }),
    [root, meta, wordCounts, selectedId, saveState, error, updateMeta, props.onClose, shots, shotsError, updateShots, addShot, selectedShotId, quoteRequest, flushShots]
  )
  return <Ctx.Provider value={value}>{props.children}</Ctx.Provider>
}
