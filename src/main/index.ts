import { app, BrowserWindow, dialog, ipcMain, nativeImage, net, protocol, safeStorage, shell } from 'electron'
import { pathToFileURL } from 'node:url'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { findNode } from '../shared/binder'
import { shotsToCsv, shotsToHtml, type Shot } from '../shared/shots'
import type { BlenderStatus, ExportQuality, PhotoLibrary, ProjectMeta, Take, TakeQuality } from '../shared/types'
import { STARTER_SET, roundKey, parseKey, type CamKey, type ShotCamera } from '../shared/camera'
import { shotLabel } from '../shared/shots'
import { BlenderBridge, blenderLaunch, findBlender } from './blender'
import * as project from './project'
import { AgentHub, type StoredAgentSettings } from './agent/hub'
import { PhoneLink } from './phone'
import { faststart } from './mp4'
import { PolyHaven } from './polyhaven'
import * as photos from './photos'
import { MEDIA_TYPES, type FalMedia } from '../shared/fal'
import { listReferenceFiles, referencesDir } from './agent/tools'
import type { ProviderId } from '../shared/agent'
import { FalModels } from './video/falCatalog'
import { VideoService, type StoredVideoSettings } from './video/generate'
import { UpscaleService, readTrayAppSettings, type StoredUpscaleSettings } from './upscale'
import { FaceRefineService } from './faceRefine'
import { REF_PHOTO, splitRef } from '../shared/video'
import { renameOldShortcut } from './shortcut'
import { AppUpdater } from './updater'

/** The last saved meta per open project root; scene reads and writes resolve file names through it. */
const open = new Map<string, ProjectMeta>()
const recentFile = (): string => path.join(app.getPath('userData'), 'recent.json')

async function recent(): Promise<string[]> {
  try {
    return JSON.parse(await fs.readFile(recentFile(), 'utf8')) as string[]
  } catch {
    return []
  }
}

async function remember(root: string): Promise<void> {
  const list = [root, ...(await recent()).filter((r) => r !== root)].slice(0, 8)
  await fs.mkdir(path.dirname(recentFile()), { recursive: true })
  await project.writeFileAtomic(recentFile(), JSON.stringify(list, null, 2))
}

/** Project operations on one root run one at a time, so a scene write never lands mid-rename. */
const queues = new Map<string, Promise<unknown>>()
function serial<T>(root: string, job: () => Promise<T>): Promise<T> {
  const run = (queues.get(root) ?? Promise.resolve()).then(job, job)
  queues.set(
    root,
    run.catch(() => undefined)
  )
  return run
}

function metaFor(root: string): ProjectMeta {
  const meta = open.get(root)
  if (!meta) throw new Error('That project is not open')
  return meta
}

// ---------------------------------------------------------------- settings and Blender

interface Settings {
  blenderPath?: string
  eeveeBroken?: boolean
  agent?: StoredAgentSettings
  video?: StoredVideoSettings
  upscale?: StoredUpscaleSettings
}
const settingsFile = (): string => path.join(app.getPath('userData'), 'settings.json')
async function readSettings(): Promise<Settings> {
  try {
    return JSON.parse(await fs.readFile(settingsFile(), 'utf8')) as Settings
  } catch {
    return {}
  }
}
async function writeSettings(s: Settings): Promise<void> {
  await fs.mkdir(path.dirname(settingsFile()), { recursive: true })
  await project.writeFileAtomic(settingsFile(), JSON.stringify(s, null, 2))
}

const bridgeScript = (): string => path.join(app.getAppPath(), 'resources', 'blender', 'storyframe_bridge.py')
let bridge: BlenderBridge | null = null
let blenderPath: string | null = null
/** Set once EEVEE has crashed Blender here (no usable GPU driver); renders then use Cycles. */
/** EEVEE (and Workbench) crashed Blender on this computer, so renders go straight to Cycles. Kept in settings. */
let eeveeBroken = false
let workbenchBroken = false
const markEeveeBroken = (): void => {
  eeveeBroken = true
  void readSettings().then((s) => writeSettings({ ...s, eeveeBroken: true }))
}

function broadcast(s: BlenderStatus): void {
  for (const w of BrowserWindow.getAllWindows()) w.webContents.send('blenderStatus', { ...s, path: blenderPath ?? undefined })
}

async function getBridge(): Promise<BlenderBridge | null> {
  if (bridge) return bridge
  // For automated tests: a Python with Blender's bpy module stands in for Blender.
  const testPython = process.env.STORYFRAME_TEST_BPY_PYTHON
  if (testPython) {
    blenderPath = testPython
    bridge = new BlenderBridge({ command: testPython, prefix: [], script: bridgeScript() }, broadcast)
    bridge.onProgress = sendProgress
    return bridge
  }
  const saved = (await readSettings()).blenderPath
  blenderPath = saved && (await exists(saved)) ? saved : await findBlender()
  if (!blenderPath) return null
  bridge = new BlenderBridge(blenderLaunch(blenderPath, bridgeScript()), broadcast)
  bridge.onProgress = sendProgress
  return bridge
}

/** Takes being rendered, by job id, so progress lines can be tied to their shot. */
const jobs = new Map<string, { sceneId: string; shotId: string }>()
function sendProgress(job: string, done: number, total: number): void {
  const j = jobs.get(job)
  if (!j) return
  for (const w of BrowserWindow.getAllWindows()) w.webContents.send('renderProgress', { ...j, done, total })
}

/** Takes are played through media://take/<path>, limited to take files inside open projects. */
const withUrl = (root: string, sceneId: string, takes: Take[]): Take[] =>
  takes.map((t) => ({
    ...t,
    url: `media://take/${Buffer.from(project.takePath(root, metaFor(root), sceneId, t)).toString('base64url')}?v=${encodeURIComponent(t.at)}`,
    ...(t.upscaled
      ? {
          upscaledUrl: `media://take/${Buffer.from(project.upscaledTakePath(root, metaFor(root), sceneId, t)).toString('base64url')}?v=${encodeURIComponent(t.at)}`
        }
      : {})
  }))

async function blenderStatus(): Promise<BlenderStatus> {
  const b = await getBridge()
  if (!b) return { state: 'missing' }
  return { ...b.status, path: blenderPath ?? undefined }
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.access(p)
    return true
  } catch {
    return false
  }
}

const cacheDir = (): string => path.join(app.getPath('temp'), 'storyframe-cache')
const cacheFile = (ext: string): string => path.join(cacheDir(), `${Date.now()}-${Math.random().toString(36).slice(2)}.${ext}`)

