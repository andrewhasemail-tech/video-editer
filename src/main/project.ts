import { promises as fs } from 'node:fs'
import path from 'node:path'
import { countWords, findNode, listScenes, newId, sceneFileName } from '../shared/binder'
import { parseShotFile, serializeShotFile, type Shot } from '../shared/shots'
import type { BinderNode, ProjectInfo, ProjectMeta, Take, TakeQuality } from '../shared/types'

/**
 * Project folder layout (one folder per project):
 *
 *   project.json            binder, saved layouts
 *   Draft/<NN Title>.md     scene text
 *   Scenes/<NN Title>/      shots.json, references/, Approved/
 *   Research/
 *   Trash/                  scenes removed from the binder
 */
export const META_FILE = 'project.json'

async function exists(p: string): Promise<boolean> {
  try {
    await fs.access(p)
    return true
  } catch {
    return false
  }
}

/** Writes through a temporary file and a rename, so a crash never leaves half a file. */
export async function writeFileAtomic(file: string, data: string): Promise<void> {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  await fs.writeFile(tmp, data, 'utf8')
  await fs.rename(tmp, file)
}

export function defaultMeta(name: string): ProjectMeta {
  const act = newId()
  return {
    format: 1,
    name,
    binder: [
      {
        id: newId(),
        kind: 'folder',
        title: 'Draft',
        children: [{ id: act, kind: 'folder', title: 'Act One', children: [{ id: newId(), kind: 'scene', title: 'Scene 1' }] }]
      },
      { id: newId(), kind: 'folder', title: 'Characters', children: [] },
      { id: newId(), kind: 'folder', title: 'Locations', children: [] }
    ],
    layouts: {}
  }
}

