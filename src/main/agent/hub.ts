import { promises as fs } from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { PROVIDERS, applyTextEdit, type AgentSettings, type AgentState, type ChatMessage, type ChatPart, type Proposal, type ProposalBody, type ProviderId } from '../../shared/agent'
import { findNode } from '../../shared/binder'
import { newShot } from '../../shared/shots'
import * as project from '../project'
import { claudeLogin, claudeStatus, findClaude, runClaude, type ClaudeStatus } from './claudecode'
import { Conversation, SYSTEM_PROMPT, completeText, listModels } from './llm'
import { McpHttpServer } from './mcp'
import { runTool, summarize, type ToolResult, type ToolServices } from './tools'

/** What the agent layer needs from the rest of the app. */
export interface HubDeps extends Omit<ToolServices, 'propose' | 'active' | 'scriptsAllowed' | 'setChanged'> {
  broadcast(channel: string, payload: unknown): void
  /** Encrypted with the system keychain (Electron safeStorage). */
  encrypt(text: string): string
  decrypt(blob: string): string
  readSettings(): Promise<StoredAgentSettings>
  writeSettings(s: StoredAgentSettings): Promise<void>
  buildSet(root: string, sceneId: string, set: unknown): Promise<void>
  syncCameras(root: string, sceneId: string): Promise<void>
  version: string
  /** The window applies agents' changes to the open scene itself (see store.tsx); without it they are applied here at once. */
  windowApplies?: boolean
  /** An empty folder Claude Code runs in. */
  claudeWorkDir: string
}

export interface StoredAgentSettings {
  provider?: ProviderId
  models?: Partial<Record<ProviderId, string>>
  localURL?: string
  keys?: Partial<Record<ProviderId, string>>
  autoApplyBlender?: boolean
  blenderScripts?: boolean
  cameraMode?: 'manual' | 'auto'
  mcpEnabled?: boolean
  mcpPort?: number
  mcpToken?: string
}

const MAX_LOG = 200

export class AgentHub {
  private activeProject: { root: string; sceneId: string | null } | null = null
  private state: AgentState = { busy: false, messages: [], proposals: [], activity: [] }
  private convo: Conversation | null = null
  private abort: AbortController | null = null
  private stored: StoredAgentSettings = {}
  private mcp: McpHttpServer
  private mcpError = ''
  /** Claude Code conversation to resume, per project. */
  private claudeSession: string | null = null

  constructor(private deps: HubDeps) {
    this.mcp = new McpHttpServer((name, input, source) => this.tool(name, input, source), deps.version)
  }

  async init(): Promise<void> {
    this.stored = await this.deps.readSettings()
    if (!this.stored.mcpToken) {
      this.stored.mcpToken = randomBytes(24).toString('base64url')
      await this.deps.writeSettings(this.stored)
    }
    await this.startMcp()
  }

  private async startMcp(): Promise<void> {
    try {
      this.mcp.acceptMainToken = this.stored.mcpEnabled ?? true
      await this.mcp.start(this.stored.mcpPort ?? 47321, this.stored.mcpToken!)
      this.mcpError = ''
    } catch (e) {
      this.mcpError = e instanceof Error ? e.message : String(e)
    }
  }

  settings(): AgentSettings & { mcpError: string } {
    const s = this.stored
    return {
      provider: s.provider ?? 'claudecode',
      models: { claudecode: PROVIDERS.claudecode.defaultModel, anthropic: PROVIDERS.anthropic.defaultModel, ...s.models },
      localURL: s.localURL ?? PROVIDERS.local.baseURL,
      hasKey: Object.fromEntries(Object.entries(s.keys ?? {}).map(([k, v]) => [k, !!v])),
      autoApplyBlender: s.autoApplyBlender ?? false,
      blenderScripts: s.blenderScripts ?? false,
      cameraMode: s.cameraMode ?? 'manual',
      mcpEnabled: s.mcpEnabled ?? true,
      mcpPort: s.mcpPort ?? 47321,
      mcpToken: s.mcpToken ?? '',
      mcpRunning: this.mcp.running && this.mcp.acceptMainToken,
      mcpError: this.mcpError
    }
  }

