import { useMemo, useState, type ReactNode } from 'react'
import { groupFalModels, pickFalMode, type FalCatalog, type FalModel } from '../../../shared/fal'

/** A generator the app sets up itself, shown above fal.ai's list. */
export interface OwnGenerator {
  key: string
  name: string
  note: string
  on: boolean
  pick: () => void
}

interface Props {
  /** The picked generator, as the closed drop-down shows it. */
  label: string
  catalog: FalCatalog | null
  own: OwnGenerator[]
  /** The endpoint in use, when the generator runs on fal.ai. */
  endpoint: string | null
  /** The way of working in use, kept when the next generator has it too. */
  mode?: string
  onPick: (m: FalModel) => void
  onRefresh: () => void
  refreshing: boolean
}

/** The generator drop-down: every video generator on fal.ai under its maker, with a search box. */
export function FalPicker({ label, catalog, own, endpoint, mode, onPick, onRefresh, refreshing }: Props): ReactNode {
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState('')
  const groups = useMemo(() => groupFalModels(catalog?.models ?? [], search), [catalog, search])
  const count = groups.reduce((n, g) => n + g.generators.length, 0)
  const wanted = search.trim().toLowerCase()
  const mine = own.filter((o) => !wanted || `${o.name} ${o.note}`.toLowerCase().includes(wanted))
  const close = (): void => {
    setOpen(false)
    setSearch('')
  }
  return (
    <div
      className="gen-picker"
      onKeyDown={(e) => {
        if (e.key === 'Escape' && open) {
          e.stopPropagation()
          close()
        }
      }}
    >
      <button
        className="gen-button"
        aria-expanded={open}
        aria-label={`Generator: ${label}`}
        title="Which AI video generator makes this shot"
        onClick={() => (open ? close() : setOpen(true))}
      >
        <span>{label}</span>
        <span aria-hidden="true">{open ? '▴' : '▾'}</span>
      </button>
      {open && (
        <div className="gen-list">
          <div className="row">
            <input
              type="text"
              autoFocus
              value={search}
              placeholder="Search, such as Kling, Veo or references"
              aria-label="Search generators"
              title="Finds generators by name, maker or what they work from"
              onChange={(e) => setSearch(e.target.value)}
            />
            <button className="btn small" disabled={refreshing} title="Read the list from fal.ai again, to see generators added since" onClick={onRefresh}>
              {refreshing ? 'Reading…' : 'Refresh'}
            </button>
          </div>
          <div className="gen-rows">
            {mine.length > 0 && <div className="gen-maker">Set up in Video Generating App</div>}
            {mine.map((o) => (
              <button
                key={o.key}
                className={`gen-row ${o.on ? 'on' : ''}`}
                aria-current={o.on || undefined}
                title={`Use ${o.name}`}
                onClick={() => {
                  o.pick()
                  close()
                }}
              >
                <span>{o.name}</span>
                <span className="muted small">{o.note}</span>
              </button>
            ))}
            {groups.map((g) => (
              <div key={g.maker}>
                <div className="gen-maker">{g.maker}</div>
                {g.generators.map((x) => {
                  const m = pickFalMode(x.modes, mode)
                  const on = x.modes.some((y) => y.id === endpoint)
                  return (
                    <button
                      key={x.key}
                      className={`gen-row ${on ? 'on' : ''}`}
                      aria-current={on || undefined}
                      title={[m.about, m.price && `Price: ${m.price}`].filter(Boolean).join('\n\n') || `Use ${x.name}`}
                      onClick={() => {
                        if (!on) onPick(m)
                        close()
                      }}
                    >
                      <span>{x.name}</span>
                      <span className="muted small">{[...new Set(x.modes.map((y) => y.mode))].slice(0, 4).join(', ')}</span>
                    </button>
                  )
                })}
              </div>
            ))}
            {!catalog && <p className="muted small">Reading the list from fal.ai…</p>}
            {catalog && !count && !mine.length && <p className="muted small">No generator matches “{search}”.</p>}
          </div>
          {catalog && (
            <p className="muted small">
              {catalog.live
                ? `${count} generators on fal.ai, list read ${catalog.updated}.`
                : `fal.ai can’t be reached, so this is the list from ${catalog.updated}. Press Refresh to try again.`}
            </p>
          )}
        </div>
      )}
    </div>
  )
}
