"""
Face refine GPU worker: re-generates small, distorted faces in an AI video clip with MiniMax H3
(ComfyUI-H3-FaceRefine: track the face, crop it so it fills a 768 px canvas, re-generate the crop
at low denoise from reference pictures, and paste it back). Runs on a RunPod pod, port 8000,
reached at https://<pod id>-8000.proxy.runpod.net. ComfyUI itself listens on 127.0.0.1 only.

Every request needs "Authorization: Bearer <FACEREFINE_TOKEN>".

  GET    /health              {"ok", "comfy", "models", "busy"}  (models: false while downloading)
  POST   /files?name=         body: a file (the clip or a reference picture) -> {"name"}
  POST   /jobs                JSON {"video", "refs": [...], "prompt", "params": {...}} -> {"id"}
                              params: see graph.DEFAULTS, plus keep_from / keep_to
                              (32 / 42 px): faces this tall or taller are blended back to
                              the source clip (fade.py); keep_to=0 turns that off;
                              tiny_px (14): frames with no face found stay fixed when the
                              face would be smaller than this (too small to detect), and go
                              back to the source when it would be larger (turned away);
                              self_ref "off": do not use a still of the clip's own biggest
                              face (when it is 100 px or taller) as the first reference;
                              select: "biggest" (default) follows the face that is largest
                              anywhere in the clip (pick.py), "first" the largest at frame 0
  GET    /jobs/{id}           {"id", "state", "stage", "error", "seconds"}
                              state: queued | processing | done | failed
  GET    /jobs/{id}/log       {"log": "..."} (ComfyUI's output during the job)
  GET    /jobs/{id}/result    the refined clip (MP4, H.264, source audio kept)
  GET    /jobs/{id}/crops     the face crops before and after, side by side (MP4)

After FACEREFINE_IDLE_MINUTES (20) without a request the pod deletes itself.
"""

import json
import os
import re
import shutil
import subprocess
import threading
import time
import traceback
import urllib.request
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import graph

ROOT = Path(os.environ.get("FACEREFINE_ROOT", "/workspace/facerefine"))
COMFY = ROOT / "ComfyUI"
COMFY_URL = "http://127.0.0.1:8188"
TOKEN = os.environ.get("FACEREFINE_TOKEN", "")
IDLE_MINUTES = float(os.environ.get("FACEREFINE_IDLE_MINUTES", "20"))
SELF_REF_MIN_PX = 100  # face height from which a still of the clip itself is a good reference
BIG_WIDTH = 1920  # wider clips (upscaled takes) get the fix in a window round the small face
COMFY_LOG = ROOT / "comfy.log"
MODELS_READY = ROOT / "models.ready"

JOBS: dict = {}
LOCK = threading.Lock()
last_activity = time.time()


def comfy(path: str, data: dict | None = None, timeout: float = 30):
    req = urllib.request.Request(COMFY_URL + path, data=None if data is None else json.dumps(data).encode(), headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read() or b"null")


def comfy_up() -> bool:
    try:
        comfy("/system_stats", timeout=3)
        return True
    except Exception:
        return False


def fps_of(video: Path) -> str:
    r = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=r_frame_rate", "-of", "csv=p=0", str(video)], capture_output=True, text=True)
    return r.stdout.strip() or "24"


def width_of(video: Path) -> int:
    r = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width", "-of", "csv=p=0", str(video)], capture_output=True, text=True)
    return int(r.stdout.strip() or 0)


def has_audio(video: Path) -> bool:
    r = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "a", "-show_entries", "stream=index", "-of", "csv=p=0", str(video)], capture_output=True, text=True)
    return bool(r.stdout.strip())


def frame_count(video: Path) -> int:
    r = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-count_frames", "-show_entries", "stream=nb_read_frames", "-of", "csv=p=0", str(video)],
                       capture_output=True, text=True)
    return int(r.stdout.strip() or 0)


def pad_to_grid(src: Path, out: Path) -> int:
    """H3 works on 17k+5 frames and its last frames come out broken, so the clip is lengthened
    with copies of its last frame to the next grid length that leaves at least 5 spare frames;
    the spare frames are thrown away afterwards. Returns the clip's real frame count."""
    n = frame_count(src)
    k = 0
    while 17 * k + 5 < n + 5:
        k += 1
    pad = 17 * k + 5 - n
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", str(src), "-an", "-vf", f"tpad=stop_mode=clone:stop={pad}", "-frames:v", str(n + pad),
                    "-c:v", "libx264", "-crf", "4", "-preset", "fast", "-pix_fmt", "yuv420p", str(out)], check=True)
    return n


