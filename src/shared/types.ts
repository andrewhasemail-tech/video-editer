import type { AgentSettings, AgentState, Proposal, ProviderId } from './agent'
import type { CamKey } from './camera'
import type { FalCatalog, FalMedia, FalSettings, FalSpec, FalValues } from './fal'
import type { Shot } from './shots'
import type { PromptWrittenFor } from './promptGuides'
import type { LtxSize, SeedanceService, SeedanceTier, WanResolution } from './video'

export type NodeKind = 'folder' | 'scene'

export type PhotoKind = 'locations' | 'characters'
export interface PhotoGroupView {
  name: string
  notes: string
  photos: { file: string; url: string }[]
}
export type PhotoLibrary = Record<PhotoKind, PhotoGroupView[]>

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

export type TakeQuality = 'draft' | 'final'
/** Quick: Workbench at 720p, fast on any computer. Full: lit like a final take. */
export type ExportQuality = 'quick' | 'final'

/** A rendered take of a shot's camera move, listed in Scenes/<scene>/takes.json. */
export interface Take {
  /** File name, e.g. "4B_take2.mp4", in Takes/ while in review and Approved/ once approved. */
  file: string
  shotId: string
  state: 'review' | 'approved'
  quality: TakeQuality
  engine: string
  /** ISO time it was rendered. */
  at: string
  /** URL the interface can play it from. */
  url?: string
  /** For a clip made by an AI video model: the prompt it was sent. */
  prompt?: string
  /** The take's 4K copy beside it (e.g. "4B_take2_4k.mp4"), once it has been upscaled. */
  upscaled?: string
  /** URL the interface can play the 4K copy from. */
  upscaledUrl?: string
}

/** Topaz on fal.ai (no GPU to rent, paid per second). SeedVR2 and Real-ESRGAN run on a RunPod pod. */
export type UpscaleEngine = 'topaz' | 'seedvr2' | 'realesrgan'

/** A line of progress for a take being upscaled; empty text means it is done (or failed). */
export interface UpscaleProgress {
  sceneId: string
  /** The take's file name. */
  key: string
  text: string
  /** 0 to 1 when known. */
  fraction?: number
}

/** 4K upscale settings as the window sees them: never the password itself. */
export interface UpscaleSettingsView {
  podId: string
  hasToken: boolean
  /** Pod id and password were found in the Upscale4K tray app's settings. */
  fromTrayApp: boolean
  engine: UpscaleEngine
  /** Redraw small, smeared faces before upscaling (needs the RunPod key). */
  fixFaces: boolean
  hasRunpodKey: boolean
  /** Topaz's model on fal.ai, e.g. "Proteus" or "Starlight Precise 2.5". */
  topazModel: string
  hasFalKey: boolean
}

export interface RenderProgress {
  sceneId: string
  shotId: string
  done: number
  total: number
}

/** Where a shot's AI video is; an empty text means it finished or stopped. */
export interface VideoProgress {
  sceneId: string
  shotId: string
  text: string
  /** How a clip left over from the last time the app ran turned out, with its last message. */
  resumed?: { ok: boolean; text: string }
}

/** Video service settings as the window sees them: never the keys themselves. */
export interface VideoSettingsView {
  hasFalKey: boolean
  /** The fal.ai key that only reads the balance. */
  hasFalBillingKey: boolean
  hasAivideoapiKey: boolean
  hasRunpodKey: boolean
  runpodEndpoint: string
  ltxSize: LtxSize
  seedanceService: SeedanceService
  seedanceTier: SeedanceTier
  seedanceAudio: boolean
  wanResolution: WanResolution
  wanAudio: boolean
  /** Settings every shot starts with, by fal.ai endpoint. */
  falDefaults: FalSettings
}

/** The fal.ai account's credit, read with the billing key (or the generating key when that one may). */
export type FalBalance = { state: 'none' } | { state: 'ok'; balance: number; currency: string; account: string } | { state: 'error'; text: string }

