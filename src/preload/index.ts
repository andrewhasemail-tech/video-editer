import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type { StoryframeApi } from '../shared/types'

function on<T>(channel: string, cb: (payload: T) => void): () => void {
  const fn = (_e: Electron.IpcRendererEvent, payload: T): void => cb(payload)
  ipcRenderer.on(channel, fn)
  return () => void ipcRenderer.removeListener(channel, fn)
}

const api: StoryframeApi = {
  recentProjects: () => ipcRenderer.invoke('recentProjects'),
  chooseFolder: () => ipcRenderer.invoke('chooseFolder'),
  createProject: (parentDir, name) => ipcRenderer.invoke('createProject', parentDir, name),
  openProject: (root) => ipcRenderer.invoke('openProject', root),
  initProject: (dir) => ipcRenderer.invoke('initProject', dir),
  saveProject: (root, meta) => ipcRenderer.invoke('saveProject', root, meta),
  readScene: (root, id) => ipcRenderer.invoke('readScene', root, id),
  writeScene: (root, id, md) => ipcRenderer.invoke('writeScene', root, id, md),
  revealInFolder: (root, id) => ipcRenderer.invoke('revealInFolder', root, id),
  readShots: (root, id) => ipcRenderer.invoke('readShots', root, id),
  writeShots: (root, id, shots) => ipcRenderer.invoke('writeShots', root, id, shots),
  exportShots: (root, id, format) => ipcRenderer.invoke('exportShots', root, id, format),
  blenderStatus: () => ipcRenderer.invoke('blenderStatus'),
  blenderStart: () => ipcRenderer.invoke('blenderStart'),
  blenderChoose: () => ipcRenderer.invoke('blenderChoose'),
  onBlenderStatus: (cb) => {
    const fn = (_e: Electron.IpcRendererEvent, s: Parameters<typeof cb>[0]): void => cb(s)
    ipcRenderer.on('blenderStatus', fn)
    return () => void ipcRenderer.removeListener('blenderStatus', fn)
  },
  loadSet: (root, id) => ipcRenderer.invoke('loadSet', root, id),
  syncCameras: (root, id) => ipcRenderer.invoke('syncCameras', root, id),
  renderFrame: (root, id, key) => ipcRenderer.invoke('renderFrame', root, id, key),
  listTakes: (root, id) => ipcRenderer.invoke('listTakes', root, id),
  renderTake: (root, id, shotId, quality) => ipcRenderer.invoke('renderTake', root, id, shotId, quality),
  cancelRender: () => ipcRenderer.invoke('cancelRender'),
  onRenderProgress: (cb) => {
    const fn = (_e: Electron.IpcRendererEvent, p: Parameters<typeof cb>[0]): void => cb(p)
    ipcRenderer.on('renderProgress', fn)
    return () => void ipcRenderer.removeListener('renderProgress', fn)
  },
  approveTake: (root, id, file) => ipcRenderer.invoke('approveTake', root, id, file),
  rejectTake: (root, id, file) => ipcRenderer.invoke('rejectTake', root, id, file),
  revealTake: (root, id, file, upscaled) => ipcRenderer.invoke('revealTake', root, id, file, upscaled),
  upscaleSettings: () => ipcRenderer.invoke('upscaleSettings'),
  upscaleUpdateSettings: (patch) => ipcRenderer.invoke('upscaleUpdateSettings', patch),
  upscaleTake: (root, sceneId, file, engine) => ipcRenderer.invoke('upscaleTake', root, sceneId, file, engine),
  upscaleCancel: (file) => ipcRenderer.invoke('upscaleCancel', file),
  onUpscaleProgress: (cb) => on('upscaleProgress', cb),
  agentState: () => ipcRenderer.invoke('agentState'),
  onAgentState: (cb) => on('agentState', cb),
  onAgentError: (cb) => on('agentError', cb),
  agentSettings: () => ipcRenderer.invoke('agentSettings'),
  agentUpdateSettings: (patch) => ipcRenderer.invoke('agentUpdateSettings', patch),
  agentSetKey: (provider, key) => ipcRenderer.invoke('agentSetKey', provider, key),
  agentModels: (provider) => ipcRenderer.invoke('agentModels', provider),
  claudeStatus: () => ipcRenderer.invoke('claudeStatus'),
  exportShot: (root, sceneId, shotId, opts) => ipcRenderer.invoke('exportShot', root, sceneId, shotId, opts),
  revealExport: (root, sceneId, label) => ipcRenderer.invoke('revealExport', root, sceneId, label),
  claudeLogin: () => ipcRenderer.invoke('claudeLogin'),
  phoneStart: () => ipcRenderer.invoke('phoneStart'),
  phoneStop: () => ipcRenderer.invoke('phoneStop'),
  phoneSend: (msg) => ipcRenderer.send('phoneSend', msg),
  onPhoneMessage: (cb) => on('phoneMessage', cb),
  onPhoneStatus: (cb) => on('phoneStatus', cb),
  agentSetActive: (root, sceneId) => ipcRenderer.invoke('agentSetActive', root, sceneId),
  agentSend: (root, text, attach) => ipcRenderer.invoke('agentSend', root, text, attach),
  agentStop: () => ipcRenderer.invoke('agentStop'),
  agentNewChat: () => ipcRenderer.invoke('agentNewChat'),
  proposalResolve: (id, verdict, local) => ipcRenderer.invoke('proposalResolve', id, verdict, local),
  onProjectChanged: (cb) => {
    const offs = [
      on<{ root: string; sceneId: string }>('shotsChanged', (e) => cb({ what: 'shots', ...e })),
      on<{ root: string; sceneId: string }>('setChanged', (e) => cb({ what: 'set', ...e })),
      on<{ root: string; sceneId: string }>('sceneTextChanged', (e) => cb({ what: 'text', ...e }))
    ]
    return () => offs.forEach((off) => off())
  },
  listReferences: (root, id) => ipcRenderer.invoke('listReferences', root, id),
  photosList: (root) => ipcRenderer.invoke('photosList', root),
  photosAddGroup: (root, kind, name) => ipcRenderer.invoke('photosAddGroup', root, kind, name),
  photosRenameGroup: (root, kind, from, to) => ipcRenderer.invoke('photosRenameGroup', root, kind, from, to),
  photosRemoveGroup: (root, kind, name) => ipcRenderer.invoke('photosRemoveGroup', root, kind, name),
  photosSetNotes: (root, kind, name, notes) => ipcRenderer.invoke('photosSetNotes', root, kind, name, notes),
  photosImport: (root, kind, name, paths) => ipcRenderer.invoke('photosImport', root, kind, name, paths),
  photosRemove: (root, kind, name, file) => ipcRenderer.invoke('photosRemove', root, kind, name, file),
  videoSettings: () => ipcRenderer.invoke('videoSettings'),
  videoUpdateSettings: (patch) => ipcRenderer.invoke('videoUpdateSettings', patch),
  falBalance: () => ipcRenderer.invoke('falBalance'),
  onFalBalanceStale: (cb) => on('falBalanceStale', cb),
  videoCost: (shot) => ipcRenderer.invoke('videoCost', shot),
  videoCheckLtx: () => ipcRenderer.invoke('videoCheckLtx'),
  falModels: (refresh) => ipcRenderer.invoke('falModels', refresh),
  falSpec: (id) => ipcRenderer.invoke('falSpec', id),
  falPickFile: (root, media) => ipcRenderer.invoke('falPickFile', root, media),
  videoGenerate: (root, sceneId, shotId) => ipcRenderer.invoke('videoGenerate', root, sceneId, shotId),
  videoWritePrompt: (root, sceneId, shotId) => ipcRenderer.invoke('videoWritePrompt', root, sceneId, shotId),
  videoCancelPrompt: (shotId) => ipcRenderer.invoke('videoCancelPrompt', shotId),
  videoCancel: (shotId) => ipcRenderer.invoke('videoCancel', shotId),
  onVideoProgress: (cb) => on('videoProgress', cb),
  importReferences: (root, id, paths) => ipcRenderer.invoke('importReferences', root, id, paths),
  removeReference: (root, id, file) => ipcRenderer.invoke('removeReference', root, id, file),
  pathForFile: (file) => webUtils.getPathForFile(file),
  appUpdateStatus: () => ipcRenderer.invoke('appUpdateStatus'),
  appUpdate: () => ipcRenderer.invoke('appUpdate'),
  onAppUpdateProgress: (cb) => on('appUpdateProgress', cb)
}

contextBridge.exposeInMainWorld('storyframe', api)
