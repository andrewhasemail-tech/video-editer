import { promises as fs } from 'node:fs'
import path from 'node:path'
import { MODEL_ID, parseCamKeyLoose, parseSetSpec, type ProposalBody, type SetObject } from '../../shared/agent'
import { findNode, listScenes } from '../../shared/binder'
import type { CamKey, ShotCamera } from '../../shared/camera'
import { MOVES, SHOT_TYPES, shotLabel, type Shot } from '../../shared/shots'
import type { ProjectMeta } from '../../shared/types'
import * as project from '../project'
import * as photos from '../photos'

/**
 * The one set of tools every agent uses: the built-in agent panel (any provider) and outside
 * agents over MCP. Tools that change the script or shot list only make proposals for the user to
 * accept; Blender-only ones can be applied straight away when the user turns that on.
 */

export interface ToolResult {
  text: string
  images?: { mime: string; data: string }[]
  isError?: boolean
}

export interface ToolServices {
  /** The project and scene open in the app, if any. */
  active(): { root: string; sceneId: string | null } | null
  meta(root: string): ProjectMeta
  serial<T>(root: string, job: () => Promise<T>): Promise<T>
  renderFrame(root: string, sceneId: string, key: CamKey, size?: { width: number; height: number }): Promise<{ png: Buffer; engine: string }>
  blenderAvailable(): Promise<boolean>
  /** Makes an agent's change (applied at once, shown in the chat); returns its id and whether it worked. */
  propose(root: string, sceneId: string, body: ProposalBody, source: string): Promise<{ id: string; auto: boolean; status?: string; error?: string }>
  /** Renders a shot's export folder; see the export_shot tool. */
  exportShot(root: string, sceneId: string, shotId: string, opts: { lastStill: boolean; quality?: 'quick' | 'final' }): Promise<{ folder: string; files: string[]; locked?: string[] }>
  /** Scales a picture down for a model (long side at most `max` px) and re-encodes it as JPEG. */
  /** Whether the user lets agents run Blender Python (a setting, off by default). */
  scriptsAllowed?(): boolean
  /** Runs Python in Blender on a scene's set and saves it; `models` maps Poly Haven ids to downloaded files. */
  runBlenderPython?(root: string, sceneId: string, code: string, models: Record<string, string>): Promise<{ output: string; error?: string }>
  /** Tells the app the set changed, so the preview reloads. */
  setChanged?(root: string, sceneId: string): void
  /** Poly Haven's free models (see polyhaven.ts). */
  models?: {
    search(query: string, limit?: number): Promise<{ id: string; name: string; categories: string[]; tags: string[]; size?: [number, number, number] }[]>
    thumbnail(id: string): Promise<Buffer | null>
    fetchModel(id: string): Promise<string>
  }
  shrinkImage?(data: Buffer, max: number): { data: Buffer; mime: string; width: number; height: number; origWidth: number; origHeight: number } | null
}

const vec3 = { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 }
const camKey = {
  type: 'object',
  description: 'Camera key in Blender coordinates: metres, Z up, ground at z = 0.',
  properties: {
    pos: { ...vec3, description: 'Camera position [x, y, z].' },
    target: { ...vec3, description: 'Point the camera looks at [x, y, z].' },
    lens: { type: 'number', description: 'Focal length in mm on a 36 mm sensor (e.g. 24 wide, 50 normal, 85 close).' }
  },
  required: ['pos', 'target', 'lens']
}
const sceneId = { type: 'string', description: 'Scene id from list_scenes. Leave out for the scene open in the app.' }

