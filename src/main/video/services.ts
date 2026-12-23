/**
 * Clients for the two video services a shot can be sent to:
 *
 * - Seedance 2.0 reference-to-video on fal.ai: files go to fal's storage first, then the request
 *   joins fal's queue (queue.fal.run) and is polled until the clip is ready.
 * - LTX 2.5 on the user's own RunPod serverless endpoint, running workers/ltx-runpod. Files travel
 *   inside the request as base64; the endpoint is polled through /status.
 *
 * Both take a `fetch` so tests can stand in for the services. Keys are only ever sent in headers.
 */

import { isFalId, mergeFalInput } from '../../shared/fal'
import { SEEDANCE_ENDPOINTS, WAN_DEFAULT_RESOLUTION, WAN_ENDPOINT, type SeedanceTier } from '../../shared/video'
import type { PoseFrame } from '../../shared/walker'

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>

export interface MediaFile {
  name: string
  mime: string
  data: Buffer
}

export interface GenerateJob {
  prompt: string
  /** The Blender guide render: the shot's camera move, H.264 at 24 fps. LTX can go without one. */
  video?: MediaFile
  images: MediaFile[]
  /** LTX only: the picture the clip starts on, and the one it ends on. */
  firstFrame?: MediaFile
  lastFrame?: MediaFile
  /** LTX only: 0 to 1, how strongly the guide's shapes steer the clip (1 copies them). */
  guideStrength?: number
  /** LTX only: the walking figure as the camera sees it, one frame of OpenPose points per 1/24 s. */
  pose?: PoseFrame[]
  /** LTX only: send the figure alone, without the grey set's edges. */
  poseOnly?: boolean
  seconds: number
  signal?: AbortSignal
  /** Short status lines for the interface, like "In queue" or "Generating". */
  onStatus?: (text: string) => void
  /** How long to wait between polls, in ms (tests use 0). */
  pollMs?: number
  /** Give up after this long, in ms. */
  timeoutMs?: number
}