  async updateSettings(patch: Partial<Pick<AgentSettings, 'provider' | 'models' | 'localURL' | 'autoApplyBlender' | 'blenderScripts' | 'cameraMode' | 'mcpEnabled' | 'mcpPort'>> & { newToken?: boolean }): Promise<ReturnType<AgentHub['settings']>> {
    const before = this.settings()
    const s = this.stored
    if (patch.provider && patch.provider in PROVIDERS) s.provider = patch.provider
    if (patch.models) s.models = { ...s.models, ...patch.models }
    if (typeof patch.localURL === 'string') s.localURL = patch.localURL.trim()
    if (typeof patch.autoApplyBlender === 'boolean') s.autoApplyBlender = patch.autoApplyBlender
    if (typeof patch.blenderScripts === 'boolean') s.blenderScripts = patch.blenderScripts
    if (patch.cameraMode === 'manual' || patch.cameraMode === 'auto') s.cameraMode = patch.cameraMode
    if (typeof patch.mcpEnabled === 'boolean') s.mcpEnabled = patch.mcpEnabled
    if (typeof patch.mcpPort === 'number' && patch.mcpPort >= 1024 && patch.mcpPort < 65536) s.mcpPort = Math.round(patch.mcpPort)
    if (patch.newToken) s.mcpToken = randomBytes(24).toString('base64url')
    await this.deps.writeSettings(s)
    const after = this.settings()
    if (before.provider !== after.provider || before.models[before.provider] !== after.models[after.provider] || before.localURL !== after.localURL) {
      this.convo = null
      this.claudeSession = null
    }
    // The server also serves Claude Code runs, so it keeps running; the setting decides whether outside agents get in.
    this.mcp.acceptMainToken = after.mcpEnabled
    if (!this.mcp.running || before.mcpPort !== after.mcpPort || patch.newToken) await this.startMcp()
    return this.settings()
  }

  async setKey(provider: ProviderId, key: string | null): Promise<void> {
    this.stored.keys = { ...this.stored.keys }
    if (key && key.trim()) this.stored.keys[provider] = this.deps.encrypt(key.trim())
    else delete this.stored.keys[provider]
    await this.deps.writeSettings(this.stored)
    this.convo = null
  }

  private config(provider = this.settings().provider): { provider: ProviderId; model: string; apiKey: string; baseURL?: string } {
    const s = this.settings()
    const blob = this.stored.keys?.[provider]
    const apiKey = blob ? this.deps.decrypt(blob) : ''
    if (PROVIDERS[provider].needsKey && !apiKey) throw new Error(`Add your ${PROVIDERS[provider].label} API key in the agent settings first`)
    return { provider, model: s.models[provider] ?? '', apiKey, baseURL: provider === 'local' ? s.localURL : undefined }
  }

  async models(provider: ProviderId): Promise<string[]> {
    if (provider === 'claudecode') return ['default', 'opus', 'sonnet', 'haiku', 'claude-opus-5-5', 'claude-sonnet-5-5']
    return listModels(this.config(provider))
  }

  claudeStatus(): Promise<{ status: ClaudeStatus; detail: string }> {
    return claudeStatus()
  }

  claudeLogin(): void {
    claudeLogin()
  }

  setActive(root: string | null, sceneId: string | null): void {
    if (this.activeProject?.root !== root) {
      this.convo = null
      this.claudeSession = null
      this.state = { ...this.state, messages: [] }
      this.push()
    }
    this.activeProject = root ? { root, sceneId } : null
  }

  getState(): AgentState {
    return this.state
  }

  private push(): void {
    this.deps.broadcast('agentState', this.state)
  }

  newChat(): void {
    this.abort?.abort()
    this.convo = null
    this.claudeSession = null
    this.state = { ...this.state, messages: [], busy: false }
    this.push()
  }

  stop(): void {
    this.abort?.abort()
  }

  private services(): ToolServices {
    return {
      ...this.deps,
      active: () => this.activeProject,
      scriptsAllowed: () => !!this.stored.blenderScripts,
      setChanged: (root, sceneId) => this.deps.broadcast('setChanged', { root, sceneId }),
      propose: (root, sceneId, body, source) => this.propose(root, sceneId, body, source)
    }
  }

  /** Runs a tool for any agent and logs it with its source. */
  async tool(name: string, input: Record<string, unknown>, source: string): Promise<ToolResult> {
    const r = await runTool(this.services(), name, input, source)
    this.state.activity = [{ at: new Date().toISOString(), source, tool: name, summary: r.isError ? r.text : summarize(name, input), ok: !r.isError }, ...this.state.activity].slice(0, MAX_LOG)
    this.push()
    void this.logTool(name, input, source, r)
    return r
  }

  /** Keeps every tool call on disk (agent-log.jsonl next to the app's settings), so a bad run can be looked at later. */
  private async logTool(name: string, input: Record<string, unknown>, source: string, r: ToolResult): Promise<void> {
    try {
      const file = path.join(path.dirname(this.deps.claudeWorkDir), 'agent-log.jsonl')
      const st = await fs.stat(file).catch(() => null)
      if (st && st.size > 5 * 1024 * 1024) await fs.rename(file, file.replace(/\.jsonl$/, '.old.jsonl'))
      const entry = { at: new Date().toISOString(), source, tool: name, input: JSON.stringify(input).slice(0, 8000), ok: !r.isError, result: r.text.slice(0, 2000), images: r.images?.length ?? 0 }
      await fs.appendFile(file, JSON.stringify(entry) + '\n')
    } catch {
      // Logging must never break a tool call.
    }
  }