export const TOOL_DEFS = [
  {
    name: 'list_scenes',
    description: 'Lists the project\'s scenes in reading order with their ids, numbers, titles and synopses, and which one is open in the app.',
    input_schema: { type: 'object', properties: {} }
  },
  {
    name: 'read_scene',
    description: 'Reads a scene: title, synopsis, the full text (Markdown), and its shot list with labels (4A, 4B…), settings and cameras.',
    input_schema: { type: 'object', properties: { scene_id: sceneId } }
  },
  {
    name: 'propose_shots',
    description:
      'Proposes new shots to add to the end of a scene\'s shot list. The user reviews and accepts them in Video Generating App; nothing changes until then. Quote the exact words of the scene each shot covers, so the user can jump to that line.',
    input_schema: {
      type: 'object',
      properties: {
        scene_id: sceneId,
        shots: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              description: { type: 'string' },
              type: { type: 'string', description: `Shot type, one of: ${SHOT_TYPES.join(', ')}.` },
              lens: { type: 'number', description: 'Focal length in mm.' },
              move: { type: 'string', description: `Camera move, one of: ${MOVES.join(', ')}.` },
              length: { type: 'number', description: 'Length in seconds.' },
              quote: { type: 'string', description: 'Exact words from the scene this shot covers.' },
              notes: { type: 'string' }
            },
            required: ['description', 'type', 'lens', 'move', 'length']
          }
        }
      },
      required: ['shots']
    }
  },
  {
    name: 'set_shot_camera',
    description:
      'Places a shot\'s camera in the 3D set: a start key and, for a move, an end key. Read the scene first to see the set and existing shots. Use render_preview to check the framing.',
    input_schema: {
      type: 'object',
      properties: { scene_id: sceneId, shot: { type: 'string', description: 'Shot label such as "4B", or its id.' }, start: camKey, end: camKey },
      required: ['shot', 'start']
    }
  },
  {
    name: 'build_environment',
    description:
      'Builds a blockout set for a scene in Blender from simple shapes, replacing the current set (shot cameras are kept). Use it to turn a reference picture into a rough 3D layout: ground, walls, big furniture and props, people as 0.45 × 0.3 × 1.7 m boxes, sky colour and sun. Coordinates are metres, Z up, the ground at z = 0; pos is the centre of each object and size its full width (x), depth (y) and height (z).\n\nFrom a photo: first decide where the photo was taken from (camera height, usually 1.5–1.7 m; the horizon line tells you the tilt; lens 24–35 mm for most phone photos) and put that camera at about [0, -10, 1.6] looking along +y. Then place the ground, the big masses (buildings, walls, hills, trees as cones or cylinders) at the distances they appear, and the props. Give that camera as `camera` and the photo as `reference`: when the set is built straight away you get a render from that camera next to the photo, so you can compare and call this again to fix it.\n\nShapes: tree (a trunk and a lumpy crown filling the box; color is the leaves) for every tree, bush or hedge, never a sphere; stairs (real steps rising towards +y; turn with rotation); railing (posts and a rail along x, or, when its depth is over 0.3 m, a handrail climbing towards +y to sit on stairs of the same size); wedge for smooth ramps and roofs; cone for hills and spires. Spheres are only for round things such as balls and globe lamps.\n\nFor real-looking props (benches, chairs, vehicles, rocks, barrels, lamps…), find a free model with search_models and use shape "model" with its id in `model`: it is scaled to fit `size` keeping its proportions (use the size search_models gives for real scale) and stands on the bottom of that box. Models keep their own colours; set recolor to true to paint one in `color` (a yellow bench, say). Keep plain shapes for the ground, walls and buildings.\n\nMost photos are taken level: give the camera a target at the same height as the camera unless the horizon is clearly far from the middle of the photo.\n\nNever wrap the scene in a sky dome, a huge sphere or a room-sized box around the camera: they hide everything. Use `sky` for the sky colour; distant scenery can be large flat boxes or planes standing far away. Objects that would enclose the camera are left out.',
    input_schema: {
      type: 'object',
      properties: {
        scene_id: sceneId,
        summary: { type: 'string', description: 'One line on what the set is.' },
        objects: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              shape: {
                type: 'string',
                enum: ['box', 'cylinder', 'sphere', 'plane', 'wedge', 'cone', 'tree', 'stairs', 'railing', 'model'],
                description:
                  'tree: trunk and crown (any tree or bush). stairs: steps rising towards +y. railing: rail on posts along x, or climbing towards +y when deeper than 0.3 m. wedge: a smooth ramp rising towards +y. cone: hills, spires. model: a Poly Haven model, given in `model`.'
              },
              model: { type: 'string', description: 'For shape "model": the model id from search_models, e.g. "painted_wooden_bench".' },
              recolor: { type: 'boolean', description: 'For shape "model": paint the model in `color` instead of its own colours.' },
              pos: vec3,
              size: vec3,
              rotation: { type: 'number', description: 'Turn around the vertical axis, degrees.' },
              color: { ...vec3, description: 'Linear RGB, 0 to 1.' }
            },
            required: ['name', 'shape', 'pos', 'size', 'color']
          }
        },
        sky: { ...vec3, description: 'Sky colour, linear RGB 0 to 1.' },
        camera: { ...camKey, description: 'Where the reference photo was taken from, as a camera key. Used to render the result for comparison.' },
        reference: { type: 'string', description: 'File name of the reference picture this set copies (from list_references).' },
        sun: {
          type: 'object',
          properties: { elevation: { type: 'number' }, azimuth: { type: 'number' }, strength: { type: 'number' } }
        }
      },
      required: ['summary', 'objects']
    }
  },
  {
    name: 'run_blender_python',
    description:
      'Runs your own Python inside Blender on the scene\'s set and saves it, for anything build_environment\'s shapes cannot do: custom meshes (bmesh), modifiers (bevel, array, solidify, subdivision), materials, lights, curved walls, terraces, windows, clouds. Only works when the user has turned on "Let the agent write Blender scripts" in the Agent settings.\n\nThe set is already open. Available names: bpy, bmesh, math, Vector, scene (the set\'s scene), add_box(spec) (the same object specs as build_environment, e.g. add_box({"name": "Oak", "shape": "tree", "pos": [0, 5, 4], "size": [6, 5, 8], "color": [0.8, 0.4, 0.1]})), import_model(id, name, pos, size, rotation=0, color=None) for Poly Haven models listed in `models`, set_world(scene, sky, sun) and clear_set() (removes everything but the shot cameras, named SF_*). Use print() to report values back. Blender coordinates: metres, Z up, ground at z = 0. Never delete or move the SF_* cameras.\n\nIf the script raises an error the set is left as it was before it ran, and you get the traceback. Give `camera` (and `reference`) to get a render afterwards, next to the photo, and keep going until the render matches: a good set usually takes several rounds. Build in parts across several calls rather than one huge script.',
    input_schema: {
      type: 'object',
      properties: {
        scene_id: sceneId,
        code: { type: 'string', description: 'Python to run in Blender.' },
        models: { type: 'array', items: { type: 'string' }, description: 'Poly Haven model ids (from search_models) to download first, for import_model.' },
        camera: { ...camKey, description: 'Render the set from this camera afterwards.' },
        reference: { type: 'string', description: "A reference picture's file name: the render is made at its shape and returned beside it." }
      },
      required: ['code']
    }
  },
  {
    name: 'search_models',
    description:
      'Searches Poly Haven\'s free library of real 3D models (furniture, props, plants, rocks, vehicles; CC0) for build_environment. Returns ids, names and real sizes in metres. Set pictures to true to also see small previews of the first few.',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'What you need, e.g. "wooden chair", "street lamp", "potted plant".' },
        limit: { type: 'number', description: 'How many results, up to 40 (default 12).' },
        pictures: { type: 'boolean', description: 'Also return previews of the first 6 results.' }
      },
      required: ['query']
    }
  },
  {
    name: 'list_photos',
    description:
      "Lists the project's Photos: the location bible (one folder per location) and a reference folder per character, each with the user's notes and picture file names. Use them to keep sets, characters and shots consistent across scenes.",
    input_schema: {
      type: 'object',
      properties: { kind: { type: 'string', enum: ['locations', 'characters'], description: 'Only locations or only characters. Leave out for both.' } }
    }
  },
  {
    name: 'view_photo',
    description: 'Returns one picture from a location or character folder (see list_photos) so you can look at it.',
    input_schema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['locations', 'characters'] },
        folder: { type: 'string', description: 'The location or character name.' },
        file: { type: 'string' }
      },
      required: ['kind', 'folder', 'file']
    }
  },
  {
    name: 'list_references',
    description: 'Lists the reference pictures imported for a scene.',
    input_schema: { type: 'object', properties: { scene_id: sceneId } }
  },
  {
    name: 'view_reference',
    description: 'Returns one of the scene\'s reference pictures so you can look at it.',
    input_schema: { type: 'object', properties: { scene_id: sceneId, file: { type: 'string' } }, required: ['file'] }
  },
  {
    name: 'render_preview',
    description: 'Renders one frame of the scene\'s set in Blender, from a shot\'s camera start or from a camera key you give, and returns the picture.',
    input_schema: {
      type: 'object',
      properties: {
        scene_id: sceneId,
        shot: { type: 'string', description: 'Shot label or id.' },
        camera: camKey,
        reference: { type: 'string', description: "A reference picture's file name: renders at that picture's shape and returns the render and the picture together, to compare a set with its photo." }
      }
    }
  },
  {
    name: 'export_shot',
    description:
      "Renders a shot that has a camera into its own folder, Scenes/<scene>/Shots/<label>/, ready to load into an AI video generator: animation.mp4 (the camera move from Blender), first_frame.png, last_frame.png when last_frame is true, and shot.json (description, lens, move, length, camera keys, the script line). Returns the folder's full path. Rendering can take minutes.",
    input_schema: { type: 'object', properties: { scene_id: sceneId, shot: { type: 'string', description: 'Shot label like 4B, or its id.' }, last_frame: { type: 'boolean', description: 'Also render the last frame of the move (default: only if the shot has an end key).' }, quality: { type: 'string', enum: ['quick', 'final'], description: 'quick (default): plain grey shading, fast on any computer and enough as a motion reference. final: lit, much slower without a graphics card.' } }, required: ['shot'] }
  },
  {
    name: 'list_shot_exports',
    description: 'Lists the exported shot folders of a scene (Scenes/<scene>/Shots/<label>/) with their full paths and shot.json details, so you can hand them to a video generator.',
    input_schema: { type: 'object', properties: { scene_id: sceneId } }
  },
  {
    name: 'suggest_edit',
    description:
      'Suggests a change to the scene\'s text: replace one exact passage with new words. The user accepts or rejects it in Video Generating App; the text never changes without them. The passage must appear exactly once in the scene.',
    input_schema: {
      type: 'object',
      properties: { scene_id: sceneId, find: { type: 'string' }, replace: { type: 'string' }, reason: { type: 'string' } },
      required: ['find', 'replace', 'reason']
    }
  }
] as const

