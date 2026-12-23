import { promises as fs } from 'node:fs'
import path from 'node:path'
import {
  GUIDE_FOLLOW_INFO,
  LTX_SIZES,
  LTX_SIZE_PX,
  ltxFrameSide,
  REF_PHOTO,
  SEEDANCE_ENDPOINTS,
  SEEDANCE_SERVICES,
  SEEDANCE_TIERS,
  SEEDANCE_TIER_NAME,
  VIDEO_MODEL_INFO,
  WAN_DEFAULT_RESOLUTION,
  WAN_ENDPOINT,
  WAN_RESOLUTIONS,
  clipSeconds,
  composePrompt,
  estimateCost,
  shotPhotos,
  withoutGuide,
  splitRef,
  type LtxSize,
  type SeedanceService,
  type SeedanceTier,
  type VideoModel,
  type WanResolution
} from '../../shared/video'
import {
  MEDIA_REF,
  composeFalPrompt,
  falFileName,
  falExtras,
  falInfo,
  falInput,
  falMissing,
  falPhotos,
  falRoles,
  falSeconds,
  isFalId,
  mapFalMedia,
  mergeFalInput,
  parseFalSettings,
  usesScenes,
  type FalPhotoPlan,
  type FalSettings,
  type FalSpec,
  type FalValues
} from '../../shared/fal'
import type { FalModels } from './falCatalog'
import type { Shot } from '../../shared/shots'
import { falTextPrice } from '../../shared/falPrice'
import type { ClipCost, FalBalance, VideoProgress, VideoSettingsView } from '../../shared/types'
import {
  ClipStillThere,
  falBalance,
  falEstimate,
  falUpload,
  finishJob,
  generateFal,
  generateLtx,
  generateSeedance,
  generateSeedanceAivideoapi,
  generateWan,
  ltxHealth,
  parsePendingJob,
  seedanceInput,
  wanInput,
  type Fetch,
  type GenerateResult,
  type MediaFile,
  type PendingJob
} from './services'
import { PROMPT_GUIDES, cleanPrompt, promptGuideId, promptRequest, writtenFor, type PromptWrittenFor } from '../../shared/promptGuides'
import { walkerFrames } from '../../shared/walker'

/** What Video Generating App keeps in settings.json under "video". Keys are encrypted with safeStorage. */
export interface StoredVideoSettings {
  falKey?: string
  /** Reads the fal.ai balance; never used to make a clip. */
  falBillingKey?: string
  aivideoapiKey?: string
  seedanceService?: SeedanceService
  runpodKey?: string
  runpodEndpoint?: string
  ltxSize?: LtxSize
  seedanceTier?: SeedanceTier
  seedanceAudio?: boolean
  wanResolution?: WanResolution
  wanAudio?: boolean
  /** Settings to start every shot with, by fal.ai endpoint. */
  falDefaults?: FalSettings
}

export interface VideoDeps {
  fetch: Fetch
  encrypt(text: string): string
  decrypt(blob: string): string
  readSettings(): Promise<StoredVideoSettings>
  writeSettings(s: StoredVideoSettings): Promise<void>
  /** The shot as saved, its label, and its scene's photo notes. */
  shot(root: string, sceneId: string, shotId: string): Promise<{ shot: Shot; label: string; referencesDir: string }>
  /** Renders the shot's quick guide video (the Export shot render) and returns the animation.mp4 path. */
  guideVideo(root: string, sceneId: string, shotId: string): Promise<string>
  /** A photo, shrunk to at most `max` px on its long side, as JPEG; null if it cannot be read. */
  shrinkImage(data: Buffer, max: number): Buffer | null
  /** The scene's title and text, for writing a prompt. */
  scene?(root: string, sceneId: string): Promise<{ title: string; text: string }>
  /** Asks the agent the user picked one question, outside its chat. */
  ask?(system: string, text: string, images: { mime: string; data: string }[], signal: AbortSignal): Promise<string>
  /** Whether that agent can be shown pictures. */
  seesPictures?(): boolean
  /** fal.ai's generators and their settings. */
  falModels?: Pick<FalModels, 'spec' | 'model'>
  /** Files a finished clip as the shot's next take. */
  addTake(root: string, sceneId: string, info: { shotId: string; label: string; engine: string; prompt: string }, file: string): Promise<unknown>
  tempFile(ext: string): string
  /** An empty text means the shot is done (or failed). */
  progress(p: VideoProgress): void
  /** Time between status checks, in ms (tests use 0). */
  pollMs?: number
}

interface FalShot {
  id: string
  spec: FalSpec
  name: string
  plan: FalPhotoPlan
  values: FalValues
  /** Whether the clip comes with sound. */
  sound: boolean
}

/** The photos that are sent, in order, and which of them open and close the clip. */
const falPicks = (plan: FalPhotoPlan): { refs: string[]; first?: string; last?: string } => ({
  refs: [...new Set([plan.first, ...plan.refs, ...plan.elements.flatMap((e) => e.photos), plan.last].filter((r): r is string => !!r))],
  first: plan.first,
  last: plan.last
})

const MEDIA_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
  '.ogg': 'audio/ogg',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain'
}

const NOTE_LIMIT = 600
/** Pictures shown to the agent writing a prompt: enough for the people and the place, small enough to be quick. */
const PROMPT_PICTURES = 6
const PROMPT_PICTURE_SIDE = 768
const PROMPT_TIMEOUT_MS = 5 * 60_000

/** Where clips a service is still making are written down, inside the project's Generated folder. */
const UNFINISHED = 'Unfinished'
/** After this long a clip that still can't be fetched is given up; its job id stays in Generated. */
const UNFINISHED_DAYS = 30

