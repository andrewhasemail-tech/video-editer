/**
 * Every video generator on fal.ai, driven by fal's own description of each one (its OpenAPI schema):
 * what it is called, which settings it has, and which of them take the shot's prompt, photos, first and
 * last frame, camera move and length. Nothing here is written per generator, so one fal adds tomorrow
 * works the same way. Pure code, used by main, the window and scripts/update-fal-models.mjs.
 */
import { MAX_REF_PHOTOS, REF_PHOTO, composePrompt, splitRef, type VideoModelInfo } from './video'

// ---------------------------------------------------------------- the list of generators

export interface FalModel {
  /** fal's endpoint, such as "kling/v4/image-to-video". */
  id: string
  /** The generator it belongs to: the endpoint without its way of working. */
  generator: string
  /** The generator's name, such as "Kling 4". */
  name: string
  maker: string
  /** What the clip is made from, such as "First frame" or "References". */
  mode: string
  about: string
  /** fal's own words on the price; empty when it gives none. */
  price: string
  /** The day it was added to fal (YYYY-MM-DD). */
  added: string
}

export interface FalCatalog {
  models: FalModel[]
  /** When the list was read from fal.ai (YYYY-MM-DD). */
  updated: string
  /** False: fal.ai could not be reached, so this is the last list the app has. */
  live: boolean
}

/** An endpoint as it may appear in a web address. Anything else is never fetched or sent to. */
export const FAL_ID = /^[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*){1,7}$/i
export const isFalId = (v: unknown): v is string => typeof v === 'string' && v.length <= 160 && FAL_ID.test(v) && !v.includes('..')

/** The fal categories that hold video generators. */
export const FAL_CATEGORIES = ['text-to-video', 'image-to-video', 'video-to-video'] as const

/** Talking heads, effects, editing and finishing tools: they do not make a shot from a prompt. */
const NOT_A_GENERATOR = /lip-?sync|avatar|omnihuman|effects|live-portrait|ffmpeg|\/swap|digital-twin|video-agent|extend|\/edit|fabric|\/hdr|realtime/i

const MODES: Record<string, string> = {
  'text-to-video': 'Text only',
  'image-to-video': 'First frame',
  'images-to-video': 'Pictures',
  'reference-to-video': 'References',
  reference: 'Reference video',
  'reference-video-to-video': 'Reference video',
  'first-last-frame-to-video': 'First and last frame',
  flf2v: 'First and last frame',
  transition: 'First and last frame',
  'keyframes-to-video': 'Keyframes',
  'subject-reference': 'References',
  'start-end-to-video': 'First and last frame',
  'camera-controls': 'Camera path',
  'video-to-video': ''
}
const QUALIFIERS: Record<string, string> = { lora: 'LoRA', draft: 'draft' }

const WORDS: Record<string, string> = {
  ltx: 'LTX',
  ltxv: 'LTX',
  flux: 'FLUX',
  us: 'US',
  pixverse: 'PixVerse',
  minimax: 'MiniMax',
  xai: 'xAI',
  longcat: 'LongCat',
  bytedance: 'ByteDance',
  framepack: 'FramePack'
}

const word = (w: string): string => {
  const known = WORDS[w.toLowerCase()]
  if (known) return known
  if (/^v\d/i.test(w)) return w.slice(1)
  const joined = /^([a-z]{2,})(\d[\d.]*)$/i.exec(w)
  if (joined) return `${word(joined[1])} ${joined[2]}`
  if (/^\d+[a-z]$|^[a-z]\d+$/i.test(w)) return w.toUpperCase()
  return w.charAt(0).toUpperCase() + w.slice(1)
}
const words = (s: string): string => s.split(/[-_]/).filter(Boolean).map(word).join(' ')

/** "fal-ai/kling-video/v2.6/pro/image-to-video" → Kling 2.6 Pro, First frame. */
export function falName(id: string, category = ''): { generator: string; name: string; mode: string } {
  const [owner, ...rest] = id.split('/')
  const own: string[] = []
  let mode = ''
  const extra: string[] = []
  for (const part of rest) {
    if (part in MODES) mode = MODES[part] || mode
    else if (part in QUALIFIERS) extra.push(QUALIFIERS[part])
    else own.push(part)
  }
  // "kling/v4" and "wan/v2.6" carry the generator's name in the owner.
  const named = !own.length || /^v?\d/i.test(own[0]) ? [owner, ...own] : own
  const name = named
    .filter((p) => p !== 'agent')
    .map(words)
    .join(' ')
    .replace(/^Kling Video/, 'Kling')
    .replace(/^MiniMax Hailuo/, 'Hailuo')
    .replace(/\b(Wan) 25\b/, '$1 2.5')
    .replace(/\s+/g, ' ')
  const base = mode || (category === 'text-to-video' ? 'Text only' : category === 'image-to-video' ? 'First frame' : 'Reference video')
  return { generator: [owner, ...own].join('/'), name, mode: extra.length ? `${base} (${extra.join(', ')})` : base }
}

const text = (v: unknown, max: number): string => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '')

