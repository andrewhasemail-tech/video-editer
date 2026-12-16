/**
 * Camera keys for a shot, in Blender's coordinates: metres, Z up. The preview converts to
 * three.js (Y up) at its edge, so shots.json and the .blend file always agree.
 */
export type Vec3 = [number, number, number]

export interface CamKey {
  pos: Vec3
  /** The point the camera looks at. */
  target: Vec3
  /** Focal length in mm on a 36 mm wide sensor. */
  lens: number
}

export interface ShotCamera {
  start: CamKey
  /** Where the move ends; absent for a locked-off shot. */
  end?: CamKey
  /**
   * A move recorded by hand: camera keys sampled evenly over the shot's length (PATH_RATE a
   * second), first equal to start and last to end. Without it the move eases from start to end.
   */
  path?: CamKey[]
}

export const PATH_RATE = 24
export const MAX_PATH = 60 * PATH_RATE

export const DEFAULT_KEY: CamKey = { pos: [7, -9, 1.7], target: [0, 0, 1.2], lens: 35 }
export const FPS = 24
export const SENSOR_WIDTH = 36

const finite = (v: unknown, lim = 100000): number | null =>
  typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= lim ? v : null

function vec(v: unknown): Vec3 | null {
  if (!Array.isArray(v) || v.length !== 3) return null
  const out = v.map((n) => finite(n))
  return out.every((n) => n !== null) ? (out as Vec3) : null
}

export function parseKey(v: unknown): CamKey | null {
  if (!v || typeof v !== 'object') return null
  const o = v as Record<string, unknown>
  const pos = vec(o.pos)
  const target = vec(o.target)
  const lens = finite(o.lens)
  if (!pos || !target || lens === null || lens < 1 || lens > 2000) return null
  // A camera looking at its own position has no direction.
  if (pos.every((n, i) => Math.abs(n - target[i]) < 1e-6)) return null
  return { pos, target, lens }
}

export function parseShotCamera(v: unknown): ShotCamera | undefined {
  if (!v || typeof v !== 'object') return undefined
  const start = parseKey((v as { start?: unknown }).start)
  if (!start) return undefined
  const end = parseKey((v as { end?: unknown }).end)
  const raw = (v as { path?: unknown }).path
  if (Array.isArray(raw) && raw.length >= 2) {
    const path = raw.slice(0, MAX_PATH).map(parseKey)
    if (path.every((k): k is CamKey => !!k)) return { start: path[0], end: path[path.length - 1], path }
  }
  return end ? { start, end } : { start }
}

const lerp = (a: number, b: number, t: number): number => a + (b - a) * t
const lerp3 = (a: Vec3, b: Vec3, t: number): Vec3 => [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)]

/** Smooth start and stop, like Blender's default Bezier keys. */
export const ease = (t: number): number => (t <= 0 ? 0 : t >= 1 ? 1 : t * t * (3 - 2 * t))

/** The camera at time t (0 to 1) through the move. */
export function keyAt(cam: ShotCamera, t: number): CamKey {
  if (cam.path && cam.path.length >= 2) {
    // A recorded move plays back as it was driven: straight between samples, no easing.
    const x = Math.min(1, Math.max(0, t)) * (cam.path.length - 1)
    const i = Math.min(cam.path.length - 2, Math.floor(x))
    const a = cam.path[i]
    const b = cam.path[i + 1]
    const f = x - i
    return { pos: lerp3(a.pos, b.pos, f), target: lerp3(a.target, b.target, f), lens: lerp(a.lens, b.lens, f) }
  }
  if (!cam.end) return cam.start
  const e = ease(t)
  return { pos: lerp3(cam.start.pos, cam.end.pos, e), target: lerp3(cam.start.target, cam.end.target, e), lens: lerp(cam.start.lens, cam.end.lens, e) }
}

/** Horizontal field of view in degrees for a focal length on the 36 mm sensor. */
export function horizontalFov(lens: number): number {
  return (2 * Math.atan(SENSOR_WIDTH / 2 / lens) * 180) / Math.PI
}

/** three.js wants the vertical field of view for a given width/height ratio. */
export function verticalFov(lens: number, aspect: number): number {
  const h = Math.atan(SENSOR_WIDTH / 2 / lens)
  return (2 * Math.atan(Math.tan(h) / aspect) * 180) / Math.PI
}

/** Blender (x, y, z) with Z up to three.js (x, y, z) with Y up, as the glTF exporter does. */
export const toThree = ([x, y, z]: Vec3): Vec3 => [x, z, -y]
export const fromThree = ([x, y, z]: Vec3): Vec3 => [x, -z, y]

const round = (n: number): number => Math.round(n * 1000) / 1000
export const roundKey = (k: CamKey): CamKey => ({ pos: k.pos.map(round) as Vec3, target: k.target.map(round) as Vec3, lens: round(k.lens) })

/** Starter set for a new scene: ground, a few walls and boxes to frame against. Blender builds it, and the preview builds the same when Blender isn't available. */
export interface BlockoutBox {
  name: string
  /** Centre, Blender coordinates. */
  pos: Vec3
  size: Vec3
  color: [number, number, number]
}

export const STARTER_SET: BlockoutBox[] = [
  { name: 'Ground', pos: [0, 0, -0.05], size: [30, 30, 0.1], color: [0.32, 0.33, 0.35] },
  { name: 'Wall back', pos: [0, 6, 1.5], size: [12, 0.2, 3], color: [0.55, 0.5, 0.45] },
  { name: 'Wall left', pos: [-6, 1, 1.5], size: [0.2, 10, 3], color: [0.5, 0.47, 0.43] },
  { name: 'Table', pos: [0, 1, 0.375], size: [1.8, 0.9, 0.75], color: [0.45, 0.3, 0.2] },
  { name: 'Figure A', pos: [-0.6, 0, 0.85], size: [0.45, 0.3, 1.7], color: [0.85, 0.55, 0.25] },
  { name: 'Figure B', pos: [0.9, 2, 0.85], size: [0.45, 0.3, 1.7], color: [0.3, 0.55, 0.85] },
  { name: 'Crate', pos: [3.5, 3.5, 0.5], size: [1, 1, 1], color: [0.6, 0.55, 0.35] },
  { name: 'Pillar', pos: [-3, 3.5, 1.5], size: [0.5, 0.5, 3], color: [0.6, 0.6, 0.62] }
]
