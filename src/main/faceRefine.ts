/**
 * "Fix faces" before a 4K upscale: sends a take to the face-refine worker (workers/face-refine-pod)
 * on a RunPod pod rented for it, and saves the corrected clip, same size and length.
 *
 * AI video draws small, distant faces as a smear. The worker redraws them from a clear picture of
 * the same person (a still of the clip's own clearest view of the face, or the shot's character
 * photos) and leaves large faces alone. Each fix rents a fresh pod on a 48 GB GPU, which installs
 * itself in a few minutes; the pod is deleted when the last fix is done, deletes itself after 20
 * idle minutes, and RunPod stops it after 3 hours whatever happens.
 */

import { randomBytes } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { RUNPOD_PODS, WORKER_BRANCH, type Fetch } from './upscale'

/** Name of the pods Video Generating App rents for fixing faces and deletes again afterwards. */
export const FACE_POD_NAME = 'facerefine-auto'
/** Cards MiniMax H3 fits on (48 GB or more), best first. RunPod's own GPU type ids. */
export const FACE_POD_GPUS = ['NVIDIA L40S', 'NVIDIA RTX 6000 Ada Generation', 'NVIDIA L40', 'NVIDIA A100 80GB PCIe', 'NVIDIA A100-SXM4-80GB']
const START_SH = `https://raw.githubusercontent.com/andrewhasemail-tech/video-editer/${WORKER_BRANCH}/workers/face-refine-pod/start.sh`

/** The request that rents a pod for the face-refine worker (POST /v2/pods). */
export function facePodRequest(gpuId: string, token: string, now = Date.now()): Record<string, unknown> {
  return {
    name: FACE_POD_NAME,
    image: 'python:3.12-slim-bookworm',
    gpu: { id: gpuId, count: 1 },
    cloud: 'SECURE',
    disk: 120,
    ports: ['8000/http'],
    env: {
      FACEREFINE_TOKEN: token,
      FACEREFINE_BRANCH: WORKER_BRANCH,
      FACEREFINE_ROOT: '/root/facerefine',
      FACEREFINE_IDLE_MINUTES: '20'
    },
    cmd: ['bash', '-c', `python3 -c "import urllib.request as u; open('/start.sh','wb').write(u.urlopen('${START_SH}').read())" && bash /start.sh`],
    stopAt: new Date(now + 3 * 3600_000).toISOString()
  }
}

export interface FaceRefineDeps {
  fetch: Fetch
  /** The RunPod API key from Video settings, decrypted; null when there is none. */
  runpodKey(): Promise<string | null>
  /** Time between status checks, in ms (tests use 0). */
  pollMs?: number
  /** How long a fresh pod may take to install itself, in ms. */
  startTimeoutMs?: number
}

export interface FaceRefineJob {
  /** The take to fix. */
  src: string
  /** Where the fixed clip is saved. */
  dest: string
  /** Pictures of the person (at most 2 are sent); the clip's own clearest face comes first when it has one. */
  photos?: { name: string; data: Buffer }[]
  /** What the shot shows, in a sentence. */
  prompt?: string
}

interface Pod {
  id: string
  token: string
  key: string
  base: string
}

const sleep = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Error('Cancelled'))
    const t = setTimeout(resolve, ms)
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(t)
        reject(new Error('Cancelled'))
      },
      { once: true }
    )
  })

const clean = (name: string): string => path.basename(name).replace(/[^\w.\- ]/g, '_')

const STAGE: Record<string, string> = {
  queued: 'Waiting for the GPU',
  'waiting for models': 'Loading the face model',
  'finding the subject': 'Finding the face',
  generating: 'Redrawing small faces',
  'handing large faces back': 'Keeping large faces as they were',
  encoding: 'Saving the fixed clip'
}

export class FaceRefineService {
  private running = new Map<string, AbortController>()
  private pod: Pod | null = null
  private renting: Promise<Pod> | null = null

  constructor(private deps: FaceRefineDeps) {}

  isRunning(key: string): boolean {
    return this.running.has(key)
  }

  cancel(key?: string): void {
    for (const [k, c] of this.running) if (!key || k === key) c.abort()
  }

  private async rent(key: string, status: (t: string) => void): Promise<Pod> {
    status('Renting a GPU on RunPod for the face fix')
    const token = randomBytes(20).toString('hex')
    const tried: string[] = []
    for (const gpu of FACE_POD_GPUS) {
      const res = await this.deps.fetch(RUNPOD_PODS, {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(facePodRequest(gpu, token))
      })
      const text = await res.text()
      if (res.ok) {
        const id = (JSON.parse(text) as { id?: string }).id
        if (!id) throw new Error('RunPod did not say which pod it made')
        return { id, token, key, base: `https://${id}-8000.proxy.runpod.net` }
      }
      if (res.status === 401 || res.status === 403)
        throw new Error(`RunPod refused the API key (${res.status}). In Video settings, use a RunPod key with Read / Write access.`)
      tried.push(`${gpu.replace(/^NVIDIA /, '')}: ${res.status} ${text.slice(0, 120)}`)
    }
    throw new Error(`No 48 GB GPU is free on RunPod right now. Try again in a few minutes.\n${tried.join('\n')}`)
  }

