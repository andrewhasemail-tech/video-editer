import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, promises as fs } from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import type { BlenderStatus } from '../shared/types'

/** Where Blender usually lives, newest version first. */
export async function findBlender(): Promise<string | null> {
  const found: string[] = []
  const versioned = async (dir: string, exe: string): Promise<void> => {
    try {
      const names = (await fs.readdir(dir)).filter((n) => /^Blender/i.test(n))
      names.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
      for (const n of names) found.push(path.join(dir, n, exe))
    } catch {
      /* not there */
    }
  }
  if (process.platform === 'win32') {
    for (const base of [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs')]) {
      if (base) await versioned(path.join(base, 'Blender Foundation'), 'blender.exe')
    }
    for (const steam of [process.env['ProgramFiles(x86)'], process.env.ProgramFiles]) {
      if (steam) found.push(path.join(steam, 'Steam', 'steamapps', 'common', 'Blender', 'blender.exe'))
    }
  } else if (process.platform === 'darwin') {
    found.push('/Applications/Blender.app/Contents/MacOS/Blender', path.join(os.homedir(), 'Applications/Blender.app/Contents/MacOS/Blender'))
  } else {
    found.push('/usr/bin/blender', '/usr/local/bin/blender', '/snap/bin/blender', path.join(os.homedir(), '.local/bin/blender'))
  }
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (dir) found.push(path.join(dir, process.platform === 'win32' ? 'blender.exe' : 'blender'))
  }
  return found.find((p) => existsSync(p)) ?? null
}

interface Pending {
  resolve(v: unknown): void
  reject(e: Error): void
  timer: NodeJS.Timeout
}

export interface BridgeLaunch {
  /** The program to run: blender, or a Python with the bpy module for tests. */
  command: string
  /** Arguments before the bridge script's own: e.g. --background --factory-startup --python. */
  prefix: string[]
  script: string
}

export function blenderLaunch(exe: string, script: string): BridgeLaunch {
  return { command: exe, prefix: ['--background', '--factory-startup', '--python'], script }
}

/**
 * Runs Blender in the background with the Video Generating App bridge and sends it commands over a
 * local socket guarded by a random token. Commands go one at a time, as Blender runs them.
 */
export class BlenderBridge {
  private proc: ChildProcess | null = null
  private sock: net.Socket | null = null
  private starting: Promise<void> | null = null
  private pending = new Map<number, Pending>()
  private nextId = 1
  private buf = ''
  private token = ''
  private chain: Promise<unknown> = Promise.resolve()
  private log: string[] = []
  status: BlenderStatus = { state: 'stopped' }

  /** Called with each frame a take render finishes: job id, frames done, frames in all. */
  onProgress: (job: string, done: number, total: number) => void = () => {}

  constructor(
    private launch: BridgeLaunch,
    private onStatus: (s: BlenderStatus) => void = () => {}
  ) {}

  private set(s: BlenderStatus): void {
    this.status = s
    this.onStatus(s)
  }

  /** The last lines Blender printed, for error messages. */
  tail(): string {
    return this.log.slice(-8).join('\n')
  }

  start(): Promise<void> {
    if (this.sock && !this.sock.destroyed) return Promise.resolve()
    this.starting ??= this.boot().finally(() => (this.starting = null))
    return this.starting
  }