export interface GenerateResult {
  video: Buffer
  /** The service's own id for the job, for support questions. */
  jobId: string
  seed?: number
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

/** fal's list of settings it refused, as "duration: must be at most 15". */
const refusals = (list: unknown[]): string =>
  list
    .map((x) => {
      const o = x as { loc?: unknown[]; msg?: unknown } | null
      if (typeof o?.msg !== 'string') return JSON.stringify(x)
      const where = Array.isArray(o.loc) ? o.loc.filter((l) => l !== 'body').join(' ') : ''
      return where ? `${where.replace(/_/g, ' ')}: ${o.msg}` : o.msg
    })
    .join('; ')

/** The service's own error message, without echoing anything that could hold a key. */
async function failure(res: Response, what: string): Promise<Error> {
  let detail = ''
  try {
    const text = await res.text()
    try {
      const j = JSON.parse(text) as { detail?: unknown; error?: unknown; message?: unknown; msg?: unknown }
      const d = j.detail ?? j.error ?? j.message ?? j.msg
      const m = d && typeof d === 'object' && 'message' in d ? (d as { message?: unknown }).message : undefined
      detail = Array.isArray(d) ? refusals(d) : typeof d === 'string' ? d : typeof m === 'string' ? m : d === undefined ? text : JSON.stringify(d)
    } catch {
      detail = text
    }
  } catch {
    /* no body */
  }
  detail = detail.replace(/\s+/g, ' ').slice(0, 400)
  if (res.status === 401 || res.status === 403) return new Error(`${what}: the API key was refused. Check it in Video settings.${detail ? ` (${detail})` : ''}`)
  // Show the service's own words: "out of credit" can also mean the wrong account's key, or a balance kept per model.
  if (res.status === 402)
    return new Error(
      `${what}: the service says the account can't pay for this clip${detail ? ` ("${detail}")` : ''}. Check the balance on its billing page, and that the key in Video settings is from that account.`
    )
  return new Error(`${what} failed (HTTP ${res.status})${detail ? `: ${detail}` : ''}`)
}

/** Downloads the finished clip, trying again on network errors and busy servers: the clip is already paid for. */
async function download(fetch: Fetch, url: string, signal?: AbortSignal, tries = 5): Promise<Buffer> {
  if (!/^https:\/\//.test(url)) throw new Error('The service returned a video address that is not https')
  let last: unknown
  for (let i = 0; i < tries; i++) {
    if (i) await sleep(Math.min(30_000, 1000 * 2 ** i), signal)
    try {
      const res = await fetch(url, { signal })
      if (res.ok) return Buffer.from(await res.arrayBuffer())
      last = await failure(res, 'Downloading the clip')
      if (res.status < 500 && res.status !== 408 && res.status !== 429) break
    } catch (e) {
      if (signal?.aborted) throw e
      last = e
    }
  }
  const err = last instanceof Error ? last : new Error(String(last))
  ;(err as Error & { url?: string }).url = url
  throw err
}

// ---------------------------------------------------------------- Seedance 2.0 on fal.ai

export const FAL_REST = 'https://rest.fal.ai'
export const FAL_QUEUE = 'https://queue.fal.run'
export type { SeedanceTier }

/** Uploads one file to fal's storage and returns its public https address. */
export async function falUpload(fetch: Fetch, key: string, file: MediaFile, signal?: AbortSignal): Promise<string> {
  const init = await fetch(`${FAL_REST}/storage/upload/initiate?storage_type=fal-cdn-v3`, {
    method: 'POST',
    headers: { Authorization: `Key ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ content_type: file.mime, file_name: file.name }),
    signal
  })
  if (!init.ok) throw await failure(init, `Uploading ${file.name} to fal.ai`)
  const { upload_url, file_url } = (await init.json()) as { upload_url?: string; file_url?: string }
  if (!upload_url || !file_url) throw new Error('fal.ai did not return an upload address')
  const put = await fetch(upload_url, { method: 'PUT', headers: { 'Content-Type': file.mime }, body: new Uint8Array(file.data), signal })
  if (!put.ok) throw await failure(put, `Uploading ${file.name} to fal.ai`)
  return file_url
}

/** fal's own interface for accounts and prices, apart from the one that runs generators. */
export const FAL_API = 'https://api.fal.ai/v1'

/** The account's credit. Needs a key that may read billing (fal's Billing, Read only or Full kind). */
export async function falBalance(fetch: Fetch, key: string): Promise<{ balance: number; currency: string; account: string }> {
  const res = await fetch(`${FAL_API}/account/billing?expand=credits`, { headers: { Authorization: `Key ${key}` }, signal: AbortSignal.timeout(20_000) })
  if (res.status === 401) throw new Error('fal.ai did not accept this key. Copy it again from fal.ai, whole.')
  if (res.status === 403) throw new Error('This key may not read the balance. Make one of the kind “Billing” on fal.ai.')
  if (!res.ok) throw await failure(res, 'Reading the fal.ai balance')
  const r = (await res.json()) as { username?: unknown; credits?: { current_balance?: unknown; currency?: unknown } }
  const balance = r.credits?.current_balance
  if (typeof balance !== 'number' || !Number.isFinite(balance)) throw new Error('fal.ai did not say what the balance is')
  return { balance, currency: typeof r.credits?.currency === 'string' ? r.credits.currency : 'USD', account: typeof r.username === 'string' ? r.username : '' }
}

/**
 * What fal.ai would bill this account for one request, in US dollars. `total` is after the account's discounts and
 * `subtotal` before; `partial` when fal could price only some of it. Null when it can't price the request at all.
 */
export async function falEstimate(
  fetch: Fetch,
  key: string,
  endpoint: string,
  input: Record<string, unknown>
): Promise<{ total: number | null; subtotal: number | null; partial: boolean } | null> {
  const res = await fetch(`${FAL_API}/models/pricing/estimate?expand=account_pricing`, {
    method: 'POST',
    headers: { Authorization: `Key ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ items: [{ endpoint_id: endpoint, input }] }),
    signal: AbortSignal.timeout(20_000)
  })
  if (!res.ok) throw await failure(res, 'Asking fal.ai for the price')
  const item = ((await res.json()) as { items?: { status?: string; cost_total?: unknown; cost_subtotal?: unknown }[] }).items?.[0]
  if (!item || item.status === 'unavailable') return null
  const n = (v: unknown): number | null => (typeof v === 'string' && v.trim() && Number.isFinite(Number(v)) ? Number(v) : null)
  const subtotal = n(item.cost_subtotal)
  // The total is missing when fal can't tell the discount: the price before it is the best there is.
  return { total: n(item.cost_total) ?? subtotal, subtotal, partial: item.status !== 'complete' }
}

export interface SeedanceOptions {
  key: string
  tier?: SeedanceTier
  resolution?: '480p' | '720p' | '1080p'
  /** Seedance can add sound; Video Generating App leaves it off by default. */
  audio?: boolean
  /** The shot's own settings for the generator, on top of the ones above. */
  extra?: Record<string, unknown>
}

export function seedanceInput(
  job: Pick<GenerateJob, 'prompt' | 'seconds'>,
  videoUrl: string | null,
  imageUrls: string[],
  opts: Pick<SeedanceOptions, 'resolution' | 'audio'>
): Record<string, unknown> {
  return {
    prompt: job.prompt,
    ...(videoUrl ? { video_urls: [videoUrl] } : {}),
    ...(imageUrls.length ? { image_urls: imageUrls.slice(0, 9) } : {}),
    duration: String(Math.min(15, Math.max(4, Math.round(job.seconds)))),
    resolution: opts.resolution ?? '720p',
    aspect_ratio: '16:9',
    generate_audio: !!opts.audio
  }
}

export async function generateSeedance(fetch: Fetch, job: GenerateJob, opts: SeedanceOptions): Promise<GenerateResult> {
  const { signal, onStatus } = job
  const auth = { Authorization: `Key ${opts.key}` }
  // Without a camera there is no guide video: Seedance works from the photos and prompt alone.
  if (!job.video && !job.images.length) throw new Error('Seedance needs a guide video or at least one photo')
  if (job.video) onStatus?.('Uploading the guide video')
  const videoUrl = job.video ? await falUpload(fetch, opts.key, job.video, signal) : null
  const imageUrls: string[] = []
  for (const [i, img] of job.images.entries()) {
    onStatus?.(`Uploading photo ${i + 1} of ${job.images.length}`)
    imageUrls.push(await falUpload(fetch, opts.key, img, signal))
  }
  onStatus?.('Sending to Seedance')
  return falQueue(
    fetch,
    opts.key,
    SEEDANCE_ENDPOINTS[opts.tier ?? 'standard'],
    mergeFalInput(seedanceInput(job, videoUrl, imageUrls, opts), opts.extra ?? {}),
    job,
    'Seedance'
  )
}

/** Runs one job on fal's queue: submit, poll, fetch the result and download its video. Cancels the job if anything goes wrong. */
async function falQueue(
  fetch: Fetch,
  key: string,
  endpoint: string,
  input: Record<string, unknown>,
  job: Pick<GenerateJob, 'signal' | 'onStatus' | 'pollMs' | 'timeoutMs'>,
  name: string
): Promise<GenerateResult> {
  const { signal, onStatus } = job
  const auth = { Authorization: `Key ${key}` }
  const sub = await fetch(`${FAL_QUEUE}/${endpoint}`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
    signal
  })
  if (!sub.ok) throw await failure(sub, name)
  const queued = (await sub.json()) as { request_id?: string; status_url?: string; response_url?: string; cancel_url?: string }
  if (!queued.request_id || !queued.status_url || !queued.response_url) throw new Error('fal.ai did not accept the job')
  const statusUrl = queued.status_url
  const cancel = (): void =>
    void fetch(queued.cancel_url ?? `${statusUrl.replace(/\/status$/, '')}/cancel`, { method: 'PUT', headers: auth }).catch(() => undefined)
  const deadline = Date.now() + (job.timeoutMs ?? 30 * 60_000)
  try {
    for (;;) {
      await sleep(job.pollMs ?? 4000, signal)
      const st = await fetch(`${statusUrl}?logs=0`, { headers: auth, signal })
      if (!st.ok) throw await failure(st, `Checking on ${name}`)
      const s = (await st.json()) as { status?: string; queue_position?: number; error?: string }
      if (s.error) throw new Error(`${name} could not make the clip: ${String(s.error).slice(0, 400)}`)
      if (s.status === 'COMPLETED') break
      onStatus?.(s.status === 'IN_QUEUE' ? `In queue${typeof s.queue_position === 'number' ? ` (position ${s.queue_position + 1})` : ''}` : 'Generating')
      if (Date.now() > deadline) throw new Error(`${name} took too long; the job was cancelled`)
    }
  } catch (e) {
    cancel()
    throw e
  }
  const res = await fetch(queued.response_url, { headers: auth, signal })
  if (!res.ok) throw await failure(res, name)
  const out = (await res.json()) as { video?: { url?: string }; seed?: number; detail?: unknown }
  if (!out.video?.url) throw new Error(`${name} returned no video${out.detail ? `: ${JSON.stringify(out.detail).slice(0, 300)}` : ''}`)
  return { video: await download(fetch, out.video.url, signal), jobId: queued.request_id, seed: out.seed }
}

