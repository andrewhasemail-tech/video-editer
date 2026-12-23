import { DockviewReact, themeDark, type DockviewApi, type DockviewReadyEvent, type IDockviewHeaderActionsProps, type IDockviewPanelProps } from 'dockview-react'
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { LAST_LAYOUT, PANELS, PRESETS, applyPreset, reopenPanel, type PanelId, type PresetName } from './layouts'
import { useProject } from './store'
import { collapsePanel, expandPanel, type Collapsed } from './collapse'

/** The empty page popped-out panels are drawn into, next to index.html in dev and in the build. */
const POPOUT_URL = new URL('popout.html', window.location.href).href
import { BinderPanel } from './panels/Binder'
import { EditorPanel } from './panels/Editor'
import { ShotsPanel } from './panels/Shots'
import { ReferencesPanel } from './panels/References'
import { PhotosPanel } from './panels/Photos'
import { ViewportPanel } from './panels/Viewport'
import { AgentPanel } from './panels/Agent'
import { PanelBoundary } from './PanelBoundary'
import { FalBalanceBadge } from './FalBalance'
import { UpdateButton } from './UpdateButton'

const guard =
  (id: PanelId, Panel: (p: IDockviewPanelProps) => ReactNode) =>
  (p: IDockviewPanelProps): ReactNode => (
    <PanelBoundary name={PANELS[id]}>
      <Panel {...p} />
    </PanelBoundary>
  )

const components: Record<PanelId, (p: IDockviewPanelProps) => ReactNode> = {
  binder: guard('binder', BinderPanel),
  editor: guard('editor', EditorPanel),
  shots: guard('shots', ShotsPanel),
  references: guard('references', ReferencesPanel),
  photos: guard('photos', PhotosPanel),
  viewport: guard('viewport', ViewportPanel),
  agent: guard('agent', AgentPanel)
}

/** Where the panels folded into the left rail are kept, inside project.json's layouts. */
const COLLAPSED = '__collapsed'

/** Set by the workspace so each group's header button can fold its panel away. */
let collapseActive: ((id: PanelId) => void) | null = null

function HeaderActions(props: IDockviewHeaderActionsProps): ReactNode {
  const id = props.activePanel?.id as PanelId | undefined
  if (!id || props.location?.type !== 'grid' || !(id in PANELS)) return null
  return (
    <button className="collapse-btn" title={`Fold ${PANELS[id]} into the left rail`} aria-label={`Collapse ${PANELS[id]}`} onClick={() => collapseActive?.(id)}>
      ⇤
    </button>
  )
}

