"""
Upscale4K GPU worker: the HTTP server that Upscale4K.exe (and Storyframe's "Upscale to 4K") send
clips to. It runs on a RunPod pod, port 8000, reached at https://<pod id>-8000.proxy.runpod.net.

Every request needs "Authorization: Bearer <UPSCALE4K_TOKEN>".

  GET    /health                 {"ok", "gpu", "engines", "queued", "busy", "idle_stop_minutes"}
  POST   /jobs?filename=&engine=&preset=&target=&fmt=
                                 body: the raw video file (application/octet-stream)
                                 engine  seedvr2 | realesrgan | anime
                                 preset  live-action | anime
                                 target  4k | 1440p | 1080p
                                 fmt     mp4-hevc | mp4-h264 | mov-prores
                                 tile    optional, SeedVR2 VAE tile size in px (default 1024)
                                 batch   optional, SeedVR2 frames per batch, 4n+1
                                 fidelity optional, 0 to 1: share of the plain enlargement mixed in
                                 faces   optional, 0 or 1: rebuild small faces from close-ups
                                 demesh  optional, 0 or 1: remove a generator's mesh pattern first (default 1)
                                 input_noise, latent_noise  optional, 0 to 1: make SeedVR2 redraw more texture
                                 pre_scale  optional, 0.25 to 1: shrink SeedVR2's input so it rebuilds more
                                 rebuild  optional, 0 or 1: redraw detail everywhere but keep small faces faithful
                                 guard    optional, 0 or 1 (default 1): keep people at least as sharp as the source
                                 bg_fidelity  optional, 0 to 1: with rebuild, the share of the original kept outside small faces
                                 sensor  optional, 0 to 2: fine camera noise added at the end
                                 steady  optional, 0 to 0.95: carry redrawn detail along the motion so it does not shimmer
                                 overlap  optional, 1 to 16: frames shared by neighbouring SeedVR2 batches
                                 photo_detail  optional, 0 to 1: how much fine detail to take from frame pictures sent with the clip
                                               (attached pictures named ref_first.* and ref_last.* in a .mkv)
                                 cq  optional, 10 to 30: HEVC quality (lower keeps more fine texture, bigger file; 19 by default)
                                 photo_sigma  optional, 2 to 20: detail finer than this many px (at 3840 wide) comes from the pictures
                                 model   optional, a SeedVR2 model file (e.g. seedvr2_ema_3b_fp16.safetensors)
                                 -> the job (below)
  GET    /jobs                   [job, ...]
  GET    /jobs/{id}              {"id", "filename", "state", "progress" (0 to 1), "stage", "error", ...}
                                 state: queued | processing | done | failed
  GET    /jobs/{id}/log          {"log": "..."}
  GET    /jobs/{id}/result       the finished file (supports Range, so downloads can resume)
  DELETE /jobs/{id}              removes the job and its files

Errors come back as {"detail": "..."} with a 4xx or 5xx status.

When nothing has happened for UPSCALE4K_IDLE_STOP_MINUTES (30 by default, 0 turns it off) the pod
stops itself, so a forgotten pod does not keep billing for GPU time.
"""

import json
import os
import re
import secrets
import shutil
import subprocess
import threading
import time
import traceback
from pathlib import Path

from fastapi import Depends, FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse

import upscale

ROOT = Path(os.environ.get("UPSCALE4K_ROOT", "/workspace/upscale4k"))
JOBS = ROOT / "jobs"
REFS = ROOT / "refs"  # frame pictures sent ahead of a job (POST /refs)
TOKEN = os.environ.get("UPSCALE4K_TOKEN", "")
IDLE_STOP_MINUTES = float(os.environ.get("UPSCALE4K_IDLE_STOP_MINUTES", "30"))
# "stop" keeps the pod for Upscale4K.exe to start again; "terminate" deletes it (pods Story Creator rents)
IDLE_ACTION = "terminate" if os.environ.get("UPSCALE4K_IDLE_ACTION") == "terminate" else "stop"
KEEP_HOURS = float(os.environ.get("UPSCALE4K_KEEP_HOURS", "24"))

ENGINES = {"seedvr2", "realesrgan", "anime"}
PRESETS = {"live-action", "anime"}
TARGETS = {"4k", "1440p", "1080p"}
FORMATS = {"mp4-hevc", "mp4-h264", "mov-prores"}

app = FastAPI(title="Upscale4K worker")
lock = threading.Lock()
wake = threading.Event()
jobs: dict[str, dict] = {}
last_activity = time.time()


def touch() -> None:
    global last_activity
    last_activity = time.time()


