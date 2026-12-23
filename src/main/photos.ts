import { promises as fs } from 'node:fs'
import path from 'node:path'

/**
 * The project's Photos: a location bible (one folder per location) and a reference folder per
 * character, each with its pictures and a notes.md. They live in <Project>/Photos/Locations and
 * <Project>/Photos/Characters, so they can be filled by hand as well. Removed items go to Trash.
 */

export type PhotoKind = 'locations' | 'characters'
export const PHOTO_KINDS: Record<PhotoKind, string> = { locations: 'Locations', characters: 'Characters' }
export const PHOTO_EXT = ['.png', '.jpg', '.jpeg', '.webp', '.gif']

export interface PhotoGroup {
  name: string
  notes: string
  photos: string[]
}

export const isKind = (k: unknown): k is PhotoKind => k === 'locations' || k === 'characters'

/** A folder name that is safe on Windows, macOS and Linux, or null. */
export function cleanName(name: unknown): string | null {
  if (typeof name !== 'string') return null
  const n = name
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/, '')
    .slice(0, 60)
  return n && n !== '.' && n !== '..' ? n : null
}

export const kindDir = (root: string, kind: PhotoKind): string => path.join(root, 'Photos', PHOTO_KINDS[kind])

function groupDir(root: string, kind: PhotoKind, name: string): string {
  const n = cleanName(name)
  if (!n) throw new Error('That name cannot be used for a folder')
  return path.join(kindDir(root, kind), n)
}

const stamp = (): string => new Date().toISOString().replace(/[:.]/g, '-')

export async function listGroups(root: string, kind: PhotoKind): Promise<PhotoGroup[]> {
  let names: string[] = []
  try {
    names = (await fs.readdir(kindDir(root, kind), { withFileTypes: true })).filter((d) => d.isDirectory() && !d.name.startsWith('.')).map((d) => d.name)
  } catch {
    return []
  }
  names.sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }))
  return Promise.all(
    names.map(async (name) => {
      const dir = path.join(kindDir(root, kind), name)
      const files = await fs.readdir(dir).catch(() => [] as string[])
      const notes = await fs.readFile(path.join(dir, 'notes.md'), 'utf8').catch(() => '')
      return {
        name,
        notes,
        photos: files.filter((f) => PHOTO_EXT.includes(path.extname(f).toLowerCase())).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
      }
    })
  )
}

export async function addGroup(root: string, kind: PhotoKind, name: string): Promise<string> {
  const dir = groupDir(root, kind, name)
  if (
    await fs.stat(dir).then(
      () => true,
      () => false
    )
  )
    throw new Error(`There is already a ${kind === 'locations' ? 'location' : 'character'} called ${path.basename(dir)}`)
  await fs.mkdir(dir, { recursive: true })
  return path.basename(dir)
}

export async function renameGroup(root: string, kind: PhotoKind, from: string, to: string): Promise<string> {
  const src = groupDir(root, kind, from)
  const dest = groupDir(root, kind, to)
  if (src === dest) return path.basename(dest)
  if (
    await fs.stat(dest).then(
      () => true,
      () => false
    )
  )
    throw new Error(`There is already one called ${path.basename(dest)}`)
  await fs.rename(src, dest)
  return path.basename(dest)
}

export async function removeGroup(root: string, kind: PhotoKind, name: string): Promise<void> {
  const src = groupDir(root, kind, name)
  const dest = path.join(root, 'Trash', 'Photos', PHOTO_KINDS[kind])
  await fs.mkdir(dest, { recursive: true })
  await fs.rename(src, path.join(dest, `${stamp()} ${path.basename(src)}`))
}

export async function setNotes(root: string, kind: PhotoKind, name: string, notes: string): Promise<void> {
  const dir = groupDir(root, kind, name)
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(path.join(dir, 'notes.md'), String(notes).slice(0, 100_000))
}

/** Copies a file into a folder under its own name, with a number after it when that name is taken. */
async function copyIn(dir: string, src: string, fallback: string): Promise<string> {
  const ext = path.extname(src).toLowerCase()
  const base =
    path
      .basename(src, path.extname(src))
      .replace(/[\\/:*?"<>|]/g, '_')
      .slice(0, 80) || fallback
  await fs.mkdir(dir, { recursive: true })
  for (let i = 1; ; i++) {
    const file = i === 1 ? `${base}${ext}` : `${base} ${i}${ext}`
    try {
      await fs.copyFile(src, path.join(dir, file), fs.constants.COPYFILE_EXCL)
      return file
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
    }
  }
}

/** Copies a sound, video or picture for a generator's settings into <Project>/Media. Returns it as "Media/<name>". */
export async function addMedia(root: string, src: string, extensions: string[]): Promise<string> {
  if (!extensions.includes(path.extname(src).slice(1).toLowerCase())) throw new Error(`This setting takes ${extensions.join(', ')} files`)
  return `Media/${await copyIn(path.join(root, 'Media'), src, 'file')}`
}

/** Copies pictures in; returns the names they got. */
export async function importPhotos(root: string, kind: PhotoKind, name: string, files: string[]): Promise<string[]> {
  const dir = groupDir(root, kind, name)
  await fs.mkdir(dir, { recursive: true })
  const added: string[] = []
  for (const src of files.slice(0, 100)) {
    const ext = path.extname(src).toLowerCase()
    if (!PHOTO_EXT.includes(ext)) continue
    const file = await copyIn(dir, src, 'photo')
    added.push(file)
  }
  return added
}

export async function removePhoto(root: string, kind: PhotoKind, name: string, file: string): Promise<void> {
  const dir = groupDir(root, kind, name)
  const f = path.basename(file)
  const dest = path.join(root, 'Trash', 'Photos', PHOTO_KINDS[kind], path.basename(dir))
  await fs.mkdir(dest, { recursive: true })
  await fs.rename(path.join(dir, f), path.join(dest, `${stamp()} ${f}`))
}

/** The full path of one picture, checked to be inside its folder. */
export function photoPath(root: string, kind: PhotoKind, name: string, file: string): string {
  const f = path.basename(String(file))
  if (!PHOTO_EXT.includes(path.extname(f).toLowerCase())) throw new Error(`Not a picture: ${f}`)
  return path.join(groupDir(root, kind, name), f)
}
