import type { IDockviewPanelProps } from 'dockview-react'
import type { ReactNode } from 'react'
import { Coming } from './Placeholder'

export function ReferencesPanel(_: IDockviewPanelProps): ReactNode {
  return (
    <Coming title="References" milestone={3}>
      <p>A viewer for the scene's imported pictures: thumbnail grid, large view with zoom and pan, and an overlay on the Blender preview for matching the camera.</p>
      <p>Images will live in Scenes/[scene]/references, which this version already creates.</p>
    </Coming>
  )
}
