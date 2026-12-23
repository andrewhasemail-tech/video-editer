/**
 * "Upscale to 4K" for takes. The default engine is Topaz on fal.ai (see upscaleTopaz below): the take
 * goes to fal's storage, Topaz makes the 3840×2160 copy, and it is paid per second of output with
 * the fal.ai key from Video settings. No GPU to rent.
 *
 * The other engines send a take to the user's Upscale4K GPU worker (workers/upscale-pod)
 * on a RunPod pod, and saves the 4K copy next to it as <take>_4k.mp4.
 *
 * The pod is started through RunPod's REST API with the RunPod key from Video settings, and the
 * worker is reached at https://<pod id>-8000.proxy.runpod.net with its server password. When the
 * last upscale Video Generating App started is done, the pod is stopped again if Video Generating App started it and
 * the worker has nothing else queued (the worker also stops itself after 30 idle minutes).
 *
 * Pod id and password come from Video Generating App's own settings, or else from the Upscale4K tray app's
 * settings on the same computer (%APPDATA%\Upscale4K\settings.json), so setting up one sets up both.
 */

import { randomBytes } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { UpscaleEngine, UpscaleProgress, UpscaleSettingsView } from '../shared/types'
import { FAL_QUEUE, falUpload } from './video/services'

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>

/** RunPod's pod API (the one Upscale4K.exe uses too); rest.runpod.io no longer exists. */
export const RUNPOD_PODS = 'https://api.runpod.io/v2/pods'
/** RunPod's older GraphQL API, used when the pod API refuses a key it takes. */
export const RUNPOD_GRAPHQL = 'https://api.runpod.io/graphql'
export const UPSCALE_ENGINES: readonly UpscaleEngine[] = ['topaz', 'seedvr2', 'realesrgan']

/** Topaz video upscaling on fal.ai: https://fal.ai/models/fal-ai/topaz/upscale/video */
export const TOPAZ_ENDPOINT = 'fal-ai/topaz/upscale/video'
/** Topaz's current models on fal (the ones Topaz has deprecated are left out). */
export const TOPAZ_MODELS = [
  'Proteus',
  'Starlight Precise 2.5',
  'Starlight Fast 2',
  'Starlight HQ',
  'Starlight Sharp',
  'Starlight Mini',
  'Artemis HQ',
  'Artemis MQ',
  'Artemis LQ',
  'Gaia HQ',
  'Gaia CG',
  'Gaia 2',
  'Nyx',
  'Nyx Fast',
  'Nyx XL',
  'Nyx HF'
] as const
export const DEFAULT_TOPAZ_MODEL = 'Starlight Precise 2.5'
/** fal's price per second of output above 1080p (December 2026); Gaia 2 costs half, 60 fps double. */
export const TOPAZ_USD_PER_SECOND_4K = 0.08

/** Width and height of an MP4's first video track, from its track header; null if it can't be read. */
export function mp4VideoSize(buf: Buffer): { width: number; height: number } | null {
  const walk = (start: number, end: number, want: string[]): { start: number; end: number }[] => {
    const out: { start: number; end: number }[] = []
    let p = start
    while (p + 8 <= end) {
      let size = buf.readUInt32BE(p)
      const type = buf.toString('latin1', p + 4, p + 8)
      let header = 8
      if (size === 1 && p + 16 <= end) {
        size = Number(buf.readBigUInt64BE(p + 8))
        header = 16
      } else if (size === 0) size = end - p
      if (size < header || p + size > end) break
      if (want.includes(type)) out.push({ start: p + header, end: p + size })
      p += size
    }
    return out
  }
  for (const moov of walk(0, buf.length, ['moov']))
    for (const trak of walk(moov.start, moov.end, ['trak']))
      for (const tkhd of walk(trak.start, trak.end, ['tkhd'])) {
        const v = buf[tkhd.start]
        const at = tkhd.start + (v === 1 ? 88 : 76)
        if (at + 8 > tkhd.end) continue
        const width = buf.readUInt32BE(at) / 65536
        const height = buf.readUInt32BE(at + 4) / 65536
        if (width > 0 && height > 0) return { width: Math.round(width), height: Math.round(height) }
      }
  return null
}

