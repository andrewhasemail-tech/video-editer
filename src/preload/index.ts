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
  exportShots: (root, id, format) => ipcRenderer.invoke('exportShots', root, id, format)
}

contextBridge.exposeInMainWorld('storyframe', api)