/** Renders one frame in Blender from a camera key; EEVEE crashes fall back to Cycles. */
async function renderFrameFor(
  root: string,
  sceneId: string,
  rawKey: CamKey,
  size?: { width: number; height: number }
): Promise<{ png: Buffer; engine: string }> {
  const key = parseKey(rawKey)
  if (!key) throw new Error('That camera position is not valid')
  const b = await getBridge()
  if (!b) throw new Error('Blender is not installed, or Video Generating App cannot find it')
  const blend = await serial(root, async () => setPath(root, sceneId))
  const out = cacheFile('png')
  const render = (engine?: string): Promise<{ engine: string }> =>
    b.request(
      'render_frame',
      { blend, starter: STARTER_SET, key: roundKey(key), out, width: size?.width ?? 1280, height: size?.height ?? 720, engine },
      600_000
    )
  try {
    let result: { engine: string }
    try {
      result = await render(process.env.STORYFRAME_TEST_RENDER_ENGINE || (eeveeBroken ? 'CYCLES' : undefined))
    } catch (err) {
      // EEVEE can take Blender down on machines without a working GPU driver; Cycles on the CPU still works.
      if (eeveeBroken || !/Blender stopped/.test(String(err))) throw err
      markEeveeBroken()
      result = await render('CYCLES')
    }
    return { png: await fs.readFile(out), engine: result.engine }
  } finally {
    await fs.rm(out, { force: true })
  }
}

async function syncCamerasFor(root: string, sceneId: string): Promise<boolean> {
  const b = await getBridge()
  if (!b) return false
  await serial(root, async () => {
    const meta = metaFor(root)
    const n = project.sceneNumber(meta, sceneId)
    const shots = await project.readShots(root, meta, sceneId)
    const list = shots.map((s, i) => ({ id: s.id, label: shotLabel(n, i), length: s.length, camera: s.camera })).filter((s) => s.camera)
    await b.request('sync_cameras', { blend: setPath(root, sceneId), starter: STARTER_SET, shots: list }, 60_000)
  })
  return true
}

function setPath(root: string, sceneId: string): string {
  const node = findNode(metaFor(root).binder, sceneId)
  if (!node || node.kind !== 'scene' || !node.file) throw new Error('Scene not found')
  return path.join(root, 'Scenes', node.file, 'set.blend')
}

/** Set when the IPC handlers are registered; the agent's export_shot tool uses it too. */
let exportShotFor: (
  root: string,
  sceneId: string,
  shotId: string,
  opts: { lastStill?: boolean; quality?: ExportQuality }
) => Promise<{ folder: string; files: string[]; locked?: string[] }> = async () => {
  throw new Error('Not ready yet')
}

/**
 * Writes one file of an exported shot. On Windows a file that another program has open (a video
 * player, Explorer's preview, a browser upload) cannot be replaced: after a few tries the new
 * file is saved beside it with the time in its name, so a long render is never lost.
 */
async function writeShotFile(dir: string, name: string, data: Buffer): Promise<string> {
  const busy = (e: unknown): boolean => ['EBUSY', 'EPERM', 'EACCES'].includes((e as NodeJS.ErrnoException)?.code ?? '')
  for (let i = 0; i < 5; i++) {
    try {
      await fs.writeFile(path.join(dir, name), data)
      return name
    } catch (e) {
      if (!busy(e)) throw e
      await new Promise((r) => setTimeout(r, 400))
    }
  }
  const stamp = new Date().toISOString().slice(11, 19).replace(/:/g, '')
  const alt = name.replace(/(\.[^.]+)$/, ` ${stamp}$1`)
  await fs.writeFile(path.join(dir, alt), data)
  return alt
}

/** Scenes/<scene>/Shots/<label>/: one folder per exported shot. */
function shotExportDir(root: string, sceneId: string, label: string): string {
  if (!/^[A-Za-z0-9]+$/.test(label)) throw new Error('Bad shot label')
  return path.join(path.dirname(setPath(root, sceneId)), 'Shots', label)
}

// ---------------------------------------------------------------- agent

function sendAll(channel: string, payload: unknown): void {
  for (const w of BrowserWindow.getAllWindows()) w.webContents.send(channel, payload)
}

// Free models for agent-built sets, cached in one place for every project.
const modelCache = path.join(app.getPath('userData'), 'polyhaven')
const polyhaven = new PolyHaven(modelCache, (url, init) => net.fetch(url, init))

const hub = new AgentHub({
  windowApplies: true,
  models: polyhaven,
  meta: (root) => metaFor(root),
  serial,
  renderFrame: renderFrameFor,
  exportShot: (root, sceneId, shotId, opts) => exportShotFor(root, sceneId, shotId, opts),
  blenderAvailable: async () => !!(await getBridge()),
  broadcast: sendAll,
  encrypt: (t) => (safeStorage.isEncryptionAvailable() ? safeStorage.encryptString(t).toString('base64') : `plain:${Buffer.from(t).toString('base64')}`),
  decrypt: (b) => (b.startsWith('plain:') ? Buffer.from(b.slice(6), 'base64').toString('utf8') : safeStorage.decryptString(Buffer.from(b, 'base64'))),
  readSettings: async () => (await readSettings()).agent ?? {},
  writeSettings: async (a) => writeSettings({ ...(await readSettings()), agent: a }),
  buildSet: async (root, sceneId, set) => {
    const b = await getBridge()
    if (!b) throw new Error('Blender is not installed, or Video Generating App cannot find it')
    const blend = await serial(root, async () => setPath(root, sceneId))
    // Only model files Video Generating App downloaded itself are opened in Blender.
    const spec = set as { objects?: { shape?: string; file?: string; model?: string }[] }
    for (const o of spec.objects ?? []) {
      if (o.shape !== 'model') continue
      const rel = o.file ? path.relative(modelCache, o.file) : ''
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || !o.file!.endsWith('.gltf')) {
        o.shape = 'box'
        delete o.file
      }
    }
    await b.request('build_set', { blend, starter: STARTER_SET, set }, 300_000)
  },
  runBlenderPython: async (root, sceneId, code, models) => {
    const b = await getBridge()
    if (!b) throw new Error('Blender is not installed, or Video Generating App cannot find it')
    const blend = await serial(root, async () => setPath(root, sceneId))
    return b.request<{ output: string; error?: string }>('run_python', { blend, starter: STARTER_SET, code, models }, 900_000)
  },
  syncCameras: async (root, sceneId) => void (await syncCamerasFor(root, sceneId)),
  version: app.getVersion(),
  claudeWorkDir: path.join(app.getPath('userData'), 'claude-run'),
  shrinkImage: (data, max) => {
    const img = nativeImage.createFromBuffer(data)
    if (img.isEmpty()) return null
    const { width, height } = img.getSize()
    const scale = Math.min(1, max / Math.max(width, height))
    const out = scale < 1 ? img.resize({ width: Math.round(width * scale), height: Math.round(height * scale), quality: 'good' }) : img
    const size = out.getSize()
    return { data: out.toJPEG(85), mime: 'image/jpeg', width: size.width, height: size.height, origWidth: width, origHeight: height }
  }
})

