import { describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  AUTO_POD_NAME,
  TOPAZ_ENDPOINT,
  UpscaleService,
  mp4VideoSize,
  topazFactor,
  autoPodRequest,
  cleanPodId,
  readTrayAppSettings,
  upscaledName,
  type Fetch,
  type StoredUpscaleSettings
} from '../src/main/upscale'
import type { UpscaleProgress } from '../src/shared/types'

const json = (v: unknown, status = 200): Response => new Response(JSON.stringify(v), { status, headers: { 'Content-Type': 'application/json' } })

interface FakePod {
  id: string
  name: string
  status: string
  env: Record<string, string>
  gpu: string
  healthChecks: number
}

/** A fake RunPod pod API plus fake Upscale4K workers on its pods. */
function fakeRunPod(opts: { busyGpus?: string[]; fail?: boolean; pods?: FakePod[]; key?: string; refs?: boolean } = {}) {
  const pods: FakePod[] = opts.pods ?? []
  const calls: string[] = []
  const jobs = new Map<string, { polls: number }>()
  let n = 0
  const fetch: Fetch = async (url, init) => {
    const method = init?.method ?? 'GET'
    calls.push(`${method} ${url.replace(/\?.*/, '')}`)
    const auth = new Headers(init?.headers).get('authorization')
    if (url.startsWith('https://api.runpod.io/v2/pods')) {
      if (auth !== `Bearer ${opts.key ?? 'rp-key'}`) return json({ detail: 'this token does not grant pods:read' }, 403)
      if (url === 'https://api.runpod.io/v2/pods' && method === 'GET') return json(pods.map(({ healthChecks: _, gpu: __, ...p }) => p))
      if (url === 'https://api.runpod.io/v2/pods' && method === 'POST') {
        const body = JSON.parse(String(init?.body)) as ReturnType<typeof autoPodRequest> & { gpu: { id: string }; env: Record<string, string> }
        if (opts.busyGpus?.includes(body.gpu.id)) return json({ detail: 'There are no longer any instances available with the requested specifications' }, 409)
        const pod = {
          id: `autopod${String(++n).padStart(5, '0')}`,
          name: String(body.name),
          status: 'PROVISIONING',
          env: body.env,
          gpu: body.gpu.id,
          healthChecks: 0
        }
        pods.push(pod)
        calls.push(`created on ${body.gpu.id}`)
        return json({ id: pod.id, status: 'PROVISIONING' }, 201)
      }
      const m = /\/pods\/(\w+)\/action$/.exec(url)
      if (m) {
        const pod = pods.find((p) => p.id === m[1])
        if (!pod) return json({ detail: 'not found' }, 404)
        const action = JSON.parse(String(init?.body)).action as string
        calls.push(`${action} ${pod.id}`)
        pod.status = action === 'start' ? 'RUNNING' : action === 'stop' ? 'EXITED' : 'TERMINATED'
        return action === 'terminate' ? new Response(null, { status: 204 }) : json({ id: pod.id, status: pod.status })
      }
      return json({ detail: 'not found' }, 404)
    }
    const host = /^https:\/\/(\w+)-8000\.proxy\.runpod\.net/.exec(url)
    const pod = host && pods.find((p) => p.id === host[1])
    if (!pod || pod.status === 'EXITED' || pod.status === 'TERMINATED') return new Response('no such pod', { status: 502 })
    if (auth !== `Bearer ${pod.env.UPSCALE4K_TOKEN}`) return json({ detail: 'Wrong server password' }, 401)
    const u = new URL(url)
    if (u.pathname === '/health') {
      if (++pod.healthChecks < 3 && pod.status !== 'RUNNING') return new Response('starting', { status: 502 })
      pod.status = 'RUNNING'
      return json({ ok: true, gpu: pod.gpu, queued: 0, busy: false })
    }
    if (method === 'POST' && u.pathname === '/refs' && opts.refs) return json({ id: `ref${calls.filter((c) => c.endsWith('/refs')).length}` })
    if (method === 'POST' && u.pathname === '/jobs') {
      expect(u.searchParams.get('target')).toBe('4k')
      calls.push(`job ${u.searchParams.get('ref_first') ?? '-'} ${u.searchParams.get('ref_last') ?? '-'}`)
      jobs.set('j1', { polls: 0 })
      return json({ id: 'j1', state: 'queued' })
    }
    const jm = /^\/jobs\/(\w+)(\/result)?$/.exec(u.pathname)
    if (jm) {
      const j = jobs.get(jm[1])
      if (!j) return json({ detail: 'No such job' }, 404)
      if (method === 'DELETE') {
        jobs.delete(jm[1])
        return json({ ok: true })
      }
      if (jm[2]) return new Response(Buffer.from('4K VIDEO'), { status: 200 })
      j.polls++
      if (opts.fail) return json({ id: 'j1', state: 'failed', error: 'CUDA out of memory' })
      return json(
        j.polls < 3 ? { id: 'j1', state: 'processing', progress: j.polls / 3, stage: 'upscaling with Real-ESRGAN' } : { id: 'j1', state: 'done', progress: 1 }
      )
    }
    return new Response('not found', { status: 404 })
  }
  return { fetch, calls, jobs, pods }
}

