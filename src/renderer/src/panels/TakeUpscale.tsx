import { useEffect, useState, type ReactNode } from 'react'
import type { Take, UpscaleEngine, UpscaleProgress, UpscaleSettingsView } from '../../../shared/types'

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e)).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')

const ENGINE_LABEL: Record<UpscaleEngine, string> = {
  seedvr2: 'SeedVR2 (best for live action, about 3 min of GPU per second of video)',
  realesrgan: 'Real-ESRGAN (quicker, about 30 s per second of video)'
}

/** A take's "Upscale to 4K" button, its progress, and its 4K copy once made. */
export function TakeUpscale({ root, sceneId, take, onTakes }: { root: string; sceneId: string; take: Take; onTakes: (takes: Take[]) => void }): ReactNode {
  const [status, setStatus] = useState<UpscaleProgress | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [playing, setPlaying] = useState(false)
  const [setup, setSetup] = useState<UpscaleSettingsView | null>(null)
  const [podId, setPodId] = useState('')
  const [password, setPassword] = useState('')

  useEffect(
    () =>
      window.storyframe.onUpscaleProgress((p) => {
        if (p.sceneId !== sceneId || p.key !== take.file) return
        setStatus(p.text ? p : null)
        if (p.text) setBusy(true)
      }),
    [sceneId, take.file]
  )

  const openSetup = async (): Promise<void> => {
    const s = await window.storyframe.upscaleSettings()
    setPodId(s.podId)
    setPassword('')
    setSetup(s)
  }

  const saveSetup = async (engine?: UpscaleEngine): Promise<void> => {
    try {
      const s = await window.storyframe.upscaleUpdateSettings({ podId, ...(password ? { token: password } : {}), ...(engine ? { engine } : {}) })
      setSetup(s)
      setPassword('')
      setError(null)
    } catch (e) {
      setError(errText(e))
    }
  }

  const start = async (): Promise<void> => {
    setError(null)
    const s = await window.storyframe.upscaleSettings()
    if (!s.hasRunpodKey && (!s.podId || !s.hasToken)) {
      setError('Add your RunPod API key in Video settings (or the pod id and server password below) first.')
      void openSetup()
      return
    }
    setBusy(true)
    setStatus({ sceneId, key: take.file, text: 'Locating the upscale server' })
    try {
      onTakes(await window.storyframe.upscaleTake(root, sceneId, take.file))
    } catch (e) {
      const msg = errText(e)
      if (msg !== 'Cancelled') setError(msg)
      // A failed face fix still leaves the 4K copy saved.
      void window.storyframe
        .listTakes(root, sceneId)
        .then(onTakes)
        .catch(() => undefined)
    } finally {
      setBusy(false)
      setStatus(null)
    }
  }

  return (
    <div className="take-upscale">
      {take.upscaled ? (
        <div className="row">
          <button className="link small" title="Play the 4K copy" onClick={() => setPlaying(!playing)}>
            {playing ? '▾' : '▸'} 4K copy
          </button>
          <button
            className="btn small"
            title="Show the 4K copy in its folder"
            onClick={() => void window.storyframe.revealTake(root, sceneId, take.file, true)}
          >
            Show 4K file
          </button>
        </div>
      ) : busy ? (
        <div className="row">
          <span className="small">{status?.text ?? 'Upscaling…'}</span>
          <span className="spacer" />
          <button className="btn small" title="Stop upscaling this take" onClick={() => void window.storyframe.upscaleCancel(take.file)}>
            Cancel
          </button>
        </div>
      ) : (
        <div className="row">
          <button
            className="btn small"
            title="Makes a 3840×2160 copy of this take on your RunPod GPU and saves it next to the take as _4k.mp4. Starts the GPU if it is stopped, and stops it again when done. With Fix faces ticked in Settings, small faces are then redrawn at 4K size."
            onClick={() => void start()}
          >
            Upscale to 4K
          </button>
          <button className="link small" title="4K upscale settings: RunPod pod and engine" onClick={() => (setup ? setSetup(null) : void openSetup())}>
            {setup ? 'Close settings' : 'Settings'}
          </button>
        </div>
      )}
      {busy && status?.fraction !== undefined && <progress className="take-progress" max={1} value={status.fraction} />}
      {playing && take.upscaledUrl && <video className="take-video" src={take.upscaledUrl} controls autoPlay loop muted />}
      {error && <p className="error small">{error}</p>}
      {setup && !busy && !take.upscaled && (
        <div className="upscale-setup">
          {setup.fromTrayApp && <p className="muted small">Using the pod and password from the Upscale4K app on this computer.</p>}
          {!setup.hasRunpodKey && <p className="muted small">Add your RunPod API key in Video settings so Story Creator can start and stop the GPU.</p>}
          <label className="small">
            RunPod pod id
            <input
              value={podId}
              title="Your Upscale4K pod's id, shown on its page on runpod.io"
              placeholder="e.g. 55jcqtu8tl1cej"
              onChange={(e) => setPodId(e.target.value)}
            />
          </label>
          <label className="small">
            Server password {setup.hasToken && <span className="muted">(saved)</span>}
            <input
              type="password"
              title="The UPSCALE4K_TOKEN password set on the pod"
              value={password}
              placeholder={setup.hasToken ? 'Leave empty to keep it' : 'UPSCALE4K_TOKEN'}
              onChange={(e) => setPassword(e.target.value)}
            />
          </label>
          <label className="small">
            Engine
            <select
              value={setup.engine}
              title="SeedVR2 adds the most real detail but is slower; Real-ESRGAN is faster and sharpens what is there"
              onChange={(e) => void saveSetup(e.target.value as UpscaleEngine)}
            >
              {(Object.keys(ENGINE_LABEL) as UpscaleEngine[]).map((k) => (
                <option key={k} value={k}>
                  {ENGINE_LABEL[k]}
                </option>
              ))}
            </select>
          </label>
          <label className="small row">
            <input
              type="checkbox"
              checked={setup.fixFaces}
              disabled={!setup.hasRunpodKey}
              title="After the upscale, redraws small, smeared faces at 4K size from the clip's own close view of the person (or the shot's character photos). Rents a second GPU for about 10 minutes and deletes it when done. Needs your RunPod API key."
              onChange={(e) => void window.storyframe.upscaleUpdateSettings({ fixFaces: e.target.checked }).then(setSetup)}
            />
            Fix faces
          </label>
          <div className="row">
            <button className="btn small primary" title="Save the pod id and password" onClick={() => void saveSetup()}>
              Save
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