/** How much Topaz should enlarge a clip so it comes out 2160 tall (fal takes 1 to 4). */
export function topazFactor(size: { width: number; height: number } | null): number {
  if (!size) return 3
  // Fit 3840×2160, so a clip that is not 16:9 never comes out larger than 4K either way.
  const f = Math.min(3840 / size.width, 2160 / size.height)
  return Math.min(4, Math.max(1, Math.floor(f * 1000 + 1e-9) / 1000))
}

/** Stored in settings.json under "upscale". The password is encrypted with safeStorage. */
export interface StoredUpscaleSettings {
  podId?: string
  token?: string
  engine?: UpscaleEngine
  /** Redraw small faces (workers/face-refine-pod) before upscaling. */
  fixFaces?: boolean
  /** Topaz's model on fal.ai. */
  topazModel?: string
}

export interface UpscaleDeps {
  fetch: Fetch
  encrypt(text: string): string
  decrypt(blob: string): string
  readSettings(): Promise<StoredUpscaleSettings>
  writeSettings(s: StoredUpscaleSettings): Promise<void>
  /** The RunPod API key from Video settings, decrypted; null when there is none. */
  runpodKey(): Promise<string | null>
  /** The fal.ai API key from Video settings, decrypted; null when there is none (Topaz needs it). */
  falKey?(): Promise<string | null>
  /** Pod id and password from the Upscale4K tray app's settings, if it is set up on this computer. */
  trayAppSettings(): Promise<{ podId?: string; token?: string }>
  progress(p: UpscaleProgress): void
  tempFile(ext: string): string
  /** Time between status checks, in ms (tests use 0). */
  pollMs?: number
  /** How long to wait for a stopped pod to come up, in ms. */
  startTimeoutMs?: number
  /** How long the pod may sit idle after the last upscale before Video Generating App stops it, in ms. */
  idleStopMs?: number
}

/** The file the 4K copy of a take is saved as, next to it: 4B_take2.mp4 -> 4B_take2_4k.mp4. */
export function upscaledName(file: string): string {
  return file.replace(/\.mp4$/i, '') + '_4k.mp4'
}

export function cleanPodId(id: string): string {
  const m = /([a-z0-9]{10,20})(?:-\d+\.proxy\.runpod\.net)?\/?$/i.exec(id.trim())
  return m ? m[1].toLowerCase() : id.trim()
}

const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('Cancelled'))
    const t = setTimeout(resolve, ms)
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(t)
        reject(new Error('Cancelled'))
      },
      { once: true }
    )
  })

async function failure(res: Response, what: string): Promise<Error> {
  let detail = ''
  try {
    const text = await res.text()
    try {
      const j = JSON.parse(text) as { detail?: unknown; error?: unknown; message?: unknown }
      const d = j.detail ?? j.error ?? j.message
      detail = typeof d === 'string' ? d : JSON.stringify(d)
    } catch {
      detail = text
    }
  } catch {
    /* no body */
  }
  if (res.status === 401 || res.status === 403)
    return new Error(
      what === 'RunPod'
        ? `RunPod refused the API key (${res.status}${detail ? `: ${detail.slice(0, 200)}` : ''}). In Video settings, use a RunPod key with Read / Write access.`
        : what.includes('fal.ai')
          ? `fal.ai refused the API key (${res.status}${detail ? `: ${detail.slice(0, 200)}` : ''}). Check the fal.ai key in Video settings.`
          : `${what}: the server password was not accepted`
    )
  if (res.status === 402 && what.includes('fal.ai'))
    return new Error(
      `fal.ai says the account can't pay for this upscale${detail ? ` ("${detail.slice(0, 200)}")` : ''}. Check the balance on fal.ai's billing page.`
    )
  return new Error(`${what} answered ${res.status}${detail ? `: ${detail.slice(0, 300)}` : ''}`)
}

interface Conn {
  /** A pod Video Generating App rented for this and deletes when done. */
  auto?: boolean
  podId: string
  token: string
  key: string | null
  base: string
}

interface RunPodPod {
  id: string
  name?: string
  status?: string
  desiredStatus?: string
  env?: Record<string, string>
  createdAt?: string
}

/** The pod list, whether RunPod sends a bare array or wraps it. */
function podList(j: unknown): RunPodPod[] {
  const arr = Array.isArray(j)
    ? j
    : ((j as { data?: unknown; pods?: unknown; items?: unknown })?.data ?? (j as { pods?: unknown })?.pods ?? (j as { items?: unknown })?.items)
  if (!Array.isArray(arr)) return []
  return arr
    .filter((p): p is RunPodPod => !!p && typeof p === 'object' && typeof (p as RunPodPod).id === 'string')
    .map((p) => ({ ...p, status: p.status ?? p.desiredStatus, env: normalEnv(p.env) }))
}

