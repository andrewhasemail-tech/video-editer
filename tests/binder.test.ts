import { describe, expect, it } from 'vitest'
import { addNode, countWords, findNode, listScenes, moveNode, parentOf, removeNode, safeTitle, sceneFileName, updateNode } from '../src/shared/binder'
import type { BinderNode } from '../src/shared/types'

const tree = (): BinderNode[] => [
  {
    id: 'draft', kind: 'folder', title: 'Draft',
    children: [
      { id: 'act1', kind: 'folder', title: 'Act One', children: [
        { id: 's1', kind: 'scene', title: 'Diner' },
        { id: 's2', kind: 'scene', title: 'Alley' }
      ] },
      { id: 's3', kind: 'scene', title: 'Rooftop' }
    ]
  }
]

describe('binder', () => {
  it('lists scenes in reading order', () => {
    expect(listScenes(tree()).map((s) => s.id)).toEqual(['s1', 's2', 's3'])
  })

  it('adds a scene after a sibling without touching the input', () => {
    const t = tree()
    const { tree: next, id } = addNode(t, 'act1', 'scene', 'Train', 'new', 's1')
    expect(listScenes(next).map((s) => s.id)).toEqual(['s1', id, 's2', 's3'])
    expect(listScenes(t)).toHaveLength(3)
  })

  it('refuses to add inside a scene', () => {
    expect(() => addNode(tree(), 's1', 'scene', 'x')).toThrow()
  })

  it('moves, renames, removes and finds parents', () => {
    let t = moveNode(tree(), 's2', -1)
    expect(listScenes(t).map((s) => s.id)).toEqual(['s2', 's1', 's3'])
    expect(moveNode(t, 's2', -1)).toEqual(t) // already first
    t = updateNode(t, 's3', { title: 'Roof' })
    expect(findNode(t, 's3')?.title).toBe('Roof')
    expect(parentOf(t, 's1')).toBe('act1')
    expect(parentOf(t, 'draft')).toBeNull()
    t = removeNode(t, 'act1')
    expect(listScenes(t).map((s) => s.id)).toEqual(['s3'])
  })

  it('makes safe, numbered file names', () => {
    expect(safeTitle('Roof: night / take 2?')).toBe('Roof- night - take 2-')
    expect(safeTitle('   ')).toBe('Untitled')
    expect(sceneFileName(3, 'Rooftop', 12)).toBe('04 Rooftop')
    expect(sceneFileName(3, 'Rooftop', 120)).toBe('004 Rooftop')
  })

  it('counts words, not markdown', () => {
    expect(countWords('# Scene\n\n**Mara** doesn’t turn — around.')).toBe(5)
  })
})
