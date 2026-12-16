import type { IDockviewPanelProps } from 'dockview-react'
import { useEffect, useState, type ReactNode } from 'react'

/**
 * The 3D preview's frame. Expand and pop-out already work through the panel system;
 * the Blender connection and camera controls arrive in milestone 3.
 */
export function ViewportPanel({ api, containerApi }: IDockviewPanelProps): ReactNode {
  const [max, setMax] = useState(() => api.isMaximized())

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

  return (
    <div className="panel viewport">
      <div className="toolbar">
        <span className="muted">No Blender scene yet</span>
        <span className="spacer" />
        <button className="btn" onClick={() => (max ? api.exitMaximized() : api.maximize())}>
          {max ? 'Collapse (Esc)' : 'Expand'}
        </button>
        <button className="btn" onClick={() => void containerApi.addPopoutGroup(api.group)}>Pop out</button>
      </div>
      <div className="stage" aria-label="3D preview">
        <svg viewBox="0 0 400 225" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
          <rect width="400" height="225" fill="#0d1630" />
          <rect y="140" width="400" height="85" fill="#1b1d24" />
          <g stroke="#363b46">
            <path d="M200 140L-150 225M200 140L0 225M200 140L130 225M200 140L270 225M200 140L400 225M200 140L550 225M0 152H400M0 170H400M0 196H400" />
          </g>
        </svg>
        <p className="stage-note">Blender preview, manual camera and Generate environment arrive in milestone 3.</p>
      </div>
    </div>
  )
}