def encode(frames: str, fps: str, out: Path, audio: Path | None = None, count: int = 0) -> None:
    cmd = ["ffmpeg", "-v", "error", "-y", "-framerate", fps, "-i", frames]
    if audio is not None:
        cmd += ["-i", str(audio), "-map", "0:v", "-map", "1:a", "-c:a", "copy", "-shortest"]
    if count:
        cmd += ["-frames:v", str(count)]
    cmd += ["-c:v", "libx264", "-crf", "12", "-preset", "slow", "-pix_fmt", "yuv420p", "-movflags", "+faststart", str(out)]
    subprocess.run(cmd, check=True)


def run_job(job: dict) -> None:
    jid = job["id"]
    job_dir = ROOT / "jobs" / jid
    job_dir.mkdir(parents=True, exist_ok=True)
    log_start = COMFY_LOG.stat().st_size if COMFY_LOG.exists() else 0
    t0 = time.time()
    try:
        job.update(state="processing", stage="waiting for models")
        while not (MODELS_READY.exists() and comfy_up()):
            time.sleep(5)
        prefix = f"sf_{jid}"
        params = dict(job.get("params") or {})
        detector_env = {**os.environ, "FACE_DETECTOR": str(COMFY / "models" / "ultralytics" / "bbox" / graph.DETECTOR)}
        py, here = str(ROOT / "venv" / "bin" / "python"), Path(__file__).parent
        full = COMFY / "input" / job["video"]  # the clip as sent
        clip = job["video"]  # what the fix works on: the clip, or a window cut from it
        plan = None
        if width_of(full) > BIG_WIDTH and str(params.get("window", "auto")) != "off":
            # An upscaled take: fix the small face at this size, in a window round it (window.py).
            job.update(stage="finding the small face")
            r = subprocess.run([py, str(here / "window.py"), str(full)], capture_output=True, text=True, env=detector_env)
            plan = json.loads((r.stdout.strip().splitlines() or ["null"])[-1]) if r.returncode == 0 else None
            with open(COMFY_LOG, "a") as lf:
                lf.write(f"window: {plan} {r.stderr[-1500:] if r.returncode else ''}\n")
            if r.returncode != 0:
                raise RuntimeError("Finding the face failed: " + r.stderr[-1200:])
            if plan is None:
                # No stretch with a small face, or it travels too far for one window: nothing to fix.
                shutil.copyfile(full, job_dir / "result.mp4")
                job.update(state="done", stage="done", note="No small face to fix; the clip is unchanged")
                return
            clip = f"window_{jid}.mp4"
            subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", str(full), "-an",
                            "-vf", f"select='between(n\\,{plan['start']}\\,{plan['end']})',setpts=N/FRAME_RATE/TB,crop={plan['w']}:{plan['h']}:{plan['x']}:{plan['y']}",
                            "-c:v", "libx264", "-crf", "6", "-preset", "fast", "-pix_fmt", "yuv420p", str(COMFY / "input" / clip)], check=True)
            # Sizes are in the clip's own pixels, and an upscaled face is three times a 720p one.
            k = width_of(full) / 1280
            for name, value in (("keep_from", 67.0), ("keep_to", 80.0), ("tiny_px", 14.0), ("face_px_small", 30.0), ("face_px_large", 120.0)):
                params.setdefault(name, round(value * k, 1))
            # Full strength on every frame: frames given less came out covered in coloured scribbles
            # in tests, and the larger faces go back to the source anyway (fade.py).
            params.setdefault("large_face", 1.0)
            # The whole redrawn area goes back, not only the face: a generator smears the ground round
            # someone who moves fast, and next to a sharp upscale that shows as a soft patch following
            # their head. The redraw has clean ground and hair there.
            params.setdefault("paste_region", "full_crop")
            params.setdefault("feather", 60)
        pick = None
        if str(params.get("select", "biggest")) == "biggest":
            job.update(stage="finding the subject")
            r = subprocess.run([py, str(here / "pick.py"), str(COMFY / "input" / clip)],
                               capture_output=True, text=True, env=detector_env)
            pick = json.loads((r.stdout.strip().splitlines() or ["null"])[-1]) if r.returncode == 0 else None
            with open(COMFY_LOG, "a") as lf:
                lf.write(f"pick: {pick} {r.stderr[-1500:] if r.returncode else ''}\n")
            if pick:
                params["pick"] = pick
        refs = list(job["refs"])
        # The clip's own clearest view of the subject is the best likeness there is: where the
        # picked face is big enough, a still of it becomes Picture 1 and any photos sent follow.
        # With a window, the clearest view is usually outside it (the close-up later in the shot), so it comes from the whole clip.
        best, best_src = (plan["self_ref"], full) if plan and plan.get("self_ref") else (pick, COMFY / "input" / clip)
        if best and best["height"] >= SELF_REF_MIN_PX and str(params.get("self_ref", "auto")) != "off":
            name = f"selfref_{jid}.png"
            side = 3 * best["height"]
            crop = f"crop='min({side},iw)':'min({side},ih)':'max(0,min(iw-ow,{best['X']}-ow/2))':'max(0,min(ih-oh,{best['Y']}-oh/2))'"
            subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", str(best_src), "-vf", f"select=eq(n\\,{best['frame_index']}),{crop},scale='min(1024,iw)':-2",
                            "-frames:v", "1", str(COMFY / "input" / name)], check=True)
            refs.insert(0, name)
            with open(COMFY_LOG, "a") as lf:
                lf.write(f"self reference: frame {best['frame_index']}, {side}px around the face\n")
        if not refs:
            raise RuntimeError("No picture of the face to copy from: the clip has no clear close view of the subject, so send a character photo")
        padded = f"padded_{jid}.mp4"
        real_frames = pad_to_grid(COMFY / "input" / clip, COMFY / "input" / padded)
        g = graph.build(padded, refs, job["prompt"] or "The person in Picture 1", prefix, params)
        (job_dir / "prompt.json").write_text(json.dumps(g, indent=1))
        job.update(stage="generating")
        r = comfy("/prompt", {"prompt": g, "client_id": jid})
        pid = r["prompt_id"]
        while True:
            time.sleep(5)
            h = comfy(f"/history/{pid}")
            if h and pid in h:
                st = h[pid].get("status", {})
                if st.get("status_str") == "error" or not st.get("completed", True):
                    msgs = [m for m in st.get("messages", []) if m[0] == "execution_error"]
                    raise RuntimeError(json.dumps(msgs[-1][1] if msgs else st)[:4000])
                if st.get("completed"):
                    break
        job.update(stage="encoding")
        out_dir = COMFY / "output" / prefix
        src = COMFY / "input" / clip
        fps = fps_of(src)
        keep_from, keep_to = float(params.get("keep_from", 32)), float(params.get("keep_to", 42))
        tiny_px = float(params.get("tiny_px", graph.DEFAULTS["tiny_px"]))
        if keep_to > 0 or tiny_px > 0:
            job.update(stage="handing large faces back")
            r = subprocess.run([py, str(here / "fade.py"), str(src), str(out_dir), str(keep_from), str(keep_to), str(tiny_px)],
                               capture_output=True, text=True, env=detector_env)
            with open(COMFY_LOG, "a") as lf:
                lf.write(r.stdout + r.stderr[-3000:])
            if r.returncode != 0:
                raise RuntimeError("fade step failed: " + r.stderr[-1500:])
        if plan:
            job.update(stage="putting the fixed face back")
            for extra in sorted(out_dir.glob("out_*.png"))[real_frames:]:  # the padding frames
                extra.unlink()
            r = subprocess.run([py, str(here / "composite.py"), str(full), str(out_dir), json.dumps({**plan, "blend": params.get("blend") or "sharper"}), str(job_dir / "result.mp4")], capture_output=True, text=True)
            with open(COMFY_LOG, "a") as lf:
                lf.write(r.stdout + r.stderr[-3000:])
            if r.returncode != 0:
                raise RuntimeError("Putting the fixed face back failed: " + r.stderr[-1500:])
        else:
            encode(str(out_dir / "out_%05d_.png"), fps, job_dir / "result.mp4", src if has_audio(src) else None, real_frames)
        encode(str(out_dir / "crops_in_%05d_.png"), fps, job_dir / "crops_in.mp4", count=real_frames)
        encode(str(out_dir / "crops_out_%05d_.png"), fps, job_dir / "crops_out.mp4", count=real_frames)
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", str(job_dir / "crops_in.mp4"), "-i", str(job_dir / "crops_out.mp4"),
                        "-filter_complex", "[0:v][1:v]scale2ref[a][b];[a][b]hstack", "-c:v", "libx264", "-crf", "14", "-pix_fmt", "yuv420p",
                        str(job_dir / "crops.mp4")], check=True)
        job.update(state="done", stage="done")
    except Exception as e:
        traceback.print_exc()
        job.update(state="failed", error=str(e))
    finally:
        job["seconds"] = round(time.time() - t0)
        try:
            with open(COMFY_LOG, "rb") as f:
                f.seek(log_start)
                (job_dir / "log.txt").write_bytes(f.read())
        except Exception:
            pass


