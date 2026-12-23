import { parseShotCamera, type ShotCamera } from './camera'
import { parseWrittenFor, type PromptWrittenFor } from './promptGuides'
import { isFalId, parseFalSettings, type FalSettings } from './fal'
import { parseWalker, type Walker } from './walker'
import { isGuideFollow, isVideoModel, parseRefPhotos, type GuideFollow, type VideoModel } from './video'

/** Shot list model, stored per scene in Scenes/<NN Title>/shots.json. Pure helpers only. */

export const SHOT_TYPES = [
  'Wide',
  'Full',
  'Medium',
  'Medium close-up',
  'Close-up',
  'Extreme close-up',
  'Over the shoulder',
  'Two-shot',
  'POV',
  'Insert',
  'Establishing'
] as const
export const MOVES = ['Static', 'Pan', 'Tilt', 'Push in', 'Pull out', 'Dolly', 'Truck', 'Crane', 'Handheld', 'Steadicam', 'Zoom', 'Rack focus'] as const
export const STATUSES = ['draft', 'review', 'approved'] as const
export type ShotStatus = (typeof STATUSES)[number]

export const STATUS_LABEL: Record<ShotStatus, string> = { draft: 'Draft', review: 'In review', approved: 'Approved' }

export interface Shot {
  id: string
  description: string
  type: string
  /** Focal length in mm. */
  lens: number
  move: string
  /** Length in seconds. */
  length: number
  status: ShotStatus
  notes?: string
  /** The words in the scene this shot came from, used to jump back to that line. */
  quote?: string
  /** Camera start and end keys, set in the 3D preview and mirrored to Blender. */
  camera?: ShotCamera
  /** What the AI video model is asked to make of this shot. */
  prompt?: string
  /** Which generator's prompt guide the prompt was written by; missing when it was typed by hand. */
  promptFor?: PromptWrittenFor
  /** Which model makes the shot's video. */
  videoModel?: VideoModel
  /** With videoModel "fal": the generator's endpoint on fal.ai, such as "kling/v4/image-to-video". */
  falModel?: string
  /** The settings picked for this shot, by fal.ai endpoint, so going back to a generator brings them back. */
  falSettings?: FalSettings
  /** Photos from the Photos panel sent with the prompt, as "Characters/Mia/front.jpg". */
  refPhotos?: string[]
  /** LTX only: how closely the clip copies the guide video's shapes. */
  guideFollow?: GuideFollow
  /** A photo the clip starts on, as "Characters/Mia/front.jpg" or "References/court.png". */
  firstFrame?: string
  /** A photo the clip ends on. */
  lastFrame?: string
  /** True when the Blender camera move (guide video) should not be sent with the AI video. */
  guideOff?: boolean
  /** A walking stand-in for the character; LTX gets its pose as a skeleton guide. */
  walker?: Walker
}

export interface ShotFile {
  format: 1
  shots: Shot[]
}

export function newShot(id: string, partial: Partial<Shot> = {}): Shot {
  return { id, description: '', type: 'Medium', lens: 35, move: 'Static', length: 3, status: 'draft', ...partial }
}

const num = (v: unknown, fallback: number, min: number, max: number): number => {
  const n = typeof v === 'number' ? v : Number(v)
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback
}
const str = (v: unknown, max = 2000): string => (typeof v === 'string' ? v.slice(0, max) : '')

/** Reads shots.json content defensively: bad or missing fields get defaults, never a crash. */
export function parseShotFile(text: string): ShotFile {
  let raw: unknown
  try {
    raw = text.trim() ? JSON.parse(text) : { format: 1, shots: [] }
  } catch {
    throw new Error('shots.json is not valid JSON')
  }
  const list = (raw as { shots?: unknown }).shots
  if (!Array.isArray(list)) return { format: 1, shots: [] }
  const seen = new Set<string>()
  const shots = list
    .filter((s): s is Record<string, unknown> => !!s && typeof s === 'object')
    .map((s, i) => {
      let id = str(s.id, 64) || `shot${i}`
      while (seen.has(id)) id += '_'
      seen.add(id)
      const status = (STATUSES as readonly string[]).includes(s.status as string) ? (s.status as ShotStatus) : 'draft'
      const shot: Shot = {
        id,
        description: str(s.description),
        type: str(s.type, 60) || 'Medium',
        lens: num(s.lens, 35, 1, 2000),
        move: str(s.move, 60) || 'Static',
        length: num(s.length, 3, 0, 36000),
        status
      }
      if (str(s.notes)) shot.notes = str(s.notes)
      if (str(s.quote)) shot.quote = str(s.quote)
      const camera = parseShotCamera(s.camera)
      if (camera) shot.camera = camera
      if (str(s.prompt, 8000)) shot.prompt = str(s.prompt, 8000)
      const promptFor = parseWrittenFor(s.promptFor)
      if (promptFor && shot.prompt) shot.promptFor = promptFor
      if (isFalId(s.falModel)) shot.falModel = s.falModel
      if (isVideoModel(s.videoModel) && (s.videoModel !== 'fal' || shot.falModel)) shot.videoModel = s.videoModel
      const falSettings = parseFalSettings(s.falSettings)
      if (falSettings) shot.falSettings = falSettings
      const refs = parseRefPhotos(s.refPhotos)
      if (refs) shot.refPhotos = refs
      if (isGuideFollow(s.guideFollow)) shot.guideFollow = s.guideFollow
      const first = parseRefPhotos([s.firstFrame])?.[0]
      if (first) shot.firstFrame = first
      const last = parseRefPhotos([s.lastFrame])?.[0]
      if (last) shot.lastFrame = last
      if (s.guideOff === true) shot.guideOff = true
      const walker = parseWalker(s.walker)
      if (walker) shot.walker = walker
      return shot
    })
  return { format: 1, shots }
}

