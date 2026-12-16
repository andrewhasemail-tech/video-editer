import { describe, expect, it } from 'vitest'
import { placeBeside } from '../src/shared/place'

describe('folding a panel away', () => {
  // Layout A: binder | editor | shots | blender over agent
  const binder = { left: 0, top: 0, right: 210, bottom: 800 }
  const editor = { ref: 'editor', box: { left: 210, top: 0, right: 580, bottom: 800 } }
  const shots = { ref: 'shots', box: { left: 580, top: 0, right: 880, bottom: 800 } }
  const agent = { ref: 'agent', box: { left: 880, top: 340, right: 1280, bottom: 800 } }

  it('remembers the neighbour and side it sat against', () => {
    expect(placeBeside(binder, [editor, shots, agent])).toEqual({ ref: 'editor', direction: 'left' })
    const blender = { left: 880, top: 0, right: 1280, bottom: 340 }
    expect(placeBeside(blender, [editor, shots, agent])).toEqual({ ref: 'agent', direction: 'above' })
  })

  it('prefers the neighbour that shares the longest edge', () => {
    const blender = { ref: 'viewport', box: { left: 880, top: 0, right: 1280, bottom: 340 } }
    // Shots touches both blender (340 px) and agent (460 px) on its right.
    expect(placeBeside(shots.box, [editor, blender, agent])).toEqual({ ref: 'editor', direction: 'right' })
    expect(placeBeside(shots.box, [blender, agent])).toEqual({ ref: 'agent', direction: 'left' })
  })

  it('gives up when nothing touches it', () => {
    expect(placeBeside(binder, [agent])).toBeNull()
  })
})
