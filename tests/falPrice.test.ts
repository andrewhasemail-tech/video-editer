import { describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { falTextPrice } from '../src/shared/falPrice'
import type { FalModel, FalSpec } from '../src/shared/fal'
import { newShot, type Shot } from '../src/shared/shots'
import { VideoService, type StoredVideoSettings } from '../src/main/video/generate'
import type { Fetch } from '../src/main/video/services'

const shipped = JSON.parse(await fs.readFile(path.join(__dirname, '../resources/fal-models.json'), 'utf8')) as {
  models: FalModel[]
  specs: Record<string, FalSpec>
}
const price = (id: string): string => shipped.models.find((m) => m.id === id)!.price
const json = (v: unknown, status = 200): Response => new Response(JSON.stringify(v), { status, headers: { 'Content-Type': 'application/json' } })

describe('reading a price out of fal.ai’s words', () => {
  it('agrees with the examples fal.ai gives itself', () => {
    let checked = 0
    for (const m of shipped.models) {
      // "A 5-second video at 720p costs $0.40" with nothing else that changes the price.
      const e = /(\d+)[- ]?s(?:econd)?s? (?:video|clip) at (\d+p|\dK) (?:costs|will cost) \$(\d+(?:\.\d+)?)(?! without)/i.exec(m.price)
      if (!e) continue
      const p = falTextPrice(m.price, { seconds: Number(e[1]), resolution: e[2] })
      if (p === null) continue
      expect(p, m.id).toBeCloseTo(Number(e[3]), 2)
      checked++
    }
    expect(checked).toBeGreaterThan(20)
  })

  it('knows sound, sizes and the seconds of a reference video', () => {
    const kling = price('fal-ai/kling-video/v3/pro/image-to-video')
    expect(falTextPrice(kling, { seconds: 5, audio: false })).toBeCloseTo(0.56)
    expect(falTextPrice(kling, { seconds: 5, audio: true })).toBeCloseTo(0.84)
    const veo = price('fal-ai/veo3.1/lite')
    expect(falTextPrice(veo, { seconds: 4, resolution: '720p', audio: true })).toBeCloseTo(0.2)
    expect(falTextPrice(price('pixverse/v7/reference-to-video'), { seconds: 5, resolution: '720p', videoSeconds: 5 })).toBeCloseTo(0.7104)
    // Tokens: 1280 × 720 × 24 × 10 s / 1024, at the rate for requests with a video.
    expect(falTextPrice(price('bytedance/seedance-2.6/reference-to-video'), { seconds: 5, resolution: '720p', videoSeconds: 5 })).toBeCloseTo(216 * 0.014)
    expect(falTextPrice(price('bytedance/seedance-2.0/us/reference-to-video'), { seconds: 5, resolution: '720p' })).toBeCloseTo(1.512)
  })

  it('gives no figure where the words leave it open', () => {
    // Per clip, not per second; a rate for the first seconds; and prices that depend on more than the settings.
    for (const id of [
      'fal-ai/pixverse/v5.6/text-to-video',
      'fal-ai/kling-video/v2.5-turbo/pro/image-to-video',
      'google/gemini-omni-flash',
      'fal-ai/vidu/q3/text-to-video'
    ])
      expect(falTextPrice(price(id), { seconds: 5, resolution: '720p' }), id).toBeNull()
    // The guide has its own rate that the sentence does not make plain.
    expect(falTextPrice(price('kling/v4/flash/reference-to-video'), { seconds: 5, resolution: '720p', videoSeconds: 5 })).toBeNull()
    expect(falTextPrice(price('alibaba/happy-wan/text-to-video'), { seconds: 5 })).toBeNull()
    expect(falTextPrice('', { seconds: 5 })).toBeNull()
  })
})

const WAN = 'alibaba/wan-3.0/reference-to-video'
const camera = { start: { pos: [0, 0, 0] as [number, number, number], target: [1, 0, 0] as [number, number, number], lens: 35 } }

function service(
  settings: StoredVideoSettings,
  reply: (url: string) => Response
): { video: VideoService; calls: { url: string; init?: RequestInit }[]; settings: () => StoredVideoSettings } {
  const calls: { url: string; init?: RequestInit }[] = []
  const fetch: Fetch = async (url, init) => (calls.push({ url, init }), reply(url))
  const never = async (): Promise<never> => {
    throw new Error('not in this test')
  }
  const video = new VideoService({
    fetch,
    falModels: { spec: async (id) => shipped.specs[id], model: async (id) => shipped.models.find((m) => m.id === id) },
    encrypt: (t) => `enc:${t}`,
    decrypt: (t) => t.slice(4),
    readSettings: async () => settings,
    writeSettings: async (s) => void (settings = s),
    shot: never,
    guideVideo: never,
    shrinkImage: () => null,
    addTake: never,
    tempFile: () => '',
    progress: () => undefined
  })
  return { video, calls, settings: () => settings }
}
const auth = (c: { init?: RequestInit }): string => (c.init!.headers as Record<string, string>).Authorization
const shot = (s: Partial<Shot>): Shot => ({ ...newShot('s'), prompt: 'She runs.', length: 5, ...s })
const quote = (item: object): Response => json({ currency: 'USD', status: 'complete', items: [{ status: 'complete', ...item }] })

describe('the fal.ai balance', () => {
  it('is read with the billing key, which is stored encrypted and never shown', async () => {
    const t = service({ falKey: 'enc:gen' }, () => json({ username: 'andrew', credits: { current_balance: 24.5, currency: 'USD' } }))
    const view = await t.video.update({ falBillingKey: ' bill ' })
    expect(view.hasFalBillingKey).toBe(true)
    expect(JSON.stringify(view)).not.toContain('bill"')
    expect(t.settings()).toEqual({ falKey: 'enc:gen', falBillingKey: 'enc:bill' })
    expect(await t.video.balance()).toEqual({ state: 'ok', balance: 24.5, currency: 'USD', account: 'andrew' })
    expect(t.calls[0].url).toBe('https://api.fal.ai/v1/account/billing?expand=credits')
    expect(auth(t.calls[0])).toBe('Key bill')
    expect((await t.video.update({ falBillingKey: null })).hasFalBillingKey).toBe(false)
    expect(t.settings()).toEqual({ falKey: 'enc:gen' })
  })

  it('says what is wrong with a billing key, and asks for one when only the generating key is there', async () => {
    const refused = (): Response => json({ error: { type: 'authorization_error', message: 'Access denied' } }, 403)
    expect(await service({ falBillingKey: 'enc:b' }, refused).video.balance()).toMatchObject({
      state: 'error',
      text: expect.stringContaining('may not read the balance')
    })
    expect(await service({ falKey: 'enc:g' }, refused).video.balance()).toEqual({ state: 'none' })
    expect(await service({}, refused).video.balance()).toEqual({ state: 'none' })
  })
})

describe('what a clip will cost', () => {
  it('asks fal.ai to price the very request, at the account’s rates, without uploading anything', async () => {
    const t = service({ falKey: 'enc:gen', falBillingKey: 'enc:bill' }, () => quote({ cost_total: '0.420000000', cost_subtotal: '0.560000000' }))
    const s = shot({ videoModel: 'fal', falModel: 'fal-ai/kling-video/v3/pro/image-to-video', firstFrame: 'Characters/Mia/front.jpg' })
    expect(await t.video.cost(s)).toEqual({ low: 0.42, high: 0.42, from: 'fal' })
    expect(t.calls).toHaveLength(1)
    expect(t.calls[0].url).toBe('https://api.fal.ai/v1/models/pricing/estimate?expand=account_pricing')
    // The clip is billed to the generating key's account, so that account's prices count.
    expect(auth(t.calls[0])).toBe('Key gen')
    const [item] = (JSON.parse(String(t.calls[0].init!.body)) as { items: { endpoint_id: string; input: Record<string, unknown> }[] }).items
    expect(item.endpoint_id).toBe('fal-ai/kling-video/v3/pro/image-to-video')
    expect(item.input).toMatchObject({ prompt: 'She runs.', duration: '5', generate_audio: false })
    // The same request again is not asked twice.
    await t.video.cost(s)
    expect(t.calls).toHaveLength(1)
  })

  it('works it out from the published price when fal.ai has none', async () => {
    const none = (): Response => quote({ status: 'unavailable', cost_total: null, cost_subtotal: null, error: { type: 'not_supported', message: '' } })
    const kling = shot({ videoModel: 'fal', falModel: 'fal-ai/kling-video/v3/pro/image-to-video' })
    expect(await service({ falKey: 'enc:g' }, none).video.cost(kling)).toMatchObject({ low: expect.closeTo(0.56), from: 'list' })
    expect(await service({ falKey: 'enc:g' }, () => json({}, 500)).video.cost(kling)).toMatchObject({ low: expect.closeTo(0.56), from: 'list' })
    const open = shot({ videoModel: 'fal', falModel: 'google/gemini-omni-flash' })
    expect(await service({}, none).video.cost(open)).toEqual({ low: null, high: null, from: 'list' })
  })

  it('follows the shot’s own settings, and shows a range when fal.ai seems to leave the guide video out', async () => {
    const wan = shot({ videoModel: 'wan', camera, falSettings: { [WAN]: { resolution: '720p', duration: 4 } } })
    expect(await service({}, () => json({})).video.cost(wan)).toMatchObject({ low: expect.closeTo(0.8), high: expect.closeTo(0.8), from: 'list' })
    const t = service({ falKey: 'enc:g' }, () => quote({ cost_total: '0.40', cost_subtotal: '0.40' }))
    expect(await t.video.cost(wan)).toMatchObject({ low: 0.4, high: expect.closeTo(0.8), from: 'fal' })
    expect(await t.video.cost({ ...wan, guideOff: true })).toMatchObject({ low: 0.4, high: 0.4 })
  })

  it('prices Seedance by its version, and with or without the guide', async () => {
    const at = async (seedanceTier: 'standard' | 'v2.5', s: Partial<Shot>): Promise<number | null> =>
      (await service({ seedanceTier }, () => json({})).video.cost(shot({ videoModel: 'seedance', ...s }))).low
    expect(await at('standard', { camera })).toBeCloseTo(1.86, 1)
    expect(await at('standard', {})).toBeCloseTo(1.51, 1)
    expect(await at('v2.5', { camera })).toBeCloseTo(2.76, 1)
  })

  it('keeps the app’s own estimate for LTX and aivideoapi.ai and asks fal.ai nothing', async () => {
    const t = service({ falKey: 'enc:g', seedanceService: 'aivideoapi' }, () => json({}))
    expect((await t.video.cost(shot({ videoModel: 'ltx', camera }))).high).toBeGreaterThan(0)
    expect((await t.video.cost(shot({ videoModel: 'seedance', camera }))).low).toBeCloseTo(1.25)
    expect(t.calls).toHaveLength(0)
  })
})