/** env as an object, or the older [{key, value}] / ["K=V"] forms. */
function normalEnv(env: unknown): Record<string, string> | undefined {
  if (!env) return undefined
  if (Array.isArray(env)) {
    const out: Record<string, string> = {}
    for (const e of env) {
      if (typeof e === 'string' && e.includes('=')) out[e.slice(0, e.indexOf('='))] = e.slice(e.indexOf('=') + 1)
      else if (e && typeof e === 'object' && 'key' in e) out[String((e as { key: unknown }).key)] = String((e as { value?: unknown }).value ?? '')
    }
    return out
  }
  return typeof env === 'object' ? (env as Record<string, string>) : undefined
}

const workerUrl = (podId: string): string => `https://${podId}-8000.proxy.runpod.net`

/** Name of the pods Video Generating App rents for upscaling and deletes again afterwards. */
export const AUTO_POD_NAME = 'upscale4k-auto'
/** 48 GB cards SeedVR2 fits on at 4K, best first. RunPod's own GPU type ids. */
export const AUTO_POD_GPUS = ['NVIDIA L40S', 'NVIDIA RTX 6000 Ada Generation', 'NVIDIA L40', 'NVIDIA RTX A6000', 'NVIDIA A40']
/** Branch of the repo whose workers/upscale-pod a rented pod runs. */
export const WORKER_BRANCH = 'claude/project-thread-rezg6h'
const START_SH = `https://raw.githubusercontent.com/andrewhasemail-tech/video-editer/${WORKER_BRANCH}/workers/upscale-pod/start.sh`

/** The request that rents a pod for the upscale worker (POST /v2/pods). */
export function autoPodRequest(gpuId: string, token: string, now = Date.now()): Record<string, unknown> {
  return {
    name: AUTO_POD_NAME,
    image: 'python:3.12-slim-bookworm',
    gpu: { id: gpuId, count: 1 },
    cloud: 'SECURE',
    disk: 80,
    ports: ['8000/http'],
    env: {
      UPSCALE4K_TOKEN: token,
      UPSCALE4K_BRANCH: WORKER_BRANCH,
      UPSCALE4K_ROOT: '/root/upscale4k',
      UPSCALE4K_IDLE_ACTION: 'terminate',
      UPSCALE4K_IDLE_STOP_MINUTES: '20'
    },
    cmd: ['bash', '-c', `python3 -c "import urllib.request as u; open('/start.sh','wb').write(u.urlopen('${START_SH}').read())" && bash /start.sh`],
    // A safety net: even if everything else fails, RunPod stops it after 4 hours (a stopped pod without a volume costs nothing).
    stopAt: new Date(now + 4 * 3600_000).toISOString()
  }
}

interface WorkerJob {
  id: string
  state: 'uploading' | 'queued' | 'processing' | 'done' | 'failed'
  progress?: number
  stage?: string
  error?: string | null
}

export class UpscaleService {
  private running = new Map<string, AbortController>()
  /** Pods this app started and has not stopped yet. */
  private startedPods = new Set<string>()
  private stopTimer: ReturnType<typeof setTimeout> | null = null

  constructor(private deps: UpscaleDeps) {}

  private async resolved(): Promise<{ podId: string; token: string; fromTray: boolean; engine: UpscaleEngine; fixFaces: boolean; topazModel: string }> {
    const s = await this.deps.readSettings()
    const tray = s.podId && s.token ? {} : await this.deps.trayAppSettings().catch(() => ({}) as { podId?: string; token?: string })
    const podId = s.podId || tray.podId || ''
    const token = s.token ? this.deps.decrypt(s.token) : tray.token || ''
    const topazModel = s.topazModel && (TOPAZ_MODELS as readonly string[]).includes(s.topazModel) ? s.topazModel : DEFAULT_TOPAZ_MODEL
    return { podId, token, fromTray: !s.podId && !!tray.podId, engine: s.engine ?? 'topaz', fixFaces: !!s.fixFaces, topazModel }
  }

  async settings(): Promise<UpscaleSettingsView> {
    const r = await this.resolved()
    return {
      podId: r.podId,
      hasToken: !!r.token,
      fromTrayApp: r.fromTray,
      engine: r.engine,
      fixFaces: r.fixFaces,
      hasRunpodKey: !!(await this.deps.runpodKey()),
      topazModel: r.topazModel,
      hasFalKey: !!(await this.deps.falKey?.())
    }
  }