interface ClipTake {
  shotId: string
  label: string
  engine: string
  prompt: string
}

/** Generated/Unfinished/<clip>.json: enough to fetch the clip and file it after the app was closed. */
interface UnfinishedClip {
  sceneId: string
  take: ClipTake
  record: Record<string, unknown>
  job: PendingJob
}

function parseUnfinished(text: string): UnfinishedClip | null {
  try {
    const o = JSON.parse(text) as Partial<UnfinishedClip> | null
    const job = parsePendingJob(o?.job)
    const t = o?.take
    if (!job || !t || typeof o.sceneId !== 'string' || typeof t.shotId !== 'string' || typeof t.label !== 'string' || typeof t.engine !== 'string') return null
    return {
      sceneId: o.sceneId,
      take: { shotId: t.shotId, label: t.label, engine: t.engine, prompt: String(t.prompt ?? '') },
      record: o.record && typeof o.record === 'object' ? o.record : {},
      job
    }
  } catch {
    return null
  }
}

type OnQueued = (job: PendingJob) => Promise<void>

export class VideoService {
  private running = new Map<string, AbortController>()
  private writing = new Map<string, AbortController>()
  /** The Unfinished files of clips being waited for right now. */
  private held = new Set<string>()

  constructor(private deps: VideoDeps) {}

  async settings(): Promise<VideoSettingsView> {
    const s = await this.deps.readSettings()
    return {
      hasFalKey: !!s.falKey,
      hasFalBillingKey: !!s.falBillingKey,
      hasAivideoapiKey: !!s.aivideoapiKey,
      hasRunpodKey: !!s.runpodKey,
      runpodEndpoint: s.runpodEndpoint ?? '',
      ltxSize: s.ltxSize ?? '720p',
      seedanceService: s.seedanceService ?? 'fal',
      seedanceTier: s.seedanceTier ?? 'standard',
      seedanceAudio: !!s.seedanceAudio,
      wanResolution: s.wanResolution ?? WAN_DEFAULT_RESOLUTION,
      wanAudio: !!s.wanAudio,
      falDefaults: s.falDefaults ?? {}
    }
  }

  async update(patch: {
    falKey?: string | null
    falBillingKey?: string | null
    aivideoapiKey?: string | null
    runpodKey?: string | null
    runpodEndpoint?: string
    ltxSize?: LtxSize
    seedanceService?: SeedanceService
    seedanceTier?: SeedanceTier
    seedanceAudio?: boolean
    wanResolution?: WanResolution
    wanAudio?: boolean
    falDefaults?: { id: string; values: FalValues | null }
  }): Promise<VideoSettingsView> {
    const s = { ...(await this.deps.readSettings()) }
    const setKey = (field: 'falKey' | 'falBillingKey' | 'aivideoapiKey' | 'runpodKey', v: string | null | undefined): void => {
      if (v === undefined) return
      if (v && v.trim()) s[field] = this.deps.encrypt(v.trim())
      else delete s[field]
    }
    setKey('falKey', patch.falKey)
    setKey('falBillingKey', patch.falBillingKey)
    setKey('runpodKey', patch.runpodKey)
    setKey('aivideoapiKey', patch.aivideoapiKey)
    if ((SEEDANCE_SERVICES as readonly unknown[]).includes(patch.seedanceService)) s.seedanceService = patch.seedanceService
    if ((LTX_SIZES as readonly unknown[]).includes(patch.ltxSize)) s.ltxSize = patch.ltxSize
    if (typeof patch.runpodEndpoint === 'string') s.runpodEndpoint = patch.runpodEndpoint.trim().slice(0, 200)
    if ((SEEDANCE_TIERS as readonly unknown[]).includes(patch.seedanceTier)) s.seedanceTier = patch.seedanceTier
    if (typeof patch.seedanceAudio === 'boolean') s.seedanceAudio = patch.seedanceAudio
    if ((WAN_RESOLUTIONS as readonly unknown[]).includes(patch.wanResolution)) s.wanResolution = patch.wanResolution
    if (typeof patch.wanAudio === 'boolean') s.wanAudio = patch.wanAudio
    if (patch.falDefaults && isFalId(patch.falDefaults.id)) {
      const { [patch.falDefaults.id]: _, ...others } = s.falDefaults ?? {}
      s.falDefaults = { ...others, ...parseFalSettings({ [patch.falDefaults.id]: patch.falDefaults.values }) }
    }
    await this.deps.writeSettings(s)
    return this.settings()
  }

  /** The credit left on the fal.ai account. Without a billing key, the generating key is tried: some may read it too. */
  async balance(): Promise<FalBalance> {
    const s = await this.deps.readSettings()
    const blob = s.falBillingKey ?? s.falKey
    if (!blob) return { state: 'none' }
    try {
      return { state: 'ok', ...(await falBalance(this.deps.fetch, this.deps.decrypt(blob))) }
    } catch (e) {
      // A key that is only for making clips is no error: the billing key is simply still missing.
      if (!s.falBillingKey) return { state: 'none' }
      return { state: 'error', text: e instanceof Error ? e.message : String(e) }
    }
  }