  /** Sends a message to the built-in agent; progress arrives through agentState broadcasts. */
  async send(text: string, images: { mime: string; data: string; url?: string }[] = []): Promise<void> {
    if (this.state.busy) throw new Error('The agent is still working on the last message')
    const cfg = this.config()
    if (!cfg.model) throw new Error('Pick a model in the agent settings first')
    if (cfg.provider === 'claudecode') return this.sendClaude(text, images, cfg.model)
    if (!this.convo) this.convo = Conversation.create(cfg)
    const convo = this.convo
    const source = `${PROVIDERS[cfg.provider].label.replace(/ \(.*\)$/, '')} (${cfg.model})`
    const reply: ChatMessage = { role: 'assistant', parts: [] }
    this.state.messages = [...this.state.messages, { role: 'user', parts: [...images.filter((i) => i.url).map((i) => ({ type: 'image' as const, url: i.url! })), { type: 'text', text }] }, reply]
    this.state.busy = true
    this.reply = reply
    this.push()
    const abort = new AbortController()
    this.abort = abort
    try {
      await convo.send(
        text,
        images.map(({ mime, data }) => ({ mime, data })),
        (name, input) => this.tool(name, input, source),
        { part: (p) => (reply.parts.push(p), this.push()) },
        abort.signal
      )
    } catch (e) {
      // A failed turn leaves the history half-written; the next message starts fresh.
      if (this.convo === convo) this.convo = null
      const msg = abort.signal.aborted ? 'Stopped.' : e instanceof Error ? e.message : String(e)
      this.state.messages = [...this.state.messages, { role: 'error', parts: [{ type: 'text', text: msg }] }]
    } finally {
      this.state.busy = false
      this.abort = null
      this.reply = null
      this.push()
    }
  }

  /** Whether the chosen provider can be shown pictures. Many local models can't, and fail when sent one. */
  seesPictures(): boolean {
    return this.settings().provider !== 'local'
  }

  /** One question and its answer in text, with the provider and model picked for the chat but outside the chat: no tools, no history. */
  async ask(system: string, text: string, images: { mime: string; data: string }[], signal: AbortSignal): Promise<string> {
    const cfg = this.config()
    if (!cfg.model) throw new Error('Pick a model in the agent settings first')
    if (cfg.provider !== 'claudecode') return completeText(cfg, system, text, images, signal)
    const bin = findClaude()
    if (!bin) throw new Error('Claude Code is not installed on this computer. Install it, or pick another provider in the agent settings.')
    const parts: ChatPart[] = []
    await runClaude({
      bin,
      model: cfg.model,
      systemPrompt: system,
      resume: null,
      text,
      images,
      part: (p) => void parts.push(p),
      changed: () => undefined,
      signal,
      workDir: this.deps.claudeWorkDir
    })
    return parts.map((p) => (p.type === 'text' ? p.text : '')).join('')
  }

  /** One message through Claude Code with the user's own sign-in; its tools come back through the MCP server. */
  private async sendClaude(text: string, images: { mime: string; data: string; url?: string }[], model: string): Promise<void> {
    const bin = findClaude()
    if (!bin) throw new Error('Claude Code is not installed on this computer. Install it, or pick another provider in the agent settings.')
    if (!this.mcp.running) await this.startMcp()
    if (!this.mcp.running) throw new Error(`Video Generating App's tool server is not running: ${this.mcpError}`)
    const source = model === 'default' ? 'Claude' : `Claude (${model})`
    const token = randomBytes(24).toString('base64url')
    const reply: ChatMessage = { role: 'assistant', parts: [] }
    this.state.messages = [...this.state.messages, { role: 'user', parts: [...images.filter((i) => i.url).map((i) => ({ type: 'image' as const, url: i.url! })), { type: 'text', text }] }, reply]
    this.state.busy = true
    this.reply = reply
    this.push()
    const abort = new AbortController()
    this.abort = abort
    this.mcp.runTokens.set(token, source)
    try {
      this.claudeSession = await runClaude({
        bin,
        model,
        systemPrompt: SYSTEM_PROMPT,
        mcp: { url: `http://127.0.0.1:${this.settings().mcpPort}/mcp`, token },
        resume: this.claudeSession,
        text,
        images: images.map(({ mime, data }) => ({ mime, data })),
        part: (p) => (reply.parts.push(p), this.push()),
        changed: () => this.push(),
        signal: abort.signal,
        workDir: this.deps.claudeWorkDir
      })
    } catch (e) {
      this.claudeSession = null
      const msg = abort.signal.aborted ? 'Stopped.' : e instanceof Error ? e.message : String(e)
      this.state.messages = [...this.state.messages, { role: 'error', parts: [{ type: 'text', text: msg }] }]
    } finally {
      this.mcp.runTokens.delete(token)
      this.state.busy = false
      this.abort = null
      this.reply = null
      this.push()
    }
  }

