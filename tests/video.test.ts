import { describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseShotFile, serializeShotFile, newShot } from '../src/shared/shots'
import {
  clipSeconds,
  composePrompt,
  estimateCost,
  ltxFrames,
  parseRefPhotos,
  photoPlace,
  photoPlaces,
  placePhoto,
  shotPhotos,
  MAX_REF_PHOTOS,
  VIDEO_MODELS,
  VIDEO_MODEL_INFO
} from '../src/shared/video'
import { cleanEndpointId, generateLtx, generateSeedance, generateSeedanceAivideoapi, generateWan, type Fetch } from '../src/main/video/services'
import { VideoService, type StoredVideoSettings } from '../src/main/video/generate'

/** A stand-in for the network: each handler matches a method and URL and returns a Response. */
function fakeNet(routes: [RegExp, (url: string, init?: RequestInit) => Response | Promise<Response>][]): {
  fetch: Fetch
  calls: { method: string; url: string; init?: RequestInit }[]
} {
  const calls: { method: string; url: string; init?: RequestInit }[] = []
  const fetch: Fetch = async (url, init) => {
    const method = init?.method ?? 'GET'
    calls.push({ method, url, init })
    for (const [re, fn] of routes) if (re.test(`${method} ${url}`)) return fn(url, init)
    return new Response('not found', { status: 404 })
  }
  return { fetch, calls }
}
const json = (v: unknown, status = 200): Response => new Response(JSON.stringify(v), { status, headers: { 'Content-Type': 'application/json' } })
const clip = Buffer.from('fake mp4 bytes')
const job = {
  prompt: 'A girl shoots a free throw',
  video: { name: 'g.mp4', mime: 'video/mp4', data: Buffer.from('guide') },
  images: [{ name: '1.jpg', mime: 'image/jpeg', data: Buffer.from('img') }],
  firstFrame: { name: 'first.jpg', mime: 'image/jpeg', data: Buffer.from('img') },
  lastFrame: { name: 'last.jpg', mime: 'image/jpeg', data: Buffer.from('end') },
  seconds: 5,
  pollMs: 0
}