// ---------------------------------------------------------------- Wan 3.0 on fal.ai

export interface WanOptions {
  key: string
  resolution?: '480p' | '720p' | '1080p'
  audio?: boolean
  /** The shot's own settings for Wan, on top of the ones above. */
  extra?: Record<string, unknown>
}

export function wanInput(
  job: Pick<GenerateJob, 'prompt' | 'seconds'>,
  videoUrl: string | null,
  imageUrls: string[],
  opts: Pick<WanOptions, 'resolution' | 'audio'>
): Record<string, unknown> {
  return {
    prompt: job.prompt,
    ...(videoUrl ? { reference_video_urls: [videoUrl] } : {}),
    ...(imageUrls.length ? { reference_image_urls: imageUrls.slice(0, 10) } : {}),
    resolution: opts.resolution ?? WAN_DEFAULT_RESOLUTION,
    aspect_ratio: '16:9',
    // With a guide the clip may be at most 15 s (the reference video's limit).
    duration: Math.min(15, Math.max(2, Math.round(job.seconds))),
    audio: !!opts.audio,
    // Video Generating App's prompt already says what each file is; letting fal rewrite it loses that.
    enable_prompt_expansion: false
  }
}

export async function generateWan(fetch: Fetch, job: GenerateJob, opts: WanOptions): Promise<GenerateResult> {
  const { signal, onStatus } = job
  if (!job.video && !job.images.length) throw new Error('Wan needs a guide video or at least one photo')
  if (job.video) onStatus?.('Uploading the guide video')
  const videoUrl = job.video ? await falUpload(fetch, opts.key, job.video, signal) : null
  const imageUrls: string[] = []
  for (const [i, img] of job.images.entries()) {
    onStatus?.(`Uploading photo ${i + 1} of ${job.images.length}`)
    imageUrls.push(await falUpload(fetch, opts.key, img, signal))
  }
  onStatus?.('Sending to Wan')
  return falQueue(fetch, opts.key, WAN_ENDPOINT, mergeFalInput(wanInput(job, videoUrl, imageUrls, opts), opts.extra ?? {}), job, 'Wan')
}