  /** The reply the built-in agent is writing, so its changes show inside it. */
  private reply: ChatMessage | null = null

  /**
   * An agent's change. There is no approval step: it is applied at once and shown in the chat. Sets
   * are built here; other changes go through the window when it has the scene open (it owns the
   * open editor and shot list), and are applied from here if the window does not take them.
   */
  private async propose(root: string, sceneId: string, body: ProposalBody, source: string): Promise<{ id: string; auto: boolean; status: Proposal['status']; error?: string }> {
    const node = findNode(this.deps.meta(root).binder, sceneId)
    const blenderOnly = body.kind === 'environment' || body.kind === 'camera'
    const p: Proposal = {
      ...body,
      id: `p${Date.now().toString(36)}${randomBytes(2).toString('hex')}`,
      root,
      sceneId,
      sceneTitle: node?.title ?? '',
      source,
      at: new Date().toISOString(),
      status: 'pending',
      blenderOnly
    }
    this.state.proposals = [p, ...this.state.proposals].slice(0, 100)
    const change = { type: 'change' as const, id: p.id }
    if (this.reply) this.reply.parts.push(change)
    else this.state.messages = [...this.state.messages, { role: 'assistant', parts: [{ type: 'text', text: `${source}:` }, change] }]
    this.push()
    if (body.kind === 'environment') {
      const r = await this.resolve(p.id, 'accept', false)
      if (r.status === 'failed') throw new Error(`Building the set failed: ${r.error ?? 'unknown error'}`)
    } else {
      // Give the window a moment to apply it to what is on screen.
      for (let i = 0; this.deps.windowApplies && i < 40 && p.status === 'pending'; i++) await new Promise((r) => setTimeout(r, 100))
      if (p.status === 'pending') await this.resolve(p.id, 'accept', false)
    }
    return { id: p.id, auto: true, status: p.status, ...(p.error ? { error: p.error } : {}) }
  }

  /**
   * Accepts or rejects a proposal. appliedLocally means the window already made the change itself
   * (the scene is open there), so only the record changes.
   */
  async resolve(id: string, verdict: 'accept' | 'reject', appliedLocally: boolean): Promise<Proposal> {
    const p = this.state.proposals.find((x) => x.id === id)
    if (!p) throw new Error('That suggestion is no longer there')
    if (p.status !== 'pending') return p
    if (verdict === 'reject') {
      p.status = 'rejected'
    } else {
      try {
        if (!appliedLocally) await this.apply(p)
        p.status = 'accepted'
      } catch (e) {
        p.status = 'failed'
        p.error = e instanceof Error ? e.message : String(e)
      }
    }
    this.state.proposals = [...this.state.proposals]
    this.push()
    return p
  }

  private async apply(p: Proposal): Promise<void> {
    const { root, sceneId } = p
    const meta = (): ReturnType<HubDeps['meta']> => this.deps.meta(root)
    switch (p.kind) {
      case 'environment':
        await this.deps.buildSet(root, sceneId, p.set)
        this.deps.broadcast('setChanged', { root, sceneId })
        return
      case 'shots':
        await this.deps.serial(root, async () => {
          const shots = await project.readShots(root, meta(), sceneId)
          const added = p.shots.map((x) => newShot(randomBytes(4).toString('hex'), x))
          await project.writeShots(root, meta(), sceneId, [...shots, ...added])
        })
        this.deps.broadcast('shotsChanged', { root, sceneId })
        return
      case 'camera':
        await this.deps.serial(root, async () => {
          const shots = await project.readShots(root, meta(), sceneId)
          if (!shots.some((s) => s.id === p.shotId)) throw new Error('That shot is no longer in the list')
          await project.writeShots(root, meta(), sceneId, shots.map((s) => (s.id === p.shotId ? { ...s, camera: p.camera } : s)))
        })
        await this.deps.syncCameras(root, sceneId)
        this.deps.broadcast('shotsChanged', { root, sceneId })
        return
      case 'edit':
        await this.deps.serial(root, async () => {
          const text = await project.readScene(root, meta(), sceneId)
          const next = applyTextEdit(text, p.find, p.replace)
          if (next === null) throw new Error('The passage has changed since the suggestion was made')
          await project.writeScene(root, meta(), sceneId, next)
        })
        this.deps.broadcast('sceneTextChanged', { root, sceneId })
        return
    }
  }

  async shutdown(): Promise<void> {
    this.abort?.abort()
    await this.mcp.stop()
  }
}
