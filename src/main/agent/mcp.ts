import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { CallToolRequestSchema, ListToolsRequestSchema, isInitializeRequest } from '@modelcontextprotocol/sdk/types.js'
import { randomUUID, timingSafeEqual } from 'node:crypto'
import http from 'node:http'
import { TOOL_DEFS, type ToolResult } from './tools'

/**
 * A local Model Context Protocol server, so outside agents (Claude Desktop, Claude Code, Cursor,
 * Gemini CLI, ChatGPT…) can use Video Generating App's tools. It listens on 127.0.0.1 only, and every
 * request needs the bearer token shown in the agent settings.
 */
export class McpHttpServer {
  private server: http.Server | null = null
  private sessions = new Map<string, { transport: StreamableHTTPServerTransport; server: Server }>()
  /** One-off tokens for agents the app starts itself (Claude Code), each with the name shown for it. */
  readonly runTokens = new Map<string, string>()
  /** Whether the shared token for outside agents is accepted. */
  acceptMainToken = true

  constructor(
    private run: (name: string, input: Record<string, unknown>, source: string) => Promise<ToolResult>,
    private version: string
  ) {}

  get running(): boolean {
    return !!this.server?.listening
  }

  private makeServer(label: string | null): Server {
    const server = new Server({ name: 'storyframe', version: this.version }, { capabilities: { tools: {} } })
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: TOOL_DEFS.map((t) => ({ name: t.name, description: t.description, inputSchema: t.input_schema as unknown as { type: 'object' } }))
    }))
    server.setRequestHandler(CallToolRequestSchema, async (req) => {
      const client = server.getClientVersion()?.name ?? 'outside agent'
      const r = await this.run(req.params.name, (req.params.arguments ?? {}) as Record<string, unknown>, label ?? `MCP: ${client}`)
      return {
        isError: r.isError,
        content: [{ type: 'text' as const, text: r.text }, ...(r.images ?? []).map((im) => ({ type: 'image' as const, data: im.data, mimeType: im.mime }))]
      }
    })
    return server
  }

  async start(port: number, token: string): Promise<void> {
    await this.stop()
    const expected = Buffer.from(`Bearer ${token}`)
    const hosts = [`127.0.0.1:${port}`, `localhost:${port}`]
    const srv = http.createServer(async (req, res) => {
      try {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        if (url.pathname !== '/mcp') return void res.writeHead(404).end()
        // Web pages must not reach it: no browser origins, and only the local host names.
        if (req.headers.origin || !hosts.includes(req.headers.host ?? '')) return void res.writeHead(403).end()
        const auth = Buffer.from(String(req.headers.authorization ?? ''))
        const same = (b: Buffer): boolean => auth.length === b.length && timingSafeEqual(auth, b)
        let label: string | null = null
        let ok = this.acceptMainToken && same(expected)
        for (const [t, name] of this.runTokens) {
          if (!ok && same(Buffer.from(`Bearer ${t}`))) {
            ok = true
            label = name
          }
        }
        if (!ok) {
          return void res.writeHead(401, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: 'Missing or wrong Video Generating App token' }))
        }
        let body: unknown
        if (req.method === 'POST') {
          const chunks: Buffer[] = []
          let size = 0
          for await (const c of req) {
            size += (c as Buffer).length
            if (size > 4 * 1024 * 1024) return void res.writeHead(413).end()
            chunks.push(c as Buffer)
          }
          body = JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null')
        }
        const sid = req.headers['mcp-session-id']
        let entry = typeof sid === 'string' ? this.sessions.get(sid) : undefined
        if (!entry) {
          if (req.method !== 'POST' || !isInitializeRequest(body)) {
            return void res.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'No valid session' }, id: null }))
          }
          const server = this.makeServer(label)
          const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
            sessionIdGenerator: () => randomUUID(),
            onsessioninitialized: (id) => void this.sessions.set(id, { transport, server }),
            onsessionclosed: (id) => void this.sessions.delete(id)
          })
          transport.onclose = () => {
            if (transport.sessionId) this.sessions.delete(transport.sessionId)
          }
          await server.connect(transport)
          entry = { transport, server }
        }
        await entry.transport.handleRequest(req, res, body)
      } catch (e) {
        if (!res.headersSent) res.writeHead(500).end(String(e instanceof Error ? e.message : e))
      }
    })
    await new Promise<void>((resolve, reject) => {
      srv.once('error', reject)
      srv.listen(port, '127.0.0.1', () => resolve())
    })
    this.server = srv
  }

  async stop(): Promise<void> {
    for (const { transport } of this.sessions.values()) await transport.close().catch(() => undefined)
    this.sessions.clear()
    const srv = this.server
    this.server = null
    if (srv) await new Promise<void>((r) => srv.close(() => r()))
  }
}