describe('shot video fields', () => {
  it('keeps prompt, model and photo picks, and drops bad ones', () => {
    const text = serializeShotFile([
      { ...newShot('a'), prompt: 'Rain on the court', videoModel: 'ltx', refPhotos: ['Characters/Mia/front.jpg', 'Locations/Court/wide.png'] }
    ])
    const [s] = parseShotFile(text).shots
    expect(s.prompt).toBe('Rain on the court')
    expect(s.videoModel).toBe('ltx')
    expect(s.refPhotos).toEqual(['Characters/Mia/front.jpg', 'Locations/Court/wide.png'])
    const [bad] = parseShotFile(
      JSON.stringify({ shots: [{ id: 'b', videoModel: 'sora', refPhotos: ['../../etc/passwd', 'Characters/../x.png', 'Characters/Mia/notes.md'] }] })
    ).shots
    expect(bad.videoModel).toBeUndefined()
    expect(bad.refPhotos).toBeUndefined()
    expect(parseShotFile(JSON.stringify({ shots: [{ id: 'old' }] })).shots[0].prompt).toBeUndefined()
  })

  it('keeps a first and last frame, and drops bad ones', () => {
    const [s] = parseShotFile(serializeShotFile([{ ...newShot('a'), firstFrame: 'References/court.png', lastFrame: 'Locations/Court/wide.png' }])).shots
    expect(s.firstFrame).toBe('References/court.png')
    expect(s.lastFrame).toBe('Locations/Court/wide.png')
    const [bad] = parseShotFile(JSON.stringify({ shots: [{ id: 'b', firstFrame: '../x.png', lastFrame: 7 }] })).shots
    expect(bad.firstFrame).toBeUndefined()
    expect(bad.lastFrame).toBeUndefined()
    const [g] = parseShotFile(serializeShotFile([{ ...newShot('g'), guideFollow: 'camera' }])).shots
    expect(g.guideFollow).toBe('camera')
    expect(parseShotFile(JSON.stringify({ shots: [{ id: 'h', guideFollow: 'walls' }] })).shots[0].guideFollow).toBeUndefined()
  })

  it('gives each photo of a shot a place: first frame, last frame or a numbered reference', () => {
    const [a, b, c, d, e] = ['a', 'b', 'c', 'd', 'e'].map((n) => `References/${n}.png`)
    const five = { refPhotos: [a, b, c, d, e] }
    // Five photos: first frame, last frame and references 1 to 5.
    expect(photoPlaces(five, c)).toEqual(['first', 'last', 1, 2, 3, 4, 5])
    expect(photoPlaces({}, a)).toEqual(['first', 'last', 1])
    expect(photoPlaces({ refPhotos: [a] }, b)).toEqual(['first', 'last', 1, 2])
    expect(photoPlace(five, c)).toBe(3)
    expect(photoPlace({ firstFrame: a, refPhotos: [a, b] }, b)).toBe(1)
    expect(photoPlace(five, 'References/z.png')).toBeNull()

    // References trade numbers; a new one slides in.
    expect(placePhoto({ refPhotos: [a, b, c] }, c, 1).refPhotos).toEqual([c, b, a])
    expect(placePhoto({ refPhotos: [a, b] }, c, 3).refPhotos).toEqual([a, b, c])
    expect(placePhoto({ refPhotos: [a, b] }, c, 1).refPhotos).toEqual([c, a, b])
    // The frame a picked photo replaces takes its old place; a new photo just replaces it.
    expect(placePhoto({ firstFrame: a, refPhotos: [b, c] }, c, 'first')).toEqual({ firstFrame: c, lastFrame: undefined, refPhotos: [b, a] })
    expect(placePhoto({ firstFrame: a, refPhotos: [b] }, c, 'first')).toEqual({ firstFrame: c, lastFrame: undefined, refPhotos: [b] })
    expect(placePhoto({ firstFrame: a, lastFrame: b }, a, 'last')).toEqual({ firstFrame: b, lastFrame: a, refPhotos: undefined })
    // A frame turned into a reference leaves the frame empty.
    expect(placePhoto({ firstFrame: a, refPhotos: [b] }, a, 1)).toEqual({ firstFrame: undefined, lastFrame: undefined, refPhotos: [a, b] })
    // Taking out, also when one photo is both frames.
    expect(placePhoto(five, b, null).refPhotos).toEqual([a, c, d, e])
    expect(placePhoto({ firstFrame: a, lastFrame: a }, a, null)).toEqual({ firstFrame: undefined, lastFrame: undefined, refPhotos: undefined })
    expect(placePhoto({ firstFrame: a, lastFrame: a }, b, 'first')).toEqual({ firstFrame: b, lastFrame: a, refPhotos: undefined })
  })

  it('follows each generator’s own photo rules', () => {
    const many = {
      refPhotos: Array.from({ length: MAX_REF_PHOTOS }, (_, i) => `Characters/Mia/${i}.jpg`),
      firstFrame: 'References/a.png',
      lastFrame: 'References/b.png'
    }
    for (const m of VIDEO_MODELS) {
      const { maxImages, references } = VIDEO_MODEL_INFO[m]
      const { refs, first, last } = shotPhotos(m, many)
      expect(references ? refs.length : [first, last].filter(Boolean).length).toBe(maxImages)
      expect(MAX_REF_PHOTOS).toBeGreaterThanOrEqual(maxImages)
    }
    // A generator that can't open or end on a set picture gets those photos as plain references.
    const wan = VIDEO_MODEL_INFO.wan
    VIDEO_MODEL_INFO.wan = { ...wan, frames: false, maxImages: 3 }
    try {
      expect(shotPhotos('wan', { refPhotos: ['References/c.png'], firstFrame: 'References/a.png', lastFrame: 'References/b.png' })).toEqual({
        refs: ['References/a.png', 'References/c.png', 'References/b.png']
      })
    } finally {
      VIDEO_MODEL_INFO.wan = wan
    }
  })

  it('orders the photos with the first frame first and the last frame last', () => {
    const ticked = Array.from({ length: 10 }, (_, i) => `Characters/Mia/${i}.jpg`)
    const sd = shotPhotos('seedance', { refPhotos: ticked, firstFrame: 'References/a.png', lastFrame: 'Characters/Mia/3.jpg' })
    expect(sd.refs).toHaveLength(9)
    expect(sd.refs[0]).toBe('References/a.png')
    expect(sd.refs.at(-1)).toBe('Characters/Mia/3.jpg')
    expect(new Set(sd.refs).size).toBe(9)
    expect(shotPhotos('ltx', { refPhotos: ['Characters/Mia/0.jpg'] })).toEqual({ refs: [], first: 'Characters/Mia/0.jpg', last: undefined })
    expect(shotPhotos('ltx', { refPhotos: ['Characters/Mia/0.jpg'], firstFrame: 'References/a.png', lastFrame: 'References/b.png' })).toEqual({
      refs: [],
      first: 'References/a.png',
      last: 'References/b.png'
    })
    const text = composePrompt({ prompt: 'Go.', model: 'seedance', refs: sd.refs, first: sd.first, last: sd.last })
    expect(text).toContain('@Image1 shows a reference picture of the scene. It is the first frame')
    expect(text).toContain('@Image9 shows the character Mia. It is the last frame')
  })

  it('fits clip lengths to each model and LTX frame counts to 8k+1', () => {
    expect(clipSeconds('seedance', 2)).toBe(4)
    expect(clipSeconds('seedance', 30)).toBe(15)
    expect(clipSeconds('ltx', 30)).toBe(10)
    expect(clipSeconds('ltx', 6.8)).toBe(6.8)
    expect(clipSeconds('seedance', 6.8)).toBe(7)
    expect(ltxFrames(5)).toBe(121)
    expect((ltxFrames(3.3) - 1) % 8).toBe(0)
    expect(parseRefPhotos('x')).toBeUndefined()
    expect(parseRefPhotos(['References/court.png', 'References/../x.png', 'References/a/b.png'])).toEqual(['References/court.png'])
  })

  it('tells Seedance what each file is, and leaves LTX prompts alone', () => {
    const p = composePrompt({
      prompt: 'Mia walks in.',
      model: 'seedance',
      refs: ['Characters/Mia/a.jpg', 'Locations/Gym/b.jpg'],
      notes: { 'Characters/Mia': 'Red hoodie, 16.' }
    })
    expect(p).toMatch(/^Mia walks in\./)
    expect(p).toContain('@Video1 is the camera reference')
    expect(p).toContain('@Image1 shows the character Mia. Red hoodie, 16.')
    expect(p).toContain('@Image2 shows the location Gym.')
    expect(composePrompt({ prompt: ' Mia walks in. ', model: 'ltx', refs: ['Characters/Mia/a.jpg'] })).toBe('Mia walks in.')
  })
})

