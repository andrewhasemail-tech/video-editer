import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { isModelId, PolyHaven, safeRel } from '../src/main/polyhaven'

const md5 = (s: string): string => createHash('md5').update(s).digest('hex')
const DL = 'https://dl.polyhaven.org/file/ph-assets/Models'

function fakeWeb(routes: Record<string, unknown>, calls: string[] = []) {
  return async (url: string, init?: { headers?: Record<string, string> }) => {
    calls.push(url)
    expect(init?.headers?.['User-Agent']).toMatch(/^Storyframe\//)
    const body = routes[url]
    const ok = body !== undefined && body !== 503
    return {
      ok,
      status: ok ? 200 : body === 503 ? 503 : 404,
      json: async () => body,
      arrayBuffer: async () => {
        const b = Buffer.from(String(body))
        return b.buffer.slice(b.byteOffset, b.byteOffset + b.length)
      }
    }
  }
}

const assets = {
  armchair_01: { name: 'Armchair 01', categories: ['furniture', 'seating'], tags: ['chair', 'wood'], dimensions: [800, 900, 1000], download_count: 5 },
  street_lamp_01: { name: 'Street Lamp 01', categories: ['lighting'], tags: ['lamp', 'street'], download_count: 9 }
}

describe('Poly Haven models', () => {
  let dir = ''
  afterEach(async () => dir && (await fs.rm(dir, { recursive: true, force: true })))

  it('searches, and falls back to matching words when search is busy', async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sf-ph-'))
    const web = fakeWeb({
      'https://api.polyhaven.com/assets?t=models': assets,
      'https://api.polyhaven.com/search?t=models&q=seat': { results: [{ slug: 'armchair_01' }, { slug: 'gone_01' }] },
      'https://api.polyhaven.com/search?t=models&q=lamp': 503
    })
    const ph = new PolyHaven(dir, web)
    expect(await ph.search('seat')).toEqual([
      { id: 'armchair_01', name: 'Armchair 01', categories: ['furniture', 'seating'], tags: ['chair', 'wood'], size: [0.8, 0.9, 1] }
    ])
    expect((await ph.search('lamp')).map((m) => m.id)).toEqual(['street_lamp_01'])
  })

  it('downloads a model with its textures once, and never outside its folder', async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sf-ph-'))
    const calls: string[] = []
    const files = {
      gltf: {
        '1k': {
          gltf: {
            url: `${DL}/gltf/1k/armchair_01/armchair_01_1k.gltf`,
            md5: md5('{"asset":{}}'),
            include: {
              'textures/armchair_01_diff_1k.jpg': { url: `${DL}/jpg/1k/armchair_01_diff_1k.jpg`, md5: md5('jpg') },
              '../../evil.txt': { url: `${DL}/evil.txt` },
              'armchair_01.bin': { url: `${DL}/gltf/1k/armchair_01/armchair_01.bin` }
            }
          }
        }
      }
    }
    const web = fakeWeb(
      {
        'https://api.polyhaven.com/files/armchair_01': files,
        [`${DL}/gltf/1k/armchair_01/armchair_01_1k.gltf`]: '{"asset":{}}',
        [`${DL}/jpg/1k/armchair_01_diff_1k.jpg`]: 'jpg',
        [`${DL}/gltf/1k/armchair_01/armchair_01.bin`]: 'bin'
      },
      calls
    )
    const ph = new PolyHaven(dir, web)
    const file = await ph.fetchModel('armchair_01')
    expect(file).toBe(path.join(dir, 'armchair_01', '1k', 'armchair_01_1k.gltf'))
    expect(await fs.readFile(path.join(dir, 'armchair_01', '1k', 'textures', 'armchair_01_diff_1k.jpg'), 'utf8')).toBe('jpg')
    expect(calls.some((u) => u.endsWith('evil.txt'))).toBe(false)
    const n = calls.length
    expect(await ph.fetchModel('armchair_01')).toBe(file)
    expect(calls.length).toBe(n)
    await expect(ph.fetchModel('../x')).rejects.toThrow(/Not a Poly Haven model id/)
  })

  it('refuses damaged files and other hosts', async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sf-ph-'))
    const web = fakeWeb({
      'https://api.polyhaven.com/files/a_01': { gltf: { '1k': { gltf: { url: `${DL}/a_01.gltf`, md5: md5('right') } } } },
      [`${DL}/a_01.gltf`]: 'wrong',
      'https://api.polyhaven.com/files/b_01': { gltf: { '1k': { gltf: { url: 'https://example.com/b_01.gltf' } } } }
    })
    const ph = new PolyHaven(dir, web)
    await expect(ph.fetchModel('a_01')).rejects.toThrow(/Damaged/)
    await expect(ph.fetchModel('b_01')).rejects.toThrow(/Refused/)
    expect(safeRel('textures/a.jpg')).toBe(path.join('textures', 'a.jpg'))
    expect(isModelId('Barrel_01')).toBe(true)
    expect(isModelId('a/b')).toBe(false)
    for (const bad of ['../a', '/etc/x', 'C:/x', 'a\\b', 'a//b', './a']) expect(safeRel(bad)).toBeNull()
  })
})
