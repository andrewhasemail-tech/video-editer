import { keyAt, SENSOR_WIDTH, type ShotCamera, type Vec3 } from './camera'

/**
 * A walking figure: a simple mannequin that walks in a straight line through the shot, so LTX's
 * union control can follow its pose (OpenPose skeleton) even when the person is small in frame.
 * Blender coordinates, metres, Z up. `from` and `to` are points on the ground.
 */
export interface Walker {
  from: Vec3
  to: Vec3
  /** Standing height in metres. */
  height: number
}

export const WALKER_HEIGHT = 1.7

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= 100000
const vec = (v: unknown): Vec3 | null => (Array.isArray(v) && v.length === 3 && v.every(finite) ? (v as Vec3) : null)

export function parseWalker(v: unknown): Walker | undefined {
  if (!v || typeof v !== 'object') return undefined
  const o = v as Record<string, unknown>
  const from = vec(o.from)
  const to = vec(o.to) ?? from
  if (!from || !to) return undefined
  const height = finite(o.height) && o.height >= 0.05 && o.height <= 1000 ? o.height : WALKER_HEIGHT
  return { from, to, height }
}

/**
 * The 18 OpenPose body points: 0 nose, 1 neck, 2-4 right shoulder, elbow, wrist, 5-7 left
 * shoulder, elbow, wrist, 8-10 right hip, knee, ankle, 11-13 left hip, knee, ankle, 14 right eye,
 * 15 left eye, 16 right ear, 17 left ear.
 */
export const POSE_POINTS = 18

/** Pairs of points joined by a limb, in OpenPose's drawing order (its colours follow this order). */
export const POSE_LIMBS: [number, number][] = [
  [1, 2],
  [1, 5],
  [2, 3],
  [3, 4],
  [5, 6],
  [6, 7],
  [1, 8],
  [8, 9],
  [9, 10],
  [1, 11],
  [11, 12],
  [12, 13],
  [1, 0],
  [0, 14],
  [14, 16],
  [0, 15],
  [15, 17]
]

/** OpenPose's colour per point and per limb (RGB). */
export const POSE_COLORS: [number, number, number][] = [
  [255, 0, 0],
  [255, 85, 0],
  [255, 170, 0],
  [255, 255, 0],
  [170, 255, 0],
  [85, 255, 0],
  [0, 255, 0],
  [0, 255, 85],
  [0, 255, 170],
  [0, 255, 255],
  [0, 170, 255],
  [0, 85, 255],
  [0, 0, 255],
  [85, 0, 255],
  [170, 0, 255],
  [255, 0, 255],
  [255, 0, 170],
  [255, 0, 85]
]

const add = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
const scale = (a: Vec3, s: number): Vec3 => [a[0] * s, a[1] * s, a[2] * s]
const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
const dot = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
const norm = (a: Vec3): Vec3 => {
  const l = Math.hypot(...a)
  return l > 1e-9 ? scale(a, 1 / l) : [0, 0, 0]
}

/** Which way the figure faces: along its walk, or towards -Y (Blender's front view) when it stands still. */
function heading(w: Walker): { fwd: Vec3; right: Vec3; dist: number } {
  const flat: Vec3 = [w.to[0] - w.from[0], w.to[1] - w.from[1], 0]
  const dist = Math.hypot(flat[0], flat[1])
  const fwd: Vec3 = dist > 1e-6 ? norm(flat) : [0, -1, 0]
  return { fwd, right: cross(fwd, [0, 0, 1]), dist }
}

/**
 * The figure's 18 points in the world at time t (0 to 1 through the shot). It walks at an even
 * pace from `from` to `to`, about one stride per 0.8 of its height, legs and arms swinging.
 */
