import { spawn, execFile } from 'node:child_process'
import { existsSync, promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { ChatPart } from '../../shared/agent'

/**
 * Runs Claude through the Claude Code program on this computer, signed in with the user's own
 * claude.ai account, so no API key is needed. Each message is one `claude -p` run; the
 * conversation continues with --resume. Claude Code's own tools (files, commands, web) are off:
 * the only tools are Video Generating App's, reached through the app's local MCP server with a token that
 * lives only for that run.
 */

export type ClaudeStatus = 'missing' | 'signed_out' | 'ready'

/** Finds the Claude Code program: on the PATH, then where its installer puts it. */
export function findClaude(): string | null {
  const exe = process.platform === 'win32' ? 'claude.exe' : 'claude'
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue
    const p = path.join(dir, exe)
    if (existsSync(p)) return p
  }
  const home = os.homedir()
  const guesses = [path.join(home, '.local', 'bin', exe), path.join(home, '.claude', 'local', exe)]
  if (process.platform === 'darwin') guesses.push('/opt/homebrew/bin/claude', '/usr/local/bin/claude')
  return guesses.find((p) => existsSync(p)) ?? null
}

/** The environment without Anthropic or Claude settings, so Claude Code uses the user's own sign-in, never an API key. */
export function cleanEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDE|ANTHROPIC)/i.test(k)))
}

export async function claudeStatus(): Promise<{ status: ClaudeStatus; detail: string }> {
  const bin = findClaude()
  if (!bin) return { status: 'missing', detail: 'Claude Code is not installed on this computer' }
  return new Promise((resolve) => {
    execFile(bin, ['auth', 'status'], { env: cleanEnv(), timeout: 20_000, windowsHide: true }, (err, stdout) => {
      try {
        const j = JSON.parse(String(stdout)) as { loggedIn?: boolean; subscriptionType?: string; authMethod?: string }
        resolve(j.loggedIn ? { status: 'ready', detail: j.subscriptionType ? `Signed in (${j.subscriptionType})` : 'Signed in' } : { status: 'signed_out', detail: 'Not signed in' })
      } catch {
        resolve({ status: 'signed_out', detail: err ? err.message.split('\n')[0] : 'Could not read the sign-in status' })
      }
    })
  })
}

/** Opens `claude auth login` in its own console window; it carries on in the browser. */
export function claudeLogin(): void {
  const bin = findClaude()
  if (!bin) throw new Error('Claude Code is not installed on this computer')
  const opts = { env: cleanEnv(), detached: true, stdio: 'ignore' as const }
  // `start` opens a new console; its first quoted argument is the window title.
  if (process.platform === 'win32') spawn('cmd.exe', ['/c', 'start', '"Claude sign-in"', `"${bin}"`, 'auth', 'login'], { ...opts, windowsVerbatimArguments: true }).unref()
  else if (process.platform === 'darwin') spawn('open', ['-a', 'Terminal', bin, '--args', 'auth', 'login'], opts).unref()
  else spawn(bin, ['auth', 'login'], opts).unref()
}

export interface ClaudeRun {
  bin: string
  /** Model alias or id; "default" leaves it to Claude Code and the user's plan. */
  model: string
  systemPrompt: string
  /** Video Generating App's tools for this run, with a one-off token. Left out, Claude answers in text without any tools. */
  mcp?: { url: string; token: string }
  resume: string | null
  text: string
  images: { mime: string; data: string }[]
  part(p: ChatPart): void
  /** A part already sent grew (streamed text). */
  changed(): void
  signal: AbortSignal
  /** Folder Claude Code runs in; kept empty. */
  workDir: string
}

/** Builds the arguments; exported for tests. */
export function claudeArgs(r: Pick<ClaudeRun, 'model' | 'systemPrompt' | 'resume'>, mcpConfigFile: string, tools = true): string[] {
  const args = [
    '-p',
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--verbose',
    '--include-partial-messages',
    '--system-prompt', r.systemPrompt,
    '--tools', '',
    '--strict-mcp-config',
    '--mcp-config', mcpConfigFile,
    ...(tools ? ['--allowedTools', 'mcp__storyframe__*'] : []),
    '--permission-mode', 'dontAsk',
    '--setting-sources', 'project',
    '--disable-slash-commands',
    '--no-chrome',
    '--max-turns', tools ? '100' : '1'
  ]
  if (r.model && r.model !== 'default') args.push('--model', r.model)
  if (r.resume) args.push('--resume', r.resume)
  return args
}

