import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { MODEL_ID } from '../shared/agent'

/**
 * Free CC0 models from Poly Haven (polyhaven.com), for agents that build sets. Poly Haven asks
 * every API client for a unique User-Agent and for the app to say the assets come from them.
 * Downloads are cached in one folder per model and reused by every project.
 */

const API = 'https://api.polyhaven.com'
const AGENT = 'Storyframe/1.0'

export interface ModelInfo {
  id: string
  name: string
  categories: string[]
  tags: string[]
  /** Real size in metres [x, y, z], when Poly Haven gives it. */
  size?: [number, number, number]
}

type Fetch = (
  url: string,
  init?: { headers?: Record<string, string> }
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown>; arrayBuffer(): Promise<ArrayBuffer> }>

export const isModelId = (id: unknown): id is string => typeof id === 'string' && MODEL_ID.test(id)

export class PolyHaven {
  private list: { at: number; assets: Record<string, Record<string, unknown>> } | null = null

  constructor(
    private cacheDir: string,
    private get: Fetch = (url, init) => fetch(url, init)
  ) {}

  private async api(p: string): Promise<unknown> {
    const r = await this.get(`${API}/${p}`, { headers: { 'User-Agent': AGENT } })
    if (!r.ok) throw new Error(`Poly Haven answered ${r.status}`)
    return r.json()
  }

  /** Every model's details, kept for a day. */
  private async assets(): Promise<Record<string, Record<string, unknown>>> {
    if (this.list && Date.now() - this.list.at < 86_400_000) return this.list.assets
    const data = (await this.api('assets?t=models')) as Record<string, Record<string, unknown>>
    if (!data || typeof data !== 'object') throw new Error('Poly Haven sent an unexpected list')
    this.list = { at: Date.now(), assets: data }
    return data
  }

  private info(id: string, rec: Record<string, unknown>): ModelInfo {
    const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])
    const dims = rec.dimensions
    const size =
      Array.isArray(dims) && dims.length === 3 && dims.every((n) => typeof n === 'number' && n > 0)
        ? (dims.map((n: number) => Math.round(n) / 1000) as [number, number, number])
        : undefined
    return {
      id,
      name: typeof rec.name === 'string' ? rec.name : id,
      categories: strs(rec.categories),
      tags: strs(rec.tags).slice(0, 8),
      ...(size ? { size } : {})
    }
  }

  /** Models that match the words, best first. */
  async search(query: string, limit = 12): Promise<ModelInfo[]> {
    const assets = await this.assets()
    const q = query.trim().toLowerCase()
    let ids: string[] = []
    if (q) {
      try {
        const r = (await this.api(`search?t=models&q=${encodeURIComponent(q)}`)) as { results?: { slug?: string }[] }
        ids = (r.results ?? []).map((x) => x.slug).filter((s): s is string => !!s && !!assets[s])
      } catch {
        ids = []
      }
      if (!ids.length) {
        // The search service can be busy (it answers 503); match words in names, tags and categories instead.
        const words = q.split(/\s+/).filter(Boolean)
        ids = Object.entries(assets)
          .map(([id, rec]) => {
            const text = [id.replace(/_/g, ' '), rec.name, ...((rec.tags as string[]) ?? []), ...((rec.categories as string[]) ?? [])].join(' ').toLowerCase()
            return { id, hits: words.filter((w) => text.includes(w)).length, n: Number(rec.download_count) || 0 }
          })
          .filter((x) => x.hits)
          .sort((a, b) => b.hits - a.hits || b.n - a.n)
          .map((x) => x.id)
      }
    } else ids = Object.keys(assets).sort((a, b) => (Number(assets[b].download_count) || 0) - (Number(assets[a].download_count) || 0))
    return ids.slice(0, Math.max(1, Math.min(40, limit))).map((id) => this.info(id, assets[id]))
  }

  /** A small preview picture of a model, or null. */
  async thumbnail(id: string): Promise<Buffer | null> {
    if (!isModelId(id)) return null
    try {
      const r = await this.get(`https://cdn.polyhaven.com/asset_img/thumbs/${id}.png?width=256&height=256`, { headers: { 'User-Agent': AGENT } })
      return r.ok ? Buffer.from(await r.arrayBuffer()) : null
    } catch {
      return null
    }
  }

  /** Downloads a model as glTF (1k textures) and returns the .gltf file's path. Cached. */
  async fetchModel(id: string): Promise<string> {
    if (!isModelId(id)) throw new Error(`Not a Poly Haven model id: ${String(id)}`)
    const dir = path.join(this.cacheDir, id, '1k')
    const done = path.join(dir, '.complete')
    try {
      return path.join(dir, (await fs.readFile(done, 'utf8')).trim())
    } catch {
      /* not downloaded yet */
    }
    const files = (await this.api(`files/${id}`)) as Record<string, Record<string, Record<string, Entry>>>
    const gltf = files?.gltf
    const res = gltf?.['1k'] ? '1k' : Object.keys(gltf ?? {}).sort((a, b) => parseInt(a) - parseInt(b))[0]
    const main = res ? gltf[res]?.gltf : undefined
    if (!main?.url) throw new Error(`Poly Haven has no glTF download for ${id}`)
    const tmp = `${dir}.part-${process.pid}`
    await fs.rm(tmp, { recursive: true, force: true })
    const name = safeRel(path.basename(new URL(main.url).pathname))
    if (!name || !name.endsWith('.gltf')) throw new Error(`Unexpected file for ${id}`)
    await this.download(main, path.join(tmp, name))
    for (const [rel, entry] of Object.entries(main.include ?? {})) {
      const clean = safeRel(rel)
      if (!clean) continue // never write outside the model's folder
      await this.download(entry, path.join(tmp, clean))
    }
    await fs.writeFile(path.join(tmp, '.complete'), name)
    await fs.rm(dir, { recursive: true, force: true })
    await fs.mkdir(path.dirname(dir), { recursive: true })
    await fs.rename(tmp, dir)
    return path.join(dir, name)
  }

  private async download(entry: Entry, file: string): Promise<void> {
    const url = new URL(entry.url)
    if (url.protocol !== 'https:' || !/(^|\.)polyhaven\.(com|org)$/.test(url.hostname)) throw new Error(`Refused a download from ${url.hostname}`)
    const r = await this.get(entry.url, { headers: { 'User-Agent': AGENT } })
    if (!r.ok) throw new Error(`Download failed (${r.status}) for ${path.basename(file)}`)
    const data = Buffer.from(await r.arrayBuffer())
    if (entry.md5 && createHash('md5').update(data).digest('hex') !== entry.md5) throw new Error(`Damaged download: ${path.basename(file)}`)
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, data)
  }
}

interface Entry {
  url: string
  md5?: string
  include?: Record<string, Entry>
}

/** A relative path with no way out of its folder, or null. */
export function safeRel(p: string): string | null {
  if (!p || path.isAbsolute(p) || /^[a-zA-Z]:/.test(p) || p.includes('\\')) return null
  const parts = p.split('/')
  if (parts.some((x) => !x || x === '.' || x === '..')) return null
  return path.join(...parts)
}