// ---------------------------------------------------------------- any other generator on fal.ai

/** Runs a request built from the generator's own settings (falInput in shared/fal.ts). Its files are already on fal's storage. */
export async function generateFal(
  fetch: Fetch,
  key: string,
  endpoint: string,
  input: Record<string, unknown>,
  job: Pick<GenerateJob, 'signal' | 'onStatus' | 'pollMs' | 'timeoutMs'>,
  name: string
): Promise<GenerateResult> {
  if (!isFalId(endpoint)) throw new Error('That is not a fal.ai generator')
  job.onStatus?.(`Sending to ${name}`)
  return falQueue(fetch, key, endpoint, input, job, name)
}

// ---------------------------------------------------------------- Seedance on aivideoapi.ai

export const AIVIDEOAPI = 'https://api.aivideoapi.ai'
export const AIVIDEOAPI_MODELS: Record<SeedanceTier, string> = {
  standard: 'doubao-seedance-2.0',
  fast: 'doubao-seedance-2.0-fast',
  'v2.5': 'doubao-seedance-2.5'
}

export interface AivideoapiOptions {
  key: string
  /** aivideoapi.ai only takes web addresses, so the files go to fal.ai's storage first. */
  falKey: string
  tier?: SeedanceTier
  audio?: boolean
}

export function aivideoapiInput(
  job: Pick<GenerateJob, 'prompt' | 'seconds'>,
  videoUrl: string | null,
  imageUrls: string[],
  opts: Pick<AivideoapiOptions, 'tier' | 'audio'>
): Record<string, unknown> {
  return {
    model: AIVIDEOAPI_MODELS[opts.tier ?? 'standard'],
    input: {
      prompt: job.prompt,
      generation_type: 'omni_reference',
      ...(videoUrl ? { video_urls: [videoUrl] } : {}),
      ...(imageUrls.length ? { image_urls: imageUrls.slice(0, 9) } : {}),
      duration: Math.min(15, Math.max(4, Math.round(job.seconds))),
      resolution: '720p',
      aspect_ratio: '16:9',
      generate_audio: !!opts.audio
    }
  }
}

