import { contextBridge, ipcRenderer } from 'electron'
import type { StoryframeApi } from '../shared/types'

const api: StoryframeApi = {
  recentProjects: () => ipcRenderer.invoke('recentProjects'),
  chooseFolder: () => ipcRenderer.invoke('chooseFolder'),
  createProject: (parentDir, name) => ipcRenderer.invoke('createProject', parentDir, name),
  openProject: (root) => ipcRenderer.invoke('openProject', root),
  saveProject: (root, meta) => ipcRenderer.invoke('saveProject', root, meta),
  readScene: (root, id) => ipcRenderer.invoke('readScene', root, id),
  writeScene: (root, id, md) => ipcRenderer.invoke('writeScene', root, id, md),
  revealInFolder: (root, id) => ipcRenderer.invoke('revealInFolder', root, id)
}

contextBridge.exposeInMainWorld('storyframe', api)