def worker() -> None:
    while True:
        job = None
        with LOCK:
            for j in JOBS.values():
                if j["state"] == "queued":
                    job = j
                    break
        if job:
            run_job(job)
        else:
            time.sleep(2)


def idle_watch() -> None:
    while True:
        time.sleep(30)
        busy = any(j["state"] in ("queued", "processing") for j in JOBS.values())
        if busy or IDLE_MINUTES <= 0 or time.time() - last_activity < IDLE_MINUTES * 60:
            continue
        pod = os.environ.get("RUNPOD_POD_ID")
        print(f"Idle for {IDLE_MINUTES} minutes, deleting pod {pod}", flush=True)
        if pod and shutil.which("runpodctl"):
            subprocess.run(["runpodctl", "remove", "pod", pod])
        key = os.environ.get("RUNPOD_API_KEY")
        if pod and key:
            req = urllib.request.Request(f"https://api.runpod.io/v2/pods/{pod}/action", method="POST",
                                         data=json.dumps({"action": "terminate"}).encode(),
                                         headers={"Authorization": f"Bearer {key}", "Content-Type": "application/json"})
            try:
                urllib.request.urlopen(req, timeout=30).read()
            except Exception as e:
                print("Could not delete the pod:", e, flush=True)
        time.sleep(600)