  async update(patch: {
    podId?: string
    token?: string | null
    engine?: UpscaleEngine
    fixFaces?: boolean
    topazModel?: string
  }): Promise<UpscaleSettingsView> {
    const s = { ...(await this.deps.readSettings()) }
    if (typeof patch.podId === 'string') {
      const id = cleanPodId(patch.podId)
      if (id) s.podId = id
      else delete s.podId
    }
    if (patch.token !== undefined) {
      if (patch.token && patch.token.trim()) s.token = this.deps.encrypt(patch.token.trim())
      else delete s.token
    }
    if (patch.engine && UPSCALE_ENGINES.includes(patch.engine)) s.engine = patch.engine
    if (typeof patch.fixFaces === 'boolean') s.fixFaces = patch.fixFaces
    if (patch.topazModel && (TOPAZ_MODELS as readonly string[]).includes(patch.topazModel)) s.topazModel = patch.topazModel
    await this.deps.writeSettings(s)
    return this.settings()
  }

  isRunning(key: string): boolean {
    return this.running.has(key)
  }

  cancel(key?: string): void {
    for (const [k, c] of this.running) if (!key || k === key) c.abort()
  }

  private async conn(): Promise<Conn> {
    const r = await this.resolved()
    if (!r.podId || !r.token) throw new Error('Set up 4K upscaling first: add the RunPod pod id and server password')
    return { podId: r.podId, token: r.token, key: await this.deps.runpodKey(), base: workerUrl(r.podId) }
  }

  /** Passwords of the pods this app rented, by pod id. */
  private autoTokens = new Map<string, string>()
  private autoConns = new Map<string, Conn>()

  /**
   * Finds or rents the upscale server. With a RunPod key: an upscale4k-auto pod that is already
   * up, or else a fresh pod on the first free 48 GB GPU (AUTO_POD_GPUS), deleted again when the
   * upscales are done. A stopped pod can only restart on its own machine, whose GPU is often taken,
   * so nothing is kept between sessions. Without a RunPod key, the saved pod (or Upscale4K's) is used.
   */
  async locate(status: (t: string) => void = () => undefined, signal?: AbortSignal): Promise<Conn> {
    const key = await this.deps.runpodKey()
    if (!key) return this.conn()
    const pods = await this.listPods(key, signal)
    const up = pods.find((p) => p.name === AUTO_POD_NAME && ['RUNNING', 'STARTING', 'PROVISIONING'].includes(String(p.status ?? '').toUpperCase()))
    const upToken = up ? this.autoTokens.get(up.id) || up.env?.UPSCALE4K_TOKEN : undefined
    if (up && upToken) return this.remember({ auto: true, podId: up.id, token: upToken, key, base: workerUrl(up.id) })
    status('Renting a GPU on RunPod')
    const token = randomBytes(20).toString('hex')
    const tried: string[] = []
    for (const gpu of AUTO_POD_GPUS) {
      const res = await this.deps.fetch(RUNPOD_PODS, {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(autoPodRequest(gpu, token)),
        signal
      })
      if (res.ok) {
        const pod = (await res.json()) as { id?: string }
        if (!pod.id) throw new Error('RunPod did not say which pod it made')
        this.autoTokens.set(pod.id, token)
        return this.remember({ auto: true, podId: pod.id, token, key, base: workerUrl(pod.id) })
      }
      const err = await failure(res, 'RunPod')
      if (res.status === 401 || res.status === 403) throw err
      tried.push(`${gpu.replace(/^NVIDIA /, '')}: ${err.message.replace(/^RunPod answered /, '').slice(0, 120)}`)
    }
    throw new Error(`No 48 GB GPU is free on RunPod right now. Try again in a few minutes.\n${tried.join('\n')}`)
  }

  private remember(c: Conn): Conn {
    if (c.auto) {
      this.autoConns.set(c.podId, c)
      this.startedPods.add(c.podId)
    }
    return c
  }

