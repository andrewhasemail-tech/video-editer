import { describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  cleanFalValue,
  composeFalPrompt,
  falAppDefaults,
  falExtras,
  falInfo,
  falInput,
  falMissing,
  falName,
  falPhotos,
  falRoles,
  falSeconds,
  falSettingFields,
  fitDuration,
  groupFalModels,
  isFalId,
  isMediaValue,
  parseFalModel,
  parseFalSettings,
  parseFalSpec,
  type FalModel,
  type FalSpec
} from '../src/shared/fal'
import { newShot, parseShotFile, serializeShotFile, type Shot } from '../src/shared/shots'
import { FalModels } from '../src/main/video/falCatalog'
import { VideoService, type StoredVideoSettings } from '../src/main/video/generate'
import { addMedia } from '../src/main/photos'
import type { Fetch } from '../src/main/video/services'
import { WAN_ENDPOINT, withoutGuide } from '../src/shared/video'

const shipped = JSON.parse(await fs.readFile(path.join(__dirname, '../resources/fal-models.json'), 'utf8')) as {
  updated: string
  models: FalModel[]
  specs: Record<string, FalSpec>
}
const spec = (id: string): FalSpec => shipped.specs[id]
const json = (v: unknown, status = 200): Response => new Response(JSON.stringify(v), { status, headers: { 'Content-Type': 'application/json' } })

/** A schema the way fal.ai writes them. */
const openapi = (properties: Record<string, unknown>, required: string[] = [], output: Record<string, unknown> = { video: {} }): unknown => ({
  components: { schemas: { In: { type: 'object', properties, required }, Out: { type: 'object', properties: output } } },
  paths: {
    '/x/requests/{request_id}': { get: { responses: { 200: { content: { 'application/json': { schema: { $ref: '#/components/schemas/Out' } } } } } } },
    '/x': { post: { requestBody: { content: { 'application/json': { schema: { $ref: '#/components/schemas/In' } } } } } }
  }
})

const KLING = 'fal-ai/kling-video/v3/pro/image-to-video'
const KLING4 = 'kling/v4/reference-to-video'
const mia = ['front', 'side'].map((n) => `Characters/Mia/${n}.jpg`)

describe('the list of fal.ai generators', () => {
  it('names generators and their ways of working from the endpoint', () => {
    expect(falName(KLING)).toEqual({ generator: 'fal-ai/kling-video/v3/pro', name: 'Kling 3 Pro', mode: 'First frame' })
    expect(falName('kling/v4/text-to-video').name).toBe('Kling 4')
    expect(falName('fal-ai/veo3.1/fast', 'text-to-video')).toMatchObject({ name: 'Veo 3.1 Fast', mode: 'Text only' })
    expect(falName('fal-ai/ltx-2.3-22b/image-to-video/lora')).toMatchObject({ name: 'LTX 2.3 22B', mode: 'First frame (LoRA)' })
  })

  it('leaves out tools that do not make a shot, and anything that is not an endpoint', () => {
    const m = (id: string, category: string, more = {}): FalModel | null => parseFalModel({ id, category, title: 'x', ...more })
    expect(m('fal-ai/veo3.1', 'text-to-video')).not.toBeNull()
    expect(m('kling/v4/reference-to-video', 'video-to-video')).not.toBeNull()
    expect(m('fal-ai/sync-lipsync/v3', 'video-to-video')).toBeNull()
    expect(m('fal-ai/seedvr/upscale/video', 'video-to-video')).toBeNull()
    expect(m('fal-ai/veo3.1', 'text-to-video', { deprecated: true })).toBeNull()
    expect(isFalId('../../secrets')).toBe(false)
    expect(isFalId('https://evil.example/x')).toBe(false)
    expect(isFalId('fal-ai/veo3.1?x=1')).toBe(false)
  })

  it('groups the ways of working under one generator, and finds them by name, maker or way of working', () => {
    const all = groupFalModels(shipped.models).flatMap((g) => g.generators)
    expect(all.length).toBeGreaterThan(80)
    expect(
      all
        .find((g) => g.name === 'Kling 4')!
        .modes.map((m) => m.mode)
        .sort()
    ).toEqual(['First frame', 'References', 'Text only'])
    const veo = groupFalModels(shipped.models, 'veo 3.1')
    expect(veo.map((g) => g.maker)).toEqual(['Google'])
    expect(groupFalModels(shipped.models, 'zzz')).toEqual([])
  })

  it('ships settings for every generator on the list, each with a prompt', () => {
    for (const m of shipped.models) expect(falRoles(spec(m.id)).prompt, m.id).toBeTruthy()
  })
})