describe('Seedance on fal.ai', () => {
  const routes = (status: () => Response): [RegExp, (url: string, init?: RequestInit) => Response][] => [
    [
      /^POST https:\/\/rest\.fal\.ai\/storage\/upload\/initiate/,
      (_u, init) =>
        json({
          upload_url: `https://up.example/${JSON.parse(String(init!.body)).file_name}`,
          file_url: `https://v3.fal.media/${JSON.parse(String(init!.body)).file_name}`
        })
    ],
    [/^PUT https:\/\/up\.example\//, () => new Response('', { status: 200 })],
    [
      /^POST https:\/\/queue\.fal\.run\/bytedance\/seedance-2\.0\/reference-to-video$/,
      () =>
        json({
          request_id: 'r1',
          status_url: 'https://queue.fal.run/bytedance/requests/r1/status',
          response_url: 'https://queue.fal.run/bytedance/requests/r1',
          cancel_url: 'https://queue.fal.run/bytedance/requests/r1/cancel'
        })
    ],
    [/^GET https:\/\/queue\.fal\.run\/bytedance\/requests\/r1\/status/, status],
    [/^GET https:\/\/queue\.fal\.run\/bytedance\/requests\/r1$/, () => json({ video: { url: 'https://v3.fal.media/out.mp4' }, seed: 7 })],
    [/^GET https:\/\/v3\.fal\.media\/out\.mp4$/, () => new Response(new Uint8Array(clip))],
    [/^PUT .*\/cancel$/, () => json({})]
  ]

  it('uploads the files, queues the job, waits and downloads the clip', async () => {
    let n = 0
    const net = fakeNet(routes(() => json({ status: ++n < 3 ? 'IN_QUEUE' : 'COMPLETED', queue_position: 0 })))
    const seen: string[] = []
    const r = await generateSeedance(net.fetch, { ...job, onStatus: (t) => seen.push(t) }, { key: 'k123' })
    expect(r.video.equals(clip)).toBe(true)
    expect(r.seed).toBe(7)
    const submit = net.calls.find((c) => c.url.endsWith('/reference-to-video'))!
    const body = JSON.parse(String(submit.init!.body))
    expect(body).toMatchObject({
      prompt: job.prompt,
      video_urls: ['https://v3.fal.media/g.mp4'],
      image_urls: ['https://v3.fal.media/1.jpg'],
      duration: '5',
      aspect_ratio: '16:9',
      generate_audio: false
    })
    expect((submit.init!.headers as Record<string, string>).Authorization).toBe('Key k123')
    // The key only goes to fal's own addresses, never to the upload or download links.
    for (const c of net.calls.filter((c) => !/fal\.(ai|run)\//.test(c.url))) expect(JSON.stringify(c.init?.headers ?? {})).not.toContain('k123')
    expect(seen).toContain('In queue (position 1)')
  })

  it('explains a refused key and cancels a failed job', async () => {
    const refused = fakeNet([[/initiate/, () => json({ detail: 'Invalid key' }, 401)]])
    await expect(generateSeedance(refused.fetch, job, { key: 'bad' })).rejects.toThrow(/API key was refused/)
    const failing = fakeNet(routes(() => json({ status: 'IN_PROGRESS', error: 'Content policy: real person' })))
    await expect(generateSeedance(failing.fetch, job, { key: 'k' })).rejects.toThrow(/Content policy/)
    expect(failing.calls.some((c) => c.method === 'PUT' && c.url.endsWith('/cancel'))).toBe(true)
  })
})

describe('Wan 3.0 on fal.ai', () => {
  const routes = (status: () => Response): [RegExp, (url: string, init?: RequestInit) => Response][] => [
    [
      /^POST https:\/\/rest\.fal\.ai\/storage\/upload\/initiate/,
      (_u, init) =>
        json({
          upload_url: `https://up.example/${JSON.parse(String(init!.body)).file_name}`,
          file_url: `https://v3.fal.media/${JSON.parse(String(init!.body)).file_name}`
        })
    ],
    [/^PUT https:\/\/up\.example\//, () => new Response('', { status: 200 })],
    [
      /^POST https:\/\/queue\.fal\.run\/alibaba\/wan-3\.0\/reference-to-video$/,
      () =>
        json({
          request_id: 'w1',
          status_url: 'https://queue.fal.run/alibaba/requests/w1/status',
          response_url: 'https://queue.fal.run/alibaba/requests/w1',
          cancel_url: 'https://queue.fal.run/alibaba/requests/w1/cancel'
        })
    ],
    [/^GET https:\/\/queue\.fal\.run\/alibaba\/requests\/w1\/status/, status],
    [/^GET https:\/\/queue\.fal\.run\/alibaba\/requests\/w1$/, () => json({ video: { url: 'https://v3.fal.media/wan.mp4' }, seed: 1818 })],
    [/^GET https:\/\/v3\.fal\.media\/wan\.mp4$/, () => new Response(new Uint8Array(clip))],
    [/^PUT .*\/cancel$/, () => json({})]
  ]

  it('sends the guide as a reference video and the photos as reference images', async () => {
    let n = 0
    const net = fakeNet(routes(() => json({ status: ++n < 2 ? 'IN_PROGRESS' : 'COMPLETED' })))
    const r = await generateWan(net.fetch, job, { key: 'k123', resolution: '1080p' })
    expect(r.video.equals(clip)).toBe(true)
    expect(r.seed).toBe(1818)
    const body = JSON.parse(String(net.calls.find((c) => c.url.endsWith('/reference-to-video'))!.init!.body))
    expect(body).toEqual({
      prompt: job.prompt,
      reference_video_urls: ['https://v3.fal.media/g.mp4'],
      reference_image_urls: ['https://v3.fal.media/1.jpg'],
      resolution: '1080p',
      aspect_ratio: '16:9',
      duration: 5,
      audio: false,
      enable_prompt_expansion: false
    })
    for (const c of net.calls.filter((c) => !/fal\.(ai|run)\//.test(c.url))) expect(JSON.stringify(c.init?.headers ?? {})).not.toContain('k123')
  })

  it('goes without a reference video when there is no guide, and cancels a failed job', async () => {
    const net = fakeNet(routes(() => json({ status: 'COMPLETED' })))
    await generateWan(net.fetch, { ...job, video: undefined, seconds: 40 }, { key: 'k' })
    const body = JSON.parse(String(net.calls.find((c) => c.url.endsWith('/reference-to-video'))!.init!.body))
    expect(body.reference_video_urls).toBeUndefined()
    expect(body).toMatchObject({ resolution: '1080p', duration: 15 })
    const failing = fakeNet(routes(() => json({ status: 'IN_PROGRESS', error: 'Content policy' })))
    await expect(generateWan(failing.fetch, job, { key: 'k' })).rejects.toThrow(/Wan could not make the clip: Content policy/)
    expect(failing.calls.some((c) => c.method === 'PUT' && c.url.endsWith('/cancel'))).toBe(true)
  })

  it('names the files Video 1 and Image N, takes 10 photos and prices per second', () => {
    const p = composePrompt({ prompt: 'She walks in.', model: 'wan', refs: ['Characters/Mia/a.jpg'], video: true })
    expect(p).toContain('Video 1 is the camera reference')
    expect(p).toContain('Image 1 shows')
    expect(p).toContain('no cuts')
    expect(p).not.toContain('@')
    const refs = Array.from({ length: 12 }, (_, i) => `Characters/Mia/${i}.jpg`)
    expect(shotPhotos('wan', { refPhotos: refs }).refs).toHaveLength(10)
    expect(clipSeconds('wan', 4.4)).toBe(4)
    expect(estimateCost('wan', 4, { wanResolution: '720p' }).low).toBeCloseTo(0.8)
    // 1080p by default: 20¢ a second of clip and of guide.
    expect(estimateCost('wan', 4).low).toBeCloseTo(1.6)
    expect(estimateCost('wan', 4, { wanResolution: '1080p', noVideo: true }).low).toBeCloseTo(0.8)
  })
})

describe('Seedance on aivideoapi.ai', () => {
  const upload: [RegExp, (url: string, init?: RequestInit) => Response][] = [
    [
      /^POST https:\/\/rest\.fal\.ai\/storage\/upload\/initiate/,
      (_u, init) =>
        json({
          upload_url: `https://up.example/${JSON.parse(String(init!.body)).file_name}`,
          file_url: `https://v3.fal.media/${JSON.parse(String(init!.body)).file_name}`
        })
    ],
    [/^PUT https:\/\/up\.example\//, () => new Response('', { status: 200 })]
  ]

  it('stores the files on fal.ai, runs the job on aivideoapi.ai and downloads the clip', async () => {
    let n = 0
    const net = fakeNet([
      ...upload,
      [/^POST https:\/\/api\.aivideoapi\.ai\/v1\/videos\/generations$/, () => json({ code: 200, msg: 'success', data: { taskId: 't1' } })],
      [
        /^GET https:\/\/api\.aivideoapi\.ai\/v1\/tasks\/t1$/,
        () =>
          json({
            code: 200,
            data: ++n < 3 ? { status: 'processing' } : { status: 'completed', output: { urls: ['https://cdn.example/out.mp4'], metadata: { seed: 9 } } }
          })
      ],
      [/^GET https:\/\/cdn\.example\/out\.mp4$/, () => new Response(new Uint8Array(clip))]
    ])
    const r = await generateSeedanceAivideoapi(net.fetch, job, { key: 'sk-live-av', falKey: 'fal-k', tier: 'fast' })
    expect(r.video.equals(clip)).toBe(true)
    expect(r).toMatchObject({ jobId: 't1', seed: 9 })
    const submit = net.calls.find((c) => c.url.endsWith('/v1/videos/generations'))!
    expect(JSON.parse(String(submit.init!.body))).toEqual({
      model: 'doubao-seedance-2.0-fast',
      input: {
        prompt: job.prompt,
        generation_type: 'omni_reference',
        video_urls: ['https://v3.fal.media/g.mp4'],
        image_urls: ['https://v3.fal.media/1.jpg'],
        duration: 5,
        resolution: '720p',
        aspect_ratio: '16:9',
        generate_audio: false
      }
    })
    // Each key goes only to its own service.
    for (const c of net.calls) {
      const h = JSON.stringify(c.init?.headers ?? {})
      if (!c.url.startsWith('https://api.aivideoapi.ai/')) expect(h).not.toContain('sk-live-av')
      if (!/^https:\/\/rest\.fal\.ai\//.test(c.url)) expect(h).not.toContain('fal-k')
    }
  })

  it("shows the service's own words when it refuses payment", async () => {
    const net = fakeNet([
      ...upload,
      [/videos\/generations$/, () => new Response(JSON.stringify({ msg: 'Insufficient balance for doubao-seedance-2.5' }), { status: 402 })]
    ])
    const err = await generateSeedanceAivideoapi(net.fetch, job, { key: 'k', falKey: 'f' }).catch((e) => e as Error)
    expect(String(err)).toMatch(/can't pay for this clip \("Insufficient balance for doubao-seedance-2.5"\)/)
  })

  it('explains a failed job and a refused key', async () => {
    const failing = fakeNet([
      ...upload,
      [/generations$/, () => json({ code: 200, data: { taskId: 't2' } })],
      [/tasks\/t2$/, () => json({ data: { status: 'failed', error: { code: 'upstream_error', message: 'Image contains a public figure' } } })]
    ])
    await expect(generateSeedanceAivideoapi(failing.fetch, job, { key: 'k', falKey: 'f' })).rejects.toThrow(/public figure.*refunds/)
    const refused = fakeNet([...upload, [/generations$/, () => json({ error: { code: 'invalid_api_key', message: 'Invalid API key' } }, 401)]])
    await expect(generateSeedanceAivideoapi(refused.fetch, job, { key: 'k', falKey: 'f' })).rejects.toThrow(/API key was refused.*Invalid API key/)
  })

  it('counts the guide video in Seedance costs', () => {
    expect(estimateCost('seedance', 10, { service: 'aivideoapi' }).low).toBeCloseTo(2.5)
    expect(estimateCost('seedance', 10, { service: 'aivideoapi', tier: 'fast' }).low).toBeCloseTo(2)
    expect(estimateCost('seedance', 10).low).toBeCloseTo(3.72, 1)
    expect(estimateCost('ltx', 10, { ltxSize: '1080p' }).high).toBeGreaterThan(estimateCost('ltx', 10).high * 2)
    expect(estimateCost('ltx', 10, { ltxSize: '1440p' }).high).toBeGreaterThan(estimateCost('ltx', 10, { ltxSize: '1080p' }).high * 2)
  })
})

describe('LTX on RunPod', () => {
  it('sends the guide as base64, polls, and decodes the clip', async () => {
    let n = 0
    const net = fakeNet([
      [/^POST https:\/\/api\.runpod\.ai\/v2\/abc12345xyz\/run$/, () => json({ id: 'job1', status: 'IN_QUEUE' })],
      [
        /^GET https:\/\/api\.runpod\.ai\/v2\/abc12345xyz\/status\/job1$/,
        () => json(++n < 2 ? { status: 'IN_PROGRESS' } : { status: 'COMPLETED', output: { video: clip.toString('base64'), seed: 3 } })
      ]
    ])
    const r = await generateLtx(net.fetch, job, { key: 'rp', endpointId: 'https://api.runpod.ai/v2/abc12345xyz/run' })
    expect(r.video.equals(clip)).toBe(true)
    const input = JSON.parse(String(net.calls[0].init!.body)).input
    expect(Buffer.from(input.guide_video, 'base64').toString()).toBe('guide')
    expect(input).toMatchObject({ prompt: job.prompt, seconds: 5, fps: 24, width: 1280, height: 720 })
    expect((net.calls[0].init!.headers as Record<string, string>).Authorization).toBe('Bearer rp')
    // The first and last frames go as keyframes.
    expect(Buffer.from(input.first_frame, 'base64').toString()).toBe('img')
    expect(input.first_frame_strength).toBe(0.9)
    expect(Buffer.from(input.last_frame, 'base64').toString()).toBe('end')
    expect(input.last_frame_strength).toBe(0.9)
    expect(input.images).toBeUndefined()
  })

  it('reports a failed job with the worker error', async () => {
    const net = fakeNet([
      [/\/run$/, () => json({ id: 'j' })],
      [/\/status\/j$/, () => json({ status: 'FAILED', error: 'CUDA out of memory' })]
    ])
    await expect(generateLtx(net.fetch, job, { key: 'rp', endpointId: 'abc12345xyz' })).rejects.toThrow(/\(failed\): CUDA out of memory/)
    expect(() => cleanEndpointId('not an id!')).toThrow(/endpoint id/)
  })
})

describe('VideoService', () => {
  it('renders the guide, sends photos and notes, and files the take with its prompt', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sf-video-'))
    const mia = path.join(root, 'Photos', 'Characters', 'Mia')
    await fs.mkdir(mia, { recursive: true })
    await fs.writeFile(path.join(mia, 'front.jpg'), 'photo')
    await fs.writeFile(path.join(mia, 'notes.md'), 'Red hoodie.')
    await fs.mkdir(path.join(root, 'refs'))
    await fs.writeFile(path.join(root, 'refs', 'court.png'), 'court')
    const guide = path.join(root, 'guide.mp4')
    await fs.writeFile(guide, 'guide')
    let stored: StoredVideoSettings = {}
    let submitted: Record<string, unknown> = {}
    const takes: { info: unknown; data: string }[] = []
    const net = fakeNet([
      [/initiate/, (_u, init) => json({ upload_url: 'https://up.example/x', file_url: `https://v3.fal.media/${JSON.parse(String(init!.body)).file_name}` })],
      [/^PUT https:\/\/up/, () => new Response('')],
      [
        /reference-to-video$/,
        (_u, init) => (
          (submitted = JSON.parse(String(init!.body))),
          json({ request_id: 'r', status_url: 'https://queue.fal.run/b/requests/r/status', response_url: 'https://queue.fal.run/b/requests/r' })
        )
      ],
      [/requests\/r\/status/, () => json({ status: 'COMPLETED' })],
      [/requests\/r$/, () => json({ video: { url: 'https://v3.fal.media/o.mp4' } })],
      [/o\.mp4$/, () => new Response(new Uint8Array(clip))]
    ])
    const progress: string[] = []
    const svc = new VideoService({
      fetch: net.fetch,
      encrypt: (t) => `enc:${t}`,
      decrypt: (b) => b.slice(4),
      readSettings: async () => stored,
      writeSettings: async (s) => void (stored = s),
      shot: async () => ({
        shot: {
          ...newShot('s1'),
          length: 6,
          prompt: 'Mia shoots.',
          camera: { start: { pos: [0, -5, 1.6], target: [0, 0, 1.6], lens: 35 } },
          refPhotos: ['Characters/Mia/front.jpg', 'References/court.png']
        },
        label: '1A',
        referencesDir: path.join(root, 'refs')
      }),
      guideVideo: async () => guide,
      shrinkImage: (d) => Buffer.concat([Buffer.from('small:'), d]),
      addTake: async (_r, _s, info, file) => takes.push({ info, data: await fs.readFile(file, 'utf8') }),
      tempFile: (ext) => path.join(root, 'tmp', `clip.${ext}`),
      progress: (p) => progress.push(p.text),
      pollMs: 0
    })
    await expect(svc.generate(root, 'sc', 's1')).rejects.toThrow(/fal.ai API key/)
    expect(await svc.update({ falKey: ' fal-secret ' })).toMatchObject({ hasFalKey: true })
    expect(stored.falKey).toBe('enc:fal-secret')
    expect(JSON.stringify(await svc.settings())).not.toContain('secret')
    await svc.generate(root, 'sc', 's1')
    expect(takes).toEqual([{ info: { shotId: 's1', label: '1A', engine: 'Seedance 2.0', prompt: 'Mia shoots.' }, data: clip.toString() }])
    expect(submitted.duration).toBe('6')
    expect(String(submitted.prompt)).toContain('@Image1 shows the character Mia. Red hoodie.')
    expect(String(submitted.prompt)).toContain('@Image2 shows a reference picture of the scene.')
    expect(submitted.image_urls).toEqual(['https://v3.fal.media/1.jpg', 'https://v3.fal.media/2.jpg'])
    expect(progress.at(-1)).toBe('')
    expect(await fs.readdir(path.join(root, 'tmp'))).toEqual([])
    // A copy of every clip and its prompt stays in Generated/, whatever happens to the take.
    const kept = (await fs.readdir(path.join(root, 'Generated'))).filter((f) => f !== 'Unfinished').sort()
    expect(kept).toHaveLength(2)
    expect(await fs.readdir(path.join(root, 'Generated', 'Unfinished'))).toEqual([])
    expect(kept[0]).toMatch(/1A seedance\.json$/)
    expect((await fs.readFile(path.join(root, 'Generated', kept[1]))).equals(clip)).toBe(true)
    expect(JSON.parse(await fs.readFile(path.join(root, 'Generated', kept[0]), 'utf8'))).toMatchObject({
      shot: '1A',
      model: 'Seedance 2.0',
      prompt: 'Mia shoots.',
      job_id: 'r'
    })
    await fs.rm(root, { recursive: true, force: true })
  })

  it('sends LTX the first and last frames and records them', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sf-video-'))
    const mia = path.join(root, 'Photos', 'Characters', 'Mia')
    await fs.mkdir(mia, { recursive: true })
    await fs.writeFile(path.join(mia, 'end.jpg'), 'end')
    await fs.mkdir(path.join(root, 'refs'))
    await fs.writeFile(path.join(root, 'refs', 'court.png'), 'court')
    await fs.writeFile(path.join(root, 'guide.mp4'), 'guide')
    let input: Record<string, any> = {} // eslint-disable-line @typescript-eslint/no-explicit-any
    const net = fakeNet([
      [/\/run$/, (_u, init) => ((input = JSON.parse(String(init!.body)).input), json({ id: 'j' }))],
      [/\/status\/j$/, () => json({ status: 'COMPLETED', output: { video: clip.toString('base64'), seed: 1 } })]
    ])
    const svc = new VideoService({
      fetch: net.fetch,
      encrypt: (t) => t,
      decrypt: (b) => b,
      readSettings: async () => ({ runpodKey: 'rp', runpodEndpoint: 'abc12345xyz' }),
      writeSettings: async () => undefined,
      shot: async () => ({
        shot: {
          ...newShot('s1'),
          prompt: 'Mia shoots.',
          videoModel: 'ltx',
          camera: { start: { pos: [0, -5, 1.6], target: [0, 0, 1.6], lens: 35 } },
          refPhotos: ['Characters/Mia/end.jpg'],
          firstFrame: 'References/court.png',
          lastFrame: 'Characters/Mia/end.jpg',
          guideFollow: 'camera'
        },
        label: '1A',
        referencesDir: path.join(root, 'refs')
      }),
      guideVideo: async () => path.join(root, 'guide.mp4'),
      shrinkImage: (d) => d,
      addTake: async () => undefined,
      tempFile: (ext) => path.join(root, 'tmp', `clip.${ext}`),
      progress: () => undefined,
      pollMs: 0
    })
    await svc.generate(root, 'sc', 's1')
    expect(Buffer.from(input.first_frame, 'base64').toString()).toBe('court')
    expect(Buffer.from(input.last_frame, 'base64').toString()).toBe('end')
    expect(input.guide_strength).toBe(0.35)
    const record = (await fs.readdir(path.join(root, 'Generated'))).find((f) => f.endsWith('.json'))!
    expect(JSON.parse(await fs.readFile(path.join(root, 'Generated', record), 'utf8'))).toMatchObject({
      first_frame: 'References/court.png',
      last_frame: 'Characters/Mia/end.jpg'
    })
    await fs.rm(root, { recursive: true, force: true })
  })

  it('makes an LTX clip with no guide: no camera, no render, no guide video', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sf-video-'))
    await fs.mkdir(path.join(root, 'refs'))
    await fs.writeFile(path.join(root, 'refs', 'court.png'), 'court')
    const sides: number[] = []
    let input: Record<string, unknown> = {}
    const net = fakeNet([
      [/\/run$/, (_u, init) => ((input = JSON.parse(String(init!.body)).input), json({ id: 'j' }))],
      [/\/status\/j$/, () => json({ status: 'COMPLETED', output: { video: clip.toString('base64'), seed: 1 } })]
    ])
    const svc = new VideoService({
      fetch: net.fetch,
      encrypt: (t) => t,
      decrypt: (b) => b,
      readSettings: async () => ({ runpodKey: 'rp', runpodEndpoint: 'abc12345xyz', ltxSize: '1080p' }),
      writeSettings: async () => undefined,
      shot: async () => ({
        shot: { ...newShot('s1'), prompt: 'Slow push in.', videoModel: 'ltx', guideFollow: 'none', firstFrame: 'References/court.png' },
        label: '1A',
        referencesDir: path.join(root, 'refs')
      }),
      guideVideo: async () => {
        throw new Error('should not render a guide')
      },
      shrinkImage: (d, max) => (sides.push(max), d),
      addTake: async () => undefined,
      tempFile: (ext) => path.join(root, 'tmp', `clip.${ext}`),
      progress: () => undefined,
      pollMs: 0
    })
    await svc.generate(root, 'sc', 's1')
    expect(input.guide_video).toBeUndefined()
    expect(input).toMatchObject({ width: 1920, height: 1080 })
    // The first frame goes at the output size (with room for a crop), not shrunk to 1280 px.
    expect(sides).toEqual([2400])
    expect(input.guide_strength).toBeUndefined()
    expect(Buffer.from(String(input.first_frame), 'base64').toString()).toBe('court')
    await fs.rm(root, { recursive: true, force: true })
  })

  it('sends the walking figure as a pose, alone with "Walking figure only" and over the guide otherwise', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sf-video-'))
    await fs.writeFile(path.join(root, 'guide.mp4'), 'guide')
    let input: Record<string, any> = {} // eslint-disable-line @typescript-eslint/no-explicit-any
    let renders = 0
    const net = fakeNet([
      [/\/run$/, (_u, init) => ((input = JSON.parse(String(init!.body)).input), json({ id: 'j' }))],
      [/\/status\/j$/, () => json({ status: 'COMPLETED', output: { video: clip.toString('base64'), seed: 1 } })]
    ])
    let follow: 'figure' | 'loose' = 'figure'
    let walker: object | undefined = undefined
    const svc = new VideoService({
      fetch: net.fetch,
      encrypt: (t) => t,
      decrypt: (b) => b,
      readSettings: async () => ({ runpodKey: 'rp', runpodEndpoint: 'abc12345xyz' }),
      writeSettings: async () => undefined,
      shot: async () => ({
        shot: {
          ...newShot('s1'),
          length: 2,
          prompt: 'Maria walks to the net.',
          videoModel: 'ltx',
          camera: { start: { pos: [0, -10, 1.6], target: [0, 0, 1], lens: 35 } },
          guideFollow: follow,
          ...(walker ? { walker } : {})
        } as ReturnType<typeof newShot>,
        label: '1G',
        referencesDir: path.join(root, 'refs')
      }),
      guideVideo: async () => (renders++, path.join(root, 'guide.mp4')),
      shrinkImage: (d) => d,
      addTake: async () => undefined,
      tempFile: (ext) => path.join(root, 'tmp', `clip.${ext}`),
      progress: () => undefined,
      pollMs: 0
    })
    await expect(svc.generate(root, 'sc', 's1')).rejects.toThrow(/walking figure/)
    walker = { from: [-2, 0, 0], to: [2, 0, 0], height: 1.7 }
    await svc.generate(root, 'sc', 's1')
    expect(renders).toBe(0)
    expect(input.guide_video).toBeUndefined()
    expect(input.pose_only).toBe(true)
    expect(input.pose).toHaveLength(49)
    expect(input.pose[0]).toHaveLength(18)
    expect(input.guide_strength).toBe(0.75)
    follow = 'loose'
    await svc.generate(root, 'sc', 's1')
    expect(renders).toBe(1)
    expect(Buffer.from(input.guide_video, 'base64').toString()).toBe('guide')
    expect(input.pose).toHaveLength(49)
    expect(input.pose_only).toBeUndefined()
    expect(input.guide_strength).toBe(0.6)
    await fs.rm(root, { recursive: true, force: true })
  })
})

describe('Seedance without a camera', () => {
  it('sends no guide video, drops the @Video1 line and bills only the clip', async () => {
    const { seedanceInput, aivideoapiInput } = await import('../src/main/video/services')
    expect(seedanceInput({ prompt: 'p', seconds: 5 }, null, ['a'], {})).not.toHaveProperty('video_urls')
    expect((aivideoapiInput({ prompt: 'p', seconds: 5 }, null, ['a'], {}) as { input: object }).input).not.toHaveProperty('video_urls')
    expect(composePrompt({ prompt: 'Go.', model: 'seedance', refs: ['References/a.png'], first: 'References/a.png', video: false })).not.toMatch(/@Video1/)
    const withVideo = estimateCost('seedance', 5, { service: 'aivideoapi' }).low
    expect(estimateCost('seedance', 5, { service: 'aivideoapi', noVideo: true }).low).toBeCloseTo(withVideo / 2)
  })
})

describe('Send the Blender camera move box', () => {
  it('is kept in shots.json and turns the guide off for both models', async () => {
    const { withoutGuide } = await import('../src/shared/video')
    const camera = { start: { pos: [0, -5, 1] as [number, number, number], target: [0, 0, 1] as [number, number, number], lens: 35 } }
    expect(parseShotFile(serializeShotFile([{ ...newShot('a'), guideOff: true }])).shots[0].guideOff).toBe(true)
    expect(withoutGuide('seedance', { camera })).toBe(false)
    expect(withoutGuide('seedance', { camera, guideOff: true })).toBe(true)
    expect(withoutGuide('ltx', { camera, guideOff: true })).toBe(true)
    expect(withoutGuide('ltx', { camera })).toBe(false)
    expect(withoutGuide('seedance', {})).toBe(true)
  })
})

describe('clips that are already paid for', () => {
  const Q = 'https://queue.fal.run/b/requests/r'
  const setup = async (status: () => Response | Promise<Response>, more: { root?: string; file?: () => Response; gone?: boolean } = {}) => {
    const root = more.root ?? (await fs.mkdtemp(path.join(os.tmpdir(), 'sf-video-')))
    await fs.mkdir(path.join(root, 'refs'), { recursive: true })
    await fs.writeFile(path.join(root, 'refs', 'court.png'), 'court')
    const net = fakeNet([
      [/initiate/, () => json({ upload_url: 'https://up.example/x', file_url: 'https://v3.fal.media/1.jpg' })],
      [/^PUT https:\/\/up/, () => new Response('')],
      [/reference-to-video$/, () => json({ request_id: 'r', status_url: `${Q}/status`, response_url: Q })],
      [/requests\/r\/status/, status],
      [/^GET .*requests\/r$/, () => json({ video: { url: 'https://v3.fal.media/o.mp4' } })],
      [/o\.mp4$/, more.file ?? (() => new Response(new Uint8Array(clip)))]
    ])
    const takes: { shotId: string; label: string }[] = []
    const progress: { text: string; resumed?: { ok: boolean; text: string } }[] = []
    const service = new VideoService({
      fetch: net.fetch,
      encrypt: (t) => t,
      decrypt: (b) => b,
      readSettings: async () => ({ falKey: 'secret-key' }),
      writeSettings: async () => undefined,
      shot: async () => {
        if (more.gone) throw new Error('gone')
        return {
          shot: { ...newShot('s1'), prompt: 'Go.', guideOff: true, refPhotos: ['References/court.png'] },
          label: '1A',
          referencesDir: path.join(root, 'refs')
        }
      },
      guideVideo: async () => '',
      shrinkImage: (d) => d,
      addTake: async (_r, _s, info) => takes.push(info),
      tempFile: (ext) => path.join(root, 'tmp', `clip.${ext}`),
      progress: (p) => progress.push(p),
      pollMs: 0
    })
    const notes = (): Promise<string[]> => fs.readdir(path.join(root, 'Generated', 'Unfinished')).catch(() => [])
    const cancelled = (): boolean => net.calls.some((c) => c.url.endsWith('/cancel'))
    const sent = (): number => net.calls.filter((c) => c.url.endsWith('/reference-to-video')).length
    return { root, service, net, takes, progress, notes, cancelled, sent }
  }
  const offline = (): never => {
    throw new TypeError('fetch failed')
  }
  /** Leaves a clip half made, as closing the app does: the status check never answers. */
  const closeMidway = async () => {
    let asked = (): void => undefined
    const asking = new Promise<void>((r) => (asked = r))
    const app = await setup(() => (asked(), new Promise<Response>(() => undefined)))
    void app.service.generate(app.root, 'sc', 's1').catch(() => undefined)
    await asking
    return app
  }

  it('waits out lost connections, busy servers and garbled answers without cancelling', async () => {
    const bad = [
      offline,
      () => json({}, 503),
      () => new Response('<html>Sign in to the wifi</html>'),
      () => json({}, 404),
      () => json({}, 429),
      ...Array(20).fill(offline)
    ]
    const app = await setup(() => (bad.length ? bad.shift()!() : json({ status: 'COMPLETED' })))
    await app.service.generate(app.root, 'sc', 's1')
    expect(app.takes).toHaveLength(1)
    expect(app.cancelled()).toBe(false)
    expect(app.sent()).toBe(1)
    expect(app.progress.some((p) => p.text.startsWith('No connection to Seedance'))).toBe(true)
  })

  it('does the same on RunPod and aivideoapi.ai', async () => {
    let n = 0
    const rp = fakeNet([
      [/\/run$/, () => json({ id: 'j' })],
      [/\/status\/j$/, () => (++n < 4 ? offline() : json({ status: 'COMPLETED', output: { video: clip.toString('base64') } }))]
    ])
    expect((await generateLtx(rp.fetch, job, { key: 'k', endpointId: 'abc12345xyz' })).video.equals(clip)).toBe(true)
    expect(rp.calls.some((c) => c.url.includes('/cancel'))).toBe(false)
    n = 0
    const av = fakeNet([
      [/initiate/, () => json({ upload_url: 'https://up.example/x', file_url: 'https://v3.fal.media/1.jpg' })],
      [/^PUT /, () => new Response('')],
      [/generations$/, () => json({ data: { taskId: 't' } })],
      [/tasks\/t$/, () => (++n < 4 ? json({}, 502) : json({ data: { status: 'completed', output: { urls: ['https://x.example/o.mp4'] } } }))],
      [/o\.mp4$/, () => new Response(new Uint8Array(clip))]
    ])
    expect((await generateSeedanceAivideoapi(av.fetch, job, { key: 'k', falKey: 'f' })).video.equals(clip)).toBe(true)
  })

  it('picks a clip up again after the app was closed, without paying for a second one', async () => {
    const { root, notes } = await closeMidway()
    expect(await notes()).toHaveLength(1)
    expect(await fs.readFile(path.join(root, 'Generated', 'Unfinished', (await notes())[0]), 'utf8')).not.toContain('secret-key')
    const again = await setup(() => json({ status: 'COMPLETED' }), { root })
    // Opening the project twice must not fetch it twice.
    await Promise.all([again.service.resume(root), again.service.resume(root)])
    expect(again.takes).toMatchObject([{ shotId: 's1', label: '1A' }])
    expect(again.sent()).toBe(0)
    expect(await notes()).toEqual([])
    expect(again.progress.at(-1)).toMatchObject({ text: '', resumed: { ok: true } })
    const kept = (await fs.readdir(path.join(root, 'Generated'))).filter((f) => f !== 'Unfinished').sort()
    expect(kept).toHaveLength(2)
    expect(JSON.parse(await fs.readFile(path.join(root, 'Generated', kept[0]), 'utf8'))).toMatchObject({ prompt: 'Go.', job_id: 'r' })
  })

  it('keeps the note while the clip may still come, and drops it once it can not', async () => {
    const { root, notes } = await closeMidway()
    const refused = await setup(() => json({ detail: 'bad key' }, 401), { root })
    await refused.service.resume(root)
    expect(refused.cancelled()).toBe(false)
    expect(await notes()).toHaveLength(1)
    expect(refused.progress.at(-1)!.resumed!.text).toMatch(/reopen the project/)
    const failed = await setup(() => json({ status: 'COMPLETED', error: 'Content policy' }), { root })
    await failed.service.resume(root)
    expect(await notes()).toEqual([])
    const left = (await fs.readdir(path.join(root, 'Generated'))).find((f) => f.endsWith('.json'))!
    expect(JSON.parse(await fs.readFile(path.join(root, 'Generated', left), 'utf8'))).toMatchObject({
      job_id: 'r',
      error: expect.stringMatching(/Content policy/)
    })
  })

  it('keeps the clip when its shot was deleted, and forgets one the user cancels', async () => {
    const { root, notes } = await closeMidway()
    const gone = await setup(() => json({ status: 'COMPLETED' }), { root, gone: true })
    await gone.service.resume(root)
    expect(gone.takes).toEqual([])
    expect((await fs.readdir(path.join(root, 'Generated'))).some((f) => f.endsWith('.mp4'))).toBe(true)
    expect(gone.progress.at(-1)!.resumed!.text).toMatch(/Generated folder/)
    expect(await notes()).toEqual([])

    const app = await setup(() => (app.service.cancel('s1'), json({ status: 'IN_PROGRESS' })))
    await expect(app.service.generate(app.root, 'sc', 's1')).rejects.toThrow('Cancelled')
    expect(app.cancelled()).toBe(true)
    expect(await app.notes()).toEqual([])
  })

  it('never sends the key to an address a project file made up', async () => {
    const { root, notes } = await closeMidway()
    const note = path.join(root, 'Generated', 'Unfinished', (await notes())[0])
    await fs.writeFile(note, (await fs.readFile(note, 'utf8')).replaceAll('https://queue.fal.run/', 'https://queue.fal.run.evil.example/'))
    const app = await setup(() => json({ status: 'COMPLETED' }), { root })
    await app.service.resume(root)
    expect(app.net.calls).toEqual([])
  })
})