/** One entry of fal's model list, or null when it is not a generator a shot can use. */
export function parseFalModel(raw: unknown): FalModel | null {
  const o = raw as Record<string, unknown> | null
  if (!o || !isFalId(o.id) || o.deprecated === true || o.removed === true || (o.status !== undefined && o.status !== 'public')) return null
  const id = o.id
  const category = text(o.category, 40)
  if (!(FAL_CATEGORIES as readonly string[]).includes(category) || NOT_A_GENERATOR.test(id)) return null
  if (category === 'video-to-video' && !/\/(reference-to-video|reference-video-to-video|video-to-video\/reference)(\/|$)/.test(id)) return null
  const owner = id.split('/')[0]
  return {
    id,
    ...falName(id, category),
    maker: text(o.modelLab, 40) || (owner === 'fal-ai' ? 'Others' : words(owner)),
    about: text(o.shortDescription, 300),
    price: text(o.pricingInfoOverride, 700).replace(/\*\*/g, ''),
    added: text(o.date, 40).slice(0, 10)
  }
}

export interface FalGenerator {
  key: string
  name: string
  maker: string
  modes: FalModel[]
}

/** The list as the drop-down shows it: one row per generator, in fal's own order, under its maker. */
export function groupFalModels(models: FalModel[], search = ''): { maker: string; generators: FalGenerator[] }[] {
  const wanted = search.toLowerCase().split(/\s+/).filter(Boolean)
  const byKey = new Map<string, FalGenerator>()
  for (const m of models) {
    const g = byKey.get(m.generator) ?? { key: m.generator, name: m.name, maker: m.maker, modes: [] }
    g.modes.push(m)
    byKey.set(m.generator, g)
  }
  const makers = new Map<string, FalGenerator[]>()
  for (const g of byKey.values()) {
    const hay = `${g.name} ${g.maker} ${g.modes.map((m) => `${m.id} ${m.mode}`).join(' ')}`.toLowerCase()
    if (wanted.every((w) => hay.includes(w))) makers.set(g.maker, [...(makers.get(g.maker) ?? []), g])
  }
  return [...makers].map(([maker, generators]) => ({ maker, generators }))
}

/** Which way of working to start a generator in: the one the shot has now, or else the one that takes the most of the shot. */
export function pickFalMode(modes: FalModel[], now?: string): FalModel {
  const order = [now, 'References', 'First frame', 'First and last frame', 'Text only']
  for (const mode of order) {
    const hit = mode && modes.find((m) => m.mode === mode)
    if (hit) return hit
  }
  return modes[0]
}

// ---------------------------------------------------------------- a generator's settings

export type FalMedia = 'image' | 'video' | 'audio' | 'file'

export interface FalField {
  key: string
  label: string
  help?: string
  kind: 'text' | 'number' | 'integer' | 'boolean' | 'choice' | 'media' | 'list' | 'group'
  required?: boolean
  default?: unknown
  /** choice */
  options?: (string | number)[]
  /** number and integer */
  min?: number
  max?: number
  /** text */
  maxLength?: number
  long?: boolean
  /** media: what kind of file it takes */
  media?: FalMedia
  /** list */
  item?: FalField
  minItems?: number
  maxItems?: number
  /** group */
  fields?: FalField[]
}

export interface FalSpec {
  id: string
  fields: FalField[]
}

type Json = Record<string, unknown>

const LABELS: Record<string, string> = {
  cfg_scale: 'Prompt strength (CFG)',
  guidance_scale: 'Guidance scale',
  generate_audio: 'Generate sound',
  generate_audio_switch: 'Generate sound',
  audio: 'Generate sound',
  audio_url: 'Sound file',
  bgm: 'Background music',
  multi_prompt: 'Scenes in this clip',
  shot_type: 'Scenes come from',
  duration: 'Length',
  resolution: 'Resolution',
  aspect_ratio: 'Shape',
  enable_prompt_expansion: 'Let the generator expand the prompt',
  prompt_optimizer: 'Let the generator improve the prompt',
  loras: 'LoRAs',
  fps: 'Frames per second',
  frames_per_second: 'Frames per second',
  num_frames: 'Number of frames',
  elements: 'More characters or objects',
  hdr: 'HDR',
  file_url: 'Document',
  web_url: 'Web page'
}

export function falLabel(key: string): string {
  if (LABELS[key]) return LABELS[key]
  const s = key
    .replace(/_urls?$/, '')
    .replace(/_/g, ' ')
    .trim()
  return s.charAt(0).toUpperCase() + s.slice(1)
}

function mediaKind(key: string, schema: Json): FalMedia {
  const ui = schema._fal_ui_field ?? schema['ui']
  if (ui === 'image' || ui === 'video' || ui === 'audio') return ui
  const k = key.toLowerCase()
  // A script or document, whatever its description says the video is for.
  if (/^file/.test(k)) return 'file'
  if (/audio|voice|music|sound/.test(k)) return 'audio'
  if (/video|clip/.test(k)) return 'video'
  if (/image|frame|photo|picture|mask/.test(k)) return 'image'
  const d = String(schema.description ?? '')
  return /\baudio\b/i.test(d) ? 'audio' : /\bimage\b/i.test(d) ? 'image' : /\bvideo\b/i.test(d) ? 'video' : 'file'
}

