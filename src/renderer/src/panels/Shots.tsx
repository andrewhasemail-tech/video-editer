import type { IDockviewPanelProps } from 'dockview-react'
import type { ReactNode } from 'react'
import { Coming } from './Placeholder'

export function ShotsPanel(_: IDockviewPanelProps): ReactNode {
  return (
    <Coming title="Shot list" milestone={2}>
      <p>Shots for the selected scene: number, description, lens, move, length and status, each linked to the line of the script it came from.</p>
      <p>Saved per scene in Scenes/[scene]/shots.json, which this version already creates.</p>
    </Coming>
  )
}