def auth(request: Request) -> None:
    if not TOKEN:
        raise HTTPException(503, "UPSCALE4K_TOKEN is not set on the server")
    given = request.headers.get("authorization", "")
    if not secrets.compare_digest(given.encode(), f"Bearer {TOKEN}".encode()):
        raise HTTPException(401, "Wrong server password (UPSCALE4K_TOKEN)")


def job_dir(job_id: str) -> Path:
    if not re.fullmatch(r"[a-f0-9]{16}", job_id):
        raise HTTPException(404, "No such job")
    return JOBS / job_id


def public(job: dict) -> dict:
    return {k: v for k, v in job.items() if not k.startswith("_")}


def save(job: dict) -> None:
    d = JOBS / job["id"]
    tmp = d / "job.json.tmp"
    tmp.write_text(json.dumps(public(job)), encoding="utf-8")
    os.replace(tmp, d / "job.json")


def update(job: dict, **kw) -> None:
    with lock:
        job.update(kw)
        job["updated"] = time.time()
        save(job)


def get_job(job_id: str) -> dict:
    job_dir(job_id)
    with lock:
        job = jobs.get(job_id)
    if not job:
        raise HTTPException(404, "No such job")
    return job


def load_jobs() -> None:
    """Jobs survive a restart of the server; one that was mid-way goes back in the queue."""
    JOBS.mkdir(parents=True, exist_ok=True)
    for d in JOBS.iterdir():
        f = d / "job.json"
        try:
            job = json.loads(f.read_text(encoding="utf-8"))
        except Exception:
            shutil.rmtree(d, ignore_errors=True)
            continue
        if job.get("state") == "processing":
            job.update(state="queued", progress=0.0, stage="queued on GPU (restarted)")
        if job.get("state") == "uploading":
            shutil.rmtree(d, ignore_errors=True)
            continue
        jobs[job["id"]] = job


@app.get("/health")
def health(_: None = Depends(auth)):
    with lock:
        queued = sum(1 for j in jobs.values() if j["state"] == "queued")
        busy = any(j["state"] == "processing" for j in jobs.values())
    return {
        "ok": True,
        "gpu": upscale.gpu_name(),
        "engines": sorted(ENGINES),
        "queued": queued,
        "busy": busy,
        "idle_stop_minutes": IDLE_STOP_MINUTES,
    }


@app.post("/jobs")
async def create_job(
    request: Request,
    filename: str = "video.mp4",
    engine: str = "seedvr2",
    preset: str = "live-action",
    target: str = "4k",
    fmt: str = "mp4-hevc",
    tile: int = 0,
    batch: int = 0,
    fidelity: float = -1,
    faces: int = -1,
    demesh: int = -1,
    input_noise: float = 0,
    latent_noise: float = 0,
    pre_scale: float = 1,
    rebuild: int = -1,
    bg_fidelity: float = 0,
    sensor: float = 0,
    steady: float = 0,
    guard: int = -1,
    overlap: int = 0,
    photo_detail: float = -1,
    photo_sigma: float = 0,
    cq: int = 0,
    ref_first: str = "",
    ref_last: str = "",
    model: str = "",
    _: None = Depends(auth),
):
    for value, allowed, name in ((engine, ENGINES, "engine"), (preset, PRESETS, "preset"), (target, TARGETS, "target"), (fmt, FORMATS, "fmt")):
        if value not in allowed:
            raise HTTPException(400, f"Unknown {name} '{value}'. Use one of: {', '.join(sorted(allowed))}")
    if tile and not 256 <= tile <= 4096:
        raise HTTPException(400, "tile must be 256 to 4096")
    if batch and (batch < 1 or batch > 121 or (batch - 1) % 4):
        raise HTTPException(400, "batch must be 4n+1 (1, 5, 9, ...), at most 121")
    if fidelity > 1:
        raise HTTPException(400, "fidelity must be 0 to 1")
    if model and not re.fullmatch(r"seedvr2_[\w.]+\.(safetensors|gguf)", model):
        raise HTTPException(400, "model must be a SeedVR2 model file name")
    touch()
    job_id = secrets.token_hex(8)
    d = JOBS / job_id
    d.mkdir(parents=True)
    name = re.sub(r"[^\w.\- ()]+", "_", Path(filename).name).strip() or "video.mp4"
    suffix = Path(name).suffix.lower() or ".mp4"
    src = d / f"input{suffix}"
    job = {
        "id": job_id,
        "filename": name,
        "engine": engine,
        "preset": preset,
        "target": target,
        "fmt": fmt,
        "tile": tile,
        "batch": batch,
        # Optional per-job settings (tests and comparisons); missing ones use the server's defaults.
        "options": {"fidelity": fidelity if fidelity >= 0 else None, "faces": bool(faces) if faces >= 0 else None, "demesh": bool(demesh) if demesh >= 0 else None, "model": model or None,
                    "input_noise": min(1.0, max(0.0, input_noise)) or None, "latent_noise": min(1.0, max(0.0, latent_noise)) or None,
                    "pre_scale": pre_scale if 0.25 <= pre_scale < 1 else None, "rebuild": bool(rebuild) if rebuild >= 0 else None,
                    "bg_fidelity": min(1.0, max(0.0, bg_fidelity)) or None, "sensor": min(2.0, max(0.0, sensor)) or None,
                    "steady": min(0.95, max(0.0, steady)) or None, "guard": guard if guard >= 0 else None, "overlap": min(16, max(0, overlap)) or None,
                    "photo_detail": min(1.0, photo_detail) if photo_detail >= 0 else None, "photo_sigma": min(20.0, max(0.0, photo_sigma)) or None,
                    "cq": min(30, max(10, cq)) if cq else None,
                    "ref_first": ref_file(ref_first), "ref_last": ref_file(ref_last)},
        "state": "uploading",
        "progress": 0.0,
        "stage": "receiving the file",
        "error": None,
        "created": time.time(),
        "updated": time.time(),
        "bytes": 0,
        "result_name": None,
        "result_bytes": None,
    }
    with lock:
        jobs[job_id] = job
        save(job)
    size = 0
    try:
        with open(src, "wb") as f:
            async for chunk in request.stream():
                f.write(chunk)
                size += len(chunk)
    except Exception as e:
        with lock:
            jobs.pop(job_id, None)
        shutil.rmtree(d, ignore_errors=True)
        raise HTTPException(400, f"The upload was cut off: {e}")
    if size == 0:
        with lock:
            jobs.pop(job_id, None)
        shutil.rmtree(d, ignore_errors=True)
        raise HTTPException(400, "The upload was empty")
    update(job, state="queued", stage="queued on GPU", bytes=size)
    wake.set()
    touch()
    return public(job)


