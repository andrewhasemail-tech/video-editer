import type { CamKey, ShotCamera, Vec3 } from './camera'
import type { Shot } from './shots'

/**
 * Built-in agent providers. "claudecode" runs the Claude Code program on this computer with the
 * user's own claude.ai sign-in. "local" is any OpenAI-compatible server, such as Ollama or LM Studio.
 */
export const PROVIDERS = {
  claudecode: { label: 'Claude (your Claude sign-in, no API key)', defaultModel: 'default', needsKey: false, baseURL: '' },
  anthropic: { label: 'Anthropic (Claude)', defaultModel: 'claude-opus-5-5', needsKey: true, baseURL: '' },
  openai: { label: 'OpenAI', defaultModel: '', needsKey: true, baseURL: '' },
  google: { label: 'Google (Gemini)', defaultModel: '', needsKey: true, baseURL: 'https://generativelanguage.googleapis.com/v1beta/openai/' },
  local: { label: 'Local or other (OpenAI-compatible)', defaultModel: '', needsKey: false, baseURL: 'http://localhost:11434/v1' }
} as const
export type ProviderId = keyof typeof PROVIDERS

export interface AgentSettings {
  provider: ProviderId
  /** Model per provider. */
  models: Partial<Record<ProviderId, string>>
  /** Base URL for the local provider. */
  localURL: string
  /** Which providers have a saved key (keys themselves never leave the main process). */
  hasKey: Partial<Record<ProviderId, boolean>>
  /** Build agent sets in Blender without asking. */
  autoApplyBlender: boolean
  /** Let agents run their own Python in Blender (run_blender_python). Off until the user turns it on. */
  blenderScripts: boolean
  /** Who drives shot cameras: the user ("manual") or the agent ("auto", its camera changes apply at once). */
  cameraMode: 'manual' | 'auto'
  mcpEnabled: boolean
  mcpPort: number
  /** Shown in Settings so the user can connect outside agents. */
  mcpToken: string
  mcpRunning: boolean
}

/** One primitive in a blockout set, in Blender coordinates (metres, Z up). */
export interface SetObject {
  name: string
  shape: 'box' | 'cylinder' | 'sphere' | 'plane' | 'wedge' | 'cone' | 'model' | 'tree' | 'stairs' | 'railing'
  /** For shape "model": paint the model in `color` instead of its own textures. */
  recolor?: boolean
  /** For shape "model": a Poly Haven model id (search_models). It is scaled to fit size, standing on the bottom of the box. */
  model?: string
  /** The downloaded model's .gltf, filled in by Video Generating App, never taken from an agent. */
  file?: string
  pos: Vec3
  size: Vec3
  /** Rotation around the vertical axis in degrees. */
  rotation?: number
  color: [number, number, number]
}

export interface SetSpec {
  objects: SetObject[]
  /** Objects left out because they would enclose the camera (a sky dome, a huge box); tell the agent. */
  dropped?: string[]
  sky?: [number, number, number]
  /** Sun elevation and direction in degrees. */
  sun?: { elevation: number; azimuth: number; strength?: number }
}

export type ProposalBody =
  | { kind: 'shots'; shots: Partial<Shot>[] }
  | { kind: 'camera'; shotId: string; label: string; camera: ShotCamera }
  | { kind: 'environment'; summary: string; set: SetSpec }
  | { kind: 'edit'; find: string; replace: string; reason: string }

export type Proposal = ProposalBody & {
  id: string
  root: string
  sceneId: string
  sceneTitle: string
  /** Which agent made it, e.g. "Claude (claude-opus-5-5)" or "MCP: claude-code". */
  source: string
  at: string
  status: 'pending' | 'accepted' | 'rejected' | 'failed'
  error?: string
  /** Blender-only proposals may be applied without asking when auto-apply is on. */
  blenderOnly: boolean
}

export interface ActivityEntry {
  at: string
  source: string
  tool: string
  summary: string
  ok: boolean
}

export type ChatPart =
  | { type: 'text'; text: string }
  | { type: 'tool'; name: string; summary: string; ok: boolean }
  | { type: 'image'; url: string }
  /** A change an agent made (a Proposal, applied at once), shown in the chat where it happened. */
  | { type: 'change'; id: string }

export interface ChatMessage {
  role: 'user' | 'assistant' | 'error'
  parts: ChatPart[]
}

