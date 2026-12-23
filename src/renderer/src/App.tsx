import { useCallback, useEffect, useState, type ReactNode } from 'react'
import type { ProjectInfo } from '../../shared/types'
import { ProjectProvider } from './store'
import { Workspace } from './Workspace'
import { UpdateButton } from './UpdateButton'

export function App(): ReactNode {
  const [info, setInfo] = useState<ProjectInfo | null>(null)
  const close = useCallback(() => setInfo(null), [])
  if (!info) return <Welcome onOpen={setInfo} />
  return (
    <ProjectProvider key={info.root} info={info} onClose={close}>
      <Workspace />
    </ProjectProvider>
  )
}

function Welcome(props: { onOpen(info: ProjectInfo): void }): ReactNode {
  const [recent, setRecent] = useState<string[]>([])
  const [name, setName] = useState('')
  const [folder, setFolder] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [notProject, setNotProject] = useState<string | null>(null)

  useEffect(() => {
    void window.storyframe.recentProjects().then(setRecent)
  }, [])

  const run = async (job: () => Promise<ProjectInfo | { notProject: string } | null>): Promise<void> => {
    setBusy(true)
    setError(null)
    setNotProject(null)
    try {
      const info = await job()
      if (info && 'notProject' in info) setNotProject(info.notProject)
      else if (info) props.onOpen(info)
    } catch (e) {
      setError(e instanceof Error ? e.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <main className="welcome">
      <h1>Video Generating App</h1>
      <p className="muted">Write the scene, plan the shots, block the camera.</p>
      <div className="row">
        <UpdateButton />
      </div>
      <section className="welcome-card">
        <h2>New project</h2>
        <label htmlFor="pname">Project name</label>
        <input id="pname" value={name} placeholder="Night Shift" onChange={(e) => setName(e.target.value)} />
        <div className="row">
          <button className="btn" onClick={async () => setFolder(await window.storyframe.chooseFolder())}>
            Choose where to save…
          </button>
          <span className="muted path">{folder ?? 'No folder chosen'}</span>
        </div>
        <button
          className="btn primary"
          disabled={busy || !name.trim() || !folder}
          onClick={() => void run(() => window.storyframe.createProject(folder!, name))}
        >
          Create project
        </button>
      </section>
      <section className="welcome-card">
        <h2>Open</h2>
        <button className="btn" disabled={busy} onClick={() => void run(() => window.storyframe.openProject())}>
          Open project folder…
        </button>
        {recent.length > 0 && (
          <ul className="recent">
            {recent.map((r) => (
              <li key={r}>
                <button className="link" disabled={busy} onClick={() => void run(() => window.storyframe.openProject(r))}>
                  {r}
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>
      {notProject && (
        <section className="welcome-card notice" role="alert">
          <p>
            <strong>{notProject}</strong> isn&apos;t a Video Generating App project yet.
          </p>
          <p className="muted">Video Generating App can make it one. Files already in the folder stay as they are; it adds project.json and Draft, Scenes and Research folders.</p>
          <div className="row">
            <button className="btn primary" disabled={busy} onClick={() => void run(() => window.storyframe.initProject(notProject))}>
              Make it a project
            </button>
            <button className="btn" disabled={busy} onClick={() => setNotProject(null)}>
              Cancel
            </button>
          </div>
        </section>
      )}
      {error && <p className="error" role="alert">{error}</p>}
    </main>
  )
}
