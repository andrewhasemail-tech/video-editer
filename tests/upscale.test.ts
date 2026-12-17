import { describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { UpscaleService, cleanPodId, readTrayAppSettings, upscaledName, type Fetch, type StoredUpscaleSettings } from '../src/main/upscale'
import type { UpscaleProgress } from '../src/shared/types'

const json = (v: unknown, status = 200): Response => new Response(JSON.stringify(v), { status, headers: { 'Content-Type': 'application/json' } })
const POD = 'https://abcdefghij12-8000.proxy.runpod.net'

/** A fake RunPod REST API plus a fake Upscale4K worker on the pod. */
function fakePod(opts: { running?: boolean; fail?: boolean } = {}) {
  let running = !!opts.running
  let healthChecks = 0
  const calls: string[] = []
  const jobs = new Map<string, { polls: number; body: number }>()
  const fetch: Fetch = async (url, init) => {
    const method = init?.method ?? 'GET'
    calls.push(`${method} ${url.replace(/\?.*/, '')}`)
    const auth = new Headers(init?.headers).get('authorization')
    if (url === 'https://api.runpod.io/v2/pods') {
      if (auth !== 'Bearer rp-key') return json({ error: 'bad key' }, 401)
      return json([
        { id: 'zzzother0001', name: 'ltx-dev', status: 'RUNNING', env: {} },
        { id: 'abcdefghij12', name: 'upscale4k', status: running ? 'RUNNING' : 'EXITED', env: { UPSCALE4K_TOKEN: 's3cret' }, createdAt: '2026-12-17T08:00:00Z' }
      ])
    }
    if (url.startsWith('https://api.runpod.io/v2/pods/abcdefghij12')) {
      if (auth !== 'Bearer rp-key') return json({ error: 'bad key' }, 401)
      if (url.endsWith('/action')) {
        const action = JSON.parse(String(init?.body)).action
        calls.push(`action ${action}`)
        if (action === 'start') running = true
        if (action === 'stop') running = false
      }
      return json({ id: 'abcdefghij12', status: running ? 'RUNNING' : 'EXITED' })
    }
    if (!url.startsWith(POD)) return new Response('not found', { status: 404 })
    if (!running) return new Response('pod not running', { status: 502 })
    if (auth !== 'Bearer s3cret') return json({ detail: 'Wrong server password' }, 401)
    const u = new URL(url)
    if (u.pathname === '/health') {
      healthChecks++
      return healthChecks < 2 && !opts.running ? new Response('starting', { status: 502 }) : json({ ok: true, gpu: 'L40S', queued: 0, busy: false })
    }
    if (method === 'POST' && u.pathname === '/jobs') {
      expect(u.searchParams.get('target')).toBe('4k')
      expect(u.searchParams.get('engine')).toBe('realesrgan')
      jobs.set('j1', { polls: 0, body: (init?.body as Uint8Array).byteLength })
      return json({ id: 'j1', state: 'queued' })
    }
    const m = /^\/jobs\/(\w+)(\/result)?$/.exec(u.pathname)
    if (m) {
      const j = jobs.get(m[1])
      if (!j) return json({ detail: 'No such job' }, 404)
      if (method === 'DELETE') {
        jobs.delete(m[1])
        return json({ ok: true })
      }
      if (m[2]) return new Response(Buffer.from('4K VIDEO'), { status: 200 })
      j.polls++
      if (opts.fail) return json({ id: 'j1', state: 'failed', error: 'CUDA out of memory' })
      return json(
        j.polls < 3 ? { id: 'j1', state: 'processing', progress: j.polls / 3, stage: 'upscaling with Real-ESRGAN' } : { id: 'j1', state: 'done', progress: 1 }
      )
    }
    return new Response('not found', { status: 404 })
  }
  return { fetch, calls, jobs, isRunning: () => running }
}

async function setup(fetch: Fetch, settings: StoredUpscaleSettings, tray: { podId?: string; token?: string } = {}) {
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
    runpodKey: async () => 'rp-key',
    trayAppSettings: async () => tray,
    progress: (p) => progress.push(p),
    tempFile: (ext) => path.join(dir, `tmp${n++}.${ext}`),
    pollMs: 0,
    idleStopMs: 0
  })
  return { svc, dir, src, progress, stored: () => stored }
}