export interface AgentState {
  busy: boolean
  messages: ChatMessage[]
  proposals: Proposal[]
  activity: ActivityEntry[]
}

const clamp = (n: unknown, lo: number, hi: number, d: number): number => {
  const v = typeof n === 'number' && Number.isFinite(n) ? n : d
  return Math.min(hi, Math.max(lo, v))
}
const vec = (v: unknown, lo: number, hi: number, d: Vec3): Vec3 =>
  Array.isArray(v) && v.length === 3 ? (v.map((x, i) => clamp(x, lo, hi, d[i])) as Vec3) : d
const rgb = (v: unknown): [number, number, number] => vec(v, 0, 1, [0.6, 0.6, 0.6])

export const SHAPES: SetObject['shape'][] = ['box', 'cylinder', 'sphere', 'plane', 'wedge', 'cone', 'model', 'tree', 'stairs', 'railing']

/** Poly Haven model ids: letters, digits, _ and - (e.g. "Barrel_01", "potted_plant_01"). */
export const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/

/** Cleans an agent's set description: limits sizes and counts so a bad call can't hang Blender. */
export function parseSetSpec(raw: unknown): SetSpec {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const list = Array.isArray(o.objects) ? o.objects.slice(0, 200) : []
  const objects: SetObject[] = list
    .filter((x): x is Record<string, unknown> => !!x && typeof x === 'object')
    .map((x, i) => {
      const model = typeof x.model === 'string' && MODEL_ID.test(x.model) ? x.model : undefined
      const shape = SHAPES.includes(x.shape as 'box') ? (x.shape as SetObject['shape']) : 'box'
      return {
        name: (typeof x.name === 'string' && x.name.trim() ? x.name.trim() : `Object ${i + 1}`).slice(0, 60),
        // A model without a usable id stays a box of the same size.
        shape: shape === 'model' && !model ? 'box' : model && shape !== 'model' ? 'model' : shape,
        ...(model ? { model } : {}),
        ...(model && x.recolor === true ? { recolor: true } : {}),
        pos: vec(x.pos, -500, 500, [0, 0, 0]),
        size: vec(x.size, 0.01, 500, [1, 1, 1]),
        rotation: clamp(x.rotation, -360, 360, 0),
        color: rgb(x.color)
      }
    })
  const spec: SetSpec = { objects }
  const cam = parseCamKeyLoose(o.camera)
  // Things that would swallow the view: sky domes, and anything the photo's camera would sit inside.
  const dropped: string[] = []
  spec.objects = objects.filter((x) => {
    const inside = (p: Vec3): boolean => p.every((v, i) => Math.abs(v - x.pos[i]) < x.size[i] / 2)
    const dome = x.shape === 'sphere' && Math.max(...x.size) > 40
    if (dome || (cam && x.shape !== 'plane' && inside(cam.pos)) || inside([0, 0, 1.6]) && Math.min(...x.size) > 20) {
      dropped.push(x.name)
      return false
    }
    return true
  })
  if (dropped.length) spec.dropped = dropped
  if (o.sky) spec.sky = rgb(o.sky)
  if (o.sun && typeof o.sun === 'object') {
    const s = o.sun as Record<string, unknown>
    spec.sun = { elevation: clamp(s.elevation, 0, 90, 45), azimuth: clamp(s.azimuth, -360, 360, 30), strength: clamp(s.strength, 0, 20, 3) }
  }
  return spec
}

export function parseCamKeyLoose(v: unknown): CamKey | null {
  if (!v || typeof v !== 'object') return null
  const o = v as Record<string, unknown>
  if (!Array.isArray(o.pos) || !Array.isArray(o.target)) return null
  const pos = vec(o.pos, -1000, 1000, [0, 0, 0])
  const target = vec(o.target, -1000, 1000, [0, 0, 0])
  if (pos.every((n, i) => Math.abs(n - target[i]) < 1e-6)) return null
  return { pos, target, lens: clamp(o.lens, 8, 300, 35) }
}

/** Replaces the text if it occurs exactly once; otherwise returns null and changes nothing. */
export function applyTextEdit(text: string, find: string, replace: string): string | null {
  if (!find) return null
  const first = text.indexOf(find)
  if (first >= 0) return text.indexOf(find, first + 1) >= 0 ? null : text.slice(0, first) + replace + text.slice(first + find.length)
  return null
}
