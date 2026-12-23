/**
 * AI video generation for a shot: which models there are, how a shot's prompt and reference photos
 * become one request, and rough costs. Pure code, used by main and the window.
 */

/** `fal` is any other generator on fal.ai: the shot's `falModel` says which, and shared/fal.ts reads what it takes. */
export const VIDEO_MODELS = ['seedance', 'wan', 'ltx', 'fal'] as const
export type VideoModel = (typeof VIDEO_MODELS)[number]

export interface VideoModelInfo {
  name: string
  service: string
  /** The most photos one clip takes, first and last frames included. */
  maxImages: number
  /** Takes a list of reference photos. False: only a first and a last frame. */
  references: boolean
  /** Can open and end the clip on set pictures. False: photos picked as first or last frame go as plain references. */
  frames: boolean
  /** Can follow the Blender camera move (the guide video). */
  guide: boolean
  minSeconds: number
  maxSeconds: number
}

/** What each generator takes. The photo menus, the counts in the shot list and what is sent all follow this table. */
export const VIDEO_MODEL_INFO: Record<VideoModel, VideoModelInfo> = {
  seedance: { name: 'Seedance 2.0', service: 'fal.ai', maxImages: 9, references: true, frames: true, guide: true, minSeconds: 4, maxSeconds: 15 },
  // Wan 3.0 reference-to-video on fal.ai: up to 10 photos and 15 s of reference video (the guide), clips of 2 to 15 s.
  wan: { name: 'Wan 3.0', service: 'fal.ai', maxImages: 10, references: true, frames: true, guide: true, minSeconds: 2, maxSeconds: 15 },
  ltx: { name: 'LTX 2.5', service: 'RunPod', maxImages: 2, references: false, frames: true, guide: true, minSeconds: 1, maxSeconds: 10 },
  // Stands in until the picked generator's own settings are read (falInfo in shared/fal.ts).
  fal: { name: 'fal.ai generator', service: 'fal.ai', maxImages: 10, references: true, frames: true, guide: true, minSeconds: 1, maxSeconds: 60 }
}

/** Takes a guide video and a list of photos (Seedance and Wan, both on fal.ai). */
export const isReferenceModel = (m: VideoModel): boolean => VIDEO_MODEL_INFO[m].references

/** Wan 3.0 output size; fal bills $0.05, $0.10 or $0.20 a second (input video seconds too). */
export const WAN_RESOLUTIONS = ['480p', '720p', '1080p'] as const
export type WanResolution = (typeof WAN_RESOLUTIONS)[number]
export const WAN_PRICE: Record<WanResolution, number> = { '480p': 0.05, '720p': 0.1, '1080p': 0.2 }
/** Clips are made at 1080p and then upscaled to 4K with Topaz Starlight: smaller drafts gain nothing after the upscale. */
export const WAN_DEFAULT_RESOLUTION: WanResolution = '1080p'

/** How closely LTX copies the guide video: its shapes and camera, or mostly its camera. */
export const GUIDE_FOLLOW = ['layout', 'loose', 'camera', 'figure', 'none'] as const
export type GuideFollow = (typeof GUIDE_FOLLOW)[number]
export const GUIDE_FOLLOW_INFO: Record<GuideFollow, { name: string; strength: number; help: string }> = {
  layout: { name: 'Shapes and camera', strength: 1, help: 'Builds real things wherever the grey set has shapes. Best when the set matches the photos.' },
  loose: { name: 'Loosely', strength: 0.6, help: 'Keeps the camera move and the rough layout, but lets the photos and prompt decide what things are.' },
  camera: {
    name: 'Camera move only',
    strength: 0.35,
    help: 'Mostly copies the camera move. The grey shapes barely show; the scene comes from the first frame and prompt.'
  },
  figure: {
    name: 'Walking figure only',
    strength: 0.75,
    help: "Sends only the walking figure's pose, not the grey set. The person walks like the figure; the scene comes from the first frame and prompt. Needs the shot's camera and a figure."
  },
  none: {
    name: 'No guide (photo and prompt)',
    strength: 0,
    help: 'Ignores the Blender set. The clip comes from the first frame and the prompt alone, so describe the camera move in the prompt. No camera or render needed.'
  }
}
/**
 * Whether the shot's AI video goes without the Blender guide video: the "Send the Blender camera
 * move" box is off, LTX is set to No guide, the generator can't follow one, or a shot for a generator
 * other than LTX has no camera.
 */
export function withoutGuide(
  model: VideoModel,
  shot: { camera?: unknown; guideFollow?: GuideFollow; guideOff?: boolean },
  info: Pick<VideoModelInfo, 'guide'> = VIDEO_MODEL_INFO[model]
): boolean {
  return !!shot.guideOff || !info.guide || (model === 'ltx' ? shot.guideFollow === 'none' : !shot.camera)
}

