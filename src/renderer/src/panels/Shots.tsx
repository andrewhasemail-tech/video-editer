import type { IDockviewPanelProps } from 'dockview-react'
import { useEffect, useState, type ReactNode } from 'react'
import { findNode, listScenes } from '../../../shared/binder'
import { MOVES, SHOT_TYPES, STATUSES, STATUS_LABEL, formatSeconds, moveShot, runtime, shotLabel, type Shot } from '../../../shared/shots'
import type { RenderProgress, Take, TakeQuality } from '../../../shared/types'
import { useProject } from '../store'
import { ShotVideo } from './ShotVideo'
import { TakeUpscale } from './TakeUpscale'

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e)).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')

export function ShotsPanel(_: IDockviewPanelProps): ReactNode {
  const { root, meta, selectedId, shots, shotsError, updateShots, addShot, selectedShotId, selectShot, revealQuote, flushShots } = useProject()
  const [dragId, setDragId] = useState<string | null>(null)
  const [exportMsg, setExportMsg] = useState<string | null>(null)
  const [takes, setTakes] = useState<Take[]>([])
  const [playing, setPlaying] = useState<string | null>(null)
  const [rendering, setRendering] = useState<{ shotId: string; quality: TakeQuality | 'export' } | null>(null)
  const [lastStill, setLastStill] = useState<Record<string, boolean>>({})
  const [exported, setExported] = useState<{ shotId: string; label: string; files: string[]; locked?: string[] } | null>(null)
  const [exportQuality, setExportQuality] = useState<'quick' | 'final'>(() => (localStorage.getItem('storyframe.exportQuality') === 'final' ? 'final' : 'quick'))
  const [progress, setProgress] = useState<RenderProgress | null>(null)
  const [takeError, setTakeError] = useState<string | null>(null)
  /** Clips that were still being made when the app was last closed, and how each turned out. */
  const [resumed, setResumed] = useState<{ ok: boolean; text: string }[]>([])
  const scenes = listScenes(meta.binder)
  const scene = selectedId ? findNode(meta.binder, selectedId) : undefined
  const takeSceneId = scene?.kind === 'scene' ? scene.id : null

  useEffect(() => {
    setTakes([])
    setPlaying(null)
    if (!takeSceneId) return
    let cancelled = false
    window.storyframe.listTakes(root, takeSceneId).then((t) => !cancelled && setTakes(t), () => undefined)
    return () => {
      cancelled = true
    }
  }, [root, takeSceneId])
  useEffect(() => window.storyframe.onRenderProgress(setProgress), [])
  useEffect(
    () =>
      window.storyframe.onVideoProgress((p) => {
        if (!p.resumed) return
        const news = p.resumed
        setResumed((r) => [...r, news])
        if (p.sceneId === takeSceneId) window.storyframe.listTakes(root, p.sceneId).then(setTakes, () => undefined)
      }),
    [root, takeSceneId]
  )
  const sceneNumber = scene ? scenes.findIndex((s) => s.id === scene.id) + 1 : 0

  if (!scene || scene.kind !== 'scene') {
    return (
      <div className="panel empty">
        <p className="muted">Pick a scene in the binder to plan its shots.</p>
      </div>
    )
  }
  if (shotsError && !shots) {
    return (
      <div className="panel empty">
        <p className="error" role="alert">Could not read this scene&apos;s shot list: {shotsError}</p>
      </div>
    )
  }
  if (!shots) return <div className="panel empty"><p className="muted">Loading shots…</p></div>

  const edit = (id: string, patch: Partial<Shot>): void => updateShots((list) => list.map((s) => (s.id === id ? { ...s, ...patch } : s)))
  const remove = (id: string): void => {
    updateShots((list) => list.filter((s) => s.id !== id))
    if (selectedShotId === id) selectShot(null)
  }
  const dropOn = (targetId: string): void => {
    if (!dragId || dragId === targetId) return
    updateShots((list) => {
      const from = list.findIndex((s) => s.id === dragId)
      const to = list.findIndex((s) => s.id === targetId)
      if (from < 0 || to < 0) return list
      const copy = [...list]
      const [moved] = copy.splice(from, 1)
      copy.splice(to, 0, moved)
      return copy
    })
    setDragId(null)
  }
  const doExport = async (format: 'csv' | 'pdf'): Promise<void> => {
    setExportMsg(null)
    try {
      await flushShots()
      const out = await window.storyframe.exportShots(root, scene.id, format)
      if (out) setExportMsg(`Saved ${out}`)
    } catch (e) {
      setExportMsg(`Export failed: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  const approved = shots.filter((s) => s.status === 'approved').length

  const renderTake = async (shotId: string, quality: TakeQuality): Promise<void> => {
    setTakeError(null)
    setRendering({ shotId, quality })
    try {
      await flushShots()
      const take = await window.storyframe.renderTake(root, scene.id, shotId, quality)
      setTakes(await window.storyframe.listTakes(root, scene.id))
      setPlaying(take.file)
    } catch (e) {
      const msg = errText(e)
      setTakeError(/exit code (none|null)/.test(msg) ? 'Render cancelled' : msg)
    } finally {
      setRendering(null)
    }
  }
  const exportShot = async (shotId: string, label: string, last: boolean): Promise<void> => {
    setTakeError(null)
    setExported(null)
    setRendering({ shotId, quality: 'export' })
    try {
      await flushShots()
      const r = await window.storyframe.exportShot(root, scene.id, shotId, { lastStill: last, quality: exportQuality })
      setExported({ shotId, label, files: r.files, locked: r.locked })
    } catch (e) {
      const msg = errText(e)
      setTakeError(/exit code (none|null)/.test(msg) ? 'Export cancelled' : msg)
    } finally {
      setRendering(null)
    }
  }
  const judge = async (file: string, verdict: 'approve' | 'reject', shotId: string): Promise<void> => {
    setTakeError(null)
    try {
      const next = verdict === 'approve' ? await window.storyframe.approveTake(root, scene.id, file) : await window.storyframe.rejectTake(root, scene.id, file)
      setTakes(next)
      if (verdict === 'approve') edit(shotId, { status: 'approved' })
      if (playing === file && verdict === 'reject') setPlaying(null)
    } catch (e) {
      setTakeError(errText(e))
    }
  }

  return (
    <div className="panel shots">
      <div className="shots-head">
        <div>
          <strong>Scene {sceneNumber}</strong> <span className="muted">· {shots.length} {shots.length === 1 ? 'shot' : 'shots'} · {formatSeconds(runtime(shots))} · {approved} approved</span>
        </div>
        <div className="row">
          <button className="btn small primary" onClick={() => addShot()}>+ Shot</button>
          <button className="btn small" disabled={!shots.length} onClick={() => void doExport('csv')}>CSV</button>
          <button className="btn small" disabled={!shots.length} onClick={() => void doExport('pdf')}>PDF</button>
        </div>
      </div>
      {exportMsg && <p className="muted small export-msg" role="status">{exportMsg}</p>}
      {resumed.map((r, i) => (
        <p key={i} className={`${r.ok ? 'ok' : 'error'} small export-msg`} role="status">
          {r.text}{' '}
          <button className="link small" title="Hide this message" onClick={() => setResumed((all) => all.filter((x) => x !== r))}>Hide</button>
        </p>
      ))}
      {shotsError && <p className="error small" role="alert">Could not save: {shotsError}</p>}
      {shots.length === 0 && (
        <p className="muted empty-hint">No shots yet. Add one with + Shot, or select words in the scene and choose Make shot from selection.</p>
      )}
      <ol className="shot-list">
        {shots.map((s, i) => {
          const open = s.id === selectedShotId
          const label = shotLabel(sceneNumber, i)
          return (
            <li
              key={s.id}
              className={`shot ${open ? 'open' : ''} st-${s.status} ${dragId === s.id ? 'dragging' : ''}`}
              draggable={!open}
              onDragStart={(e) => {
                setDragId(s.id)
                e.dataTransfer.effectAllowed = 'move'
              }}
              onDragEnd={() => setDragId(null)}
              onDragOver={(e) => dragId && e.preventDefault()}
              onDrop={(e) => {
                e.preventDefault()
                dropOn(s.id)
              }}
            >
              <div className="shot-row">
                <button className="shot-label" aria-expanded={open} title={open ? 'Collapse' : 'Edit shot'} onClick={() => selectShot(open ? null : s.id)}>
                  {label}
                </button>
                <div className="shot-sum" onClick={() => selectShot(open ? null : s.id)}>
                  <div className="shot-desc">{s.description || <span className="muted">No description</span>}</div>
                  <div className="muted small">
                    {s.type} · {s.lens}mm · {s.move} · {s.length}s{s.camera ? (s.camera.end ? ' · camera move set' : ' · camera set') : ''}
                  </div>
                </div>
                <span className={`pill ${s.status}`}>{STATUS_LABEL[s.status]}</span>
              </div>
              {open && (
                <div className="shot-edit">
                  <label>
                    Description
                    <textarea rows={2} title="What happens in the shot" value={s.description} autoFocus onChange={(e) => edit(s.id, { description: e.target.value })} />
                  </label>
                  <div className="grid2">
                    <label>
                      Type
                      <select value={s.type} title="How wide the framing is, from establishing to extreme close-up" onChange={(e) => edit(s.id, { type: e.target.value })}>
                        {[...new Set([s.type, ...SHOT_TYPES])].map((t) => <option key={t}>{t}</option>)}
                      </select>
                    </label>
                    <label>
                      Move
                      <select value={s.move} title="What the camera does. Any move but Static needs an end camera in the 3D preview" onChange={(e) => edit(s.id, { move: e.target.value })}>
                        {[...new Set([s.move, ...MOVES])].map((t) => <option key={t}>{t}</option>)}
                      </select>
                    </label>
                    <label>
                      Lens (mm)
                      <input type="number" title="Focal length in mm on a full-frame camera. Lower is wider, higher is tighter" min={1} max={2000} value={s.lens} onChange={(e) => e.target.value && edit(s.id, { lens: Math.max(1, Number(e.target.value)) })} />
                    </label>
                    <label>
                      Length (s)
                      <input type="number" title="How long the shot runs, in seconds" min={0} step={0.5} value={s.length} onChange={(e) => e.target.value && edit(s.id, { length: Math.max(0, Number(e.target.value)) })} />
                    </label>
                    <label>
                      Status
                      <select value={s.status} title="Where the shot is: draft, in review or approved" onChange={(e) => edit(s.id, { status: e.target.value as Shot['status'] })}>
                        {STATUSES.map((t) => <option key={t} value={t}>{STATUS_LABEL[t]}</option>)}
                      </select>
                    </label>
                  </div>
                  <label>
                    Notes
                    <textarea rows={2} title="Your own notes for the shot" value={s.notes ?? ''} onChange={(e) => edit(s.id, { notes: e.target.value || undefined })} />
                  </label>
                  <ShotVideo
                    root={root}
                    sceneId={scene.id}
                    shot={s}
                    label={label}
                    edit={(patch) => edit(s.id, patch)}
                    flush={flushShots}
                    busy={!!rendering}
                    onTake={(take) => {
                      void window.storyframe.listTakes(root, scene.id).then(setTakes, () => undefined)
                      setPlaying(take.file)
                    }}
                  />
                  <div className="takes">
                    <div className="takes-head">
                      <span className="muted small">Takes</span>
                      <span className="spacer" />
                      {rendering?.shotId === s.id ? (
                        <>
                          <span className="small">
                            {rendering.quality === 'export' ? 'Exporting shot' : `Rendering ${rendering.quality} take`}
                            {progress && progress.shotId === s.id ? ` · frame ${progress.done} of ${progress.total}` : '…'}
                          </span>
                          <button className="btn small" onClick={() => void window.storyframe.cancelRender()}>
                            Cancel
                          </button>
                        </>
                      ) : (
                        <>
                          <button className="btn small" disabled={!!rendering || !s.camera} title={s.camera ? 'Quick solid-shaded render of the move' : 'Set the camera in the 3D preview first'} onClick={() => void renderTake(s.id, 'draft')}>
                            Render draft
                          </button>
                          <button className="btn small" disabled={!!rendering || !s.camera} title={s.camera ? 'Full EEVEE render of the move' : 'Set the camera in the 3D preview first'} onClick={() => void renderTake(s.id, 'final')}>
                            Render final
                          </button>
                        </>
                      )}
                    </div>
                    {rendering?.shotId === s.id && progress && progress.shotId === s.id && (
                      <progress className="take-progress" max={progress.total} value={progress.done} />
                    )}
                    {takeError && <p className="error small">{takeError}</p>}
                    {!s.camera && <p className="muted small">Set the camera in the 3D preview to render takes.</p>}
                    <div className="export-row">
                      <button
                        className="btn small"
                        disabled={!!rendering || !s.camera}
                        title="Render this shot into its own folder (Scenes/…/Shots/label): animation.mp4, first_frame.png, the last frame if ticked, and shot.json with the shot's details, ready for an AI video generator"
                        onClick={() => void exportShot(s.id, label, lastStill[s.id] ?? !!s.camera?.end)}
                      >
                        Export shot
                      </button>
                      <label
                        className="check small"
                        title="Also save the last frame as a picture when exporting"
                        style={{ display: 'inline-flex', flexDirection: 'row', alignItems: 'center', gap: 4, whiteSpace: 'nowrap' }}
                      >
                        <input type="checkbox" checked={lastStill[s.id] ?? !!s.camera?.end} onChange={(e) => setLastStill((m) => ({ ...m, [s.id]: e.target.checked }))} />
                        Last frame too
                      </label>
                      <select
                        className="small"
                        aria-label="Export quality"
                        value={exportQuality}
                        title="Quick: plain grey shading, fast on any computer and enough for a video generator's motion reference. Full: lit like a final take, much slower without a graphics card."
                        onChange={(e) => {
                          const v = e.target.value === 'final' ? 'final' : 'quick'
                          setExportQuality(v)
                          localStorage.setItem('storyframe.exportQuality', v)
                        }}
                      >
                        <option value="quick">Quick</option>
                        <option value="final">Full</option>
                      </select>
                      {exported?.shotId === s.id && (
                        <>
                          <span className="small ok">Saved to Shots/{exported.label}</span>
                          {!!exported.locked?.length && (
                            <span className="small warn" title={exported.files.join(', ')}>
                              {exported.locked.join(', ')} was open in another program, so the new one is saved beside it with the time in its name
                            </span>
                          )}
                          <button className="link small" onClick={() => void window.storyframe.revealExport(root, scene.id, exported.label)}>
                            Open folder
                          </button>
                        </>
                      )}
                    </div>
                    {takes
                      .filter((t) => t.shotId === s.id)
                      .map((t) => (
                        <div key={t.file} className={`take ${t.state}`}>
                          <div className="take-row">
                            <button className="link" onClick={() => setPlaying(playing === t.file ? null : t.file)}>
                              {playing === t.file ? '▾' : '▸'} {t.file}
                            </button>
                            <span className="muted small" title={t.prompt ? `Prompt: ${t.prompt}` : undefined}>
                              {/Seedance|LTX/.test(t.engine) ? t.engine : t.quality}
                            </span>
                            <span className={`pill ${t.state === 'approved' ? 'approved' : 'review'}`}>{t.state === 'approved' ? 'Approved' : 'To review'}</span>
                          </div>
                          {playing === t.file && t.url && <video className="take-video" src={t.url} controls autoPlay loop muted />}
                          <div className="row">
                            {t.state !== 'approved' && (
                              <button className="btn small primary" onClick={() => void judge(t.file, 'approve', s.id)}>
                                Approve
                              </button>
                            )}
                            <button className="btn small danger" onClick={() => void judge(t.file, 'reject', s.id)} title="Moves the file to the project's Trash">
                              Reject
                            </button>
                            <button className="btn small" onClick={() => void window.storyframe.revealTake(root, scene.id, t.file)}>
                              Show file
                            </button>
                          </div>
                          <TakeUpscale root={root} sceneId={scene.id} take={t} onTakes={setTakes} />
                        </div>
                      ))}
                  </div>
                  {s.quote && (
                    <div className="quote">
                      <span className="muted small">From the script</span>
                      <button className="link" title="Show this line in the scene" onClick={() => revealQuote(s.quote!)}>
                        “{s.quote.length > 140 ? `${s.quote.slice(0, 140)}…` : s.quote}”
                      </button>
                    </div>
                  )}
                  <div className="row">
                    <button className="btn small" disabled={i === 0} onClick={() => updateShots((l) => moveShot(l, s.id, -1))} aria-label={`Move ${label} up`}>↑</button>
                    <button className="btn small" disabled={i === shots.length - 1} onClick={() => updateShots((l) => moveShot(l, s.id, 1))} aria-label={`Move ${label} down`}>↓</button>
                    <span className="spacer" />
                    <button className="btn small danger" onClick={() => remove(s.id)}>Delete shot</button>
                  </div>
                </div>
              )}
            </li>
          )
        })}
      </ol>
    </div>
  )
}
