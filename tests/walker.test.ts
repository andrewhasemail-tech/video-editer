import { describe, expect, it } from 'vitest'
import { parseShotFile, serializeShotFile, newShot } from '../src/shared/shots'
import { parseWalker, project, walkerFrames, walkerPose, POSE_POINTS, WALKER_HEIGHT } from '../src/shared/walker'

const W = { from: [0, 0, 0] as [number, number, number], to: [4, 0, 0] as [number, number, number], height: 1.7 }

describe('walking figure', () => {
  it('is kept in shots.json and bad values are dropped or defaulted', () => {
    const shot = { ...newShot('a'), walker: W }
    expect(parseShotFile(serializeShotFile([shot])).shots[0].walker).toEqual(W)
    expect(parseWalker({ from: [1, 2, 3] })).toEqual({ from: [1, 2, 3], to: [1, 2, 3], height: WALKER_HEIGHT })
    expect(parseWalker({ from: [1, 2], to: [0, 0, 0] })).toBeUndefined()
    expect(parseWalker({ from: [0, 0, 0], to: [1, 0, 0], height: -2 })?.height).toBe(WALKER_HEIGHT)
    expect(parseShotFile(JSON.stringify({ shots: [{ id: 'b', walker: 'x' }] })).shots[0].walker).toBeUndefined()
  })

  it('walks from start to end at the right height, feet on the ground, legs swinging', () => {
    const start = walkerPose(W, 0)
    const end = walkerPose(W, 1)
    expect(start).toHaveLength(POSE_POINTS)
    expect(start[1][0]).toBeCloseTo(0) // neck over the start point
    expect(end[1][0]).toBeCloseTo(4)
    expect(start[0][2]).toBeGreaterThan(1.5) // head near 1.7 m
    expect(start[0][2]).toBeLessThan(1.7)
    for (const t of [0, 0.2, 0.5, 0.9]) {
      const p = walkerPose(W, t)
      expect(Math.min(p[10][2], p[13][2])).toBeLessThan(0.1) // one foot near the ground
      // Knees bend forward (down the walk, +X) of the hip-to-ankle line, never backwards.
      for (const [hip, knee, ankle] of [
        [8, 9, 10],
        [11, 12, 13]
      ]) {
        const mid = (p[hip][0] + p[ankle][0]) / 2
        expect(p[knee][0]).toBeGreaterThanOrEqual(mid - 1e-6)
      }
    }
    // The feet trade places as it walks.
    const lead = (t: number): number => walkerPose(W, t)[10][0] - walkerPose(W, t)[13][0]
    const signs = new Set([0.05, 0.1, 0.15, 0.2, 0.25, 0.3].map((t) => Math.sign(lead(t))))
    expect(signs.size).toBe(2)
    // Scaled up, every point scales with it.
    const big = walkerPose({ ...W, height: 17, to: [40, 0, 0] }, 0)
    expect(big[0][2]).toBeCloseTo(start[0][2] * 10)
  })

  it('projects through the camera as Blender frames it', () => {
    const cam = { pos: [0, -10, 1] as [number, number, number], target: [0, 0, 1] as [number, number, number], lens: 36 }
    expect(project(cam, [0, 0, 1])).toEqual([0.5, 0.5])
    // 36 mm lens on a 36 mm sensor: 1 m right at 10 m is a tenth of the frame width.
    const [x, y] = project(cam, [1, 0, 2])!
    expect(x).toBeCloseTo(0.6)
    expect(y).toBeCloseTo(0.5 - 0.1 * (16 / 9))
    expect(project(cam, [0, -20, 1])).toBeNull() // behind the camera
  })

  it('gives one frame of 18 points per 1/24 s, following the camera move', () => {
    const cam = { start: { pos: [2, -10, 1] as [number, number, number], target: [2, 0, 1] as [number, number, number], lens: 35 } }
    const frames = walkerFrames(W, cam, 2)
    expect(frames).toHaveLength(49)
    expect(frames[0]).toHaveLength(18)
    // Walks left to right across a still camera.
    expect(frames[48][1]![0]).toBeGreaterThan(frames[0][1]![0])
    expect(JSON.stringify(frames).length).toBeLessThan(30000)
  })
})

describe('figure size warning', () => {
  it('warns when the person is under 120 px at the output height, and says when', async () => {
    const { figureSizeWarning, walkerScreenSize } = await import('../src/shared/walker')
    const near = { start: { pos: [0, -4, 1] as [number, number, number], target: [0, 0, 0.9] as [number, number, number], lens: 35 } }
    const far = { start: { pos: [0, -80, 1] as [number, number, number], target: [0, 0, 0.9] as [number, number, number], lens: 35 } }
    const still = { from: [0, 0, 0] as [number, number, number], to: [0, 0, 0] as [number, number, number], height: 1.7 }
    // 35 mm at 4 m: the frame is about 2.3 m tall, so 1.7 m is about three quarters of it.
    expect(walkerScreenSize(still, near)!.min).toBeGreaterThan(0.6)
    expect(figureSizeWarning(still, near, 1080, 4)).toBeNull()
    const msg = figureSizeWarning(still, far, 1080, 4)!
    expect(msg).toMatch(/only \d+ px tall at the start \(at 1080p\)/)
    // Walking away from the camera: smallest at the end.
    expect(figureSizeWarning({ ...still, to: [0, 60, 0] }, near, 1080, 4)).toMatch(/at the end/)
    expect(figureSizeWarning(still, { start: { pos: [0, 10, 1], target: [0, 20, 1], lens: 35 } }, 1080, 4)).toMatch(/never in view/)
  })
})

describe('missing end camera warning', () => {
  it('warns when a moving shot has no end camera, and not for still shots or ones with an end', async () => {
    const { missingMoveWarning } = await import('../src/shared/shots')
    const start = { pos: [0, -5, 1] as [number, number, number], target: [0, 0, 1] as [number, number, number], lens: 35 }
    expect(missingMoveWarning({ move: 'Push in', camera: { start } })).toMatch(/push in, but its camera has no end/)
    expect(missingMoveWarning({ move: 'Push in', camera: { start, end: { ...start, pos: [0, -3, 1] } } })).toBeNull()
    expect(missingMoveWarning({ move: 'Static', camera: { start } })).toBeNull()
    expect(missingMoveWarning({ move: 'Rack focus', camera: { start } })).toBeNull()
    expect(missingMoveWarning({ move: 'Pan', camera: undefined })).toBeNull()
  })
})