/** Settings that are the app's business, not the user's: how fal returns the file, and account bookkeeping. */
const NEVER = /^(sync_mode|end_user_id|user|credential_age_seconds|session_id)$/

/** Takes can only be MP4, so choices that would come back as something else are left out. */
const NOT_MP4 = /webm|gif|prores|\bmov\b|\bvp9\b|\bvp8\b|png|exr/i
const IS_MP4 = /mp4|h\.?26[45]|x26[45]/i
const playable = (options: (string | number)[]): (string | number)[] => {
  if (!options.some((o) => IS_MP4.test(String(o)))) return options
  return options.filter((o) => !NOT_MP4.test(String(o)) || IS_MP4.test(String(o)))
}

const resolve = (schema: Json, all: Json, depth = 0): Json => {
  const ref = schema.$ref
  if (typeof ref !== 'string' || depth > 8) return schema
  const { $ref: _, ...own } = schema
  return { ...resolve((all[ref.split('/').pop()!] as Json) ?? {}, all, depth + 1), ...own }
}

function parseField(key: string, raw: Json, all: Json, required: boolean, depth = 0): FalField | null {
  if (depth > 4) return null
  let s = resolve(raw, all)
  const variants = (s.anyOf ?? s.oneOf ?? (Array.isArray(s.allOf) && s.allOf.length === 1 ? s.allOf : undefined)) as Json[] | undefined
  if (Array.isArray(variants)) {
    const real = variants.map((v) => resolve(v, all)).filter((v) => v.type !== 'null')
    if (!real.length) return null
    // "A named size or a width and height": the names are enough.
    const pick = real.find((v) => Array.isArray(v.enum)) ?? real[0]
    const { anyOf: _a, oneOf: _o, allOf: _l, ...own } = s
    s = { ...pick, ...own, ...(own.description ? {} : { description: pick.description }) }
  }
  const field: FalField = { key, label: falLabel(key), kind: 'text' }
  const help = text(s.description, 500)
  if (help) field.help = help
  if (required) field.required = true
  if (s.default !== undefined && s.default !== null) field.default = s.default
  const n = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
  const options = Array.isArray(s.enum) ? s.enum : s.const !== undefined ? [s.const] : null
  if (options) {
    const list = options.filter((o): o is string | number => typeof o === 'string' || typeof o === 'number')
    if (!list.length) return null
    field.kind = 'choice'
    field.options = playable(list)
    if (field.default !== undefined && !field.options.includes(field.default as string)) field.default = field.options[0]
    return field
  }
  switch (s.type) {
    case 'boolean':
      field.kind = 'boolean'
      return field
    case 'integer':
    case 'number':
      field.kind = s.type
      // "Less than 15" as the highest value that is still allowed.
      const step = s.type === 'integer' ? 1 : 0.01
      const above = n(s.exclusiveMinimum)
      const below = n(s.exclusiveMaximum)
      field.min = n(s.minimum) ?? (above === undefined ? undefined : above + step)
      field.max = n(s.maximum) ?? (below === undefined ? undefined : below - step)
      return field
    case 'array': {
      const item = parseField(key.replace(/s$/, ''), (s.items as Json) ?? {}, all, false, depth + 1)
      if (!item) return null
      field.kind = 'list'
      field.item = item
      field.minItems = n(s.minItems)
      field.maxItems = n(s.maxItems) ?? limitIn(help)
      return field
    }
    case 'object': {
      const fields = parseFields(s, all, depth + 1)
      if (!fields.length) return null
      field.kind = 'group'
      field.fields = fields
      return field
    }
    default: {
      if (s.type !== 'string' && s.type !== undefined) return null
      if (/(^|_)(url|urls)$/.test(key) && !/web_url|webhook/.test(key)) {
        field.kind = 'media'
        field.media = mediaKind(key, s)
        return field
      }
      field.maxLength = n(s.maxLength)
      if (/prompt|text|description/.test(key)) field.long = true
      return field
    }
  }
}

/** "Up to 9 images", "(max 5)", "Maximum 4 total": limits fal only gives in words. */
function limitIn(help: string): number | undefined {
  const m = /\b(?:up to|max(?:imum)?(?: of)?|at most)\s+(\d{1,2})\b(?!\s*(?:mb|s\b|sec|px|min|\.\d|%|:))/i.exec(help)
  return m ? Number(m[1]) : undefined
}

function parseFields(schema: Json, all: Json, depth = 0): FalField[] {
  const props = (schema.properties as Record<string, Json>) ?? {}
  const required = Array.isArray(schema.required) ? (schema.required as string[]) : []
  const order = Array.isArray(schema['x-fal-order-properties']) ? (schema['x-fal-order-properties'] as string[]) : []
  const keys = [...new Set([...order.filter((k) => k in props), ...Object.keys(props)])]
  return keys.flatMap((k) => {
    if (NEVER.test(k)) return []
    const f = parseField(k, props[k], all, required.includes(k), depth)
    return f ? [dropEmpty(f)] : []
  })
}

const dropEmpty = <T extends object>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T

