import { describe, expect, it } from 'vitest'
import { fromThree, horizontalFov, keyAt, parseShotCamera, toThree, verticalFov, type CamKey } from '../src/shared/camera'
import { parseShotFile, serializeShotFile, newShot } from '../src/shared/shots'

const a: CamKey = { pos: [0, -10, 2], target: [0, 0, 1], lens: 24 }
const b: CamKey = { pos: [4, -6, 2], target: [0, 0, 1], lens: 50 }

describe('camera keys', () => {
  it('converts between Blender and three.js axes both ways', () => {
    expect(toThree([1, 2, 3])).toEqual([1, 3, -2])
    expect(fromThree(toThree([1, 2, 3]))).toEqual([1, 2, 3])
  })

  it('matches Blender field of view on a 36 mm sensor', () => {
    expect(horizontalFov(36)).toBeCloseTo(53.13, 1)
    expect(horizontalFov(50)).toBeCloseTo(39.6, 1)
    expect(verticalFov(50, 16 / 9)).toBeCloseTo(22.9, 1)
  })

  it('eases through the move and holds a locked-off shot', () => {
    expect(keyAt({ start: a, end: b }, 0)).toEqual(a)
    expect(keyAt({ start: a, end: b }, 1)).toEqual(b)
    const mid = keyAt({ start: a, end: b }, 0.5)
    expect(mid.pos).toEqual([2, -8, 2])
    expect(mid.lens).toBe(37)
    expect(keyAt({ start: a }, 0.7)).toEqual(a)
  })

  it('drops broken camera data instead of failing', () => {
    expect(parseShotCamera({ start: { pos: [0, 0, 0], target: [0, 0, 0], lens: 35 } })).toBeUndefined()
    expect(parseShotCamera({ start: { pos: [0, 0], target: [0, 0, 1], lens: 35 } })).toBeUndefined()
    expect(parseShotCamera({ start: a, end: { pos: 'x' } })).toEqual({ start: a })
  })

  it('stores cameras in shots.json', () => {
    const shot = newShot('s', { camera: { start: a, end: b } })
    expect(parseShotFile(serializeShotFile([shot])).shots[0].camera).toEqual({ start: a, end: b })
  })
})

describe('recorded camera moves', () => {
  const k = (x: number): { pos: [number, number, number]; target: [number, number, number]; lens: number } => ({ pos: [x, -5, 1.6], target: [x, 0, 1.6], lens: 35 })
  it('keeps a recorded path and plays it back without easing', async () => {
    const { parseShotCamera, keyAt } = await import('../src/shared/camera')
    const cam = parseShotCamera({ start: k(9), path: [k(0), k(1), k(3)] })!
    expect(cam.start.pos[0]).toBe(0)
    expect(cam.end!.pos[0]).toBe(3)
    expect(keyAt(cam, 0.25).pos[0]).toBeCloseTo(0.5)
    expect(keyAt(cam, 0.75).pos[0]).toBeCloseTo(2)
    expect(keyAt(cam, 1).pos[0]).toBe(3)
  })
  it('drops a path with a bad sample', async () => {
    const { parseShotCamera } = await import('../src/shared/camera')
    expect(parseShotCamera({ start: k(0), end: k(2), path: [k(0), { pos: [0, 0, 0] }] })).toEqual({ start: k(0), end: k(2) })
  })
})