async function setup(
  fetch: Fetch,
  settings: StoredUpscaleSettings,
  opts: { tray?: { podId?: string; token?: string }; key?: string | null; falKey?: string | null; video?: Buffer } = {}
) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sf-up-'))
  const src = path.join(dir, '4B_take2.mp4')
  await fs.writeFile(src, opts.video ?? 'small video')
  let stored = settings
  const progress: UpscaleProgress[] = []
  let n = 0
  const svc = new UpscaleService({
    fetch,
    encrypt: (t) => `enc:${t}`,
    decrypt: (b) => b.replace(/^enc:/, ''),
    readSettings: async () => stored,
    writeSettings: async (s) => void (stored = s),
    runpodKey: async () => (opts.key === undefined ? 'rp-key' : opts.key),
    falKey: async () => (opts.falKey === undefined ? null : opts.falKey),
    trayAppSettings: async () => opts.tray ?? {},
    progress: (p) => progress.push(p),
    tempFile: (ext) => path.join(dir, `tmp${n++}.${ext}`),
    pollMs: 0,
    idleStopMs: 0
  })
  return { svc, dir, src, progress, stored: () => stored }
}

const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 20))

describe('4K upscale', () => {
  it('names the 4K copy after the take, and cleans pod ids', () => {
    expect(upscaledName('4B_take2.mp4')).toBe('4B_take2_4k.mp4')
    expect(cleanPodId(' https://55jcqtu8tl1cej-8000.proxy.runpod.net/ ')).toBe('55jcqtu8tl1cej')
    expect(cleanPodId('55JCQTU8TL1CEJ')).toBe('55jcqtu8tl1cej')
  })

  it('asks RunPod for a pod that runs the worker, deletes itself when idle and never outlives 4 hours', () => {
    const r = autoPodRequest('NVIDIA L40S', 'pw', Date.parse('2026-12-17T10:00:00Z')) as { env: Record<string, string>; stopAt: string; ports: string[] }
    expect(r).toMatchObject({ name: AUTO_POD_NAME, gpu: { id: 'NVIDIA L40S', count: 1 }, cloud: 'SECURE' })
    expect(r.env).toMatchObject({ UPSCALE4K_TOKEN: 'pw', UPSCALE4K_IDLE_ACTION: 'terminate' })
    expect(r.ports).toEqual(['8000/http'])
    expect(r.stopAt).toBe('2026-12-17T14:00:00.000Z')
  })

  it('rents a pod on the first free 48 GB GPU, upscales, saves the copy, then deletes the pod', async () => {
    const rp = fakeRunPod({ busyGpus: ['NVIDIA L40S'] })
    const { svc, dir, src, progress } = await setup(rp.fetch, { engine: 'realesrgan' })
    const dest = path.join(dir, '4B_take2_4k.mp4')
    await svc.upscale(src, dest, '4B_take2.mp4', 'scene1')
    expect(await fs.readFile(dest, 'utf8')).toBe('4K VIDEO')
    expect(rp.calls).toContain('created on NVIDIA RTX 6000 Ada Generation')
    expect(rp.jobs.size).toBe(0)
    expect(progress.map((p) => p.text)).toContain('Renting a GPU on RunPod')
    expect(progress.some((p) => /^Setting up the GPU/.test(p.text))).toBe(true)
    expect(progress.some((p) => /Upscaling with Real-ESRGAN, 33%/.test(p.text))).toBe(true)
    await settle()
    expect(rp.calls).toContain('terminate autopod00001')
    expect(rp.pods[0].status).toBe('TERMINATED')
  })

  it("sends the shot's frame pictures ahead of the take, and does without them on an older server", async () => {
    const frames = { first: Buffer.from('FIRST'), last: Buffer.from('LAST') }
    const rp = fakeRunPod({ refs: true })
    const a = await setup(rp.fetch, { engine: 'seedvr2' })
    await a.svc.upscale(a.src, path.join(a.dir, 'out.mp4'), 'k', 'scene1', { frames })
    expect(rp.calls).toContain('job ref1 ref2')
    const old = fakeRunPod({})
    const b = await setup(old.fetch, { engine: 'seedvr2' })
    await b.svc.upscale(b.src, path.join(b.dir, 'out.mp4'), 'k', 'scene1', { frames })
    expect(old.calls).toContain('job - -')
    expect(await fs.readFile(path.join(b.dir, 'out.mp4'), 'utf8')).toBe('4K VIDEO')
  })

  it('reuses a rented pod that is already up instead of renting another, and deletes it when done', async () => {
    const rp = fakeRunPod({
      pods: [{ id: 'autopod77777', name: AUTO_POD_NAME, status: 'RUNNING', env: { UPSCALE4K_TOKEN: 'pw7' }, gpu: 'NVIDIA L40S', healthChecks: 5 }]
    })
    const { svc, dir, src } = await setup(rp.fetch, { engine: 'realesrgan' })
    await svc.upscale(src, path.join(dir, 'out.mp4'), 'k', 'scene1')
    expect(rp.calls.some((c) => c.startsWith('created'))).toBe(false)
    await settle()
    expect(rp.calls).toContain('terminate autopod77777') // a leftover rented pod is deleted too, so it stops billing
  })

  it('says so when no 48 GB GPU is free anywhere', async () => {
    const rp = fakeRunPod({ busyGpus: ['NVIDIA L40S', 'NVIDIA RTX 6000 Ada Generation', 'NVIDIA L40', 'NVIDIA RTX A6000', 'NVIDIA A40'] })
    const { svc, dir, src } = await setup(rp.fetch, { engine: 'seedvr2' })
    await expect(svc.upscale(src, path.join(dir, 'out.mp4'), 'k', 'scene1')).rejects.toThrow(/No 48 GB GPU is free/)
  })

  it('passes on a key without pod access, and failures from the worker', async () => {
    const rp = fakeRunPod({ key: 'other' })
    const { svc, dir, src } = await setup(rp.fetch, { engine: 'seedvr2' })
    await expect(svc.upscale(src, path.join(dir, 'out.mp4'), 'k', 'scene1')).rejects.toThrow(/pods:read/)
    const rp2 = fakeRunPod({ fail: true })
    const b = await setup(rp2.fetch, { engine: 'realesrgan' })
    await expect(b.svc.upscale(b.src, path.join(b.dir, 'out.mp4'), 'k', 'scene1')).rejects.toThrow(/CUDA out of memory/)
    expect(rp2.jobs.size).toBe(0)
    await settle()
    expect(rp2.pods[0].status).toBe('TERMINATED')
  })

  it('without a RunPod key, uses the saved pod or the Upscale4K app settings, and stores a new password encrypted', async () => {
    const rp = fakeRunPod({
      pods: [{ id: 'abcdefghij12', name: 'upscale4k', status: 'RUNNING', env: { UPSCALE4K_TOKEN: 's3cret' }, gpu: 'NVIDIA L40S', healthChecks: 5 }]
    })
    const { svc, dir, src, stored } = await setup(rp.fetch, { engine: 'realesrgan' }, { key: null, tray: { podId: 'abcdefghij12', token: 's3cret' } })
    expect(await svc.settings()).toMatchObject({ podId: 'abcdefghij12', hasToken: true, fromTrayApp: true, hasRunpodKey: false })
    await svc.upscale(src, path.join(dir, 'out.mp4'), 'k', 'scene1')
    expect(rp.calls.some((c) => c.includes('api.runpod.io'))).toBe(false)
    const view = await svc.update({ token: 'new', podId: 'https://abcdefghij12-8000.proxy.runpod.net', engine: 'seedvr2' })
    expect(stored()).toEqual({ podId: 'abcdefghij12', token: 'enc:new', engine: 'seedvr2' })
    expect(view).toMatchObject({ podId: 'abcdefghij12', hasToken: true, fromTrayApp: false, engine: 'seedvr2' })
    await expect(svc.upscale(src, path.join(dir, 'out2.mp4'), 'k', 'scene1')).rejects.toThrow(/server password/)
  })

  it('reads the tray app settings file only when it is set to RunPod', async () => {
    const appData = await fs.mkdtemp(path.join(os.tmpdir(), 'sf-appdata-'))
    await fs.mkdir(path.join(appData, 'Upscale4K'))
    const file = path.join(appData, 'Upscale4K', 'settings.json')
    await fs.writeFile(file, JSON.stringify({ provider: 'runpod', provider_instance_id: '55jcqtu8tl1cej', server_token: 'pw' }))
    expect(await readTrayAppSettings(appData)).toEqual({ podId: '55jcqtu8tl1cej', token: 'pw' })
    await fs.writeFile(file, JSON.stringify({ provider: 'manual', server_url: 'http://x', server_token: 'pw' }))
    expect(await readTrayAppSettings(appData)).toEqual({})
    expect(await readTrayAppSettings(undefined)).toEqual({})
  })

  describe('Topaz on fal.ai', () => {
    /** A tiny MP4 skeleton: moov > trak > tkhd (version 0) carrying the given size. */
    const fakeMp4 = (width: number, height: number): Buffer => {
      const box = (type: string, body: Buffer): Buffer => {
        const h = Buffer.alloc(8)
        h.writeUInt32BE(8 + body.length)
        h.write(type, 4, 'latin1')
        return Buffer.concat([h, body])
      }
      const tkhd = Buffer.alloc(84)
      tkhd.writeUInt32BE(width * 65536, 76)
      tkhd.writeUInt32BE(height * 65536, 80)
      return Buffer.concat([box('ftyp', Buffer.from('isom')), box('moov', box('trak', box('tkhd', tkhd))), box('mdat', Buffer.from('frames'))])
    }

    function fakeFal(opts: { fail?: string; key?: string } = {}) {
      const calls: { method: string; url: string; body?: unknown }[] = []
      const fetch: Fetch = async (url, init) => {
        const method = init?.method ?? 'GET'
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
        calls.push({ method, url, body })
        const auth = new Headers(init?.headers).get('authorization')
        if (url.startsWith('https://upload.example/')) return new Response(null, { status: 200 })
        if (url === 'https://cdn.example/out.mp4') return new Response(Buffer.from('TOPAZ 4K'))
        if (auth !== `Key ${opts.key ?? 'fal-key'}`) return json({ detail: 'Invalid key' }, 401)
        if (url.startsWith('https://rest.fal.ai/storage/upload/initiate'))
          return json({ upload_url: 'https://upload.example/put', file_url: 'https://cdn.example/in.mp4' })
        if (url === `https://queue.fal.run/${TOPAZ_ENDPOINT}`)
          return json({ request_id: 'req1', status_url: 'https://queue.fal.run/x/requests/req1/status', response_url: 'https://queue.fal.run/x/requests/req1' })
        if (url.startsWith('https://queue.fal.run/x/requests/req1/status')) {
          const n = calls.filter((c) => c.url.includes('/status')).length
          if (opts.fail) return json({ status: 'COMPLETED', error: opts.fail })
          return json(n < 2 ? { status: 'IN_QUEUE', queue_position: 0 } : n < 3 ? { status: 'IN_PROGRESS' } : { status: 'COMPLETED' })
        }
        if (url.endsWith('/cancel')) return json({ ok: true })
        if (url === 'https://queue.fal.run/x/requests/req1') return json({ video: { url: 'https://cdn.example/out.mp4' } })
        return json({ detail: 'not found' }, 404)
      }
      return { fetch, calls }
    }

    it('reads the clip size from the MP4 and picks the factor that fits 4K', () => {
      expect(mp4VideoSize(fakeMp4(1280, 720))).toEqual({ width: 1280, height: 720 })
      expect(mp4VideoSize(Buffer.from('not a video'))).toBeNull()
      expect(topazFactor({ width: 1280, height: 720 })).toBe(3)
      expect(topazFactor({ width: 1920, height: 1080 })).toBe(2)
      expect(topazFactor({ width: 1280, height: 768 })).toBe(2.812)
      expect(topazFactor({ width: 640, height: 360 })).toBe(4)
      expect(topazFactor(null)).toBe(3)
    })

    it('is the default: uploads the take, runs the chosen model, saves the 4K copy, and rents no GPU', async () => {
      const fal = fakeFal()
      const { svc, dir, src, progress } = await setup(fal.fetch, { topazModel: 'Starlight Precise 2.5' }, { falKey: ' fal-key\n', video: fakeMp4(1280, 720) })
      expect(await svc.settings()).toMatchObject({ engine: 'topaz', topazModel: 'Starlight Precise 2.5', hasFalKey: true })
      const dest = path.join(dir, '4B_take2_4k.mp4')
      await svc.upscale(src, dest, '4B_take2.mp4', 'scene1')
      expect(await fs.readFile(dest, 'utf8')).toBe('TOPAZ 4K')
      const submit = fal.calls.find((c) => c.url.endsWith(TOPAZ_ENDPOINT))
      expect(submit?.body).toEqual({ video_url: 'https://cdn.example/in.mp4', model: 'Starlight Precise 2.5', upscale_factor: 3, H264_output: true })
      expect(fal.calls.some((c) => c.url.includes('runpod'))).toBe(false)
      expect(progress.map((p) => p.text)).toEqual(
        expect.arrayContaining(['Waiting at Topaz (position 1)', 'Upscaling with Topaz (Starlight Precise 2.5)', 'Downloading the 4K copy', ''])
      )
      expect(svc.isRunning('4B_take2.mp4')).toBe(false)
    })

    it('asks for the fal.ai key, passes on refusals and failures, and cancels a failed job', async () => {
      const a = await setup(fakeFal().fetch, {})
      await expect(a.svc.upscale(a.src, path.join(a.dir, 'o.mp4'), 'k', 's')).rejects.toThrow(/fal.ai API key in Video settings/)
      const b = await setup(fakeFal({ key: 'other' }).fetch, {}, { falKey: 'fal-key' })
      await expect(b.svc.upscale(b.src, path.join(b.dir, 'o.mp4'), 'k', 's')).rejects.toThrow(/API key was refused/)
      const fal = fakeFal({ fail: 'Video too long' })
      const c = await setup(fal.fetch, {}, { falKey: 'fal-key' })
      await expect(c.svc.upscale(c.src, path.join(c.dir, 'o.mp4'), 'k', 's')).rejects.toThrow(/Video too long/)
      expect(fal.calls.some((x) => x.method === 'PUT' && x.url.endsWith('/cancel'))).toBe(true)
    })

    it('keeps only known Topaz models', async () => {
      const { svc, stored } = await setup(fakeFal().fetch, {})
      await svc.update({ topazModel: 'Starlight Fast 2', engine: 'topaz' })
      await svc.update({ topazModel: 'Made up' })
      expect(stored()).toMatchObject({ topazModel: 'Starlight Fast 2', engine: 'topaz' })
      await expect((await setup(fakeFal().fetch, {})).svc.settings()).resolves.toMatchObject({ topazModel: 'Starlight Precise 2.5' })
    })
  })
})