export const isGuideFollow = (v: unknown): v is GuideFollow => (GUIDE_FOLLOW as readonly unknown[]).includes(v)

/** Where Seedance runs: fal.ai, or aivideoapi.ai with the files stored on fal.ai (aivideoapi only takes web addresses). */
export const SEEDANCE_SERVICES = ['fal', 'aivideoapi'] as const
export type SeedanceService = (typeof SEEDANCE_SERVICES)[number]
export const SEEDANCE_TIERS = ['standard', 'fast', 'v2.5'] as const
export type SeedanceTier = (typeof SEEDANCE_TIERS)[number]
export const SEEDANCE_TIER_NAME: Record<SeedanceTier, string> = { standard: 'Seedance 2.0', fast: 'Seedance 2.0 Fast', 'v2.5': 'Seedance 2.5' }
/** Where Seedance and Wan run on fal.ai. */
export const SEEDANCE_ENDPOINTS: Record<SeedanceTier, string> = {
  standard: 'bytedance/seedance-2.0/reference-to-video',
  fast: 'bytedance/seedance-2.0/fast/reference-to-video',
  'v2.5': 'bytedance/seedance-2.5/reference-to-video'
}
export const WAN_ENDPOINT = 'alibaba/wan-3.0/reference-to-video'

/**
 * LTX output size. 1080p takes about 2.5 times the GPU time of 720p and shows far more detail full screen;
 * 1440p about 2.5 times that again, and leaves "Upscale to 4K" only a 1.5x step, so it invents far less.
 */
export const LTX_SIZES = ['720p', '1080p', '1440p'] as const
export type LtxSize = (typeof LTX_SIZES)[number]
export const LTX_SIZE_PX: Record<LtxSize, { width: number; height: number }> = {
  '720p': { width: 1280, height: 720 },
  '1080p': { width: 1920, height: 1080 },
  '1440p': { width: 2560, height: 1440 }
}

/** GPU time relative to 720p (stage 2 works on about 2.25x more of the picture per step up, attention a bit more). */
export const LTX_SIZE_COST: Record<LtxSize, number> = { '720p': 1, '1080p': 2.5, '1440p': 6 }

/**
 * Longest side to send LTX's first and last frames at. LTX crops them to the clip's shape and scales them to
 * the output size, so anything smaller than the output throws detail away; the extra quarter covers a crop
 * from a picture that is not 16:9.
 */
export const ltxFrameSide = (size: LtxSize): number => Math.round(LTX_SIZE_PX[size].width * 1.25)

export const isVideoModel = (v: unknown): v is VideoModel => (VIDEO_MODELS as readonly unknown[]).includes(v)

/**
 * A reference photo: from the Photos panel as "Characters/Mia/front.jpg" or "Locations/Court/wide.png",
 * or one of the shot's own scene reference pictures as "References/court.png".
 */
export const REF_PHOTO = /^(?:(Characters|Locations)\/[^/\\]+|References)\/[^/\\]+\.(png|jpe?g|webp|gif)$/i

export function parseRefPhotos(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined
  const list = [
    ...new Set(v.filter((p): p is string => typeof p === 'string' && REF_PHOTO.test(p) && !p.split('/').some((s) => s === '..' || s === '.')))
  ].slice(0, MAX_REF_PHOTOS)
  return list.length ? list : undefined
}

/** Seconds of video the model is asked for: the shot's length, kept inside what the model accepts. */
export function clipSeconds(model: VideoModel, length: number): number {
  const { minSeconds, maxSeconds } = VIDEO_MODEL_INFO[model]
  const raw = Number.isFinite(length) ? length : 5
  // Seedance takes whole seconds; LTX takes any length (it rounds to its own frame steps).
  const s = model === 'ltx' ? Math.round(raw * 10) / 10 : Math.round(raw)
  return Math.min(maxSeconds, Math.max(minSeconds, s))
}

/** LTX wants 8k+1 frames. */
export function ltxFrames(seconds: number, fps = 24): number {
  return Math.max(9, Math.round((seconds * fps) / 8) * 8 + 1)
}

/**
 * Rough cost in US dollars, from the services' published prices (December 2026). Seedance on fal.ai
 * bills per "video token" (width × height × fps × seconds / 1024), at a lower rate when a reference
 * video is sent. LTX on RunPod bills GPU seconds; about 90 s of an 80 GB GPU per clip, plus start-up.
 */
