import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { findNode } from '../shared/binder'
import { shotsToCsv, shotsToHtml, type Shot } from '../shared/shots'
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
    if (!(await project.isProject(dir))) return { notProject: dir }
    const info = await project.loadProject(dir)
    open.set(info.root, info.meta)
    await remember(info.root)
    return info
  })

  ipcMain.handle('initProject', async (_e, dir: string) => {
    const info = await project.initProject(dir)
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

  ipcMain.handle('readShots', (_e, root: string, id: string) =>
    serial(root, () => project.readShots(root, metaFor(root), id))
  )
  ipcMain.handle('writeShots', (_e, root: string, id: string, shots: Shot[]) =>
    serial(root, () => project.writeShots(root, metaFor(root), id, shots))
  )

  ipcMain.handle('exportShots', async (e, root: string, id: string, format: 'csv' | 'pdf') => {
    const meta = metaFor(root)
    const node = findNode(meta.binder, id)
    if (!node?.file) throw new Error('Scene not found')
    const shots = await serial(root, () => project.readShots(root, meta, id))
    const n = project.sceneNumber(meta, id)
    const win = BrowserWindow.fromWebContents(e.sender)!
    const res = await dialog.showSaveDialog(win, {
      title: 'Export shot list',
      defaultPath: path.join(root, 'Scenes', node.file, `${node.file} shot list.${format}`),
      filters: format === 'csv' ? [{ name: 'CSV', extensions: ['csv'] }] : [{ name: 'PDF', extensions: ['pdf'] }]
    })
    if (res.canceled || !res.filePath) return null
    if (format === 'csv') {
      // A byte-order mark so Excel reads accented characters correctly.
      await project.writeFileAtomic(res.filePath, '\ufeff' + shotsToCsv(n, shots))
    } else {
      const html = shotsToHtml(meta.name, n, node.title, shots)
      const pdfWin = new BrowserWindow({ show: false, webPreferences: { javascript: false, sandbox: true } })
      try {
        await pdfWin.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html))
        const pdf = await pdfWin.webContents.printToPDF({ pageSize: 'A4', landscape: true, printBackground: true })
        await fs.writeFile(res.filePath, pdf)
      } finally {
        pdfWin.destroy()
      }
    }
    return res.filePath
  })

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
    icon: path.join(__dirname, '../../resources/icon.png'),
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

// Groups the taskbar button under Storyframe's own icon on Windows.
if (process.platform === 'win32') app.setAppUserModelId('com.storyframe.app')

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