describe('reading a generator’s settings', () => {
  it('reads every kind of setting, and leaves out what is the app’s business', () => {
    const s = parseFalSpec(
      'a/b',
      openapi(
        {
          prompt: { type: 'string', maxLength: 100 },
          image_url: { anyOf: [{ type: 'string' }, { type: 'null' }] },
          duration: { type: 'string', enum: ['4s', '6s', '8s'], default: '8s' },
          seed: { anyOf: [{ type: 'integer' }, { type: 'null' }] },
          cfg_scale: { type: 'number', minimum: 0, maximum: 1, default: 0.5 },
          size: {
            anyOf: [
              { type: 'object', properties: { width: { type: 'integer' } } },
              { type: 'string', enum: ['auto', 'hd'] }
            ]
          },
          output_format: { type: 'string', enum: ['mov', 'mp4', 'webm'], default: 'mov' },
          middle_time: { type: 'number', exclusiveMaximum: 15 },
          sync_mode: { type: 'boolean' }
        },
        ['prompt']
      )
    )
    const f = Object.fromEntries(s.fields.map((x) => [x.key, x]))
    expect(f.prompt).toMatchObject({ kind: 'text', required: true, maxLength: 100, long: true })
    expect(f.image_url).toMatchObject({ kind: 'media', media: 'image' })
    expect(f.seed.kind).toBe('integer')
    expect(f.size).toMatchObject({ kind: 'choice', options: ['auto', 'hd'] })
    // Takes are MP4 files.
    expect(f.output_format).toMatchObject({ options: ['mp4'], default: 'mp4' })
    expect(f.middle_time.max).toBeLessThan(15)
    expect(f.sync_mode).toBeUndefined()
  })

  it('refuses a generator that returns no video', () => {
    expect(() => parseFalSpec('a/b', openapi({ prompt: { type: 'string' } }, [], { images: {} }))).toThrow('does not return')
  })

  it('knows what takes the frames, photos, characters, camera move, length and scenes', () => {
    const r = falRoles(spec(KLING4))
    expect(r.first?.key).toBe('start_image_url')
    expect(r.last?.key).toBe('end_image_url')
    expect(r.refs).toMatchObject({ field: { key: 'image_urls' }, max: 10 })
    expect(r.video?.field.key).toBe('video_urls')
    expect(r.scenes?.key).toBe('multi_prompt')
    expect(falInfo({ name: 'Kling 4' }, spec(KLING4))).toMatchObject({ references: true, frames: true, guide: true, minSeconds: 3, maxSeconds: 30 })
    // A video of the person to copy is no place for the grey guide.
    expect(falRoles(spec('wan/v2.6/reference-to-video/flash')).video).toBeUndefined()
  })

  it('picks the shortest length that covers the shot', () => {
    const veo = falRoles(spec('fal-ai/veo3.1/image-to-video')).duration!
    expect(fitDuration(veo, 5)).toBe('6s')
    expect(fitDuration(veo, 30)).toBe('8s')
    expect(fitDuration({ key: 'duration', label: '', kind: 'integer', min: 3, max: 15 }, 6.5)).toBe(7)
    expect(fitDuration({ key: 'duration', label: '', kind: 'choice', options: ['auto', '5', '10'] }, 4)).toBe('5')
  })

  it('shows every setting but the ones the shot fills in', () => {
    const { main, more } = falSettingFields(spec(KLING))
    const keys = [...main, ...more].map((f) => f.key)
    expect(keys).toEqual(expect.arrayContaining(['duration', 'generate_audio', 'multi_prompt', 'negative_prompt', 'cfg_scale', 'shot_type', 'elements']))
    expect(keys).not.toContain('prompt')
    expect(keys).not.toContain('start_image_url')
  })
})