/** Reads fal's OpenAPI description of one endpoint. Throws when it does not take a prompt request or does not return a video. */
export function parseFalSpec(id: string, openapi: unknown): FalSpec {
  const doc = openapi as { components?: { schemas?: Json }; paths?: Record<string, Record<string, unknown>> } | null
  const all = doc?.components?.schemas ?? {}
  const body = (op: unknown, at: 'requestBody' | 'ok'): Json | undefined => {
    const o = op as { requestBody?: { content?: Json }; responses?: Record<string, { content?: Json }> } | undefined
    const content = at === 'requestBody' ? o?.requestBody?.content : o?.responses?.['200']?.content
    return (content?.['application/json'] as { schema?: Json } | undefined)?.schema
  }
  let input: Json | undefined
  let output: Json | undefined
  for (const [p, ops] of Object.entries(doc?.paths ?? {})) {
    if (ops?.post) input ??= body(ops.post, 'requestBody')
    if (/\/requests\/\{request_id\}$/.test(p) && ops?.get) output ??= body(ops.get, 'ok')
  }
  if (!input) throw new Error(`fal.ai does not say what ${id} needs`)
  if (output && !('video' in ((resolve(output, all).properties as Json) ?? {}))) throw new Error(`${id} does not return a single video`)
  return { id, fields: parseFields(resolve(input, all), all) }
}

// ---------------------------------------------------------------- which setting takes what from the shot

/** How a list of files is written: plain addresses, or objects with a name to use in the prompt. */
type Shape = 'urls' | 'named' | 'single'

export interface FalRoles {
  prompt?: FalField
  first?: FalField
  last?: FalField
  refs?: { field: FalField; shape: Shape; max?: number }
  /** Characters sent as a front picture plus other angles (Kling's elements). */
  elements?: { field: FalField; max: number }
  /** Where the Blender camera move goes. */
  video?: { field: FalField; shape: Shape }
  duration?: FalField
  frames?: FalField
  aspect?: FalField
  audio?: FalField
  /** A list of scenes, each with its own prompt and length, made as one clip. */
  scenes?: FalField
}

const isMedia = (f: FalField | undefined, media: FalMedia): boolean => f?.kind === 'media' && f.media === media
const listOf = (f: FalField | undefined, media: FalMedia): Shape | null => {
  if (f?.kind !== 'list') return null
  if (isMedia(f.item, media)) return 'urls'
  const inner = f.item?.kind === 'group' ? f.item.fields : undefined
  return inner?.some((x) => x.key === `${media}_url`) && inner.some((x) => x.key === 'ref_name') ? 'named' : null
}

export function falRoles(spec: FalSpec): FalRoles {
  const get = (...keys: string[]): FalField | undefined => {
    for (const k of keys) {
      const f = spec.fields.find((x) => x.key === k)
      if (f) return f
    }
    return undefined
  }
  const image = (...keys: string[]): FalField | undefined => keys.map((k) => get(k)).find((f) => isMedia(f, 'image'))
  const roles: FalRoles = {
    prompt: get('prompt'),
    first: image('start_image_url', 'first_frame_url', 'first_image_url', 'image_url'),
    last: image('end_image_url', 'last_frame_url', 'last_image_url', 'tail_image_url')
  }
  for (const key of ['reference_image_urls', 'image_urls', 'input_image_urls', 'image_references']) {
    const field = get(key)
    const shape = listOf(field, 'image')
    if (field && shape) {
      roles.refs = { field, shape, max: field.maxItems }
      break
    }
  }
  if (!roles.refs) {
    const one = image('reference_image_url', 'subject_reference_image_url')
    if (one) roles.refs = { field: one, shape: 'single', max: 1 }
  }
  const elements = get('elements')
  if (elements?.item?.fields?.some((f) => f.key === 'frontal_image_url')) roles.elements = { field: elements, max: elements.maxItems ?? 4 }
  for (const key of ['reference_video_urls', 'video_urls', 'video_references', 'reference_video_url', 'video_url']) {
    const field = get(key)
    const shape = listOf(field, 'video') ?? (isMedia(field, 'video') ? 'single' : null)
    // Some take a video of a person to copy, or a clip to carry on from: the grey guide must not go there.
    if (field && shape && !/subject|continue|extend/i.test(field.help ?? '')) {
      roles.video = { field, shape }
      break
    }
  }
  const duration = get('duration')
  if (duration && ['choice', 'integer', 'number'].includes(duration.kind)) roles.duration = duration
  const frames = get('num_frames')
  if (!roles.duration && frames?.kind === 'integer') roles.frames = frames
  roles.aspect = get('aspect_ratio')
  roles.audio = [get('generate_audio'), get('audio'), get('generate_audio_switch')].find((f) => f?.kind === 'boolean')
  const scenes = get('multi_prompt')
  if (scenes?.kind === 'list' && scenes.item?.fields?.some((f) => f.key === 'prompt')) roles.scenes = scenes
  return dropEmpty(roles)
}

