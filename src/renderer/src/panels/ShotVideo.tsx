import { useEffect, useState, type ReactNode } from 'react'
import { missingMoveWarning, type Shot } from '../../../shared/shots'
import { figureSizeWarning } from '../../../shared/walker'
import type { PhotoLibrary, Take, VideoProgress, VideoSettingsView } from '../../../shared/types'
import {
  GUIDE_FOLLOW,
  GUIDE_FOLLOW_INFO,
  LTX_SIZES,
  LTX_SIZE_PX,
  SEEDANCE_TIERS,
  SEEDANCE_TIER_NAME,
  VIDEO_MODELS,
  VIDEO_MODEL_INFO,
  WAN_DEFAULT_RESOLUTION,
  WAN_PRICE,
  WAN_RESOLUTIONS,
  clipSeconds,
  estimateCost,
  money,
  shotPhotos,
  starterPrompt,
  withoutGuide,
  type GuideFollow,
  type LtxSize,
  type SeedanceService,
  type SeedanceTier,
  type WanResolution,
  type VideoModel
} from '../../../shared/video'

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e)).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')

interface Props {
  root: string
  sceneId: string
  shot: Shot
  edit: (patch: Partial<Shot>) => void
  flush: () => Promise<void>
  /** Called with the new take once the clip is filed. */
  onTake: (take: Take) => void
  /** Another render or export is running for this scene. */
  busy: boolean
}