describe('4K upscale', () => {
  it('names the 4K copy after the take, and cleans pod ids', () => {
    expect(upscaledName('4B_take2.mp4')).toBe('4B_take2_4k.mp4')
    expect(cleanPodId(' https://55jcqtu8tl1cej-8000.proxy.runpod.net/ ')).toBe('55jcqtu8tl1cej')
    expect(cleanPodId('55JCQTU8TL1CEJ')).toBe('55jcqtu8tl1cej')
  })

  it('starts a stopped pod, upscales, saves the copy, and stops the pod it started', async () => {
    const pod = fakePod()
    const { svc, dir, src, progress } = await setup(pod.fetch, { podId: 'abcdefghij12', token: 'enc:s3cret', engine: 'realesrgan' })
    const dest = path.join(dir, '4B_take2_4k.mp4')
    await svc.upscale(src, dest, '4B_take2.mp4', 'scene1')
    expect(await fs.readFile(dest, 'utf8')).toBe('4K VIDEO')
    expect(pod.calls).toContain('action start')
    expect(pod.jobs.size).toBe(0) // the job was deleted on the worker
    expect(progress.some((p) => /Upscaling with Real-ESRGAN, 33%/.test(p.text))).toBe(true)
    expect(progress.at(-1)?.text).toBe('')
    await new Promise((r) => setTimeout(r, 20))
    expect(pod.calls).toContain('action stop')
    expect(pod.isRunning()).toBe(false)
  })

  it('leaves a pod running that it did not start', async () => {
    const pod = fakePod({ running: true })
    const { svc, dir, src } = await setup(pod.fetch, { podId: 'abcdefghij12', token: 'enc:s3cret', engine: 'realesrgan' })
    await svc.upscale(src, path.join(dir, 'out.mp4'), 'k', 'scene1')
    await new Promise((r) => setTimeout(r, 20))
    expect(pod.calls.some((c) => c.startsWith('action'))).toBe(false)
  })

  it('uses the Upscale4K app settings when Storyframe has none, and reports failures', async () => {
    const pod = fakePod({ running: true, fail: true })
    const { svc, dir, src } = await setup(pod.fetch, { engine: 'realesrgan' }, { podId: 'abcdefghij12', token: 's3cret' })
    expect(await svc.settings()).toMatchObject({ podId: 'abcdefghij12', hasToken: true, fromTrayApp: true })
    await expect(svc.upscale(src, path.join(dir, 'out.mp4'), 'k', 'scene1')).rejects.toThrow(/CUDA out of memory/)
    expect(pod.jobs.size).toBe(0)
  })

  it('says when the password is wrong, and stores a new one encrypted', async () => {
    const pod = fakePod({ running: true })
    const { svc, dir, src, stored } = await setup(pod.fetch, { podId: 'abcdefghij12', token: 'enc:nope' })
    await expect(svc.upscale(src, path.join(dir, 'out.mp4'), 'k', 'scene1')).rejects.toThrow(/server password/)
    const view = await svc.update({ token: 'new', podId: 'https://abcdefghij12-8000.proxy.runpod.net', engine: 'seedvr2' })
    expect(stored()).toEqual({ podId: 'abcdefghij12', token: 'enc:new', engine: 'seedvr2' })
    expect(view).toMatchObject({ podId: 'abcdefghij12', hasToken: true, fromTrayApp: false, engine: 'seedvr2' })
  })

  it('finds a recreated pod and its password through the RunPod API, and remembers the new id', async () => {
    const pod = fakePod({ running: true })
    const { svc, dir, src, stored, progress } = await setup(pod.fetch, { podId: 'oldpoddeleted1', engine: 'realesrgan' })
    await svc.upscale(src, path.join(dir, 'out.mp4'), 'k', 'scene1')
    expect(progress[0].text).toBe('Locating the upscale server')
    expect(stored().podId).toBe('abcdefghij12')
    expect(stored().token).toBeUndefined() // the password stays on the pod
  })

  it("falls back to RunPod's GraphQL API when the pod API refuses the key", async () => {
    const base = fakePod()
    let running = false
    const actions: string[] = []
    const fetch: Fetch = async (url, init) => {
      if (url.startsWith('https://api.runpod.io/v2/pods')) return json({ title: 'Unauthorized', detail: 'Subject token is invalid or expired' }, 401)
      if (url === 'https://api.runpod.io/graphql') return json({}, 401) // only ?api_key= works for this key
      if (url === 'https://api.runpod.io/graphql?api_key=rp-key') {
        const { query, variables } = JSON.parse(String(init?.body)) as { query: string; variables: { id?: string } }
        if (query.includes('podResume')) {
          actions.push(`resume ${variables.id}`)
          running = true
          await base.fetch('https://api.runpod.io/v2/pods/abcdefghij12/action', {
            method: 'POST',
            headers: { Authorization: 'Bearer rp-key' },
            body: JSON.stringify({ action: 'start' })
          })
          return json({ data: { podResume: { id: variables.id, desiredStatus: 'RUNNING' } } })
        }
        if (query.includes('podStop')) {
          actions.push(`stop ${variables.id}`)
          running = false
          return json({ data: { podStop: { id: variables.id, desiredStatus: 'EXITED' } } })
        }
        return json({
          data: {
            myself: { pods: [{ id: 'abcdefghij12', name: 'upscale4k', desiredStatus: running ? 'RUNNING' : 'EXITED', env: ['UPSCALE4K_TOKEN=s3cret'] }] }
          }
        })
      }
      return base.fetch(url, init)
    }
    const { svc, dir, src } = await setup(fetch, { engine: 'realesrgan' })
    await svc.upscale(src, path.join(dir, 'out.mp4'), 'k', 'scene1')
    await new Promise((r) => setTimeout(r, 20))
    expect(actions).toEqual(['resume abcdefghij12', 'stop abcdefghij12'])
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
