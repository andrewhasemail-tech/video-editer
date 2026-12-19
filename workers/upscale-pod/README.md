# Upscale4K GPU worker (RunPod pod)

The server that **Upscale4K.exe** and Storyframe's **Upscale to 4K** button send clips to. It
upscales to 4K (or 1440p or 1080p) with **SeedVR2** (live action) or **Real-ESRGAN** (anime, or as
a fast option), keeps the frame rate and sound, and returns HEVC, H.264 or ProRes. The HTTP API is
described at the top of `server.py`; it is the one Upscale4K.exe's client expects.

It runs on a **pod**, not Serverless, because Upscale4K.exe starts and stops a pod through RunPod's
API and talks to it at `https://<pod id>-8000.proxy.runpod.net`. A stopped pod costs only its disk.

## Story Creator rents its own pod

Story Creator's **Upscale to 4K** needs no setup beyond a RunPod key with pod access in Video
settings (All, or Restricted with Pods read/write). Each time, it rents a fresh `upscale4k-auto`
pod on the first free 48 GB GPU (L40S, RTX 6000 Ada, L40, A6000, A40), with a one-off password,
and deletes it five minutes after the last upscale. The pod also deletes itself after 20 idle
minutes, and RunPod stops it after 4 hours whatever happens. The first upscale of a session waits
for the setup below (about 5 to 10 minutes) because nothing is kept between sessions: a stopped
pod can only restart on its own machine, whose GPU is often taken.

## A fixed pod for Upscale4K.exe

## Set up on runpod.io

1. **Pods → Deploy**, a 48 GB GPU (L40S is fastest for the price; A40 or RTX A6000 are cheaper).
2. **Template:** custom, image `python:3.12-slim-bookworm`.
   - Container disk 20 GB. Volume disk 40 GB mounted at `/workspace` (Python packages and models
     live there, so later starts are quick).
   - Expose HTTP port `8000`.
   - Start command:
     ```
     bash -c "python3 -c \"import urllib.request as u; open('/start.sh','wb').write(u.urlopen('https://raw.githubusercontent.com/andrewhasemail-tech/video-editer/main/workers/upscale-pod/start.sh').read())\" && bash /start.sh"
     ```
   - Environment variables:
     - `UPSCALE4K_TOKEN`: a long random password. Upscale4K.exe calls it the server password.
     - `UPSCALE4K_BRANCH`: `main` (or the branch to run).
3. The first start installs PyTorch and SeedVR2 and downloads the models (about 10 minutes). Later
   starts take a minute or two.
4. In Upscale4K's settings choose **RunPod**, paste a RunPod API key (needs pod read and write), the
   pod's ID and the server password.

## Settings (environment variables)

