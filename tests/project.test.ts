import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { addNode, listScenes, moveNode, removeNode, updateNode } from '../src/shared/binder'
import { addTake, approveTake, readTakes, rejectTake, carryFiles, createProject, initProject, isProject, loadProject, readShots, writeShots, readScene, saveProject, trashOrphans, writeScene } from '../src/main/project'

let dir: string
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'storyframe-'))
})
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true })
})

const ls = async (p: string): Promise<string[]> => (await fs.readdir(p)).sort()

describe('project folder', () => {
  it('creates the folder layout with a first scene', async () => {
    const info = await createProject(dir, 'Night Shift')
    expect(await ls(info.root)).toEqual(['Draft', 'Research', 'Scenes', 'project.json'])
    expect(await ls(path.join(info.root, 'Draft'))).toEqual(['01 Scene 1.md'])
    expect(await ls(path.join(info.root, 'Scenes', '01 Scene 1'))).toEqual(['Approved', 'references', 'shots.json'])
  })

  it('refuses a non-empty folder and bad names', async () => {
    await fs.mkdir(path.join(dir, 'Taken'))
    await fs.writeFile(path.join(dir, 'Taken', 'x.txt'), 'x')
    await expect(createProject(dir, 'Taken')).rejects.toThrow(/not empty/)
    await expect(createProject(dir, 'a/b')).rejects.toThrow()
  })

  it('renames files when scenes are renamed or reordered, keeping their text', async () => {
    const info = await createProject(dir, 'P')
    const root = info.root
    let meta = info.meta
    const first = listScenes(meta.binder)[0].id
    await writeScene(root, meta, first, 'Wind drags at the tarp.')

    const act = meta.binder[0].children![0].id
    const added = addNode(meta.binder, act, 'scene', 'Rooftop')
    meta = await saveProject(root, carryFiles(meta, { ...meta, binder: added.tree }))
    await writeScene(root, meta, added.id, 'Mara at the ledge.')

    // Swap the two scenes: their numbers swap and their text follows them.
    meta = await saveProject(root, carryFiles(meta, { ...meta, binder: moveNode(meta.binder, added.id, -1) }))
    expect(await ls(path.join(root, 'Draft'))).toEqual(['01 Rooftop.md', '02 Scene 1.md'])
    expect(await readScene(root, meta, added.id)).toBe('Mara at the ledge.')
    expect(await readScene(root, meta, first)).toBe('Wind drags at the tarp.')

    meta = await saveProject(root, carryFiles(meta, { ...meta, binder: updateNode(meta.binder, first, { title: 'Diner' }) }))
    expect(await ls(path.join(root, 'Scenes'))).toEqual(['01 Rooftop', '02 Diner'])

    const reopened = await loadProject(root)
    expect(reopened.wordCounts[first]).toBe(5)
  })

  it('moves removed scenes to Trash instead of deleting them', async () => {
    const info = await createProject(dir, 'P')
    const id = listScenes(info.meta.binder)[0].id
    await writeScene(info.root, info.meta, id, 'keep me')
    const after = { ...info.meta, binder: removeNode(info.meta.binder, id) }
    await trashOrphans(info.root, info.meta, after)
    await saveProject(info.root, after)
    expect(await ls(path.join(info.root, 'Draft'))).toEqual([])
    const [stamp] = await ls(path.join(info.root, 'Trash'))
    expect(await fs.readFile(path.join(info.root, 'Trash', stamp, '01 Scene 1.md'), 'utf8')).toBe('keep me')
  })

  it('ignores stale file names sent by the renderer', async () => {
    const info = await createProject(dir, 'P')
    const stale = structuredClone(info.meta)
    for (const s of listScenes(stale.binder)) s.file = '99 Wrong'
    const fixed = carryFiles(info.meta, stale)
    expect(listScenes(fixed.binder)[0].file).toBe('01 Scene 1')
  })
})