/** Turns one line of Claude Code's stream-json output into what the chat shows. */
export interface ReadState {
  text: (ChatPart & { type: 'text' }) | null
  sessionId: string | null
  error: string | null
}

export function readEvent(line: string, st: ReadState, out: Pick<ClaudeRun, 'part' | 'changed'>): void {
  let ev: Record<string, unknown>
  try {
    ev = JSON.parse(line)
  } catch {
    return
  }
  if (ev.type === 'stream_event') {
    const e = ev.event as { type?: string; delta?: { type?: string; text?: string }; content_block?: { type?: string; name?: string } }
    if (e?.type === 'content_block_delta' && e.delta?.type === 'text_delta' && e.delta.text) {
      if (!st.text) {
        st.text = { type: 'text', text: e.delta.text }
        out.part(st.text)
      } else {
        st.text.text += e.delta.text
        out.changed()
      }
    } else if (e?.type === 'content_block_start' && e.content_block?.type === 'tool_use') {
      st.text = null
      out.part({ type: 'tool', name: String(e.content_block.name ?? '').replace(/^mcp__storyframe__/, ''), summary: '', ok: true })
    } else if (e?.type === 'message_start') {
      st.text = null
    }
  } else if (ev.type === 'result') {
    if (typeof ev.session_id === 'string') st.sessionId = ev.session_id
    if (ev.is_error) st.error = String(ev.result ?? ev.subtype ?? 'Claude Code reported an error').slice(0, 400)
  }
}

/** Runs one message through Claude Code. Returns the session id to resume next time. */
export async function runClaude(r: ClaudeRun): Promise<string | null> {
  await fs.mkdir(r.workDir, { recursive: true })
  // A random part too: the chat and a prompt can start in the same millisecond.
  const cfgFile = path.join(r.workDir, `mcp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`)
  const cfg = { mcpServers: r.mcp ? { storyframe: { type: 'http', url: r.mcp.url, headers: { Authorization: `Bearer ${r.mcp.token}` } } } : {} }
  await fs.writeFile(cfgFile, JSON.stringify(cfg), { mode: 0o600 })
  const st: ReadState = { text: null, sessionId: null, error: null }
  let stderr = ''
  try {
    return await new Promise<string | null>((resolve, reject) => {
      const child = spawn(r.bin, claudeArgs(r, cfgFile, !!r.mcp), { cwd: r.workDir, env: cleanEnv(), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
      const onAbort = (): void => void child.kill()
      r.signal.addEventListener('abort', onAbort, { once: true })
      let buf = ''
      child.stdout.setEncoding('utf8')
      child.stdout.on('data', (d: string) => {
        buf += d
        let i: number
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i).trim()
          buf = buf.slice(i + 1)
          if (line) readEvent(line, st, r)
        }
      })
      child.stderr.setEncoding('utf8')
      child.stderr.on('data', (d: string) => void (stderr = (stderr + d).slice(-4000)))
      child.on('error', (e) => reject(e))
      child.on('close', (code) => {
        r.signal.removeEventListener('abort', onAbort)
        if (buf.trim()) readEvent(buf.trim(), st, r)
        if (r.signal.aborted) return reject(new Error('Stopped.'))
        if (st.error) return reject(new Error(st.error))
        if (code !== 0 && !st.sessionId) return reject(new Error(stderr.trim().split('\n').slice(-3).join(' ').slice(0, 400) || `Claude Code stopped (code ${code})`))
        resolve(st.sessionId)
      })
      const content = [
        ...r.images.map((im) => ({ type: 'image', source: { type: 'base64', media_type: im.mime, data: im.data } })),
        { type: 'text', text: r.text }
      ]
      child.stdin.end(JSON.stringify({ type: 'user', message: { role: 'user', content } }) + '\n')
    })
  } finally {
    await fs.rm(cfgFile, { force: true })
  }
}
