import { promises as fs } from 'node:fs'
import path from 'node:path'
import {
  GUIDE_FOLLOW_INFO,
  LTX_SIZES,
  LTX_SIZE_PX,
  ltxFrameSide,
  REF_PHOTO,
  SEEDANCE_SERVICES,
  SEEDANCE_TIERS,
  SEEDANCE_TIER_NAME,
  VIDEO_MODEL_INFO,
  WAN_DEFAULT_RESOLUTION,
  WAN_RESOLUTIONS,
  clipSeconds,
  composePrompt,
  shotPhotos,
  withoutGuide,
  splitRef,
  type LtxSize,
  type SeedanceService,
  type SeedanceTier,
  type VideoModel,
  type WanResolution
} from '../../shared/video'
import type { Shot } from '../../shared/shots'
import type { VideoProgress, VideoSettingsView } from '../../shared/types'
import { generateLtx, generateSeedance, generateSeedanceAivideoapi, generateWan, ltxHealth, type Fetch, type MediaFile } from './services'
import { PROMPT_GUIDES, cleanPrompt, promptGuideId, promptRequest, writtenFor, type PromptWrittenFor } from '../../shared/promptGuides'
import { walkerFrames } from '../../shared/walker'

/** What Story Creator keeps in settings.json under "video". Keys are encrypted with safeStorage. */
export interface StoredVideoSettings {
  falKey?: string
  aivideoapiKey?: string
  seedanceService?: SeedanceService
  runpodKey?: string
  runpodEndpoint?: string
  ltxSize?: LtxSize
  seedanceTier?: SeedanceTier
  seedanceAudio?: boolean
  wanResolution?: WanResolution
  wanAudio?: boolean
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
  /** Files a finished clip as the shot's next take. */
  addTake(root: string, sceneId: string, info: { shotId: string; label: string; engine: string; prompt: string }, file: string): Promise<unknown>
  tempFile(ext: string): string
  /** An empty text means the shot is done (or failed). */
  progress(p: VideoProgress): void
  /** Time between status checks, in ms (tests use 0). */
  pollMs?: number
}

const NOTE_LIMIT = 600
/** Pictures shown to the agent writing a prompt: enough for the people and the place, small enough to be quick. */
const PROMPT_PICTURES = 6
const PROMPT_PICTURE_SIDE = 768
const PROMPT_TIMEOUT_MS = 5 * 60_000

export class VideoService {
  private running = new Map<string, AbortController>()
  private writing = new Map<string, AbortController>()

  constructor(private deps: VideoDeps) {}

  async settings(): Promise<VideoSettingsView> {
    const s = await this.deps.readSettings()
    return {
      hasFalKey: !!s.falKey,
      hasAivideoapiKey: !!s.aivideoapiKey,
      hasRunpodKey: !!s.runpodKey,
      runpodEndpoint: s.runpodEndpoint ?? '',
      ltxSize: s.ltxSize ?? '720p',
      seedanceService: s.seedanceService ?? 'fal',
      seedanceTier: s.seedanceTier ?? 'standard',
      seedanceAudio: !!s.seedanceAudio,
      wanResolution: s.wanResolution ?? WAN_DEFAULT_RESOLUTION,
      wanAudio: !!s.wanAudio
    }
  }

