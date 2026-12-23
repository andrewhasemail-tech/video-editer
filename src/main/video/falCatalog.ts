/**
 * The list of video generators on fal.ai and each one's settings, read from fal.ai as the app runs so new
 * generators and changed settings show up without an app update. Both are kept on disk, and the copy that
 * ships with the app (resources/fal-models.json) stands in when fal.ai can't be reached.
 */
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { FAL_CATEGORIES, isFalId, parseFalModel, parseFalSpec, type FalCatalog, type FalModel, type FalSpec } from '../../shared/fal'
import type { Fetch } from './services'

export const FAL_SITE = 'https://fal.ai'
const TIMEOUT_MS = 20_000
const LIST_AGE_MS = 12 * 3600_000
const SPEC_AGE_MS = 24 * 3600_000

async function getJson(fetch: Fetch, url: string): Promise<unknown> {
  const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) })
  if (!res.ok) throw new Error(`fal.ai answered HTTP ${res.status}`)
  return res.json()
}

/** Every generator on fal.ai a shot can use, in fal's own order. Fails rather than return part of the list. */
export async function fetchFalModels(fetch: Fetch): Promise<FalModel[]> {
  const lists = await Promise.all(
    FAL_CATEGORIES.map(async (category) => {
      const page = async (n: number): Promise<{ items: unknown[]; pages: number }> => {
        const r = (await getJson(fetch, `${FAL_SITE}/api/models?categories=${category}&page=${n}`)) as { items?: unknown[]; pages?: number }
        if (!Array.isArray(r?.items)) throw new Error('fal.ai sent a model list the app cannot read')
        return { items: r.items, pages: Math.min(30, Number(r.pages) || 1) }
      }
      const first = await page(1)
      const rest = await Promise.all(Array.from({ length: first.pages - 1 }, (_, i) => page(i + 2)))
      return [first, ...rest].flatMap((p) => p.items.map((item, rank) => ({ item, rank })))
    })
  )
  const seen = new Map<string, FalModel>()
  // Page order is fal's own ranking; the three lists are dealt out in turn so no category comes last as a whole.
  const longest = Math.max(...lists.map((l) => l.length))
  for (let i = 0; i < longest; i++)
    for (const list of lists) {
      const m = parseFalModel(list[i]?.item)
      if (m && !seen.has(m.id)) seen.set(m.id, m)
    }
  if (!seen.size) throw new Error('fal.ai sent an empty model list')
  return [...seen.values()]
}

export async function fetchFalSpec(fetch: Fetch, id: string): Promise<FalSpec> {
  if (!isFalId(id)) throw new Error('That is not a fal.ai generator')
  return parseFalSpec(id, await getJson(fetch, `${FAL_SITE}/api/openapi/queue/openapi.json?endpoint_id=${encodeURIComponent(id)}`))
}

interface Shipped {
  updated: string
  models: FalModel[]
  specs: Record<string, FalSpec>
}

interface Kept {
  /** The list, and when it was read. */
  at?: number
  models?: FalModel[]
  /** Each generator's settings as last read. */
  specs?: Record<string, { at: number; spec: FalSpec }>
}

export class FalModels {
  private shipped: Promise<Shipped> | null = null
  private kept: Promise<Kept> | null = null
  private saving: Promise<void> = Promise.resolve()

  constructor(private deps: { fetch: Fetch; shippedFile: string; cacheFile: string; now?: () => number }) {}

  private now = (): number => this.deps.now?.() ?? Date.now()

  private ship(): Promise<Shipped> {
    return (this.shipped ??= fs.readFile(this.deps.shippedFile, 'utf8').then(
      (t) => JSON.parse(t) as Shipped,
      () => ({ updated: '', models: [], specs: {} })
    ))
  }

  private keep(): Promise<Kept> {
    return (this.kept ??= fs
      .readFile(this.deps.cacheFile, 'utf8')
      .then((t) => JSON.parse(t) as Kept)
      .catch(() => ({})))
  }

  private save(): void {
    this.saving = this.saving
      .then(async () => {
        const tmp = `${this.deps.cacheFile}.tmp`
        await fs.mkdir(path.dirname(tmp), { recursive: true })
        await fs.writeFile(tmp, JSON.stringify(await this.keep()))
        await fs.rename(tmp, this.deps.cacheFile)
      })
      // Only a cache: the next start reads fal.ai again.
      .catch(() => undefined)
  }

  /** The generators to choose from. `refresh` reads fal.ai again even if the list is recent. */
  async list(refresh = false): Promise<FalCatalog> {
    const kept = await this.keep()
    const shipped = await this.ship()
    const day = (t: number): string => new Date(t).toISOString().slice(0, 10)
    if (!refresh && kept.models && this.now() - (kept.at ?? 0) < LIST_AGE_MS) return { models: kept.models, updated: day(kept.at!), live: true }
    try {
      const models = (await fetchFalModels(this.deps.fetch)).filter((m) => !shipped.models.length || !this.leftOut(m, shipped))
      kept.models = models
      kept.at = this.now()
      this.save()
      return { models, updated: day(kept.at), live: true }
    } catch {
      return kept.models ? { models: kept.models, updated: day(kept.at!), live: false } : { models: shipped.models, updated: shipped.updated, live: false }
    }
  }

  /** Known when the app was built, and left out then because it does not make a shot. */
  private leftOut(m: FalModel, shipped: Shipped): boolean {
    return !!m.added && m.added < shipped.updated && !shipped.specs[m.id]
  }

  /** One generator's settings: today's from fal.ai, or else the last the app has. */
  async spec(id: string): Promise<FalSpec> {
    if (!isFalId(id)) throw new Error('That is not a fal.ai generator')
    const kept = await this.keep()
    const have = kept.specs?.[id]
    if (have && this.now() - have.at < SPEC_AGE_MS) return have.spec
    try {
      const spec = await fetchFalSpec(this.deps.fetch, id)
      kept.specs = { ...kept.specs, [id]: { at: this.now(), spec } }
      this.save()
      return spec
    } catch (e) {
      const old = have?.spec ?? (await this.ship()).specs[id]
      if (old) return old
      throw new Error(`Could not read this generator's settings from fal.ai: ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  /** The generator's name for an endpoint, even when it has left the list. */
  async model(id: string): Promise<FalModel | undefined> {
    const kept = await this.keep()
    return kept.models?.find((m) => m.id === id) ?? (await this.ship()).models.find((m) => m.id === id)
  }
}
