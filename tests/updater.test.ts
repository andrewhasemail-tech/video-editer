import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { AppUpdater, needsInstall, run, type Run } from '../src/main/updater'
import type { AppUpdateProgress } from '../src/shared/types'

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'init.defaultBranch=main', ...args], { cwd, encoding: 'utf8' }).trim()

/** A remote, the app's code folder cloned from it, and a second clone that pushes new versions. */
async function repos(): Promise<{ app: string; dev: string }> {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'sf-update-'))
  const remote = path.join(tmp, 'remote.git')
  const dev = path.join(tmp, 'dev')
  await fs.mkdir(remote)
  git(remote, 'init', '--bare', '-q')
  git(tmp, 'clone', '-q', remote, dev)
  await fs.writeFile(path.join(dev, 'package.json'), '{"name":"storyframe"}')
  await fs.writeFile(path.join(dev, 'a.txt'), 'one')
  git(dev, 'add', '.')
  git(dev, 'commit', '-qm', 'First version')
  git(dev, 'push', '-q', 'origin', 'HEAD:main')
  git(tmp, 'clone', '-q', '-b', 'main', remote, path.join(tmp, 'app'))
  return { app: path.join(tmp, 'app'), dev }
}

async function publish(dev: string, file: string, text: string, title: string): Promise<void> {
  await fs.writeFile(path.join(dev, file), text)
  git(dev, 'add', '.')
  git(dev, 'commit', '-qm', title)
  git(dev, 'push', '-q', 'origin', 'HEAD:main')
}

/** Real git, recorded npm. */
function runner(): { run: Run; npm: string[][] } {
  const npm: string[][] = []
  return { npm, run: async (cmd, args, cwd) => (cmd === 'npm' ? (npm.push(args), '') : run(cmd, args, cwd)) }
}

// Real git in temporary folders: slow on Windows with antivirus scanning, so allow 60 s a test.
describe('app updater', { timeout: 60_000 }, () => {
  it('says when the folder is not a git checkout', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sf-noupdate-'))
    expect((await new AppUpdater(dir).status()).state).toBe('unavailable')
  })

  it('finds new commits, fast-forwards, builds and reports each step', async () => {
    const { app, dev } = await repos()
    const r = runner()
    const steps: AppUpdateProgress['step'][] = []
    const up = new AppUpdater(app, { run: r.run, progress: (p) => steps.push(p.step) })
    expect((await up.status()).state).toBe('current')
    expect(await up.update()).toBe(false)

    await publish(dev, 'a.txt', 'two', 'Add a 1440p setting')
    const s = await up.status()
    expect(s).toMatchObject({ state: 'available', branch: 'main', behind: 1, latest: 'Add a 1440p setting' })
    expect(await up.update()).toBe(true)
    expect(await fs.readFile(path.join(app, 'a.txt'), 'utf8')).toBe('two')
    expect(r.npm).toEqual([['run', 'build']])
    expect(steps).toEqual(['download', 'build', 'restart'])
    expect((await up.status()).state).toBe('current')
  })

  it('installs packages first when package.json changed', async () => {
    const { app, dev } = await repos()
    const r = runner()
    await publish(dev, 'package.json', '{"name":"storyframe","version":"0.2.0"}', 'New package')
    expect(await new AppUpdater(app, { run: r.run }).update()).toBe(true)
    expect(r.npm).toEqual([['install'], ['run', 'build']])
  })

  it('leaves the folder alone when its own changes would be overwritten', async () => {
    const { app, dev } = await repos()
    const r = runner()
    await fs.writeFile(path.join(app, 'a.txt'), 'edited here')
    await publish(dev, 'a.txt', 'two', 'Upstream change')
    await expect(new AppUpdater(app, { run: r.run }).update()).rejects.toThrow(/changes of its own/)
    expect(await fs.readFile(path.join(app, 'a.txt'), 'utf8')).toBe('edited here')
    expect(r.npm).toEqual([])
  })

  it('reinstalls only for package changes', () => {
    expect(needsInstall(['src/main/index.ts'])).toBe(false)
    expect(needsInstall(['package-lock.json', 'src/a.ts'])).toBe(true)
  })
})