def ref_file(ref_id: str) -> str | None:
    """The stored picture for an id from POST /refs, or None."""
    if not re.fullmatch(r"[0-9a-f]{16}", ref_id or ""):
        return None
    f = REFS / f"{ref_id}.img"
    return str(f) if f.exists() else None


@app.post("/refs")
async def add_ref(request: Request, _: None = Depends(auth)):
    """Stores a picture of the shot (its first or last frame picture; the body is the image file) and returns
    {"id"}. Pass the id as ref_first or ref_last when posting the job; the picture is deleted with the job."""
    touch()
    REFS.mkdir(parents=True, exist_ok=True)
    ref_id = secrets.token_hex(8)
    f = REFS / f"{ref_id}.img"
    size = 0
    with open(f, "wb") as out:
        async for chunk in request.stream():
            size += len(chunk)
            if size > 60 * 1024 * 1024:
                out.close()
                f.unlink(missing_ok=True)
                raise HTTPException(413, "The picture is over 60 MB")
            out.write(chunk)
    if size == 0:
        f.unlink(missing_ok=True)
        raise HTTPException(400, "The upload was empty")
    return {"id": ref_id}


@app.get("/jobs")
def list_jobs(_: None = Depends(auth)):
    with lock:
        return [public(j) for j in sorted(jobs.values(), key=lambda j: j["created"])]


@app.get("/jobs/{job_id}")
def read_job(job_id: str, _: None = Depends(auth)):
    touch()
    return public(get_job(job_id))


@app.get("/jobs/{job_id}/log")
def read_log(job_id: str, _: None = Depends(auth)):
    get_job(job_id)
    f = job_dir(job_id) / "log.txt"
    text = f.read_text(encoding="utf-8", errors="replace") if f.exists() else ""
    return {"log": text[-20000:]}


@app.get("/jobs/{job_id}/result")
def read_result(job_id: str, _: None = Depends(auth)):
    job = get_job(job_id)
    if job["state"] != "done" or not job.get("result_name"):
        raise HTTPException(409, f"The job is {job['state']}, not done")
    f = job_dir(job_id) / job["result_name"]
    if not f.exists():
        raise HTTPException(404, "The result file is gone")
    touch()
    stem = Path(job["filename"]).stem
    media = "video/quicktime" if f.suffix == ".mov" else "video/mp4"
    return FileResponse(f, media_type=media, filename=f"{stem}_{job['target']}{f.suffix}")


@app.delete("/jobs/{job_id}")
def delete_job(job_id: str, _: None = Depends(auth)):
    job = get_job(job_id)
    touch()
    with lock:
        if job["state"] == "processing":
            job["_cancel"] = True
        jobs.pop(job_id, None)
    if job["state"] != "processing":
        shutil.rmtree(job_dir(job_id), ignore_errors=True)
    return {"ok": True}


@app.exception_handler(Exception)
async def crashed(request: Request, exc: Exception):
    traceback.print_exc()
    return JSONResponse(status_code=500, content={"detail": f"Server error: {exc}"})