/** The generator's row of the table the photo menus and warnings follow (see VIDEO_MODEL_INFO). */
export function falInfo(model: Pick<FalModel, 'name'>, spec: FalSpec): VideoModelInfo {
  const r = falRoles(spec)
  const secs = r.duration ? durations(r.duration) : null
  return {
    name: model.name,
    service: 'fal.ai',
    maxImages: (r.first ? 1 : 0) + (r.last ? 1 : 0) + (r.refs ? (r.refs.max ?? MAX_REF_PHOTOS) : 0) + (r.elements ? r.elements.max * 4 : 0),
    references: !!(r.refs || r.elements),
    frames: !!(r.first || r.last),
    guide: !!r.video,
    minSeconds: secs?.min ?? 1,
    maxSeconds: secs?.max ?? 60
  }
}

const seconds = (o: unknown): number => (typeof o === 'number' ? o : /^\d+(\.\d+)?\s*s?$/i.test(String(o)) ? parseFloat(String(o)) : NaN)

function durations(f: FalField): { min: number; max: number } | null {
  if (f.kind !== 'choice') return { min: f.min ?? 1, max: f.max ?? 60 }
  const list = f.options!.map(seconds).filter(Number.isFinite)
  return list.length ? { min: Math.min(...list), max: Math.max(...list) } : null
}

/** The setting's value for a shot this long: the shortest length that covers it, or the longest there is. */
export function fitDuration(f: FalField, length: number): string | number | undefined {
  const want = Number.isFinite(length) && length > 0 ? length : 5
  if (f.kind === 'choice') {
    const list = f
      .options!.map((o) => ({ o, s: seconds(o) }))
      .filter((x) => Number.isFinite(x.s))
      .sort((a, b) => a.s - b.s)
    return (list.find((x) => x.s >= want - 0.05) ?? list[list.length - 1])?.o
  }
  const v = Math.min(f.max ?? 60, Math.max(f.min ?? 1, want))
  return f.kind === 'integer' ? Math.min(f.max ?? 60, Math.ceil(v - 0.05)) : v
}

// ---------------------------------------------------------------- the user's settings

export type FalValues = Record<string, unknown>
/** A shot's settings for each generator it has been tried with, by endpoint. */
export type FalSettings = Record<string, FalValues>

/** Files the user picked for a setting are copied into the project's Media folder. */
export const MEDIA_REF = /^Media\/[^/\\]+\.(png|jpe?g|webp|gif|mp4|mov|webm|mp3|wav|m4a|aac|flac|ogg|safetensors|pdf|txt)$/i
export const MEDIA_TYPES: Record<FalMedia, string[]> = {
  image: ['png', 'jpg', 'jpeg', 'webp', 'gif'],
  video: ['mp4', 'mov', 'webm'],
  audio: ['mp3', 'wav', 'm4a', 'aac', 'flac', 'ogg'],
  file: ['png', 'jpg', 'jpeg', 'webp', 'mp4', 'mov', 'mp3', 'wav', 'safetensors', 'pdf', 'txt']
}
/** A file setting holds a project photo, a file in Media, or a web address. */
export const isMediaValue = (v: unknown): v is string =>
  typeof v === 'string' && v.length <= 2000 && (/^https:\/\/[^\s]+$/.test(v) || ((REF_PHOTO.test(v) || MEDIA_REF.test(v)) && !v.split('/').includes('..')))

/** Reads saved settings defensively: plain JSON values only, and not endlessly many. */
export function parseFalSettings(v: unknown): FalSettings | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined
  const out: FalSettings = {}
  for (const [id, values] of Object.entries(v).slice(0, 60)) {
    if (!isFalId(id) || !values || typeof values !== 'object' || Array.isArray(values)) continue
    const kept = Object.entries(values).filter(([k, x]) => /^[a-z][a-z0-9_]{0,63}$/i.test(k) && x !== null && x !== undefined)
    if (kept.length && JSON.stringify(kept).length <= 60_000) out[id] = Object.fromEntries(kept)
  }
  return Object.keys(out).length ? out : undefined
}

/** The value as the generator accepts it, or undefined when it does not fit (an old setting fal has since changed, an empty box). */
export function cleanFalValue(f: FalField, v: unknown): unknown {
  if (v === undefined || v === null) return undefined
  switch (f.kind) {
    case 'boolean':
      return typeof v === 'boolean' ? v : undefined
    case 'choice':
      return f.options!.find((o) => o === v) ?? f.options!.find((o) => String(o) === String(v))
    case 'number':
    case 'integer': {
      const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN
      if (!Number.isFinite(n)) return undefined
      const c = Math.min(f.max ?? Infinity, Math.max(f.min ?? -Infinity, n))
      return f.kind === 'integer' ? Math.round(c) : c
    }
    case 'text':
      return typeof v === 'string' && v.trim() ? v.slice(0, f.maxLength ?? 20_000) : undefined
    case 'media':
      return isMediaValue(v) ? v : undefined
    case 'list': {
      if (!Array.isArray(v)) return undefined
      const list = v.map((x) => cleanFalValue(f.item!, x)).filter((x) => x !== undefined)
      return list.length ? list.slice(0, f.maxItems ?? 50) : undefined
    }
    case 'group': {
      if (typeof v !== 'object' || Array.isArray(v)) return undefined
      const out: Json = {}
      for (const x of f.fields!) {
        const c = cleanFalValue(x, (v as Json)[x.key])
        if (c !== undefined) out[x.key] = c
        else if (x.required) {
          if (x.default === undefined) return undefined
          out[x.key] = x.default
        }
      }
      return Object.keys(out).length ? out : undefined
    }
  }
}