describe('what is sent', () => {
  const send = (id: string, shot: Partial<Shot>, values = {}, video?: string): Record<string, unknown> => {
    const plan = falPhotos(spec(id), shot)
    const u = (p: string): string => `https://f/${p}`
    return falInput(spec(id), {
      prompt: 'P',
      plan,
      files: {
        first: plan.first && u(plan.first),
        last: plan.last && u(plan.last),
        refs: plan.refs.map(u),
        elements: plan.elements.map((e) => ({ name: e.name, photos: e.photos.map(u) })),
        video
      },
      length: shot.length ?? 5,
      extras: falExtras(spec(id), values)
    })
  }

  it('sends the shot’s length, widescreen and no sound unless the user says otherwise', () => {
    expect(send('fal-ai/veo3.1', { length: 6 })).toEqual({ prompt: 'P', duration: '6s', aspect_ratio: '16:9', generate_audio: false })
    expect(
      send('fal-ai/veo3.1', { length: 6 }, { duration: '8s', resolution: '1080p', generate_audio: true, seed: 7, nonsense: 1, aspect_ratio: '5:4' })
    ).toEqual({
      prompt: 'P',
      duration: '8s',
      aspect_ratio: '16:9',
      generate_audio: true,
      resolution: '1080p',
      seed: 7
    })
  })

  it('puts frames in their own settings, a character’s photos in an element and the rest in the reference list', () => {
    const shot = { refPhotos: [...mia, 'Locations/Court/wide.png'], firstFrame: 'References/open.png', lastFrame: 'References/end.png' }
    expect(send(KLING4, shot, {}, 'https://f/guide.mp4')).toMatchObject({
      start_image_url: 'https://f/References/open.png',
      end_image_url: 'https://f/References/end.png',
      image_urls: ['https://f/Locations/Court/wide.png'],
      elements: [{ frontal_image_url: `https://f/${mia[0]}`, reference_image_urls: [`https://f/${mia[1]}`] }],
      video_urls: ['https://f/guide.mp4']
    })
    const plan = falPhotos(spec(KLING4), shot)
    const text = composeFalPrompt(spec(KLING4), { prompt: 'She runs.', plan, notes: { 'Characters/Mia': 'Red coat.' }, video: true, first: shot.firstFrame })
    expect(text).toContain('@Video1 is the camera reference')
    expect(text).toContain('@Image1 shows the location Court.')
    expect(text).toContain('@Element1 is the character Mia. Red coat.')
    expect(text).not.toContain('first frame')
  })

  it('sends first and last frames as references, with a line saying so, where they have no setting', () => {
    const id = 'bytedance/seedance-2.6/reference-to-video'
    const shot = { refPhotos: mia, firstFrame: 'References/open.png', lastFrame: 'References/end.png' }
    const plan = falPhotos(spec(id), shot)
    expect(plan.refs).toEqual(['References/open.png', ...mia, 'References/end.png'])
    expect(composeFalPrompt(spec(id), { prompt: 'x', plan, video: false, first: shot.firstFrame, last: shot.lastFrame })).toContain(
      '@Image4 shows a reference picture of the scene. It is the last frame'
    )
  })

  it('starts on reference 1 when a generator needs a first frame, and says what is not sent', () => {
    const id = 'fal-ai/veo3.1/image-to-video'
    expect(falPhotos(spec(id), { refPhotos: mia })).toMatchObject({ first: mia[0], unsent: [mia[1]] })
    expect(falMissing(spec(id), { plan: falPhotos(spec(id), {}), prompt: 'x', guide: false, values: {} })).toContain('first frame')
    expect(falMissing(spec(id), { plan: falPhotos(spec(id), { refPhotos: mia }), prompt: 'x', guide: false, values: {} })).toBeNull()
    expect(falPhotos(spec('fal-ai/veo3.1'), { refPhotos: mia }).unsent).toEqual(mia)
  })

  it('makes one clip from several scenes, as long as they add up to', () => {
    const values = { multi_prompt: [{ prompt: 'One', duration: '3' }, { prompt: 'Two' }] }
    const input = send(KLING, { firstFrame: 'References/a.png' }, values)
    expect(input.prompt).toBeUndefined()
    expect(input.multi_prompt).toEqual(values.multi_prompt)
    expect(input.duration).toBe('8')
    expect(falSeconds(spec(KLING), 5, values)).toBe(8)
    const check = (v: Record<string, unknown>): string | null =>
      falMissing(spec(KLING), { plan: falPhotos(spec(KLING), { firstFrame: 'References/a.png' }), guide: false, values: v })
    expect(check(values)).toBeNull()
    expect(check({ multi_prompt: [{ prompt: 'One', duration: '15' }, { prompt: 'Two' }] })).toContain('20 s')
    expect(check({ multi_prompt: [{ prompt: 'One' }, {}] })).toContain('empty rows')
    expect(check({})).toBe('Write a prompt first.')
  })

  it('counts frames where a generator takes those instead of seconds', () => {
    const id = 'fal-ai/ltx-2.3-22b/text-to-video'
    const n = Number(falAppDefaults(spec(id), 5).num_frames)
    expect(n % 8).toBe(1)
    expect(Math.abs(n / 25 - 5)).toBeLessThan(0.5)
  })

  it('drops values that do not fit the setting', () => {
    const f = spec(KLING).fields.find((x) => x.key === 'cfg_scale')!
    expect(cleanFalValue(f, 9)).toBe(1)
    expect(cleanFalValue(f, 'lots')).toBeUndefined()
    expect(isMediaValue('Media/voice.mp3')).toBe(true)
    expect(isMediaValue('Media/../project.json')).toBe(false)
    expect(isMediaValue('C:\\secret.png')).toBe(false)
    expect(isMediaValue('http://x/y.png')).toBe(false)
  })

  it('offers the camera move only where there is a place for it', () => {
    const shot = { camera: {} }
    expect(withoutGuide('fal', shot, falInfo({ name: '' }, spec(KLING4)))).toBe(false)
    expect(withoutGuide('fal', shot, falInfo({ name: '' }, spec(KLING)))).toBe(true)
    expect(withoutGuide('fal', {}, falInfo({ name: '' }, spec(KLING4)))).toBe(true)
  })
})

