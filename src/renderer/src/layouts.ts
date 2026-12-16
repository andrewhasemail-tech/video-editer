import type { DockviewApi } from 'dockview-react'

export const PANELS = {
  binder: 'Binder',
  editor: 'Editor',
  shots: 'Shot list',
  references: 'References',
  photos: 'Photos',
  viewport: 'Blender',
  agent: 'Agent'
} as const
export type PanelId = keyof typeof PANELS

export const PRESETS = ['Layout A', 'Writing', 'Shot planning', 'Blender'] as const
export type PresetName = (typeof PRESETS)[number]

/** Key under which the current arrangement is kept between sessions. */
export const LAST_LAYOUT = '__last'

function add(api: DockviewApi, id: PanelId, position?: Parameters<DockviewApi['addPanel']>[0]['position'], size?: { w?: number; h?: number }) {
  return api.addPanel({ id, component: id, title: PANELS[id], position, initialWidth: size?.w, initialHeight: size?.h })
}

/**
 * Sets group sizes once every panel is placed. Widths given when adding a panel are only a hint,
 * and later splits share space out again, so the preset's sizes are applied at the end.
 */
type Size = { width?: number; height?: number }

/**
 * Resizing a group moves space to or from its neighbour, so sizes are applied in the order given.
 * A function receives the dock's total width, for a group that should take whatever is left.
 */
function size(api: DockviewApi, sizes: [PanelId, Size | ((total: number) => Size)][]): void {
  const apply = (): void => {
    for (const [id, s] of sizes) api.getPanel(id)?.group.api.setSize(typeof s === 'function' ? s(api.width) : s)
  }
  apply()
  // On first load the dock may not have measured its container yet; apply again after layout.
  requestAnimationFrame(apply)
}

/** Lays out one of the built-in presets, replacing whatever is on screen. */
export function applyPreset(api: DockviewApi, name: PresetName): void {
  api.clear()
  switch (name) {
    case 'Layout A': {
      // Binder | editor | shot list (+ references tab) | Blender over the agent.
      add(api, 'editor')
      add(api, 'binder', { referencePanel: 'editor', direction: 'left' }, { w: 210 })
      const shots = add(api, 'shots', { referencePanel: 'editor', direction: 'right' }, { w: 300 })
      add(api, 'references', { referencePanel: 'shots', direction: 'within' })
      add(api, 'photos', { referencePanel: 'shots', direction: 'within' })
      shots.api.setActive()
      add(api, 'viewport', { referencePanel: 'shots', direction: 'right' }, { w: 400 })
      add(api, 'agent', { referencePanel: 'viewport', direction: 'below' })
      size(api, [['binder', { width: 210 }], ['editor', (w) => ({ width: Math.max(360, w - 910) })], ['viewport', { width: 400, height: 340 }]])
      break
    }
    case 'Writing': {
      add(api, 'editor')
      add(api, 'binder', { referencePanel: 'editor', direction: 'left' }, { w: 240 })
      const agent = add(api, 'agent', { referencePanel: 'editor', direction: 'right' }, { w: 320 })
      add(api, 'shots', { referencePanel: 'agent', direction: 'within' })
      add(api, 'references', { referencePanel: 'agent', direction: 'within' })
      add(api, 'photos', { referencePanel: 'agent', direction: 'within' })
      add(api, 'viewport', { referencePanel: 'agent', direction: 'within' })
      agent.api.setActive()
      size(api, [['binder', { width: 240 }], ['agent', { width: 340 }]])
      break
    }
    case 'Shot planning': {
      add(api, 'shots')
      add(api, 'binder', { referencePanel: 'shots', direction: 'left' }, { w: 190 })
      add(api, 'editor', { referencePanel: 'shots', direction: 'left' }, { w: 420 })
      add(api, 'viewport', { referencePanel: 'shots', direction: 'right' }, { w: 460 })
      add(api, 'references', { referencePanel: 'viewport', direction: 'below' })
      add(api, 'photos', { referencePanel: 'references', direction: 'within' })
      add(api, 'agent', { referencePanel: 'references', direction: 'within' })
      size(api, [['binder', { width: 190 }], ['editor', { width: 420 }], ['viewport', { width: 460, height: 420 }]])
      break
    }
    case 'Blender': {
      add(api, 'viewport')
      add(api, 'shots', { referencePanel: 'viewport', direction: 'left' }, { w: 300 })
      add(api, 'editor', { referencePanel: 'shots', direction: 'within' })
      add(api, 'binder', { referencePanel: 'shots', direction: 'within' })
      api.getPanel('shots')?.api.setActive()
      const agent = add(api, 'agent', { referencePanel: 'viewport', direction: 'right' }, { w: 340 })
      add(api, 'references', { referencePanel: 'agent', direction: 'within' })
      add(api, 'photos', { referencePanel: 'agent', direction: 'within' })
      agent.api.setActive()
      size(api, [['shots', { width: 300 }], ['agent', { width: 340 }]])
      break
    }
  }
}

/** Reopens a closed panel to the right of the active group. */
export function reopenPanel(api: DockviewApi, id: PanelId): void {
  const existing = api.getPanel(id)
  if (existing) {
    existing.api.setActive()
    return
  }
  const ref = api.activePanel ?? api.panels.at(-1)
  add(api, id, ref ? { referencePanel: ref.id, direction: 'right' } : undefined, { w: 320 })
}
