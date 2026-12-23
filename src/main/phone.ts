import { randomBytes, timingSafeEqual } from 'node:crypto'
import { promises as fs } from 'node:fs'
import https from 'node:https'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import QRCode from 'qrcode'
import { generate } from 'selfsigned'
import { WebSocketServer, type WebSocket } from 'ws'

/**
 * Phone camera: a phone on the same Wi-Fi opens a page served here and drives the 3D preview's
 * camera with its motion sensors (and, on Android with ARCore, its position too). Phones only
 * hand motion sensors and AR to secure pages, so this is HTTPS with a certificate made on this
 * computer; the phone shows a warning the first time. Only someone with the link, which carries
 * a fresh random token, can connect, the server only runs while the phone panel is open, and one
 * phone at a time.
 */

export interface PhoneInfo {
  url: string
  qr: string
  /** Other addresses of this computer, in case the first is not the Wi-Fi one. */
  others: string[]
}

type Cert = { cert: string; key: string; ips: string[] }

/** IPv4 addresses of this computer on local networks, Wi-Fi and Ethernet first. */
export function localAddresses(): string[] {
  const out: { ip: string; rank: number }[] = []
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list ?? []) {
      if (a.family !== 'IPv4' || a.internal) continue
      const n = name.toLowerCase()
      const virtual = /vethernet|virtualbox|vmware|docker|wsl|hyper-v|loopback|tailscale|zerotier|vpn/.test(n)
      const privateNet = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a.address)
      out.push({ ip: a.address, rank: (virtual ? 2 : 0) + (privateNet ? 0 : 1) + (/wi-?fi|wlan|wireless/.test(n) ? -1 : 0) })
    }
  }
  return out.sort((x, y) => x.rank - y.rank).map((x) => x.ip)
}

export class PhoneLink {
  private server: https.Server | null = null
  private wss: WebSocketServer | null = null
  private client: WebSocket | null = null
  private token = ''

  constructor(
    private opts: {
      dir: string
      page: () => Promise<string>
      onMessage(msg: Record<string, unknown>): void
      onStatus(connected: boolean): void
      /** For tests: the addresses to offer instead of this computer's. */
      addresses?: () => string[]
    }
  ) {}

  get running(): boolean {
    return !!this.server?.listening
  }

  private async cert(ips: string[]): Promise<Cert> {
    const file = path.join(this.opts.dir, 'phone-cert.json')
    try {
      const c = JSON.parse(await fs.readFile(file, 'utf8')) as Cert
      if (ips.every((ip) => c.ips.includes(ip))) return c
    } catch {
      // make one
    }
    const all = [...new Set([...ips, '127.0.0.1'])]
    const pems = await generate([{ name: 'commonName', value: 'Video Generating App phone camera' }], {
      keySize: 2048,
      algorithm: 'sha256',
      notAfterDate: new Date(Date.now() + 365 * 86400_000),
      extensions: [
        { name: 'basicConstraints', cA: false },
        { name: 'keyUsage', digitalSignature: true, keyEncipherment: true },
        { name: 'extKeyUsage', serverAuth: true },
        { name: 'subjectAltName', altNames: [{ type: 2, value: 'localhost' }, ...all.map((ip) => ({ type: 7 as const, ip }))] }
      ]
    })
    const c = { cert: pems.cert, key: pems.private, ips: all }
    await fs.mkdir(this.opts.dir, { recursive: true })
    await fs.writeFile(file, JSON.stringify(c), { mode: 0o600 })
    return c
  }

  async start(port = 47322): Promise<PhoneInfo> {
    await this.stop()
    const ips = (this.opts.addresses ?? localAddresses)()
    if (!ips.length) throw new Error('This computer is not on a network. Connect it to the same Wi-Fi as your phone.')
    const { cert, key } = await this.cert(ips)
    this.token = randomBytes(18).toString('base64url')
    const pagePath = `/p/${this.token}`
    const okToken = (t: string): boolean => {
      const a = Buffer.from(t)
      const b = Buffer.from(this.token)
      return a.length === b.length && timingSafeEqual(a, b)
    }
    const server = https.createServer({ cert, key }, async (req, res) => {
      const url = new URL(req.url ?? '/', 'https://x')
      if (req.method === 'GET' && url.pathname.startsWith('/p/') && okToken(url.pathname.slice(3))) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' })
        return void res.end(await this.opts.page())
      }
      res.writeHead(404).end()
    })
    const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 })
    server.on('upgrade', (req, socket, head) => {
      const url = new URL(req.url ?? '/', 'https://x')
      if (url.pathname !== '/ws' || !okToken(url.searchParams.get('t') ?? '')) return void socket.destroy()
      wss.handleUpgrade(req, socket, head, (ws) => {
        // A newer phone (or a reload) takes over from the old one.
        this.client?.close()
        this.client = ws
        this.opts.onStatus(true)
        ws.on('message', (data) => {
          try {
            const msg = JSON.parse(String(data)) as Record<string, unknown>
            if (msg && typeof msg === 'object' && typeof msg.type === 'string') this.opts.onMessage(msg)
          } catch {
            // ignore
          }
        })
        ws.on('close', () => {
          if (this.client === ws) {
            this.client = null
            this.opts.onStatus(false)
          }
        })
      })
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', (e: NodeJS.ErrnoException) => {
        if (e.code === 'EADDRINUSE' && port !== 0) server.listen(0, '0.0.0.0', () => resolve())
        else reject(e)
      })
      server.listen(port, '0.0.0.0', () => resolve())
    })
    this.server = server
    this.wss = wss
    const actual = (server.address() as AddressInfo).port
    const urls = ips.map((ip) => `https://${ip}:${actual}${pagePath}`)
    return { url: urls[0], qr: await QRCode.toDataURL(urls[0], { margin: 1, width: 240 }), others: urls.slice(1) }
  }

  send(msg: unknown): void {
    const c = this.client
    if (c?.readyState !== 1) return
    // Live view frames are dropped while the phone is still receiving earlier ones, so controls never lag.
    if ((msg as { type?: string })?.type === 'frame' && c.bufferedAmount > 200_000) return
    c.send(JSON.stringify(msg))
  }

  async stop(): Promise<void> {
    this.client?.close()
    this.client = null
    this.wss?.close()
    this.wss = null
    const s = this.server
    this.server = null
    this.token = ''
    if (s) {
      s.closeAllConnections?.()
      await new Promise<void>((r) => s.close(() => r()))
      this.opts.onStatus(false)
    }
  }
}
