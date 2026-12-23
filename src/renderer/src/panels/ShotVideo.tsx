import { useEffect, useState, type ReactNode } from 'react'
import { missingMoveWarning, type Shot } from '../../../shared/shots'
import { figureSizeWarning } from '../../../shared/walker'
import type { ClipCost, PhotoLibrary, Take, VideoProgress, VideoSettingsView } from '../../../shared/types'
import {
  GUIDE_FOLLOW,
  GUIDE_FOLLOW_INFO,
  LTX_SIZES,
  LTX_SIZE_PX,
  SEEDANCE_ENDPOINTS,
  SEEDANCE_TIERS,
  SEEDANCE_TIER_NAME,
  VIDEO_MODEL_INFO,
  WAN_DEFAULT_RESOLUTION,
  WAN_ENDPOINT,
  WAN_PRICE,
  WAN_RESOLUTIONS,
  clipSeconds,
  money,
  photoPlace,
  placeName,
  placePhoto,
  shotPhotos,
  shotReferences,
  withoutGuide,
  type GuideFollow,
  type PhotoPlace,
  type LtxSize,
  type SeedanceService,
  type SeedanceTier,
  type WanResolution,
  type VideoModel,
  type VideoModelInfo
} from '../../../shared/video'
import { PROMPT_GUIDES, promptGuideId, promptMismatch, promptModelName, quickDraft, writtenFor, type PromptWrittenFor } from '../../../shared/promptGuides'
import {
  falAppDefaults,
  falFileName,
  falInfo,
  falMissing,
  falPhotoCount,
  falPhotos,
  falRoles,
  falSeconds,
  usesScenes,
  type FalCatalog,
  type FalModel,
  type FalSpec,
  type FalValues
} from '../../../shared/fal'
import { FalBillingKey } from '../FalBalance'
import { FalPicker } from './FalPicker'
import { FalSettings } from './FalSettings'
import { PhotoPlaceMenu } from './PhotoPlaceMenu'

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e)).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')

interface Props {
  root: string
  sceneId: string
  shot: Shot
  /** The shot's label, such as 4A. */
  label: string
  edit: (patch: Partial<Shot>) => void
  flush: () => Promise<void>
  /** Called with the new take once the clip is filed. */
  onTake: (take: Take) => void
  /** Another render or export is running for this scene. */
  busy: boolean
}

