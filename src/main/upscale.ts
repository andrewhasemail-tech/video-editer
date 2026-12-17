/**
 * "Upscale to 4K" for takes: sends a take to the user's Upscale4K GPU worker (workers/upscale-pod)
 * on a RunPod pod, and saves the 4K copy next to it as <take>_4k.mp4.
 *
 * The pod is started through RunPod's REST API with the RunPod key from Video settings, and the
 * worker is reached at https://<pod id>-8000.proxy.runpod.net with its server password. When the
 * last upscale Story Creator started is done, the pod is stopped again if Story Creator started it and
 * the worker has nothing else queued (the worker also stops itself after 30 idle minutes).
 *
 * Pod id and password come from Story Creator's own settings, or else from the Upscale4K tray app's
 * settings on the same computer (%APPDATA%\Upscale4K\settings.json), so setting up one sets up both.
 */

import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { UpscaleEngine, UpscaleProgress, UpscaleSettingsView } from '../shared/types'

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>

/** RunPod's pod API (the one Upscale4K.exe uses too); rest.runpod.io no longer exists. */
export const RUNPOD_PODS = 'https://api.runpod.io/v2/pods'
/** RunPod's older GraphQL API, used when the pod API refuses a key it takes. */
export const RUNPOD_GRAPHQL = 'https://api.runpod.io/graphql'
export const UPSCALE_ENGINES: readonly UpscaleEngine[] = ['seedvr2', 'realesrgan']

/** Stored in settings.json under "upscale". The password is encrypted with safeStorage. */
export interface StoredUpscaleSettings {
  podId?: string
  token?: string
  engine?: UpscaleEngine
}

export interface UpscaleDeps {
  fetch: Fetch
  encrypt(text: string): string
  decrypt(blob: string): string
  readSettings(): Promise<StoredUpscaleSettings>
  writeSettings(s: StoredUpscaleSettings): Promise<void>
  /** The RunPod API key from Video settings, decrypted; null when there is none. */
  runpodKey(): Promise<string | null>
  /** Pod id and password from the Upscale4K tray app's settings, if it is set up on this computer. */
  trayAppSettings(): Promise<{ podId?: string; token?: string }>
  progress(p: UpscaleProgress): void
  tempFile(ext: string): string
  /** Time between status checks, in ms (tests use 0). */
  pollMs?: number
  /** How long to wait for a stopped pod to come up, in ms. */
  startTimeoutMs?: number
  /** How long the pod may sit idle after the last upscale before Story Creator stops it, in ms. */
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
        : `${what}: the server password was not accepted`
    )
  return new Error(`${what} answered ${res.status}${detail ? `: ${detail.slice(0, 300)}` : ''}`)
}

interface Conn {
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

  private async resolved(): Promise<{ podId: string; token: string; fromTray: boolean; engine: UpscaleEngine }> {
    const s = await this.deps.readSettings()
    const tray = s.podId && s.token ? {} : await this.deps.trayAppSettings().catch(() => ({}) as { podId?: string; token?: string })
    const podId = s.podId || tray.podId || ''
    const token = s.token ? this.deps.decrypt(s.token) : tray.token || ''
    return { podId, token, fromTray: !s.podId && !!tray.podId, engine: s.engine ?? 'seedvr2' }
  }

  async settings(): Promise<UpscaleSettingsView> {
    const r = await this.resolved()
    return { podId: r.podId, hasToken: !!r.token, fromTrayApp: r.fromTray, engine: r.engine, hasRunpodKey: !!(await this.deps.runpodKey()) }
  }

