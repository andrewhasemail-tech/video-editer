import { describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  AUTO_POD_NAME,
  UpscaleService,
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

async function setup(fetch: Fetch, settings: StoredUpscaleSettings, opts: { tray?: { podId?: string; token?: string }; key?: string | null } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sf-up-'))
  const src = path.join(dir, '4B_take2.mp4')
  await fs.writeFile(src, 'small video')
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
    const { svc, dir, src } = await setup(rp.fetch, {})
    await expect(svc.upscale(src, path.join(dir, 'out.mp4'), 'k', 'scene1')).rejects.toThrow(/No 48 GB GPU is free/)
  })

  it('passes on a key without pod access, and failures from the worker', async () => {
    const rp = fakeRunPod({ key: 'other' })
    const { svc, dir, src } = await setup(rp.fetch, {})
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
})
