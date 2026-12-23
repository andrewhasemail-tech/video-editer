/*
 * Upscale trial: rents a RunPod GPU running the upscale worker from a chosen branch, upscales one
 * clip once per variant (for side-by-side comparisons), saves each result and its log, and deletes
 * the pod. For testing changes to workers/upscale-pod before they reach Video Generating App's own pods.
 *
 * It reads the RunPod key that Video Generating App keeps (encrypted) in its settings, so run it with
 * Video Generating App's own Electron, from the code folder:
 *
 *   node_modules\electron\dist\electron.exe scripts\upscale-trial.cjs --src <clip.mp4> --out <folder>
 *       [--branch <branch>] [--variant name:fidelity=0.25,faces=1,model=seedvr2_ema_7b_fp16.safetensors] ...
 *
 * Progress goes to the console and to <out>\trial.log. The pod deletes itself after 15 idle minutes
 * and RunPod stops it after 3 hours, even if this script is killed.
 */
const { app, safeStorage } = require('electron')
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')

app.setName('storyframe')
app.setPath('userData', path.join(app.getPath('appData'), 'storyframe'))

const RUNPOD_PODS = 'https://api.runpod.io/v2/pods'
const GPUS = ['NVIDIA L40S', 'NVIDIA RTX 6000 Ada Generation', 'NVIDIA L40', 'NVIDIA RTX A6000', 'NVIDIA A40']

function args() {
  const a = process.argv.slice(process.argv.indexOf(__filename) + 1)
  const o = { variants: [], branch: 'claude/project-thread-rezg6h' }
  for (let i = 0; i < a.length; i++) {
    if (a[i] === '--src') o.src = a[++i]
    else if (a[i] === '--out') o.out = a[++i]
    else if (a[i] === '--branch') o.branch = a[++i]
    else if (a[i] === '--target') o.target = a[++i]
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
  if (!o.src || !o.out) throw new Error('Usage: --src <clip> --out <folder> [--branch b] [--variant name:k=v,...]')
  if (!o.variants.length) o.variants.push({ name: 'default', params: {} })
  return o
}

// When the console that started this script goes away (a closed terminal or a background launch
// whose pipe ends), writing to it fails with EPIPE. Electron would show that as a "JavaScript
// error occurred" dialog and freeze the run while the pod keeps billing, so ignore console
// write errors: trial.log still gets every line.
for (const s of [process.stdout, process.stderr]) if (s) s.on('error', () => undefined)

let logFile = null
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
  const startSh = `https://raw.githubusercontent.com/andrewhasemail-tech/video-editer/${branch}/workers/upscale-pod/start.sh`
  for (const gpu of GPUS) {
    const res = await fetch(RUNPOD_PODS, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'upscale4k-trial',
        image: 'python:3.12-slim-bookworm',
        gpu: { id: gpu, count: 1 },
        cloud: 'SECURE',
        disk: 80,
        ports: ['8000/http'],
        env: {
          UPSCALE4K_TOKEN: token,
          UPSCALE4K_BRANCH: branch,
          UPSCALE4K_ROOT: '/root/upscale4k',
          UPSCALE4K_IDLE_ACTION: 'terminate',
          UPSCALE4K_IDLE_STOP_MINUTES: '15'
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
  throw new Error('No 48 GB GPU free on RunPod right now')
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
  say(`COULD NOT DELETE POD ${id}: delete it at runpod.io (it deletes itself after 15 idle minutes)`)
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
    say('Waiting for the worker to set itself up (5 to 15 minutes on a fresh pod)')
    for (let i = 0; ; i++) {
      const h = await fetch(`${base}/health`, { headers: auth }).catch(() => null)
      if (h && h.ok) {
        say(`Worker up: ${JSON.stringify(await h.json())}`)
        break
      }
      if (i > 120) throw new Error('The worker did not come up in 30 minutes')
      await sleep(15000)
    }
    const data = fs.readFileSync(o.src)
    for (const v of o.variants) {
      const q = new URLSearchParams({
        filename: path.basename(o.src),
        engine: 'seedvr2',
        preset: 'live-action',
        target: o.target || '4k',
        fmt: 'mp4-hevc',
        ...v.params
      })
      say(`Variant ${v.name}: ${q}`)
      const t = Date.now()
      const res = await fetch(`${base}/jobs?${q}`, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/octet-stream' }, body: data })
      if (!res.ok) throw new Error(`Upload failed: ${res.status} ${await res.text()}`)
      const id = (await res.json()).id
      let last = ''
      let job
      for (;;) {
        await sleep(10000)
        const r = await fetch(`${base}/jobs/${id}`, { headers: auth }).catch(() => null)
        if (!r || !r.ok) continue
        job = await r.json()
        const line = `${job.state} ${Math.round((job.progress || 0) * 100)}% ${job.stage || ''}`
        if (line !== last) say(`  ${line}`)
        last = line
        if (job.state === 'done' || job.state === 'failed') break
      }
      const lg = await fetch(`${base}/jobs/${id}/log`, { headers: auth })
        .then((r) => r.json())
        .catch(() => ({ log: '' }))
      fs.writeFileSync(path.join(o.out, `${v.name}.log.txt`), lg.log || '')
      if (job.state === 'failed') {
        say(`  FAILED: ${job.error}`)
        continue
      }
      const out = await fetch(`${base}/jobs/${id}/result`, { headers: auth })
      const file = path.join(o.out, `${v.name}.mp4`)
      fs.writeFileSync(file, Buffer.from(await out.arrayBuffer()))
      say(`  Saved ${file} after ${Math.round((Date.now() - t) / 60000)} min`)
      await fetch(`${base}/jobs/${id}`, { method: 'DELETE', headers: auth }).catch(() => undefined)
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