// AI video for a shot: Seedance 2.0 on fal.ai or LTX 2.5 on the user's RunPod endpoint (see video/).
// For end-to-end tests, STORYFRAME_TEST_VIDEO_SERVER stands in for fal.ai and RunPod.
const videoFetch = (url: string, init?: RequestInit): Promise<Response> => {
  const fake = process.env.STORYFRAME_TEST_VIDEO_SERVER
  return net.fetch(fake ? url.replace(/^https:\/\/[^/]+/, fake) : url, init)
}
const falModels = new FalModels({
  fetch: videoFetch,
  shippedFile: path.join(app.getAppPath(), 'resources', 'fal-models.json'),
  cacheFile: path.join(app.getPath('userData'), 'fal-models.json')
})
const video = new VideoService({
  fetch: videoFetch,
  falModels,
  encrypt: (t) => (safeStorage.isEncryptionAvailable() ? safeStorage.encryptString(t).toString('base64') : `plain:${Buffer.from(t).toString('base64')}`),
  decrypt: (b) => (b.startsWith('plain:') ? Buffer.from(b.slice(6), 'base64').toString('utf8') : safeStorage.decryptString(Buffer.from(b, 'base64'))),
  readSettings: async () => (await readSettings()).video ?? {},
  writeSettings: async (v) => writeSettings({ ...(await readSettings()), video: v }),
  shot: (root, sceneId, shotId) =>
    serial(root, async () => {
      const meta = metaFor(root)
      const shots = await project.readShots(root, meta, sceneId)
      const i = shots.findIndex((s) => s.id === shotId)
      if (i < 0) throw new Error('That shot is no longer in the list')
      return { shot: shots[i], label: shotLabel(project.sceneNumber(meta, sceneId), i), referencesDir: referencesDir(root, sceneFileName(root, sceneId)) }
    }),
  guideVideo: async (root, sceneId, shotId) => {
    if (process.env.STORYFRAME_TEST_GUIDE_VIDEO) return process.env.STORYFRAME_TEST_GUIDE_VIDEO
    const r = await exportShotFor(root, sceneId, shotId, { quality: 'quick', lastStill: false })
    return path.join(r.folder, r.files[0])
  },
  shrinkImage: (data, max) => {
    const img = nativeImage.createFromBuffer(data)
    if (img.isEmpty()) return null
    const { width, height } = img.getSize()
    const scale = Math.min(1, max / Math.max(width, height))
    return (scale < 1 ? img.resize({ width: Math.round(width * scale), height: Math.round(height * scale), quality: 'good' }) : img).toJPEG(88)
  },
  addTake: (root, sceneId, info, file) =>
    serial(root, async () => withUrl(root, sceneId, [await project.addTake(root, metaFor(root), sceneId, { ...info, quality: 'final' }, file)])[0]),
  scene: (root, sceneId) =>
    serial(root, async () => {
      const meta = metaFor(root)
      return { title: findNode(meta.binder, sceneId)?.title ?? '', text: await project.readScene(root, meta, sceneId) }
    }),
  ask: (system, text, images, signal) => hub.ask(system, text, images, signal),
  seesPictures: () => hub.seesPictures(),
  tempFile: (ext) => cacheFile(ext),
  progress: (p) => {
    sendAll('videoProgress', p)
    if (!p.text) sendAll('falBalanceStale', null)
  }
})

// "Upscale to 4K" for takes, on the user's Upscale4K GPU worker on RunPod (see upscale.ts).
const runpodKey = async (): Promise<string | null> => {
  const k = (await readSettings()).video?.runpodKey
  if (!k) return null
  // A key pasted with a space or line break is refused by RunPod, so drop any whitespace.
  const key = (k.startsWith('plain:') ? Buffer.from(k.slice(6), 'base64').toString('utf8') : safeStorage.decryptString(Buffer.from(k, 'base64'))).replace(
    /\s+/g,
    ''
  )
  return key || null
}
/**
 * The shot's first and last frame pictures, as files, for the upscaler to take fine detail from. A picture that
 * is not a frame of the clip (a character photo used as a start) does no harm: the server checks each against its frame.
 */
async function framePhotos(root: string, sceneId: string, shotId: string): Promise<{ first?: Buffer; last?: Buffer }> {
  const shot = (await project.readShots(root, metaFor(root), sceneId).catch(() => [])).find((s) => s.id === shotId)
  const out: { first?: Buffer; last?: Buffer } = {}
  if (!shot) return out
  for (const [which, ref] of [
    ['first', shot.firstFrame],
    ['last', shot.lastFrame]
  ] as const) {
    if (!ref || !REF_PHOTO.test(ref)) continue
    const { kind, group, file } = splitRef(ref)
    const dir =
      kind === 'references'
        ? referencesDir(root, sceneFileName(root, sceneId))
        : path.join(root, 'Photos', kind === 'characters' ? 'Characters' : 'Locations', path.basename(group))
    const data = await fs.readFile(path.join(dir, path.basename(file))).catch(() => null)
    if (data && data.length <= 50 * 1024 * 1024) out[which] = data
  }
  return out
}
// "Fix faces" before the upscale, on a pod rented for it (see faceRefine.ts).
const faceRefiner = new FaceRefineService({ fetch: (url, init) => net.fetch(url, init), runpodKey })
/** The shot's character photos (first frame first) and its prompt, for the face fix to copy the face from. */
async function facePhotos(root: string, sceneId: string, shotId: string): Promise<{ photos: { name: string; data: Buffer }[]; prompt?: string }> {
  const shot = (await project.readShots(root, metaFor(root), sceneId).catch(() => [])).find((s) => s.id === shotId)
  if (!shot) return { photos: [] }
  const refs = [...new Set([shot.firstFrame, ...(shot.refPhotos ?? [])])].filter(
    (r): r is string => !!r && REF_PHOTO.test(r) && splitRef(r).kind === 'characters'
  )
  const photos: { name: string; data: Buffer }[] = []
  for (const ref of refs.slice(0, 2)) {
    const { group, file } = splitRef(ref)
    const data = await fs.readFile(path.join(root, 'Photos', 'Characters', path.basename(group), path.basename(file))).catch(() => null)
    const img = data ? nativeImage.createFromBuffer(data) : null
    if (!img || img.isEmpty()) continue
    const { width, height } = img.getSize()
    const scale = Math.min(1, 1280 / Math.max(width, height))
    const out = scale < 1 ? img.resize({ width: Math.round(width * scale), height: Math.round(height * scale), quality: 'good' }) : img
    photos.push({ name: `photo${photos.length + 1}.jpg`, data: out.toJPEG(90) })
  }
  return { photos, ...(shot.prompt?.trim() ? { prompt: shot.prompt.trim() } : {}) }
}
const upscaler = new UpscaleService({
  fetch: (url, init) => net.fetch(url, init),
  encrypt: (t) => (safeStorage.isEncryptionAvailable() ? safeStorage.encryptString(t).toString('base64') : `plain:${Buffer.from(t).toString('base64')}`),
  decrypt: (b) => (b.startsWith('plain:') ? Buffer.from(b.slice(6), 'base64').toString('utf8') : safeStorage.decryptString(Buffer.from(b, 'base64'))),
  readSettings: async () => (await readSettings()).upscale ?? {},
  writeSettings: async (u) => writeSettings({ ...(await readSettings()), upscale: u }),
  runpodKey,
  falKey: async () => {
    const k = (await readSettings()).video?.falKey
    if (!k) return null
    return (
      (k.startsWith('plain:') ? Buffer.from(k.slice(6), 'base64').toString('utf8') : safeStorage.decryptString(Buffer.from(k, 'base64'))).replace(/\s+/g, '') ||
      null
    )
  },
  trayAppSettings: () => readTrayAppSettings(process.env.APPDATA),
  progress: (p) => sendAll('upscaleProgress', p),
  tempFile: (ext) => cacheFile(ext)
})

