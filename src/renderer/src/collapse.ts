import type { DockviewApi, DockviewGroupPanel } from 'dockview-react'
import type { PanelId } from './layouts'
import { placeBeside, type Box, type Side } from '../../shared/place'

/** Where a collapsed panel goes back to: next to another panel, at the size it had. */
export interface Place {
  ref: string
  direction: 'within' | Side
  width?: number
  height?: number
}
export interface Collapsed {
  id: PanelId
  place: Place | null
}

const boxOf = (g: DockviewGroupPanel): Box => {
  const r = g.element.getBoundingClientRect()
  return { left: r.left, top: r.top, right: r.right, bottom: r.bottom }
}

/** Takes a panel out of the layout and says where it was. */
export function collapsePanel(api: DockviewApi, id: PanelId): Collapsed | null {
  const panel = api.getPanel(id)
  if (!panel) return null
  const group = panel.group
  let place: Place | null = null
  const tabMate = group.panels.find((p) => p.id !== id)
  if (tabMate) place = { ref: tabMate.id, direction: 'within' }
  else {
    const me = boxOf(group)
    const others = api.groups
      .filter((g) => g !== group && g.api.location.type === 'grid' && g.activePanel)
      .map((g) => ({ ref: g.activePanel!.id, box: boxOf(g) }))
    const side = placeBeside(me, others)
    if (side) place = { ...side, width: Math.round(me.right - me.left), height: Math.round(me.bottom - me.top) }
  }
  api.removePanel(panel)
  return { id, place }
}

/** Puts a collapsed panel back where it was, or beside the active panel if its neighbour has gone. */
export function expandPanel(api: DockviewApi, c: Collapsed, title: string): void {
  if (api.getPanel(c.id)) {
    api.getPanel(c.id)!.api.setActive()
    return
  }
  const ref = c.place && api.getPanel(c.place.ref)
  if (c.place && ref) {
    const sideways = c.place.direction === 'left' || c.place.direction === 'right'
    const panel = api.addPanel({ id: c.id, component: c.id, title, position: { referencePanel: ref.id, direction: c.place.direction } })
    if (c.place.direction !== 'within') {
      const size = sideways ? { width: c.place.width } : { height: c.place.height }
      panel.group.api.setSize(size)
      requestAnimationFrame(() => panel.group.api.setSize(size))
    }
    panel.api.setActive()
    return
  }
  const near = api.activePanel ?? api.panels.at(-1)
  api.addPanel({ id: c.id, component: c.id, title, position: near ? { referencePanel: near.id, direction: 'right' } : undefined, initialWidth: 320 })
}