/** What a shot's next clip will cost, in US dollars. */
export interface ClipCost {
  /** Null when nobody can say before the clip is made. */
  low: number | null
  high: number | null
  /** `fal`: fal.ai priced this very request for this account. `list`: worked out from published prices. */
  from: 'fal' | 'list'
  /** Only part of the price could be worked out. */
  atLeast?: boolean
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
  listTakes(root: string, sceneId: string): Promise<Take[]>
  /** Renders the shot's move in Blender and files it under Takes/ for review. */
  renderTake(root: string, sceneId: string, shotId: string, quality: TakeQuality): Promise<Take>
  cancelRender(): Promise<void>
  onRenderProgress(cb: (p: RenderProgress | null) => void): () => void
  /** Moves the take to Approved/. */
  approveTake(root: string, sceneId: string, file: string): Promise<Take[]>
  /** Moves the take to the project's Trash. */
  rejectTake(root: string, sceneId: string, file: string): Promise<Take[]>
  /** Shows the take (or, with upscaled, its 4K copy) in the file browser. */
  revealTake(root: string, sceneId: string, file: string, upscaled?: boolean): Promise<void>
  // 4K upscale of takes on the user's Upscale4K GPU worker (RunPod pod); see main/upscale.ts
  upscaleSettings(): Promise<UpscaleSettingsView>
  /** A password given as null is removed; it is stored encrypted and never comes back. */
  upscaleUpdateSettings(patch: {
    podId?: string
    token?: string | null
    engine?: UpscaleEngine
    fixFaces?: boolean
    topazModel?: string
  }): Promise<UpscaleSettingsView>
  /** Saves a 4K copy of the take next to it and returns the scene's takes. */
  upscaleTake(root: string, sceneId: string, file: string, engine?: UpscaleEngine): Promise<Take[]>
  upscaleCancel(file?: string): Promise<void>
  onUpscaleProgress(cb: (p: UpscaleProgress) => void): () => void
  // Agent
  agentState(): Promise<AgentState>
  onAgentState(cb: (s: AgentState) => void): () => void
  onAgentError(cb: (msg: string) => void): () => void
  agentSettings(): Promise<AgentSettings & { mcpError: string }>
  agentUpdateSettings(
    patch: Partial<
      Pick<AgentSettings, 'provider' | 'models' | 'localURL' | 'autoApplyBlender' | 'blenderScripts' | 'cameraMode' | 'mcpEnabled' | 'mcpPort'>
    > & { newToken?: boolean }
  ): Promise<AgentSettings & { mcpError: string }>
  /** Stores the key encrypted by the system keychain; null removes it. */
  agentSetKey(provider: ProviderId, key: string | null): Promise<void>
  agentModels(provider: ProviderId): Promise<string[]>
  /** Renders the shot into Scenes/<scene>/Shots/<label>/: animation.mp4, first_frame.png, last_frame.png (optional) and shot.json. */
  exportShot(
    root: string,
    sceneId: string,
    shotId: string,
    opts: { lastStill: boolean; quality?: ExportQuality }
  ): Promise<{ folder: string; files: string[]; locked?: string[] }>
  revealExport(root: string, sceneId: string, label: string): Promise<void>
  /** Whether Claude Code is installed here and signed in to the user's claude.ai account. */
  claudeStatus(): Promise<{ status: 'missing' | 'signed_out' | 'ready'; detail: string }>
  /** Opens Claude Code's sign-in in its own window (it continues in the browser). */
  claudeLogin(): Promise<void>
  // Phone camera
  /** Starts the phone page on this computer's Wi-Fi address; returns its link and a QR code picture. */
  phoneStart(): Promise<{ url: string; qr: string; others: string[] }>
  phoneStop(): Promise<void>
  phoneSend(msg: Record<string, unknown>): void
  onPhoneMessage(cb: (msg: Record<string, unknown>) => void): () => void
  onPhoneStatus(cb: (connected: boolean) => void): () => void
  agentSetActive(root: string | null, sceneId: string | null): Promise<void>
  agentSend(root: string, text: string, attach?: { sceneId: string; file: string }[]): Promise<void>
  agentStop(): Promise<void>
  agentNewChat(): Promise<void>
  proposalResolve(id: string, verdict: 'accept' | 'reject', appliedLocally: boolean): Promise<Proposal>
  /** Fired when the app changed a scene's files outside the window (an accepted suggestion). */
  onProjectChanged(cb: (e: { what: 'shots' | 'set' | 'text'; root: string; sceneId: string }) => void): () => void
  // Photos: the location bible and a folder per character (Photos/Locations, Photos/Characters)
  photosList(root: string): Promise<PhotoLibrary>
  photosAddGroup(root: string, kind: PhotoKind, name: string): Promise<PhotoLibrary>
  photosRenameGroup(root: string, kind: PhotoKind, from: string, to: string): Promise<PhotoLibrary>
  /** Moves the folder to the project's Trash. */
  photosRemoveGroup(root: string, kind: PhotoKind, name: string): Promise<PhotoLibrary>
  photosSetNotes(root: string, kind: PhotoKind, name: string, notes: string): Promise<PhotoLibrary>
  /** Copies pictures in; without paths, asks with a dialog. */
  photosImport(root: string, kind: PhotoKind, name: string, paths?: string[]): Promise<PhotoLibrary>
  /** Moves the picture to the project's Trash. */
  photosRemove(root: string, kind: PhotoKind, name: string, file: string): Promise<PhotoLibrary>