/** The settings to show: all of them but the ones the shot itself fills in (prompt, frames, photos). */
export function falSettingFields(spec: FalSpec): { main: FalField[]; more: FalField[] } {
  const r = falRoles(spec)
  const own = new Set([r.prompt, r.first, r.last, r.refs?.field].map((f) => f?.key))
  const shown = spec.fields.filter((f) => !own.has(f.key))
  const top =
    /^(duration|num_frames|resolution|video_size|aspect_ratio|generate_audio|audio|generate_audio_switch|multi_prompt|shot_type|multi_shots|generate_multi_clip_switch|negative_prompt|style|camera_|movement_|keyframes|middle_|loop)/
  // Small settings first, then the ones that take the whole width.
  const wide = (f: FalField): number => (f.kind === 'list' || f.kind === 'group' || f.long ? 1 : 0)
  const main = shown.filter((f) => f.required || top.test(f.key)).sort((a, b) => wide(a) - wide(b))
  return { main, more: shown.filter((f) => !main.includes(f)) }
}

/** What the app picks when the user has not: the shot's length, widescreen, no sound. Everything else is left to the generator. */
export function falAppDefaults(spec: FalSpec, length: number, values: FalValues = {}): FalValues {
  const r = falRoles(spec)
  const out: FalValues = {}
  if (r.duration) {
    const d = fitDuration(r.duration, length)
    if (d !== undefined) out[r.duration.key] = d
  }
  if (r.frames) {
    const rate = spec.fields.find((f) => ['frames_per_second', 'fps', 'frame_rate'].includes(f.key))
    const fps = Number(values[rate?.key ?? ''] ?? rate?.default ?? 24) || 24
    // Many models only take 8k+1 or 4k+1 frames; their default shows which.
    const d = typeof r.frames.default === 'number' ? r.frames.default : 0
    const step = d % 8 === 1 ? 8 : d % 4 === 1 ? 4 : 1
    const raw = Math.round((Math.max(0.5, length || 5) * fps) / step) * step + (step > 1 ? 1 : 0)
    out[r.frames.key] = cleanFalValue(r.frames, raw)
  }
  if (r.aspect?.options?.includes('16:9')) out[r.aspect.key] = '16:9'
  if (r.audio) out[r.audio.key] = false
  return out
}

/** How long the clip will be, in seconds. */
export function falSeconds(spec: FalSpec, length: number, values: FalValues = {}): number {
  const r = falRoles(spec)
  const scenes = scenesOf(spec, values)
  if (scenes) return scenes.reduce((n, s) => n + (seconds(s.duration) || 0), 0) || length
  const all = { ...falAppDefaults(spec, length, values), ...values }
  const s = r.duration ? seconds(all[r.duration.key]) : NaN
  return Number.isFinite(s) ? s : length
}

function scenesOf(spec: FalSpec, values: FalValues): { prompt?: string; duration?: string | number }[] | null {
  const f = falRoles(spec).scenes
  const list = f && cleanFalValue(f, values[f.key])
  if (!f || !Array.isArray(list)) return null
  // A scene with no length of its own gets the generator's usual one.
  const usual = f.item!.fields!.find((x) => x.key === 'duration')?.default as string | number | undefined
  return (list as { prompt?: string; duration?: string | number }[]).map((s) => ({ ...s, duration: s.duration ?? usual ?? 5 }))
}

/** True when the clip is made from its list of scenes, so the shot's own prompt is not sent. */
export const usesScenes = (spec: FalSpec, values: FalValues): boolean => !!scenesOf(spec, values)

// ---------------------------------------------------------------- the shot's photos

export interface FalPhotoPlan {
  first?: string
  last?: string
  /** Sent as numbered references, in order. */
  refs: string[]
  /** Characters sent as elements: the first photo is the front view. */
  elements: { name: string; photos: string[] }[]
  /** Picked, but this generator has no place for them. */
  unsent: string[]
}

type Picks = { refPhotos?: string[]; firstFrame?: string; lastFrame?: string }