export type ToolName = (typeof TOOL_DEFS)[number]['name']

const IMAGE_EXT: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' }

function resolveScene(s: ToolServices, input: Record<string, unknown>): { root: string; meta: ProjectMeta; id: string; number: number; title: string; file: string } {
  const act = s.active()
  if (!act) throw new Error('No project is open in Video Generating App')
  const meta = s.meta(act.root)
  const id = typeof input.scene_id === 'string' && input.scene_id ? input.scene_id : act.sceneId
  if (!id) throw new Error('No scene is open. Pass scene_id (see list_scenes).')
  const node = findNode(meta.binder, id)
  if (!node || node.kind !== 'scene' || !node.file) throw new Error(`No scene with id ${id}`)
  return { root: act.root, meta, id, number: project.sceneNumber(meta, id), title: node.title, file: node.file }
}

function findShot(shots: Shot[], n: number, ref: unknown): { shot: Shot; label: string } {
  const r = String(ref ?? '').trim().toUpperCase()
  const i = shots.findIndex((x, j) => x.id.toUpperCase() === r || shotLabel(n, j) === r)
  if (i < 0) throw new Error(`No shot "${String(ref)}". Shots: ${shots.map((_, j) => shotLabel(n, j)).join(', ') || 'none yet'}`)
  return { shot: shots[i], label: shotLabel(n, i) }
}

