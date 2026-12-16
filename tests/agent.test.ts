import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AgentHub, type StoredAgentSettings } from '../src/main/agent/hub'
import { applyTextEdit, parseCamKeyLoose, parseSetSpec } from '../src/shared/agent'
import { listScenes } from '../src/shared/binder'
import type { ProjectMeta } from '../src/shared/types'
import { createProject, readScene, readShots, writeScene } from '../src/main/project'

describe('agent input cleaning', () => {
  it('limits a set description', () => {
    const spec = parseSetSpec({
      objects: [{ name: 'Wall', shape: 'pyramid', pos: [0, 0, 9999], size: [0, 2, 3], color: [2, -1, 0.5] }, null, 'x'],
      sky: [0.1, 0.2, 0.3],
      sun: { elevation: 200 }
    })
    expect(spec.objects).toHaveLength(1)
    expect(spec.objects[0]).toMatchObject({ name: 'Wall', shape: 'box', pos: [0, 0, 500], size: [0.01, 2, 3], color: [1, 0, 0.5] })
    expect(spec.sun).toEqual({ elevation: 90, azimuth: 30, strength: 3 })
    expect(parseSetSpec({ objects: Array.from({ length: 500 }, () => ({})) }).objects).toHaveLength(200)
  })

  it('rejects a camera that looks at itself', () => {
    expect(parseCamKeyLoose({ pos: [1, 1, 1], target: [1, 1, 1] })).toBeNull()
    expect(parseCamKeyLoose({ pos: [0, -5, 1.6], target: [0, 0, 1.6], lens: 2 })).toEqual({ pos: [0, -5, 1.6], target: [0, 0, 1.6], lens: 8 })
  })

  it('edits only a passage that occurs exactly once', () => {
    expect(applyTextEdit('He runs. She waits.', 'She waits.', 'She leaves.')).toBe('He runs. She leaves.')
    expect(applyTextEdit('a b a', 'a', 'c')).toBeNull()
    expect(applyTextEdit('a b', 'z', 'c')).toBeNull()
    expect(applyTextEdit('a b', '', 'c')).toBeNull()
  })
})