  // AI video: a shot's prompt, guide render and photos sent to Seedance (fal.ai) or LTX (RunPod)
  videoSettings(): Promise<VideoSettingsView>
  /** A key given as null is removed; keys are stored encrypted and never come back. */
  videoUpdateSettings(patch: {
    falKey?: string | null
    falBillingKey?: string | null
    aivideoapiKey?: string | null
    runpodKey?: string | null
    runpodEndpoint?: string
    ltxSize?: LtxSize
    seedanceService?: SeedanceService
    seedanceTier?: SeedanceTier
    seedanceAudio?: boolean
    wanResolution?: WanResolution
    wanAudio?: boolean
    /** Keeps a fal.ai generator's settings for every shot; null forgets them. */
    falDefaults?: { id: string; values: FalValues | null }
  }): Promise<VideoSettingsView>
  /** The credit left on the fal.ai account. */
  falBalance(): Promise<FalBalance>
  /** Something that changes the balance happened: a key was saved, or a clip or upscale ended. */
  onFalBalanceStale(cb: () => void): () => void
  /** What making this shot's clip will cost with its settings as they are now. Never charged for. */
  videoCost(shot: Shot): Promise<ClipCost>
  /** Asks the LTX endpoint whether it answers; returns a short status line. */
  videoCheckLtx(): Promise<string>
  /** The video generators on fal.ai. `refresh` asks fal.ai again even when the list is recent. */
  falModels(refresh?: boolean): Promise<FalCatalog>
  /** One generator's settings, as fal.ai describes them. */
  falSpec(id: string): Promise<FalSpec>
  /** Asks for a file and copies it into the project's Media folder; returns it as "Media/<name>", or null when cancelled. */
  falPickFile(root: string, media: FalMedia): Promise<string | null>
  /** Makes the shot's clip with its model and files it as the shot's next take. */
  videoGenerate(root: string, sceneId: string, shotId: string): Promise<Take>
  /** Has the agent write or rewrite the shot's prompt for its generator (see promptGuides.ts). It is returned, not saved. */
  videoWritePrompt(root: string, sceneId: string, shotId: string): Promise<{ prompt: string; promptFor: PromptWrittenFor }>
  videoCancelPrompt(shotId: string): Promise<void>
  videoCancel(shotId?: string): Promise<void>
  onVideoProgress(cb: (p: VideoProgress) => void): () => void

  // Reference pictures
  listReferences(root: string, sceneId: string): Promise<{ file: string; url: string }[]>
  /** Copies pictures into the scene's references folder; without paths, asks with a dialog. */
  importReferences(root: string, sceneId: string, paths?: string[]): Promise<{ file: string; url: string }[]>
  removeReference(root: string, sceneId: string, file: string): Promise<{ file: string; url: string }[]>
  /** The path of a file dropped on the window. */
  pathForFile(file: File): string

  // Updating the app itself from its code folder (main/updater.ts)
  /** Fetches the branch Video Generating App runs from and says whether a newer version is there. */
  appUpdateStatus(): Promise<AppUpdateStatus>
  /** Downloads and builds the newer version, then restarts the app. Resolves false when it was already current. */
  appUpdate(): Promise<boolean>
  onAppUpdateProgress(cb: (p: AppUpdateProgress) => void): () => void
}

export interface AppUpdateStatus {
  /** available: newer commits are waiting; unavailable: not running from a git checkout. */
  state: 'available' | 'current' | 'unavailable' | 'error'
  text: string
  branch?: string
  upstream?: string
  /** How many commits the code folder is behind its branch. */
  behind?: number
  /** The newest commit's title. */
  latest?: string
}

export interface AppUpdateProgress {
  step: 'download' | 'install' | 'build' | 'restart'
  text: string
}