/** The shot's AI video: prompt, model, reference photos and the Generate button. */
export function ShotVideo({ root, sceneId, shot, label, edit, flush, onTake, busy }: Props): ReactNode {
  const [lib, setLib] = useState<PhotoLibrary | null>(null)
  const [sceneRefs, setSceneRefs] = useState<{ file: string; url: string }[]>([])
  const [settings, setSettings] = useState<VideoSettingsView | null>(null)
  const [showSettings, setShowSettings] = useState(false)
  const [progress, setProgress] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState<string | null>(null)
  const [writing, setWriting] = useState(false)
  const [promptError, setPromptError] = useState<string | null>(null)
  /** The prompt before the last rewrite, and the rewrite itself: Undo goes once the prompt is edited again. */
  const [before, setBefore] = useState<{ prompt?: string; promptFor?: PromptWrittenFor; now: string } | null>(null)
  const model: VideoModel = shot.videoModel ?? 'seedance'
  const refs = shotReferences(shot)
  const [catalog, setCatalog] = useState<FalCatalog | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [spec, setSpec] = useState<FalSpec | null>(null)
  const [specError, setSpecError] = useState<string | null>(null)
  // Seedance and Wan are set up by the app, but on fal.ai they have the same kind of settings as the rest.
  const endpoint =
    model === 'fal'
      ? (shot.falModel ?? null)
      : model === 'wan'
        ? WAN_ENDPOINT
        : model === 'seedance' && settings?.seedanceService === 'fal'
          ? SEEDANCE_ENDPOINTS[settings.seedanceTier]
          : null
  const picked = catalog?.models.find((m) => m.id === endpoint)
  // The settings of the generator before this one must not show while the new one's are read.
  const falSpec = spec && spec.id === endpoint ? spec : null
  const falName = picked?.name ?? shot.falModel ?? VIDEO_MODEL_INFO.fal.name
  const info: VideoModelInfo =
    model !== 'fal' ? VIDEO_MODEL_INFO[model] : falSpec ? falInfo({ name: falName }, falSpec) : { ...VIDEO_MODEL_INFO.fal, name: falName }
  const kept: FalValues = (endpoint && settings?.falDefaults[endpoint]) || {}
  const own: FalValues = (endpoint && shot.falSettings?.[endpoint]) || {}
  const values = { ...kept, ...own }
  const plan = model === 'fal' && falSpec ? falPhotos(falSpec, shot) : null

  // The cost follows every setting that can change it. The prompt can't, so typing asks nothing.
  const costKey = JSON.stringify([
    model,
    shot.falModel,
    own,
    shot.length,
    refs,
    shot.firstFrame,
    shot.lastFrame,
    shot.guideOff,
    shot.guideFollow,
    !!shot.camera,
    settings
  ])
  const [cost, setCost] = useState<ClipCost | null | 'reading'>('reading')
  useEffect(() => {
    let gone = false
    setCost('reading')
    const timer = setTimeout(() => {
      window.storyframe.videoCost(shot).then(
        (c) => !gone && setCost(c),
        () => !gone && setCost(null)
      )
    }, 400)
    return () => {
      gone = true
      clearTimeout(timer)
    }
  }, [costKey]) // eslint-disable-line react-hooks/exhaustive-deps

  const readCatalog = (refresh = false): void => {
    setRefreshing(true)
    window.storyframe
      .falModels(refresh)
      .then(setCatalog, () => undefined)
      .finally(() => setRefreshing(false))
  }
  useEffect(() => readCatalog(), [])
  const readSpec = (id: string | null): (() => void) => {
    let gone = false
    setSpecError(null)
    if (id)
      window.storyframe.falSpec(id).then(
        (s) => !gone && setSpec(s),
        (e) => !gone && setSpecError(errText(e))
      )
    return () => {
      gone = true
    }
  }
  useEffect(() => readSpec(endpoint), [endpoint])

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
  const noGuide = withoutGuide(model, shot, info)
  const ready =
    model === 'wan' || model === 'fal'
      ? settings?.hasFalKey
      : model === 'seedance'
        ? settings?.hasFalKey && (!viaAivideoapi || settings?.hasAivideoapiKey)
        : settings?.hasRunpodKey && !!settings?.runpodEndpoint
  const modelName = model === 'seedance' ? SEEDANCE_TIER_NAME[settings?.seedanceTier ?? 'standard'] : info.name
  const serviceName = model === 'seedance' && viaAivideoapi ? 'aivideoapi.ai' : info.service
  const seconds =
    model === 'fal'
      ? falSpec
        ? falSeconds(falSpec, shot.length, values)
        : shot.length
      : parseFloat(String(values.duration ?? '')) || clipSeconds(model, shot.length)
  // Small people lose their legs in AI video: warn when the walking figure is under about 120 px tall.
  const outHeight =
    model === 'ltx'
      ? LTX_SIZE_PX[settings?.ltxSize ?? '720p'].height
      : (/^\d{3,4}(?=p)/.exec(String(values.resolution ?? (model === 'wan' ? settings?.wanResolution : '')))?.map(Number)[0] ??
        (model === 'wan' ? parseInt(WAN_DEFAULT_RESOLUTION, 10) : 720))
  const sizeWarning = shot.walker && shot.camera ? figureSizeWarning(shot.walker, shot.camera, outHeight, shot.length) : null
  // Why Generate is greyed out, shown beside it (not only on hover).
  const blockedBy = busy
    ? 'Wait for the render or export that is running for this scene.'
    : model === 'fal'
      ? specError
        ? 'This generator’s settings could not be read.'
        : !falSpec || !plan
          ? 'Reading the generator’s settings…'
          : (falMissing(falSpec, { plan, prompt: shot.prompt, guide: !noGuide, values }) ??
            (ready ? null : settings ? 'Add your fal.ai key in Video settings first.' : 'Loading Video settings…'))
      : !shot.camera && !noGuide
        ? model === 'ltx'
          ? 'Set the camera in the 3D preview first (it becomes the guide video), or pick "No guide" under Follow the guide.'
          : `Set the camera in the 3D preview first: ${info.name} follows its move (the guide video).`
        : info.references && noGuide && !shotPhotos(model, shot).refs.length
          ? `Without the Blender camera move, ${info.name} needs a first frame or photo to work from.`
          : !shot.prompt?.trim()
            ? 'Write a prompt first.'
            : !ready
              ? settings
                ? `Add your ${serviceName} key in Video settings first.`
                : 'Loading Video settings…'
              : null
  const moveWarning = noGuide ? null : missingMoveWarning(shot)
  const costText = cost === 'reading' ? 'Working out the cost…' : clipCostText(cost)
  const costTitle =
    cost === 'reading'
      ? 'Asking what this clip will cost'
      : !cost || cost.low === null
        ? 'This generator’s price depends on the clip it makes. Its price is described in the settings above'
        : cost.from === 'fal'
          ? 'fal.ai’s own price for this clip with these settings, at your account’s rates' +
            (cost.high !== cost.low ? '. The higher figure counts the camera guide video too' : '')
          : model === 'ltx'
            ? 'Worked out from RunPod’s price for the GPU time this clip usually takes'
            : 'Worked out from the published price for these settings. Discounts are not counted, and the bill can differ a little'

  const place = (ref: string, to: PhotoPlace | null): void => edit(placePhoto(shot, ref, to))
  const toggle = (ref: string): void => place(ref, photoPlace(shot, ref) ? null : refs.length + 1)

  const guideId = promptGuideId(model, settings?.seedanceTier, shot.falModel)
  const guide = PROMPT_GUIDES[guideId]
  const promptName = promptModelName(model, settings?.seedanceTier, falName)
  const mismatch = settings ? promptMismatch(shot, guideId) : null
  const hasPrompt = !!shot.prompt?.trim()
  const setPrompt = (next: { prompt: string; promptFor: PromptWrittenFor }): void => {
    setBefore(hasPrompt ? { prompt: shot.prompt, promptFor: shot.promptFor, now: next.prompt } : null)
    edit(next)
  }
  const writePrompt = async (): Promise<void> => {
    setPromptError(null)
    setWriting(true)
    try {
      await flush()
      setPrompt(await window.storyframe.videoWritePrompt(root, sceneId, shot.id))
    } catch (e) {
      const msg = errText(e)
      if (msg !== 'Cancelled') setPromptError(msg)
    } finally {
      setWriting(false)
    }
  }
  const draft = (): void => {
    const notes = Object.fromEntries([
      ...(lib?.characters ?? []).map((g) => [`Characters/${g.name}`, g.notes]),
      ...(lib?.locations ?? []).map((g) => [`Locations/${g.name}`, g.notes])
    ])
    const photos = [shot.firstFrame, ...refs, shot.lastFrame].filter((r): r is string => !!r)
    setPromptError(null)
    setPrompt({
      prompt: quickDraft({
        model,
        tier: settings?.seedanceTier,
        shot,
        refs: photos,
        notes,
        fal: model === 'fal' && shot.falModel ? { id: shot.falModel, name: falName, info } : undefined
      }),
      promptFor: writtenFor(guideId)
    })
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

  // A generator without a reference list (LTX) falls back to reference 1 when no first frame is picked.
  const firstShown = shot.firstFrame ?? (plan ? plan.first : info.references ? undefined : refs[0])
  // The generator's photo limit includes the first and last frames.
  const wanted = new Set([...refs, ...[shot.firstFrame, shot.lastFrame].filter(Boolean)]).size
  const sending = plan ? falPhotoCount(plan) : info.references ? shotPhotos(model, shot).refs.length : [firstShown, shot.lastFrame].filter(Boolean).length
  const over = !plan && info.references && wanted > info.maxImages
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
  const picture = (ref: string | undefined, name: string): ReactNode => {
    const photo = allPhotos.find((p) => p.ref === ref)
    return (
      <div className={`frame-pic ${ref ? 'on' : ''}`} title={ref ?? `No ${name.toLowerCase()}`}>
        {photo ? <img src={photo.url} alt={ref} /> : ref ? <span className="warn small">Missing</span> : <span className="muted small">None</span>}
      </div>
    )
  }
  // Which image number the prompt calls a photo: the first frame, when there is one, is image 1.
  const sent = plan ? plan.refs : shotPhotos(model, shot).refs
  const slotName = (ref: string | undefined, name: string): ReactNode => {
    const n = ref ? sent.indexOf(ref) + 1 : 0
    if (plan && falSpec) {
      const person = ref ? plan.elements.findIndex((e) => e.photos.includes(ref)) + 1 : 0
      const called = n > 0 ? falFileName(falSpec, 'image', n) : person > 0 ? falFileName(falSpec, 'element', person) : ''
      return (
        <div className="muted small">
          {name}
          {called && <span title={`Call it ${called} when you mention it in the prompt`}> · {called}</span>}
          {ref && plan.unsent.includes(ref) && (
            <span className="warn" title={`${info.name} has no place for this photo`}>
              {' '}
              · not sent
            </span>
          )}
        </div>
      )
    }
    return (
      <div className="muted small">
        {name}
        {n > 0 && <span title={`Call it Image ${n} when you mention it in the prompt`}> · Image {n}</span>}
        {ref && !n && info.references && <span className="warn"> · not sent</span>}
        {!info.references && ref && ref !== firstShown && ref !== shot.lastFrame && (
          <span title={`${info.name} only takes a first and a last frame`}> · not sent</span>
        )}
      </div>
    )
  }
  const placeMenu = (ref: string): ReactNode => <PhotoPlaceMenu shot={shot} label={label} photo={ref} onPlace={(to) => place(ref, to)} />
  const frameSlot = (field: 'firstFrame' | 'lastFrame', name: string): ReactNode => {
    const to = field === 'firstFrame' ? 'first' : 'last'
    const ref = shot[field]
    const loop = !!ref && shot.firstFrame === shot.lastFrame
    const fallback = field === 'firstFrame' && !ref ? firstShown : undefined
    return (
      <div className="frame-slot">
        {slotName(ref, name)}
        {picture(ref ?? fallback, name)}
        {ref ? (
          <PhotoPlaceMenu
            shot={shot}
            label={label}
            photo={ref}
            at={to}
            // One photo can be both frames (a loop): taking it out of one slot leaves the other.
            onPlace={(next) => (next === null && loop ? edit({ [field]: undefined }) : place(ref, next))}
          />
        ) : (
          <select
            className="small"
            value=""
            onFocus={reloadPhotos}
            aria-label={`Pick the ${name.toLowerCase()}`}
            title={`Pick the photo the clip ${field === 'firstFrame' ? 'starts' : 'ends'} on, or leave it empty. You can also send one from the References or Photos panel.`}
            onChange={(e) => {
              const picked = e.target.value
              if (!picked) return
              // Picking the other frame's photo here uses it for both: the clip loops.
              if (picked === shot.firstFrame || picked === shot.lastFrame) edit({ [field]: picked })
              else place(picked, to)
            }}
          >
            <option value="">{fallback ? 'Uses reference 1' : 'None'}</option>
            {allPhotos.map((p) => (
              <option key={p.ref} value={p.ref}>
                {p.label}
              </option>
            ))}
          </select>
        )}
      </div>
    )
  }

  // Picking the exact endpoint the app sets up itself uses that set-up.
  const pickFal = (m: FalModel): void => {
    if (m.id === WAN_ENDPOINT) edit({ videoModel: 'wan', falModel: undefined })
    else if (settings?.seedanceService === 'fal' && m.id === SEEDANCE_ENDPOINTS[settings.seedanceTier]) edit({ videoModel: 'seedance', falModel: undefined })
    else edit({ videoModel: 'fal', falModel: m.id })
  }
  const seedanceName = SEEDANCE_TIER_NAME[settings?.seedanceTier ?? 'standard']
  const set = (m: VideoModel): void => edit({ videoModel: m, falModel: undefined })
  const ownGenerators = [
    { key: 'seedance', name: seedanceName, note: viaAivideoapi ? 'aivideoapi.ai' : 'fal.ai', on: model === 'seedance', pick: () => set('seedance') },
    { key: 'wan', name: 'Wan 3.0', note: 'fal.ai', on: model === 'wan', pick: () => set('wan') },
    { key: 'ltx', name: 'LTX 2.5', note: 'your RunPod server', on: model === 'ltx', pick: () => set('ltx') }
  ]
  const siblings = picked ? (catalog?.models.filter((m) => m.generator === picked.generator) ?? []) : []
  const appValues: FalValues = falSpec
    ? {
        ...falAppDefaults(falSpec, shot.length, values),
        ...(model === 'wan'
          ? {
              duration: clipSeconds('wan', shot.length),
              resolution: settings?.wanResolution ?? WAN_DEFAULT_RESOLUTION,
              audio: !!settings?.wanAudio,
              enable_prompt_expansion: false
            }
          : model === 'seedance'
            ? { duration: String(clipSeconds('seedance', shot.length)), resolution: '720p', generate_audio: !!settings?.seedanceAudio }
            : {})
      }
    : {}
  const saveSettings = (v: FalValues): void => {
    if (!endpoint) return
    const { [endpoint]: _, ...others } = shot.falSettings ?? {}
    const next = Object.keys(v).length ? { ...others, [endpoint]: v } : others
    edit({ falSettings: Object.keys(next).length ? next : undefined })
  }
  const keepSettings = async (v: FalValues | null): Promise<void> => {
    if (!endpoint) return
    try {
      setSettings(await window.storyframe.videoUpdateSettings({ falDefaults: { id: endpoint, values: v } }))
      if (v) saveSettings({})
    } catch (e) {
      setError(errText(e))
    }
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
      <div className="gen-choice">
        <span className="small">Generator</span>
        <FalPicker
          label={model === 'fal' ? falName : `${modelName} (${serviceName})`}
          catalog={catalog}
          own={ownGenerators}
          endpoint={endpoint}
          mode={picked?.mode}
          onPick={pickFal}
          onRefresh={() => readCatalog(true)}
          refreshing={refreshing}
        />
        {siblings.length > 1 && (
          <select
            className="small"
            value={endpoint ?? ''}
            aria-label="What the clip is made from"
            title="What this generator makes the clip from. Each way has its own settings"
            onChange={(e) => {
              const m = siblings.find((x) => x.id === e.target.value)
              if (m) pickFal(m)
            }}
          >
            {siblings.map((m) => (
              <option key={m.id} value={m.id}>
                {m.mode}
              </option>
            ))}
          </select>
        )}
      </div>
      {picked?.about && model === 'fal' && <p className="muted small">{picked.about}</p>}
      <label>
        Prompt
        <textarea
          rows={6}
          value={shot.prompt ?? ''}
          readOnly={writing}
          placeholder="Describe what happens in this shot: who is in it, what they do, the light and the mood. The camera move comes from the 3D preview."
          onChange={(e) => edit(e.target.value.trim() ? { prompt: e.target.value } : { prompt: e.target.value || undefined, promptFor: undefined })}
        />
      </label>
      <div className="row" style={{ flexWrap: 'wrap' }}>
        {writing ? (
          <>
            <span className="small" role="status">
              Writing the prompt for {promptName}…
            </span>
            <button className="btn small" title="Stop writing and keep the prompt as it was" onClick={() => void window.storyframe.videoCancelPrompt(shot.id)}>
              Cancel
            </button>
          </>
        ) : (
          <>
            <button
              className={`btn small ${mismatch ? 'primary' : ''}`}
              disabled={!settings}
              title={
                hasPrompt
                  ? `Have the agent rewrite this prompt the way ${promptName} likes, keeping what it asks for. You can undo it.`
                  : `Have the agent write a prompt the way ${promptName} likes, from the shot, its scene and its photos`
              }
              onClick={() => void writePrompt()}
            >
              {hasPrompt ? 'Rewrite' : 'Write prompt'} for {promptName}
            </button>
            <button
              className="btn small"
              disabled={!settings}
              title={`Fill in a simple ${promptName} prompt from the shot's details, at once and without the agent. ${hasPrompt ? 'It replaces the prompt; you can undo it.' : ''}`}
              onClick={draft}
            >
              Quick draft
            </button>
            {before && before.now === shot.prompt && (
              <button
                className="link small"
                title="Bring back the prompt as it was before"
                onClick={() => {
                  edit({ prompt: before.prompt, promptFor: before.promptFor })
                  setBefore(null)
                }}
              >
                Undo
              </button>
            )}
          </>
        )}
        <label
          className="small"
          style={{ display: 'inline-flex', flexDirection: 'row', alignItems: 'center', gap: 4 }}
          title={
            !info.guide
              ? `${info.name} can’t follow a guide video: describe the camera move in the prompt`
              : shot.camera
                ? "Send the shot's camera move from Blender (the grey guide video) with the prompt and photos, so the clip follows it. Off: the clip comes from the photos and prompt alone"
                : 'This shot has no camera yet. Set one in the 3D preview to send its move'
          }
        >
          <input
            type="checkbox"
            style={{ width: 'auto', flex: 'none' }}
            checked={info.guide && !!shot.camera && !shot.guideOff}
            disabled={!info.guide || !shot.camera}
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
      {promptError && (
        <p className="error small" role="alert">
          Could not write the prompt: {promptError}
        </p>
      )}
      {mismatch && !writing && (
        <p className="warn small" role="status">
          {mismatch} Press Rewrite to adapt it.
        </p>
      )}
      <details className="small prompt-guide">
        <summary title={`Tips the prompt is written by. They are reviewed with each app update`}>
          What {guide.name} {guide === PROMPT_GUIDES.general ? 'like' : 'likes'} <span className="muted">· checked {guide.reviewed}</span>
        </summary>
        <ul>
          {guide.tips.map((t) => (
            <li key={t}>{t}</li>
          ))}
        </ul>
        <p className="muted">
          Last change, {guide.updated}: {guide.whatChanged}
        </p>
      </details>
      <p className="muted small">
        {model === 'fal'
          ? falSpec && usesScenes(falSpec, values)
            ? 'The clip is made from the scenes in the settings, each with its own prompt; the prompt above is not sent.'
            : !info.guide
              ? `${info.name} can’t follow the Blender camera move, so describe the move in the prompt.`
              : noGuide
                ? `No Blender camera move is sent, so ${info.name} works from the photos and prompt alone: describe the camera move in the prompt.`
                : `${info.name} gets the Blender camera move as a reference video, named ${falSpec ? falFileName(falSpec, 'video', 1) : 'Video 1'} in the prompt.`
          : model === 'wan'
            ? noGuide
              ? 'No Blender camera move is sent, so Wan 3.0 works from the photos and prompt alone: describe the camera move in the prompt.'
              : 'Wan 3.0 takes the guide video as Video 1 and the photos as Image 1, Image 2…: it keeps the guide’s framing, move and timing, and puts the people and places from the photos into it.'
            : model === 'seedance'
              ? noGuide
                ? 'No Blender camera move is sent, so Seedance works from the photos and prompt alone: describe the camera move in the prompt.'
                : 'Seedance follows the guide video’s camera and keeps faces and places close to the photos.'
              : 'LTX follows the guide video’s camera move. It starts the clip on the first frame (or reference 1), so pick a picture framed like the shot’s opening, such as the scene reference the set was built from. It can’t copy faces from several photos the way Seedance can. ' +
                GUIDE_FOLLOW_INFO[shot.guideFollow ?? 'layout'].help +
                (noGuide
                  ? ''
                  : shot.walker
                    ? ' The walking figure goes with it as a pose skeleton, so the person walks like it.'
                    : ' To steer how a person walks, add a walking figure in the 3D preview (Figure: Add here).')}{' '}
        {seconds}s clip.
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

      {endpoint && falSpec && settings && (
        <FalSettings
          key={endpoint}
          name={model === 'fal' ? falName : modelName}
          spec={falSpec}
          values={own}
          kept={kept}
          app={appValues}
          files={{ photos: allPhotos, pick: (media) => window.storyframe.falPickFile(root, media) }}
          prompt={shot.prompt}
          price={picked?.price}
          onChange={saveSettings}
          onKeep={(v) => void keepSettings(v)}
        />
      )}
      {endpoint && !falSpec && (
        <p className={specError ? 'error small' : 'muted small'} role="status">
          {specError ?? 'Reading the generator’s settings from fal.ai…'}{' '}
          {specError && (
            <button className="link small" title="Read the settings from fal.ai again" onClick={() => readSpec(endpoint)}>
              Try again
            </button>
          )}
        </p>
      )}
      <div className="small">
        Photos to send <span className="muted">{info.maxImages ? `(${sending} of up to ${info.maxImages})` : '(this generator takes none)'}</span>
      </div>
      <div className="frame-slots">
        {frameSlot('firstFrame', 'First frame')}
        {frameSlot('lastFrame', 'Last frame')}
        {refs.map((ref, i) => (
          <div key={ref} className="frame-slot">
            {slotName(ref, `Reference ${i + 1}`)}
            {picture(ref, `Reference ${i + 1}`)}
            {placeMenu(ref)}
          </div>
        ))}
      </div>
      <p className="muted small">
        {plan && falSpec
          ? falPhotoText(info.name, falSpec)
          : !info.frames
            ? `${info.name} can’t open or end a clip on a set picture, so photos picked as first or last frame go as references. It takes up to ${info.maxImages} photos.`
            : info.references
              ? `First and last frame are optional: ${info.name} opens and ends the clip on them. They count toward its ${info.maxImages} photos. Use each photo’s menu to change what it is.`
              : `${info.name} opens the clip on the first frame and steers it to end on the last frame. It doesn’t take other references.`}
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
              const at = photoPlace(shot, ref)
              return (
                <button
                  key={ref}
                  className={`ref-thumb ${at ? 'on' : ''}`}
                  title={at ? `${placeName(at)} of this shot. Click to take it out.` : `Click to add this photo as reference ${refs.length + 1}`}
                  onClick={() => toggle(ref)}
                >
                  <img src={p.url} alt={p.file} loading="lazy" />
                  {typeof at === 'number' && <span className="ref-n">{at}</span>}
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
              `${noGuide ? 'Send the prompt and photos' : 'Render the guide video, send it with the prompt and photos'} to ${modelName}, and add the clip to the takes`
            }
            onClick={() => void generate()}
          >
            Generate with {modelName}
          </button>
        )}
        <span className={cost !== 'reading' && cost?.low != null ? 'clip-cost' : 'muted small'} title={costTitle} aria-live="polite">
          {costText}
        </span>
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

/** The cost beside the Generate button. */
function clipCostText(cost: ClipCost | null): string {
  if (!cost || cost.low === null || cost.high === null) return 'Cost not known before it runs'
  if (cost.atLeast) return `At least ${money(cost.low)}`
  const low = money(cost.low)
  const high = money(cost.high)
  return low === high ? `About ${low}` : `About ${low} to ${high}`
}

/** What the picked generator does with the shot's photos. */
function falPhotoText(name: string, spec: FalSpec): string {
  const r = falRoles(spec)
  if (!r.first && !r.last && !r.refs && !r.elements)
    return `${name} works from the prompt alone in this mode. Pick First frame or References beside its name, where it has them, to send photos.`
  const parts: string[] = []
  if (r.first)
    parts.push(
      `${name} opens the clip on the first frame${r.first.required ? ' (needed)' : ''}${r.last ? ` and ends it on the last frame${r.last.required ? ' (needed)' : ''}` : ''}.`
    )
  else if (r.last) parts.push(`${name} ends the clip on the last frame.`)
  if (r.refs) {
    parts.push(r.refs.max ? `It takes up to ${r.refs.max} reference photo${r.refs.max === 1 ? '' : 's'}.` : 'It takes reference photos; fal.ai gives no limit.')
    if (!r.first && !r.last) parts.push('Photos picked as first or last frame go with them, and the prompt says which is which.')
  }
  if (r.elements)
    parts.push(`Two or more photos of the same character go together as one element, the first as the front view (up to ${r.elements.max} characters).`)
  return parts.join(' ')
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
      <div className="small">
        fal.ai billing key (only reads the balance shown at the top right) ·{' '}
        {settings.hasFalBillingKey ? <span className="ok">key saved</span> : <span className="muted">no key</span>}
      </div>
      <FalBillingKey
        saved={settings.hasFalBillingKey}
        onSaved={() => {
          void window.storyframe.videoSettings().then(onChange)
        }}
      />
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