describe('shots and existing folders', () => {
  it('stores shots in the scene folder and keeps them through a rename', async () => {
    const info = await createProject(dir, 'Film')
    const id = listScenes(info.meta.binder)[0].id
    expect(await readShots(info.root, info.meta, id)).toEqual([])
    await writeShots(info.root, info.meta, id, [{ id: 's1', description: 'Wide', type: 'Wide', lens: 24, move: 'Static', length: 4, status: 'draft' }])
    const renamed = await saveProject(info.root, { ...info.meta, binder: updateNode(info.meta.binder, id, { title: 'Roof' }) })
    expect(await ls(path.join(info.root, 'Scenes'))).toEqual(['01 Roof'])
    const back = await readShots(info.root, renamed, id)
    expect(back.map((s) => s.description)).toEqual(['Wide'])
  })

  it('makes an existing folder a project without touching its files', async () => {
    const folder = path.join(dir, 'Blender Output')
    await fs.mkdir(folder)
    await fs.writeFile(path.join(folder, 'render.png'), 'x')
    expect(await isProject(folder)).toBe(false)
    const info = await initProject(folder)
    expect(info.meta.name).toBe('Blender Output')
    expect(await ls(folder)).toEqual(['Draft', 'Research', 'Scenes', 'project.json', 'render.png'])
    expect(await isProject(folder)).toBe(true)
    await expect(initProject(folder)).rejects.toThrow(/already/)
  })

  it('refuses a folder whose Draft folder already has files', async () => {
    const folder = path.join(dir, 'Old')
    await fs.mkdir(path.join(folder, 'Draft'), { recursive: true })
    await fs.writeFile(path.join(folder, 'Draft', 'notes.md'), 'x')
    await expect(initProject(folder)).rejects.toThrow(/Draft folder/)
  })
})

describe('takes', () => {
  it('numbers takes per shot, approves into Approved and rejects into Trash', async () => {
    const info = await createProject(dir, 'Film')
    const id = listScenes(info.meta.binder)[0].id
    const scene = path.join(info.root, 'Scenes', '01 Scene 1')
    const rendered = async (): Promise<string> => {
      const p = path.join(dir, `r${Math.random()}.mp4`)
      await fs.writeFile(p, 'video')
      return p
    }
    const meta = info.meta
    const t1 = await addTake(info.root, meta, id, { shotId: 's1', label: '1A', quality: 'draft', engine: 'BLENDER_WORKBENCH' }, await rendered())
    const t2 = await addTake(info.root, meta, id, { shotId: 's1', label: '1A', quality: 'final', engine: 'BLENDER_EEVEE' }, await rendered())
    expect([t1.file, t2.file]).toEqual(['1A_take1.mp4', '1A_take2.mp4'])
    expect(await ls(path.join(scene, 'Takes'))).toEqual(['1A_take1.mp4', '1A_take2.mp4'])

    await approveTake(info.root, meta, id, '1A_take2.mp4')
    expect(await ls(path.join(scene, 'Approved'))).toEqual(['1A_take2.mp4'])
    const left = await rejectTake(info.root, meta, id, '1A_take1.mp4')
    expect(left.map((t) => [t.file, t.state])).toEqual([['1A_take2.mp4', 'approved']])
    expect((await ls(path.join(info.root, 'Trash', 'Rejected takes', '01 Scene 1')))[0]).toMatch(/1A_take1\.mp4$/)

    // Numbering continues after approved takes, and a scene rename keeps the takes.
    const t3 = await addTake(info.root, meta, id, { shotId: 's1', label: '1A', quality: 'draft', engine: 'x' }, await rendered())
    expect(t3.file).toBe('1A_take3.mp4')
    const renamed = await saveProject(info.root, { ...meta, binder: updateNode(meta.binder, id, { title: 'Roof' }) })
    expect((await readTakes(info.root, renamed, id)).map((t) => t.file)).toEqual(['1A_take2.mp4', '1A_take3.mp4'])
    await expect(rejectTake(info.root, renamed, id, '../x.mp4')).rejects.toThrow()
  })

  it('lists a take\'s 4K copy and moves it along when the take is approved or rejected', async () => {
    const info = await createProject(dir, 'Film4k')
    const id = listScenes(info.meta.binder)[0].id
    const scene = path.join(info.root, 'Scenes', '01 Scene 1')
    const rendered = path.join(dir, `r${Math.random()}.mp4`)
    await fs.writeFile(rendered, 'video')
    const t = await addTake(info.root, info.meta, id, { shotId: 's1', label: '1A', quality: 'final', engine: 'LTX 2.5' }, rendered)
    expect((await readTakes(info.root, info.meta, id))[0].upscaled).toBeUndefined()
    await fs.writeFile(path.join(scene, 'Takes', '1A_take1_4k.mp4'), '4k')
    expect((await readTakes(info.root, info.meta, id))[0].upscaled).toBe('1A_take1_4k.mp4')
    await approveTake(info.root, info.meta, id, t.file)
    expect(await ls(path.join(scene, 'Approved'))).toEqual(['1A_take1.mp4', '1A_take1_4k.mp4'])
    expect(await ls(path.join(scene, 'Takes'))).toEqual([])
    await rejectTake(info.root, info.meta, id, t.file)
    expect(await ls(path.join(scene, 'Approved'))).toEqual([])
    expect((await ls(path.join(info.root, 'Trash', 'Rejected takes', '01 Scene 1'))).some((f) => f.endsWith('1A_take1_4k.mp4'))).toBe(true)
  })
})