// The phone camera page and its link (see phone.ts).
const phone = new PhoneLink({
  dir: app.getPath('userData'),
  page: () => fs.readFile(path.join(app.getAppPath(), 'resources', 'phone', 'index.html'), 'utf8'),
  onMessage: (msg) => sendAll('phoneMessage', msg),
  onStatus: (connected) => sendAll('phoneStatus', connected)
})

const IMAGE_TYPES: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' }
const mediaUrl = (file: string, stamp = ''): string =>
  `media://file/${Buffer.from(file).toString('base64url')}${stamp ? `?v=${encodeURIComponent(stamp)}` : ''}`

function sceneFileName(root: string, sceneId: string): string {
  const node = findNode(metaFor(root).binder, sceneId)
  if (!node || node.kind !== 'scene' || !node.file) throw new Error('Scene not found')
  return node.file
}

/** The location bible and character folders, with addresses the window can show. */
async function photoList(root: string): Promise<PhotoLibrary> {
  const out = { locations: [], characters: [] } as PhotoLibrary
  for (const kind of ['locations', 'characters'] as const) {
    for (const g of await photos.listGroups(root, kind)) {
      const dir = path.join(photos.kindDir(root, kind), g.name)
      out[kind].push({ name: g.name, notes: g.notes, photos: g.photos.map((f) => ({ file: f, url: mediaUrl(path.join(dir, f)) })) })
    }
  }
  return out
}

async function referenceList(root: string, sceneId: string): Promise<{ file: string; url: string }[]> {
  const dir = referencesDir(root, sceneFileName(root, sceneId))
  const out: { file: string; url: string }[] = []
  for (const f of await listReferenceFiles(root, sceneFileName(root, sceneId))) {
    const st = await fs.stat(path.join(dir, f)).catch(() => null)
    out.push({ file: f, url: mediaUrl(path.join(dir, f), String(st?.mtimeMs ?? '')) })
  }
  return out
}

// The Update app button: the desktop shortcut runs the code folder itself, so updating is a
// git fast-forward, a rebuild of out/ and a restart. In dev (electron-vite dev) hot reload
// already serves the new code, so there is no build step.
const devMode = !!process.env['ELECTRON_RENDERER_URL']
const updater = new AppUpdater(app.getAppPath(), { build: !devMode, progress: (p) => sendAll('appUpdateProgress', p) })

function registerUpdateIpc(): void {
  ipcMain.handle('appUpdateStatus', () => updater.status())
  ipcMain.handle('appUpdate', async () => {
    const updated = await updater.update()
    if (updated && !devMode) {
      // Quit normally (Blender, the phone page and the agent shut down), then start again.
      app.relaunch()
      setTimeout(() => app.quit(), 300)
    }
    return updated
  })
}