describe('agent hub over MCP', () => {
  let dir: string
  let root: string
  let meta: ProjectMeta
  let hub: AgentHub
  let stored: StoredAgentSettings
  const port = 40000 + Math.floor(Math.random() * 20000)
  const events: string[] = []
  const built: unknown[] = []

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'storyframe-agent-'))
    const info = await createProject(dir, 'Night Shift')
    root = info.root
    meta = info.meta
    const scene = listScenes(meta.binder)[0]
    await writeScene(root, meta, scene.id, 'INT. DINER - NIGHT\n\nMara waits by the window.\n')
    stored = { mcpPort: port }
    events.length = 0
    built.length = 0
    hub = new AgentHub({
      meta: () => meta,
      serial: (_r, job) => job(),
      renderFrame: async () => ({ png: Buffer.from(''), engine: 'none' }),
      blenderAvailable: async () => true,
      broadcast: (ch) => void events.push(ch),
      encrypt: (t) => `enc:${t}`,
      decrypt: (b) => b.slice(4),
      readSettings: async () => stored,
      writeSettings: async (s) => void (stored = s),
      buildSet: async (_r, _s, set) => void built.push(set),
      syncCameras: async () => undefined,
      version: 'test'
    })
    await hub.init()
    hub.setActive(root, scene.id)
  })

  afterEach(async () => {
    await hub.shutdown()
    await fs.rm(dir, { recursive: true, force: true })
  })

  const connect = async (token: string): Promise<Client> => {
    const client = new Client({ name: 'vitest', version: '1' })
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }))
    return client
  }

  it('refuses a wrong token and browser origins', async () => {
    expect(hub.settings().mcpRunning).toBe(true)
    await expect(connect('wrong')).rejects.toThrow()
    const res = await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${stored.mcpToken}`, Origin: 'https://evil.example' } })
    expect(res.status).toBe(403)
  })

  it('lets an outside agent read, propose and edit, and keeps changes waiting for the user', async () => {
    const client = await connect(stored.mcpToken!)
    const { tools } = await client.listTools()
    expect(tools.map((t) => t.name)).toEqual(expect.arrayContaining(['list_scenes', 'read_scene', 'propose_shots', 'build_environment', 'suggest_edit']))

    const scenes = await client.callTool({ name: 'list_scenes', arguments: {} })
    expect(JSON.stringify(scenes.content)).toContain('Night Shift')
    const read = await client.callTool({ name: 'read_scene', arguments: {} })
    expect(JSON.stringify(read.content)).toContain('Mara waits by the window.')

    await client.callTool({ name: 'propose_shots', arguments: { shots: [{ description: 'Mara at the window', type: 'Close-up', lens: 85, move: 'Static', length: 4 }] } })
    await client.callTool({ name: 'suggest_edit', arguments: { find: 'Mara waits by the window.', replace: 'Mara waits, watching the rain.', reason: 'More visual' } })
    await client.callTool({ name: 'build_environment', arguments: { summary: 'A diner', objects: [{ name: 'Counter', shape: 'box', pos: [0, 0, 0.5], size: [4, 1, 1], color: [0.5, 0.3, 0.2] }] } })

    const scene = listScenes(meta.binder)[0]
    const state = hub.getState()
    expect(state.proposals.map((p) => p.kind).sort()).toEqual(['edit', 'environment', 'shots'])
    expect(state.proposals.every((p) => p.status === 'pending' && p.source === 'MCP: vitest')).toBe(true)
    expect(state.activity).toHaveLength(5)
    // Nothing changed yet.
    expect(await readShots(root, meta, scene.id)).toHaveLength(0)
    expect(built).toHaveLength(0)

    for (const p of state.proposals) await hub.resolve(p.id, p.kind === 'environment' ? 'reject' : 'accept', false)
    const shots = await readShots(root, meta, scene.id)
    expect(shots).toHaveLength(1)
    expect(shots[0]).toMatchObject({ type: 'Close-up', lens: 85, description: 'Mara at the window' })
    expect(await readScene(root, meta, scene.id)).toContain('Mara waits, watching the rain.')
    expect(built).toHaveLength(0)
    expect(events).toEqual(expect.arrayContaining(['shotsChanged', 'sceneTextChanged']))
    await client.close()
  })

  it('builds a set at once when auto-apply is on, and never auto-applies text', async () => {
    await hub.updateSettings({ autoApplyBlender: true })
    const client = await connect(stored.mcpToken!)
    await client.callTool({ name: 'build_environment', arguments: { summary: 'A diner', objects: [{ name: 'Counter', shape: 'box', pos: [0, 0, 0.5], size: [4, 1, 1], color: [0.5, 0.3, 0.2] }] } })
    await client.callTool({ name: 'suggest_edit', arguments: { find: 'Mara', replace: 'Ada', reason: 'Rename' } })
    expect(built).toHaveLength(1)
    const kinds = Object.fromEntries(hub.getState().proposals.map((p) => [p.kind, p.status]))
    expect(kinds).toEqual({ environment: 'accepted', edit: 'pending' })
    await client.close()
  })

  it('keeps keys encrypted and a new token locks out the old one', async () => {
    await hub.setKey('anthropic', 'sk-test')
    expect(stored.keys?.anthropic).toBe('enc:sk-test')
    expect(hub.settings().hasKey.anthropic).toBe(true)
    expect(JSON.stringify(hub.settings())).not.toContain('sk-test')
    const old = stored.mcpToken!
    await hub.updateSettings({ newToken: true })
    expect(stored.mcpToken).not.toBe(old)
    await expect(connect(old)).rejects.toThrow()
    const c = await connect(stored.mcpToken!)
    await c.close()
  })
})