export function estimateCost(
  model: VideoModel,
  seconds: number,
  seedance: { service?: SeedanceService; tier?: SeedanceTier; ltxSize?: LtxSize; noVideo?: boolean; wanResolution?: WanResolution } = {}
): { low: number; high: number } {
  // fal.ai's own words on the price are shown instead: every generator bills differently.
  if (model === 'fal') return { low: 0, high: 0 }
  if (model === 'wan') {
    // Per second of clip, plus the guide video's seconds (as long as the clip).
    const c = WAN_PRICE[seedance.wanResolution ?? WAN_DEFAULT_RESOLUTION] * (seedance.noVideo ? seconds : seconds * 2)
    return { low: c, high: c }
  }
  if (model === 'seedance') {
    // Both services bill the reference video's length as well as the clip's: the guide is as long as the clip.
    const billed = seedance.noVideo ? seconds : seconds * 2
    if (seedance.service === 'aivideoapi') {
      // Credits per second at 720p with a video reference; 1 credit = $0.005.
      const credits = seedance.tier === 'fast' ? 20 : seedance.tier === 'v2.5' ? 38.78 : 25
      const c = billed * credits * 0.005
      return { low: c, high: c }
    }
    const tokens = (1280 * 720 * 24 * billed) / 1024
    // $0.014 per 1,000 tokens, times 0.6144 when a video is sent.
    const c = (tokens / 1000) * (seedance.noVideo ? 0.014 : 0.0086016)
    return { low: c, high: c }
  }
  const perSecond = 0.00116 // H100 serverless, flex worker
  const k = LTX_SIZE_COST[seedance.ltxSize ?? '720p']
  return { low: 60 * k * perSecond, high: (150 + 60 * seconds * k) * perSecond }
}

export const money = (n: number): string => (n < 1 ? `${Math.max(1, Math.round(n * 100))}¢` : `$${n.toFixed(2)}`)

export type RefKind = 'characters' | 'locations' | 'references'

/** "Characters/Mia/front.jpg" → { kind: 'characters', group: 'Mia', file: 'front.jpg' }; "References/a.png" → { kind: 'references', group: '', file: 'a.png' } */
export function splitRef(ref: string): { kind: RefKind; group: string; file: string } {
  const parts = ref.split('/')
  if (parts[0].toLowerCase() === 'references') return { kind: 'references', group: '', file: parts[1] }
  return { kind: parts[0].toLowerCase() === 'characters' ? 'characters' : 'locations', group: parts[1], file: parts[2] }
}

/**
 * The photos a shot sends, in order. Seedance gets the first frame, then the ticked photos, then the
 * last frame, at most 9 in all. LTX gets no photo list, only a first frame (the shot's own, or else
 * ticked photo 1) and an optional last frame.
 */
export function shotPhotos(
  model: VideoModel,
  shot: { refPhotos?: string[]; firstFrame?: string; lastFrame?: string }
): { refs: string[]; first?: string; last?: string } {
  const ticked = shot.refPhotos ?? []
  const { references, frames, maxImages } = VIDEO_MODEL_INFO[model]
  if (!references) return { refs: [], first: shot.firstFrame ?? ticked[0], last: shot.lastFrame }
  const { firstFrame: first, lastFrame: last } = shot
  // No set opening or ending picture: those photos still go, as plain references.
  if (!frames) return { refs: [...new Set([first, ...ticked, last].filter((r): r is string => !!r))].slice(0, maxImages) }
  const room = maxImages - (first ? 1 : 0) - (last && last !== first ? 1 : 0)
  const middle = ticked.filter((r) => r !== first && r !== last).slice(0, Math.max(0, room))
  const refs = [...new Set([...(first ? [first] : []), ...middle, ...(last ? [last] : [])])]
  return { refs, first, last }
}

/** The most photos a shot keeps besides its first and last frames: at least as many as any generator takes. */
export const MAX_REF_PHOTOS = Math.max(30, ...VIDEO_MODELS.map((m) => VIDEO_MODEL_INFO[m].maxImages))

/** A photo's place in a shot: the first frame, the last frame, or reference 1, 2, 3… */
export type PhotoPlace = 'first' | 'last' | number

type ShotPicks = { refPhotos?: string[]; firstFrame?: string; lastFrame?: string }

/** The shot's references in order: its picked photos, without the ones used as the first or last frame. */
export const shotReferences = (shot: ShotPicks): string[] => (shot.refPhotos ?? []).filter((r) => r !== shot.firstFrame && r !== shot.lastFrame)

/** Where the photo sits in the shot, or null when the shot does not use it. */
export function photoPlace(shot: ShotPicks, ref: string): PhotoPlace | null {
  if (shot.firstFrame === ref) return 'first'
  if (shot.lastFrame === ref) return 'last'
  const i = shotReferences(shot).indexOf(ref)
  return i < 0 ? null : i + 1
}