| Name | Default | What it does |
| --- | --- | --- |
| `UPSCALE4K_TOKEN` | (required) | Bearer token every request must carry |
| `UPSCALE4K_IDLE_STOP_MINUTES` | 30 | The pod stops itself after this long with nothing to do (0 = never) |
| `UPSCALE4K_IDLE_ACTION` | `stop` | `terminate` deletes the pod instead of stopping it (Story Creator's rented pods) |
| `UPSCALE4K_KEEP_HOURS` | 24 | Finished jobs nobody collected are deleted after this |
| `SEEDVR2_MODEL` | `seedvr2_ema_7b_fp16.safetensors` | Or `seedvr2_ema_3b_fp16.safetensors`: faster, but it redraws small faces in motion |
| `UPSCALE4K_FIDELITY` | 0.25 | Share of the plain enlargement of the original mixed into the AI result (0 to 1). Higher keeps faces and shapes truer to the source; lower keeps more invented detail |
| `UPSCALE4K_DEMESH` | 1 | Removes the fine regular mesh some generators lay over plants and ground before upscaling, in the frames where it is found (`demesh.py`). 0 turns it off; `demesh=0` or `1` on a job overrides it |
| `UPSCALE4K_REBUILD` | 0 | 1 redraws detail everywhere: SeedVR2 gets a half-size input, which it treats as blurry and rebuilds with real texture (leaves, bark, ground), and none of the original is mixed back in. Faces under about 100 px cannot take that, so a window round each is upscaled the faithful way and blended over. `rebuild=1` on a job does the same |
| `UPSCALE4K_FACES` | 0 | 1 rebuilds small faces from tracked close-ups (`faces.py`). Off: in the 1I_take1 trial it made faces worse than the whole-frame pass |
| `SEEDVR2_BATCH` | 9 | Frames SeedVR2 looks at together (4n+1). On running out of GPU memory a job retries with batch 5, then with part of the model in system RAM |
| `SEEDVR2_CHUNK` | 0 | Frames per chunk for long clips (0 = whole clip at once); needs RAM for the clip at 4K |
| `SEEDVR2_EXTRA` | | Extra `inference_cli.py` arguments |
| `ESRGAN_TILE` | 512 | Tile size for Real-ESRGAN |
| `UPSCALE4K_BRANCH` | `main` | Branch of this repo that the pod runs |

## Testing without a GPU

`pip install -r requirements.txt`, then
`UPSCALE4K_ROOT=/tmp/u UPSCALE4K_TOKEN=test PORT=8000 python server.py`. Real-ESRGAN runs on the
CPU (slowly); SeedVR2 needs an NVIDIA GPU.

## Trying a branch on a GPU

`scripts/upscale-trial.cjs` rents a pod running any branch of this worker, upscales one clip once
per variant (jobs take optional `fidelity`, `faces` and `model`), saves each result and log, and
deletes the pod. Run it with Story Creator's own Electron so it can read the saved RunPod key:

```
node_modules\electron\dist\electron.exe scripts\upscale-trial.cjs --src <clip.mp4> --out <folder> --branch <branch> --variant a:faces=0 --variant b:fidelity=0
```

## Frame pictures (detail from the shot's own photos)

AI video is usually made from a first and often a last frame picture that is far sharper than the
clip. Send them and the worker takes fine detail from them instead of inventing it:

1. `POST /refs` with the image file as the body returns `{"id"}`. Do it once per picture.
2. Post the job with `ref_first=<id>` and/or `ref_last=<id>`.

(For tests, a `.mkv` clip with attached pictures named `ref_first.*` and `ref_last.*` works too.)

`anchor.py` finds where each picture sits in its frame (generators crop and scale), follows the
motion through the clip, and puts the picture's detail wherever it still matches. A picture that is
not a frame of the clip is detected and left out. Job options: `photo_detail` (0 to 1, how much),
`photo_sigma` (how fine, 5 px at 3840 wide by default), `steady` (0 to 0.95, carries the upscaler's
own detail along the motion where no picture reaches; 0.75 when pictures are sent).

Generators also smear the ground round a fast mover (a soft halo round a runner's head), and that
smear matches no picture, so the step above leaves it soft. Where the background holds still enough
for one camera model to place the picture (a locked or gently moving camera, checked per frame),
`anchor.py` fills the area round each person from the picture itself: `person_yolov8m-seg.pt` finds
the people, a small figure in the picture is covered over first, and anything in the person's own
colours that differs from the picture's background (hair in motion) is left alone. Without the
outline model, or when the camera moves too freely, nothing is filled. The fill fades out as a
person grows (whole under 2% of the frame, off from 5%): a large figure has no halo. The detail
of a picture with nobody in it is also kept off every person and a thin rim round them, so a fern
never prints on an arm; a picture that shows the people (the shot's own frame) still sharpens them. The log says which.

## People are never blurrier than the source

SeedVR2 reads a fast-moving person's motion as blur and smooths their face and hair, most of all
in rebuild mode, and leaves a soft halo round them. `NoAddedBlur` in `upscale.py` finds each person
(`person_yolov8m-seg.pt`) and, on and just round them, puts the plain enlargement of the source back
wherever the upscaled frame holds less detail than the source frame did. `guard=0` on a job, or
`UPSCALE4K_GUARD=0`, turns it off.
