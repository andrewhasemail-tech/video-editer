/*
 * Overnight runner: works through a queue of upscale tests on rented RunPod GPUs, within a time
 * limit and a spending cap, and deletes every pod it rented. Start it once; add tests while it runs.
 *
 * It reads the RunPod key that Video Generating App keeps (encrypted) in its settings, so run it with
 * Video Generating App's own Electron, from the code folder:
 *
 *   node_modules\electron\dist\electron.exe scripts\overnight-runner.cjs --dir <folder> --cap-usd 10
 *       [--start-at <ISO time>] [--hours 4] [--branch <branch>]
 *
 * <folder>\queue\*.json   one test each, run in name order:
 *                           { "name": "garden_a", "src": "clips\\garden.mp4", "params": { "rebuild": "1" },
 *                             "fresh": false, "branch": "<optional>" }
 *                         "src" is relative to <folder>. "fresh" rents a new pod first, so the worker
 *                         picks up code pushed since the last pod started.
 * <folder>\out\           <name>.mp4 and <name>.log.txt
 * <folder>\done\          finished tests, each with its outcome
 * <folder>\status.json    state, spend so far, pods rented
 * <folder>\runner.log     every line this script says
 * <folder>\STOP           create this file to end the run early
 *
 * The run ends at the time limit, at the cap, or when STOP appears. A pod with no test waiting is
 * deleted after 10 minutes. Each pod also deletes itself after 15 idle minutes and RunPod stops it
 * shortly after the time limit, even if this script is killed.
 */
const { app, safeStorage } = require('electron')
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')

app.setName('storyframe')
app.setPath('userData', path.join(app.getPath('appData'), 'storyframe'))

const RUNPOD_PODS = 'https://api.runpod.io/v2/pods'
const GPUS = ['NVIDIA L40S', 'NVIDIA RTX 6000 Ada Generation', 'NVIDIA L40', 'NVIDIA RTX A6000', 'NVIDIA A40']
const ASSUMED_RATE = 1.2 // USD an hour, when RunPod does not say
const JOB_RESERVE_HOURS = 0.6 // a test is not started unless the cap covers this much more GPU time
const IDLE_DELETE_MS = 10 * 60_000
const OVERRUN_MS = 40 * 60_000 // a test already running at the time limit may finish within this

function args() {
  const a = process.argv.slice(process.argv.indexOf(__filename) + 1)
  const o = { branch: 'claude/project-thread-9n2imk', hours: 4, cap: 0, startAt: Date.now() }
  for (let i = 0; i < a.length; i++) {
    if (a[i] === '--dir') o.dir = a[++i]
    else if (a[i] === '--branch') o.branch = a[++i]
    else if (a[i] === '--hours') o.hours = Number(a[++i])
    else if (a[i] === '--cap-usd') o.cap = Number(a[++i])
    else if (a[i] === '--start-at') o.startAt = Date.parse(a[++i])
  }
  if (!o.dir || !(o.cap > 0) || !(o.hours > 0) || !Number.isFinite(o.startAt))
    throw new Error('Usage: --dir <folder> --cap-usd <n> [--start-at <ISO>] [--hours 4] [--branch b]')
  return o
}

// A closed console must not stop the run (see upscale-trial.cjs): runner.log gets every line.
for (const s of [process.stdout, process.stderr]) if (s) s.on('error', () => undefined)

let logFile = null
function say(t) {
  const line = `[${new Date().toISOString().slice(0, 19)}Z] ${t}`
  if (logFile) fs.appendFileSync(logFile, line + '\n')
  try {
    console.log(line)
  } catch {
    // console gone; the line is already in runner.log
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

async function rent(key, branch, token, stopAt) {
  const startSh = `https://raw.githubusercontent.com/andrewhasemail-tech/video-editer/${branch}/workers/upscale-pod/start.sh`
  for (const gpu of GPUS) {
    const res = await fetch(RUNPOD_PODS, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'upscale4k-overnight',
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
        stopAt: new Date(stopAt).toISOString()
      })
    }).catch((e) => ({ ok: false, status: 0, text: async () => String(e) }))
    const text = await res.text()
    if (res.ok) {
      const pod = JSON.parse(text)
      const rate = Number(pod.costPerHr ?? pod.adjustedCostPerHr ?? 0) || ASSUMED_RATE
      say(`Rented ${gpu} as pod ${pod.id} (${rate} USD/hour, branch ${branch})`)
      return { id: pod.id, gpu, rate, token, branch, t0: Date.now(), t1: null, jobs: 0 }
    }
    say(`${gpu}: ${res.status} ${text.slice(0, 160)}`)
    if (res.status === 401 || res.status === 403) throw new Error('RunPod refused the key')
  }
  return null
}