interface AivideoapiTask {
  taskId?: string
  task_id?: string
  status?: string
  output?: { urls?: string[]; metadata?: { seed?: number } } | null
  error?: { code?: string; message?: string } | string | null
}

export async function generateSeedanceAivideoapi(fetch: Fetch, job: GenerateJob, opts: AivideoapiOptions): Promise<GenerateResult> {
  const { signal, onStatus } = job
  const auth = { Authorization: `Bearer ${opts.key}` }
  if (!job.video && !job.images.length) throw new Error('Seedance needs a guide video or at least one photo')
  if (job.video) onStatus?.('Uploading the guide video')
  const videoUrl = job.video ? await falUpload(fetch, opts.falKey, job.video, signal) : null
  const imageUrls: string[] = []
  for (const [i, img] of job.images.entries()) {
    onStatus?.(`Uploading photo ${i + 1} of ${job.images.length}`)
    imageUrls.push(await falUpload(fetch, opts.falKey, img, signal))
  }
  onStatus?.('Sending to Seedance')
  const sub = await fetch(`${AIVIDEOAPI}/v1/videos/generations`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify(aivideoapiInput(job, videoUrl, imageUrls, opts)),
    signal
  })
  if (!sub.ok) throw await failure(sub, 'Seedance on aivideoapi.ai')
  const created = (await sub.json()) as { code?: number; msg?: string; data?: AivideoapiTask } & AivideoapiTask
  const taskId = created.data?.taskId ?? created.data?.task_id ?? created.taskId ?? created.task_id
  if (!taskId) throw new Error(`aivideoapi.ai did not accept the job${created.msg ? `: ${created.msg}` : ''}`)
  const deadline = Date.now() + (job.timeoutMs ?? 30 * 60_000)
  let task: AivideoapiTask
  for (;;) {
    await sleep(job.pollMs ?? 5000, signal)
    const st = await fetch(`${AIVIDEOAPI}/v1/tasks/${encodeURIComponent(taskId)}`, { headers: auth, signal })
    if (!st.ok) throw await failure(st, 'Checking on Seedance')
    const body = (await st.json()) as { data?: AivideoapiTask } & AivideoapiTask
    task = body.data ?? body
    const status = (task.status ?? '').toLowerCase()
    if (status === 'completed' || status === 'succeeded' || status === 'success') break
    if (status === 'failed' || status === 'error' || status === 'cancelled') {
      const e = task.error
      const why = typeof e === 'string' ? e : e?.message || e?.code || 'no reason given'
      throw new Error(`Seedance could not make the clip: ${String(why).slice(0, 400)}. aivideoapi.ai refunds failed jobs.`)
    }
    onStatus?.(status === 'pending' ? 'In queue' : 'Generating')
    if (Date.now() > deadline) throw new Error('Seedance took too long. Check the job on aivideoapi.ai before trying again.')
  }
  const url = task.output?.urls?.[0]
  if (!url) throw new Error('Seedance finished but returned no video (it may have been blocked by the content filter)')
  onStatus?.('Downloading the clip')
  return { video: await download(fetch, url, signal), jobId: taskId, seed: task.output?.metadata?.seed }
}

// ---------------------------------------------------------------- LTX 2.5 on RunPod

export const RUNPOD_API = 'https://api.runpod.ai/v2'

export interface LtxOptions {
  key: string
  endpointId: string
  seed?: number
  size?: { width: number; height: number }
}

/** The request body for workers/ltx-runpod (see its README for the full contract). */
export function ltxInput(
  job: Pick<GenerateJob, 'prompt' | 'seconds' | 'video' | 'firstFrame' | 'lastFrame' | 'guideStrength' | 'pose' | 'poseOnly'>,
  seed?: number,
  size?: { width: number; height: number }
): Record<string, unknown> {
  return {
    input: {
      prompt: job.prompt,
      ...(job.video ? { guide_video: job.video.data.toString('base64') } : {}),
      // LTX starts the clip on the first frame and can end it on the last.
      ...(job.firstFrame ? { first_frame: job.firstFrame.data.toString('base64'), first_frame_strength: 0.9 } : {}),
      ...(job.lastFrame ? { last_frame: job.lastFrame.data.toString('base64'), last_frame_strength: 0.9 } : {}),
      // The figure's skeleton is drawn over the guide's edges, or alone on black with pose_only.
      ...(job.pose?.length ? { pose: job.pose, ...(job.poseOnly ? { pose_only: true } : {}) } : {}),
      ...((job.video || job.pose?.length) && job.guideStrength !== undefined ? { guide_strength: job.guideStrength } : {}),
      seconds: job.seconds,
      fps: 24,
      width: size?.width ?? 1280,
      height: size?.height ?? 720,
      ...(seed !== undefined ? { seed } : {})
    }
  }
}

