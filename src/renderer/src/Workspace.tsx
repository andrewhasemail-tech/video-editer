import { DockviewReact, themeDark, type DockviewApi, type DockviewReadyEvent, type IDockviewPanelProps } from 'dockview-react'
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { LAST_LAYOUT, PANELS, PRESETS, applyPreset, reopenPanel, type PanelId, type PresetName } from './layouts'
import { useProject } from './store'

/** The empty page popped-out panels are drawn into, next to index.html in dev and in the build. */
const POPOUT_URL = new URL('popout.html', window.location.href).href
import { BinderPanel } from './panels/Binder'
import { EditorPanel } from './panels/Editor'
import { ShotsPanel } from './panels/Shots'
import { ReferencesPanel } from './panels/References'
import { ViewportPanel } from './panels/Viewport'
import { AgentPanel } from './panels/Agent'

const components: Record<PanelId, (p: IDockviewPanelProps) => ReactNode> = {
  binder: BinderPanel,
  editor: EditorPanel,
  shots: ShotsPanel,
  references: ReferencesPanel,
  viewport: ViewportPanel,
  agent: AgentPanel
}

export function Workspace(): ReactNode {
  const { meta, updateMeta, saveState, error, close } = useProject()
  const apiRef = useRef<DockviewApi | null>(null)
  const [layoutName, setLayoutName] = useState(meta.activeLayout ?? 'Layout A')
  const [saving, setSaving] = useState(false)
  const [newName, setNewName] = useState('')
  const layoutTimer = useRef<number | undefined>(undefined)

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

  const custom = Object.keys(meta.layouts).filter((k) => k !== LAST_LAYOUT && !(PRESETS as readonly string[]).includes(k))

  return (
    <div className="workspace">
      <header className="topbar">
        <strong>Storyframe</strong>
        <span className="muted">{meta.name}</span>
        <label className="sr" htmlFor="layout">
          Layout
        </label>
        <select id="layout" value={layoutName} onChange={(e) => choose(e.target.value)}>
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
        <button className="btn" onClick={close}>
          Close project
        </button>
      </header>
      <DockviewReact className="dock" theme={themeDark} components={components} onReady={onReady} popoutUrl={POPOUT_URL} />
    </div>
  )
}
