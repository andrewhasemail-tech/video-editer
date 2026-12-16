import type { CamKey } from './camera'
import type { Shot } from './shots'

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

export interface BlenderStatus {
  state: 'missing' | 'stopped' | 'starting' | 'ready' | 'error'
  version?: string
  path?: string
  message?: string
}

export interface StoryframeApi {
  recentProjects(): Promise<string[]>
  chooseFolder(): Promise<string | null>
  createProject(parentDir: string, name: string): Promise<ProjectInfo>
  /** Returns null when cancelled, or notProject when the folder has no project.json. */
  openProject(root?: string): Promise<ProjectInfo | { notProject: string } | null>
  /** Makes an existing folder a project, keeping the files already in it. */
  initProject(dir: string): Promise<ProjectInfo>
  saveProject(root: string, meta: ProjectMeta): Promise<ProjectMeta>
  readScene(root: string, sceneId: string): Promise<string>
  writeScene(root: string, sceneId: string, markdown: string): Promise<void>
  revealInFolder(root: string, sceneId?: string): Promise<void>
  readShots(root: string, sceneId: string): Promise<Shot[]>
  writeShots(root: string, sceneId: string, shots: Shot[]): Promise<void>
  /** Asks where to save, writes the file, and returns its path (null when cancelled). */
  exportShots(root: string, sceneId: string, format: 'csv' | 'pdf'): Promise<string | null>
  blenderStatus(): Promise<BlenderStatus>
  blenderStart(): Promise<BlenderStatus>
  /** Asks for blender.exe (or Blender.app) and remembers it. */
  blenderChoose(): Promise<BlenderStatus>
  onBlenderStatus(cb: (s: BlenderStatus) => void): () => void
  /** The scene's Blender set as a .glb, created with the starter set the first time; null without Blender. */
  loadSet(root: string, sceneId: string): Promise<Uint8Array | null>
  /** Mirrors every shot's camera keys into the scene's .blend; false without Blender. */
  syncCameras(root: string, sceneId: string): Promise<boolean>
  renderFrame(root: string, sceneId: string, key: CamKey): Promise<{ image: string; engine: string }>
}
