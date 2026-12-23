import type { IDockviewPanelProps } from 'dockview-react'
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { findNode, listScenes } from '../../../shared/binder'
import { MAX_PATH, PATH_RATE, roundKey, type CamKey, type ShotCamera, type Vec3 } from '../../../shared/camera'
import { isReferenceModel } from '../../../shared/video'
import { MIN_FIGURE_PX, WALKER_HEIGHT, walkerScreenSize, type Walker } from '../../../shared/walker'
import { missingMoveWarning, shotLabel } from '../../../shared/shots'
import type { BlenderStatus } from '../../../shared/types'
import { SPEEDS, Stage, type NudgeAction } from '../preview/stage'
import { useProject } from '../store'

type SetState = { kind: 'starter' } | { kind: 'loading' } | { kind: 'blender' } | { kind: 'error'; message: string }

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e)).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')

export function ViewportPanel({ api, containerApi }: IDockviewPanelProps): ReactNode {
  const {
    root,
    meta,
    selectedId,
    shots,
    selectedShotId,
    updateShots,
    flushShots,
    setVersion,
    overlay,
    setOverlay,
    agent,
    agentSettings,
    setAgentSettings,
    addShot
  } = useProject()
  const auto = agentSettings?.cameraMode === 'auto'
  const [askError, setAskError] = useState<string | null>(null)
  const [overlayOpacity, setOverlayOpacity] = useState(0.5)
  const [max, setMax] = useState(() => api.isMaximized())
  const host = useRef<HTMLDivElement>(null)
  const stage = useRef<Stage | null>(null)
  const [blender, setBlender] = useState<BlenderStatus>({ state: 'stopped' })
  const [setState, setSetState] = useState<SetState>({ kind: 'starter' })
  const [lens, setLens] = useState(35)
  const [lookSpeed, setLookSpeed] = useState(() => Number(localStorage.getItem('storyframe.lookSpeed')) || 1)
  const [moveSpeed, setMoveSpeed] = useState(
    () => Number(localStorage.getItem('storyframe.moveSpeed')) || Number(localStorage.getItem('storyframe.camSpeed')) || 1
  )
  useEffect(() => {
    localStorage.setItem('storyframe.lookSpeed', String(lookSpeed))
    localStorage.setItem('storyframe.moveSpeed', String(moveSpeed))
    if (stage.current) {
      stage.current.lookSpeed = lookSpeed
      stage.current.moveSpeed = moveSpeed
    }
  })
  const [playing, setPlaying] = useState(false)
  const [progress, setProgress] = useState(0)
  const [render, setRender] = useState<{
    image?: string
    engine?: string
    busy?: boolean
    error?: string
  } | null>(null)
  const syncTimer = useRef<number | undefined>(undefined)
  const [glError, setGlError] = useState<string | null>(null)

  const scene = selectedId ? findNode(meta.binder, selectedId) : undefined
  const sceneId = scene?.kind === 'scene' ? scene.id : null
  const sceneNumber = sceneId ? listScenes(meta.binder).findIndex((s) => s.id === sceneId) + 1 : 0
  const shotIndex = shots?.findIndex((s) => s.id === selectedShotId) ?? -1
  const shot = shotIndex >= 0 ? shots![shotIndex] : null
  const label = shot ? shotLabel(sceneNumber, shotIndex) : null

  // A see-through first or last frame photo over the view, for lining the camera up with it.
  const [photoUrls, setPhotoUrls] = useState<Record<string, string>>({})
  const firstRef = shot ? (shot.firstFrame ?? (isReferenceModel(shot.videoModel ?? 'seedance') ? undefined : shot.refPhotos?.[0])) : undefined
  const lastRef = shot?.lastFrame
  useEffect(() => {
    if (!firstRef && !lastRef) return
    let gone = false
    void Promise.all([
      window.storyframe.photosList(root).catch(() => ({ locations: [], characters: [] })),
      sceneId ? window.storyframe.listReferences(root, sceneId).catch(() => []) : Promise.resolve([])
    ]).then(([lib, refs]) => {
      if (gone) return
      const urls: Record<string, string> = {}
      for (const g of lib.characters) for (const p of g.photos) urls[`Characters/${g.name}/${p.file}`] = p.url
      for (const g of lib.locations) for (const p of g.photos) urls[`Locations/${g.name}/${p.file}`] = p.url
      for (const p of refs) urls[`References/${p.file}`] = p.url
      setPhotoUrls(urls)
    })
    return () => {
      gone = true
    }
  }, [root, sceneId, firstRef, lastRef])
  const firstUrl = firstRef ? photoUrls[firstRef] : undefined
  const lastUrl = lastRef ? photoUrls[lastRef] : undefined
  const overlayPick = overlay && overlay === firstUrl ? 'first' : overlay && overlay === lastUrl ? 'last' : overlay ? 'ref' : 'off'
  // The stage draws the overlay matched to the 16:9 frame, cropped as the video models crop it, and sends it to the phone.
  useEffect(() => {
    stage.current?.setOverlay(overlay, overlayOpacity)
  }, [overlay, overlayOpacity])

  // Expand / collapse with Esc.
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

  // The three.js stage lives as long as the panel.
  useEffect(() => {
    if (!host.current) return
    let s: Stage
    try {
      s = new Stage(host.current)
    } catch (e) {
      // No WebGL (an old or disabled graphics driver): keep the rest of the app working.
      setGlError(errText(e))
      return
    }
    s.onUserMove = () => setProgress(0)
    stage.current = s
    s.onSpeedKey = (kind, v) => (kind === 'look' ? setLookSpeed(v) : setMoveSpeed(v))
    return () => {
      s.dispose()
      stage.current = null
    }
  }, [])

  // Blender status.
  useEffect(() => {
    void window.storyframe.blenderStatus().then(setBlender)
    return window.storyframe.onBlenderStatus(setBlender)
  }, [])
  const blenderFound = blender.state !== 'missing'

  // Load the scene's set from Blender, or show the starter set without it.
  useEffect(() => {
    if (!sceneId) return
    let cancelled = false
    void (async () => {
      const status = await window.storyframe.blenderStatus()
      if (cancelled) return
      if (status.state === 'missing') {
        stage.current?.useStarterSet()
        setSetState({ kind: 'starter' })
        return
      }
      setSetState({ kind: 'loading' })
      try {
        const glb = await window.storyframe.loadSet(root, sceneId)
        if (cancelled) return
        if (glb) {
          await stage.current?.loadGlb(glb)
          setSetState({ kind: 'blender' })
        } else {
          stage.current?.useStarterSet()
          setSetState({ kind: 'starter' })
        }
      } catch (e) {
        if (cancelled) return
        stage.current?.useStarterSet()
        setSetState({ kind: 'error', message: errText(e) })
      }
    })()
    return () => {
      cancelled = true
    }
  }, [root, sceneId, blenderFound, setVersion])

  // Jump to the selected shot's start key.
  useEffect(() => {
    const s = stage.current
    if (!s || !shot) return
    if (!shot.camera) {
      // No camera yet: start from the shot's own lens.
      s.setLens(shot.lens)
      setLens(shot.lens)
      return
    }
    s.setKey(shot.camera.start)
    setLens(s.getLens())
    setProgress(0)
    // Only when another shot is picked, not on every edit of this one.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedShotId, sceneId])

  const scheduleSync = useCallback(() => {
    if (!sceneId) return
    window.clearTimeout(syncTimer.current)
    syncTimer.current = window.setTimeout(async () => {
      try {
        await flushShots()
        await window.storyframe.syncCameras(root, sceneId)
      } catch (e) {
        setSetState({
          kind: 'error',
          message: `Could not update the Blender cameras: ${errText(e)}`
        })
      }
    }, 800)
  }, [root, sceneId, flushShots])
  useEffect(() => () => window.clearTimeout(syncTimer.current), [])

  const setCamera = (fn: (c: ShotCamera | undefined, key: CamKey) => ShotCamera | undefined): void => {
    const s = stage.current
    if (!s || !sceneId) return
    // No shot picked: make one, so the view is never lost.
    const id = shot?.id ?? addShot({ description: 'New shot' })
    if (!id) return
    const key = roundKey(s.getKey())
    updateShots((list) =>
      list.map((x) => {
        if (x.id !== id) return x
        const camera = fn(x.camera, key)
        const next = { ...x }
        if (camera) {
          // Setting a key by hand replaces a recorded move with an eased start-to-end move.
          const { path: _recorded, ...keys } = camera
          next.camera = keys
          next.lens = camera.start.lens // the shot list shows the start key's lens
        } else delete next.camera
        return next
      })
    )
    scheduleSync()
  }

  // Recording a move by hand: 3-2-1, then the view is sampled PATH_RATE times a second until Stop.
  const [countdown, setCountdown] = useState<number | null>(null)
  const [recording, setRecording] = useState<{ t0: number; seconds: number } | null>(null)
  const samples = useRef<CamKey[]>([])
  const recShot = useRef<string | null>(null)
  const recTimer = useRef<number | undefined>(undefined)
  const stopRecording = (save: boolean): void => {
    window.clearInterval(recTimer.current)
    recTimer.current = undefined
    setCountdown(null)
    setRecording(null)
    const path = samples.current
    samples.current = []
    const id = recShot.current
    recShot.current = null
    if (!save || !id || path.length < 2) return
    const seconds = Math.max(0.1, Math.round(((path.length - 1) / PATH_RATE) * 10) / 10)
    updateShots((list) =>
      list.map((x) =>
        x.id === id
          ? {
              ...x,
              camera: { start: path[0], end: path[path.length - 1], path },
              length: seconds,
              lens: path[0].lens,
              move: x.move === 'Static' ? 'Handheld' : x.move
            }
          : x
      )
    )
    scheduleSync()
  }
  const startRecording = (): void => {
    if (!sceneId || countdown !== null || recording) return
    // No shot picked: record into a new one.
    const id = shot?.id ?? addShot({ description: 'Recorded move', move: 'Handheld' })
    if (!id) return
    recShot.current = id
    stage.current?.stopMove()
    host.current?.querySelector('canvas')?.focus()
    let n = 3
    setCountdown(n)
    recTimer.current = window.setInterval(() => {
      n -= 1
      if (n > 0) return setCountdown(n)
      window.clearInterval(recTimer.current)
      setCountdown(null)
      const t0 = performance.now()
      samples.current = []
      setRecording({ t0, seconds: 0 })
      host.current?.querySelector('canvas')?.focus()
      recTimer.current = window.setInterval(() => {
        const s = stage.current
        if (!s) return
        samples.current.push(roundKey(s.getKey()))
        const seconds = (performance.now() - t0) / 1000
        setRecording({ t0, seconds })
        if (samples.current.length >= MAX_PATH) stopRecording(true)
      }, 1000 / PATH_RATE)
    }, 1000)
  }
  useEffect(() => () => window.clearInterval(recTimer.current), [])
  // Space or Enter stops a recording and keeps it; Esc throws it away.
  useEffect(() => {
    if (countdown === null && !recording) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') stopRecording(false)
      else if (recording && (e.key === ' ' || e.key === 'Enter')) {
        e.preventDefault()
        stopRecording(true)
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  })

  // Phone camera: the phone's page sends its pose and buttons here; this sends it the recording state.
  const [phone, setPhone] = useState<{ url: string; qr: string; others: string[] } | null>(null)
  const [phoneBusy, setPhoneBusy] = useState(false)
  const [phoneError, setPhoneError] = useState<string | null>(null)
  const [phoneConnected, setPhoneConnected] = useState(false)
  const [phoneOpen, setPhoneOpen] = useState(false)
  // The phone shows what the preview shows, unless it asks not to.
  const [phoneView, setPhoneView] = useState(true)
  useEffect(() => {
    const s = stage.current
    if (!s) return
    s.frameSink = phoneConnected && phoneView ? (jpeg) => window.storyframe.phoneSend({ type: 'frame', jpeg }) : null
    return () => {
      s.frameSink = null
    }
  }, [phoneConnected, phoneView])
  const phoneHandlers = useRef({ startRecording, stopRecording })
  phoneHandlers.current = { startRecording, stopRecording }
  useEffect(() => {
    const offMsg = window.storyframe.onPhoneMessage((m) => {
      const s = stage.current
      const nums = (v: unknown, n: number): number[] | undefined =>
        Array.isArray(v) && v.length === n && v.every((x) => typeof x === 'number' && Number.isFinite(x)) ? (v as number[]) : undefined
      if (m.type === 'orient' || m.type === 'xr') {
        const q = nums(m.q, 4)
        if (q && s) s.phonePose(q, m.type === 'xr' ? nums(m.pos, 3) : undefined)
      } else if (m.type === 'stick') {
        const v = nums([m.x, m.y, m.z], 3)
        if (v && s) s.phoneStick(v[0], v[1], v[2])
      } else if (m.type === 'look') {
        const v = nums([m.x, m.y], 2)
        if (v && s) s.phoneLook(v[0], v[1])
      } else if (m.type === 'speed') {
        if (typeof m.look === 'number' && SPEEDS.includes(m.look)) setLookSpeed(m.look)
        if (typeof m.move === 'number' && SPEEDS.includes(m.move)) setMoveSpeed(m.move)
      } else if (m.type === 'view') setPhoneView(m.on !== false)
      else if (m.type === 'recenter') s?.phoneRecenter()
      else if (m.type === 'record') phoneHandlers.current.startRecording()
      else if (m.type === 'stop') phoneHandlers.current.stopRecording(true)
      else if (m.type === 'cancel') phoneHandlers.current.stopRecording(false)
    })
    const offStatus = window.storyframe.onPhoneStatus((c) => {
      setPhoneConnected(c)
      if (!c) {
        stage.current?.phoneStick(0, 0, 0)
        stage.current?.phoneLook(0, 0)
      }
    })
    return () => {
      offMsg()
      offStatus()
    }
  }, [])
  // Keep the phone's screen in step: countdown, recording time, which shot.
  const recSecs = recording ? Math.floor(recording.seconds * 2) / 2 : null
  useEffect(() => {
    if (!phoneConnected) return
    window.storyframe.phoneSend({
      type: 'state',
      countdown,
      recording: recSecs,
      shot: label,
      scene: !!sceneId,
      look: lookSpeed,
      move: moveSpeed,
      speeds: SPEEDS
    })
  }, [phoneConnected, countdown, recSecs, label, sceneId, lookSpeed, moveSpeed])
  const startPhone = async (): Promise<void> => {
    setPhoneOpen(true)
    // The QR code needs room: give the preview the whole window (Esc or Collapse brings the layout back).
    if (!api.isMaximized()) api.maximize()
    if (phone) return
    setPhoneBusy(true)
    setPhoneError(null)
    try {
      setPhone(await window.storyframe.phoneStart())
    } catch (e) {
      setPhoneError(errText(e))
    } finally {
      setPhoneBusy(false)
    }
  }
  const stopPhone = async (): Promise<void> => {
    setPhoneOpen(false)
    setPhone(null)
    setPhoneConnected(false)
    stage.current?.phoneStick(0, 0, 0)
    await window.storyframe.phoneStop()
  }
  useEffect(() => () => void window.storyframe.phoneStop(), [])

  const play = (): void => {
    const s = stage.current
    if (!s || !shot?.camera) return
    if (playing) {
      s.stopMove()
      return
    }
    if (!shot.camera.end && !shot.walker) {
      s.setKey(shot.camera.start)
      setLens(s.getLens())
      return
    }
    setPlaying(true)
    s.playMove(shot.camera, shot.length, setProgress, () => setPlaying(false))
  }

  // The walking figure: placed on the set under the view's centre, kept in the shot (Blender coordinates).
  const setWalker = (fn: (w: Walker | undefined, here: Vec3) => Walker | undefined): void => {
    const s = stage.current
    if (!s || !shot) return
    const here = s.groundBelowTarget()
    updateShots((list) =>
      list.map((x) => {
        if (x.id !== shot.id) return x
        const w = fn(x.walker, here)
        const next = { ...x }
        if (w) next.walker = w
        else delete next.walker
        return next
      })
    )
  }
  useEffect(() => {
    stage.current?.setWalker(shot?.walker ?? null)
  }, [shot?.walker])

  const renderInBlender = async (): Promise<void> => {
    const s = stage.current
    if (!s || !sceneId) return
    setRender({ busy: true })
    try {
      const r = await window.storyframe.renderFrame(root, sceneId, roundKey(s.getKey()))
      setRender(r)
    } catch (e) {
      setRender({ error: errText(e) })
    }
  }

  const statusText =
    blender.state === 'missing'
      ? 'Blender not found: showing the starter set'
      : setState.kind === 'loading'
        ? blender.state === 'starting'
          ? 'Starting Blender…'
          : 'Loading the set from Blender…'
        : setState.kind === 'error'
          ? setState.message
          : setState.kind === 'blender'
            ? `Blender ${blender.version ?? ''} · set.blend`
            : 'Starter set'

  const cam = shot?.camera
  // The move plays (and can be scrubbed) when the camera moves or a figure walks.
  const animated = !!cam && (!!cam.end || !!shot?.walker)
  // How tall the figure gets in a 1080p frame at its smallest: AI video loses legs under about MIN_FIGURE_PX.
  const figureSize = shot?.walker && cam ? walkerScreenSize(shot.walker, cam) : null
  const figurePx = figureSize ? Math.round(figureSize.min * 1080) : null

  // On-screen camera buttons: hold to keep moving.
  const nudgeTimer = useRef<number | undefined>(undefined)
  const stopNudge = (): void => window.clearInterval(nudgeTimer.current)
  const startNudge = (a: NudgeAction): void => {
    stopNudge()
    stage.current?.nudge(a)
    nudgeTimer.current = window.setInterval(() => stage.current?.nudge(a), 40)
  }
  useEffect(() => stopNudge, [])
  const nb = (a: NudgeAction, label: string, title: string, cls: string): ReactNode => (
    <button
      className={`pad-btn ${cls}`}
      title={title}
      aria-label={title}
      onPointerDown={() => startNudge(a)}
      onPointerUp={stopNudge}
      onPointerLeave={stopNudge}
      onPointerCancel={stopNudge}
    >
      {label}
    </button>
  )

  const setMode = async (mode: 'manual' | 'auto'): Promise<void> => {
    setAskError(null)
    try {
      setAgentSettings(await window.storyframe.agentUpdateSettings({ cameraMode: mode }))
    } catch (e) {
      setAskError(errText(e))
    }
  }
  const askAgent = async (): Promise<void> => {
    if (!sceneId) return
    setAskError(null)
    const what = label
      ? `Frame shot ${label} ("${shot?.description ?? ''}"): read the scene and the set, then use set_shot_camera to give it a start key, and an end key if the shot type or move calls for one. Check it with render_preview.`
      : 'Frame every shot in this scene that has no camera yet: read the scene and the set, then use set_shot_camera for each, with an end key where the move calls for one. Check them with render_preview.'
    try {
      await window.storyframe.agentSend(root, what)
    } catch (e) {
      setAskError(errText(e))
    }
  }

  return (
    <div className="panel viewport">
      <div className="toolbar">
        <span className={`muted vp-status ${setState.kind === 'error' ? 'error' : ''}`} title={statusText}>
          {statusText}
        </span>
        <span className="spacer" />
        <span className="seg" role="group" aria-label="Who drives the camera">
          <button className={`seg-btn ${!auto ? 'on' : ''}`} aria-pressed={!auto} title="Record camera moves yourself" onClick={() => void setMode('manual')}>
            Manual
          </button>
          <button className={`seg-btn ${auto ? 'on' : ''}`} aria-pressed={auto} title="Ask the agent to frame the shots" onClick={() => void setMode('auto')}>
            Auto
          </button>
        </span>
        <button
          className={`btn small ${phoneConnected ? 'phone-on' : ''}`}
          title={phoneConnected ? 'Your phone is driving the camera' : 'Hold your phone up like a camera and move it to film the scene'}
          onClick={() => (phoneOpen ? setPhoneOpen(false) : void startPhone())}
        >
          📱 Phone{phoneConnected ? ' ●' : ''}
        </button>
        {blender.state === 'missing' && (
          <button
            className="btn small"
            onClick={() => void window.storyframe.blenderChoose().then(setBlender, (e) => setSetState({ kind: 'error', message: errText(e) }))}
          >
            Find Blender…
          </button>
        )}
        <button className="btn small" onClick={() => (max ? api.exitMaximized() : api.maximize())}>
          {max ? 'Collapse (Esc)' : 'Expand'}
        </button>
        <button className="btn small" onClick={() => void containerApi.addPopoutGroup(api.group)}>
          Pop out
        </button>
        <label
          className="small overlay-pick"
          title="Show the shot's first or last frame photo over the view, to line the camera up with it. The phone shows it too."
        >
          Photo
          <select
            className="small"
            value={overlayPick}
            aria-label="Photo overlay"
            disabled={!firstUrl && !lastUrl && !overlay}
            onChange={(e) => setOverlay((e.target.value === 'first' ? firstUrl : e.target.value === 'last' ? lastUrl : null) ?? null)}
          >
            <option value="off">Off</option>
            {overlayPick === 'ref' && (
              <option value="ref" disabled>
                Reference picture
              </option>
            )}
            <option value="first" disabled={!firstUrl}>
              First frame
            </option>
            <option value="last" disabled={!lastUrl}>
              Last frame
            </option>
          </select>
        </label>
      </div>
      <div className="stage" ref={host} aria-label="3D preview">
        {glError && (
          <p className="stage-note error">
            The 3D preview could not start, because this computer&apos;s graphics driver did not give it WebGL. Updating the graphics driver usually fixes this.
          </p>
        )}
        {!glError && !sceneId && <p className="stage-note">Pick a scene to block its shots.</p>}
        {phoneOpen && (
          <div className="phone-box" role="dialog" aria-label="Phone camera">
            <div className="phone-head">
              <strong>Phone camera</strong>
              <span className={`phone-dot ${phoneConnected ? 'on' : ''}`} />
              <span className="small muted">{phoneConnected ? 'Connected' : phone ? 'Waiting for your phone' : phoneBusy ? 'Starting…' : ''}</span>
              <span className="spacer" />
              <button className="btn small" onClick={() => setPhoneOpen(false)} title="Hide this box; the phone stays connected">
                Hide
              </button>
              <button className="btn small" onClick={() => void stopPhone()} title="Disconnect the phone and close its page">
                Turn off
              </button>
            </div>
            {phoneError && <p className="error small">{phoneError}</p>}
            {phone && (
              <div className="phone-body">
                <img src={phone.qr} alt="QR code for the phone page" className="phone-qr" />
                <ol className="small">
                  <li>Put the phone on the same Wi-Fi as this computer, and scan the code with its camera.</li>
                  <li>
                    The phone warns that the page is not private: this computer made its own certificate. Tap <em>Advanced</em> then <em>Proceed</em> (Android)
                    or <em>Show Details</em> then <em>visit this website</em> (iPhone).
                  </li>
                  <li>
                    Tap Start and allow motion. Hold the phone up like a camera: turning it turns the camera. The phone shows this view. Turn it sideways for
                    two thumb sticks: look on the left, move on the right.
                  </li>
                  <li>Record and Stop on the phone record the move, with the same 3-2-1.</li>
                </ol>
                <p className="small muted">
                  If the phone cannot open the page, Windows may have blocked it: allow Video Generating App on private networks when Windows asks.
                </p>
                <p className="small mono phone-url">{phone.url}</p>
                {phone.others.length > 0 && <p className="small muted">Other addresses of this computer: {phone.others.join(', ')}</p>}
              </div>
            )}
          </div>
        )}
        {countdown !== null && (
          <div className="countdown" aria-live="assertive">
            <span key={countdown}>{countdown}</span>
            <small>Get ready to move the camera · Esc cancels</small>
          </div>
        )}
        {recording && (
          <div className="rec-bar">
            <span className="rec-dot" /> REC {recording.seconds.toFixed(1)}s
            <button className="btn small" onClick={() => stopRecording(true)}>
              ■ Stop
            </button>
            <small>Space stops · Esc discards</small>
          </div>
        )}
        {!glError && sceneId && !render && (
          <div className="cam-pads">
            <div className="cam-pad look" title="Turn the camera where it stands. Keys: the arrow keys; , and . change the look speed (click the view first)">
              <span className="pad-name">Look ←↑↓→</span>
              {nb('lookUp', '▲', 'Tilt up (↑)', 'up')}
              {nb('lookLeft', '◀', 'Pan left (←)', 'left')}
              {nb('lookRight', '▶', 'Pan right (→)', 'right')}
              {nb('lookDown', '▼', 'Tilt down (↓)', 'down')}
            </div>
            <div
              className="cam-pad"
              title="Move the camera. Keys: W S forward and back, A D left and right, E Q up and down; Shift goes faster, [ and ] change the move speed (click the view first)"
            >
              <span className="pad-name">Move WASD QE</span>
              {nb('forward', 'W', 'Forward (W)', 'up')}
              {nb('left', 'A', 'Left (A)', 'left')}
              {nb('back', 'S', 'Back (S)', 'mid')}
              {nb('right', 'D', 'Right (D)', 'right')}
              {nb('up', 'E', 'Up (E)', 'zin')}
              {nb('down', 'Q', 'Down (Q)', 'zout')}
            </div>
          </div>
        )}
        {overlay && (
          <>
            <div className="overlay-bar">
              <span className="small">{overlayPick === 'first' ? 'First frame' : overlayPick === 'last' ? 'Last frame' : 'Reference'} overlay</span>
              <input
                type="range"
                min={0.1}
                max={0.9}
                step={0.05}
                value={overlayOpacity}
                onChange={(e) => setOverlayOpacity(Number(e.target.value))}
                aria-label="Overlay opacity"
              />
              <button className="btn small" onClick={() => setOverlay(null)}>
                Hide
              </button>
            </div>
          </>
        )}
        {render && (
          <div className="render-view">
            {render.busy && <p>Rendering in Blender…</p>}
            {render.error && <p className="error">{render.error}</p>}
            {render.image && <img src={render.image} alt="Frame rendered in Blender" />}
            <div className="render-bar">
              <span className="muted small">{render.engine ? `Rendered with ${render.engine.replace('BLENDER_', '').replace('_NEXT', '')}` : ''}</span>
              <button className="btn small" onClick={() => setRender(null)}>
                Close
              </button>
            </div>
          </div>
        )}
      </div>
      <div className="cam-bar">
        <span className="shot-chip" title={shot ? shot.description : 'Pick a shot in the shot list'}>
          {label ?? 'No shot picked'}
        </span>
        <label className="lens" title="The camera's focal length. Lower is wider, higher is tighter">
          <span className="muted small">Lens</span>
          <input
            type="range"
            min={12}
            max={200}
            step={1}
            value={lens}
            onChange={(e) => {
              const v = Number(e.target.value)
              setLens(v)
              stage.current?.setLens(v)
            }}
          />
          <span className="small mono">{lens}mm</span>
        </label>
        <label className="lens" title="How fast the Look controls and keys go. Keys: , slower, . faster (click the view first)">
          <span className="muted small">Look</span>
          <input
            type="range"
            min={0}
            max={SPEEDS.length - 1}
            step={1}
            value={SPEEDS.indexOf(lookSpeed) >= 0 ? SPEEDS.indexOf(lookSpeed) : SPEEDS.indexOf(1)}
            onChange={(e) => setLookSpeed(SPEEDS[Number(e.target.value)])}
            aria-label="Look speed"
            className="speed"
          />
          <span className="small mono">{lookSpeed}×</span>
        </label>
        <label className="lens" title="How fast the Move controls and keys go. Keys: [ slower, ] faster (click the view first)">
          <span className="muted small">Move</span>
          <input
            type="range"
            min={0}
            max={SPEEDS.length - 1}
            step={1}
            value={SPEEDS.indexOf(moveSpeed) >= 0 ? SPEEDS.indexOf(moveSpeed) : SPEEDS.indexOf(1)}
            onChange={(e) => setMoveSpeed(SPEEDS[Number(e.target.value)])}
            aria-label="Move speed"
            className="speed"
          />
          <span className="small mono">{moveSpeed}×</span>
        </label>
        <span className="spacer" />
        {auto ? (
          <button className="btn small primary" disabled={!sceneId || agent.busy} onClick={() => void askAgent()} title="Ask the agent to set the camera">
            {agent.busy ? 'Agent is working…' : label ? `Agent: frame ${label}` : 'Agent: frame all shots'}
          </button>
        ) : (
          <>
            <button
              className="btn small rec-btn"
              disabled={!sceneId || countdown !== null || !!recording}
              title={
                shot ? 'Count down 3-2-1, then record the camera as you move it (mouse, W A S D or the buttons) until you press Stop' : 'Pick a shot first'
              }
              onClick={startRecording}
            >
              ● Record move
            </button>
            <button
              className="btn small"
              disabled={!sceneId}
              title={shot ? "Save this view as the shot's start" : 'No shot is picked: makes a new shot starting from this view'}
              onClick={() => setCamera((c, k) => ({ ...c, start: k }))}
            >
              Set start
            </button>
            <button
              className={`btn small ${shot && missingMoveWarning(shot) ? 'warn' : ''}`}
              disabled={!cam}
              title={
                shot && missingMoveWarning(shot)
                  ? `Save this view as where the move ends. ${missingMoveWarning(shot)}`
                  : 'Save this view as where the move ends'
              }
              onClick={() => setCamera((c, k) => (c ? { ...c, end: k } : c))}
            >
              {shot && missingMoveWarning(shot) ? `⚠ Set end (${shot.move.toLowerCase()} needs one)` : 'Set end'}
            </button>
            {cam?.end && (
              <button className="btn small" title="Make it a locked-off shot" onClick={() => setCamera((c) => (c ? { start: c.start } : c))}>
                Clear end
              </button>
            )}
          </>
        )}
        {shot && (
          <span className="figure-tools" title="A walking stand-in for the character. LTX follows its pose, so a small person still walks properly">
            <span className="muted small">Figure</span>
            <button
              className="btn small"
              title="Stand the walking figure on the set under the centre of the view, where it starts"
              onClick={() => setWalker((w, here) => ({ from: here, to: w?.to ?? here, height: w?.height ?? WALKER_HEIGHT }))}
            >
              {shot.walker ? 'Start here' : 'Add here'}
            </button>
            {shot.walker && (
              <>
                <button
                  className="btn small"
                  title="Where the figure has walked to by the end of the shot (the centre of the view)"
                  onClick={() => setWalker((w, here) => (w ? { ...w, to: here } : w))}
                >
                  End here
                </button>
                <label className="lens" title="The figure's height in metres; match it to the set's scale">
                  <input
                    className="secs"
                    type="number"
                    min={0.1}
                    max={1000}
                    step={0.05}
                    value={shot.walker.height}
                    aria-label="Figure height in metres"
                    onChange={(e) => {
                      const v = Math.min(1000, Math.max(0.1, Number(e.target.value) || WALKER_HEIGHT))
                      setWalker((w) => (w ? { ...w, height: Math.round(v * 100) / 100 } : w))
                    }}
                  />
                  <span className="small">m</span>
                </label>
                <button className="btn small" title="Take the walking figure out of this shot" onClick={() => setWalker(() => undefined)}>
                  Remove
                </button>
                {cam && (
                  <span
                    className={`small ${figurePx === null || figurePx < MIN_FIGURE_PX ? 'error' : 'muted'}`}
                    title={`How tall the figure is at its smallest in a 1080p frame. AI video needs about ${MIN_FIGURE_PX} px to keep legs apart`}
                  >
                    {figurePx === null ? '⚠ out of view' : figurePx < MIN_FIGURE_PX ? `⚠ ${figurePx} px tall, too small` : `${figurePx} px tall`}
                  </span>
                )}
              </>
            )}
          </span>
        )}
        {animated && shot && (
          <label className="lens" title="How long the move takes. Shorter is faster; a recorded move is replayed faster or slower to fit">
            <span className="muted small">Length</span>
            <input
              className="secs"
              type="number"
              min={0.1}
              max={600}
              step={0.1}
              value={shot.length}
              onChange={(e) => {
                const v = Math.min(600, Math.max(0.1, Number(e.target.value) || shot.length))
                updateShots((list) => list.map((x) => (x.id === shot.id ? { ...x, length: Math.round(v * 10) / 10 } : x)))
                scheduleSync()
              }}
              aria-label="Move length in seconds"
            />
            <span className="small">s</span>
          </label>
        )}
        <button className="btn small" disabled={!cam} onClick={play} title={cam?.end ? 'Play the move' : 'Go to the start'}>
          {playing ? '■ Stop' : animated ? `▶ Play ${shot!.length}s` : 'Go to start'}
        </button>
        {animated && (
          <input
            className="scrub"
            type="range"
            min={0}
            max={1}
            step={0.01}
            value={progress}
            aria-label="Scrub the move"
            onChange={(e) => {
              const t = Number(e.target.value)
              setProgress(t)
              stage.current?.scrub(cam, t)
            }}
          />
        )}
        <button
          className="btn small primary"
          disabled={!sceneId || !blenderFound || render?.busy}
          onClick={() => void renderInBlender()}
          title="Render this view in Blender to check the look"
        >
          Render in Blender
        </button>
      </div>
      {askError && <p className="error small pad">{askError}</p>}
    </div>
  )
}
