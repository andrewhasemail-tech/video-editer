import { contextBridge, ipcRenderer } from 'electron'
import type { StoryframeApi } from '../shared/types'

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
  revealTake: (root, id, file) => ipcRenderer.invoke('revealTake', root, id, file)
}

contextBridge.exposeInMainWorld('storyframe', api)