export function walkerPose(w: Walker, t: number): Vec3[] {
  const H = w.height
  const { fwd, right, dist } = heading(w)
  const u = Math.min(1, Math.max(0, t))
  const ground: Vec3 = add(w.from, scale(sub(w.to, w.from), u))
  // Phase: a full cycle (two steps) per stride length. Standing still holds the legs together.
  const stride = 0.8 * H
  const walking = dist > 0.05 * H
  const phase = walking ? ((u * dist) / stride) * 2 * Math.PI : 0
  const amp = walking ? 1 : 0
  // A point at f forward, r to the right and z up from the spot under the figure's hips.
  const at = (f: number, r: number, z: number): Vec3 => add(ground, add(add(scale(fwd, f), scale(right, r)), [0, 0, z]))
  const bob = amp * 0.012 * H * Math.cos(2 * phase)
  const hipZ = 0.52 * H + bob
  const thigh = 0.255 * H
  const shin = 0.255 * H

  const leg = (side: number, ph: number): [Vec3, Vec3, Vec3] => {
    const r = side * 0.055 * H
    const foot = amp * 0.17 * H * Math.sin(ph)
    const lift = amp * 0.07 * H * Math.max(0, Math.cos(ph))
    const ankleZ = 0.045 * H + lift
    // Two-bone leg, knee bending forward.
    const vf = foot
    const vz = ankleZ - hipZ
    const d = Math.min(thigh + shin - 1e-4 * H, Math.max(1e-6, Math.hypot(vf, vz)))
    const a = Math.acos(Math.min(1, Math.max(-1, (thigh * thigh + d * d - shin * shin) / (2 * thigh * d))))
    const ux = vf / Math.hypot(vf, vz)
    const uz = vz / Math.hypot(vf, vz)
    // Rotate the hip-to-ankle direction towards forward by a (counter-clockwise in forward/up).
    const kf = thigh * (ux * Math.cos(a) - uz * Math.sin(a))
    const kz = thigh * (ux * Math.sin(a) + uz * Math.cos(a))
    const kneeF = Math.abs(kf) < 1e-9 ? 0 : kf
    return [at(0, r, hipZ), at(kneeF, r, hipZ + kz), at(foot, r, ankleZ)]
  }

  const arm = (side: number, ph: number): [Vec3, Vec3, Vec3] => {
    const r = side * 0.13 * H
    const sz = 0.815 * H + bob
    const swing = -amp * 0.35 * Math.sin(ph) // opposite to the leg on the same side
    const ea = swing
    const wa = swing + (amp ? 0.25 : 0.1)
    const elbow: [number, number] = [0.18 * H * Math.sin(ea), sz - 0.18 * H * Math.cos(ea)]
    const wrist: [number, number] = [elbow[0] + 0.16 * H * Math.sin(wa), elbow[1] - 0.16 * H * Math.cos(wa)]
    return [at(0, r, sz), at(elbow[0], r * 1.08, elbow[1]), at(wrist[0], r * 1.1, wrist[1])]
  }

  const [rHip, rKnee, rAnkle] = leg(1, phase)
  const [lHip, lKnee, lAnkle] = leg(-1, phase + Math.PI)
  const [rSh, rEl, rWr] = arm(1, phase)
  const [lSh, lEl, lWr] = arm(-1, phase + Math.PI)
  const head = 0.935 * H + bob
  return [
    at(0.045 * H, 0, head), // nose
    at(0, 0, 0.86 * H + bob), // neck
    rSh,
    rEl,
    rWr,
    lSh,
    lEl,
    lWr,
    rHip,
    rKnee,
    rAnkle,
    lHip,
    lKnee,
    lAnkle,
    at(0.04 * H, 0.025 * H, head + 0.02 * H), // right eye
    at(0.04 * H, -0.025 * H, head + 0.02 * H), // left eye
    at(0, 0.055 * H, head + 0.01 * H), // right ear
    at(0, -0.055 * H, head + 0.01 * H) // left ear
  ]
}

/** One frame of 2D points, 0 to 1 across and down the 16:9 frame; null where a point is behind the camera. */
export type PoseFrame = ([number, number] | null)[]

const ASPECT = 16 / 9