export function referencesDir(root: string, file: string): string {
  return path.join(root, 'Scenes', file, 'references')
}

export async function listReferenceFiles(root: string, file: string): Promise<string[]> {
  try {
    return (await fs.readdir(referencesDir(root, file))).filter((f) => IMAGE_EXT[path.extname(f).toLowerCase()]).sort()
  } catch {
    return []
  }
}

/** A short line for the activity log. */
export function summarize(name: string, input: Record<string, unknown>): string {
  switch (name) {
    case 'propose_shots':
      return `${Array.isArray(input.shots) ? input.shots.length : 0} shots added`
    case 'set_shot_camera':
      return `camera for ${String(input.shot)}`
    case 'build_environment':
      return String(input.summary ?? 'environment')
    case 'search_models':
      return `Poly Haven: ${String(input.query ?? '')}`
    case 'run_blender_python':
      return `Blender script (${String(input.code ?? '').split('\n').length} lines)`
    case 'view_reference':
      return String(input.file)
    case 'view_photo':
      return `${String(input.folder)}: ${String(input.file)}`
    case 'export_shot':
      return `shot ${String(input.shot)}`
    case 'render_preview':
      return input.shot ? `frame of ${String(input.shot)}` : 'frame'
    case 'suggest_edit':
      return String(input.reason ?? 'text edit')
    default:
      return ''
  }
}

const isModelId = (v: unknown): v is string => typeof v === 'string' && MODEL_ID.test(v)

/** Downloads the Poly Haven models a set uses; ones that cannot be had become plain boxes. Returns a note for the agent. */
async function fetchModels(s: ToolServices, objects: SetObject[]): Promise<string> {
  const ids = [...new Set(objects.filter((o) => o.shape === 'model' && o.model).map((o) => o.model!))].slice(0, 20)
  if (!ids.length) return ''
  const files = new Map<string, string>()
  const failed: string[] = []
  for (const id of ids) {
    try {
      if (!s.models) throw new Error('not available')
      files.set(id, await s.models.fetchModel(id))
    } catch (e) {
      failed.push(`${id} (${e instanceof Error ? e.message : String(e)})`)
    }
  }
  for (const o of objects) {
    if (o.shape !== 'model') continue
    const file = o.model && files.get(o.model)
    if (file) o.file = file
    else {
      o.shape = 'box'
      delete o.model
    }
  }
  return `\nModels from Poly Haven: ${[...files.keys()].join(', ') || 'none'}.${failed.length ? ` Built as plain boxes instead: ${failed.join('; ')}.` : ''}`
}