function registerAgentIpc(): void {
  ipcMain.handle('agentState', () => hub.getState())
  ipcMain.handle('agentSettings', () => hub.settings())
  ipcMain.handle('agentUpdateSettings', (_e, patch) => hub.updateSettings(patch))
  ipcMain.handle('agentSetKey', (_e, provider: ProviderId, key: string | null) => hub.setKey(provider, key))
  ipcMain.handle('agentModels', (_e, provider: ProviderId) => hub.models(provider))
  ipcMain.handle('claudeStatus', () => hub.claudeStatus())
  ipcMain.handle('phoneStart', () => phone.start())
  ipcMain.handle('phoneStop', () => phone.stop())
  ipcMain.on('phoneSend', (_e, msg: unknown) => phone.send(msg))
  ipcMain.handle('claudeLogin', () => hub.claudeLogin())
  ipcMain.handle('agentSetActive', (_e, root: string | null, sceneId: string | null) => hub.setActive(root, sceneId))
  ipcMain.handle('agentNewChat', () => hub.newChat())
  ipcMain.handle('agentStop', () => hub.stop())
  ipcMain.handle('agentSend', async (_e, root: string, text: string, attach: { sceneId: string; file: string }[] = []) => {
    const images: { mime: string; data: string; url: string }[] = []
    for (const a of attach.slice(0, 4)) {
      const name = path.basename(a.file)
      const full = path.join(referencesDir(root, sceneFileName(root, a.sceneId)), name)
      const mime = IMAGE_TYPES[path.extname(name).toLowerCase()]
      if (!mime) continue
      const data = await fs.readFile(full)
      if (data.length > 5 * 1024 * 1024) throw new Error(`${name} is over 5 MB, too big to send to an agent`)
      images.push({ mime, data: data.toString('base64'), url: mediaUrl(full) })
    }
    // Runs in the background; the panel follows along through agentState.
    void hub.send(text, images).catch((e) => sendAll('agentError', e instanceof Error ? e.message : String(e)))
  })
  ipcMain.handle('proposalResolve', (_e, id: string, verdict: 'accept' | 'reject', appliedLocally: boolean) => hub.resolve(id, verdict, appliedLocally))

  ipcMain.handle('videoSettings', () => video.settings())
  ipcMain.handle('videoUpdateSettings', async (_e, patch) => {
    const view = await video.update(patch ?? {})
    if (patch?.falKey !== undefined || patch?.falBillingKey !== undefined) sendAll('falBalanceStale', null)
    return view
  })
  ipcMain.handle('falBalance', () => video.balance())
  ipcMain.handle('videoCost', (_e, shot) => video.cost(shot))
  ipcMain.handle('videoCheckLtx', () => video.checkLtx())
  ipcMain.handle('falModels', (_e, refresh?: boolean) => falModels.list(!!refresh))
  ipcMain.handle('falSpec', (_e, id: string) => falModels.spec(id))
  ipcMain.handle('falPickFile', async (e, root: string, media: FalMedia) => {
    metaFor(root)
    const extensions = MEDIA_TYPES[media] ?? MEDIA_TYPES.file
    const res = await dialog.showOpenDialog(BrowserWindow.fromWebContents(e.sender)!, {
      title: media === 'audio' ? 'Pick a sound file' : media === 'video' ? 'Pick a video' : media === 'image' ? 'Pick a picture' : 'Pick a file',
      properties: ['openFile'],
      filters: [{ name: 'Files it takes', extensions }]
    })
    const src = res.canceled ? undefined : res.filePaths[0]
    if (!src) return null
    return photos.addMedia(root, src, extensions)
  })
  ipcMain.handle('videoGenerate', (_e, root: string, sceneId: string, shotId: string) => video.generate(root, sceneId, shotId))
  ipcMain.handle('videoWritePrompt', (_e, root: string, sceneId: string, shotId: string) => video.writePrompt(root, sceneId, shotId))
  ipcMain.handle('videoCancelPrompt', (_e, shotId: string) => video.cancelPrompt(shotId))
  ipcMain.handle('videoCancel', (_e, shotId?: string) => {
    video.cancel(shotId)
    // The guide render may still be running in Blender.
    if (jobs.size) bridge?.kill()
  })

  ipcMain.handle('listReferences', (_e, root: string, sceneId: string) => referenceList(root, sceneId))
  // Photos: location bible and character folders.
  const kindOf = (k: unknown): photos.PhotoKind => {
    if (!photos.isKind(k)) throw new Error('Unknown photo folder')
    return k
  }
  ipcMain.handle('photosList', (_e, root: string) => photoList(root))
  ipcMain.handle('photosAddGroup', async (_e, root: string, kind: unknown, name: string) => (await photos.addGroup(root, kindOf(kind), name), photoList(root)))
  ipcMain.handle(
    'photosRenameGroup',
    async (_e, root: string, kind: unknown, from: string, to: string) => (await photos.renameGroup(root, kindOf(kind), from, to), photoList(root))
  )
  ipcMain.handle(
    'photosRemoveGroup',
    async (_e, root: string, kind: unknown, name: string) => (await photos.removeGroup(root, kindOf(kind), name), photoList(root))
  )
  ipcMain.handle(
    'photosSetNotes',
    async (_e, root: string, kind: unknown, name: string, notes: string) => (await photos.setNotes(root, kindOf(kind), name, notes), photoList(root))
  )
  ipcMain.handle(
    'photosRemove',
    async (_e, root: string, kind: unknown, name: string, file: string) => (await photos.removePhoto(root, kindOf(kind), name, file), photoList(root))
  )
  ipcMain.handle('photosImport', async (e, root: string, kind: unknown, name: string, paths?: string[]) => {
    let files = paths ?? []
    if (!paths) {
      const res = await dialog.showOpenDialog(BrowserWindow.fromWebContents(e.sender)!, {
        title: 'Add photos',
        properties: ['openFile', 'multiSelections'],
        filters: [{ name: 'Pictures', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif'] }]
      })
      if (res.canceled) return photoList(root)
      files = res.filePaths
    }
    await photos.importPhotos(root, kindOf(kind), name, files)
    return photoList(root)
  })
  ipcMain.handle('importReferences', async (e, root: string, sceneId: string, paths?: string[]) => {
    let files = paths ?? []
    if (!paths) {
      const win = BrowserWindow.fromWebContents(e.sender)!
      const res = await dialog.showOpenDialog(win, {
        title: 'Import reference pictures',
        properties: ['openFile', 'multiSelections'],
        filters: [{ name: 'Pictures', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif'] }]
      })
      if (res.canceled) return referenceList(root, sceneId)
      files = res.filePaths
    }
    const dir = referencesDir(root, sceneFileName(root, sceneId))
    await fs.mkdir(dir, { recursive: true })
    for (const src of files.slice(0, 50)) {
      const ext = path.extname(src).toLowerCase()
      if (!IMAGE_TYPES[ext]) continue
      const base =
        path
          .basename(src, path.extname(src))
          .replace(/[\\/:*?"<>|]/g, '_')
          .slice(0, 80) || 'reference'
      let name = `${base}${ext}`
      for (
        let i = 2;
        await fs.stat(path.join(dir, name)).then(
          () => true,
          () => false
        );
        i++
      )
        name = `${base} ${i}${ext}`
      await fs.copyFile(src, path.join(dir, name))
    }
    return referenceList(root, sceneId)
  })
  ipcMain.handle('removeReference', async (_e, root: string, sceneId: string, file: string) => {
    const name = path.basename(file)
    const src = path.join(referencesDir(root, sceneFileName(root, sceneId)), name)
    const dest = path.join(root, 'Trash', 'References', sceneFileName(root, sceneId))
    await fs.mkdir(dest, { recursive: true })
    await fs.rename(src, path.join(dest, `${new Date().toISOString().replace(/[:.]/g, '-')} ${name}`))
    return referenceList(root, sceneId)
  })
}

function registerIpc(): void {
  registerAgentIpc()
  registerUpdateIpc()
  ipcMain.handle('recentProjects', () => recent())

  ipcMain.handle('chooseFolder', async (e) => {
    const win = BrowserWindow.fromWebContents(e.sender)!
    const res = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'] })
    return res.canceled ? null : res.filePaths[0]
  })

  ipcMain.handle('createProject', async (_e, parentDir: string, name: string) => {
    const info = await project.createProject(parentDir, name)
    open.set(info.root, info.meta)
    await remember(info.root)
    return info
  })

  ipcMain.handle('openProject', async (e, root?: string) => {
    let dir = root
    if (!dir) {
      const win = BrowserWindow.fromWebContents(e.sender)!
      const res = await dialog.showOpenDialog(win, { title: 'Open a Video Generating App project folder', properties: ['openDirectory'] })
      if (res.canceled) return null
      dir = res.filePaths[0]
    }
    if (!(await project.isProject(dir))) return { notProject: dir }
    const info = await project.loadProject(dir)
    open.set(info.root, info.meta)
    await remember(info.root)
    // Clips that were still being made when the app closed: carries on by itself, reporting through videoProgress.
    void video.resume(info.root).catch((err) => console.error('Could not pick up unfinished clips', err))
    return info
  })

  ipcMain.handle('initProject', async (_e, dir: string) => {
    const info = await project.initProject(dir)
    open.set(info.root, info.meta)
    await remember(info.root)
    return info
  })

  ipcMain.handle('saveProject', (_e, root: string, meta: ProjectMeta) =>
    serial(root, async () => {
      const before = metaFor(root)
      const incoming = project.carryFiles(before, meta)
      await project.trashOrphans(root, before, incoming)
      const saved = await project.saveProject(root, incoming)
      open.set(root, saved)
      return saved
    })
  )

  ipcMain.handle('readScene', (_e, root: string, id: string) => serial(root, () => project.readScene(root, metaFor(root), id)))
  ipcMain.handle('writeScene', (_e, root: string, id: string, md: string) => serial(root, () => project.writeScene(root, metaFor(root), id, md)))

  ipcMain.handle('readShots', (_e, root: string, id: string) => serial(root, () => project.readShots(root, metaFor(root), id)))
  ipcMain.handle('writeShots', (_e, root: string, id: string, shots: Shot[]) => serial(root, () => project.writeShots(root, metaFor(root), id, shots)))

  ipcMain.handle('exportShots', async (e, root: string, id: string, format: 'csv' | 'pdf') => {
    const meta = metaFor(root)
    const node = findNode(meta.binder, id)
    if (!node?.file) throw new Error('Scene not found')
    const shots = await serial(root, () => project.readShots(root, meta, id))
    const n = project.sceneNumber(meta, id)
    const win = BrowserWindow.fromWebContents(e.sender)!
    const res = await dialog.showSaveDialog(win, {
      title: 'Export shot list',
      defaultPath: path.join(root, 'Scenes', node.file, `${node.file} shot list.${format}`),
      filters: format === 'csv' ? [{ name: 'CSV', extensions: ['csv'] }] : [{ name: 'PDF', extensions: ['pdf'] }]
    })
    if (res.canceled || !res.filePath) return null
    if (format === 'csv') {
      // A byte-order mark so Excel reads accented characters correctly.
      await project.writeFileAtomic(res.filePath, '\ufeff' + shotsToCsv(n, shots))
    } else {
      const html = shotsToHtml(meta.name, n, node.title, shots)
      const pdfWin = new BrowserWindow({ show: false, webPreferences: { javascript: false, sandbox: true } })
      try {
        await pdfWin.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html))
        const pdf = await pdfWin.webContents.printToPDF({ pageSize: 'A4', landscape: true, printBackground: true })
        await fs.writeFile(res.filePath, pdf)
      } finally {
        pdfWin.destroy()
      }
    }
    return res.filePath
  })

  ipcMain.handle('blenderStatus', () => blenderStatus())

  ipcMain.handle('blenderStart', async () => {
    const b = await getBridge()
    if (!b) return { state: 'missing' } satisfies BlenderStatus
    await b.start().catch(() => undefined)
    return blenderStatus()
  })

  ipcMain.handle('blenderChoose', async (e) => {
    const win = BrowserWindow.fromWebContents(e.sender)!
    const res = await dialog.showOpenDialog(win, {
      title: 'Find Blender',
      properties: ['openFile'],
      filters: process.platform === 'win32' ? [{ name: 'Blender', extensions: ['exe'] }] : undefined
    })
    if (res.canceled || !res.filePaths[0]) return blenderStatus()
    let chosen = res.filePaths[0]
    if (process.platform === 'darwin' && chosen.endsWith('.app')) chosen = path.join(chosen, 'Contents', 'MacOS', 'Blender')
    if (!/blender/i.test(path.basename(chosen))) throw new Error('That file is not Blender. Choose blender.exe in the Blender folder.')
    await bridge?.stop()
    bridge = null
    await writeSettings({ ...(await readSettings()), blenderPath: chosen })
    return blenderStatus()
  })

  /** Opens (or creates) the scene's Blender set and returns it as glTF for the preview; null without Blender. */
  ipcMain.handle('loadSet', async (_e, root: string, sceneId: string) => {
    const b = await getBridge()
    if (!b) return null
    const out = cacheFile('glb')
    try {
      await serial(root, async () => {
        const blend = setPath(root, sceneId)
        await b.request('export_glb', { blend, starter: STARTER_SET, out }, 120_000)
      })
      return new Uint8Array(await fs.readFile(out))
    } finally {
      await fs.rm(out, { force: true })
    }
  })

  /** Writes every shot's camera keys into the scene's .blend as SF_<label> cameras. */
  ipcMain.handle('syncCameras', (_e, root: string, sceneId: string) => syncCamerasFor(root, sceneId))

  /** Renders one frame from a camera key in Blender and returns it as a PNG data URL. */
  ipcMain.handle('renderFrame', async (_e, root: string, sceneId: string, rawKey: CamKey) => {
    const r = await renderFrameFor(root, sceneId, rawKey)
    return { image: `data:image/png;base64,${r.png.toString('base64')}`, engine: r.engine }
  })

  ipcMain.handle('listTakes', (_e, root: string, sceneId: string) =>
    serial(root, async () => withUrl(root, sceneId, await project.readTakes(root, metaFor(root), sceneId)))
  )

  /** Mirrors the shot cameras into Blender and renders one shot's move to a temporary .mp4, which `use` then files. */
  async function renderShotMove<T>(
    root: string,
    sceneId: string,
    shotId: string,
    q: TakeQuality | 'quick',
    use: (r: { file: string; engine: string; label: string; camera: ShotCamera }) => Promise<T>
  ): Promise<T> {
    const b = await getBridge()
    if (!b) throw new Error('Blender is not installed, or Video Generating App cannot find it')
    // Mirror the cameras first, so the render uses the shot's latest keys.
    const { blend, label, camera } = await serial(root, async () => {
      const meta = metaFor(root)
      const n = project.sceneNumber(meta, sceneId)
      const shots = await project.readShots(root, meta, sceneId)
      const i = shots.findIndex((s) => s.id === shotId)
      if (i < 0) throw new Error('That shot is no longer in the list')
      if (!shots[i].camera) throw new Error("Set the shot's camera start in the 3D preview first")
      const list = shots.map((s, j) => ({ id: s.id, label: shotLabel(n, j), length: s.length, camera: s.camera })).filter((s) => s.camera)
      const blend = setPath(root, sceneId)
      await b.request('sync_cameras', { blend, starter: STARTER_SET, shots: list }, 60_000)
      return { blend, label: shotLabel(n, i), camera: shots[i].camera! }
    })
    // Render into the temp folder, then file it into the scene's current folder (it may have been renamed meanwhile).
    const job = Math.random().toString(36).slice(2, 10)
    const outDir = path.join(cacheDir(), `take-${job}`)
    jobs.set(job, { sceneId, shotId })
    const render = (engine?: string): Promise<{ file: string; engine: string }> =>
      b.request('render_take', { blend, starter: STARTER_SET, camera: `SF_${label}`, out_dir: outDir, quality: q, engine, job }, 4 * 3600_000)
    try {
      let result: { file: string; engine: string }
      // Draft and quick use Workbench, which runs on integrated graphics even where EEVEE crashes.
      const workbench = q === 'draft' || q === 'quick'
      const broken = workbench ? workbenchBroken : eeveeBroken
      try {
        result = await render(process.env.STORYFRAME_TEST_RENDER_ENGINE || (broken ? 'CYCLES' : undefined))
      } catch (err) {
        // A GPU engine (EEVEE or Workbench) crashed Blender: fall back to Cycles on the CPU.
        if (broken || !/Blender stopped \(exit code (?!0|null|none)/.test(String(err))) throw err
        if (workbench) workbenchBroken = true
        else markEeveeBroken()
        result = await render('CYCLES')
      }
      // Blender writes the MP4's index last; put it first so video tools can read the length.
      if (/\.(mp4|mov)$/i.test(result.file)) await fs.writeFile(result.file, faststart(await fs.readFile(result.file)))
      return await use({ ...result, label, camera })
    } finally {
      jobs.delete(job)
      for (const w of BrowserWindow.getAllWindows()) w.webContents.send('renderProgress', null)
      await fs.rm(outDir, { recursive: true, force: true })
    }
  }

  ipcMain.handle('renderTake', async (_e, root: string, sceneId: string, shotId: string, quality: TakeQuality) => {
    const q: TakeQuality = quality === 'final' ? 'final' : 'draft'
    return renderShotMove(root, sceneId, shotId, q, async ({ file, engine, label }) => {
      const take = await serial(root, () => project.addTake(root, metaFor(root), sceneId, { shotId, label, quality: q, engine }, file))
      return withUrl(root, sceneId, [take])[0]
    })
  })

  // Export a shot as one folder an AI video generator (or the agent driving one) can load:
  // Scenes/<scene>/Shots/<label>/ with animation.mp4, first_frame.png, last_frame.png (optional) and shot.json.
  exportShotFor = async (root: string, sceneId: string, shotId: string, opts: { lastStill?: boolean; quality?: ExportQuality }) => {
    const q: ExportQuality = opts?.quality === 'final' ? 'final' : 'quick'
    return renderShotMove(root, sceneId, shotId, q, async ({ file, label, camera, engine }) => {
      const stills: [string, CamKey][] = [['first_frame.png', camera.start]]
      if (opts?.lastStill) stills.push(['last_frame.png', camera.end ?? camera.start])
      const rendered: [string, Buffer][] = []
      for (const [name, key] of stills) rendered.push([name, (await renderFrameFor(root, sceneId, key)).png])
      return serial(root, async () => {
        const meta = metaFor(root)
        const node = findNode(meta.binder, sceneId)
        const shot = (await project.readShots(root, meta, sceneId)).find((s) => s.id === shotId)
        const dir = shotExportDir(root, sceneId, label)
        await fs.mkdir(dir, { recursive: true })
        const locked: string[] = []
        const put = async (name: string, data: Buffer): Promise<string> => {
          const r = await writeShotFile(dir, name, data)
          if (r !== name) locked.push(name)
          return r
        }
        const files: Record<string, string> = { animation: await put('animation.mp4', await fs.readFile(file)) }
        for (const [name, png] of rendered) files[name.replace('.png', '')] = await put(name, png)
        // A last frame from an earlier export would no longer match.
        if (!opts?.lastStill) await fs.rm(path.join(dir, 'last_frame.png'), { force: true }).catch(() => undefined)
        const info = {
          format: 1,
          project: meta.name,
          scene: { number: project.sceneNumber(meta, sceneId), title: node?.title ?? '', synopsis: node?.kind === 'scene' ? (node.synopsis ?? '') : '' },
          shot: {
            label,
            description: shot?.description ?? '',
            type: shot?.type ?? '',
            lens_mm: shot?.lens ?? camera.start.lens,
            move: shot?.move ?? '',
            length_seconds: shot?.length ?? 0,
            notes: shot?.notes ?? '',
            script_line: shot?.quote ?? ''
          },
          camera: { start: camera.start, end: camera.end ?? null, recorded_by_hand: !!camera.path, units: 'Blender metres, Z up' },
          video: { width: 1280, height: 720, fps: 24, aspect: '16:9', quality: q, engine },
          files,
          exported_at: new Date().toISOString()
        }
        const json = await writeShotFile(dir, 'shot.json', Buffer.from(JSON.stringify(info, null, 2)))
        if (json !== 'shot.json') locked.push('shot.json')
        return { folder: dir, files: [...Object.values(files), json], locked }
      })
    })
  }
  ipcMain.handle('exportShot', (_e, root: string, sceneId: string, shotId: string, opts: { lastStill?: boolean; quality?: ExportQuality }) =>
    exportShotFor(root, sceneId, shotId, opts)
  )

  ipcMain.handle('revealExport', async (_e, root: string, sceneId: string, label: string) => {
    if (!/^[A-Za-z0-9]+$/.test(label)) return
    await shell.openPath(shotExportDir(root, sceneId, label))
  })

  ipcMain.handle('cancelRender', () => {
    if (jobs.size) bridge?.kill()
  })

  ipcMain.handle('approveTake', (_e, root: string, sceneId: string, file: string) =>
    serial(root, async () => withUrl(root, sceneId, await project.approveTake(root, metaFor(root), sceneId, file)))
  )
  ipcMain.handle('rejectTake', (_e, root: string, sceneId: string, file: string) =>
    serial(root, async () => withUrl(root, sceneId, await project.rejectTake(root, metaFor(root), sceneId, file)))
  )
  ipcMain.handle('revealTake', async (_e, root: string, sceneId: string, file: string, upscaled?: boolean) => {
    const t = (await project.readTakes(root, metaFor(root), sceneId)).find((x) => x.file === file)
    if (t)
      shell.showItemInFolder(
        upscaled && t.upscaled ? project.upscaledTakePath(root, metaFor(root), sceneId, t) : project.takePath(root, metaFor(root), sceneId, t)
      )
  })

  ipcMain.handle('upscaleSettings', () => upscaler.settings())
  ipcMain.handle('upscaleUpdateSettings', (_e, patch) => upscaler.update(patch ?? {}))
  ipcMain.handle('upscaleTake', async (_e, root: string, sceneId: string, file: string, engine?: 'topaz' | 'seedvr2' | 'realesrgan') => {
    const t = (await project.readTakes(root, metaFor(root), sceneId)).find((x) => x.file === file)
    if (!t) throw new Error('That take is no longer there')
    const src = project.takePath(root, metaFor(root), sceneId, t)
    // Saved beside the take; a take approved meanwhile takes its 4K copy along (see approveTake).
    const tmpDest = cacheFile('mp4')
    await upscaler
      .upscale(src, tmpDest, file, sceneId, { ...(engine ? { engine } : {}), frames: await framePhotos(root, sceneId, t.shotId) })
      .finally(() => sendAll('falBalanceStale', null))
    let faceError = ''
    if ((await upscaler.settings()).fixFaces) {
      // Faces after the upscale: at 4K a far-off face is three times as tall, so the redraw has
      // room for eyes and a mouth, and nothing sharpens it afterwards. The worker cuts a window
      // round the small-face stretch and puts it back (workers/face-refine-pod/window.py).
      const fixed = cacheFile('mp4')
      const status = (text: string): void => sendAll('upscaleProgress', { sceneId, key: file, text })
      try {
        await faceRefiner.refine({ src: tmpDest, dest: fixed, ...(await facePhotos(root, sceneId, t.shotId)) }, file, status)
        await fs.copyFile(fixed, tmpDest)
      } catch (e) {
        // The 4K copy is paid for and good: keep it, and say the faces were left as they were.
        faceError = e instanceof Error ? e.message : String(e)
      } finally {
        status('')
        await fs.rm(fixed, { force: true })
      }
    }
    return serial(root, async () => {
      const now = (await project.readTakes(root, metaFor(root), sceneId)).find((x) => x.file === file)
      if (!now) {
        await fs.rm(tmpDest, { force: true })
        throw new Error('The take was removed while it was being upscaled')
      }
      const dest = project.upscaledTakePath(root, metaFor(root), sceneId, now)
      await fs.copyFile(tmpDest, dest)
      await fs.rm(tmpDest, { force: true })
      if (faceError && faceError !== 'Cancelled') throw new Error(`The 4K copy is saved, but its faces were not fixed. ${faceError}`)
      return withUrl(root, sceneId, await project.readTakes(root, metaFor(root), sceneId))
    })
  })
  ipcMain.handle('upscaleCancel', (_e, file?: string) => {
    faceRefiner.cancel(file)
    upscaler.cancel(file)
  })

  ipcMain.handle('revealInFolder', async (_e, root: string, id?: string) => {
    const node = id ? findNode(metaFor(root).binder, id) : undefined
    const target = node?.file ? path.join(root, 'Scenes', node.file) : root
    await shell.openPath(target)
  })
}

function isPopout(url: string, page: string): boolean {
  try {
    const u = new URL(url)
    const p = new URL(page)
    return u.protocol === p.protocol && u.host === p.host && u.pathname === new URL('popout.html', p).pathname
  } catch {
    return false
  }
}

function createWindow(): void {
  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 960,
    minHeight: 600,
    backgroundColor: '#16171A',
    title: 'Video Generating App',
    icon: path.join(__dirname, '../../resources/icon.png'),
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false
    }
  })
  // Links open in the system browser, never inside the app window.
  win.webContents.setWindowOpenHandler(({ url }) => {
    // A popped-out panel: the app's own empty popout page, drawn into by the main window.
    if (isPopout(url, win.webContents.getURL())) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          backgroundColor: '#16171A',
          title: 'Video Generating App',
          icon: path.join(__dirname, '../../resources/icon.png'),
          autoHideMenuBar: true,
          webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false }
        }
      }
    }
    if (/^https?:\/\//.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  if (process.env.ELECTRON_RENDERER_URL) void win.loadURL(process.env.ELECTRON_RENDERER_URL)
  else void win.loadURL(`${APP_ORIGIN}/index.html`)
}

/**
 * The built interface is served from app://storyframe rather than file://, so it has a real origin:
 * popped-out panels need one, and the page cannot read other files on disk.
 */
const APP_ORIGIN = 'app://storyframe'
protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true } },
  { scheme: 'media', privileges: { standard: true, secure: true, stream: true, supportFetchAPI: true, corsEnabled: true } }
])

