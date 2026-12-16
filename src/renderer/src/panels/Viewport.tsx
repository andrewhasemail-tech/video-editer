import type { IDockviewPanelProps } from 'dockview-react'
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { findNode, listScenes } from '../../../shared/binder'
import { roundKey, type CamKey, type ShotCamera } from '../../../shared/camera'
import { shotLabel } from '../../../shared/shots'
import type { BlenderStatus } from '../../../shared/types'
import { Stage } from '../preview/stage'
import { useProject } from '../store'

type SetState = { kind: 'starter' } | { kind: 'loading' } | { kind: 'blender' } | { kind: 'error'; message: string }

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e)).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')

export function ViewportPanel({ api, containerApi }: IDockviewPanelProps): ReactNode {
  const { root, meta, selectedId, shots, selectedShotId, updateShots, flushShots, setVersion, overlay, setOverlay } = useProject()
  const [overlayOpacity, setOverlayOpacity] = useState(0.5)
  const [max, setMax] = useState(() => api.isMaximized())
  const host = useRef<HTMLDivElement>(null)
  const stage = useRef<Stage | null>(null)
  const [blender, setBlender] = useState<BlenderStatus>({ state: 'stopped' })
  const [setState, setSetState] = useState<SetState>({ kind: 'starter' })
  const [lens, setLens] = useState(35)
  const [playing, setPlaying] = useState(false)
  const [progress, setProgress] = useState(0)
  const [render, setRender] = useState<{ image?: string; engine?: string; busy?: boolean; error?: string } | null>(null)
  const syncTimer = useRef<number | undefined>(undefined)
  const [glError, setGlError] = useState<string | null>(null)

  const scene = selectedId ? findNode(meta.binder, selectedId) : undefined
  const sceneId = scene?.kind === 'scene' ? scene.id : null
  const sceneNumber = sceneId ? listScenes(meta.binder).findIndex((s) => s.id === sceneId) + 1 : 0
  const shotIndex = shots?.findIndex((s) => s.id === selectedShotId) ?? -1
  const shot = shotIndex >= 0 ? shots![shotIndex] : null
  const label = shot ? shotLabel(sceneNumber, shotIndex) : null

  // Expand / collapse with Esc.
  useEffect(() => {
    const d = containerApi.onDidMaximizedGroupChange(() => setMax(api.isMaximized()))
    return () => d.dispose()
  }, [api, containerApi])
  useEffect(() => {
    if (!max) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') api.exitMaximized()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [api, max])

  // The three.js stage lives as long as the panel.
  useEffect(() => {
    if (!host.current) return
    let s: Stage
    try {
      s = new Stage(host.current)
    } catch (e) {
      // No WebGL (an old or disabled graphics driver): keep the rest of the app working.
      setGlError(errText(e))
      return
    }
    s.onUserMove = () => setProgress(0)
    stage.current = s
    return () => {
      s.dispose()
      stage.current = null
    }
  }, [])

  // Blender status.
  useEffect(() => {
    void window.storyframe.blenderStatus().then(setBlender)
    return window.storyframe.onBlenderStatus(setBlender)
  }, [])
  const blenderFound = blender.state !== 'missing'

  // Load the scene's set from Blender, or show the starter set without it.
  useEffect(() => {
    if (!sceneId) return
    let cancelled = false
    void (async () => {
      const status = await window.storyframe.blenderStatus()
      if (cancelled) return
      if (status.state === 'missing') {
        stage.current?.useStarterSet()
        setSetState({ kind: 'starter' })
        return
      }
      setSetState({ kind: 'loading' })
      try {
        const glb = await window.storyframe.loadSet(root, sceneId)
        if (cancelled) return
        if (glb) {
          await stage.current?.loadGlb(glb)
          setSetState({ kind: 'blender' })
        } else {
          stage.current?.useStarterSet()
          setSetState({ kind: 'starter' })
        }
      } catch (e) {
        if (cancelled) return
        stage.current?.useStarterSet()
        setSetState({ kind: 'error', message: errText(e) })
      }
    })()
    return () => {
      cancelled = true
    }
  }, [root, sceneId, blenderFound, setVersion])

  // Jump to the selected shot's start key.
  useEffect(() => {
    const s = stage.current
    if (!s || !shot?.camera) return
    s.setKey(shot.camera.start)
    setLens(s.getLens())
    setProgress(0)
    // Only when another shot is picked, not on every edit of this one.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedShotId, sceneId])

  const scheduleSync = useCallback(() => {
    if (!sceneId) return
    window.clearTimeout(syncTimer.current)
    syncTimer.current = window.setTimeout(async () => {
      try {
        await flushShots()
        await window.storyframe.syncCameras(root, sceneId)
      } catch (e) {
        setSetState({ kind: 'error', message: `Could not update the Blender cameras: ${errText(e)}` })
      }
    }, 800)
  }, [root, sceneId, flushShots])
  useEffect(() => () => window.clearTimeout(syncTimer.current), [])

  const setCamera = (fn: (c: ShotCamera | undefined, key: CamKey) => ShotCamera | undefined): void => {
    const s = stage.current
    if (!s || !shot) return
    const key = roundKey(s.getKey())
    updateShots((list) =>
      list.map((x) => {
        if (x.id !== shot.id) return x
        const camera = fn(x.camera, key)
        const next = { ...x }
        if (camera) next.camera = camera
        else delete next.camera
        return next
      })
    )
    scheduleSync()
  }

  const play = (): void => {
    const s = stage.current
    if (!s || !shot?.camera) return
    if (playing) {
      s.stopMove()
      return
    }
    if (!shot.camera.end) {
      s.setKey(shot.camera.start)
      setLens(s.getLens())
      return
    }
    setPlaying(true)
    s.playMove(shot.camera, shot.length, setProgress, () => setPlaying(false))
  }

  const renderInBlender = async (): Promise<void> => {
    const s = stage.current
    if (!s || !sceneId) return
    setRender({ busy: true })
    try {
      const r = await window.storyframe.renderFrame(root, sceneId, roundKey(s.getKey()))
      setRender(r)
    } catch (e) {
      setRender({ error: errText(e) })
    }
  }

  const statusText =
    blender.state === 'missing'
      ? 'Blender not found: showing the starter set'
      : setState.kind === 'loading'
        ? blender.state === 'starting'
          ? 'Starting Blender…'
          : 'Loading the set from Blender…'
        : setState.kind === 'error'
          ? setState.message
          : setState.kind === 'blender'
            ? `Blender ${blender.version ?? ''} · set.blend`
            : 'Starter set'

  const cam = shot?.camera

  return (
    <div className="panel viewport">
      <div className="toolbar">
        <span className={`muted vp-status ${setState.kind === 'error' ? 'error' : ''}`} title={statusText}>
          {statusText}
        </span>
        <span className="spacer" />
        {blender.state === 'missing' && (
          <button className="btn small" onClick={() => void window.storyframe.blenderChoose().then(setBlender, (e) => setSetState({ kind: 'error', message: errText(e) }))}>
            Find Blender…
          </button>
        )}
        <button className="btn small" onClick={() => (max ? api.exitMaximized() : api.maximize())}>
          {max ? 'Collapse (Esc)' : 'Expand'}
        </button>
        <button className="btn small" onClick={() => void containerApi.addPopoutGroup(api.group)}>
          Pop out
        </button>
      </div>
      <div className="stage" ref={host} aria-label="3D preview">
        {glError && <p className="stage-note error">The 3D preview could not start, because this computer&apos;s graphics driver did not give it WebGL. Updating the graphics driver usually fixes this.</p>}
        {!glError && !sceneId && <p className="stage-note">Pick a scene to block its shots.</p>}
        {overlay && (
          <>
            <img className="ref-overlay" src={overlay} alt="" style={{ opacity: overlayOpacity }} />
            <div className="overlay-bar">
              <span className="small">Reference overlay</span>
              <input type="range" min={0.1} max={0.9} step={0.05} value={overlayOpacity} onChange={(e) => setOverlayOpacity(Number(e.target.value))} aria-label="Overlay opacity" />
              <button className="btn small" onClick={() => setOverlay(null)}>
                Hide
              </button>
            </div>
          </>
        )}
        {render && (
          <div className="render-view">
            {render.busy && <p>Rendering in Blender…</p>}
            {render.error && <p className="error">{render.error}</p>}
            {render.image && <img src={render.image} alt="Frame rendered in Blender" />}
            <div className="render-bar">
              <span className="muted small">{render.engine ? `Rendered with ${render.engine.replace('BLENDER_', '').replace('_NEXT', '')}` : ''}</span>
              <button className="btn small" onClick={() => setRender(null)}>
                Close
              </button>
            </div>
          </div>
        )}
      </div>
      <div className="cam-bar">
        <span className="shot-chip" title={shot ? shot.description : 'Pick a shot in the shot list'}>
          {label ?? 'Free camera'}
        </span>
        <label className="lens">
          <span className="muted small">Lens</span>
          <input
            type="range"
            min={12}
            max={200}
            step={1}
            value={lens}
            onChange={(e) => {
              const v = Number(e.target.value)
              setLens(v)
              stage.current?.setLens(v)
            }}
          />
          <span className="small mono">{lens}mm</span>
        </label>
        <span className="spacer" />
        <button className="btn small" disabled={!shot} title="Save this view as the shot's start" onClick={() => setCamera((c, k) => ({ ...c, start: k }))}>
          Set start
        </button>
        <button className="btn small" disabled={!cam} title="Save this view as where the move ends" onClick={() => setCamera((c, k) => (c ? { ...c, end: k } : c))}>
          Set end
        </button>
        {cam?.end && (
          <button className="btn small" title="Make it a locked-off shot" onClick={() => setCamera((c) => (c ? { start: c.start } : c))}>
            Clear end
          </button>
        )}
        <button className="btn small" disabled={!cam} onClick={play} title={cam?.end ? 'Play the move' : 'Go to the start'}>
          {playing ? '■ Stop' : cam?.end ? `▶ Play ${shot!.length}s` : 'Go to start'}
        </button>
        {cam?.end && (
          <input
            className="scrub"
            type="range"
            min={0}
            max={1}
            step={0.01}
            value={progress}
            aria-label="Scrub the move"
            onChange={(e) => {
              const t = Number(e.target.value)
              setProgress(t)
              stage.current?.scrub(cam, t)
            }}
          />
        )}
        <button className="btn small primary" disabled={!sceneId || !blenderFound || render?.busy} onClick={() => void renderInBlender()} title="Render this view in Blender to check the look">
          Render in Blender
        </button>
      </div>
    </div>
  )
}
