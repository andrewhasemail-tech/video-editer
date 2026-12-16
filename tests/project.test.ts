import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { addNode, listScenes, moveNode, removeNode, updateNode } from '../src/shared/binder'
import { carryFiles, createProject, loadProject, readScene, saveProject, trashOrphans, writeScene } from '../src/main/project'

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
