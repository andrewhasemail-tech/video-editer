import type { IDockviewPanelProps } from 'dockview-react'
import { useState, type ReactNode } from 'react'
import { findNode, listScenes } from '../../../shared/binder'
import { MOVES, SHOT_TYPES, STATUSES, STATUS_LABEL, formatSeconds, moveShot, runtime, shotLabel, type Shot } from '../../../shared/shots'
import { useProject } from '../store'

export function ShotsPanel(_: IDockviewPanelProps): ReactNode {
  const { root, meta, selectedId, shots, shotsError, updateShots, addShot, selectedShotId, selectShot, revealQuote, flushShots } = useProject()
  const [dragId, setDragId] = useState<string | null>(null)
  const [exportMsg, setExportMsg] = useState<string | null>(null)
  const scenes = listScenes(meta.binder)
  const scene = selectedId ? findNode(meta.binder, selectedId) : undefined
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
                    <textarea rows={2} value={s.description} autoFocus onChange={(e) => edit(s.id, { description: e.target.value })} />
                  </label>
                  <div className="grid2">
                    <label>
                      Type
                      <select value={s.type} onChange={(e) => edit(s.id, { type: e.target.value })}>
                        {[...new Set([s.type, ...SHOT_TYPES])].map((t) => <option key={t}>{t}</option>)}
                      </select>
                    </label>
                    <label>
                      Move
                      <select value={s.move} onChange={(e) => edit(s.id, { move: e.target.value })}>
                        {[...new Set([s.move, ...MOVES])].map((t) => <option key={t}>{t}</option>)}
                      </select>
                    </label>
                    <label>
                      Lens (mm)
                      <input type="number" min={1} max={2000} value={s.lens} onChange={(e) => e.target.value && edit(s.id, { lens: Math.max(1, Number(e.target.value)) })} />
                    </label>
                    <label>
                      Length (s)
                      <input type="number" min={0} step={0.5} value={s.length} onChange={(e) => e.target.value && edit(s.id, { length: Math.max(0, Number(e.target.value)) })} />
                    </label>
                    <label>
                      Status
                      <select value={s.status} onChange={(e) => edit(s.id, { status: e.target.value as Shot['status'] })}>
                        {STATUSES.map((t) => <option key={t} value={t}>{STATUS_LABEL[t]}</option>)}
                      </select>
                    </label>
                  </div>
                  <label>
                    Notes
                    <textarea rows={2} value={s.notes ?? ''} onChange={(e) => edit(s.id, { notes: e.target.value || undefined })} />
                  </label>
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
