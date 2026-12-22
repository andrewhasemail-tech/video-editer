import type { IDockviewPanelProps } from 'dockview-react'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { findNode } from '../../../shared/binder'
import { photoPlace } from '../../../shared/video'
import { useProject } from '../store'
import { PhotoPlaceMenu, SendToShot, useOpenShot } from './PhotoPlaceMenu'

type Ref = { file: string; url: string }

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e)).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')

export const GENERATE_PROMPT = (file: string): string =>
  `Build a blockout set in Blender for this scene that matches the reference picture "${file}" (attached). Work out the layout, the main surfaces and props, the sky and the light, then use build_environment. Use the tree, stairs and railing shapes where they fit, and search_models for free Poly Haven props such as benches or vehicles. Afterwards render_preview from a camera that matches the picture's viewpoint, and tell me what you built.`

/** The scene's reference pictures: a strip of thumbnails, a large view with zoom and pan, and actions. */
export function ReferencesPanel({ api }: IDockviewPanelProps): ReactNode {
  const { root, meta, selectedId, overlay, setOverlay, agent } = useProject()
  const { shot, label, place } = useOpenShot()
  const scene = selectedId ? findNode(meta.binder, selectedId) : undefined
  const sceneId = scene?.kind === 'scene' ? scene.id : null
  const [refs, setRefs] = useState<Ref[]>([])
  const [current, setCurrent] = useState<string | null>(null)
  const [zoom, setZoom] = useState(1)
  const [pan, setPan] = useState({ x: 0, y: 0 })
  const [error, setError] = useState<string | null>(null)
  const [dragOver, setDragOver] = useState(false)
  const drag = useRef<{ x: number; y: number; px: number; py: number } | null>(null)
  // Pictures can be added in the scene folder by hand: look again whenever the panel comes into view.
  const [look, setLook] = useState(0)
  useEffect(() => {
    const d = api.onDidVisibilityChange((e) => e.isVisible && setLook((n) => n + 1))
    const onFocus = (): void => setLook((n) => n + 1)
    window.addEventListener('focus', onFocus)
    return () => {
      d.dispose()
      window.removeEventListener('focus', onFocus)
    }
  }, [api])

  useEffect(() => {
    if (!sceneId) return setRefs([])
    let cancelled = false
    window.storyframe.listReferences(root, sceneId).then((r) => {
      if (cancelled) return
      setRefs(r)
      setCurrent((c) => (r.some((x) => x.file === c) ? c : (r[0]?.file ?? null)))
    }, (e) => setError(errText(e)))
    return () => {
      cancelled = true
    }
  }, [root, sceneId, look])

  useEffect(() => {
    setZoom(1)
    setPan({ x: 0, y: 0 })
  }, [current])

  if (!sceneId) return <div className="panel empty"><p className="muted">Pick a scene to see its reference pictures.</p></div>

  const run = async (job: () => Promise<Ref[]>, pick?: (list: Ref[]) => string | null): Promise<void> => {
    setError(null)
    try {
      const list = await job()
      setRefs(list)
      setCurrent(pick ? pick(list) : list.some((r) => r.file === current) ? current : (list[0]?.file ?? null))
    } catch (e) {
      setError(errText(e))
    }
  }
  const newest = (before: Ref[]) => (list: Ref[]): string | null => list.find((r) => !before.some((b) => b.file === r.file))?.file ?? list[0]?.file ?? null
  const cur = refs.find((r) => r.file === current) ?? null

  const refOf = (file: string): string => `References/${file}`
  const badge = (file: string): ReactNode => {
    const at = shot && photoPlace(shot, refOf(file))
    return at ? <span className="ref-n">{at === 'first' ? 'First' : at === 'last' ? 'Last' : at}</span> : null
  }

  const generate = async (): Promise<void> => {
    if (!cur) return
    setError(null)
    try {
      await window.storyframe.agentSend(root, GENERATE_PROMPT(cur.file), [{ sceneId, file: cur.file }])
    } catch (e) {
      setError(errText(e))
    }
  }

  return (
    <div
      className={`panel refs ${dragOver ? 'drag-over' : ''}`}
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes('Files')) {
          e.preventDefault()
          setDragOver(true)
        }
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={(e) => {
        e.preventDefault()
        setDragOver(false)
        const paths = [...e.dataTransfer.files].map((f) => window.storyframe.pathForFile(f)).filter(Boolean)
        if (paths.length) void run(() => window.storyframe.importReferences(root, sceneId, paths), newest(refs))
      }}
    >
      <div className="toolbar">
        <button className="btn small" onClick={() => void run(() => window.storyframe.importReferences(root, sceneId), newest(refs))}>
          Import…
        </button>
        {cur && (
          <>
            <SendToShot shot={shot} label={label} photo={refOf(cur.file)} onPlace={(to) => place(refOf(cur.file), to)} />
            <PhotoPlaceMenu shot={shot} label={label} photo={refOf(cur.file)} onPlace={(to) => place(refOf(cur.file), to)} />
            <button className="btn small" onClick={() => setOverlay(overlay === cur.url ? null : cur.url)} title="Show this picture over the 3D preview">
              {overlay === cur.url ? 'Hide overlay' : 'Overlay on preview'}
            </button>
            <button className="btn small primary" disabled={agent.busy} onClick={() => void generate()} title="Ask the agent to build a Blender set from this picture">
              Generate environment
            </button>
            <span className="spacer" />
            <button className="btn small danger" onClick={() => void run(() => window.storyframe.removeReference(root, sceneId, cur.file))} title="Moves it to the project's Trash">
              Remove
            </button>
          </>
        )}
      </div>
      {error && <p className="error small pad">{error}</p>}
      {!refs.length ? (
        <div className="refs-empty">
          <p className="muted">Drop pictures here, or click Import, to add reference pictures for this scene.</p>
        </div>
      ) : (
        <>
          <div
            className="ref-view"
            onWheel={(e) => setZoom((z) => Math.min(8, Math.max(1, z * (e.deltaY < 0 ? 1.15 : 1 / 1.15))))}
            onPointerDown={(e) => {
              drag.current = { x: e.clientX, y: e.clientY, px: pan.x, py: pan.y }
              e.currentTarget.setPointerCapture(e.pointerId)
            }}
            onPointerMove={(e) => {
              const d = drag.current
              if (d) setPan({ x: d.px + e.clientX - d.x, y: d.py + e.clientY - d.y })
            }}
            onPointerUp={() => (drag.current = null)}
            onDoubleClick={() => {
              setZoom(1)
              setPan({ x: 0, y: 0 })
            }}
          >
            {cur && <img src={cur.url} alt={cur.file} draggable={false} style={{ transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})` }} />}
            <span className="ref-zoom small">{Math.round(zoom * 100)}% · scroll to zoom, drag to pan, double-click to reset</span>
          </div>
          <div className="ref-strip">
            {refs.map((r) => (
              <button key={r.file} className={`ref-thumb ${r.file === current ? 'on' : ''}`} onClick={() => setCurrent(r.file)} title={r.file}>
                <img src={r.url} alt={r.file} />
                {badge(r.file)}
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  )
}
