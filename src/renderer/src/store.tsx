import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { findNode, listScenes } from '../../shared/binder'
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
      close: props.onClose
    }),
    [root, meta, wordCounts, selectedId, saveState, error, updateMeta, props.onClose]
  )
  return <Ctx.Provider value={value}>{props.children}</Ctx.Provider>
}
