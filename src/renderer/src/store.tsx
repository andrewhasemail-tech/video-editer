import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { findNode, listScenes } from '../../shared/binder'
import { newShot, type Shot } from '../../shared/shots'
import type { AgentSettings, AgentState, Proposal } from '../../shared/agent'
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
  /** Agent conversation, suggestions and activity, shared by every agent. */
  agent: AgentState
  agentSettings: (AgentSettings & { mcpError: string }) | null
  setAgentSettings(s: AgentSettings & { mcpError: string }): void
  agentError: string | null
  resolveProposal(p: Proposal, verdict: 'accept' | 'reject'): Promise<void>
  /** Bumped when the scene's Blender set changed, so the preview reloads it. */
  setVersion: number
  /** Bumped when the scene text changed on disk, so the editor reloads it. */
  textVersion: number
  /** A reference picture shown over the 3D preview, for matching the framing. */
  overlay: string | null
  setOverlay(url: string | null): void
  /** The editor registers this so accepted text edits land in the open document. */
  registerEditApplier(fn: ((find: string, replace: string) => boolean) | null): void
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

  // ---- Agent: state from the main process, suggestions applied here when their scene is open.
  const [agent, setAgent] = useState<AgentState>({ busy: false, messages: [], proposals: [], activity: [] })
  const [agentSettings, setAgentSettings] = useState<(AgentSettings & { mcpError: string }) | null>(null)
  const [agentError, setAgentError] = useState<string | null>(null)
  const [setVersion, setSetVersion] = useState(0)
  const [textVersion, setTextVersion] = useState(0)
  const [overlay, setOverlay] = useState<string | null>(null)
  const editApplier = useRef<((find: string, replace: string) => boolean) | null>(null)
  const autoTried = useRef(new Set<string>())

  useEffect(() => {
    void window.storyframe.agentState().then(setAgent)
    void window.storyframe.agentSettings().then(setAgentSettings)
    const offs = [
      window.storyframe.onAgentState((st) => {
        setAgent(st)
        setAgentError(null)
      }),
      window.storyframe.onAgentError(setAgentError)
    ]
    return () => offs.forEach((off) => off())
  }, [])

  useEffect(() => {
    void window.storyframe.agentSetActive(root, sceneId)
  }, [root, sceneId])
  useEffect(() => () => void window.storyframe.agentSetActive(null, null), [])

  // Files changed by an accepted suggestion: reload what is on screen.
  useEffect(
    () =>
      window.storyframe.onProjectChanged((e) => {
        if (e.root !== root) return
        if (e.what === 'set' && e.sceneId === sceneId) setSetVersion((v) => v + 1)
        if (e.what === 'text' && e.sceneId === sceneId) setTextVersion((v) => v + 1)
        if (e.what === 'shots' && e.sceneId === sceneId && shotsFor.current === sceneId) {
          void window.storyframe.readShots(root, sceneId).then((list) => shotsFor.current === sceneId && setShots(list))
        }
      }),
    [root, sceneId]
  )

  const resolveProposal = useCallback(
    async (p: Proposal, verdict: 'accept' | 'reject') => {
      if (verdict === 'reject') {
        await window.storyframe.proposalResolve(p.id, 'reject', false)
        return
      }
      const here = p.root === root && p.sceneId === sceneId && shotsFor.current === sceneId
      let local = false
      if (here && p.kind === 'shots') {
        updateShots((list) => [...list, ...p.shots.map((x) => newShot(Math.random().toString(36).slice(2, 10), x))])
        local = true
      } else if (here && p.kind === 'camera') {
        let found = false
        updateShots((list) => list.map((x) => (x.id === p.shotId ? ((found = true), { ...x, camera: p.camera }) : x)))
        if (found) {
          await flushShots()
          await window.storyframe.syncCameras(root, p.sceneId).catch(() => undefined)
          local = true
        }
      } else if (here && p.kind === 'edit' && editApplier.current) {
        local = editApplier.current(p.find, p.replace)
      }
      if (p.kind === 'edit' && here && !local) {
        // Not found in the open document: let the editor save, then try the file.
        await new Promise((r) => setTimeout(r, 900))
      }
      await window.storyframe.proposalResolve(p.id, 'accept', local)
    },
    [root, sceneId, updateShots, flushShots]
  )

  // Agents' changes apply at once (no approval step). Sets are built in the main process; the rest
  // goes through here so the open editor and shot list change in place.
  useEffect(() => {
    for (const p of agent.proposals) {
      if (p.status === 'pending' && p.kind !== 'environment' && !autoTried.current.has(p.id)) {
        autoTried.current.add(p.id)
        // Show the shot the agent just framed, so the preview follows it.
        if (p.kind === 'camera' && p.root === root && p.sceneId === sceneId) setSelectedShotId(p.shotId)
        void resolveProposal(p, 'accept').catch(() => undefined)
      }
    }
  }, [agent.proposals, resolveProposal, root, sceneId])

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
      flushShots,
      agent,
      agentSettings,
      setAgentSettings,
      agentError,
      resolveProposal,
      setVersion,
      textVersion,
      overlay,
      setOverlay,
      registerEditApplier: (fn) => (editApplier.current = fn)
    }),
    [root, meta, wordCounts, selectedId, saveState, error, updateMeta, props.onClose, shots, shotsError, updateShots, addShot, selectedShotId, quoteRequest, flushShots, agent, agentSettings, agentError, resolveProposal, setVersion, textVersion, overlay]
  )
  return <Ctx.Provider value={value}>{props.children}</Ctx.Provider>
}