  private async health(c: Conn, signal?: AbortSignal): Promise<{ ok: boolean; queued?: number; busy?: boolean; gpu?: string } | null> {
    try {
      const res = await this.deps.fetch(`${c.base}/health`, { headers: { Authorization: `Bearer ${c.token}` }, signal })
      if (res.status === 401) throw await failure(res, 'The upscale server')
      if (!res.ok) return null
      return (await res.json()) as { ok: boolean; queued?: number; busy?: boolean; gpu?: string }
    } catch (e) {
      if (signal?.aborted) throw new Error('Cancelled')
      if (e instanceof Error && /password/.test(e.message)) throw e
      return null
    }
  }

  /** Which RunPod API answers this key: the pod API, or else GraphQL (some keys only work there). */
  private api: 'v2' | 'graphql' = 'v2'

  private async graphql(key: string, query: string, variables: Record<string, unknown> = {}, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const body = JSON.stringify({ query, variables })
    let res = await this.deps.fetch(RUNPOD_GRAPHQL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body,
      signal
    })
    if (res.status === 401 || res.status === 403) {
      // RunPod's GraphQL API documents the key as an api_key query parameter; some keys only work that way.
      res = await this.deps.fetch(`${RUNPOD_GRAPHQL}?api_key=${encodeURIComponent(key)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
        signal
      })
    }
    if (!res.ok) throw await failure(res, 'RunPod')
    const j = (await res.json()) as { data?: Record<string, unknown>; errors?: { message?: string }[] }
    if (j.errors?.length)
      throw new Error(
        `RunPod: ${j.errors
          .map((e) => e.message)
          .join('; ')
          .slice(0, 400)}`
      )
    return j.data ?? {}
  }

  private async listPods(key: string, signal?: AbortSignal): Promise<RunPodPod[]> {
    if (this.api === 'v2') {
      const res = await this.deps.fetch(RUNPOD_PODS, { headers: { Authorization: `Bearer ${key}` }, signal })
      if (res.ok) return podList(await res.json())
      if (![401, 403, 404].includes(res.status)) throw await failure(res, 'RunPod')
      const v2Error = await failure(res, 'RunPod')
      try {
        const pods = await this.graphqlPods(key, signal)
        this.api = 'graphql'
        return pods
      } catch (e) {
        if (signal?.aborted) throw e
        throw v2Error.message.length ? new Error(`${v2Error.message} (also tried RunPod's GraphQL API: ${e instanceof Error ? e.message : e})`) : e
      }
    }
    return this.graphqlPods(key, signal)
  }

  private async graphqlPods(key: string, signal?: AbortSignal): Promise<RunPodPod[]> {
    type GqlPod = { id: string; name?: string; desiredStatus?: string; env?: unknown }
    let d: Record<string, unknown>
    try {
      d = await this.graphql(key, 'query { myself { pods { id name desiredStatus env } } }', {}, signal)
    } catch (e) {
      if (!/env/i.test(String(e))) throw e
      d = await this.graphql(key, 'query { myself { pods { id name desiredStatus } } }', {}, signal)
    }
    const me = d.myself as { pods?: GqlPod[] } | null
    if (!me) throw new Error('RunPod did not accept the API key')
    return podList(me.pods ?? [])
  }

  private async podStatus(c: Conn): Promise<string> {
    const pods = await this.listPods(c.key!)
    const p = pods.find((x) => x.id === c.podId)
    if (!p) throw new Error(`RunPod has no pod ${c.podId}. Check the pod id in the 4K upscale settings.`)
    return String(p.status ?? 'unknown').toUpperCase()
  }

