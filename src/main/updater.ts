import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import type { AppUpdateProgress, AppUpdateStatus } from '../shared/types'

/** Runs a program in a folder and returns what it printed; rejects with its error output. */
export type Run = (cmd: string, args: string[], cwd: string) => Promise<string>

export const run: Run = (cmd, args, cwd) =>
  new Promise((resolve, reject) => {
    // npm is npm.cmd on Windows, which only starts through a shell.
    const shell = process.platform === 'win32' && cmd === 'npm'
    execFile(cmd, args, { cwd, shell, windowsHide: true, maxBuffer: 64 * 1024 * 1024, timeout: 15 * 60_000 }, (err, stdout, stderr) => {
      if (err) reject(new Error((String(stderr).trim() || String(stdout).trim() || err.message).split('\n').slice(-6).join('\n')))
      else resolve(String(stdout))
    })
  })

/** Files whose change means the packages must be installed again before building. */
export function needsInstall(changed: string[]): boolean {
  return changed.some((f) => f === 'package.json' || f === 'package-lock.json')
}

/**
 * Updates Video Generating App when it runs from a git checkout (the desktop shortcut runs the code
 * folder itself): fetches its branch, fast-forwards to it, reinstalls packages if they changed,
 * rebuilds out/ and leaves the restart to the caller.
 */
export class AppUpdater {
  private busy = false

  constructor(
    private readonly dir: string,
    private readonly opts: { run?: Run; build?: boolean; progress?: (p: AppUpdateProgress) => void } = {}
  ) {}

  private git(...args: string[]): Promise<string> {
    return (this.opts.run ?? run)('git', args, this.dir).then((s) => s.trim())
  }

  private say(step: AppUpdateProgress['step'], text: string): void {
    this.opts.progress?.({ step, text })
  }

  /** Looks for new commits on the branch this copy follows (fetches it first). */
  async status(): Promise<AppUpdateStatus> {
    if (!existsSync(path.join(this.dir, '.git')))
      return { state: 'unavailable', text: 'This copy of Video Generating App was not installed from its code folder, so it cannot update itself.' }
    try {
      const branch = await this.git('rev-parse', '--abbrev-ref', 'HEAD')
      if (branch === 'HEAD') return { state: 'unavailable', text: 'The code folder is not on a branch, so there is nothing to update from.' }
      const upstream = await this.git('rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}').catch(() => `origin/${branch}`)
      const [remote, ...rest] = upstream.split('/')
      await this.git('fetch', '--quiet', remote, rest.join('/'))
      const behind = Number(await this.git('rev-list', '--count', `HEAD..${upstream}`)) || 0
      const latest = behind ? await this.git('log', '-1', '--format=%s', upstream) : undefined
      if (behind === 0) return { state: 'current', branch, upstream, behind, text: 'Video Generating App is up to date.' }
      return { state: 'available', branch, upstream, behind, latest, text: `${behind} new ${behind === 1 ? 'change' : 'changes'}: ${latest}` }
    } catch (e) {
      return { state: 'error', text: `Could not check for updates: ${e instanceof Error ? e.message : String(e)}` }
    }
  }

  /** Pulls the new version and rebuilds it. Returns true when there was something to install. */
  async update(): Promise<boolean> {
    if (this.busy) throw new Error('An update is already running')
    this.busy = true
    try {
      const s = await this.status()
      if (s.state === 'current') return false
      if (s.state !== 'available') throw new Error(s.text)
      const before = await this.git('rev-parse', 'HEAD')
      this.say('download', 'Downloading the new version…')
      await this.git('merge', '--ff-only', s.upstream!).catch((e: Error) => {
        // Git refuses rather than overwrite files changed in the code folder itself.
        throw new Error(`The code folder has changes of its own that the new version would overwrite, so nothing was changed. ${e.message}`)
      })
      const changed = (await this.git('diff', '--name-only', before, 'HEAD')).split('\n').filter(Boolean)
      const npm = (args: string[]): Promise<string> => (this.opts.run ?? run)('npm', args, this.dir)
      if (needsInstall(changed)) {
        this.say('install', 'Installing new packages…')
        await npm(['install'])
      }
      if (this.opts.build !== false) {
        this.say('build', 'Building the new version…')
        await npm(['run', 'build'])
      }
      this.say('restart', 'Restarting Video Generating App…')
      return true
    } finally {
      this.busy = false
    }
  }
}
