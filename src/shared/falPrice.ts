/**
 * Reads a clip's price out of fal.ai's own words ("$0.05 per second at 480p, $0.10 at 720p…"). Used when fal.ai
 * does not price the request itself (see VideoService.cost). It answers only when the words leave one price for
 * the clip's settings, and null otherwise: no figure is better than a wrong one. Offers that end on a date are left out.
 */

export interface PricedClip {
  seconds: number
  /** The generator's own value, such as "720p" or "4K". */
  resolution?: string
  audio?: boolean
  /** Seconds of reference video sent along (the camera guide); 0 for none. */
  videoSeconds?: number
}

const RES = String.raw`\d{3,4}\s?p\b|[248]k\b`
const res = (s: string): string => {
  const r = s.toLowerCase().replace(/\s/g, '')
  return r === '2160p' ? '4k' : r === '1440p' ? '2k' : r
}

/** Width × height of a 16:9 clip as ByteDance counts it for video tokens. */
const AREA: Record<string, number> = { '480p': 864 * 496, '720p': 1280 * 720, '1080p': 1920 * 1080, '2k': 2560 * 1440, '4k': 3840 * 2160 }

const EXAMPLE = /^(for example|e\.g\.|an? \d+(\.\d+)?[- ]?s(ec|econd)?\b|with \d+ seconds)/i
const VIDEO_IN = /(input|reference)[- ](reference[- ])?videos?|videos? (input|reference|element)s?|reference images, videos/i

interface Rate {
  price: number
  res: string[]
  audio?: boolean
}

/** Every price in a sentence with the sizes and sound it is for, whichever of them is named first. */
function ratesIn(sentence: string): Rate[] {
  const token = new RegExp(String.raw`\$(\d+(?:\.\d+)?)|(${RES})|((?:without|no) audio|audio off)|(with (?:native )?audio|audio on)`, 'gi')
  const rates: Rate[] = []
  let sizes: string[] = []
  let sizeFirst: boolean | null = null
  let last: 'price' | 'size' | null = null
  let open: Rate[] = []
  for (const m of sentence.matchAll(token)) {
    if (m[1]) {
      sizeFirst ??= false
      if (last === 'size' && !sizeFirst) open = []
      const r: Rate = { price: Number(m[1]), res: sizeFirst ? sizes : [] }
      rates.push(r)
      open.push(r)
      last = 'price'
    } else if (m[2]) {
      sizeFirst ??= true
      if (sizeFirst) {
        if (last === 'price') sizes = []
        sizes.push(res(m[2]))
      } else for (const r of open) r.res.push(res(m[2]))
      last = 'size'
    } else if (last && rates.length) {
      const r = rates[rates.length - 1]
      // "$0.10 without audio": the words after a price are about that price.
      r.audio ??= !!m[4]
    }
  }
  return rates
}

function pick(rates: Rate[], clip: PricedClip): number | null {
  const size = clip.resolution ? res(clip.resolution) : undefined
  const sized = rates.some((r) => r.res.length)
  if (sized && !size && new Set(rates.flatMap((r) => r.res)).size > 1) return null
  const fit = rates.filter((r) => (!r.res.length ? !sized : !size || r.res.includes(size)) && (r.audio === undefined || r.audio === !!clip.audio))
  const prices = new Set(fit.map((r) => r.price))
  return prices.size === 1 ? [...prices][0] : null
}

export function falTextPrice(text: string, clip: PricedClip): number | null {
  const guide = clip.videoSeconds ?? 0
  const sentences = text
    .replace(/Limited-time offer.*$/i, '')
    // A price for an option the app leaves off.
    .replace(/,?\s*(?:and |or )?(?:if|with|videos with)[^.$]*voice control[^$]*\$\d+(?:\.\d+)?(?: per second)?/gi, '')
    .replace(/\s*For example.*?(?=\. [A-Z]|$)/gi, '')
    .split(/(?<=[.;])\s+/)
    .filter((s) => !EXAMPLE.test(s.trim()))

  if (/per 1,?000 (?:video )?tokens/i.test(text) && /height of output video/i.test(text)) {
    const area = AREA[res(clip.resolution ?? '720p')]
    if (!area) return null
    const priced = sentences.filter((s) => /tokens/i.test(s) && s.includes('$'))
    const forVideo = priced.filter((s) => VIDEO_IN.test(s))
    // One sentence that gives both prices can't be told apart safely.
    if (forVideo.some((s) => /without video/i.test(s))) return null
    const plain = priced.filter((s) => !forVideo.includes(s))
    const times = /multiplied by (\d\.\d+)/i.exec(text)
    const billsInput = guide > 0 && /input video duration/i.test(text)
    if (billsInput && !forVideo.length && !times) return null
    const rate = pick((billsInput && forVideo.length ? forVideo : plain).flatMap(ratesIn), clip)
    if (rate === null) return null
    const tokens = (area * 24 * (clip.seconds + (billsInput ? guide : 0))) / 1024
    return (tokens / 1000) * rate * (billsInput && !forVideo.length && times ? Number(times[1]) : 1)
  }
  if (/megapixel|tokens? cost|\d(?:\.\d+)?x\b|per \d+ second|before discounts/i.test(text)) return null

  let billed = clip.seconds
  if (guide > 0 && VIDEO_IN.test(text) && !/videos,? and audio are not billed/i.test(text)) {
    // Only where the reference video simply costs the same per second as the clip.
    if (
      !/generated video and input reference-video|plus the combined duration of reference videos|input video duration \+ output|same per-second rate/i.test(
        text
      )
    )
      return null
    billed += guide
  }
  const rates: Rate[] = []
  for (const s of sentences) {
    if (!s.includes('$')) continue
    if (/\badds?\b|each additional image|each input image|\$[\d.]+ each/i.test(s) && !/per second|\/sec/i.test(s)) continue
    // A price for a whole clip, or for the seconds past the first few: not a plain price per second.
    if (!/second|\/sec/i.test(s) || /additional second|\d+[- ]?s(?:econds?)? (?:single|videos?|clips?)\b|tokens|\bsingle\b|per video\b/i.test(s)) return null
    if (VIDEO_IN.test(s) && !/generated video and input|same per-second/i.test(s)) continue
    rates.push(...ratesIn(s))
  }
  const rate = pick(rates, clip)
  return rate === null ? null : rate * billed
}
