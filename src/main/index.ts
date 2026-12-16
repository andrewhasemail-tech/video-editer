import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { findNode } from '../shared/binder'
import type { ProjectMeta } from '../shared/types'
import * as project from './project'

/** The last saved meta per open project root; scene reads and writes resolve file names through it. */
const open = new Map<string, ProjectMeta>()
const recentFile = (): string => path.join(app.getPath('userData'), 'recent.json')

async function recent(): Promise<string[]> {
  try {
    return JSON.parse(await fs.readFile(recentFile(), 'utf8')) as string[]
  } catch {
    return []
  }
}

async function remember(root: string): Promise<void> {
  const list = [root, ...(await recent()).filter((r) => r !== root)].slice(0, 8)
  await fs.mkdir(path.dirname(recentFile()), { recursive: true })
  await project.writeFileAtomic(recentFile(), JSON.stringify(list, null, 2))
}

/** Project operations on one root run one at a time, so a scene write never lands mid-rename. */
const queues = new Map<string, Promise<unknown>>()
function serial<T>(root: string, job: () => Promise<T>): Promise<T> {
  const run = (queues.get(root) ?? Promise.resolve()).then(job, job)
  queues.set(root, run.catch(() => undefined))
  return run
}

function metaFor(root: string): ProjectMeta {
  const meta = open.get(root)
  if (!meta) throw new Error('That project is not open')
  return meta
}

function registerIpc(): void {
  ipcMain.handle('recentProjects', () => recent())

  ipcMain.handle('chooseFolder', async (e) => {
    const win = BrowserWindow.fromWebContents(e.sender)!
    const res = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'] })
    return res.canceled ? null : res.filePaths[0]
  })

  ipcMain.handle('createProject', async (_e, parentDir: string, name: string) => {
    const info = await project.createProject(parentDir, name)
    open.set(info.root, info.meta)
    await remember(info.root)
    return info
  })

  ipcMain.handle('openProject', async (e, root?: string) => {
    let dir = root
    if (!dir) {
      const win = BrowserWindow.fromWebContents(e.sender)!
      const res = await dialog.showOpenDialog(win, { title: 'Open a Storyframe project folder', properties: ['openDirectory'] })
      if (res.canceled) return null
      dir = res.filePaths[0]
    }
    const info = await project.loadProject(dir)
    open.set(info.root, info.meta)
    await remember(info.root)
    return info
  })

  ipcMain.handle('saveProject', (_e, root: string, meta: ProjectMeta) =>
    serial(root, async () => {
      const before = metaFor(root)
      const incoming = project.carryFiles(before, meta)
      await project.trashOrphans(root, before, incoming)
      const saved = await project.saveProject(root, incoming)
      open.set(root, saved)
      return saved
    })
  )

  ipcMain.handle('readScene', (_e, root: string, id: string) =>
    serial(root, () => project.readScene(root, metaFor(root), id))
  )
  ipcMain.handle('writeScene', (_e, root: string, id: string, md: string) =>
    serial(root, () => project.writeScene(root, metaFor(root), id, md))
  )

  ipcMain.handle('revealInFolder', async (_e, root: string, id?: string) => {
    const node = id ? findNode(metaFor(root).binder, id) : undefined
    const target = node?.file ? path.join(root, 'Scenes', node.file) : root
    await shell.openPath(target)
  })
}

function createWindow(): void {
  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 960,
    minHeight: 600,
    backgroundColor: '#16171A',
    title: 'Storyframe',
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false
    }
  })
  // Links open in the system browser, never inside the app window.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  if (process.env.ELECTRON_RENDERER_URL) void win.loadURL(process.env.ELECTRON_RENDERER_URL)
  else void win.loadFile(path.join(__dirname, '../renderer/index.html'))
}

app.whenReady().then(() => {
  registerIpc()
  createWindow()
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