async function terminate(key, pod) {
  if (pod.t1) return
  for (let i = 0; i < 6; i++) {
    const res = await fetch(`${RUNPOD_PODS}/${pod.id}/action`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'terminate' })
    }).catch((e) => ({ ok: false, status: 0, text: async () => String(e) }))
    if (res.ok || res.status === 404) {
      pod.t1 = Date.now()
      return say(`Deleted pod ${pod.id}`)
    }
    say(`Deleting pod ${pod.id} failed (${res.status}): ${(await res.text()).slice(0, 160)}; retrying`)
    await sleep(5000)
  }
  pod.t1 = Date.now()
  pod.leak = true
  say(`COULD NOT DELETE POD ${pod.id}: delete it at runpod.io (it deletes itself after 15 idle minutes)`)
}

async function main() {
  const o = args()
  const dir = path.resolve(o.dir)
  const sub = (n) => path.join(dir, n)
  for (const n of ['queue', 'out', 'done']) fs.mkdirSync(sub(n), { recursive: true })
  logFile = sub('runner.log')
  const deadline = o.startAt + o.hours * 3600_000
  const pods = []
  const results = []
  let state = 'waiting'
  let current = null

  const spent = () => pods.reduce((s, p) => s + (((p.t1 || Date.now()) - p.t0) / 3600_000) * p.rate, 0)
  const status = () => {
    const body = {
      state,
      pid: process.pid,
      now: new Date().toISOString(),
      start_at: new Date(o.startAt).toISOString(),
      deadline: new Date(deadline).toISOString(),
      cap_usd: o.cap,
      spent_usd: Number(spent().toFixed(2)),
      current,
      pods: pods.map((p) => ({
        id: p.id,
        gpu: p.gpu,
        rate: p.rate,
        branch: p.branch,
        minutes: Math.round(((p.t1 || Date.now()) - p.t0) / 60000),
        deleted: !!p.t1 && !p.leak,
        jobs: p.jobs
      })),
      results
    }
    try {
      fs.writeFileSync(sub('status.json.tmp'), JSON.stringify(body, null, 2))
      fs.renameSync(sub('status.json.tmp'), sub('status.json'))
    } catch {
      // a reader had the file open; the next write catches up
    }
  }
  const stopAsked = () => fs.existsSync(sub('STOP'))

  say(`Overnight runner: folder ${dir}, starts ${new Date(o.startAt).toISOString()}, ends ${new Date(deadline).toISOString()}, cap ${o.cap} USD`)
  const key = runpodKey()
  say('RunPod key read from Video Generating App settings')
  status()
  while (Date.now() < o.startAt && !stopAsked()) {
    await sleep(15000)
    status()
  }

  let pod = null
  let idleSince = Date.now()
  const drop = async () => {
    if (pod) await terminate(key, pod)
    pod = null
  }

  const finishJob = (file, job, outcome) => {
    results.push({ name: job.name, ...outcome })
    try {
      fs.writeFileSync(path.join(sub('done'), path.basename(file)), JSON.stringify({ ...job, outcome }, null, 2))
      fs.unlinkSync(file)
    } catch (e) {
      say(`Could not move ${path.basename(file)} to done: ${e.message}`)
    }
  }

  // Runs one test on the current pod. Returns an outcome; throws only when the pod is unusable.
  const runJob = async (job) => {
    const base = `https://${pod.id}-8000.proxy.runpod.net`
    const auth = { Authorization: `Bearer ${pod.token}` }
    const src = path.resolve(dir, job.src)
    const data = fs.readFileSync(src)
    const q = new URLSearchParams({
      filename: path.basename(src),
      engine: 'seedvr2',
      preset: 'live-action',
      target: '4k',
      fmt: 'mp4-hevc',
      ...(job.params || {})
    })
    say(`Test ${job.name}: ${job.src} ${q}`)
    const t = Date.now()
    const res = await fetch(`${base}/jobs?${q}`, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/octet-stream' }, body: data })
    if (!res.ok) throw new Error(`Upload failed: ${res.status} ${(await res.text()).slice(0, 200)}`)
    const id = (await res.json()).id
    let last = ''
    let j = null
    let misses = 0
    for (;;) {
      await sleep(10000)
      status()
      if (stopAsked()) throw new Error('STOP file found')
      if (spent() >= o.cap) throw new Error('Spending cap reached during a test')
      if (Date.now() > deadline + OVERRUN_MS) throw new Error('Time limit passed during a test')
      const r = await fetch(`${base}/jobs/${id}`, { headers: auth }).catch(() => null)
      if (!r || !r.ok) {
        if (++misses > 60) throw new Error('The worker stopped answering for 10 minutes')
        continue
      }
      misses = 0
      j = await r.json()
      const line = `${j.state} ${Math.round((j.progress || 0) * 100)}% ${j.stage || ''}`
      if (line !== last) say(`  ${line}`)
      last = line
      if (j.state === 'done' || j.state === 'failed') break
    }
    const lg = await fetch(`${base}/jobs/${id}/log`, { headers: auth })
      .then((r) => r.json())
      .catch(() => ({ log: '' }))
    fs.writeFileSync(path.join(sub('out'), `${job.name}.log.txt`), lg.log || '')
    const minutes = Math.round((Date.now() - t) / 60000)
    if (j.state === 'failed') {
      say(`  FAILED: ${j.error}`)
      return { ok: false, error: String(j.error || 'failed'), minutes }
    }
    const out = await fetch(`${base}/jobs/${id}/result`, { headers: auth })
    if (!out.ok) throw new Error(`Download failed: ${out.status}`)
    const file = path.join(sub('out'), `${job.name}.mp4`)
    fs.writeFileSync(file + '.part', Buffer.from(await out.arrayBuffer()))
    fs.renameSync(file + '.part', file)
    say(`  Saved ${file} after ${minutes} min`)
    await fetch(`${base}/jobs/${id}`, { method: 'DELETE', headers: auth }).catch(() => undefined)
    return { ok: true, minutes, gpu: pod.gpu, branch: pod.branch }
  }

  try {
    state = 'running'
    for (;;) {
      status()
      if (stopAsked()) {
        say('STOP file found')
        break
      }
      if (Date.now() >= deadline) {
        say('Time limit reached')
        break
      }
      const queue = fs
        .readdirSync(sub('queue'))
        .filter((f) => f.endsWith('.json'))
        .sort()
      if (!queue.length) {
        if (pod && Date.now() - idleSince > IDLE_DELETE_MS) {
          say('No test waiting for 10 minutes')
          await drop()
        }
        await sleep(15000)
        continue
      }
      const file = path.join(sub('queue'), queue[0])
      let job
      try {
        job = JSON.parse(fs.readFileSync(file, 'utf8'))
        if (!job.name || !job.src) throw new Error('needs "name" and "src"')
        if (!/^[\w.-]+$/.test(job.name)) throw new Error('"name" may hold letters, digits, dot, dash and underscore only')
        if (!fs.existsSync(path.resolve(dir, job.src))) throw new Error(`no such clip: ${job.src}`)
      } catch (e) {
        // A file still being written reads as broken JSON: give it a moment before giving up on it.
        if (Date.now() - fs.statSync(file).mtimeMs < 20000) {
          await sleep(5000)
          continue
        }
        say(`Skipping ${queue[0]}: ${e.message}`)
        finishJob(file, job || { name: queue[0] }, { ok: false, error: `bad test file: ${e.message}` })
        continue
      }
      const branch = job.branch || o.branch
      const rate = pod ? pod.rate : ASSUMED_RATE
      if (spent() + JOB_RESERVE_HOURS * rate > o.cap) {
        say(`Stopping: ${spent().toFixed(2)} USD spent, and the ${o.cap} USD cap does not cover another test`)
        break
      }
      if (pod && ((job.fresh && pod.jobs > 0) || pod.branch !== branch)) {
        say('This test asks for a fresh pod')
        await drop()
      }
      current = job.name
      if (!pod) {
        pod = await rent(key, branch, crypto.randomBytes(20).toString('hex'), deadline + OVERRUN_MS + 10 * 60_000)
        if (!pod) {
          say('No 48 GB GPU free on RunPod right now; trying again in 3 minutes')
          current = null
          await sleep(180000)
          continue
        }
        pods.push(pod)
        status()
        say('Waiting for the worker to set itself up (5 to 15 minutes on a fresh pod)')
        let up = false
        for (let i = 0; i < 120 && !stopAsked() && spent() < o.cap; i++) {
          const h = await fetch(`https://${pod.id}-8000.proxy.runpod.net/health`, { headers: { Authorization: `Bearer ${pod.token}` } }).catch(() => null)
          if (h && h.ok) {
            say(`Worker up: ${JSON.stringify(await h.json())}`)
            up = true
            break
          }
          await sleep(15000)
          status()
        }
        if (!up) {
          say('The worker did not come up; deleting this pod')
          await drop()
          current = null
          continue
        }
      }
      let outcome
      try {
        outcome = await runJob(job)
        pod.jobs++
      } catch (e) {
        say(`  Test ${job.name} stopped: ${e.message}`)
        outcome = { ok: false, error: e.message }
        await drop() // the pod may be stuck on this test
        job.tries = (job.tries || 0) + 1
        const ending = /STOP file|cap reached|Time limit/.test(e.message)
        if (!ending && job.tries < 2) {
          fs.writeFileSync(file, JSON.stringify(job, null, 2)) // one more try on a new pod
          current = null
          continue
        }
        if (ending) break
      }
      finishJob(file, job, outcome)
      current = null
      idleSince = Date.now()
    }
  } finally {
    state = 'ending'
    for (const p of pods) await terminate(key, p)
    state = 'ended'
    current = null
    status()
    say(`Ended. ${results.filter((r) => r.ok).length} of ${results.length} tests saved, ${pods.length} pods rented, about ${spent().toFixed(2)} USD`)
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
