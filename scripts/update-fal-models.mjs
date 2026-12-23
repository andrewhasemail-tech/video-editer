// Refreshes resources/fal-models.json: the list of fal.ai video generators and their settings that ships with the
// app. The app reads both from fal.ai as it runs; this copy is for when fal.ai can't be reached.
//   node scripts/update-fal-models.mjs
import { promises as fs } from 'node:fs'
import { runnerImport } from 'vite'

const { module: fal } = await runnerImport('./src/shared/fal.ts')
const { module: catalog } = await runnerImport('./src/main/video/falCatalog.ts')

const models = await catalog.fetchFalModels(fetch)
const specs = {}
const kept = []
const queue = [...models]
await Promise.all(
  Array.from({ length: 8 }, async () => {
    for (let m = queue.shift(); m; m = queue.shift()) {
      try {
        const spec = await catalog.fetchFalSpec(fetch, m.id)
        if (!spec.fields.some((f) => f.key === 'prompt')) throw new Error('takes no prompt')
        // Clips made from a sound file (talking heads) are not shots.
        if (spec.fields.some((f) => f.required && f.media === 'audio')) throw new Error('needs a sound file')
        specs[m.id] = spec
      } catch (e) {
        console.log(`left out ${m.id}: ${e.message}`)
      }
    }
  })
)
for (const m of models) if (specs[m.id]) kept.push(m)
const sorted = Object.fromEntries(kept.map((m) => [m.id, specs[m.id]]))
await fs.writeFile('resources/fal-models.json', JSON.stringify({ updated: new Date().toISOString().slice(0, 10), models: kept, specs: sorted }) + '\n')
console.log(`${kept.length} ways to make a clip, ${fal.groupFalModels(kept).reduce((n, g) => n + g.generators.length, 0)} generators`)