function serveRenderer(): void {
  const base = path.resolve(__dirname, '../renderer')
  protocol.handle('app', (req) => {
    const url = new URL(req.url)
    const file = path.resolve(base, '.' + decodeURIComponent(url.pathname))
    if (url.host !== 'storyframe' || (file !== base && !file.startsWith(base + path.sep))) return new Response('Not found', { status: 404 })
    return net.fetch(pathToFileURL(file).toString())
  })
  // Plays take videos, and only .mp4 files inside an open project's Scenes folder.
  protocol.handle('media', async (req) => {
    const url = new URL(req.url)
    let file = ''
    try {
      file = path.resolve(Buffer.from(url.pathname.slice(1), 'base64url').toString('utf8'))
    } catch {
      /* bad address */
    }
    const ext = path.extname(file).toLowerCase()
    const allowed =
      (url.host === 'take' || url.host === 'file') &&
      (ext === '.mp4' || !!IMAGE_TYPES[ext]) &&
      [...open.keys()].some((r) => ['Scenes', 'Photos'].some((d) => file.startsWith(path.join(path.resolve(r), d) + path.sep)))
    if (!allowed) return new Response('Not found', { status: 404 })
    const res = await net.fetch(pathToFileURL(file).toString(), { headers: req.headers })
    // The 3D preview draws photos into the phone's frames, which needs them to be CORS-readable.
    const headers = new Headers(res.headers)
    headers.set('Access-Control-Allow-Origin', '*')
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers })
  })
}

// Groups the taskbar button under Video Generating App's own icon on Windows.
if (process.platform === 'win32') app.setAppUserModelId('com.storyframe.app')

// One copy at a time: a second launch focuses the open window, so two copies never edit the same project.
if (!app.requestSingleInstanceLock()) app.quit()
app.on('second-instance', () => {
  const win = BrowserWindow.getAllWindows()[0]
  if (!win) return
  if (win.isMinimized()) win.restore()
  win.focus()
})

app.whenReady().then(() => {
  serveRenderer()
  registerIpc()
  void hub.init()
  void readSettings().then((s) => void (eeveeBroken ||= !!s.eeveeBroken))
  createWindow()
  if (process.platform === 'win32') renameOldShortcut(app.getPath('desktop'), app.getAppPath(), (file) => shell.readShortcutLink(file).args ?? '')
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('before-quit', () => {
  void hub.shutdown()
  void upscaler.shutdown()
  void faceRefiner.shutdown()
  void phone.stop()
  void bridge?.stop()
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
