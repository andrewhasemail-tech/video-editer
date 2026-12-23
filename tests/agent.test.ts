import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AgentHub, type StoredAgentSettings } from '../src/main/agent/hub'
import { claudeArgs, cleanEnv, readEvent, type ReadState } from '../src/main/agent/claudecode'
import { applyTextEdit, parseCamKeyLoose, parseSetSpec } from '../src/shared/agent'
import { listScenes } from '../src/shared/binder'
import type { ProjectMeta } from '../src/shared/types'
import { createProject, readScene, readShots, writeScene, writeShots } from '../src/main/project'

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

  it('leaves out sky domes and anything that would enclose the photo camera', () => {
    const spec = parseSetSpec({
      camera: { pos: [0, -10, 1.6], target: [0, 0, 1.6], lens: 28 },
      objects: [
        { name: 'Sky dome', shape: 'sphere', pos: [0, 0, 0], size: [400, 400, 400] },
        { name: 'Room', shape: 'box', pos: [0, -8, 2], size: [10, 10, 5] },
        { name: 'Ground', shape: 'plane', pos: [0, 0, 0], size: [200, 200, 1] },
        { name: 'Tree', shape: 'cone', pos: [3, 5, 2], size: [2, 2, 4] },
        { name: 'Steps', shape: 'wedge', pos: [0, 2, 0.5], size: [2, 3, 1] }
      ]
    })
    expect(spec.objects.map((o) => `${o.name}:${o.shape}`)).toEqual(['Ground:plane', 'Tree:cone', 'Steps:wedge'])
    expect(spec.dropped).toEqual(['Sky dome', 'Room'])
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

describe('Claude Code runner', () => {
  it('runs with only Storyframe tools and no API key in the environment', () => {
    const args = claudeArgs({ model: 'default', systemPrompt: 'hi', resume: null }, '/tmp/c.json')
    expect(args).toEqual(expect.arrayContaining(['-p', '--strict-mcp-config', '--mcp-config', '/tmp/c.json', '--allowedTools', 'mcp__storyframe__*', '--setting-sources', 'project']))
    expect(args[args.indexOf('--tools') + 1]).toBe('')
    expect(args).not.toContain('--model')
    expect(claudeArgs({ model: 'sonnet', systemPrompt: '', resume: 's1' }, 'x').join(' ')).toContain('--model sonnet --resume s1')
    // Writing a prompt is one answer in text: no tools at all.
    const plain = claudeArgs({ model: 'default', systemPrompt: 'hi', resume: null }, '/tmp/c.json', false)
    expect(plain).not.toContain('--allowedTools')
    expect(plain[plain.indexOf('--tools') + 1]).toBe('')
    expect(plain[plain.indexOf('--max-turns') + 1]).toBe('1')
    process.env.ANTHROPIC_API_KEY_TEST = 'x'
    process.env.CLAUDE_TEST_VAR = 'x'
    const env = cleanEnv()
    expect(env.ANTHROPIC_API_KEY_TEST).toBeUndefined()
    expect(env.CLAUDE_TEST_VAR).toBeUndefined()
    expect(env.PATH).toBe(process.env.PATH)
    delete process.env.ANTHROPIC_API_KEY_TEST
    delete process.env.CLAUDE_TEST_VAR
  })

  it('reads streamed text, tool use and the result', () => {
    const parts: unknown[] = []
    let changes = 0
    const st: ReadState = { text: null, sessionId: null, error: null }
    const out = { part: (p: never) => void parts.push(p), changed: () => void changes++ }
    const ev = (e: unknown): void => readEvent(JSON.stringify(e), st, out)
    ev({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hel' } } })
    ev({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'lo' } } })
    ev({ type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'tool_use', name: 'mcp__storyframe__read_scene' } } })
    ev({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Done' } } })
    readEvent('not json', st, out)
    ev({ type: 'result', is_error: false, session_id: 'abc' })
    expect(parts).toEqual([{ type: 'text', text: 'Hello' }, { type: 'tool', name: 'read_scene', summary: '', ok: true }, { type: 'text', text: 'Done' }])
    expect(changes).toBe(1)
    expect(st).toMatchObject({ sessionId: 'abc', error: null })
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
  const built: { objects: { name: string }[] }[] = []
  const scripts: { code: string; models: Record<string, string> }[] = []
  const renders: unknown[] = []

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
    scripts.length = 0
    renders.length = 0
    hub = new AgentHub({
      meta: () => meta,
      serial: (_r, job) => job(),
      renderFrame: async (_r, _s, _k, size) => {
        renders.push(size)
        return { png: Buffer.from('png'), engine: 'none' }
      },
      shrinkImage: (data) => ({ data, mime: 'image/jpeg', width: 400, height: 800, origWidth: 816, origHeight: 1456 }),
      models: {
        search: async (q) => (q.includes('chair') ? [{ id: 'armchair_01', name: 'Armchair 01', categories: ['furniture'], tags: ['chair'], size: [0.8, 0.9, 1] }] : []),
        thumbnail: async () => Buffer.from('thumb'),
        fetchModel: async (id) => {
          if (id !== 'armchair_01') throw new Error('Poly Haven answered 404')
          return `/cache/${id}/1k/${id}_1k.gltf`
        }
      },
      exportShot: async () => ({ folder: '/x', files: [] }),
      blenderAvailable: async () => true,
      broadcast: (ch) => void events.push(ch),
      encrypt: (t) => `enc:${t}`,
      decrypt: (b) => b.slice(4),
      readSettings: async () => stored,
      writeSettings: async (s) => void (stored = s),
      buildSet: async (_r, _s, set) => void built.push(set as { objects: { name: string }[] }),
      syncCameras: async () => undefined,
      runBlenderPython: async (_r, _s, code, models) => {
        scripts.push({ code, models })
        return code.includes('boom') ? { output: 'partial', error: 'Traceback: ValueError boom' } : { output: 'made 3 walls' }
      },
      version: 'test',
      claudeWorkDir: path.join(os.tmpdir(), 'sf-claude-run')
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

  it('lets an outside agent read and make changes, which apply at once and show in the chat', async () => {
    const client = await connect(stored.mcpToken!)
    const { tools } = await client.listTools()
    expect(tools.map((t) => t.name)).toEqual(expect.arrayContaining(['list_scenes', 'read_scene', 'propose_shots', 'build_environment', 'suggest_edit']))

    const scenes = await client.callTool({ name: 'list_scenes', arguments: {} })
    expect(JSON.stringify(scenes.content)).toContain('Night Shift')
    const read = await client.callTool({ name: 'read_scene', arguments: {} })
    expect(JSON.stringify(read.content)).toContain('Mara waits by the window.')

    const added = await client.callTool({ name: 'propose_shots', arguments: { shots: [{ description: 'Mara at the window', type: 'Close-up', lens: 85, move: 'Static', length: 4 }] } })
    expect(JSON.stringify(added.content)).toContain('Added 1 shot')
    await client.callTool({ name: 'suggest_edit', arguments: { find: 'Mara waits by the window.', replace: 'Mara waits, watching the rain.', reason: 'More visual' } })
    const missing = (await client.callTool({ name: 'suggest_edit', arguments: { find: 'Not in the scene', replace: 'x', reason: 'Test' } })) as { isError?: boolean }
    expect(missing.isError).toBe(true)
    await client.callTool({ name: 'build_environment', arguments: { summary: 'A diner', objects: [{ name: 'Counter', shape: 'box', pos: [0, 0, 0.5], size: [4, 1, 1], color: [0.5, 0.3, 0.2] }] } })

    const scene = listScenes(meta.binder)[0]
    const state = hub.getState()
    expect(state.proposals.map((p) => [p.kind, p.status]).sort()).toEqual([
      ['edit', 'accepted'],
      ['environment', 'accepted'],
      ['shots', 'accepted']
    ])
    expect(state.proposals.every((p) => p.source === 'MCP: vitest')).toBe(true)
    // Each change is in the chat, after the agent's name.
    const changes = state.messages.flatMap((m) => m.parts.filter((x) => x.type === 'change'))
    expect(changes).toHaveLength(3)
    expect(state.messages[0].parts[0]).toEqual({ type: 'text', text: 'MCP: vitest:' })
    const shots = await readShots(root, meta, scene.id)
    expect(shots).toHaveLength(1)
    expect(shots[0]).toMatchObject({ type: 'Close-up', lens: 85, description: 'Mara at the window' })
    expect(await readScene(root, meta, scene.id)).toContain('Mara waits, watching the rain.')
    expect(built).toHaveLength(1)
    expect(events).toEqual(expect.arrayContaining(['shotsChanged', 'sceneTextChanged']))
    await client.close()
  })

  it('lets agents read the location bible and character photos', async () => {
    const lib = path.join(root, 'Photos', 'Characters', 'Mara')
    await fs.mkdir(lib, { recursive: true })
    await fs.writeFile(path.join(lib, 'face.jpg'), Buffer.from('jpeg'))
    await fs.writeFile(path.join(lib, 'notes.md'), 'Red coat, short hair.')
    const client = await connect(stored.mcpToken!)
    const list = (await client.callTool({ name: 'list_photos', arguments: {} })) as { content: { text?: string }[] }
    expect(JSON.parse(list.content[0].text!)).toEqual({ locations: [], characters: [{ name: 'Mara', notes: 'Red coat, short hair.', photos: ['face.jpg'] }] })
    const pic = (await client.callTool({ name: 'view_photo', arguments: { kind: 'characters', folder: 'Mara', file: 'face.jpg' } })) as { content: { type: string }[] }
    expect(pic.content.map((c) => c.type)).toEqual(['text', 'image'])
    const bad = (await client.callTool({ name: 'view_photo', arguments: { kind: 'characters', folder: 'Mara', file: 'nope.jpg' } })) as { isError?: boolean }
    expect(bad.isError).toBe(true)
    await client.close()
  })

  it('shows the built set next to its photo, at the photo\'s shape, and reports what it left out', async () => {
    const refs = path.join(root, 'Scenes', listScenes(meta.binder)[0].file!, 'references')
    await fs.mkdir(refs, { recursive: true })
    await fs.writeFile(path.join(refs, 'street.jpg'), Buffer.from('jpeg'))
    const client = await connect(stored.mcpToken!)
    const r = (await client.callTool({
      name: 'build_environment',
      arguments: {
        summary: 'A street',
        reference: 'street.jpg',
        camera: { pos: [0, -10, 1.6], target: [0, 0, 1.6], lens: 28 },
        objects: [
          { name: 'Dome', shape: 'sphere', pos: [0, 0, 0], size: [300, 300, 300], color: [0.5, 0.6, 0.9] },
          { name: 'Shop', shape: 'box', pos: [4, 6, 3], size: [6, 4, 6], color: [0.6, 0.5, 0.4] }
        ]
      }
    })) as { content: { type: string; text?: string }[] }
    expect(built[0].objects.map((o) => o.name)).toEqual(['Shop'])
    expect(r.content.filter((c) => c.type === 'image')).toHaveLength(2)
    const text = r.content.find((c) => c.type === 'text')!.text!
    expect(text).toContain('Left out Dome')
    expect(text).toContain('Second: the reference photo')
    // Portrait photo: rendered tall, not 16:9.
    expect(renders.at(-1)).toEqual({ width: 574, height: 1024 })
    await client.close()
  })

  it('finds Poly Haven models and builds them, with boxes for ones it cannot get', async () => {
    const client = await connect(stored.mcpToken!)
    const found = (await client.callTool({ name: 'search_models', arguments: { query: 'wooden chair', pictures: true } })) as { content: { type: string; text?: string }[] }
    expect(found.content.find((c) => c.type === 'text')!.text).toContain('armchair_01')
    expect(found.content.filter((c) => c.type === 'image')).toHaveLength(1)
    const r = (await client.callTool({
      name: 'build_environment',
      arguments: {
        summary: 'A lounge',
        objects: [
          { name: 'Chair', shape: 'model', model: 'armchair_01', pos: [0, 0, 0.5], size: [0.8, 0.9, 1], color: [0.5, 0.5, 0.5] },
          { name: 'Sofa', shape: 'model', model: 'sofa_99', pos: [2, 0, 0.5], size: [2, 0.9, 1], color: [0.5, 0.5, 0.5] },
          { name: 'Sneaky', shape: 'model', model: 'armchair_01', file: '/etc/passwd', pos: [4, 0, 0.5], size: [1, 1, 1], color: [0.5, 0.5, 0.5] }
        ]
      }
    })) as { content: { type: string; text?: string }[] }
    const objs = (built[0] as unknown as { objects: { name: string; shape: string; file?: string }[] }).objects
    expect(objs.map((o) => [o.name, o.shape, o.file])).toEqual([
      ['Chair', 'model', '/cache/armchair_01/1k/armchair_01_1k.gltf'],
      ['Sofa', 'box', undefined],
      ['Sneaky', 'model', '/cache/armchair_01/1k/armchair_01_1k.gltf']
    ])
    const text = r.content.find((c) => c.type === 'text')!.text!
    expect(text).toContain('Models from Poly Haven: armchair_01')
    expect(text).toContain('sofa_99 (Poly Haven answered 404)')
    await client.close()
  })

  it('warns about a tilted camera and about shot cameras left from an earlier set', async () => {
    const scene = listScenes(meta.binder)[0]
    const key = { pos: [0, 0, 1000] as [number, number, number], target: [0, 100, 1000] as [number, number, number], lens: 35 }
    const near = { pos: [0, -8, 1.6] as [number, number, number], target: [0, 0, 1.6] as [number, number, number], lens: 35 }
    await writeShots(root, meta, scene.id, [
      { id: 'a', description: 'Old', type: 'Wide', lens: 35, move: 'Static', length: 3, status: 'draft', camera: { start: key } },
      { id: 'b', description: 'New', type: 'Wide', lens: 35, move: 'Static', length: 3, status: 'draft', camera: { start: near } }
    ])
    const client = await connect(stored.mcpToken!)
    const r = (await client.callTool({
      name: 'build_environment',
      arguments: {
        summary: 'A court',
        camera: { pos: [0, -10, 1.6], target: [0, 0, 5.2], lens: 24 },
        objects: [
          { name: 'Court', shape: 'plane', pos: [0, 0, 0], size: [40, 40, 0], color: [0.6, 0.1, 0.1] },
          { name: 'Oak', shape: 'tree', pos: [-5, 8, 8], size: [12, 9, 16], color: [0.9, 0.4, 0.1] },
          { name: 'Steps', shape: 'stairs', pos: [8, 9, 3], size: [3, 13, 6], color: [0.7, 0.2, 0.2] }
        ]
      }
    })) as { content: { type: string; text?: string }[] }
    const text = r.content.find((c) => c.type === 'text')!.text!
    expect(text).toContain('Shot cameras far outside this set (probably placed for an earlier one): 1A.')
    expect(text).toContain('tilts up 20°')
    expect((built[0] as unknown as { objects: { shape: string }[] }).objects.map((o) => o.shape)).toEqual(['plane', 'tree', 'stairs'])
    await client.close()
  })

  it('runs Blender scripts only when the user allows them, and reports errors', async () => {
    const client = await connect(stored.mcpToken!)
    const off = (await client.callTool({ name: 'run_blender_python', arguments: { code: 'print(1)' } })) as { isError?: boolean; content: { text?: string }[] }
    expect(off.isError).toBe(true)
    expect(off.content[0].text).toContain('Let the agent write Blender scripts')
    expect(scripts).toHaveLength(0)
    await hub.updateSettings({ blenderScripts: true })
    expect(hub.settings().blenderScripts).toBe(true)
    const ok = (await client.callTool({
      name: 'run_blender_python',
      arguments: { code: 'add_box({...})', models: ['armchair_01', '../bad'], camera: { pos: [0, -10, 1.6], target: [0, 0, 1.6], lens: 24 } }
    })) as { isError?: boolean; content: { type: string; text?: string }[] }
    expect(ok.isError).toBeFalsy()
    expect(scripts[0].models).toEqual({ armchair_01: '/cache/armchair_01/1k/armchair_01_1k.gltf' })
    expect(ok.content[0].text).toContain('made 3 walls')
    expect(ok.content.filter((c) => c.type === 'image')).toHaveLength(1)
    expect(events).toContain('setChanged')
    const bad = (await client.callTool({ name: 'run_blender_python', arguments: { code: 'boom()' } })) as { isError?: boolean; content: { text?: string }[] }
    expect(bad.isError).toBe(true)
    expect(bad.content[0].text).toContain('left as it was')
    await client.close()
  })

  it.skipIf(process.platform === 'win32')('runs Claude Code with a one-off token that reaches the tools', async () => {
    // A stand-in for the claude program: reads the MCP config it was given, calls a tool, streams a reply.
    const bin = path.join(dir, 'bin')
    await fs.mkdir(bin)
    const sdk = path.resolve(__dirname, '../node_modules/@modelcontextprotocol/sdk/dist/cjs/client')
    await fs.writeFile(
      path.join(bin, 'claude'),
      `#!/usr/bin/env node
const fs = require('fs')
const { Client } = require(${JSON.stringify(sdk + '/index.js')})
const { StreamableHTTPClientTransport } = require(${JSON.stringify(sdk + '/streamableHttp.js')})
const args = process.argv.slice(2)
const cfg = JSON.parse(fs.readFileSync(args[args.indexOf('--mcp-config') + 1], 'utf8')).mcpServers.storyframe
let input = ''
process.stdin.on('data', (d) => (input += d))
process.stdin.on('end', async () => {
  const msg = JSON.parse(input).message.content.at(-1).text
  const out = (e) => process.stdout.write(JSON.stringify(e) + '\\n')
  const c = new Client({ name: 'claude-code', version: '1' })
  await c.connect(new StreamableHTTPClientTransport(new URL(cfg.url), { requestInit: { headers: cfg.headers } }))
  out({ type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'tool_use', name: 'mcp__storyframe__list_scenes' } } })
  const r = await c.callTool({ name: 'list_scenes', arguments: {} })
  await c.close()
  out({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'You said ' + msg + '. ' + (r.isError ? 'error' : 'ok') + ' ' + (process.env.ANTHROPIC_API_KEY ? 'KEY' : 'nokey') + ' ' + (args.includes('--resume') ? 'resumed' : 'new') } } })
  out({ type: 'result', is_error: false, session_id: 'sess-1' })
})
`,
      { mode: 0o755 }
    )
    const oldPath = process.env.PATH
    process.env.PATH = `${bin}${path.delimiter}${oldPath}`
    process.env.ANTHROPIC_API_KEY = 'should-not-pass'
    try {
      expect(hub.settings().provider).toBe('claudecode')
      await hub.updateSettings({ mcpEnabled: false })
      await hub.send('hello')
      await hub.send('again')
    } finally {
      process.env.PATH = oldPath
      delete process.env.ANTHROPIC_API_KEY
    }
    const st = hub.getState()
    const texts = st.messages.filter((m) => m.role === 'assistant').map((m) => m.parts.map((p) => (p.type === 'text' ? p.text : `[${p.type === 'tool' ? p.name : ''}]`)).join(''))
    expect(texts).toEqual(['[list_scenes]You said hello. ok nokey new', '[list_scenes]You said again. ok nokey resumed'])
    expect(st.activity[0]).toMatchObject({ source: 'Claude', tool: 'list_scenes', ok: true })
    // Outside agents are off, and the run's token is gone.
    await expect(connect(stored.mcpToken!)).rejects.toThrow()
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
