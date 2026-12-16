/**
 * Makes an MP4 "fast start": moves the index (moov) in front of the media data (mdat), the way
 * `ffmpeg -movflags +faststart` does. Blender writes the index at the end, and tools that read
 * only the start of a file (web uploaders, video generators) then cannot find its duration.
 * Pure Buffer work, no ffmpeg needed.
 */

type Box = { type: string; start: number; size: number; header: number }

function boxes(buf: Buffer, start: number, end: number): Box[] {
  const out: Box[] = []
  let i = start
  while (i + 8 <= end) {
    let size = buf.readUInt32BE(i)
    const type = buf.toString('latin1', i + 4, i + 8)
    let header = 8
    if (size === 1) {
      if (i + 16 > end) break
      size = Number(buf.readBigUInt64BE(i + 8))
      header = 16
    } else if (size === 0) size = end - i
    if (size < header || i + size > end) throw new Error(`Broken MP4 box ${type}`)
    out.push({ type, start: i, size, header })
    i += size
  }
  return out
}

const CONTAINERS = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl', 'edts', 'dinf', 'mvex'])

/** Adds delta to every chunk offset (stco, co64) inside moov. Changes moov in place. */
function shiftOffsets(moov: Buffer, delta: number): void {
  const walk = (start: number, end: number): void => {
    for (const b of boxes(moov, start, end)) {
      if (CONTAINERS.has(b.type)) walk(b.start + b.header, b.start + b.size)
      else if (b.type === 'stco' || b.type === 'co64') {
        const n = moov.readUInt32BE(b.start + b.header + 4)
        let p = b.start + b.header + 8
        for (let k = 0; k < n; k++) {
          if (b.type === 'stco') {
            const v = moov.readUInt32BE(p) + delta
            if (v > 0xffffffff || v < 0) throw new Error('Chunk offset out of range')
            moov.writeUInt32BE(v, p)
            p += 4
          } else {
            moov.writeBigUInt64BE(moov.readBigUInt64BE(p) + BigInt(delta), p)
            p += 8
          }
        }
      }
    }
  }
  walk(8, moov.length)
}

/** Returns the file with moov before mdat; returns it unchanged when it already is, or is not a plain MP4. */
export function faststart(buf: Buffer): Buffer {
  const top = boxes(buf, 0, buf.length)
  const moovI = top.findIndex((b) => b.type === 'moov')
  const mdats = top.filter((b) => b.type === 'mdat')
  if (moovI < 0 || mdats.length === 0) throw new Error('Not an MP4 video (no moov or mdat)')
  const firstMdat = top.findIndex((b) => b.type === 'mdat')
  if (moovI < firstMdat) return buf
  const moovBox = top[moovI]
  if (moovBox.header !== 8) return buf
  const moov = Buffer.from(buf.subarray(moovBox.start, moovBox.start + moovBox.size))
  // New order: what came before the first mdat (minus padding), then moov, then the rest without moov.
  const head = top.slice(0, firstMdat).filter((b) => b.type !== 'free' && b.type !== 'skip')
  const tail = top.slice(firstMdat).filter((b, i) => firstMdat + i !== moovI)
  const headLen = head.reduce((n, b) => n + b.size, 0)
  const delta = headLen + moov.length - top[firstMdat].start
  shiftOffsets(moov, delta)
  return Buffer.concat([...head.map((b) => buf.subarray(b.start, b.start + b.size)), moov, ...tail.map((b) => buf.subarray(b.start, b.start + b.size))])
}

/** Duration in seconds from the movie header, or null. */
export function mp4Duration(buf: Buffer): number | null {
  const moov = boxes(buf, 0, buf.length).find((b) => b.type === 'moov')
  if (!moov) return null
  const mvhd = boxes(buf, moov.start + moov.header, moov.start + moov.size).find((b) => b.type === 'mvhd')
  if (!mvhd) return null
  const p = mvhd.start + mvhd.header
  const v = buf[p]
  const scale = buf.readUInt32BE(p + (v === 1 ? 20 : 12))
  const dur = v === 1 ? Number(buf.readBigUInt64BE(p + 24)) : buf.readUInt32BE(p + 16)
  return scale ? dur / scale : null
}