describe('shots.json', () => {
  it('keeps the generator and its settings, and drops bad ones', () => {
    const shot: Shot = { ...newShot('a'), videoModel: 'fal', falModel: KLING, falSettings: { [KLING]: { duration: '8' } } }
    expect(parseShotFile(serializeShotFile([shot])).shots[0]).toEqual(shot)
    const [bad] = parseShotFile(
      JSON.stringify({ shots: [{ id: 'b', videoModel: 'fal', falModel: '../x', falSettings: { '../x': { a: 1 }, 'a/b': 3 } }] })
    ).shots
    expect(bad.videoModel).toBeUndefined()
    expect(bad.falModel).toBeUndefined()
    expect(bad.falSettings).toBeUndefined()
    expect(parseFalSettings({ 'a/b': { ok: 1, 'not ok': 2, gone: null } })).toEqual({ 'a/b': { ok: 1 } })
  })
})

const tmp = (): Promise<string> => fs.mkdtemp(path.join(os.tmpdir(), 'fal-'))

describe('FalModels', () => {
  const site: Fetch = async (url) => {
    const u = new URL(url)
    if (u.pathname === '/api/models') {
      const page = Number(u.searchParams.get('page'))
      if (u.searchParams.get('categories') !== 'text-to-video') return json({ items: [], pages: 0 })
      return json({ items: [{ id: `new/gen${page}/text-to-video`, category: 'text-to-video', date: '2099-01-01T00:00:00Z' }], pages: 2 })
    }
    if (u.searchParams.get('endpoint_id') === 'new/gen1/text-to-video') return json(openapi({ prompt: { type: 'string' } }))
    return json({}, 500)
  }
  const shippedFile = path.join(__dirname, '../resources/fal-models.json')

  it('reads all pages from fal.ai, so new generators show up, and keeps them', async () => {
    const cacheFile = path.join(await tmp(), 'fal.json')
    const list = await new FalModels({ fetch: site, shippedFile, cacheFile }).list()
    expect(list).toMatchObject({ live: true, models: [{ name: 'Gen 1' }, { name: 'Gen 2' }] })
  })

  it('falls back on the shipped list and settings when fal.ai can’t be reached', async () => {
    const down: Fetch = async () => {
      throw new Error('offline')
    }
    const m = new FalModels({ fetch: down, shippedFile, cacheFile: path.join(await tmp(), 'fal.json') })
    expect(await m.list()).toMatchObject({ live: false, updated: shipped.updated })
    expect((await m.spec(KLING)).fields.length).toBeGreaterThan(5)
    await expect(m.spec('new/gen9/text-to-video')).rejects.toThrow('offline')
    await expect(m.spec('../x')).rejects.toThrow('not a fal.ai generator')
  })
})