  private async podAction(c: Conn, action: 'start' | 'stop' | 'terminate'): Promise<void> {
    const noGpu = (err: Error): Error =>
      action === 'start' && /not enough free GPUs|no.*GPU/i.test(err.message)
        ? new Error('RunPod has no free GPU on the machine this pod lives on right now. Try again later, or make a new pod where GPUs are free.')
        : err
    if (this.api === 'graphql') {
      try {
        if (action === 'start')
          await this.graphql(c.key!, 'mutation($id: String!) { podResume(input: { podId: $id, gpuCount: 1 }) { id desiredStatus } }', { id: c.podId })
        else if (action === 'stop')
          await this.graphql(c.key!, 'mutation($id: String!) { podStop(input: { podId: $id }) { id desiredStatus } }', { id: c.podId })
        else await this.graphql(c.key!, 'mutation($id: String!) { podTerminate(input: { podId: $id }) }', { id: c.podId })
      } catch (e) {
        throw noGpu(e instanceof Error ? e : new Error(String(e)))
      }
      return
    }
    const res = await this.deps.fetch(`${RUNPOD_PODS}/${c.podId}/action`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${c.key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action })
    })
    if (!res.ok) throw noGpu(await failure(res, 'RunPod'))
  }

  /** Makes sure the worker answers, starting the pod first when it is stopped. */
  private async ensureUp(c: Conn, status: (t: string) => void, signal: AbortSignal): Promise<void> {
    if (await this.health(c, signal)) return
    if (c.auto) return this.waitUp(c, status, signal, 'Setting up the GPU (the first few minutes install the upscaler and download its models)')
    if (!c.key) throw new Error('The upscale server is not running. Add your RunPod API key in Video settings so Video Generating App can start it.')
    const st = await this.podStatus(c)
    if (!['RUNNING', 'STARTING', 'PROVISIONING'].includes(st)) {
      status('Starting the GPU')
      await this.podAction(c, 'start')
      this.startedPods.add(c.podId)
    }
    return this.waitUp(c, status, signal, 'Starting the GPU')
  }

  private async waitUp(c: Conn, status: (t: string) => void, signal: AbortSignal, label: string): Promise<void> {
    const deadline = Date.now() + (this.deps.startTimeoutMs ?? 25 * 60_000)
    const t0 = Date.now()
    let checks = 0
    while (Date.now() < deadline) {
      await sleep(this.deps.pollMs ?? 5000, signal)
      if (await this.health(c, signal)) return
      const mins = Math.floor((Date.now() - t0) / 60_000)
      status(`${label}, ${mins ? `${mins} min` : `${Math.round((Date.now() - t0) / 1000)} s`}`)
      if (c.auto && c.key && ++checks % 12 === 0) {
        const st = await this.podStatus(c).catch(() => 'UNKNOWN')
        if (['EXITED', 'TERMINATED', 'ERROR'].includes(st)) throw new Error(`The rented GPU stopped while setting up (${st.toLowerCase()}). Try again.`)
      }
    }
    throw new Error('The GPU did not come up in time. Check the pod on runpod.io.')
  }

  /** Upscales `src` and saves the 4K copy as `dest`. `key` names the job for progress and cancel. */
  /**
   * `opts.frames` are the shot's first and last frame pictures: the server takes fine detail from them (see
   * workers/upscale-pod/anchor.py). A server from before that feature answers 404 and the take is upscaled without them.
   */
  async upscale(
    src: string,
    dest: string,
    key: string,
    sceneId: string,
    opts: { engine?: UpscaleEngine; frames?: { first?: Buffer; last?: Buffer } } = {}
  ): Promise<string> {
    if (this.running.has(key)) throw new Error('This take is already being upscaled')
    const ctrl = new AbortController()
    const signal = ctrl.signal
    this.running.set(key, ctrl)
    if (this.stopTimer) clearTimeout(this.stopTimer)
    this.stopTimer = null
    const status = (text: string, fraction?: number): void => this.deps.progress({ sceneId, key, text, fraction })
    const settings = await this.resolved().catch((e) => {
      this.running.delete(key)
      throw e
    })
    if ((opts.engine ?? settings.engine) === 'topaz') {
      try {
        return await this.upscaleTopaz(src, dest, settings.topazModel, status, signal)
      } catch (e) {
        if (signal.aborted) throw new Error('Cancelled')
        throw e
      } finally {
        this.running.delete(key)
        status('')
      }
    }
    let c: Conn | null = null
    let jobId: string | null = null
    try {
      status('Locating the upscale server')
      c = await this.locate(status, signal)
      const engine = opts.engine ?? settings.engine
      status('Checking the GPU')
      await this.ensureUp(c, status, signal)
      const data = await fs.readFile(src)
      const q = new URLSearchParams({ filename: path.basename(src), engine, preset: 'live-action', target: '4k', fmt: 'mp4-hevc' })
      for (const which of ['first', 'last'] as const) {
        const picture = opts.frames?.[which]
        if (!picture) continue
        status(`Sending the ${which} frame picture`)
        const r = await this.deps
          .fetch(`${c.base}/refs`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${c.token}`, 'Content-Type': 'application/octet-stream' },
            body: new Uint8Array(picture),
            signal
          })
          .catch((e) => {
            if (signal.aborted) throw e
            return null
          })
        const id = r && r.ok ? ((await r.json().catch(() => ({}))) as { id?: string }).id : undefined
        if (id) q.set(`ref_${which}`, id)
      }
      status('Sending the take', 0)
      const res = await this.deps.fetch(`${c.base}/jobs?${q}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${c.token}`, 'Content-Type': 'application/octet-stream' },
        body: new Uint8Array(data),
        signal
      })
      if (!res.ok) throw await failure(res, 'The upscale server')
      jobId = ((await res.json()) as WorkerJob).id
      for (;;) {
        await sleep(this.deps.pollMs ?? 5000, signal)
        const r = await this.deps.fetch(`${c.base}/jobs/${jobId}`, { headers: { Authorization: `Bearer ${c.token}` }, signal })
        if (r.status === 404) throw new Error('The upscale server lost the job (it may have restarted). Try again.')
        if (!r.ok) {
          if (r.status >= 500) continue // the proxy hiccups now and then
          throw await failure(r, 'The upscale server')
        }
        const j = (await r.json()) as WorkerJob
        if (j.state === 'failed') throw new Error(`Upscaling failed: ${j.error ?? 'unknown error'}`)
        if (j.state === 'done') break
        const pct = Math.round((j.progress ?? 0) * 100)
        status(j.state === 'queued' ? 'Waiting for the GPU' : `${(j.stage || 'Upscaling').replace(/^./, (x) => x.toUpperCase())}, ${pct}%`, j.progress ?? 0)
      }
      status('Downloading the 4K copy', 1)
      const out = await this.deps.fetch(`${c.base}/jobs/${jobId}/result`, { headers: { Authorization: `Bearer ${c.token}` }, signal })
      if (!out.ok) throw await failure(out, 'The upscale server')
      const tmp = this.deps.tempFile('mp4')
      await fs.writeFile(tmp, Buffer.from(await out.arrayBuffer()))
      await fs.mkdir(path.dirname(dest), { recursive: true })
      try {
        await fs.rename(tmp, dest)
      } catch {
        await fs.copyFile(tmp, dest)
        await fs.rm(tmp, { force: true })
      }
      await this.deps.fetch(`${c.base}/jobs/${jobId}`, { method: 'DELETE', headers: { Authorization: `Bearer ${c.token}` } }).catch(() => undefined)
      jobId = null
      return dest
    } catch (e) {
      if (signal.aborted) throw new Error('Cancelled')
      throw e
    } finally {
      this.running.delete(key)
      if (c && jobId)
        await this.deps.fetch(`${c.base}/jobs/${jobId}`, { method: 'DELETE', headers: { Authorization: `Bearer ${c.token}` } }).catch(() => undefined)
      status('')
      if (c) this.scheduleStop(c)
    }
  }

  /**
   * Topaz on fal.ai: uploads the take to fal's storage, queues it, waits, and downloads the 4K copy.
   * The job is cancelled on fal if anything goes wrong before it finishes.
   */
  private async upscaleTopaz(
    src: string,
    dest: string,
    model: string,
    status: (text: string, fraction?: number) => void,
    signal: AbortSignal
  ): Promise<string> {
    const key = (await this.deps.falKey?.())?.replace(/\s+/g, '')
    if (!key) throw new Error('Add your fal.ai API key in Video settings first: Topaz runs on fal.ai')
    const data = await fs.readFile(src)
    const factor = topazFactor(mp4VideoSize(data))
    status('Sending the take to fal.ai', 0)
    const url = await falUpload(this.deps.fetch, key, { name: path.basename(src), mime: 'video/mp4', data }, signal)
    const auth = { Authorization: `Key ${key}` }
    status(`Sending to Topaz (${model})`, 0)
    const sub = await this.deps.fetch(`${FAL_QUEUE}/${TOPAZ_ENDPOINT}`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      // H.264 rather than fal's default H.265: many players, Video Generating App's own included, can't play 4K H.265 without a graphics card.
      body: JSON.stringify({ video_url: url, model, upscale_factor: factor, H264_output: true }),
      signal
    })
    if (!sub.ok) throw await failure(sub, 'Topaz on fal.ai')
    const q = (await sub.json()) as { request_id?: string; status_url?: string; response_url?: string; cancel_url?: string }
    if (!q.request_id || !q.status_url || !q.response_url) throw new Error('fal.ai did not accept the upscale')
    const statusUrl = q.status_url
    let done = false
    try {
      const deadline = Date.now() + 60 * 60_000
      for (;;) {
        await sleep(this.deps.pollMs ?? 4000, signal)
        const st = await this.deps.fetch(`${statusUrl}?logs=0`, { headers: auth, signal })
        if (!st.ok) {
          if (st.status >= 500) continue
          throw await failure(st, 'Topaz on fal.ai')
        }
        const s = (await st.json()) as { status?: string; queue_position?: number; error?: string }
        if (s.error) throw new Error(`Topaz could not upscale the take: ${String(s.error).slice(0, 400)}`)
        if (s.status === 'COMPLETED') break
        status(
          s.status === 'IN_QUEUE'
            ? `Waiting at Topaz${typeof s.queue_position === 'number' ? ` (position ${s.queue_position + 1})` : ''}`
            : `Upscaling with Topaz (${model})`
        )
        if (Date.now() > deadline) throw new Error('Topaz took over an hour; the upscale was cancelled')
      }
      done = true
    } finally {
      if (!done) void this.deps.fetch(q.cancel_url ?? `${statusUrl.replace(/\/status$/, '')}/cancel`, { method: 'PUT', headers: auth }).catch(() => undefined)
    }
    const res = await this.deps.fetch(q.response_url, { headers: auth, signal })
    if (!res.ok) throw await failure(res, 'Topaz on fal.ai')
    const out = (await res.json()) as { video?: { url?: string } }
    if (!out.video?.url || !/^https:\/\//.test(out.video.url)) throw new Error('Topaz returned no video')
    status('Downloading the 4K copy', 1)
    // The copy is already paid for, so try the download a few times.
    let video: Buffer | null = null
    let last: unknown = null
    for (let i = 0; i < 4 && !video; i++) {
      if (i) await sleep(2000 * 2 ** i, signal)
      try {
        const r = await this.deps.fetch(out.video.url, { signal })
        if (r.ok) video = Buffer.from(await r.arrayBuffer())
        else last = await failure(r, 'Downloading the 4K copy')
      } catch (e) {
        if (signal.aborted) throw e
        last = e
      }
    }
    if (!video) throw new Error(`${last instanceof Error ? last.message : String(last)} The finished copy is at ${out.video.url}`)
    await fs.mkdir(path.dirname(dest), { recursive: true })
    await fs.writeFile(dest, video)
    return dest
  }

  /** Waits a few minutes before stopping, so upscaling several takes in a row needs only one start. */
  private scheduleStop(c: Conn): void {
    if (this.running.size > 0 || !this.startedPods.has(c.podId)) return
    if (this.stopTimer) clearTimeout(this.stopTimer)
    this.stopTimer = setTimeout(
      () => {
        this.stopTimer = null
        void this.stopIfIdle(c).catch(() => undefined)
      },
      this.deps.idleStopMs ?? 5 * 60_000
    )
  }

  /** Stops any pod this app started and left running; for quitting the app. */
  async shutdown(): Promise<void> {
    if (this.stopTimer) clearTimeout(this.stopTimer)
    this.cancel()
    if (!this.startedPods.size) return
    for (const c of [...this.autoConns.values()]) await this.stopIfIdle(c).catch(() => undefined)
    const c = await this.conn().catch(() => null)
    if (c && this.startedPods.has(c.podId)) await this.stopIfIdle(c).catch(() => undefined)
  }

  /** Stops a pod this app started once nothing is left for it (another app's work included). */
  private async stopIfIdle(c: Conn): Promise<void> {
    if (this.running.size > 0 || !c.key || !this.startedPods.has(c.podId)) return
    const h = await this.health(c)
    if (h && (h.busy || (h.queued ?? 0) > 0)) return
    await this.podAction(c, c.auto ? 'terminate' : 'stop')
    this.startedPods.delete(c.podId)
    this.autoConns.delete(c.podId)
    this.autoTokens.delete(c.podId)
  }
}

/** Reads the Upscale4K tray app's settings file (Windows: %APPDATA%\Upscale4K\settings.json). */
export async function readTrayAppSettings(appData: string | undefined): Promise<{ podId?: string; token?: string }> {
  if (!appData) return {}
  try {
    const j = JSON.parse(await fs.readFile(path.join(appData, 'Upscale4K', 'settings.json'), 'utf8')) as Record<string, unknown>
    if (j.provider !== 'runpod') return {}
    const podId = typeof j.provider_instance_id === 'string' ? cleanPodId(j.provider_instance_id) : ''
    const token = typeof j.server_token === 'string' ? j.server_token.trim() : ''
    return { ...(podId ? { podId } : {}), ...(token ? { token } : {}) }
  } catch {
    return {}
  }
}