export function serializeShotFile(shots: Shot[]): string {
  return JSON.stringify({ format: 1, shots } satisfies ShotFile, null, 2) + '\n'
}

/** 0 → A, 25 → Z, 26 → AA. */
export function letters(i: number): string {
  let s = ''
  let n = i + 1
  while (n > 0) {
    const r = (n - 1) % 26
    s = String.fromCharCode(65 + r) + s
    n = Math.floor((n - 1) / 26)
  }
  return s
}

/** "4C": the scene's number and the shot's letter by position. */
export function shotLabel(sceneNumber: number, index: number): string {
  return `${sceneNumber}${letters(index)}`
}

export function moveShot(shots: Shot[], id: string, delta: -1 | 1): Shot[] {
  const i = shots.findIndex((s) => s.id === id)
  const j = i + delta
  if (i < 0 || j < 0 || j >= shots.length) return shots
  const copy = [...shots]
  ;[copy[i], copy[j]] = [copy[j], copy[i]]
  return copy
}

export function runtime(shots: Shot[]): number {
  return shots.reduce((sum, s) => sum + s.length, 0)
}

export function formatSeconds(total: number): string {
  const t = Math.round(total * 10) / 10
  if (t < 60) return `${t}s`
  const m = Math.floor(t / 60)
  const s = Math.round(t - m * 60)
  return `${m}m ${String(s).padStart(2, '0')}s`
}

const csvCell = (v: string | number): string => {
  let s = String(v)
  // Cells starting with these are run as formulas by spreadsheet apps.
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

export function shotsToCsv(sceneNumber: number, shots: Shot[]): string {
  const head = ['Shot', 'Description', 'Type', 'Lens (mm)', 'Move', 'Length (s)', 'Status', 'Script line', 'Notes']
  const rows = shots.map((s, i) => [
    shotLabel(sceneNumber, i),
    s.description,
    s.type,
    s.lens,
    s.move,
    s.length,
    STATUS_LABEL[s.status],
    s.quote ?? '',
    s.notes ?? ''
  ])
  return [head, ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n'
}

const esc = (s: string | number): string => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)

/** A printable HTML page of the shot list, turned into a PDF by the main process. */
export function shotsToHtml(project: string, sceneNumber: number, sceneTitle: string, shots: Shot[]): string {
  const rows = shots
    .map(
      (s, i) =>
        `<tr><td class="n">${esc(shotLabel(sceneNumber, i))}</td><td>${esc(s.description)}${
          s.quote ? `<div class="q">“${esc(s.quote)}”</div>` : ''
        }${s.notes ? `<div class="notes">${esc(s.notes)}</div>` : ''}</td><td>${esc(s.type)}</td><td>${esc(s.lens)}mm</td><td>${esc(s.move)}</td><td>${esc(s.length)}s</td><td>${esc(STATUS_LABEL[s.status])}</td></tr>`
    )
    .join('')
  return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(sceneTitle)}</title><style>
body{font:11pt -apple-system,'Segoe UI',Inter,sans-serif;color:#111;margin:0}
h1{font-size:16pt;margin:0 0 2pt}p.sub{color:#555;margin:0 0 12pt}
table{width:100%;border-collapse:collapse}th,td{text-align:left;vertical-align:top;padding:5pt 6pt;border-bottom:0.5pt solid #ccc}
th{font-size:9pt;text-transform:uppercase;letter-spacing:.04em;color:#555}td.n{font-weight:600;white-space:nowrap}
.q{color:#555;font-style:italic;margin-top:2pt}.notes{color:#333;margin-top:2pt}
</style></head><body><h1>${esc(sceneNumber)}. ${esc(sceneTitle)}</h1><p class="sub">${esc(project)} · ${shots.length} shots · ${esc(formatSeconds(runtime(shots)))}</p>
<table><thead><tr><th>Shot</th><th>Description</th><th>Type</th><th>Lens</th><th>Move</th><th>Length</th><th>Status</th></tr></thead><tbody>${rows}</tbody></table></body></html>`
}

/** Moves that need the camera to go somewhere; Static and Rack focus can be one key. */
const STILL_MOVES = new Set(['Static', 'Rack focus'])

/**
 * A warning when the shot is called a camera move but its camera has no end, so the guide video
 * holds still and AI video has to invent the move (near rocks and ground then morph). Null when fine.
 */
export function missingMoveWarning(shot: Pick<Shot, 'move' | 'camera'>): string | null {
  if (!shot.camera || shot.camera.end || STILL_MOVES.has(shot.move)) return null
  return `This shot is a ${shot.move.toLowerCase()}, but its camera has no end, so the guide video holds still. AI video will make up the move, and near things like rocks and ground tend to morph. Set an end camera in the 3D preview (Set end), or change the move to Static.`
}
