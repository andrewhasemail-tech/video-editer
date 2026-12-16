export type NodeKind = 'folder' | 'scene'

export interface BinderNode {
  id: string
  kind: NodeKind
  title: string
  synopsis?: string
  /** Base name of the scene's files on disk, e.g. "04 Rooftop". Scenes only; kept in sync by the main process. */
  file?: string
  children?: BinderNode[]
}

export interface ProjectMeta {
  format: 1
  name: string
  binder: BinderNode[]
  /** Saved panel layouts by name (dockview JSON). */
  layouts: Record<string, unknown>
  activeLayout?: string
}

export interface ProjectInfo {
  root: string
  meta: ProjectMeta
  /** Word count per scene id, read from disk when the project opens. */
  wordCounts: Record<string, number>
}

export interface StoryframeApi {
  recentProjects(): Promise<string[]>
  chooseFolder(): Promise<string | null>
  createProject(parentDir: string, name: string): Promise<ProjectInfo>
  openProject(root?: string): Promise<ProjectInfo | null>
  saveProject(root: string, meta: ProjectMeta): Promise<ProjectMeta>
  readScene(root: string, sceneId: string): Promise<string>
  writeScene(root: string, sceneId: string, markdown: string): Promise<void>
  revealInFolder(root: string, sceneId?: string): Promise<void>
}
