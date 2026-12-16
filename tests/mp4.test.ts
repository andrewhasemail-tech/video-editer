import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { faststart, mp4Duration } from '../src/main/mp4'

// A 6-frame H.264 take as Blender writes it: ftyp, free, mdat, then moov at the end.
const take = readFileSync(path.join(__dirname, 'fixtures', 'blender-take.mp4'))
const order = (b: Buffer): string[] => {
  const out: string[] = []
  for (let i = 0; i < b.length; i += b.readUInt32BE(i)) out.push(b.toString('latin1', i + 4, i + 8))
  return out
}
const chunkOffsets = (b: Buffer): number[] => {
  const i = b.indexOf('stco', 0, 'latin1')
  const n = b.readUInt32BE(i + 8)
  return Array.from({ length: n }, (_, k) => b.readUInt32BE(i + 12 + 4 * k))
}

describe('MP4 fast start', () => {
  it('moves the index in front of the video data and keeps every frame where the index says', () => {
    expect(order(take)).toEqual(['ftyp', 'free', 'mdat', 'moov'])
    const out = faststart(take)
    expect(order(out)).toEqual(['ftyp', 'moov', 'mdat'])
    expect(out.length).toBe(take.length - 8)
    const before = chunkOffsets(take)
    const after = chunkOffsets(out)
    expect(after.length).toBe(before.length)
    // Each chunk starts with the same bytes as before.
    before.forEach((o, k) => expect(out.subarray(after[k], after[k] + 32)).toEqual(take.subarray(o, o + 32)))
    expect(mp4Duration(out)).toBeCloseTo(0.25)
  })

  it('leaves a file that is already fast start alone', () => {
    const once = faststart(take)
    expect(faststart(once)).toBe(once)
  })

  it('refuses something that is not an MP4', () => {
    expect(() => faststart(Buffer.from('not a video at all'))).toThrow()
  })
})