SAFE = re.compile(r"^[\w.\- ]{1,120}$")


class Handler(BaseHTTPRequestHandler):
    def send(self, code: int, body) -> None:
        data = json.dumps(body).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def send_file(self, p: Path) -> None:
        if not p.exists():
            return self.send(404, {"detail": "not ready"})
        self.send_response(200)
        self.send_header("Content-Type", "video/mp4")
        self.send_header("Content-Length", str(p.stat().st_size))
        self.end_headers()
        with open(p, "rb") as f:
            shutil.copyfileobj(f, self.wfile)

    def authed(self) -> bool:
        global last_activity
        if not TOKEN or self.headers.get("Authorization") != f"Bearer {TOKEN}":
            self.send(401, {"detail": "bad token"})
            return False
        last_activity = time.time()
        return True

    def body(self) -> bytes:
        return self.rfile.read(int(self.headers.get("Content-Length") or 0))

    def do_GET(self):
        if not self.authed():
            return
        path = self.path.split("?")[0].rstrip("/")
        if path == "/health":
            return self.send(200, {"ok": True, "comfy": comfy_up(), "models": MODELS_READY.exists(),
                                   "busy": any(j["state"] == "processing" for j in JOBS.values())})
        m = re.match(r"^/jobs/(\w+)(/log|/result|/crops)?$", path)
        if not m or m.group(1) not in JOBS:
            return self.send(404, {"detail": "no such job"})
        job, what = JOBS[m.group(1)], m.group(2)
        d = ROOT / "jobs" / job["id"]
        if what == "/log":
            lp = d / "log.txt"
            txt = lp.read_text(errors="replace") if lp.exists() else (COMFY_LOG.read_text(errors="replace")[-20000:] if COMFY_LOG.exists() else "")
            return self.send(200, {"log": txt})
        if what == "/result":
            return self.send_file(d / "result.mp4")
        if what == "/crops":
            return self.send_file(d / "crops.mp4")
        return self.send(200, {k: v for k, v in job.items() if k != "params"} | {"params": job.get("params")})

    def do_POST(self):
        if not self.authed():
            return
        path = self.path.split("?")[0].rstrip("/")
        if path == "/files":
            q = dict(kv.split("=", 1) for kv in self.path.split("?", 1)[1].split("&")) if "?" in self.path else {}
            name = urllib.request.unquote(q.get("name", ""))
            if not SAFE.match(name):
                return self.send(400, {"detail": "bad name"})
            (COMFY / "input").mkdir(parents=True, exist_ok=True)
            (COMFY / "input" / name).write_bytes(self.body())
            return self.send(200, {"name": name})
        if path == "/jobs":
            try:
                req = json.loads(self.body())
                video, refs, prompt = req["video"], list(req.get("refs") or []), str(req.get("prompt") or "")
            except Exception:
                return self.send(400, {"detail": "expected JSON {video, refs, prompt, params}"})
            for n in [video, *refs]:
                if not SAFE.match(n) or not (COMFY / "input" / n).exists():
                    return self.send(400, {"detail": f"upload {n} first"})
            jid = uuid.uuid4().hex[:12]
            with LOCK:
                JOBS[jid] = {"id": jid, "state": "queued", "stage": "queued", "video": video, "refs": refs, "prompt": prompt,
                             "params": req.get("params") or {}, "error": None}
            return self.send(200, {"id": jid})
        return self.send(404, {"detail": "not found"})

    def log_message(self, *a):
        pass


if __name__ == "__main__":
    threading.Thread(target=worker, daemon=True).start()
    threading.Thread(target=idle_watch, daemon=True).start()
    print("Face refine server on port 8000", flush=True)
    ThreadingHTTPServer(("0.0.0.0", 8000), Handler).serve_forever()
