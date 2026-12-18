import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { FACE_POD_GPUS, FACE_POD_NAME, FaceRefineService, facePodRequest } from '../src/main/faceRefine'
import { RUNPOD_PODS } from '../src/main/upscale'

const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

/** A fake RunPod and face-refine worker; `calls` lists what was asked of them. */
function fake(opts: { busyGpus?: number; fail?: string } = {}) {
  const calls: string[] = []
  const uploads: string[] = []
  let job: { video: string; refs: string[]; prompt: string } | null = null
  let polls = 0
  let rentTries = 0
  const fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    const u = new URL(url)
    const method = init?.method ?? 'GET'
    calls.push(`${method} ${u.host.includes('proxy') ? u.pathname : url}`)
    if (url === RUNPOD_PODS && method === 'POST') {
      if (rentTries++ < (opts.busyGpus ?? 0)) return json({ error: 'no instances' }, 400)
      return json({ id: 'pod123abc456' })
    }
    if (url.startsWith(`${RUNPOD_PODS}/`)) return json({})
    expect(u.host).toBe('pod123abc456-8000.proxy.runpod.net')
    expect((init?.headers as Record<string, string>).Authorization).toMatch(/^Bearer [0-9a-f]{40}$/)
    if (u.pathname === '/health') return json({ ok: true, comfy: true, models: true })
    if (u.pathname === '/files') {
      uploads.push(u.searchParams.get('name')!)
      return json({ name: u.searchParams.get('name') })
    }
    if (u.pathname === '/jobs' && method === 'POST') {
      job = JSON.parse(String(init?.body))
      return json({ id: 'j1' })
    }
    if (u.pathname === '/jobs/j1')
      return json(opts.fail ? { state: 'failed', error: opts.fail } : polls++ < 2 ? { state: 'processing', stage: 'generating' } : { state: 'done' })
    if (u.pathname === '/jobs/j1/result') return new Response(new Uint8Array([1, 2, 3]))
    return json({ detail: 'not found' }, 404)
  }
  return { fetch, calls, uploads, job: () => job }
}

async function take(): Promise<{ src: string; dest: string }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sf-face-'))
  const src = path.join(dir, '4B take2.mp4')
  await fs.writeFile(src, 'clip')
  return { src, dest: path.join(dir, 'fixed.mp4') }
}

describe('face fix', () => {
  it('rents a pod that installs the worker from the branch and stops by itself', () => {
    const r = facePodRequest('NVIDIA L40S', 'tok', 0) as { name: string; env: Record<string, string>; cmd: string[]; stopAt: string; disk: number }
    expect(r.name).toBe(FACE_POD_NAME)
    expect(r.env.FACEREFINE_TOKEN).toBe('tok')
    expect(r.cmd[2]).toContain('/workers/face-refine-pod/start.sh')
    expect(r.stopAt).toBe(new Date(3 * 3600_000).toISOString())
    expect(r.disk).toBeGreaterThanOrEqual(100)
  })

  it('sends the take and photos, saves the fixed clip and deletes the pod', async () => {
    const f = fake({ busyGpus: 1 })
    const svc = new FaceRefineService({ fetch: f.fetch, runpodKey: async () => 'key', pollMs: 0 })
    const { src, dest } = await take()
    const seen: string[] = []
    await svc.refine({ src, dest, photos: [{ name: 'photo1.jpg', data: Buffer.from('p') }], prompt: 'She runs' }, 'k', (t) => seen.push(t))
    expect([...(await fs.readFile(dest))]).toEqual([1, 2, 3])
    expect(f.calls.filter((c) => c === `POST ${RUNPOD_PODS}`)).toHaveLength(2) // the first GPU type was taken
    expect(f.uploads[0]).toMatch(/^[0-9a-f]{8}_4B take2\.mp4$/)
    expect(f.job()).toMatchObject({ video: f.uploads[0], refs: [f.uploads[1]], prompt: 'She runs' })
    expect(seen).toContain('Fixing faces: Redrawing small faces')
    expect(f.calls.at(-1)).toBe(`POST ${RUNPOD_PODS}/pod123abc456/action`)
    expect(svc.isRunning('k')).toBe(false)
  })

  it('reports a failed job and still deletes the pod', async () => {
    const f = fake({ fail: 'No picture of the face to copy from' })
    const svc = new FaceRefineService({ fetch: f.fetch, runpodKey: async () => 'key', pollMs: 0 })
    await expect(svc.refine(await take(), 'k', () => undefined)).rejects.toThrow(/No picture of the face/)
    expect(f.calls.at(-1)).toBe(`POST ${RUNPOD_PODS}/pod123abc456/action`)
  })

  it('needs the RunPod key and rents nothing without it', async () => {
    const f = fake()
    const svc = new FaceRefineService({ fetch: f.fetch, runpodKey: async () => null })
    await expect(svc.refine(await take(), 'k', () => undefined)).rejects.toThrow(/RunPod API key/)
    expect(f.calls).toHaveLength(0)
    expect(FACE_POD_GPUS.length).toBeGreaterThan(2)
  })
})