describe('making a clip on fal.ai', () => {
  const setup = async (shot: Partial<Shot>, settings: StoredVideoSettings = { falKey: 'k' }) => {
    const root = await tmp()
    await fs.mkdir(path.join(root, 'Photos/Characters/Mia'), { recursive: true })
    for (const f of ['front.jpg', 'side.jpg']) await fs.writeFile(path.join(root, 'Photos/Characters/Mia', f), 'img')
    await fs.mkdir(path.join(root, 'Media'))
    await fs.writeFile(path.join(root, 'Media/voice.mp3'), 'snd')
    await fs.writeFile(path.join(root, 'guide.mp4'), 'guide')
    const calls: { url: string; body?: Record<string, unknown> }[] = []
    let files = 0
    let reply: Response | null = null
    const fetch: Fetch = async (url, init) => {
      const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined
      calls.push({ url, body })
      if (url.includes('/storage/upload')) return json({ upload_url: 'https://up/x', file_url: `https://cdn/${++files}-${String(body!.file_name)}` })
      if (url === 'https://up/x') return json({})
      if (url.endsWith('/status?logs=0')) return json({ status: 'COMPLETED' })
      if (url === 'https://q/result') return json({ video: { url: 'https://cdn/out.mp4' }, seed: 5 })
      if (url === 'https://cdn/out.mp4') return new Response('clip')
      return reply ?? json({ request_id: 'r1', status_url: 'https://q/status', response_url: 'https://q/result' })
    }
    const takes: { engine: string; prompt: string }[] = []
    let renders = 0
    const service = new VideoService({
      fetch,
      falModels: { spec: async (id) => spec(id), model: async (id) => shipped.models.find((m) => m.id === id) },
      encrypt: (t) => t,
      decrypt: (t) => t,
      readSettings: async () => settings,
      writeSettings: async (s) => void (settings = s),
      shot: async () => ({ shot: { ...newShot('s1'), prompt: 'She runs.', length: 6, ...shot }, label: '1A', referencesDir: path.join(root, 'refs') }),
      guideVideo: async () => (renders++, path.join(root, 'guide.mp4')),
      shrinkImage: (d) => d,
      addTake: async (_r, _s, info) => (takes.push(info), info),
      tempFile: (ext) => path.join(root, `tmp.${ext}`),
      progress: () => undefined,
      pollMs: 0
    })
    const request = (): { url: string; body?: Record<string, unknown> } => calls.find((c) => c.url.startsWith('https://queue.fal.run/'))!
    return { root, service, calls, takes, request, renders: () => renders, refuse: (r: Response) => (reply = r), settings: () => settings }
  }

  it('uploads the photos, guide and picked files, sends the settings and files the take', async () => {
    const t = await setup({
      videoModel: 'fal',
      falModel: 'bytedance/seedance-2.6/reference-to-video',
      camera: { start: { pos: [0, 0, 0], target: [1, 0, 0], lens: 35 } },
      refPhotos: mia,
      falSettings: { 'bytedance/seedance-2.6/reference-to-video': { resolution: '1080p', audio_urls: ['Media/voice.mp3'] } }
    })
    await t.service.generate(t.root, 'sc', 's1')
    expect(t.renders()).toBe(1)
    expect(t.request().url).toBe('https://queue.fal.run/bytedance/seedance-2.6/reference-to-video')
    expect(t.request().body).toMatchObject({
      resolution: '1080p',
      duration: '6',
      aspect_ratio: '16:9',
      generate_audio: false,
      video_urls: ['https://cdn/1-1A_guide.mp4'],
      image_urls: ['https://cdn/2-1.jpg', 'https://cdn/3-2.jpg'],
      audio_urls: ['https://cdn/4-file.mp3']
    })
    expect(String(t.request().body!.prompt)).toContain('@Image2 shows the character Mia.')
    expect(t.takes).toMatchObject([{ engine: 'Seedance 2.6', prompt: 'She runs.' }])
    const kept = (await fs.readdir(path.join(t.root, 'Generated'))).filter((f) => f.endsWith('.json'))
    expect(JSON.parse(await fs.readFile(path.join(t.root, 'Generated', kept[0]), 'utf8'))).toMatchObject({
      endpoint: 'bytedance/seedance-2.6/reference-to-video',
      job_id: 'r1',
      settings: { resolution: '1080p' }
    })
  })

  it('starts from the settings kept for every shot, and the shot’s own come first', async () => {
    const id = 'fal-ai/veo3.1'
    const t = await setup({ videoModel: 'fal', falModel: id, falSettings: { [id]: { resolution: '4k' } } })
    await t.service.update({ falDefaults: { id, values: { resolution: '1080p', seed: 3 } } })
    await t.service.generate(t.root, 'sc', 's1')
    expect(t.request().body).toMatchObject({ resolution: '4k', seed: 3 })
    await t.service.update({ falDefaults: { id, values: null } })
    expect(t.settings().falDefaults).toEqual({})
  })

  it('spends nothing when something is missing, and names the setting fal.ai refuses', async () => {
    const t = await setup({ videoModel: 'fal', falModel: KLING })
    await expect(t.service.generate(t.root, 'sc', 's1')).rejects.toThrow('first frame')
    expect(t.calls).toEqual([])
    const ok = await setup({ videoModel: 'fal', falModel: 'fal-ai/veo3.1' })
    ok.refuse(json({ detail: [{ loc: ['body', 'duration'], msg: 'too long' }] }, 422))
    await expect(ok.service.generate(ok.root, 'sc', 's1')).rejects.toThrow('duration: too long')
  })

  it('gives Wan the rest of its settings too, without touching what the app sets up', async () => {
    const t = await setup({ videoModel: 'wan', refPhotos: mia, falSettings: { [WAN_ENDPOINT]: { seed: 9, resolution: '480p', audio: true } } })
    await t.service.generate(t.root, 'sc', 's1')
    expect(t.request().body).toMatchObject({ seed: 9, resolution: '480p', audio: true, enable_prompt_expansion: false, duration: 6 })
  })

  it('copies picked files into the project under a free name, of the right kind only', async () => {
    const root = await tmp()
    const src = path.join(root, 'song.mp3')
    await fs.writeFile(src, 'a')
    expect(await addMedia(root, src, ['mp3'])).toBe('Media/song.mp3')
    expect(await addMedia(root, src, ['mp3'])).toBe('Media/song 2.mp3')
    await expect(addMedia(root, src, ['mp4'])).rejects.toThrow('mp4')
  })
})