/** Where each of the shot's photos goes. The window shows it, and main sends it. */
export function falPhotos(spec: FalSpec, shot: Picks): FalPhotoPlan {
  const r = falRoles(spec)
  const { firstFrame, lastFrame } = shot
  let left = (shot.refPhotos ?? []).filter((p) => p !== firstFrame && p !== lastFrame)
  let first = r.first ? firstFrame : undefined
  // A generator that has to start on a picture, or takes nothing else, starts on reference 1.
  if (r.first && !first && left.length && (r.first.required || !(r.refs || r.elements))) {
    first = left[0]
    left = left.slice(1)
  }
  const last = r.last ? lastFrame : undefined
  const elements: FalPhotoPlan['elements'] = []
  if (r.elements) {
    const people = new Map<string, string[]>()
    for (const p of left) {
      const { kind, group } = splitRef(p)
      if (kind === 'characters') people.set(group, [...(people.get(group) ?? []), p])
    }
    for (const [name, photos] of people) {
      // An element needs a second view; a lone photo goes as a plain reference where there is a list for those.
      if (elements.length >= r.elements.max || (photos.length < 2 && r.refs)) continue
      elements.push({ name, photos: photos.slice(0, 4) })
    }
    const used = new Set(elements.flatMap((e) => e.photos))
    left = left.filter((p) => !used.has(p))
  }
  // Without a setting for them, the opening and ending pictures go along as references.
  const list = [...(!r.first && firstFrame ? [firstFrame] : []), ...left]
  const tail = !r.last && lastFrame && lastFrame !== firstFrame ? [lastFrame] : []
  const room = r.refs ? (r.refs.max ?? MAX_REF_PHOTOS) : 0
  const refs = [...list.slice(0, Math.max(0, room - tail.length)), ...tail].slice(0, room)
  const sent = new Set([first, last, ...refs, ...elements.flatMap((e) => e.photos)])
  const all = [...new Set([firstFrame, ...(shot.refPhotos ?? []), lastFrame].filter((p): p is string => !!p))]
  return { first, last, refs, elements, unsent: all.filter((p) => !sent.has(p)) }
}

export const falPhotoCount = (p: FalPhotoPlan): number =>
  (p.first ? 1 : 0) + (p.last ? 1 : 0) + p.refs.length + p.elements.reduce((n, e) => n + e.photos.length, 0)

/** How this generator's prompts name file n, taken from fal's own wording ("@Image1", "Image 1", "<IMAGE_1>"…). */
export function falFileName(spec: FalSpec, what: 'image' | 'video' | 'element', n: number): string {
  const r = falRoles(spec)
  const role = what === 'image' ? r.refs : what === 'video' ? r.video : r.elements
  if (role && 'shape' in role && role.shape === 'named') return `@${what}${n}`
  const words = what === 'image' ? 'image|character' : what
  const re = new RegExp(`[@<\\[{]*\\b(?:${words})[ _]?1\\b[>\\]}]*`, 'i')
  for (const help of [role?.field.help, r.prompt?.help]) {
    const m = re.exec(help ?? '')
    if (m) return m[0].replace('1', String(n))
  }
  return what === 'element' ? `@Element${n}` : `${what === 'image' ? 'Image' : 'Video'} ${n}`
}

/** The prompt as it is sent: the user's words, then a line for each numbered file saying what it is. */
export function composeFalPrompt(
  spec: FalSpec,
  p: { prompt: string; plan: FalPhotoPlan; notes?: Record<string, string>; video: boolean; first?: string; last?: string }
): string {
  const { plan, notes = {} } = p
  const people = plan.elements.map((e, i) => {
    const note = (notes[`Characters/${e.name}`] ?? '').replace(/\s+/g, ' ').trim().slice(0, 300)
    return `${falFileName(spec, 'element', i + 1)} is the character ${e.name}.${note ? ` ${note}` : ''}`
  })
  const body = composePrompt({
    prompt: p.prompt,
    model: 'fal',
    refs: plan.refs,
    notes,
    // Frames with a setting of their own need no line in the prompt.
    first: plan.first ? undefined : p.first,
    last: plan.last ? undefined : p.last,
    video: p.video,
    names: { video: falFileName(spec, 'video', 1), image: (n) => falFileName(spec, 'image', n) }
  })
  return [body, people.join('\n')].filter(Boolean).join(body.includes('\n\n') ? '\n' : '\n\n')
}

// ---------------------------------------------------------------- the request

/** The user's settings that fit the generator, ready to send. */
export function falExtras(spec: FalSpec, values: FalValues): FalValues {
  const { main, more } = falSettingFields(spec)
  const out: FalValues = {}
  for (const f of [...main, ...more]) {
    const v = cleanFalValue(f, values[f.key])
    if (v !== undefined) out[f.key] = v
  }
  return out
}

/** Settings on top of what the shot fills in. Lists add up: extra reference videos go after the camera guide. */
export function mergeFalInput(base: FalValues, extra: FalValues): FalValues {
  const out = { ...base }
  for (const [k, v] of Object.entries(extra)) out[k] = Array.isArray(v) && Array.isArray(out[k]) ? [...(out[k] as unknown[]), ...v] : v
  return out
}

export interface FalFiles {
  first?: string
  last?: string
  refs: string[]
  elements: { name: string; photos: string[] }[]
  video?: string
}

