/*
 * Face refine trial: rents a RunPod GPU running workers/face-refine-pod from a chosen branch,
 * re-generates the small faces of one clip once per variant with MiniMax H3, saves each result,
 * its face crops (before | after) and its log, and deletes the pod.
 *
 * It reads the RunPod key that Video Generating App keeps (encrypted) in its settings, so run it with
 * Video Generating App's own Electron, from the code folder:
 *
 *   node_modules\electron\dist\electron.exe scripts\face-refine-trial.cjs --src <clip.mp4> --out <folder>
 *       --ref <picture> [--ref <picture>] --prompt "<the clip's prompt>" [--branch <branch>]
 *       [--variant name:denoise=0.4,seed=42] ...
 *
 * Progress goes to the console and to <out>\trial.log. The pod deletes itself after 20 idle minutes
 * and RunPod stops it after 3 hours, even if this script is killed.
 */
const { app, safeStorage } = require('electron')
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')

app.setName('storyframe')
app.setPath('userData', path.join(app.getPath('appData'), 'storyframe'))

const RUNPOD_PODS = 'https://api.runpod.io/v2/pods'
const GPUS = ['NVIDIA L40S', 'NVIDIA RTX 6000 Ada Generation', 'NVIDIA L40', 'NVIDIA A100 80GB PCIe', 'NVIDIA A100-SXM4-80GB', 'NVIDIA H100 80GB HBM3']

function args() {
  const a = process.argv.slice(process.argv.indexOf(__filename) + 1)
  const o = { variants: [], refs: [], prompt: '', branch: 'claude/project-thread-rezg6h' }
  for (let i = 0; i < a.length; i++) {
    if (a[i] === '--src') o.src = a[++i]
    else if (a[i] === '--out') o.out = a[++i]
    else if (a[i] === '--branch') o.branch = a[++i]
    else if (a[i] === '--ref') o.refs.push(a[++i])
    else if (a[i] === '--prompt') o.prompt = a[++i]
    else if (a[i] === '--variant') {
      const [name, rest = ''] = a[++i].split(':')
      const params = Object.fromEntries(
        rest
          .split(',')
          .filter(Boolean)
          .map((kv) => kv.split('='))
      )
      o.variants.push({ name, params })
    }
  }
  if (!o.src || !o.out || !o.refs.length)
    throw new Error('Usage: --src <clip> --out <folder> --ref <picture> --prompt <text> [--branch b] [--variant name:k=v,...]')
  if (!o.variants.length) o.variants.push({ name: 'default', params: {} })
  return o
}

let logFile = null
// When the console that started this script goes away, writing to it fails with EPIPE, which
// Electron shows as a "JavaScript error occurred" dialog that freezes the run while the pod keeps
// billing. So console write errors are ignored: trial.log still gets every line.
for (const s of [process.stdout, process.stderr]) if (s) s.on('error', () => undefined)

function say(t) {
  const line = `[${new Date().toISOString().slice(11, 19)}] ${t}`
  if (logFile) fs.appendFileSync(logFile, line + '\n')
  try {
    console.log(line)
  } catch {
    // console gone; the line is already in trial.log
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function runpodKey() {
  const s = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'settings.json'), 'utf8'))
  const k = s.video && s.video.runpodKey
  if (!k) throw new Error('No RunPod key in Video Generating App settings (Video settings)')
  const key = k.startsWith('plain:') ? Buffer.from(k.slice(6), 'base64').toString('utf8') : safeStorage.decryptString(Buffer.from(k, 'base64'))
  return key.replace(/\s+/g, '')
}

async function rent(key, branch, token) {
  const startSh = `https://raw.githubusercontent.com/andrewhasemail-tech/video-editer/${branch}/workers/face-refine-pod/start.sh`
  for (const gpu of GPUS) {
    const res = await fetch(RUNPOD_PODS, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'facerefine-trial',
        image: 'python:3.12-slim-bookworm',
        gpu: { id: gpu, count: 1 },
        cloud: 'SECURE',
        disk: 120,
        ports: ['8000/http'],
        env: {
          FACEREFINE_TOKEN: token,
          FACEREFINE_BRANCH: branch,
          FACEREFINE_ROOT: '/root/facerefine',
          FACEREFINE_IDLE_MINUTES: '20'
        },
        cmd: ['bash', '-c', `python3 -c "import urllib.request as u; open('/start.sh','wb').write(u.urlopen('${startSh}').read())" && bash /start.sh`],
        stopAt: new Date(Date.now() + 3 * 3600_000).toISOString()
      })
    })
    const text = await res.text()
    if (res.ok) {
      const pod = JSON.parse(text)
      say(`Rented ${gpu} as pod ${pod.id} (${pod.costPerHr ?? pod.adjustedCostPerHr ?? '?'} USD/hour)`)
      return { id: pod.id, gpu, costPerHr: Number(pod.costPerHr ?? pod.adjustedCostPerHr ?? 0) }
    }
    say(`${gpu}: ${res.status} ${text.slice(0, 160)}`)
    if (res.status === 401 || res.status === 403) throw new Error('RunPod refused the key')
  }
  throw new Error('No 48 or 80 GB GPU free on RunPod right now')
}