export const cleanEndpointId = (id: string): string => {
  const m = /([a-z0-9]{8,32})\/?(?:run|runsync|status.*)?$/i.exec(id.trim())
  if (!m) throw new Error('The RunPod endpoint id looks wrong. Copy it from the endpoint page on runpod.io.')
  return m[1]
}

export async function generateLtx(fetch: Fetch, job: GenerateJob, opts: LtxOptions): Promise<GenerateResult> {
  const { signal, onStatus } = job
  const base = `${RUNPOD_API}/${cleanEndpointId(opts.endpointId)}`
  const auth = { Authorization: `Bearer ${opts.key}` }
  onStatus?.('Sending to your RunPod server')
  const body = JSON.stringify(ltxInput(job, opts.seed, opts.size))
  if (body.length > 9.5 * 1024 * 1024)
    throw new Error('The guide video and photos are too big for one RunPod request (10 MB). Use fewer photos or a shorter shot.')
  const sub = await fetch(`${base}/run`, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body, signal })
  if (!sub.ok) throw await failure(sub, 'RunPod')
  const { id } = (await sub.json()) as { id?: string }
  if (!id) throw new Error('RunPod did not accept the job')
  const cancel = (): void => void fetch(`${base}/cancel/${id}`, { method: 'POST', headers: auth }).catch(() => undefined)
  const deadline = Date.now() + (job.timeoutMs ?? 40 * 60_000)
  let out: { video?: string; video_url?: string; seed?: number; error?: string } | undefined
  try {
    for (;;) {
      await sleep(job.pollMs ?? 4000, signal)
      const st = await fetch(`${base}/status/${id}`, { headers: auth, signal })
      if (!st.ok) throw await failure(st, 'Checking on RunPod')
      const s = (await st.json()) as { status?: string; output?: typeof out; error?: unknown }
      if (s.status === 'COMPLETED') {
        out = s.output
        break
      }
      if (s.status === 'FAILED' || s.status === 'CANCELLED' || s.status === 'TIMED_OUT') {
        const e = typeof s.error === 'string' ? s.error : JSON.stringify(s.error ?? s.output?.error ?? '')
        throw new Error(`The LTX server could not make the clip (${s.status.toLowerCase().replace('_', ' ')})${e ? `: ${e.slice(0, 400)}` : ''}`)
      }
      onStatus?.(s.status === 'IN_QUEUE' ? 'Starting a GPU (the first clip after a break takes a few minutes)' : 'Generating')
      if (Date.now() > deadline) throw new Error('The LTX server took too long; the job was cancelled')
    }
  } catch (e) {
    cancel()
    throw e
  }
  if (out?.error) throw new Error(`The LTX server could not make the clip: ${out.error.slice(0, 400)}`)
  onStatus?.('Downloading the clip')
  if (out?.video) return { video: Buffer.from(out.video, 'base64'), jobId: id, seed: out.seed }
  if (out?.video_url) return { video: await download(fetch, out.video_url, signal), jobId: id, seed: out.seed }
  throw new Error('The LTX server returned no video')
}

/** Checks a RunPod endpoint answers with this key; returns its worker counts. */
export async function ltxHealth(fetch: Fetch, opts: Pick<LtxOptions, 'key' | 'endpointId'>): Promise<{ idle: number; running: number; ready: number }> {
  const res = await fetch(`${RUNPOD_API}/${cleanEndpointId(opts.endpointId)}/health`, { headers: { Authorization: `Bearer ${opts.key}` } })
  if (!res.ok) throw await failure(res, 'RunPod')
  const h = (await res.json()) as { workers?: { idle?: number; running?: number; ready?: number } }
  return { idle: h.workers?.idle ?? 0, running: h.workers?.running ?? 0, ready: h.workers?.ready ?? 0 }
}