/** Names the scene's shots whose cameras sit far outside a set, so the agent can offer new ones. */
async function strayCameras(s: ToolServices, sc: ReturnType<typeof resolveScene>, objects: SetObject[]): Promise<string> {
  const shots = await s.serial(sc.root, () => project.readShots(sc.root, sc.meta, sc.id))
  const lo = [Infinity, Infinity, Infinity]
  const hi = [-Infinity, -Infinity, -Infinity]
  for (const o of objects)
    for (let i = 0; i < 3; i++) {
      lo[i] = Math.min(lo[i], o.pos[i] - o.size[i] / 2)
      hi[i] = Math.max(hi[i], o.pos[i] + o.size[i] / 2)
    }
  const reach = Math.max(30, 1.5 * Math.max(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]))
  const away = (p: number[]): number => Math.hypot(...p.map((v, i) => Math.max(lo[i] - v, 0, v - hi[i])))
  const far = shots
    .map((x, i) => ({ label: shotLabel(sc.number, i), cam: x.camera }))
    .filter((x) => x.cam && [x.cam.start, x.cam.end, ...(x.cam.path ?? [])].some((k) => k && away(k.pos) > reach))
    .map((x) => x.label)
  return far.length
    ? `\nShot cameras far outside this set (probably placed for an earlier one): ${far.join(', ')}. They will not show it. Offer new cameras for them with set_shot_camera, and tell the user.`
    : ''
}

/** Renders the set from a camera, at the reference picture's shape when one is given, and returns both pictures. */
async function compare(s: ToolServices, sc: ReturnType<typeof resolveScene>, key: CamKey, reference?: string): Promise<ToolResult> {
  let refImage: { mime: string; data: string } | null = null
  let size: { width: number; height: number } | undefined
  let note = ''
  if (reference) {
    const file = path.basename(reference)
    if (!(await listReferenceFiles(sc.root, sc.file)).includes(file)) note = `\n(No reference picture named ${file}; rendering without it.)`
    else {
      const data = await fs.readFile(path.join(referencesDir(sc.root, sc.file), file))
      const small = s.shrinkImage?.(data, 1024)
      if (small) {
        refImage = { mime: small.mime, data: small.data.toString('base64') }
        const scale = 1024 / Math.max(small.origWidth, small.origHeight)
        size = { width: Math.round((small.origWidth * scale) / 2) * 2, height: Math.round((small.origHeight * scale) / 2) * 2 }
      } else if (data.length <= 5 * 1024 * 1024) refImage = { mime: IMAGE_EXT[path.extname(file).toLowerCase()], data: data.toString('base64') }
    }
  }
  const r = await s.renderFrame(sc.root, sc.id, key, size)
  const flat = Math.hypot(key.target[0] - key.pos[0], key.target[1] - key.pos[1])
  const tilt = Math.round((Math.atan2(key.target[2] - key.pos[2], flat) * 180) / Math.PI)
  if (Math.abs(tilt) >= 8)
    note += `\nThis camera tilts ${tilt > 0 ? 'up' : 'down'} ${Math.abs(tilt)}°. If the photo's horizon is near the middle, the photo is level: set the target's height to the camera's.`
  const images = [{ mime: 'image/png', data: r.png.toString('base64') }, ...(refImage ? [refImage] : [])]
  return {
    text: refImage
      ? `First picture: the set rendered from camera ${JSON.stringify(key)} with ${r.engine}. Second: the reference photo. Compare horizon height, where the big shapes sit, their sizes and colours, and adjust.${note}`
      : `Rendered with ${r.engine}:${note}`,
    images
  }
}

export async function runTool(s: ToolServices, name: string, input: Record<string, unknown>, source: string): Promise<ToolResult> {
  try {
    return await run(s, name, input ?? {}, source)
  } catch (e) {
    return { text: e instanceof Error ? e.message : String(e), isError: true }
  }
}

