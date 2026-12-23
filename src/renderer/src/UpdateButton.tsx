import { useEffect, useState, type ReactNode } from 'react'
import type { AppUpdateStatus } from '../../shared/types'

const clean = (e: unknown): string => (e instanceof Error ? e.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : String(e))

/**
 * Update app: checks the code folder's branch for a newer version when it appears, and on a press
 * downloads it, builds it and restarts Video Generating App. `wait` holds the update while a save is running.
 */
export function UpdateButton(props: { wait?: boolean }): ReactNode {
  const [status, setStatus] = useState<AppUpdateStatus | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [note, setNote] = useState<{ text: string; error?: boolean } | null>(null)

  useEffect(() => {
    void window.storyframe.appUpdateStatus().then(setStatus)
    return window.storyframe.onAppUpdateProgress((p) => setBusy(p.text))
  }, [])

  const press = async (): Promise<void> => {
    setNote(null)
    try {
      setBusy('Checking for updates…')
      const s = await window.storyframe.appUpdateStatus()
      setStatus(s)
      if (s.state !== 'available') {
        setNote({ text: s.text, error: s.state === 'error' || s.state === 'unavailable' })
        return
      }
      if (!(await window.storyframe.appUpdate())) setNote({ text: 'Video Generating App is up to date.' })
      else setBusy('Restarting Video Generating App…')
    } catch (e) {
      setNote({ text: `Update failed: ${clean(e)}`, error: true })
      setBusy(null)
      return
    }
    setBusy((b) => (b === 'Restarting Video Generating App…' ? b : null))
  }

  const available = status?.state === 'available'
  const label = busy ?? (available ? `Update app (${status.behind} new)` : 'Update app')
  const title = available
    ? `Download the newest version of Video Generating App, build it and restart. ${status.text}`
    : 'Check for a newer version of Video Generating App and install it. The app restarts when it is done.'
  return (
    <span className="update">
      <button className={`btn${available ? ' primary' : ''}`} title={title} disabled={!!busy || props.wait} onClick={() => void press()}>
        {label}
      </button>
      {note && (
        <span className={`small ${note.error ? 'error' : 'muted'}`} role={note.error ? 'alert' : 'status'} title={note.text}>
          {note.text}
        </span>
      )}
    </span>
  )
}