  private async terminate(p: Pod): Promise<void> {
    for (let i = 0; i < 3; i++) {
      const res = await this.deps
        .fetch(`${RUNPOD_PODS}/${p.id}/action`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${p.key}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'terminate' })
        })
        .catch(() => null)
      if (res?.ok || res?.status === 404) return
    }
  }

  private async waitReady(p: Pod, status: (t: string) => void, signal: AbortSignal): Promise<void> {
    const t0 = Date.now()
    const deadline = t0 + (this.deps.startTimeoutMs ?? 40 * 60_000)
    while (Date.now() < deadline) {
      const res = await this.deps.fetch(`${p.base}/health`, { headers: { Authorization: `Bearer ${p.token}` }, signal }).catch(() => null)
      if (signal.aborted) throw new Error('Cancelled')
      if (res?.ok) {
        const h = (await res.json()) as { models?: boolean; comfy?: boolean }
        if (h.models && h.comfy) return
      }
      const mins = Math.floor((Date.now() - t0) / 60_000)
      status(`Setting up the face fix GPU (it downloads about 56 GB of models)${mins ? `, ${mins} min` : ''}`)
      await sleep(this.deps.pollMs ?? 10_000, signal)
    }
    throw new Error('The face fix GPU did not come up in time. Check the pod on runpod.io.')
  }

  /** Fixes the faces in job.src and saves the result as job.dest. `key` names the job for cancel. */
  async refine(job: FaceRefineJob, key: string, status: (text: string) => void): Promise<string> {
    if (this.running.has(key)) throw new Error('This take is already being fixed')
    const apiKey = await this.deps.runpodKey()
    if (!apiKey) throw new Error('Fixing faces needs your RunPod API key: add it in Video settings')
    const ctrl = new AbortController()
    const signal = ctrl.signal
    this.running.set(key, ctrl)
    try {
      if (!this.pod) {
        this.renting ??= this.rent(apiKey, status).finally(() => (this.renting = null))
        this.pod ??= await this.renting
      }
      const p = this.pod
      const auth = { Authorization: `Bearer ${p.token}` }
      await this.waitReady(p, status, signal)
      status('Sending the take to the face fix')
      const upload = async (name: string, data: Buffer): Promise<string> => {
        const res = await this.deps.fetch(`${p.base}/files?name=${encodeURIComponent(name)}`, {
          method: 'POST',
          headers: { ...auth, 'Content-Type': 'application/octet-stream' },
          body: new Uint8Array(data),
          signal
        })
        if (!res.ok) throw new Error(`The face fix server refused ${name} (${res.status})`)
        return name
      }
      // Jobs on one pod share its input folder, so each file carries the job's own prefix.
      const tag = randomBytes(4).toString('hex')
      const video = await upload(`${tag}_${clean(job.src)}`, await fs.readFile(job.src))
      const refs: string[] = []
      for (const ph of (job.photos ?? []).slice(0, 2)) refs.push(await upload(`${tag}_${clean(ph.name)}`, ph.data))
      const res = await this.deps.fetch(`${p.base}/jobs`, {
        method: 'POST',
        headers: { ...auth, 'Content-Type': 'application/json' },
        body: JSON.stringify({ video, refs, prompt: job.prompt ?? '', params: {} }),
        signal
      })
      if (!res.ok) throw new Error(`The face fix server did not take the job (${res.status}: ${(await res.text()).slice(0, 200)})`)
      const id = ((await res.json()) as { id: string }).id
      for (;;) {
        await sleep(this.deps.pollMs ?? 5000, signal)
        const r = await this.deps.fetch(`${p.base}/jobs/${id}`, { headers: auth, signal }).catch(() => null)
        if (signal.aborted) throw new Error('Cancelled')
        if (!r || r.status >= 500) continue // the proxy hiccups now and then
        if (r.status === 404) throw new Error('The face fix server lost the job (it may have restarted). Try again.')
        if (!r.ok) throw new Error(`The face fix server answered ${r.status}`)
        const j = (await r.json()) as { state: string; stage?: string; error?: string | null }
        if (j.state === 'failed') throw new Error(`Fixing faces failed: ${String(j.error ?? 'unknown error').slice(0, 400)}`)
        if (j.state === 'done') break
        status(`Fixing faces: ${STAGE[j.stage ?? ''] ?? j.stage ?? 'working'}`)
      }
      status('Downloading the fixed clip')
      const out = await this.deps.fetch(`${p.base}/jobs/${id}/result`, { headers: auth, signal })
      if (!out.ok) throw new Error(`The face fix server answered ${out.status}`)
      await fs.mkdir(path.dirname(job.dest), { recursive: true })
      await fs.writeFile(job.dest, Buffer.from(await out.arrayBuffer()))
      return job.dest
    } catch (e) {
      if (signal.aborted) throw new Error('Cancelled')
      throw e
    } finally {
      this.running.delete(key)
      // Nothing else waiting: the pod goes at once, since the next fix is rarely minutes away.
      if (this.running.size === 0 && this.pod) {
        const p = this.pod
        this.pod = null
        await this.terminate(p)
      }
    }
  }

  /** Deletes the pod if one is still rented; for quitting the app. */
  async shutdown(): Promise<void> {
    this.cancel()
    const p = this.pod ?? (this.renting ? await this.renting.catch(() => null) : null)
    this.pod = null
    if (p) await this.terminate(p)
  }
}