async function terminate(key, id) {
  for (let i = 0; i < 5; i++) {
    const res = await fetch(`${RUNPOD_PODS}/${id}/action`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'terminate' })
    }).catch((e) => ({ ok: false, status: 0, text: async () => String(e) }))
    if (res.ok) return say(`Deleted pod ${id}`)
    say(`Deleting the pod failed (${res.status}): ${(await res.text()).slice(0, 160)}; retrying`)
    await sleep(5000)
  }
  say(`COULD NOT DELETE POD ${id}: delete it at runpod.io (it deletes itself after 20 idle minutes)`)
}

async function main() {
  const o = args()
  fs.mkdirSync(o.out, { recursive: true })
  logFile = path.join(o.out, 'trial.log')
  const key = runpodKey()
  const token = crypto.randomBytes(20).toString('hex')
  const t0 = Date.now()
  const pod = await rent(key, o.branch, token)
  const base = `https://${pod.id}-8000.proxy.runpod.net`
  const auth = { Authorization: `Bearer ${token}` }
  try {
    say('Waiting for the worker to install ComfyUI, H3 and about 56 GB of models (10 to 25 minutes)')
    let lastH = ''
    for (let i = 0; ; i++) {
      const h = await fetch(`${base}/health`, { headers: auth }).catch(() => null)
      if (h && h.ok) {
        const j = await h.json()
        const line = JSON.stringify(j)
        if (line !== lastH) say(`Worker: ${line}`)
        lastH = line
        if (j.models && j.comfy) break
      }
      if (i > 180) throw new Error('The worker was not ready after 45 minutes')
      await sleep(15000)
    }
    const up = async (file, name) => {
      const r = await fetch(`${base}/files?name=${encodeURIComponent(name)}`, {
        method: 'POST',
        headers: { ...auth, 'Content-Type': 'application/octet-stream' },
        body: fs.readFileSync(file)
      })
      if (!r.ok) throw new Error(`Upload of ${file} failed: ${r.status} ${await r.text()}`)
    }
    const clean = (p) => path.basename(p).replace(/[^\w.\- ]/g, '_')
    await up(o.src, clean(o.src))
    const refs = []
    for (const r of o.refs) {
      await up(r, clean(r))
      refs.push(clean(r))
    }
    for (const v of o.variants) {
      say(`Variant ${v.name}: ${JSON.stringify(v.params)}`)
      const t = Date.now()
      const params = Object.fromEntries(Object.entries(v.params).map(([k, x]) => [k, isNaN(Number(x)) ? x : Number(x)]))
      const res = await fetch(`${base}/jobs`, {
        method: 'POST',
        headers: { ...auth, 'Content-Type': 'application/json' },
        body: JSON.stringify({ video: clean(o.src), refs, prompt: o.prompt, params })
      })
      if (!res.ok) throw new Error(`Job failed to start: ${res.status} ${await res.text()}`)
      const id = (await res.json()).id
      let last = ''
      let job
      for (;;) {
        await sleep(10000)
        const r = await fetch(`${base}/jobs/${id}`, { headers: auth }).catch(() => null)
        if (!r || !r.ok) continue
        job = await r.json()
        const line = `${job.state} ${job.stage || ''}`
        if (line !== last) say(`  ${line}`)
        last = line
        if (job.state === 'done' || job.state === 'failed') break
      }
      const lg = await fetch(`${base}/jobs/${id}/log`, { headers: auth })
        .then((r) => r.json())
        .catch(() => ({ log: '' }))
      fs.writeFileSync(path.join(o.out, `${v.name}.log.txt`), lg.log || '')
      if (job.state === 'failed') {
        say(`  FAILED: ${String(job.error).slice(0, 1500)}`)
        continue
      }
      for (const [what, suffix] of [
        ['result', ''],
        ['crops', '-crops']
      ]) {
        const out = await fetch(`${base}/jobs/${id}/${what}`, { headers: auth })
        fs.writeFileSync(path.join(o.out, `${v.name}${suffix}.mp4`), Buffer.from(await out.arrayBuffer()))
      }
      say(`  Saved ${v.name}.mp4 and ${v.name}-crops.mp4 after ${Math.round((Date.now() - t) / 60000)} min`)
    }
  } finally {
    await terminate(key, pod.id)
    const hours = (Date.now() - t0) / 3600_000
    say(`GPU time ${(hours * 60).toFixed(0)} min${pod.costPerHr ? `, about ${(hours * pod.costPerHr).toFixed(2)} USD` : ''}`)
  }
}

app.whenReady().then(() =>
  main()
    .then(() => app.exit(0))
    .catch((e) => {
      say(`ERROR: ${e && e.stack ? e.stack : e}`)
      app.exit(1)
    })
)