/** The shot's AI video: prompt, model, reference photos and the Generate button. */
export function ShotVideo({ root, sceneId, shot, edit, flush, onTake, busy }: Props): ReactNode {
  const [lib, setLib] = useState<PhotoLibrary | null>(null)
  const [sceneRefs, setSceneRefs] = useState<{ file: string; url: string }[]>([])
  const [settings, setSettings] = useState<VideoSettingsView | null>(null)
  const [showSettings, setShowSettings] = useState(false)
  const [progress, setProgress] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState<string | null>(null)
  const model: VideoModel = shot.videoModel ?? 'seedance'
  const info = VIDEO_MODEL_INFO[model]
  const refs = shot.refPhotos ?? []

  useEffect(() => {
    window.storyframe.videoSettings().then(setSettings, () => undefined)
  }, [root])
  // Reload the photo lists whenever the shot's picks change: a photo added in the Photos panel and
  // sent here with "Use in" is new since the lists were read, and would otherwise show as missing.
  const picks = [shot.firstFrame, shot.lastFrame, ...refs].join('|')
  const reloadPhotos = (): void => {
    window.storyframe.photosList(root).then(setLib, () => setLib({ locations: [], characters: [] }))
    window.storyframe.listReferences(root, sceneId).then(setSceneRefs, () => setSceneRefs([]))
  }
  useEffect(reloadPhotos, [root, sceneId, picks]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(
    () =>
      window.storyframe.onVideoProgress((p: VideoProgress) => {
        if (p.shotId !== shot.id) return
        setProgress(p.text || null)
      }),
    [shot.id]
  )

  const viaAivideoapi = settings?.seedanceService === 'aivideoapi'
  // LTX "No guide", or Seedance with no camera: no guide video, the clip comes from the photos and prompt.
  const noGuide = withoutGuide(model, shot)
  const ready =
    model === 'wan'
      ? settings?.hasFalKey
      : model === 'seedance'
        ? settings?.hasFalKey && (!viaAivideoapi || settings?.hasAivideoapiKey)
        : settings?.hasRunpodKey && !!settings?.runpodEndpoint
  const modelName = model === 'seedance' ? SEEDANCE_TIER_NAME[settings?.seedanceTier ?? 'standard'] : info.name
  const serviceName = model === 'seedance' && viaAivideoapi ? 'aivideoapi.ai' : info.service
  const seconds = clipSeconds(model, shot.length)
  const cost = estimateCost(model, seconds, {
    service: settings?.seedanceService,
    tier: settings?.seedanceTier,
    ltxSize: settings?.ltxSize,
    noVideo: noGuide,
    wanResolution: settings?.wanResolution
  })
  // Small people lose their legs in AI video: warn when the walking figure is under about 120 px tall.
  const outHeight =
    model === 'ltx' ? LTX_SIZE_PX[settings?.ltxSize ?? '720p'].height : model === 'wan' ? parseInt(settings?.wanResolution ?? WAN_DEFAULT_RESOLUTION, 10) : 720
  const sizeWarning = shot.walker && shot.camera ? figureSizeWarning(shot.walker, shot.camera, outHeight, shot.length) : null
  // Why Generate is greyed out, shown beside it (not only on hover).
  const blockedBy = busy
    ? 'Wait for the render or export that is running for this scene.'
    : !shot.camera && !noGuide
      ? model === 'ltx'
        ? 'Set the camera in the 3D preview first (it becomes the guide video), or pick "No guide" under Follow the guide.'
        : `Set the camera in the 3D preview first: ${info.name} follows its move (the guide video).`
      : model !== 'ltx' && noGuide && !shotPhotos(model, shot).refs.length
        ? `Without the Blender camera move, ${info.name} needs a first frame or photo to work from.`
        : !shot.prompt?.trim()
          ? 'Write a prompt first.'
          : !ready
            ? settings
              ? `Add your ${serviceName} key in Video settings first.`
              : 'Loading Video settings…'
            : null
  const moveWarning = noGuide ? null : missingMoveWarning(shot)
  const costText = cost.low === cost.high ? `about ${money(cost.low)}` : `about ${money(cost.low)} to ${money(cost.high)}`

  const toggle = (ref: string): void => {
    const next = refs.includes(ref) ? refs.filter((r) => r !== ref) : [...refs, ref]
    edit({ refPhotos: next.length ? next : undefined })
  }

  const generate = async (): Promise<void> => {
    setError(null)
    setDone(null)
    setProgress('Starting')
    try {
      await flush()
      const take = await window.storyframe.videoGenerate(root, sceneId, shot.id)
      setDone(`${modelName} clip added to the takes as ${take.file}`)
      onTake(take)
    } catch (e) {
      setError(errText(e))
    } finally {
      setProgress(null)
    }
  }

  // Seedance's 9 photos (Wan's 10) include the first and last frames.
  const wanted = new Set([...refs, ...(model !== 'ltx' ? [shot.firstFrame, shot.lastFrame].filter(Boolean) : [])]).size
  const sending = model !== 'ltx' ? shotPhotos(model, shot).refs.length : Math.min(refs.length, info.maxImages)
  const over = wanted > info.maxImages
  const groups = [
    ...(sceneRefs.length ? [{ name: '', notes: '', photos: sceneRefs, top: 'References' }] : []),
    ...(lib ? [...lib.characters.map((g) => ({ ...g, top: 'Characters' })), ...lib.locations.map((g) => ({ ...g, top: 'Locations' }))] : [])
  ]
  const refOf = (top: string, group: string, file: string): string => (top === 'References' ? `References/${file}` : `${top}/${group}/${file}`)
  const allPhotos = groups.flatMap((g) =>
    g.photos.map((p) => ({
      ref: refOf(g.top, g.name, p.file),
      url: p.url,
      label: g.top === 'References' ? `Scene reference: ${p.file}` : `${g.name}: ${p.file}`
    }))
  )
  // LTX falls back to ticked photo 1 when no first frame is picked.
  const firstShown = shot.firstFrame ?? (model === 'ltx' ? refs[0] : undefined)
  const frameSlot = (field: 'firstFrame' | 'lastFrame', name: string): ReactNode => {
    const ref = field === 'firstFrame' ? firstShown : shot.lastFrame
    const photo = allPhotos.find((p) => p.ref === ref)
    const fallback = field === 'firstFrame' && !shot.firstFrame && !!ref
    return (
      <div className="frame-slot">
        <div className="muted small">{name}</div>
        <div className={`frame-pic ${ref ? 'on' : ''}`} title={ref ?? `No ${name.toLowerCase()}`}>
          {photo ? <img src={photo.url} alt={ref} /> : ref ? <span className="warn small">Missing</span> : <span className="muted small">None</span>}
        </div>
        <select
          className="small"
          value={shot[field] ?? ''}
          onFocus={reloadPhotos}
          title={`Pick the photo the clip ${field === 'firstFrame' ? 'starts' : 'ends'} on. You can also send one from the Photos panel.`}
          onChange={(e) => edit({ [field]: e.target.value || undefined })}
        >
          <option value="">{fallback ? 'Ticked photo 1' : 'None'}</option>
          {shot[field] && !allPhotos.some((p) => p.ref === shot[field]) && <option value={shot[field]}>{shot[field]}</option>}
          {allPhotos.map((p) => (
            <option key={p.ref} value={p.ref}>
              {p.label}
            </option>
          ))}
        </select>
      </div>
    )
  }

  return (
    <div className="shot-video">
      <div className="takes-head">
        <span className="muted small">AI video</span>
        <span className="spacer" />
        <button className="link small" title="API keys and options for the video services" onClick={() => setShowSettings((v) => !v)}>
          {showSettings ? 'Hide video settings' : 'Video settings'}
        </button>
      </div>
      {showSettings && settings && <VideoSettings settings={settings} onChange={setSettings} />}
      <label>
        Prompt
        <textarea
          rows={4}
          value={shot.prompt ?? ''}
          placeholder="Describe what happens in this shot: who is in it, what they do, the light and the mood. The camera move comes from the 3D preview."
          onChange={(e) => edit({ prompt: e.target.value || undefined })}
        />
      </label>
      <div className="row" style={{ flexWrap: 'wrap' }}>
        <button
          className="btn small"
          title="Write a first draft from the shot's description, type, lens, move and chosen photos. It replaces the prompt."
          onClick={() => {
            if (shot.prompt?.trim() && !confirm('Replace the prompt with a draft made from the shot details?')) return
            edit({ prompt: starterPrompt(shot, refs) })
          }}
        >
          Draft from shot
        </button>
        <label className="small" style={{ display: 'inline-flex', flexDirection: 'row', alignItems: 'center', gap: 6 }}>
          Model
          <select
            className="small"
            value={model}
            title="Which AI video model makes this shot"
            onChange={(e) => edit({ videoModel: e.target.value as VideoModel })}
          >
            {VIDEO_MODELS.map((m) => (
              <option key={m} value={m}>
                {m === 'seedance'
                  ? `${SEEDANCE_TIER_NAME[settings?.seedanceTier ?? 'standard']} (${viaAivideoapi ? 'aivideoapi.ai' : 'fal.ai'})`
                  : `${VIDEO_MODEL_INFO[m].name} (${VIDEO_MODEL_INFO[m].service})`}
              </option>
            ))}
          </select>
        </label>
        <label
          className="small"
          style={{ display: 'inline-flex', flexDirection: 'row', alignItems: 'center', gap: 4 }}
          title={
            shot.camera
              ? "Send the shot's camera move from Blender (the grey guide video) with the prompt and photos, so the clip follows it. Off: the clip comes from the photos and prompt alone"
              : 'This shot has no camera yet. Set one in the 3D preview to send its move'
          }
        >
          <input
            type="checkbox"
            checked={!!shot.camera && !shot.guideOff}
            disabled={!shot.camera}
            onChange={(e) => edit({ guideOff: e.target.checked ? undefined : true })}
          />
          Send the Blender camera move
        </label>
        {model === 'ltx' && !shot.guideOff && (
          <label className="small" style={{ display: 'inline-flex', flexDirection: 'row', alignItems: 'center', gap: 6 }}>
            Follow the guide
            <select
              className="small"
              value={shot.guideFollow ?? 'layout'}
              title={GUIDE_FOLLOW_INFO[shot.guideFollow ?? 'layout'].help}
              onChange={(e) => edit({ guideFollow: e.target.value === 'layout' ? undefined : (e.target.value as GuideFollow) })}
            >
              {GUIDE_FOLLOW.map((g) => (
                <option key={g} value={g} title={GUIDE_FOLLOW_INFO[g].help}>
                  {GUIDE_FOLLOW_INFO[g].name}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>
      <p className="muted small">
        {model === 'wan'
          ? noGuide
            ? 'No Blender camera move is sent, so Wan 3.0 works from the photos and prompt alone: describe the camera move in the prompt.'
            : 'Wan 3.0 takes the guide video as Video 1 and the photos as Image 1, Image 2…: it keeps the guide’s framing, move and timing, and puts the people and places from the photos into it.'
          : model === 'seedance'
            ? noGuide
              ? 'No Blender camera move is sent, so Seedance works from the photos and prompt alone: describe the camera move in the prompt.'
              : 'Seedance follows the guide video’s camera and keeps faces and places close to the photos.'
            : 'LTX follows the guide video’s camera move. It starts the clip on the first frame (or ticked photo 1), so pick a picture framed like the shot’s opening, such as the scene reference the set was built from. It can’t copy faces from several photos the way Seedance can. ' +
              GUIDE_FOLLOW_INFO[shot.guideFollow ?? 'layout'].help +
              (noGuide
                ? ''
                : shot.walker
                  ? ' The walking figure goes with it as a pose skeleton, so the person walks like it.'
                  : ' To steer how a person walks, add a walking figure in the 3D preview (Figure: Add here).')}{' '}
        {seconds}s clip, {costText}.
      </p>
      {moveWarning && (
        <p className="error small" role="alert" title="The guide video comes from the shot's camera in the 3D preview">
          ⚠ {moveWarning}
        </p>
      )}
      {sizeWarning && (
        <p className="error small" role="alert" title="Measured from the walking figure in the 3D preview">
          ⚠ {sizeWarning}
        </p>
      )}

      <div className="small">
        Photos to send{' '}
        <span className="muted">
          ({sending} of up to {info.maxImages})
        </span>
      </div>
      <div className="frame-slots">
        {frameSlot('firstFrame', 'First frame')}
        {frameSlot('lastFrame', 'Last frame')}
      </div>
      <p className="muted small">
        {model !== 'ltx'
          ? `${info.name} is asked to open and end the clip on these pictures. They count toward its ${info.maxImages} photos.`
          : 'LTX opens the clip on the first frame and steers it to end on the last frame.'}
      </p>
      {lib && !groups.length && (
        <p className="muted small">Add characters and locations in the Photos panel, or reference pictures to this scene, to send them with the prompt.</p>
      )}
      {groups.map((g) => (
        <div key={`${g.top}/${g.name}`} className="ref-group">
          <div className="muted small">
            {g.top === 'References' ? 'This scene’s reference pictures' : `${g.top === 'Characters' ? 'Character' : 'Location'}: ${g.name}`}
          </div>
          <div className="ref-strip">
            {g.photos.length === 0 && <span className="muted small">No photos yet</span>}
            {g.photos.map((p) => {
              const ref = refOf(g.top, g.name, p.file)
              const on = refs.includes(ref)
              const n = refs.indexOf(ref) + 1
              return (
                <button
                  key={ref}
                  className={`ref-thumb ${on ? 'on' : ''}`}
                  title={on ? `Sent as image ${n}. Click to leave it out.` : 'Click to send this photo with the prompt'}
                  onClick={() => toggle(ref)}
                >
                  <img src={p.url} alt={p.file} loading="lazy" />
                  {on && <span className="ref-n">{n}</span>}
                  {(shot.firstFrame === ref || shot.lastFrame === ref) && (
                    <span className="ref-role">{[shot.firstFrame === ref && 'First', shot.lastFrame === ref && 'Last'].filter(Boolean).join(' · ')}</span>
                  )}
                </button>
              )
            })}
          </div>
        </div>
      ))}
      {over && (
        <p className="warn small">
          {info.name} takes at most {info.maxImages} photos; only the first {info.maxImages} are sent.
        </p>
      )}

      <div className="row" style={{ flexWrap: 'wrap' }}>
        {progress ? (
          <>
            <span className="small">{progress}…</span>
            <button
              className="btn small"
              title="Stop this clip. A job the service already started may still be charged."
              onClick={() => void window.storyframe.videoCancel(shot.id)}
            >
              Cancel
            </button>
          </>
        ) : (
          <button
            className="btn small primary"
            disabled={!!blockedBy}
            title={
              blockedBy ??
              `${noGuide ? 'Send the prompt and photos' : 'Render the guide video, send it with the prompt and photos'} to ${modelName}, and add the clip to the takes (${costText})`
            }
            onClick={() => void generate()}
          >
            Generate with {modelName}
          </button>
        )}
        {blockedBy && <span className="warn small">{blockedBy}</span>}
        {!ready && settings && (
          <button className="link small" title={`Open Video settings to add your ${serviceName} key`} onClick={() => setShowSettings(true)}>
            Set up {serviceName}
          </button>
        )}
      </div>
      {error && <p className="error small">{error}</p>}
      {done && <p className="ok small">{done}</p>}
    </div>
  )
}

function VideoSettings({ settings, onChange }: { settings: VideoSettingsView; onChange: (s: VideoSettingsView) => void }): ReactNode {
  const [fal, setFal] = useState('')
  const [avapi, setAvapi] = useState('')
  const [runpod, setRunpod] = useState('')
  const [endpoint, setEndpoint] = useState(settings.runpodEndpoint)
  const [msg, setMsg] = useState<string | null>(null)
  const save = async (patch: Parameters<typeof window.storyframe.videoUpdateSettings>[0], note: string): Promise<void> => {
    try {
      onChange(await window.storyframe.videoUpdateSettings(patch))
      setMsg(note)
    } catch (e) {
      setMsg(errText(e))
    }
  }
  return (
    <div className="video-settings">
      <p className="muted small">Keys are stored encrypted on this computer and only sent to their own service.</p>
      <div className="row">
        <strong className="small">Seedance</strong>
        <select
          className="small"
          value={settings.seedanceService}
          aria-label="Seedance service"
          title="Which service runs Seedance. aivideoapi.ai is cheaper per clip, and reads the files from your fal.ai storage."
          onChange={(e) => void save({ seedanceService: e.target.value as SeedanceService }, 'Saved')}
        >
          <option value="fal">fal.ai</option>
          <option value="aivideoapi">aivideoapi.ai (files stored on fal.ai)</option>
        </select>
      </div>
      {settings.seedanceService === 'aivideoapi' && (
        <>
          <div className="small">
            aivideoapi.ai key · {settings.hasAivideoapiKey ? <span className="ok">key saved</span> : <span className="muted">no key</span>}
          </div>
          <div className="row">
            <input
              type="password"
              placeholder="aivideoapi.ai API key (sk-live-…)"
              value={avapi}
              onChange={(e) => setAvapi(e.target.value)}
              title="Your aivideoapi.ai key, from aivideoapi.ai/api-keys. Stored encrypted on this computer"
              aria-label="aivideoapi.ai API key"
            />
            <button
              className="btn small"
              disabled={!avapi.trim()}
              title="Save the aivideoapi.ai key"
              onClick={() => void save({ aivideoapiKey: avapi }, 'aivideoapi.ai key saved').then(() => setAvapi(''))}
            >
              Save
            </button>
            {settings.hasAivideoapiKey && (
              <button
                className="btn small danger"
                title="Forget the aivideoapi.ai key"
                onClick={() => void save({ aivideoapiKey: null }, 'aivideoapi.ai key removed')}
              >
                Remove
              </button>
            )}
          </div>
        </>
      )}
      <div className="small">
        fal.ai key{settings.seedanceService === 'aivideoapi' ? ' (only stores the files)' : ''} ·{' '}
        {settings.hasFalKey ? <span className="ok">key saved</span> : <span className="muted">no key</span>}
      </div>
      <div className="row">
        <input
          type="password"
          placeholder="fal.ai API key"
          value={fal}
          onChange={(e) => setFal(e.target.value)}
          aria-label="fal.ai API key"
          title="Your fal.ai key. Runs Seedance on fal.ai, or stores the photos and guide aivideoapi.ai reads. Stored encrypted on this computer"
        />
        <button
          className="btn small"
          disabled={!fal.trim()}
          title="Save the fal.ai key"
          onClick={() => void save({ falKey: fal }, 'fal.ai key saved').then(() => setFal(''))}
        >
          Save
        </button>
        {settings.hasFalKey && (
          <button className="btn small danger" title="Forget the fal.ai key" onClick={() => void save({ falKey: null }, 'fal.ai key removed')}>
            Remove
          </button>
        )}
      </div>
      <div className="row">
        <label className="small" style={{ display: 'inline-flex', flexDirection: 'row', alignItems: 'center', gap: 6 }}>
          Version
          <select
            className="small"
            value={settings.seedanceTier}
            title="2.0 Fast is cheaper and quicker, with a little less detail. 2.5 is newer and costs more."
            onChange={(e) => void save({ seedanceTier: e.target.value as SeedanceTier }, 'Saved')}
          >
            {SEEDANCE_TIERS.map((t) => (
              <option key={t} value={t}>
                {SEEDANCE_TIER_NAME[t]}
              </option>
            ))}
          </select>
        </label>
        <label className="small" style={{ display: 'inline-flex', flexDirection: 'row', alignItems: 'center', gap: 4 }}>
          <input
            type="checkbox"
            title="Ask Seedance to make sound with the clip (ambience, footsteps). Off keeps clips silent"
            checked={settings.seedanceAudio}
            onChange={(e) => void save({ seedanceAudio: e.target.checked }, 'Saved')}
          />
          Generate sound
        </label>
      </div>
      <div className="small" style={{ marginTop: 6 }}>
        <strong>Wan 3.0 on fal.ai</strong> · uses the fal.ai key above
      </div>
      <div className="row">
        <label className="small" style={{ display: 'inline-flex', flexDirection: 'row', alignItems: 'center', gap: 6 }}>
          Size
          <select
            className="small"
            value={settings.wanResolution}
            title="The size Wan 3.0 makes the clip at. 1080p (the default) gives Topaz Starlight the most real detail for the 4K upscale. fal.ai bills each second of the clip and of the guide video: 480p 5¢, 720p 10¢, 1080p 20¢"
            onChange={(e) => void save({ wanResolution: e.target.value as WanResolution }, 'Saved')}
          >
            {WAN_RESOLUTIONS.map((r) => (
              <option key={r} value={r}>
                {r} ({money(WAN_PRICE[r])} a second)
              </option>
            ))}
          </select>
        </label>
        <label className="small" style={{ display: 'inline-flex', flexDirection: 'row', alignItems: 'center', gap: 4 }}>
          <input
            type="checkbox"
            title="Ask Wan 3.0 to make sound with the clip (ambience, footsteps). Off keeps clips silent"
            checked={settings.wanAudio}
            onChange={(e) => void save({ wanAudio: e.target.checked }, 'Saved')}
          />
          Generate sound
        </label>
      </div>
      <div className="small" style={{ marginTop: 6 }}>
        <strong>LTX 2.5 on RunPod</strong> · {settings.hasRunpodKey ? <span className="ok">key saved</span> : <span className="muted">no key</span>}
      </div>
      <div className="row">
        <label className="small" style={{ display: 'inline-flex', flexDirection: 'row', alignItems: 'center', gap: 6 }}>
          Size
          <select
            className="small"
            value={settings.ltxSize}
            title="Bigger sizes hold more real detail for the 4K upscale. 1080p takes about 2.5 times the GPU time of 720p, and 1440p about 6 times"
            onChange={(e) => void save({ ltxSize: e.target.value as LtxSize }, 'Saved')}
          >
            {LTX_SIZES.map((z) => (
              <option key={z} value={z}>
                {z === '1440p' ? '1440p (sharpest, slowest)' : z === '1080p' ? '1080p (sharper, slower)' : '720p (fast)'}
              </option>
            ))}
          </select>
        </label>
      </div>
      <div className="row">
        <input
          type="password"
          placeholder="RunPod API key"
          value={runpod}
          onChange={(e) => setRunpod(e.target.value)}
          aria-label="RunPod API key"
          title="Your RunPod key, from Settings, API keys on runpod.io. Runs LTX and starts the 4K upscaler. Stored encrypted on this computer"
        />
        <button
          className="btn small"
          disabled={!runpod.trim()}
          title="Save the RunPod key"
          onClick={() => void save({ runpodKey: runpod }, 'RunPod key saved').then(() => setRunpod(''))}
        >
          Save
        </button>
        {settings.hasRunpodKey && (
          <button className="btn small danger" title="Forget the RunPod key" onClick={() => void save({ runpodKey: null }, 'RunPod key removed')}>
            Remove
          </button>
        )}
      </div>
      <div className="row">
        <input
          placeholder="LTX endpoint id, from the endpoint's page on runpod.io"
          value={endpoint}
          onChange={(e) => setEndpoint(e.target.value)}
          title="The id of your LTX endpoint on RunPod Serverless, shown on the endpoint's page"
          aria-label="RunPod endpoint id"
        />
        <button
          className="btn small"
          disabled={endpoint.trim() === settings.runpodEndpoint}
          title="Save the endpoint id"
          onClick={() => void save({ runpodEndpoint: endpoint }, 'Endpoint saved')}
        >
          Save
        </button>
        <button
          className="btn small"
          disabled={!settings.hasRunpodKey || !settings.runpodEndpoint}
          title="Ask the LTX server whether it answers. This does not start a GPU."
          onClick={() => {
            setMsg('Checking…')
            window.storyframe.videoCheckLtx().then(setMsg, (e) => setMsg(errText(e)))
          }}
        >
          Test
        </button>
      </div>
      {msg && (
        <p className="small muted" role="status">
          {msg}
        </p>
      )}
    </div>
  )
}