/** Where a world point lands in the shot camera's 16:9 frame (0 to 1, from top left), as Blender renders it. */
export function project(cam: { pos: Vec3; target: Vec3; lens: number }, p: Vec3): [number, number] | null {
  const fwd = norm(sub(cam.target, cam.pos))
  let right = cross(fwd, [0, 0, 1])
  if (Math.hypot(...right) < 1e-6) right = [1, 0, 0] // looking straight up or down
  right = norm(right)
  const up = cross(right, fwd)
  const rel = sub(p, cam.pos)
  const z = dot(rel, fwd)
  if (z < 0.01) return null
  // Blender fits the 36 mm sensor across the width of a landscape frame.
  const fx = cam.lens / SENSOR_WIDTH
  const x = 0.5 + (fx * dot(rel, right)) / z
  const y = 0.5 - (fx * ASPECT * dot(rel, up)) / z
  return [x, y]
}

/**
 * The figure as the camera sees it: one PoseFrame per frame at `fps` over `seconds`, rounded to
 * keep the request small. Sent to the LTX worker, which draws it as an OpenPose skeleton.
 */
export function walkerFrames(w: Walker, cam: ShotCamera, seconds: number, fps = 24): PoseFrame[] {
  const n = Math.max(1, Math.round(seconds * fps) + 1)
  const out: PoseFrame[] = []
  for (let i = 0; i < n; i++) {
    const t = n === 1 ? 0 : i / (n - 1)
    const key = keyAt(cam, t)
    out.push(
      walkerPose(w, t).map((p) => {
        const q = project(key, p)
        return q && q[0] > -1 && q[0] < 2 && q[1] > -1 && q[1] < 2 ? [Math.round(q[0] * 10000) / 10000, Math.round(q[1] * 10000) / 10000] : null
      })
    )
  }
  return out
}

/** LTX reads its guide at half size in 32 px blocks (research on leg artifacts): a person shorter than this (output pixels) loses their legs. */
export const MIN_FIGURE_PX = 120

/**
 * How tall the figure stands in the frame through the shot, as a share of the frame's height
 * (head to feet): the smallest and largest, and when (0 to 1) it is smallest. Null if it is never in view.
 */
export function walkerScreenSize(w: Walker, cam: ShotCamera, steps = 24): { min: number; max: number; at: number } | null {
  let min = Infinity
  let max = 0
  let at = 0
  for (let i = 0; i <= steps; i++) {
    const t = i / steps
    const key = keyAt(cam, t)
    const pts = walkerPose(w, t)
      .map((p) => project(key, p))
      .filter((q): q is [number, number] => !!q)
    const inView = pts.some(([x, y]) => x >= 0 && x <= 1 && y >= 0 && y <= 1)
    if (pts.length < POSE_POINTS || !inView) continue
    const ys = pts.map((q) => q[1])
    // The points run from the ankles to the eyes, about 0.91 of the full height.
    const h = (Math.max(...ys) - Math.min(...ys)) / 0.91
    if (h < min) {
      min = h
      at = t
    }
    max = Math.max(max, h)
  }
  return max > 0 ? { min, max, at } : null
}

/** A plain warning when the figure is too small for LTX to draw legs at this output height, or null. */
export function figureSizeWarning(w: Walker, cam: ShotCamera, outputHeight: number, seconds: number): string | null {
  const s = walkerScreenSize(w, cam)
  if (!s) return 'The walking figure is never in view of the camera.'
  const px = Math.round(s.min * outputHeight)
  if (px >= MIN_FIGURE_PX) return null
  const when = s.at <= 0.02 ? 'at the start' : s.at >= 0.98 ? 'at the end' : `at ${Math.round(s.at * seconds * 10) / 10}s`
  return `The person is only ${px} px tall ${when} (at ${outputHeight}p). AI video needs about ${MIN_FIGURE_PX} px to keep legs apart, so walking may look wrong. Frame tighter or bring them closer to the camera.`
}