def run_job(job: dict) -> None:
    d = JOBS / job["id"]
    log_path = d / "log.txt"
    src = next(d.glob("input.*"))
    ext = ".mov" if job["fmt"] == "mov-prores" else ".mp4"
    out = d / f"output{ext}"
    with open(log_path, "a", encoding="utf-8") as log:

        def progress(p: float, stage: str) -> None:
            if job.get("_cancel"):
                raise upscale.Cancelled()
            update(job, progress=round(max(0.0, min(1.0, p)), 4), stage=stage)

        try:
            update(job, state="processing", progress=0.0, stage="starting", started=time.time())
            t = time.time()
            upscale.run(src, out, d / "work", job["engine"], job["preset"], job["target"], job["fmt"], progress, log, tile=job.get("tile") or 0, batch=job.get("batch") or 0,
                        options=job.get("options"))
            shutil.rmtree(d / "work", ignore_errors=True)
            src.unlink(missing_ok=True)
            log.write(f"Finished in {time.time() - t:.0f}s\n")
            update(job, state="done", progress=1.0, stage="done", result_name=out.name, result_bytes=out.stat().st_size, finished=time.time())
        except upscale.Cancelled:
            log.write("Cancelled\n")
            shutil.rmtree(d, ignore_errors=True)
        except Exception as e:
            log.write(traceback.format_exc())
            shutil.rmtree(d / "work", ignore_errors=True)
            msg = str(e) or e.__class__.__name__
            update(job, state="failed", stage="failed", error=msg[-1500:], finished=time.time())
        finally:
            for k in ("ref_first", "ref_last"):
                f = (job.get("options") or {}).get(k)
                if f:
                    Path(f).unlink(missing_ok=True)


def worker_loop() -> None:
    while True:
        with lock:
            queued = sorted((j for j in jobs.values() if j["state"] == "queued"), key=lambda j: j["created"])
        if not queued:
            wake.wait(5)
            wake.clear()
            continue
        touch()
        run_job(queued[0])
        touch()


def housekeeping_loop() -> None:
    """Deletes old finished jobs, and stops the pod when it has been idle for a while."""
    while True:
        time.sleep(30)
        now = time.time()
        with lock:
            old = [j for j in jobs.values() if j["state"] in ("done", "failed") and now - j.get("finished", now) > KEEP_HOURS * 3600]
            for j in old:
                jobs.pop(j["id"], None)
            active = any(j["state"] in ("uploading", "queued", "processing") for j in jobs.values())
        for j in old:
            shutil.rmtree(JOBS / j["id"], ignore_errors=True)
        if active:
            touch()
            continue
        if IDLE_STOP_MINUTES > 0 and now - last_activity > IDLE_STOP_MINUTES * 60:
            print(f"Idle for {IDLE_STOP_MINUTES:g} minutes, {IDLE_ACTION} this pod", flush=True)
            stop_pod()
            touch()  # try again later if stopping failed


def stop_pod() -> None:
    """Stops (or, with UPSCALE4K_IDLE_ACTION=terminate, deletes) this pod with the pod's own RunPod key."""
    pod = os.environ.get("RUNPOD_POD_ID")
    if not pod:
        print("Not on RunPod (no RUNPOD_POD_ID), so not stopping anything", flush=True)
        return
    if shutil.which("runpodctl"):
        args = ["runpodctl", "remove", "pod", pod] if IDLE_ACTION == "terminate" else ["runpodctl", "stop", "pod", pod]
        r = subprocess.run(args, capture_output=True, text=True)
        print(r.stdout, r.stderr, flush=True)
        if r.returncode == 0:
            return
    key = os.environ.get("RUNPOD_API_KEY")
    if not key:
        print("No RUNPOD_API_KEY in this pod, so it cannot stop itself", flush=True)
        return
    import urllib.request

    req = urllib.request.Request(
        f"https://api.runpod.io/v2/pods/{pod}/action",
        method="POST",
        data=json.dumps({"action": IDLE_ACTION}).encode(),
        headers={"Authorization": f"Bearer {key}", "Content-Type": "application/json"},
    )
    try:
        urllib.request.urlopen(req, timeout=30).read()
    except Exception as e:
        print(f"Could not {IDLE_ACTION} the pod: {e}", flush=True)


@app.on_event("startup")
def start_threads() -> None:
    load_jobs()
    threading.Thread(target=worker_loop, daemon=True, name="worker").start()
    threading.Thread(target=housekeeping_loop, daemon=True, name="housekeeping").start()
    threading.Thread(target=upscale.warm_up, daemon=True, name="warm-up").start()


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(app, host="0.0.0.0", port=int(os.environ.get("PORT", "8000")), log_level="info")