/** The places a photo can take: first frame, last frame, and one reference per picked photo (counting this one). */
export function photoPlaces(shot: ShotPicks, ref: string): PhotoPlace[] {
  const refs = shotReferences(shot)
  const count = refs.includes(ref) ? refs.length : Math.min(refs.length + 1, MAX_REF_PHOTOS)
  return ['first', 'last', ...Array.from({ length: count }, (_, i) => i + 1)]
}

export const placeName = (place: PhotoPlace): string => (place === 'first' ? 'First frame' : place === 'last' ? 'Last frame' : `Reference ${place}`)

/**
 * The shot's photos with this one moved to a place, or taken out (null). Two references trade numbers,
 * and a photo that had a place gives it to the frame it replaces, so no picked photo drops out. A photo
 * new to the shot replaces the frame, or slides in among the references.
 */
export function placePhoto(
  shot: ShotPicks,
  ref: string,
  place: PhotoPlace | null
): Record<'firstFrame' | 'lastFrame', string | undefined> & { refPhotos: string[] | undefined } {
  const from = photoPlace(shot, ref)
  let refs = shotReferences(shot)
  let first = shot.firstFrame === ref ? undefined : shot.firstFrame
  let last = shot.lastFrame === ref ? undefined : shot.lastFrame
  if (typeof place === 'number') {
    const to = Math.max(0, place - 1)
    if (typeof from === 'number' && to < refs.length) {
      refs[from - 1] = refs[to]
      refs[to] = ref
    } else {
      refs = refs.filter((r) => r !== ref)
      refs.splice(to, 0, ref)
    }
  } else {
    const out = place === 'first' ? first : place === 'last' ? last : undefined
    if (place === 'first') first = ref
    if (place === 'last') last = ref
    // The replaced frame takes the place this photo came from, unless it is still the other frame.
    const homeless = out && out !== first && out !== last ? out : undefined
    if (homeless && from === 'first') first = homeless
    else if (homeless && from === 'last') last = homeless
    refs = refs.flatMap((r) => (r !== ref ? [r] : homeless ? [homeless] : []))
  }
  refs = refs.slice(0, MAX_REF_PHOTOS)
  return { firstFrame: first, lastFrame: last, refPhotos: refs.length ? refs : undefined }
}

export interface PromptParts {
  prompt: string
  model: VideoModel
  /** In the order they are sent. */
  refs: string[]
  /** Notes from the Photos panel, by "Characters/Mia" or "Locations/Court". */
  notes?: Record<string, string>
  /** Which of the refs are the clip's first and last frames. */
  first?: string
  last?: string
  /** Seedance only: false when no guide video is sent (the shot has no camera). */
  video?: boolean
  /** How the generator's prompts name the files, for the ones on fal.ai. */
  names?: { video: string; image: (n: number) => string }
}

/**
 * The text sent to the model: the user's prompt, then a short key that says what each attached
 * file is. Seedance names files @Video1, @Image1…; LTX gets the guide video as its control signal.
 */
export function composePrompt({ prompt, model, refs, notes = {}, first, last, video = true, names }: PromptParts): string {
  const text = prompt.trim()
  if (model === 'ltx') return text
  const lines: string[] = []
  // Seedance names the files @Video1, @Image1…; Wan names them Video 1, Image 1….
  const vid = names?.video ?? (model === 'wan' ? 'Video 1' : '@Video1')
  const img = names?.image ?? ((n: number): string => (model === 'wan' ? `Image ${n}` : `@Image${n}`))
  if (video)
    lines.push(
      `${vid} is the camera reference: a plain grey layout render. Follow its camera position, framing and movement exactly, but replace the grey shapes with the real scene described here.`
    )
  if (model === 'wan') lines.push('One continuous shot, no cuts.')
  const seen = new Set<string>()
  refs.forEach((r, i) => {
    const { kind, group } = splitRef(r)
    const key = kind === 'references' ? '' : `${kind === 'characters' ? 'Characters' : 'Locations'}/${group}`
    const what = kind === 'characters' ? `the character ${group}` : kind === 'locations' ? `the location ${group}` : 'a reference picture of the scene'
    const role =
      r === first && r === last
        ? ' It is the first and last frame: open and end the clip on this exact picture.'
        : r === first
          ? ' It is the first frame: open the clip on this exact picture.'
          : r === last
            ? ' It is the last frame: end the clip on this exact picture.'
            : ''
    let line = `${img(i + 1)} shows ${what}.${role}`
    const note = (notes[key] ?? '').replace(/\s+/g, ' ').trim()
    if (note && !seen.has(key)) line += ` ${note.slice(0, 300)}`
    seen.add(key)
    lines.push(line)
  })
  return `${text}\n\n${lines.join('\n')}`.trim()
}
