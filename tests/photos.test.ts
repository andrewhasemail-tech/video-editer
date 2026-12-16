import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import * as photos from '../src/main/photos'

describe('photos: location bible and character folders', () => {
  let dir = ''
  afterEach(async () => dir && (await fs.rm(dir, { recursive: true, force: true })))

  it('keeps folders of pictures with notes, and sends removed ones to Trash', async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sf-photos-'))
    const src = path.join(dir, 'in')
    await fs.mkdir(src)
    for (const f of ['court.jpg', 'notes.txt', 'wide.png']) await fs.writeFile(path.join(src, f), f)
    const root = path.join(dir, 'Film')

    expect(await photos.listGroups(root, 'locations')).toEqual([])
    expect(await photos.addGroup(root, 'locations', 'School court: day/night')).toBe('School court day night')
    await expect(photos.addGroup(root, 'locations', 'School court day night')).rejects.toThrow(/already/)
    expect(photos.cleanName('..')).toBeNull()
    expect(photos.cleanName('  ')).toBeNull()

    const added = await photos.importPhotos(
      root,
      'locations',
      'School court day night',
      ['court.jpg', 'notes.txt', 'wide.png', 'court.jpg'].map((f) => path.join(src, f))
    )
    expect(added).toEqual(['court.jpg', 'wide.png', 'court 2.jpg'])
    await photos.setNotes(root, 'locations', 'School court day night', 'Pink terraces, orange tree.')
    await photos.addGroup(root, 'characters', 'Mara')

    const [court] = await photos.listGroups(root, 'locations')
    expect(court).toEqual({ name: 'School court day night', notes: 'Pink terraces, orange tree.', photos: ['court 2.jpg', 'court.jpg', 'wide.png'] })
    expect((await photos.listGroups(root, 'characters')).map((g) => g.name)).toEqual(['Mara'])

    await photos.removePhoto(root, 'locations', court.name, 'wide.png')
    expect((await photos.listGroups(root, 'locations'))[0].photos).toEqual(['court 2.jpg', 'court.jpg'])
    expect(await photos.renameGroup(root, 'locations', court.name, 'Court')).toBe('Court')
    await photos.removeGroup(root, 'locations', 'Court')
    expect(await photos.listGroups(root, 'locations')).toEqual([])
    const trash = await fs.readdir(path.join(root, 'Trash', 'Photos', 'Locations'))
    expect(trash.some((f) => f.endsWith(' Court'))).toBe(true)

    expect(() => photos.photoPath(root, 'characters', 'Mara', '../../x.jpg')).not.toThrow()
    expect(photos.photoPath(root, 'characters', 'Mara', '../../x.jpg')).toBe(path.join(root, 'Photos', 'Characters', 'Mara', 'x.jpg'))
    expect(() => photos.photoPath(root, 'characters', 'Mara', 'x.exe')).toThrow(/Not a picture/)
  })
})