  private boot(): Promise<void> {
    this.token = randomBytes(24).toString('hex')
    this.set({ ...this.status, state: 'starting' })
    const { command, prefix, script } = this.launch
    const proc = spawn(command, [...prefix, script, '--', '--token', this.token], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    this.proc = proc
    this.log = []
    return new Promise<void>((resolve, reject) => {
      let ready = false
      const fail = (msg: string): void => {
        if (ready) return
        ready = true
        this.set({ state: 'error', message: msg })
        reject(new Error(msg))
      }
      const timer = setTimeout(() => fail('Blender took too long to start'), 90_000)
      let out = ''
      const onData = (d: Buffer): void => {
        out += d.toString('utf8')
        const lines = out.split(/\r?\n/)
        out = lines.pop() ?? ''
        for (const line of lines) {
          this.log.push(line)
          if (this.log.length > 200) this.log.shift()
          const p = /^STORYFRAME_PROGRESS (\S*) (\d+) (\d+)/.exec(line)
          if (p) this.onProgress(p[1], Number(p[2]), Number(p[3]))
          const m = /^STORYFRAME_READY (\d+)/.exec(line)
          if (m && !ready) {
            this.connect(Number(m[1])).then(
              () => {
                ready = true
                clearTimeout(timer)
                resolve()
              },
              (e: Error) => fail(e.message)
            )
          }
        }
      }
      proc.stdout!.on('data', onData)
      proc.stderr!.on('data', (d: Buffer) => {
        for (const line of d.toString('utf8').split(/\r?\n/)) if (line) this.log.push(line)
      })
      proc.on('error', (e) => {
        clearTimeout(timer)
        fail(`Could not start Blender: ${e.message}`)
      })
      proc.on('exit', (code) => {
        clearTimeout(timer)
        this.proc = null
        this.sock?.destroy()
        this.sock = null
        const err = new Error(`Blender stopped (exit code ${code ?? 'none'})`)
        for (const p of this.pending.values()) {
          clearTimeout(p.timer)
          p.reject(err)
        }
        this.pending.clear()
        if (!ready) fail(`${err.message}\n${this.tail()}`)
        else this.set({ state: 'stopped', version: this.status.version })
      })
    })
  }

  private connect(port: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const sock = net.createConnection({ host: '127.0.0.1', port }, () => {
        this.sock = sock
        this.call<{ version: string }>('ping').then((r) => {
          this.set({ state: 'ready', version: r.version })
          resolve()
        }, reject)
      })
      sock.setEncoding('utf8')
      sock.on('data', (d: string) => this.onData(d))
      sock.on('error', reject)
    })
  }

  private onData(d: string): void {
    this.buf += d
    let i: number
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i)
      this.buf = this.buf.slice(i + 1)
      if (!line.trim()) continue
      let msg: { id: number; ok: boolean; result?: unknown; error?: string }
      try {
        msg = JSON.parse(line)
      } catch {
        continue
      }
      const p = this.pending.get(msg.id)
      if (!p) continue
      this.pending.delete(msg.id)
      clearTimeout(p.timer)
      if (msg.ok) p.resolve(msg.result)
      else p.reject(new Error(msg.error ?? 'Blender command failed'))
    }
  }

  /** Sends one command (starting Blender if needed) and waits for its answer. */
  request<T>(cmd: string, args: Record<string, unknown> = {}, timeoutMs = 60_000): Promise<T> {
    const run = async (): Promise<T> => {
      await this.start()
      return this.call<T>(cmd, args, timeoutMs)
    }
    const next = this.chain.then(run, run)
    this.chain = next.catch(() => undefined)
    return next
  }

  private call<T>(cmd: string, args: Record<string, unknown> = {}, timeoutMs = 60_000): Promise<T> {
    const sock = this.sock
    if (!sock) return Promise.reject(new Error('Blender is not running'))
    const id = this.nextId++
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`Blender did not answer "${cmd}" in time`))
      }, timeoutMs)
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer })
      sock.write(JSON.stringify({ id, token: this.token, cmd, args }) + '\n')
    })
  }

  /** Stops Blender at once, e.g. to cancel a long render. The next request starts it again. */
  kill(): void {
    this.proc?.kill()
  }

  async stop(): Promise<void> {
    const proc = this.proc
    if (!proc) return
    try {
      await Promise.race([this.call('quit', {}, 5000), new Promise((r) => setTimeout(r, 5000))])
    } catch {
      /* already gone */
    }
    if (this.proc) this.proc.kill()
  }
}