  /**
   * What the shot's next clip will cost. fal.ai prices the request the app would send (files stand in as made-up
   * addresses, nothing is uploaded or charged); where it can't, its published price is worked out for the clip.
   */
  async cost(shot: Shot): Promise<ClipCost> {
    const s = await this.deps.readSettings()
    const model: VideoModel = shot.videoModel ?? 'seedance'
    const fal = model === 'fal' ? await this.falShot(shot, s) : null
    const info = fal ? falInfo(fal, fal.spec) : VIDEO_MODEL_INFO[model]
    const guide = !withoutGuide(model, shot, info)
    const tier = s.seedanceTier ?? 'standard'
    const endpoint = fal?.id ?? (model === 'wan' ? WAN_ENDPOINT : model === 'seedance' && s.seedanceService !== 'aivideoapi' ? SEEDANCE_ENDPOINTS[tier] : null)
    const own = (seconds: number, wanResolution = s.wanResolution): ClipCost => ({
      ...estimateCost(model, seconds, { service: s.seedanceService, tier, ltxSize: s.ltxSize, noVideo: !guide, wanResolution }),
      from: 'list'
    })
    if (!endpoint) return own(clipSeconds(model, shot.length))

    const file = (name: string): string => `https://v3b.fal.media/files/b/estimate/${name}`
    const video = guide ? file('guide.mp4') : undefined
    const spec = fal?.spec ?? (await this.deps.falModels?.spec(endpoint).catch(() => undefined))
    const values: FalValues = { ...s.falDefaults?.[endpoint], ...shot.falSettings?.[endpoint] }
    const extras = spec
      ? await mapFalMedia(spec, falExtras(spec, values), async (ref) => (/^https:\/\//.test(ref) ? ref : file(`setting${path.extname(ref) || '.jpg'}`)))
      : {}
    const prompt = shot.prompt?.trim() || shot.description?.trim() || 'A scene'
    let input: FalValues
    if (fal) {
      const { plan } = fal
      input = falInput(fal.spec, {
        prompt,
        plan,
        files: {
          first: plan.first && file('first.jpg'),
          last: plan.last && file('last.jpg'),
          refs: plan.refs.map((_, i) => file(`${i + 1}.jpg`)),
          elements: plan.elements.map((e, n) => ({ name: e.name, photos: e.photos.map((_, i) => file(`${n + 1}-${i + 1}.jpg`)) })),
          video
        },
        length: shot.length,
        extras
      })
    } else {
      const images = shotPhotos(model, shot).refs.map((_, i) => file(`${i + 1}.jpg`))
      const job = { prompt, seconds: clipSeconds(model, shot.length) }
      input = mergeFalInput(
        model === 'wan'
          ? wanInput(job, video ?? null, images, { resolution: s.wanResolution, audio: s.wanAudio })
          : seedanceInput(job, video ?? null, images, { audio: s.seedanceAudio }),
        extras
      )
    }

    const seconds = fal ? falSeconds(fal.spec, shot.length, values) : parseFloat(String(input.duration)) || clipSeconds(model, shot.length)
    const audioField = spec && falRoles(spec).audio
    const resolution = String(input.resolution ?? spec?.fields.find((f) => f.key === 'resolution')?.default ?? '') || undefined
    const price = (await this.deps.falModels?.model(endpoint).catch(() => undefined))?.price ?? ''
    const listed = (): number | null => {
      // The guide is as long as the shot, whatever length the clip is.
      if (model === 'wan')
        return own(
          seconds,
          WAN_RESOLUTIONS.find((r) => r === resolution)
        ).low
      return falTextPrice(price, { seconds, resolution, audio: !!audioField && input[audioField.key] === true, videoSeconds: guide ? shot.length : 0 })
    }
    let list = listed()
    if (list === null && model === 'seedance' && resolution === '720p' && tier === 'standard') list = own(seconds).low

    const blob = s.falKey ?? s.falBillingKey
    const quote = blob ? await this.quote(this.deps.decrypt(blob), endpoint, input) : null
    if (quote && !quote.partial && quote.total !== null) {
      // fal can't measure the guide before it is rendered. If its figure looks like it left the guide out, say so as a range.
      const full = guide && list !== null && quote.subtotal ? list * (quote.total / quote.subtotal) : quote.total
      return { low: quote.total, high: full > quote.total * 1.05 ? full : quote.total, from: 'fal' }
    }
    if (list !== null) return { low: list, high: list, from: 'list' }
    if (quote?.subtotal) return { low: quote.subtotal, high: quote.subtotal, from: 'fal', atLeast: true }
    return { low: null, high: null, from: 'list' }
  }

  private quotes = new Map<string, { at: number; quote: Awaited<ReturnType<typeof falEstimate>> }>()

  /** fal.ai's price for a request, kept for ten minutes; null when it has none. */
  private async quote(key: string, endpoint: string, input: FalValues): Promise<Awaited<ReturnType<typeof falEstimate>>> {
    const id = JSON.stringify([endpoint, input])
    const kept = this.quotes.get(id)
    if (kept && Date.now() - kept.at < 10 * 60_000) return kept.quote
    try {
      const quote = await falEstimate(this.deps.fetch, key, endpoint, input)
      if (this.quotes.size > 200) this.quotes.clear()
      this.quotes.set(id, { at: Date.now(), quote })
      return quote
    } catch {
      return null
    }
  }

  /** Checks the LTX endpoint with the saved key. */
  async checkLtx(): Promise<string> {
    const s = await this.deps.readSettings()
    if (!s.runpodKey || !s.runpodEndpoint) throw new Error('Add your RunPod API key and endpoint id first')
    const h = await ltxHealth(this.deps.fetch, { key: this.deps.decrypt(s.runpodKey), endpointId: s.runpodEndpoint })
    return `Connected. ${h.running} running, ${h.idle + h.ready} ready.`
  }

  cancel(shotId?: string): void {
    for (const [id, c] of this.running) if (!shotId || id === shotId) c.abort()
  }

  isRunning(shotId: string): boolean {
    return this.running.has(shotId)
  }

  /** A shot's photo from the project, and its folder's notes (empty for a scene reference picture). Null data when it can't be read. */
  private async readPhoto(root: string, referencesDir: string, ref: string, side: number): Promise<{ data: Buffer | null; key: string; notes: string }> {
    const { kind, group, file } = splitRef(ref)
    const dir = kind === 'references' ? referencesDir : path.join(root, 'Photos', kind === 'characters' ? 'Characters' : 'Locations', path.basename(group))
    const data = await fs.readFile(path.join(dir, path.basename(file))).catch(() => null)
    const key = kind === 'references' ? '' : `${kind === 'characters' ? 'Characters' : 'Locations'}/${group}`
    const notes = key ? (await fs.readFile(path.join(dir, 'notes.md'), 'utf8').catch(() => '')).slice(0, NOTE_LIMIT) : ''
    return { data: data && this.deps.shrinkImage(data, side), key, notes }
  }

  /** The picked generator on fal.ai: its settings, what each photo is for, and the values the user set. */
  private async falShot(shot: Shot, s: StoredVideoSettings): Promise<FalShot> {
    if (!shot.falModel || !this.deps.falModels) throw new Error('Pick a generator for this shot first')
    const id = shot.falModel
    const spec = await this.deps.falModels.spec(id)
    const model = await this.deps.falModels.model(id)
    const values: FalValues = { ...s.falDefaults?.[id], ...shot.falSettings?.[id] }
    const audio = falRoles(spec).audio
    return {
      id,
      spec,
      name: model?.name ?? id,
      plan: falPhotos(spec, {
        refPhotos: (shot.refPhotos ?? []).filter((r) => REF_PHOTO.test(r)),
        firstFrame: shot.firstFrame && REF_PHOTO.test(shot.firstFrame) ? shot.firstFrame : undefined,
        lastFrame: shot.lastFrame && REF_PHOTO.test(shot.lastFrame) ? shot.lastFrame : undefined
      }),
      values,
      // Without a switch for it, fal's description says whether the generator makes sound.
      sound: audio ? values[audio.key] === true : /\b(audio|sound|dialogue)\b/i.test(model?.about ?? '')
    }
  }

  /** The user's settings for an endpoint with every file in them on fal's storage. */
  private async uploadExtras(root: string, referencesDir: string, spec: FalSpec, values: FalValues, key: string, signal: AbortSignal): Promise<FalValues> {
    return mapFalMedia(spec, falExtras(spec, values), async (ref) => {
      if (/^https:\/\//.test(ref)) return ref
      if (REF_PHOTO.test(ref)) {
        const { data } = await this.readPhoto(root, referencesDir, ref, 1920)
        if (!data) throw new Error(`Could not read the photo ${ref}. It may have been moved or deleted.`)
        return falUpload(this.deps.fetch, key, { name: 'picture.jpg', mime: 'image/jpeg', data }, signal)
      }
      if (!MEDIA_REF.test(ref)) throw new Error(`${ref} is not a file of this project`)
      const file = path.join(root, 'Media', path.basename(ref))
      const data = await fs.readFile(file).catch(() => null)
      if (!data) throw new Error(`Could not read ${ref}. It may have been moved or deleted.`)
      const ext = path.extname(file).toLowerCase()
      return falUpload(this.deps.fetch, key, { name: `file${ext}`, mime: MEDIA_MIME[ext] ?? 'application/octet-stream', data }, signal)
    })
  }

  /** Has the agent write the shot's prompt (or rewrite the one it has) the way the shot's generator likes. Saves nothing. */
  async writePrompt(root: string, sceneId: string, shotId: string): Promise<{ prompt: string; promptFor: PromptWrittenFor }> {
    if (!this.deps.ask) throw new Error('No agent is set up to write prompts')
    if (this.writing.has(shotId)) throw new Error('This prompt is already being written')
    const ctrl = new AbortController()
    this.writing.set(shotId, ctrl)
    let late = false
    const timer = setTimeout(() => ((late = true), ctrl.abort()), PROMPT_TIMEOUT_MS)
    try {
      const { shot, referencesDir } = await this.deps.shot(root, sceneId, shotId)
      if (!shot.description.trim() && !shot.quote?.trim() && !shot.prompt?.trim())
        throw new Error('Say what happens in the shot first, in its description or as a rough prompt')
      const model: VideoModel = shot.videoModel ?? 'seedance'
      const s = await this.deps.readSettings()
      const guide = promptGuideId(model, s.seedanceTier, shot.falModel)
      const fal = model === 'fal' ? await this.falShot(shot, s) : null
      const { refs, first, last } = fal ? falPicks(fal.plan) : shotPhotos(model, shot)
      const notes: Record<string, string> = {}
      const images: { mime: string; data: string }[] = []
      const pictures: string[] = []
      const sees = this.deps.seesPictures?.() ?? true
      // LTX has no photo list; its first and last frames are what it sees.
      const all = refs.length ? refs : [...new Set([first, last].filter((r): r is string => !!r))]
      for (const [i, ref] of all.entries()) {
        const photo = await this.readPhoto(root, referencesDir, ref, PROMPT_PICTURE_SIDE)
        if (photo.key) notes[photo.key] = photo.notes
        if (!photo.data || !sees || images.length >= PROMPT_PICTURES) continue
        images.push({ mime: 'image/jpeg', data: photo.data.toString('base64') })
        const { kind, group } = splitRef(ref)
        const role = [ref === first && 'the first frame', ref === last && 'the last frame'].filter(Boolean).join(' and ')
        // The number the prompt calls it by: on fal.ai only plain references have one.
        const n = fal ? fal.plan.refs.indexOf(ref) + 1 : refs.length ? i + 1 : 0
        pictures.push(
          [n ? (fal ? falFileName(fal.spec, 'image', n) : `Image ${n}`) : '', kind === 'references' ? 'a scene reference' : group, role]
            .filter(Boolean)
            .join(', ')
        )
      }
      // One entry per generator, so a new one has to say. LTX always makes sound with the picture.
      const own = (id: string, key: string, set: boolean | undefined): boolean => {
        const v = shot.falSettings?.[id]?.[key] ?? s.falDefaults?.[id]?.[key]
        return typeof v === 'boolean' ? v : !!set
      }
      const sound: Record<VideoModel, boolean> = {
        seedance: own(SEEDANCE_ENDPOINTS[s.seedanceTier ?? 'standard'], 'generate_audio', s.seedanceAudio),
        wan: own(WAN_ENDPOINT, 'audio', s.wanAudio),
        ltx: true,
        fal: !!fal && fal.sound
      }
      const scene = await this.deps.scene?.(root, sceneId)
      const { system, text } = promptRequest({
        model,
        tier: s.seedanceTier,
        shot,
        seconds: fal ? falSeconds(fal.spec, shot.length, fal.values) : clipSeconds(model, shot.length),
        audio: sound[model],
        refs,
        first,
        last,
        notes,
        sceneTitle: scene?.title,
        sceneText: scene?.text,
        pictures,
        fal: fal
          ? {
              id: fal.id,
              name: fal.name,
              info: falInfo(fal, fal.spec),
              promptHelp: falRoles(fal.spec).prompt?.help,
              key: composeFalPrompt(fal.spec, {
                prompt: '',
                plan: fal.plan,
                notes,
                video: !withoutGuide('fal', shot, falInfo(fal, fal.spec)),
                first: shot.firstFrame,
                last: shot.lastFrame
              }).trim()
            }
          : undefined
      })
      const prompt = cleanPrompt(await this.deps.ask(system, text, images, ctrl.signal))
      if (!prompt) throw new Error(`The agent sent back no prompt for ${PROMPT_GUIDES[guide].name}. Try again.`)
      return { prompt, promptFor: writtenFor(guide) }
    } catch (e) {
      if (late) throw new Error('The agent took too long. Try again.')
      if (ctrl.signal.aborted) throw new Error('Cancelled')
      throw e
    } finally {
      clearTimeout(timer)
      this.writing.delete(shotId)
    }
  }

  cancelPrompt(shotId: string): void {
    this.writing.get(shotId)?.abort()
  }

  /** Renders the guide, sends prompt, guide and photos to the shot's model, and files the clip as a take. */
  async generate(root: string, sceneId: string, shotId: string): Promise<unknown> {
    if (this.running.has(shotId)) throw new Error('This shot is already being generated')
    const ctrl = new AbortController()
    this.running.set(shotId, ctrl)
    const status = (text: string): void => this.deps.progress({ sceneId, shotId, text })
    try {
      const { shot, label, referencesDir } = await this.deps.shot(root, sceneId, shotId)
      const model: VideoModel = shot.videoModel ?? 'seedance'
      if (model === 'fal') return await this.generateOnFal(root, sceneId, shotId, { shot, label, referencesDir }, ctrl.signal, status)
      const info = VIDEO_MODEL_INFO[model]
      if (!shot.prompt?.trim()) throw new Error('Write a prompt for this shot first')
      // LTX "No guide", or a Seedance shot with no camera: no guide video, just the photos and prompt.
      const noGuide = withoutGuide(model, shot)
      const figureOnly = model === 'ltx' && shot.guideFollow === 'figure'
      if (!shot.camera && !noGuide) throw new Error("Set the shot's camera in the 3D preview first; it becomes the guide video")
      if (figureOnly && !shot.walker) throw new Error('Place the walking figure in the 3D preview first (Figure start and Figure end)')
      // The walking figure goes to LTX as a pose skeleton, seen through the shot's camera.
      const pose = model === 'ltx' && !noGuide && shot.walker && shot.camera ? walkerFrames(shot.walker, shot.camera, shot.length) : undefined
      const s = await this.deps.readSettings()
      const engine = model === 'seedance' ? SEEDANCE_TIER_NAME[s.seedanceTier ?? 'standard'] : info.name
      const viaAivideoapi = model === 'seedance' && s.seedanceService === 'aivideoapi'
      if (model === 'wan' && !s.falKey) throw new Error('Add your fal.ai API key in Video settings first: Wan 3.0 runs on fal.ai')
      if (model === 'seedance' && !s.falKey)
        throw new Error(
          viaAivideoapi
            ? 'Add your fal.ai API key in Video settings first: it stores the files aivideoapi.ai reads'
            : 'Add your fal.ai API key in Video settings first'
        )
      if (viaAivideoapi && !s.aivideoapiKey) throw new Error('Add your aivideoapi.ai API key in Video settings first')
      if (model === 'ltx' && (!s.runpodKey || !s.runpodEndpoint)) throw new Error('Add your RunPod API key and LTX endpoint id in Video settings first')

      const ok = (r?: string): string | undefined => (r && REF_PHOTO.test(r) ? r : undefined)
      const pick = shotPhotos(model, {
        refPhotos: (shot.refPhotos ?? []).filter((r) => REF_PHOTO.test(r)),
        firstFrame: ok(shot.firstFrame),
        lastFrame: ok(shot.lastFrame)
      })
      const { refs, first, last } = pick
      const notes: Record<string, string> = {}
      // Seedance's reference photos go at 1280 px. LTX's first and last frames become frames of the clip, so they
      // go at the output size: shrinking them to 1280 left a 1080p clip with only 720p worth of starting detail.
      const load = async (ref: string, name: string, side = 1280): Promise<MediaFile> => {
        const photo = await this.readPhoto(root, referencesDir, ref, side)
        if (!photo.data) throw new Error(`Could not read the photo ${ref}. It may have been moved or deleted.`)
        if (photo.key) notes[photo.key] = photo.notes
        return { name, mime: 'image/jpeg', data: photo.data }
      }
      const images: MediaFile[] = []
      for (const ref of refs) images.push(await load(ref, `${images.length + 1}.jpg`))
      const frameSide = ltxFrameSide(s.ltxSize ?? '720p')
      const firstFrame = model === 'ltx' && first ? await load(first, 'first.jpg', frameSide) : undefined
      const lastFrame = model === 'ltx' && last ? await load(last, 'last.jpg', frameSide) : undefined

      let video: MediaFile | undefined
      if (!noGuide && !figureOnly) {
        status('Rendering the guide video in Blender')
        const guidePath = await this.deps.guideVideo(root, sceneId, shotId)
        if (ctrl.signal.aborted) throw new Error('Cancelled')
        video = { name: `${label}_guide.mp4`, mime: 'video/mp4', data: await fs.readFile(guidePath) }
      }
      const prompt = composePrompt({ prompt: shot.prompt, model, refs, notes, first, last, video: !!video })
      const guideStrength = model === 'ltx' ? GUIDE_FOLLOW_INFO[shot.guideFollow ?? 'layout'].strength : undefined
      // Seedance and Wan on fal.ai take the rest of their settings from the shot too.
      const endpoint = model === 'wan' ? WAN_ENDPOINT : model === 'seedance' && !viaAivideoapi ? SEEDANCE_ENDPOINTS[s.seedanceTier ?? 'standard'] : null
      const values = endpoint ? { ...s.falDefaults?.[endpoint], ...shot.falSettings?.[endpoint] } : {}
      const extra =
        endpoint && Object.keys(values).length && this.deps.falModels
          ? await this.uploadExtras(root, referencesDir, await this.deps.falModels.spec(endpoint), values, this.deps.decrypt(s.falKey!), ctrl.signal)
          : undefined
      const base = {
        prompt,
        video,
        images,
        firstFrame,
        lastFrame,
        guideStrength,
        pose,
        poseOnly: figureOnly,
        seconds: clipSeconds(model, shot.length),
        signal: ctrl.signal,
        onStatus: status,
        pollMs: this.deps.pollMs
      }

      const record = {
        shot: label,
        shot_id: shotId,
        model: engine,
        ...(model === 'seedance' ? { service: viaAivideoapi ? 'aivideoapi.ai' : 'fal.ai' } : {}),
        ...(model === 'wan' ? { service: 'fal.ai', resolution: s.wanResolution ?? WAN_DEFAULT_RESOLUTION } : {}),
        prompt: shot.prompt.trim(),
        prompt_guide: shot.promptFor ?? null,
        sent_prompt: prompt,
        photos: refs,
        first_frame: first ?? null,
        last_frame: last ?? null,
        ...(model === 'ltx' ? { guide_follow: shot.guideFollow ?? 'layout', guide_strength: guideStrength, walking_figure: pose ? shot.walker : null } : {}),
        seconds: base.seconds,
        ...(extra ? { settings: values } : {}),
        started_at: new Date().toISOString()
      }

      const run = async (onQueued: OnQueued): Promise<GenerateResult> => {
        const job = { ...base, onQueued }
        return model === 'seedance'
          ? viaAivideoapi
            ? await generateSeedanceAivideoapi(this.deps.fetch, job, {
                key: this.deps.decrypt(s.aivideoapiKey!),
                falKey: this.deps.decrypt(s.falKey!),
                tier: s.seedanceTier,
                audio: s.seedanceAudio
              })
            : await generateSeedance(this.deps.fetch, job, { key: this.deps.decrypt(s.falKey!), tier: s.seedanceTier, audio: s.seedanceAudio, extra })
          : model === 'wan'
            ? await generateWan(this.deps.fetch, job, { key: this.deps.decrypt(s.falKey!), resolution: s.wanResolution, audio: s.wanAudio, extra })
            : await generateLtx(this.deps.fetch, job, {
                key: this.deps.decrypt(s.runpodKey!),
                endpointId: s.runpodEndpoint!,
                size: LTX_SIZE_PX[s.ltxSize ?? '720p']
              })
      }

      return await this.fileClip(root, sceneId, { shotId, label, engine, prompt: shot.prompt.trim() }, model, record, run, ctrl.signal, status)
    } catch (e) {
      if (ctrl.signal.aborted) throw new Error('Cancelled')
      throw e
    } finally {
      this.running.delete(shotId)
      this.deps.progress({ sceneId, shotId, text: '' })
    }
  }

  /** Any generator picked from fal.ai's list: its request is built from its own settings (shared/fal.ts). */
  private async generateOnFal(
    root: string,
    sceneId: string,
    shotId: string,
    { shot, label, referencesDir }: { shot: Shot; label: string; referencesDir: string },
    signal: AbortSignal,
    status: (text: string) => void
  ): Promise<unknown> {
    const s = await this.deps.readSettings()
    if (!s.falKey) throw new Error('Add your fal.ai API key in Video settings first')
    const { id, spec, name, plan, values } = await this.falShot(shot, s)
    const guide = !withoutGuide('fal', shot, falInfo({ name }, spec))
    const missing = falMissing(spec, { plan, prompt: shot.prompt, guide, values })
    if (missing) throw new Error(missing)

    // Every photo is read and the prompt checked before Blender renders or anything is uploaded.
    const notes: Record<string, string> = {}
    const size = parseInt(String(values.resolution ?? spec.fields.find((f) => f.key === 'resolution')?.default ?? ''), 10)
    // Frames become part of the clip, so they go at its size; references are only looked at.
    const frameSide = Math.min(2560, Math.max(1280, Math.round(((size >= 100 ? size : size === 4 ? 2160 : 720) * 16) / 9)))
    const read = async (ref: string, side: number): Promise<Buffer> => {
      const photo = await this.readPhoto(root, referencesDir, ref, side)
      if (!photo.data) throw new Error(`Could not read the photo ${ref}. It may have been moved or deleted.`)
      if (photo.key) notes[photo.key] = photo.notes
      return photo.data
    }
    const photos = new Map<string, Buffer>()
    for (const ref of falPicks(plan).refs) photos.set(ref, await read(ref, ref === plan.first || ref === plan.last ? frameSide : 1280))

    const limit = falRoles(spec).prompt?.maxLength ?? Infinity
    const write = (withNotes: boolean): string =>
      composeFalPrompt(spec, { prompt: shot.prompt ?? '', plan, notes: withNotes ? notes : {}, video: guide, first: shot.firstFrame, last: shot.lastFrame })
    const scenes = usesScenes(spec, values)
    let prompt = write(true)
    if (prompt.length > limit) prompt = write(false)
    if (prompt.length > limit && !scenes)
      throw new Error(`${name} takes prompts of at most ${limit} characters; this one is ${prompt.length} with the lines about its photos. Shorten it.`)

    const key = this.deps.decrypt(s.falKey)
    let video: string | undefined
    if (guide) {
      status('Rendering the guide video in Blender')
      const file = await this.deps.guideVideo(root, sceneId, shotId)
      if (signal.aborted) throw new Error('Cancelled')
      status('Uploading the guide video')
      video = await falUpload(this.deps.fetch, key, { name: `${label}_guide.mp4`, mime: 'video/mp4', data: await fs.readFile(file) }, signal)
    }
    const urls = new Map<string, string>()
    for (const [ref, data] of photos) {
      status(`Uploading photo ${urls.size + 1} of ${photos.size}`)
      urls.set(ref, await falUpload(this.deps.fetch, key, { name: `${urls.size + 1}.jpg`, mime: 'image/jpeg', data }, signal))
    }
    const url = (ref: string): string => urls.get(ref)!
    const extras = await this.uploadExtras(root, referencesDir, spec, values, key, signal)
    const input = falInput(spec, {
      prompt,
      plan,
      files: {
        first: plan.first && url(plan.first),
        last: plan.last && url(plan.last),
        refs: plan.refs.map(url),
        elements: plan.elements.map((e) => ({ name: e.name, photos: e.photos.map(url) })),
        video
      },
      length: shot.length,
      extras
    })
    const record = {
      shot: label,
      shot_id: shotId,
      model: name,
      service: 'fal.ai',
      endpoint: id,
      prompt: shot.prompt?.trim() ?? '',
      prompt_guide: shot.promptFor ?? null,
      sent_prompt: scenes ? null : prompt,
      photos: falPicks(plan).refs,
      first_frame: plan.first ?? null,
      last_frame: plan.last ?? null,
      guide_video: guide,
      seconds: falSeconds(spec, shot.length, values),
      settings: values,
      request: input,
      started_at: new Date().toISOString()
    }
    const run = (onQueued: OnQueued): Promise<GenerateResult> =>
      generateFal(this.deps.fetch, key, id, input, { signal, onStatus: status, pollMs: this.deps.pollMs, onQueued }, name)
    // A clip made from scenes has its prompts there.
    const words = shot.prompt?.trim() || shot.description
    return this.fileClip(
      root,
      sceneId,
      { shotId, label, engine: name, prompt: words },
      name.toLowerCase().replace(/[^a-z0-9.]+/g, '-'),
      record,
      run,
      signal,
      status
    )
  }

  /** Makes the clip and files it. From the moment the service has the job until the clip is in, it is written down in Generated/Unfinished. */
  private async fileClip(
    root: string,
    sceneId: string,
    take: ClipTake,
    slug: string,
    record: Record<string, unknown>,
    run: (onQueued: OnQueued) => Promise<GenerateResult>,
    signal: AbortSignal,
    status: (text: string) => void
  ): Promise<unknown> {
    const name = `${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)} ${take.label} ${slug}`
    const note = path.join(root, 'Generated', UNFINISHED, `${name}.json`)
    this.held.add(note)
    try {
      const make = (): Promise<GenerateResult> =>
        run(async (job) => {
          const clip: UnfinishedClip = { sceneId, take, record, job }
          // The job is running and may be charged, so carry on even if the note can't be written.
          try {
            await fs.mkdir(path.dirname(note), { recursive: true })
            await fs.writeFile(`${note}.tmp`, JSON.stringify(clip, null, 2))
            await fs.rename(`${note}.tmp`, note)
          } catch (e) {
            console.error('Could not write down the unfinished clip', e)
          }
        })
      return await this.keepClip(root, sceneId, take, name, record, make, signal, status)
    } finally {
      this.held.delete(note)
    }
  }

  /**
   * Waits for the clip, keeps it in <Project>/Generated with how it was made, whatever happens to the take later, and
   * files the take. Its Unfinished note goes once the clip is in or can't come any more.
   */
  private async keepClip(
    root: string,
    sceneId: string,
    take: ClipTake | null,
    name: string,
    record: Record<string, unknown>,
    run: () => Promise<GenerateResult>,
    signal: AbortSignal,
    status: (text: string) => void
  ): Promise<unknown> {
    const archive = path.join(root, 'Generated', name)
    const settle = (): Promise<void> => fs.rm(path.join(root, 'Generated', UNFINISHED, `${name}.json`), { force: true }).catch(() => undefined)
    const keep = async (more: Record<string, unknown>): Promise<void> => {
      await fs.mkdir(path.dirname(archive), { recursive: true })
      await fs.writeFile(`${archive}.json`, JSON.stringify({ ...record, ...more }, null, 2))
    }
    let result: GenerateResult
    try {
      result = await run()
    } catch (e) {
      const text = e instanceof Error ? e.message : String(e)
      if (signal.aborted) {
        await settle()
        throw e
      }
      // A clip the service made but that could not be downloaded: keep its address so it can be fetched by hand.
      const url = (e as { url?: string }).url
      if (url) await keep({ error: text, video_url: url }).catch(() => undefined)
      const saved = url ? " Its address is saved in the project's Generated folder." : ''
      if (e instanceof ClipStillThere)
        throw new ClipStillThere(`${text.replace(/\.$/, '')}. The clip was not cancelled: close and reopen the project to try again.${saved}`)
      await settle()
      throw url ? new Error(`${text}.${saved}`) : e
    }
    // The note goes only after the clip is safely on disk.
    await fs.mkdir(path.dirname(archive), { recursive: true })
    await fs.writeFile(`${archive}.mp4`, result.video)
    await keep({ job_id: result.jobId, seed: result.seed ?? null, file: path.basename(`${archive}.mp4`) })

    const tmp = this.deps.tempFile('mp4')
    try {
      if (!take) throw new Error('its shot is no longer in the list')
      await fs.mkdir(path.dirname(tmp), { recursive: true })
      await fs.copyFile(`${archive}.mp4`, tmp)
      status('Adding the clip to the takes')
      return await this.deps.addTake(root, sceneId, take, tmp)
    } catch (e) {
      throw new Error(`The clip is in the project's Generated folder, but could not be added to the takes: ${e instanceof Error ? e.message : String(e)}`)
    } finally {
      await settle()
      await fs.rm(tmp, { force: true }).catch(() => undefined)
    }
  }

  /** Picks up the clips that were still being made when the app closed. Call it when a project opens. */
  async resume(root: string): Promise<void> {
    const dir = path.join(root, 'Generated', UNFINISHED)
    const byShot = new Map<string, { note: string; clip: UnfinishedClip }[]>()
    for (const file of (await fs.readdir(dir).catch(() => [] as string[])).filter((f) => f.endsWith('.json')).sort()) {
      const note = path.join(dir, file)
      const clip = parseUnfinished(await fs.readFile(note, 'utf8').catch(() => ''))
      if (clip && !this.held.has(note)) byShot.set(clip.take.shotId, [...(byShot.get(clip.take.shotId) ?? []), { note, clip }])
    }
    await Promise.all(
      [...byShot.values()].map(async (clips) => {
        for (const { note, clip } of clips) await this.resumeOne(root, note, clip)
      })
    )
  }

  private async resumeOne(root: string, note: string, { sceneId, take, record, job }: UnfinishedClip): Promise<void> {
    const { shotId } = take
    // A clip being made for the shot right now goes first; this one waits for the next time the project opens.
    if (this.running.has(shotId) || this.held.has(note)) return
    const ctrl = new AbortController()
    this.running.set(shotId, ctrl)
    this.held.add(note)
    const name = path.basename(note, '.json')
    const status = (text: string): void => this.deps.progress({ sceneId, shotId, text })
    let label = take.label
    let outcome: VideoProgress['resumed']
    try {
      status('Picking up the clip from last time')
      const s = await this.deps.readSettings()
      // The shot may have moved in the list since, or be gone.
      const now = await this.deps.shot(root, sceneId, shotId).catch(() => null)
      label = now?.label ?? label
      const run = async (): Promise<GenerateResult> => {
        const key = { fal: s.falKey, aivideoapi: s.aivideoapiKey, runpod: s.runpodKey }[job.service]
        if (!key) throw new ClipStillThere('The API key this clip was made with is no longer in Video settings')
        return finishJob(this.deps.fetch, this.deps.decrypt(key), job, { signal: ctrl.signal, onStatus: status, pollMs: this.deps.pollMs })
      }
      await this.keepClip(root, sceneId, now && { ...take, label }, name, record, run, ctrl.signal, status)
      outcome = { ok: true, text: `The clip that was still being made for ${label} is in its takes.` }
    } catch (e) {
      if (!ctrl.signal.aborted) {
        const text = e instanceof Error ? e.message : String(e)
        outcome = { ok: false, text: `The clip that was still being made for ${label}: ${text}` }
        const old = Date.now() - Date.parse(String(record.started_at)) > UNFINISHED_DAYS * 86_400_000
        if (old) await fs.rm(note, { force: true }).catch(() => undefined)
        // Once it is no longer waited for, its job id is all there is to ask the service about it.
        const file = path.join(root, 'Generated', `${name}.json`)
        const waiting = await fs.stat(note).catch(() => null)
        if (!waiting) await fs.writeFile(file, JSON.stringify({ ...record, job_id: job.id, error: text }, null, 2), { flag: 'wx' }).catch(() => undefined)
      }
    } finally {
      this.held.delete(note)
      this.running.delete(shotId)
      this.deps.progress({ sceneId, shotId, text: '', ...(outcome ? { resumed: outcome } : {}) })
    }
  }
}