async function run(s: ToolServices, name: string, input: Record<string, unknown>, source: string): Promise<ToolResult> {
  switch (name) {
    case 'list_scenes': {
      const act = s.active()
      if (!act) throw new Error('No project is open in Video Generating App')
      const meta = s.meta(act.root)
      const scenes = listScenes(meta.binder).map((n, i) => ({ id: n.id, number: i + 1, title: n.title, synopsis: n.synopsis ?? '', open: n.id === act.sceneId }))
      return { text: JSON.stringify({ project: meta.name, scenes }, null, 1) }
    }
    case 'read_scene': {
      const sc = resolveScene(s, input)
      const [text, shots] = await s.serial(sc.root, async () => [await project.readScene(sc.root, sc.meta, sc.id), await project.readShots(sc.root, sc.meta, sc.id)] as const)
      const node = findNode(sc.meta.binder, sc.id)!
      const list = shots.map((x, i) => ({ label: shotLabel(sc.number, i), id: x.id, description: x.description, type: x.type, lens: x.lens, move: x.move, length: x.length, status: x.status, quote: x.quote, ...(x.prompt ? { video_prompt: x.prompt, video_model: x.videoModel ?? 'seedance' } : {}), camera: x.camera && { start: x.camera.start, end: x.camera.end, ...(x.camera.path ? { recorded_by_hand: `${x.camera.path.length} samples` } : {}) } }))
      const refs = await listReferenceFiles(sc.root, sc.file)
      return {
        text: JSON.stringify({ scene_id: sc.id, number: sc.number, title: sc.title, synopsis: node.synopsis ?? '', references: refs, shots: list }, null, 1) + `\n\n--- Scene text ---\n${text}`
      }
    }
    case 'propose_shots': {
      const sc = resolveScene(s, input)
      const raw = Array.isArray(input.shots) ? input.shots.slice(0, 40) : []
      if (!raw.length) throw new Error('No shots given')
      const shots: Partial<Shot>[] = raw.map((x: Record<string, unknown>) => ({
        description: String(x.description ?? '').slice(0, 2000),
        type: String(x.type ?? 'Medium').slice(0, 60),
        lens: Number(x.lens) > 0 ? Number(x.lens) : 35,
        move: String(x.move ?? 'Static').slice(0, 60),
        length: Number(x.length) > 0 ? Math.min(600, Number(x.length)) : 3,
        ...(x.quote ? { quote: String(x.quote).slice(0, 600) } : {}),
        ...(x.notes ? { notes: String(x.notes).slice(0, 2000) } : {})
      }))
      const p = await s.propose(sc.root, sc.id, { kind: 'shots', shots }, source)
      if (p.status === 'failed') throw new Error(`Adding the shots failed: ${p.error ?? 'unknown error'}`)
      return { text: `Added ${shots.length} shot(s) to scene ${sc.number}.` }
    }
    case 'set_shot_camera': {
      const sc = resolveScene(s, input)
      const shots = await s.serial(sc.root, () => project.readShots(sc.root, sc.meta, sc.id))
      const { shot, label } = findShot(shots, sc.number, input.shot)
      const start = parseCamKeyLoose(input.start)
      if (!start) throw new Error('start needs pos, target and lens, with pos different from target')
      const end = input.end ? parseCamKeyLoose(input.end) : null
      const camera: ShotCamera = end ? { start, end } : { start }
      const p = await s.propose(sc.root, sc.id, { kind: 'camera', shotId: shot.id, label, camera }, source)
      if (p.status === 'failed') throw new Error(`Setting the camera for ${label} failed: ${p.error ?? 'unknown error'}`)
      return { text: `Camera for ${label} set.` }
    }
    case 'build_environment': {
      const sc = resolveScene(s, input)
      if (!(await s.blenderAvailable())) throw new Error('Blender is not installed or Video Generating App cannot find it, so the set cannot be built')
      const set = parseSetSpec(input)
      let warn = set.dropped?.length
        ? `\nLeft out ${set.dropped.join(', ')}: they would enclose the camera (a sky dome or a box around the view). Use sky for the sky colour, and far scenery as flat boxes or planes.`
        : ''
      delete set.dropped
      if (!set.objects.length) throw new Error('No objects to build.' + warn)
      warn += await fetchModels(s, set.objects)
      warn += await strayCameras(s, sc, set.objects)
      const p = await s.propose(sc.root, sc.id, { kind: 'environment', summary: String(input.summary ?? '').slice(0, 200), set }, source)
      const cam = parseCamKeyLoose(input.camera)
      if (!cam) return { text: `Built the set (${set.objects.length} objects). Use render_preview with a camera and the reference to compare it with the photo.${warn}` }
      const cmp = await compare(s, sc, cam, typeof input.reference === 'string' ? input.reference : undefined)
      return { text: `Built the set (${set.objects.length} objects).${warn}\n${cmp.text}`, images: cmp.images }
    }
    case 'run_blender_python': {
      const sc = resolveScene(s, input)
      if (!s.scriptsAllowed?.() || !s.runBlenderPython)
        throw new Error('Blender scripts are turned off. Ask the user to turn on "Let the agent write Blender scripts" in the Agent settings, or use build_environment.')
      if (!(await s.blenderAvailable())) throw new Error('Blender is not installed or Video Generating App cannot find it')
      const code = String(input.code ?? '')
      if (!code.trim()) throw new Error('No code given')
      if (code.length > 200_000) throw new Error('The script is too long; build the set in several calls.')
      const ids = (Array.isArray(input.models) ? input.models : []).filter(isModelId).slice(0, 20)
      const models: Record<string, string> = {}
      const missing: string[] = []
      for (const id of ids) {
        try {
          if (!s.models) throw new Error('not available')
          models[id] = await s.models.fetchModel(id)
        } catch (e) {
          missing.push(`${id} (${e instanceof Error ? e.message : String(e)})`)
        }
      }
      const r = await s.runBlenderPython(sc.root, sc.id, code, models)
      const out = r.output.trim() ? `Output:\n${r.output.slice(-6000)}` : 'No output.'
      const notMade = missing.length ? `\nCould not get these models: ${missing.join('; ')}.` : ''
      if (r.error) return { text: `The script failed, so the set was left as it was.\n${r.error.slice(-4000)}\n${out}${notMade}`, isError: true }
      s.setChanged?.(sc.root, sc.id)
      const cam = parseCamKeyLoose(input.camera)
      if (!cam) return { text: `Done and saved. ${out}${notMade}` }
      const cmp = await compare(s, sc, cam, typeof input.reference === 'string' ? input.reference : undefined)
      return { text: `Done and saved. ${out}${notMade}\n${cmp.text}`, images: cmp.images }
    }
    case 'search_models': {
      if (!s.models) throw new Error('Model search is not available here')
      const found = await s.models.search(String(input.query ?? ''), Number(input.limit) || 12)
      if (!found.length) return { text: 'No Poly Haven models match. Try simpler words, or build it from shapes.' }
      const images: { mime: string; data: string }[] = []
      let shown = ''
      if (input.pictures === true) {
        const thumbs = await Promise.all(found.slice(0, 6).map((m) => s.models!.thumbnail(m.id)))
        const ids: string[] = []
        thumbs.forEach((t, i) => {
          if (!t) return
          images.push({ mime: 'image/png', data: t.toString('base64') })
          ids.push(found[i].id)
        })
        shown = ids.join(', ')
      }
      return {
        text: `Poly Haven models (free, CC0):\n${JSON.stringify(found, null, 1)}${shown ? `\nPictures, in order: ${shown}` : ''}`,
        ...(images.length ? { images } : {})
      }
    }
    case 'list_references': {
      const sc = resolveScene(s, input)
      const files = await listReferenceFiles(sc.root, sc.file)
      return { text: files.length ? files.join('\n') : 'No reference pictures for this scene yet.' }
    }
    case 'list_photos': {
      const act = s.active()
      if (!act) throw new Error('No project is open in Video Generating App')
      const kinds: photos.PhotoKind[] = photos.isKind(input.kind) ? [input.kind] : ['locations', 'characters']
      const out: Record<string, unknown> = {}
      for (const k of kinds) out[k] = await photos.listGroups(act.root, k)
      return { text: JSON.stringify(out, null, 1) }
    }
    case 'view_photo': {
      const act = s.active()
      if (!act) throw new Error('No project is open in Video Generating App')
      if (!photos.isKind(input.kind)) throw new Error('kind must be locations or characters')
      const file = photos.photoPath(act.root, input.kind, String(input.folder ?? ''), String(input.file ?? ''))
      const data = await fs.readFile(file).catch(() => {
        throw new Error(`No picture ${path.basename(file)} in ${String(input.folder)}`)
      })
      const small = s.shrinkImage?.(data, 1568)
      if (small) return { text: `${String(input.folder)}: ${path.basename(file)}`, images: [{ mime: small.mime, data: small.data.toString('base64') }] }
      if (data.length > 5 * 1024 * 1024) throw new Error('That picture is over 5 MB, too big to send to an agent')
      return { text: `${String(input.folder)}: ${path.basename(file)}`, images: [{ mime: IMAGE_EXT[path.extname(file).toLowerCase()], data: data.toString('base64') }] }
    }
    case 'view_reference': {
      const sc = resolveScene(s, input)
      const file = path.basename(String(input.file ?? ''))
      if (!(await listReferenceFiles(sc.root, sc.file)).includes(file)) throw new Error(`No reference picture named ${file}`)
      const data = await fs.readFile(path.join(referencesDir(sc.root, sc.file), file))
      // Phone photos are often 5–15 MB and 4000+ px: models take at most 5 MB and see about 1568 px anyway.
      const small = s.shrinkImage?.(data, 1568)
      if (small) {
        return {
          text: `Reference picture ${file} (${small.origWidth}×${small.origHeight}, shown at ${small.width}×${small.height}):`,
          images: [{ mime: small.mime, data: small.data.toString('base64') }]
        }
      }
      if (data.length > 5 * 1024 * 1024) throw new Error('That picture is over 5 MB, too big to send to an agent')
      return { text: `Reference picture ${file}:`, images: [{ mime: IMAGE_EXT[path.extname(file).toLowerCase()], data: data.toString('base64') }] }
    }
    case 'export_shot': {
      const sc = resolveScene(s, input)
      if (!(await s.blenderAvailable())) throw new Error('Blender is not installed or Video Generating App cannot find it, so the shot cannot be rendered')
      const shots = await s.serial(sc.root, () => project.readShots(sc.root, sc.meta, sc.id))
      const { shot, label } = findShot(shots, sc.number, input.shot)
      if (!shot.camera) throw new Error(`Shot ${label} has no camera yet. Set one with set_shot_camera first.`)
      const last = typeof input.last_frame === 'boolean' ? input.last_frame : !!shot.camera.end
      const r = await s.exportShot(sc.root, sc.id, shot.id, { lastStill: last, quality: input.quality === 'final' ? 'final' : 'quick' })
      return {
        text:
          `Exported shot ${label} to ${r.folder}\nFiles: ${r.files.join(', ')}` +
          (r.locked?.length ? `\n${r.locked.join(', ')} was open in another program, so the new file was saved under the name listed above; tell the user.` : '')
      }
    }
    case 'list_shot_exports': {
      const sc = resolveScene(s, input)
      const base = path.join(sc.root, 'Scenes', sc.file, 'Shots')
      let names: string[] = []
      try {
        names = (await fs.readdir(base, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name).sort()
      } catch {
        // none yet
      }
      if (!names.length) return { text: 'No shots exported for this scene yet. Use export_shot.' }
      const out = []
      for (const n of names) {
        const folder = path.join(base, n)
        let info: unknown = null
        try {
          info = JSON.parse(await fs.readFile(path.join(folder, 'shot.json'), 'utf8'))
        } catch {
          // folder without metadata
        }
        out.push({ folder, files: (await fs.readdir(folder)).sort(), info })
      }
      return { text: JSON.stringify(out, null, 1) }
    }
    case 'render_preview': {
      const sc = resolveScene(s, input)
      let key = input.camera ? parseCamKeyLoose(input.camera) : null
      if (!key && input.shot) {
        const shots = await s.serial(sc.root, () => project.readShots(sc.root, sc.meta, sc.id))
        const { shot, label } = findShot(shots, sc.number, input.shot)
        if (!shot.camera) throw new Error(`Shot ${label} has no camera yet`)
        key = shot.camera.start
      }
      if (!key) throw new Error('Give a shot or a camera')
      if (typeof input.reference === 'string' && input.reference) return compare(s, sc, key, input.reference)
      const r = await s.renderFrame(sc.root, sc.id, key)
      return { text: `Rendered with ${r.engine}:`, images: [{ mime: 'image/png', data: r.png.toString('base64') }] }
    }
    case 'suggest_edit': {
      const sc = resolveScene(s, input)
      const find = String(input.find ?? '')
      const text = await s.serial(sc.root, () => project.readScene(sc.root, sc.meta, sc.id))
      const count = find ? text.split(find).length - 1 : 0
      if (count !== 1) throw new Error(count ? `That passage appears ${count} times; quote more of it so it is unique` : 'That passage is not in the scene text (quote it exactly)')
      const p = await s.propose(sc.root, sc.id, { kind: 'edit', find, replace: String(input.replace ?? ''), reason: String(input.reason ?? '').slice(0, 500) }, source)
      if (p.status === 'failed') throw new Error(`The edit could not be made: ${p.error ?? 'unknown error'}`)
      return { text: 'Edit made.' }
    }
    default:
      throw new Error(`Unknown tool ${name}`)
  }
}