  async update(patch: {
    falKey?: string | null
    aivideoapiKey?: string | null
    runpodKey?: string | null
    runpodEndpoint?: string
    ltxSize?: LtxSize
    seedanceService?: SeedanceService
    seedanceTier?: SeedanceTier
    seedanceAudio?: boolean
    wanResolution?: WanResolution
    wanAudio?: boolean
  }): Promise<VideoSettingsView> {
    const s = { ...(await this.deps.readSettings()) }
    const setKey = (field: 'falKey' | 'aivideoapiKey' | 'runpodKey', v: string | null | undefined): void => {
      if (v === undefined) return
      if (v && v.trim()) s[field] = this.deps.encrypt(v.trim())
      else delete s[field]
    }
    setKey('falKey', patch.falKey)
    setKey('runpodKey', patch.runpodKey)
    setKey('aivideoapiKey', patch.aivideoapiKey)
    if ((SEEDANCE_SERVICES as readonly unknown[]).includes(patch.seedanceService)) s.seedanceService = patch.seedanceService
    if ((LTX_SIZES as readonly unknown[]).includes(patch.ltxSize)) s.ltxSize = patch.ltxSize
    if (typeof patch.runpodEndpoint === 'string') s.runpodEndpoint = patch.runpodEndpoint.trim().slice(0, 200)
    if ((SEEDANCE_TIERS as readonly unknown[]).includes(patch.seedanceTier)) s.seedanceTier = patch.seedanceTier
    if (typeof patch.seedanceAudio === 'boolean') s.seedanceAudio = patch.seedanceAudio
    if ((WAN_RESOLUTIONS as readonly unknown[]).includes(patch.wanResolution)) s.wanResolution = patch.wanResolution
    if (typeof patch.wanAudio === 'boolean') s.wanAudio = patch.wanAudio
    await this.deps.writeSettings(s)
    return this.settings()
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
      const guide = promptGuideId(model, s.seedanceTier)
      const { refs, first, last } = shotPhotos(model, shot)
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
        pictures.push([refs.length ? `Image ${i + 1}` : '', kind === 'references' ? 'a scene reference' : group, role].filter(Boolean).join(', '))
      }
      // One entry per generator, so a new one has to say. LTX always makes sound with the picture.
      const sound: Record<VideoModel, boolean> = { seedance: !!s.seedanceAudio, wan: !!s.wanAudio, ltx: true }
      const scene = await this.deps.scene?.(root, sceneId)
      const { system, text } = promptRequest({
        model,
        tier: s.seedanceTier,
        shot,
        seconds: clipSeconds(model, shot.length),
        audio: sound[model],
        refs,
        first,
        last,
        notes,
        sceneTitle: scene?.title,
        sceneText: scene?.text,
        pictures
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
      const job = {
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

      // Every clip is also kept in <Project>/Generated with its prompt, whatever happens to the take later.
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
      const archive = path.join(root, 'Generated', `${stamp} ${label} ${model}`)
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
        seconds: job.seconds,
        started_at: new Date().toISOString()
      }
      const keep = async (extra: Record<string, unknown>): Promise<void> => {
        await fs.mkdir(path.dirname(archive), { recursive: true })
        await fs.writeFile(`${archive}.json`, JSON.stringify({ ...record, ...extra }, null, 2))
      }

      let result: Awaited<ReturnType<typeof generateSeedance>>
      try {
        result =
          model === 'seedance'
            ? viaAivideoapi
              ? await generateSeedanceAivideoapi(this.deps.fetch, job, {
                  key: this.deps.decrypt(s.aivideoapiKey!),
                  falKey: this.deps.decrypt(s.falKey!),
                  tier: s.seedanceTier,
                  audio: s.seedanceAudio
                })
              : await generateSeedance(this.deps.fetch, job, { key: this.deps.decrypt(s.falKey!), tier: s.seedanceTier, audio: s.seedanceAudio })
            : model === 'wan'
              ? await generateWan(this.deps.fetch, job, { key: this.deps.decrypt(s.falKey!), resolution: s.wanResolution, audio: s.wanAudio })
              : await generateLtx(this.deps.fetch, job, {
                  key: this.deps.decrypt(s.runpodKey!),
                  endpointId: s.runpodEndpoint!,
                  size: LTX_SIZE_PX[s.ltxSize ?? '720p']
                })
      } catch (e) {
        // A clip the service made but that could not be downloaded: keep its address so it can be fetched by hand.
        const url = (e as { url?: string }).url
        if (url) await keep({ error: e instanceof Error ? e.message : String(e), video_url: url }).catch(() => undefined)
        throw url ? new Error(`${e instanceof Error ? e.message : String(e)}. Its address is saved in the project's Generated folder.`) : e
      }

      await fs.mkdir(path.dirname(archive), { recursive: true })
      await fs.writeFile(`${archive}.mp4`, result.video)
      await keep({ job_id: result.jobId, seed: result.seed ?? null, file: path.basename(`${archive}.mp4`) })

      const tmp = this.deps.tempFile('mp4')
      await fs.mkdir(path.dirname(tmp), { recursive: true })
      await fs.copyFile(`${archive}.mp4`, tmp)
      status('Adding the clip to the takes')
      try {
        return await this.deps.addTake(root, sceneId, { shotId, label, engine, prompt: shot.prompt.trim() }, tmp)
      } finally {
        await fs.rm(tmp, { force: true }).catch(() => undefined)
      }
    } catch (e) {
      if (ctrl.signal.aborted) throw new Error('Cancelled')
      throw e
    } finally {
      this.running.delete(shotId)
      this.deps.progress({ sceneId, shotId, text: '' })
    }
  }
}