/** The request body. `files` holds the plan's photos and the guide as web addresses, in the plan's order. */
export function falInput(spec: FalSpec, p: { prompt: string; plan: FalPhotoPlan; files: FalFiles; length: number; extras: FalValues }): FalValues {
  const r = falRoles(spec)
  const { files, plan } = p
  const base: FalValues = falAppDefaults(spec, p.length, p.extras)
  // Settings the generator insists on but gives no value for start on their first choice.
  for (const f of spec.fields) if (f.required && f.kind === 'choice' && base[f.key] === undefined) base[f.key] = f.default ?? f.options![0]
  if (r.prompt) base[r.prompt.key] = p.prompt
  if (r.first && files.first) base[r.first.key] = files.first
  if (r.last && files.last) base[r.last.key] = files.last
  if (r.refs && files.refs.length) {
    const { field, shape } = r.refs
    const typed = field.item?.fields?.find((f) => f.key === 'type')?.options
    base[field.key] =
      shape === 'single'
        ? files.refs[0]
        : shape === 'urls'
          ? files.refs
          : files.refs.map((url, i) => {
              const type = splitRef(plan.refs[i]).kind === 'locations' ? 'background' : 'subject'
              return { image_url: url, ref_name: `image${i + 1}`, ...(typed?.includes(type) ? { type } : {}) }
            })
  }
  if (r.elements && files.elements.length)
    base[r.elements.field.key] = files.elements.map((e) => ({
      frontal_image_url: e.photos[0],
      reference_image_urls: e.photos.length > 1 ? e.photos.slice(1, 4) : [e.photos[0]]
    }))
  if (r.video && files.video) {
    const { field, shape } = r.video
    base[field.key] = shape === 'single' ? files.video : shape === 'urls' ? [files.video] : [{ video_url: files.video, ref_name: 'video1' }]
  }
  const input = mergeFalInput(base, p.extras)
  const scenes = scenesOf(spec, p.extras)
  if (scenes && r.scenes) {
    // One or the other: a clip made from scenes has its prompts there, and is as long as they add up to.
    if (r.prompt) delete input[r.prompt.key]
    const total = falSeconds(spec, p.length, p.extras)
    if (r.duration) {
      const d = cleanFalValue(r.duration, r.duration.kind === 'choice' ? r.duration.options!.find((o) => seconds(o) === total) : total)
      if (d !== undefined) input[r.duration.key] = d
      else delete input[r.duration.key]
    }
  }
  return input
}

/** What the generator still needs before it can run, in the user's words; null when it is ready. */
export function falMissing(spec: FalSpec, p: { plan: FalPhotoPlan; prompt?: string; guide: boolean; values: FalValues }): string | null {
  const r = falRoles(spec)
  const extras = falExtras(spec, p.values)
  const scenes = scenesOf(spec, p.values)
  if (r.prompt && !scenes && !p.prompt?.trim()) return 'Write a prompt first.'
  for (const f of spec.fields) {
    const raw = p.values[f.key]
    if (f.kind !== 'list' || !Array.isArray(raw) || !raw.length) continue
    const clean = (extras[f.key] as unknown[] | undefined)?.length ?? 0
    if (clean < Math.min(raw.length, f.maxItems ?? 50)) return `Finish or remove the empty rows under “${f.label}”.`
  }
  if (r.first?.required && !p.plan.first) return 'Pick a first frame: this generator starts the clip on a picture.'
  if (r.last?.required && !p.plan.last) return 'Pick a last frame: this generator ends the clip on a picture.'
  if (r.refs?.field.required && !p.plan.refs.length) return 'Pick at least one reference photo: this generator works from them.'
  if (r.video?.field.required && !p.guide && extras[r.video.field.key] === undefined)
    return 'This generator needs a video to follow: tick “Send the Blender camera move”, or add a video in its settings.'
  if (scenes && r.duration) {
    const total = falSeconds(spec, 0, p.values)
    const d = durations(r.duration)
    if (d && (total > d.max || total < d.min)) return `The scenes add up to ${total} s; this generator makes clips of ${d.min} to ${d.max} s.`
  }
  for (const f of spec.fields) {
    if (!f.required || f.kind === 'choice' || f.default !== undefined || [r.prompt, r.first, r.last, r.refs?.field, r.video?.field].includes(f)) continue
    if (r.duration === f || r.frames === f) continue
    if (extras[f.key] === undefined) return `Fill in “${f.label}” in the generator’s settings.`
    const n = Array.isArray(extras[f.key]) ? (extras[f.key] as unknown[]).length : Infinity
    if (f.minItems && n < f.minItems) return `“${f.label}” needs at least ${f.minItems}.`
  }
  return null
}

/** Puts every file in the settings through `load` (which uploads it), leaving everything else as it is. */
export async function mapFalMedia(spec: FalSpec, values: FalValues, load: (ref: string, media: FalMedia) => Promise<string>): Promise<FalValues> {
  const walk = async (f: FalField, v: unknown): Promise<unknown> => {
    if (f.kind === 'media' && typeof v === 'string') return load(v, f.media ?? 'file')
    if (f.kind === 'list' && Array.isArray(v)) {
      const out: unknown[] = []
      for (const x of v) out.push(await walk(f.item!, x))
      return out
    }
    if (f.kind === 'group' && v && typeof v === 'object') {
      const out: Json = { ...(v as Json) }
      for (const x of f.fields!) if (out[x.key] !== undefined) out[x.key] = await walk(x, out[x.key])
      return out
    }
    return v
  }
  const out: FalValues = { ...values }
  for (const f of spec.fields) if (out[f.key] !== undefined) out[f.key] = await walk(f, out[f.key])
  return out
}