export function Workspace(): ReactNode {
  const { meta, updateMeta, saveState, error, close } = useProject()
  const apiRef = useRef<DockviewApi | null>(null)
  const [layoutName, setLayoutName] = useState(meta.activeLayout ?? 'Layout A')
  const [saving, setSaving] = useState(false)
  const [newName, setNewName] = useState('')
  const layoutTimer = useRef<number | undefined>(undefined)
  const [collapsed, setCollapsedState] = useState<Collapsed[]>(() => {
    const c = meta.layouts[COLLAPSED]
    return Array.isArray(c) ? (c as Collapsed[]).filter((x) => x && x.id in PANELS) : []
  })
  const collapsedRef = useRef(collapsed)
  const setCollapsed = (next: Collapsed[]): void => {
    collapsedRef.current = next
    setCollapsedState(next)
    updateMeta((m) => ({ ...m, layouts: { ...m.layouts, [COLLAPSED]: next } }))
  }
  collapseActive = (id) => {
    const api = apiRef.current
    if (!api || api.panels.length <= 1) return
    const c = collapsePanel(api, id)
    if (c) setCollapsed([...collapsedRef.current.filter((x) => x.id !== id), c])
  }
  useEffect(() => () => void (collapseActive = null), [])
  const expand = (c: Collapsed): void => {
    const api = apiRef.current
    if (!api) return
    setCollapsed(collapsedRef.current.filter((x) => x.id !== c.id))
    expandPanel(api, c, PANELS[c.id])
  }

  const loadLayout = useCallback(
    (api: DockviewApi, name: string) => {
      const saved = meta.layouts[name]
      if (saved) {
        try {
          api.fromJSON(saved as Parameters<DockviewApi['fromJSON']>[0])
          return
        } catch {
          // A layout saved by an older version that no longer loads: fall back to a preset.
        }
      }
      applyPreset(api, (PRESETS as readonly string[]).includes(name) ? (name as PresetName) : 'Layout A')
    },
    [meta.layouts]
  )

  const onReady = (e: DockviewReadyEvent): void => {
    apiRef.current = e.api
    loadLayout(e.api, meta.layouts[LAST_LAYOUT] ? LAST_LAYOUT : layoutName)
    // A folded panel that is back in the layout (the Panels menu, a layout) leaves the rail.
    const prune = (): void => {
      const left = collapsedRef.current.filter((c) => !e.api.getPanel(c.id))
      if (left.length !== collapsedRef.current.length) setCollapsed(left)
    }
    prune()
    e.api.onDidAddPanel(prune)
    // Remember the arrangement between sessions, a second after the last change.
    e.api.onDidLayoutChange(() => {
      window.clearTimeout(layoutTimer.current)
      layoutTimer.current = window.setTimeout(() => {
        const json = e.api.toJSON()
        updateMeta((m) => ({ ...m, layouts: { ...m.layouts, [LAST_LAYOUT]: json } }))
      }, 1000)
    })
  }

  useEffect(() => () => window.clearTimeout(layoutTimer.current), [])

  const panelsMenu = useRef<HTMLDetailsElement>(null)
  const choose = (name: string): void => {
    const api = apiRef.current
    if (!api) return
    setCollapsed([])
    if ((PRESETS as readonly string[]).includes(name)) applyPreset(api, name as PresetName)
    else loadLayout(api, name)
    setLayoutName(name)
    updateMeta((m) => ({ ...m, activeLayout: name }))
  }

  const saveAs = (): void => {
    const api = apiRef.current
    const name = newName.trim()
    if (!api || !name || name === LAST_LAYOUT) return
    const json = api.toJSON()
    updateMeta((m) => ({ ...m, activeLayout: name, layouts: { ...m.layouts, [name]: json } }))
    setLayoutName(name)
    setNewName('')
    setSaving(false)
  }

  const custom = Object.keys(meta.layouts).filter((k) => k !== LAST_LAYOUT && k !== COLLAPSED && !(PRESETS as readonly string[]).includes(k))

  return (
    <div className="workspace">
      <header className="topbar">
        <strong>Video Generating App</strong>
        <span className="muted">{meta.name}</span>
        <label className="sr" htmlFor="layout">
          Layout
        </label>
        <select id="layout" title="Switch the panel layout, or pick one you saved" value={layoutName} onChange={(e) => choose(e.target.value)}>
          <optgroup label="Presets">
            {PRESETS.map((p) => (
              <option key={p}>{p}</option>
            ))}
          </optgroup>
          {custom.length > 0 && (
            <optgroup label="Saved">
              {custom.map((p) => (
                <option key={p}>{p}</option>
              ))}
            </optgroup>
          )}
        </select>
        {saving ? (
          <span className="row">
            <label className="sr" htmlFor="lname">
              Layout name
            </label>
            <input
              id="lname"
              autoFocus
              value={newName}
              placeholder="Layout name"
              onChange={(e) => setNewName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') saveAs()
                if (e.key === 'Escape') setSaving(false)
              }}
            />
            <button className="btn primary" onClick={saveAs}>
              Save
            </button>
          </span>
        ) : (
          <button className="btn" onClick={() => setSaving(true)}>
            Save layout as…
          </button>
        )}
        <details className="menu" ref={panelsMenu}>
          <summary className="btn" title="Open a panel you closed, or put the layout back">
            Panels
          </summary>
          <div className="menu-list">
            <span className="small muted">Show a panel</span>
            {(Object.keys(PANELS) as PanelId[]).map((id) => (
              <button
                key={id}
                className="link"
                onClick={() => {
                  if (apiRef.current) reopenPanel(apiRef.current, id)
                  panelsMenu.current?.removeAttribute('open')
                }}
              >
                {PANELS[id]}
              </button>
            ))}
            <hr className="menu-sep" />
            <button
              className="link"
              title="Puts every panel back where this layout keeps it"
              onClick={() => {
                choose(layoutName === LAST_LAYOUT ? PRESETS[0] : layoutName)
                panelsMenu.current?.removeAttribute('open')
              }}
            >
              Reset layout ({layoutName === LAST_LAYOUT ? PRESETS[0] : layoutName})
            </button>
          </div>
        </details>
        <span className={`save ${saveState}`} title={error ?? undefined}>
          {saveState === 'saving' ? 'Saving…' : saveState === 'error' ? `Not saved: ${error}` : 'All changes saved'}
        </span>
        <UpdateButton wait={saveState === 'saving'} />
        <button className="btn" onClick={close}>
          Close project
        </button>
        <FalBalanceBadge />
      </header>
      <div className="dock-row">
        {collapsed.length > 0 && (
          <nav className="rail" aria-label="Folded panels">
            {collapsed.map((c) => (
              <button key={c.id} className="rail-btn" title={`Open ${PANELS[c.id]} again where it was`} onClick={() => expand(c)}>
                {PANELS[c.id]}
              </button>
            ))}
          </nav>
        )}
        <DockviewReact
          className="dock"
          theme={themeDark}
          components={components}
          onReady={onReady}
          popoutUrl={POPOUT_URL}
          rightHeaderActionsComponent={HeaderActions}
        />
      </div>
    </div>
  )
}
