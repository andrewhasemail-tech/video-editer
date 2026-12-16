import { describe, expect, it } from 'vitest'
import https from 'node:https'
import os from 'node:os'
import fs from 'node:fs/promises'
import path from 'node:path'
import WebSocket from 'ws'
import { PhoneLink } from '../src/main/phone'

const get = (url: string): Promise<{ status: number; body: string }> =>
  new Promise((resolve, reject) => {
    https
      .get(url, { rejectUnauthorized: false }, (res) => {
        let body = ''
        res.on('data', (c) => (body += c))
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }))
      })
      .on('error', reject)
  })

describe('phone camera link', () => {
  it('serves the page and a WebSocket only with its token, and passes messages both ways', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sf-phone-'))
    const got: Record<string, unknown>[] = []
    const status: boolean[] = []
    const link = new PhoneLink({
      dir,
      page: async () => '<h1>phone page</h1>',
      onMessage: (m) => got.push(m),
      onStatus: (c) => status.push(c),
      addresses: () => ['127.0.0.1']
    })
    try {
      const info = await link.start(0)
      expect(info.url).toMatch(/^https:\/\/127\.0\.0\.1:\d+\/p\/[\w-]{20,}$/)
      expect(info.qr.startsWith('data:image/png;base64,')).toBe(true)
      // The certificate is kept for next time.
      expect(JSON.parse(await fs.readFile(path.join(dir, 'phone-cert.json'), 'utf8')).ips).toContain('127.0.0.1')

      expect(await get(info.url)).toEqual({ status: 200, body: '<h1>phone page</h1>' })
      const u = new URL(info.url)
      expect((await get(`${u.origin}/p/wrong-token`)).status).toBe(404)
      expect((await get(`${u.origin}/`)).status).toBe(404)

      const token = u.pathname.slice(3)
      // A wrong token cannot open the socket.
      await expect(
        new Promise((resolve, reject) => {
          const bad = new WebSocket(`wss://127.0.0.1:${u.port}/ws?t=nope`, { rejectUnauthorized: false })
          bad.on('open', resolve)
          bad.on('error', reject)
        })
      ).rejects.toBeTruthy()

      const ws = new WebSocket(`wss://127.0.0.1:${u.port}/ws?t=${token}`, { rejectUnauthorized: false })
      const fromApp = new Promise<string>((resolve) => ws.on('message', (d) => resolve(String(d))))
      await new Promise((r) => ws.on('open', r))
      ws.send(JSON.stringify({ type: 'orient', q: [0, 0, 0, 1] }))
      ws.send('not json')
      ws.send(JSON.stringify({ no: 'type' }))
      ws.send(JSON.stringify({ type: 'record' }))
      await new Promise((r) => setTimeout(r, 200))
      expect(got).toEqual([{ type: 'orient', q: [0, 0, 0, 1] }, { type: 'record' }])
      expect(status).toEqual([true])

      link.send({ type: 'state', countdown: 3 })
      expect(JSON.parse(await fromApp)).toEqual({ type: 'state', countdown: 3 })

      const closed = new Promise((r) => ws.on('close', r))
      await link.stop()
      await closed
      expect(status.at(-1)).toBe(false)
      expect(link.running).toBe(false)
    } finally {
      await link.stop()
      await fs.rm(dir, { recursive: true, force: true })
    }
  }, 30_000)
})