export async function createProject(parentDir: string, name: string): Promise<ProjectInfo> {
  const clean = name.trim()
  if (!clean) throw new Error('Give the project a name')
  if (/[\\/:*?"<>|]/.test(clean)) throw new Error('Project names cannot contain \\ / : * ? " < > |')
  const root = path.join(parentDir, clean)
  if (await exists(root)) {
    const entries = await fs.readdir(root)
    if (entries.length > 0) throw new Error(`A folder named "${clean}" already exists there and is not empty`)
  }
  await fs.mkdir(root, { recursive: true })
  for (const dir of ['Draft', 'Scenes', 'Research']) await fs.mkdir(path.join(root, dir), { recursive: true })
  const meta = await saveProject(root, defaultMeta(clean))
  return { root, meta, wordCounts: await readWordCounts(root, meta) }
}

/** True when the folder holds a project.json, i.e. is a Video Generating App project. */
export async function isProject(root: string): Promise<boolean> {
  return exists(path.join(root, META_FILE))
}

/**
 * Turns an existing folder into a project, named after the folder. Files already there are left alone;
 * only project.json and the Draft, Scenes and Research folders are added.
 */
export async function initProject(root: string): Promise<ProjectInfo> {
  if (await exists(path.join(root, META_FILE))) throw new Error('This folder is already a Video Generating App project')
  for (const dir of ['Draft', 'Scenes']) {
    const p = path.join(root, dir)
    if ((await exists(p)) && (await fs.readdir(p)).length > 0)
      throw new Error(`This folder already has a ${dir} folder with files in it. Create the project in a new folder instead.`)
  }
  for (const dir of ['Draft', 'Scenes', 'Research']) await fs.mkdir(path.join(root, dir), { recursive: true })
  const meta = await saveProject(root, defaultMeta(path.basename(root) || 'Untitled'))
  return { root, meta, wordCounts: await readWordCounts(root, meta) }
}

export async function loadProject(root: string): Promise<ProjectInfo> {
  const raw = await fs.readFile(path.join(root, META_FILE), 'utf8')
  const meta = JSON.parse(raw) as ProjectMeta
  if (meta.format !== 1 || !Array.isArray(meta.binder)) throw new Error('This folder is not a Video Generating App project')
  meta.layouts ??= {}
  const synced = await saveProject(root, meta)
  return { root, meta: synced, wordCounts: await readWordCounts(root, synced) }
}

/**
 * Brings the files on disk in line with the binder, then writes project.json.
 * Scenes are numbered in reading order, so adding, moving or renaming a scene renames its
 * Draft file and Scenes folder. Renames go through temporary names so two scenes can swap.
 */
export async function saveProject(root: string, meta: ProjectMeta): Promise<ProjectMeta> {
  const draft = path.join(root, 'Draft')
  const scenesDir = path.join(root, 'Scenes')
  await fs.mkdir(draft, { recursive: true })
  await fs.mkdir(scenesDir, { recursive: true })

  const next: ProjectMeta = structuredClone(meta)
  const scenes = listScenes(next.binder)
  const moves: { node: BinderNode; from?: string; to: string }[] = scenes.map((node, i) => ({
    node,
    from: node.file,
    to: sceneFileName(i, node.title, scenes.length)
  }))

  // Phase 1: move every renamed scene's files to a temporary name.
  const stamp = `.moving-${Date.now()}`
  for (const m of moves) {
    if (!m.from || m.from === m.to) continue
    const mdFrom = path.join(draft, `${m.from}.md`)
    const dirFrom = path.join(scenesDir, m.from)
    if (await exists(mdFrom)) await fs.rename(mdFrom, path.join(draft, `${m.node.id}${stamp}.md`))
    if (await exists(dirFrom)) await fs.rename(dirFrom, path.join(scenesDir, `${m.node.id}${stamp}`))
  }
  // Phase 2: temporary names to final names, and create whatever is missing.
  for (const m of moves) {
    const mdTmp = path.join(draft, `${m.node.id}${stamp}.md`)
    const dirTmp = path.join(scenesDir, `${m.node.id}${stamp}`)
    const md = path.join(draft, `${m.to}.md`)
    const dir = path.join(scenesDir, m.to)
    if (await exists(mdTmp)) await fs.rename(mdTmp, md)
    if (await exists(dirTmp)) await fs.rename(dirTmp, dir)
    if (!(await exists(md))) await fs.writeFile(md, '', 'utf8')
    await fs.mkdir(path.join(dir, 'references'), { recursive: true })
    await fs.mkdir(path.join(dir, 'Approved'), { recursive: true })
    const shots = path.join(dir, 'shots.json')
    if (!(await exists(shots))) await fs.writeFile(shots, JSON.stringify({ format: 1, shots: [] }, null, 2) + '\n', 'utf8')
    m.node.file = m.to
  }

  await writeFileAtomic(path.join(root, META_FILE), JSON.stringify(next, null, 2) + '\n')
  return next
}

/** Moves the files of scenes that are no longer in the binder into Trash/, never deleting them. */
export async function trashOrphans(root: string, before: ProjectMeta, after: ProjectMeta): Promise<string[]> {
  const kept = new Set(listScenes(after.binder).map((s) => s.id))
  const gone = listScenes(before.binder).filter((s) => !kept.has(s.id) && s.file)
  if (gone.length === 0) return []
  const trash = path.join(root, 'Trash', new Date().toISOString().replace(/[:.]/g, '-'))
  await fs.mkdir(trash, { recursive: true })
  for (const s of gone) {
    const md = path.join(root, 'Draft', `${s.file}.md`)
    const dir = path.join(root, 'Scenes', s.file!)
    if (await exists(md)) await fs.rename(md, path.join(trash, `${s.file}.md`))
    if (await exists(dir)) await fs.rename(dir, path.join(trash, s.file!))
  }
  return gone.map((s) => s.id)
}

/**
 * The main process is the authority on which file each scene lives in: copy those names onto an
 * incoming binder by scene id, so a renderer that saved with stale names cannot lose a file.
 */
export function carryFiles(before: ProjectMeta, incoming: ProjectMeta): ProjectMeta {
  const files = new Map(listScenes(before.binder).map((s) => [s.id, s.file]))
  const next = structuredClone(incoming)
  for (const s of listScenes(next.binder)) s.file = files.get(s.id)
  return next
}

function scenePath(root: string, meta: ProjectMeta, sceneId: string): string {
  const node = findNode(meta.binder, sceneId)
  if (!node || node.kind !== 'scene' || !node.file) throw new Error('Scene not found')
  return path.join(root, 'Draft', `${node.file}.md`)
}

export async function readScene(root: string, meta: ProjectMeta, sceneId: string): Promise<string> {
  try {
    return await fs.readFile(scenePath(root, meta, sceneId), 'utf8')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return ''
    throw e
  }
}

export async function writeScene(root: string, meta: ProjectMeta, sceneId: string, markdown: string): Promise<void> {
  await writeFileAtomic(scenePath(root, meta, sceneId), markdown)
}

export async function readWordCounts(root: string, meta: ProjectMeta): Promise<Record<string, number>> {
  const counts: Record<string, number> = {}
  for (const s of listScenes(meta.binder)) counts[s.id] = countWords(await readScene(root, meta, s.id))
  return counts
}

function sceneDir(root: string, meta: ProjectMeta, sceneId: string): string {
  const node = findNode(meta.binder, sceneId)
  if (!node || node.kind !== 'scene' || !node.file) throw new Error('Scene not found')
  return path.join(root, 'Scenes', node.file)
}

/** The scene's number in reading order, 1-based, which prefixes its shot labels (4A, 4B…). */
export function sceneNumber(meta: ProjectMeta, sceneId: string): number {
  return listScenes(meta.binder).findIndex((s) => s.id === sceneId) + 1
}

export async function readShots(root: string, meta: ProjectMeta, sceneId: string): Promise<Shot[]> {
  try {
    return parseShotFile(await fs.readFile(path.join(sceneDir(root, meta, sceneId), 'shots.json'), 'utf8')).shots
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw e
  }
}

export async function writeShots(root: string, meta: ProjectMeta, sceneId: string, shots: Shot[]): Promise<void> {
  const dir = sceneDir(root, meta, sceneId)
  await fs.mkdir(dir, { recursive: true })
  // Round-trip through the parser so whatever the interface sends is stored in a clean shape.
  const clean = parseShotFile(serializeShotFile(shots)).shots
  await writeFileAtomic(path.join(dir, 'shots.json'), serializeShotFile(clean))
}

// ---------------------------------------------------------------- takes

const TAKE_DIRS = { review: 'Takes', approved: 'Approved' } as const
const TAKE_FILE = /^[A-Za-z0-9]+_take\d+\.mp4$/

export function takePath(root: string, meta: ProjectMeta, sceneId: string, take: Pick<Take, 'file' | 'state'>): string {
  if (!TAKE_FILE.test(take.file)) throw new Error('Not a take file')
  return path.join(sceneDir(root, meta, sceneId), TAKE_DIRS[take.state], take.file)
}

function parseTakes(text: string): Take[] {
  try {
    const raw = JSON.parse(text) as { takes?: unknown }
    if (!Array.isArray(raw.takes)) return []
    return raw.takes.filter(
      (t): t is Take =>
        !!t && typeof t === 'object' && TAKE_FILE.test((t as Take).file) && typeof (t as Take).shotId === 'string' && ((t as Take).state === 'review' || (t as Take).state === 'approved')
    ).map((t) => ({ file: t.file, shotId: t.shotId, state: t.state, quality: t.quality === 'final' ? 'final' : 'draft', engine: String(t.engine ?? ''), at: String(t.at ?? ''), ...(typeof t.prompt === 'string' && t.prompt ? { prompt: t.prompt.slice(0, 8000) } : {}) }))
  } catch {
    return []
  }
}

/** The scene's takes whose files are still where takes.json says. */
export async function readTakes(root: string, meta: ProjectMeta, sceneId: string): Promise<Take[]> {
  let text: string
  try {
    text = await fs.readFile(path.join(sceneDir(root, meta, sceneId), 'takes.json'), 'utf8')
  } catch {
    return []
  }
  const out: Take[] = []
  for (const t of parseTakes(text)) {
    if (!(await exists(takePath(root, meta, sceneId, t)))) continue
    const up = upscaledTakePath(root, meta, sceneId, t)
    out.push((await exists(up)) ? { ...t, upscaled: path.basename(up) } : t)
  }
  return out
}

/** Where a take's 4K copy lives: beside it, e.g. Takes/4B_take2_4k.mp4. */
export function upscaledTakePath(root: string, meta: ProjectMeta, sceneId: string, take: Pick<Take, 'file' | 'state'>): string {
  return takePath(root, meta, sceneId, take).replace(/\.mp4$/, '_4k.mp4')
}

/** Moves a take's 4K copy along with it, when it has one. */
async function moveUpscaled(from: string, to: string): Promise<void> {
  if (await exists(from)) await moveFile(from, to)
}

async function writeTakes(root: string, meta: ProjectMeta, sceneId: string, takes: Take[]): Promise<void> {
  const clean = takes.map(({ file, shotId, state, quality, engine, at, prompt }) => ({ file, shotId, state, quality, engine, at, ...(prompt ? { prompt } : {}) }))
  await writeFileAtomic(path.join(sceneDir(root, meta, sceneId), 'takes.json'), JSON.stringify({ format: 1, takes: clean }, null, 2) + '\n')
}

/** Moves a file, copying when the source is on another drive (the temp folder can be). */
async function moveFile(from: string, to: string): Promise<void> {
  await fs.mkdir(path.dirname(to), { recursive: true })
  try {
    await fs.rename(from, to)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EXDEV') throw e
    await fs.copyFile(from, to)
    await fs.rm(from, { force: true })
  }
}

/** Files a freshly rendered video as the shot's next take, e.g. 4B_take3.mp4, in review. */
export async function addTake(
  root: string,
  meta: ProjectMeta,
  sceneId: string,
  info: { shotId: string; label: string; quality: TakeQuality; engine: string; prompt?: string },
  rendered: string
): Promise<Take> {
  const dir = sceneDir(root, meta, sceneId)
  let highest = 0
  for (const sub of [...Object.values(TAKE_DIRS)]) {
    let names: string[] = []
    try {
      names = await fs.readdir(path.join(dir, sub))
    } catch {
      /* none yet */
    }
    for (const n of names) {
      const m = new RegExp(`^${info.label}_take(\\d+)\\.mp4$`).exec(n)
      if (m) highest = Math.max(highest, Number(m[1]))
    }
  }
  const take: Take = { file: `${info.label}_take${highest + 1}.mp4`, shotId: info.shotId, state: 'review', quality: info.quality, engine: info.engine, at: new Date().toISOString(), ...(info.prompt ? { prompt: info.prompt } : {}) }
  await moveFile(rendered, takePath(root, meta, sceneId, take))
  await writeTakes(root, meta, sceneId, [...(await readTakes(root, meta, sceneId)), take])
  return take
}

export async function approveTake(root: string, meta: ProjectMeta, sceneId: string, file: string): Promise<Take[]> {
  const takes = await readTakes(root, meta, sceneId)
  const t = takes.find((x) => x.file === file)
  if (!t) throw new Error('That take is no longer there')
  if (t.state !== 'approved') {
    await moveFile(takePath(root, meta, sceneId, t), takePath(root, meta, sceneId, { file, state: 'approved' }))
    await moveUpscaled(upscaledTakePath(root, meta, sceneId, t), upscaledTakePath(root, meta, sceneId, { file, state: 'approved' }))
    t.state = 'approved'
    await writeTakes(root, meta, sceneId, takes)
  }
  return takes
}

/** Moves a take to Trash/Rejected takes/<scene>/, so a rejection can still be undone by hand. */
export async function rejectTake(root: string, meta: ProjectMeta, sceneId: string, file: string): Promise<Take[]> {
  const takes = await readTakes(root, meta, sceneId)
  const t = takes.find((x) => x.file === file)
  if (!t) throw new Error('That take is no longer there')
  const node = findNode(meta.binder, sceneId)!
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  await moveFile(takePath(root, meta, sceneId, t), path.join(root, 'Trash', 'Rejected takes', node.file!, `${stamp} ${file}`))
  await moveUpscaled(upscaledTakePath(root, meta, sceneId, t), path.join(root, 'Trash', 'Rejected takes', node.file!, `${stamp} ${file.replace(/\.mp4$/, '_4k.mp4')}`))
  const left = takes.filter((x) => x !== t)
  await writeTakes(root, meta, sceneId, left)
  return left
}