  async update(patch: { podId?: string; token?: string | null; engine?: UpscaleEngine }): Promise<UpscaleSettingsView> {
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

  /**
   * Finds the upscale server through the RunPod API, so a pod that was recreated (new id) is still
   * found: the saved pod if it still exists, otherwise the account's pod that runs this worker (its
   * environment has UPSCALE4K_TOKEN, or it is named upscale4k). The password comes from settings,
   * or else from that pod's own UPSCALE4K_TOKEN. Without a RunPod key, it uses the saved pod as is.
   */
  async locate(signal?: AbortSignal): Promise<Conn & { status?: string }> {
    const r = await this.resolved()
    const key = await this.deps.runpodKey()
    if (!key) return this.conn()
    const pods = await this.listPods(key, signal)
    const isWorker = (p: RunPodPod): boolean => !!p.env?.UPSCALE4K_TOKEN || /^upscale4k/i.test(p.name ?? '')
    const live = pods.filter((p) => String(p.status ?? '').toUpperCase() !== 'TERMINATED')
    const saved = live.find((p) => p.id === r.podId)
    const rank = (p: RunPodPod): number => (String(p.status).toUpperCase() === 'RUNNING' ? 0 : 1)
    const found =
      saved && (isWorker(saved) || !live.some(isWorker))
        ? saved
        : live.filter(isWorker).sort((a, b) => rank(a) - rank(b) || String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')))[0]
    if (!found) {
      throw new Error(
        r.podId
          ? `Your RunPod account has no pod ${r.podId} and no other upscale4k pod. Make one (see workers/upscale-pod/README.md) and press Upscale to 4K again.`
          : 'Your RunPod account has no upscale4k pod yet. Make one (see workers/upscale-pod/README.md) and press Upscale to 4K again.'
      )
    }
    const token = (r.podId === found.id || !r.podId ? r.token : '') || found.env?.UPSCALE4K_TOKEN || r.token
    if (!token) throw new Error(`Found the upscale pod ${found.id}, but not its server password. Add it in the 4K upscale settings.`)
    if (found.id !== r.podId) {
      const s = { ...(await this.deps.readSettings()), podId: found.id }
      await this.deps.writeSettings(s)
    }
    return { podId: found.id, token, key, base: workerUrl(found.id), status: String(found.status ?? '').toUpperCase() }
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
      res = await this.deps.fetch(`${RUNPOD_GRAPHQL}?api_key=${encodeURIComponent(key)}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, signal })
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

  private async podAction(c: Conn, action: 'start' | 'stop'): Promise<void> {
    const noGpu = (err: Error): Error =>
      action === 'start' && /not enough free GPUs|no.*GPU/i.test(err.message)
        ? new Error('RunPod has no free GPU on the machine this pod lives on right now. Try again later, or make a new pod where GPUs are free.')
        : err
    if (this.api === 'graphql') {
      try {
        if (action === 'start')
          await this.graphql(c.key!, 'mutation($id: String!) { podResume(input: { podId: $id, gpuCount: 1 }) { id desiredStatus } }', { id: c.podId })
        else await this.graphql(c.key!, 'mutation($id: String!) { podStop(input: { podId: $id }) { id desiredStatus } }', { id: c.podId })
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
    if (!c.key) throw new Error('The upscale server is not running. Add your RunPod API key in Video settings so Story Creator can start it.')
    const st = await this.podStatus(c)
    if (!['RUNNING', 'STARTING', 'PROVISIONING'].includes(st)) {
      status('Starting the GPU')
      await this.podAction(c, 'start')
      this.startedPods.add(c.podId)
    }
    const deadline = Date.now() + (this.deps.startTimeoutMs ?? 15 * 60_000)
    const t0 = Date.now()
    while (Date.now() < deadline) {
      await sleep(this.deps.pollMs ?? 5000, signal)
      if (await this.health(c, signal)) return
      status(`Starting the GPU (${Math.round((Date.now() - t0) / 1000)} s)`)
    }
    throw new Error('The GPU did not come up in time. Check the pod on runpod.io; RunPod may have no free GPU of that kind right now.')
  }

  /** Upscales `src` and saves the 4K copy as `dest`. `key` names the job for progress and cancel. */
  async upscale(src: string, dest: string, key: string, sceneId: string, opts: { engine?: UpscaleEngine } = {}): Promise<string> {
    if (this.running.has(key)) throw new Error('This take is already being upscaled')
    const ctrl = new AbortController()
    const signal = ctrl.signal
    this.running.set(key, ctrl)
    if (this.stopTimer) clearTimeout(this.stopTimer)
    this.stopTimer = null
    const status = (text: string, fraction?: number): void => this.deps.progress({ sceneId, key, text, fraction })
    let c: Conn | null = null
    let jobId: string | null = null
    try {
      status('Locating the upscale server')
      c = await this.locate(signal)
      const engine = opts.engine ?? (await this.resolved()).engine
      status('Checking the GPU')
      await this.ensureUp(c, status, signal)
      const data = await fs.readFile(src)
      status('Sending the take', 0)
      const q = new URLSearchParams({ filename: path.basename(src), engine, preset: 'live-action', target: '4k', fmt: 'mp4-hevc' })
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
    const c = await this.conn().catch(() => null)
    if (c && this.startedPods.has(c.podId)) await this.stopIfIdle(c).catch(() => undefined)
  }

  /** Stops a pod this app started once nothing is left for it (another app's work included). */
  private async stopIfIdle(c: Conn): Promise<void> {
    if (this.running.size > 0 || !c.key || !this.startedPods.has(c.podId)) return
    const h = await this.health(c)
    if (h && (h.busy || (h.queued ?? 0) > 0)) return
    await this.podAction(c, 'stop')
    this.startedPods.delete(c.podId)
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
