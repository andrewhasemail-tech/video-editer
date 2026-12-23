# Video Generating App: guide for AI agents

Video Generating App (called Storyframe in the code) is a desktop app for film pre-production. Its
visible name is Video Generating App (it was Story Creator until December 2026); the package name, `window.storyframe`, the `storyframe` userData
folder (settings and encrypted keys) and the Windows app id keep the old name so nothing is lost. Its flow is: write a scene, plan its shots,
block the cameras in a 3D set (three.js preview mirrored to Blender), then export each shot as a
folder an AI video generator can load.

This file is for two kinds of agent:

- **Part A** is for agents that change this codebase.
- **Part B** is for agents that use the running app through its MCP tools. It lives in
  [docs/AGENT_TOOLS.md](docs/AGENT_TOOLS.md), ready to paste into another agent's instructions.

---

## Part A: working on the code

### Stack

- Electron 45, React 19, TypeScript, built by electron-vite 6. The main process bundles to CJS
  and its dependencies stay external (`node_modules`).
- dockview-react is the panel layout, TipTap 3 the scene editor (it saves Markdown), and three.js
  0.187 the 3D preview.
- Blender (tested on 4.5 LTS and 5.x) runs headless behind a small Python bridge.
- Tests use Vitest. CI (`.github/workflows/ci.yml`) runs `npm ci`, typecheck, test and build on
  Ubuntu with `ELECTRON_SKIP_BINARY_DOWNLOAD=1`.

### Commands

```
npm install          # postinstall downloads the Electron binary (skip with ELECTRON_SKIP_BINARY_DOWNLOAD=1)
npm run dev          # app with hot reload
npm run build        # bundles into out/
npm start            # runs the built app
npm run typecheck    # node + web tsconfigs
npm test             # vitest
powershell -ExecutionPolicy Bypass -File scripts\desktop-shortcut.ps1   # Windows desktop shortcut
```

Expected test results are 162 passed and 2 skipped on Linux, and 161 passed and 3 skipped on
Windows, where the fake-claude script test is skipped.

The Blender tests run only when `STORYFRAME_TEST_BPY_PYTHON` points at a Python that has the
`bpy` pip package (for example `pip install bpy` in a Python 3.11 venv). Set
`STORYFRAME_TEST_RENDER_ENGINE=CYCLES` on machines without a GPU, where EEVEE cannot render. With
those two variables set, the app also uses that Python as "Blender", which is how end-to-end runs
work on a headless Linux box. Under `xvfb-run`, add `--use-angle=swiftshader
--enable-unsafe-swiftshader` so WebGL works.

### Code map

| Path | What it is |
| --- | --- |
| `src/main/index.ts` | Main process: window, `app://` and `media://` protocols, every IPC handler, renders and shot export |
| `src/main/project.ts` | The project folder: create, load, save, renames, Trash, takes. Atomic writes |
| `src/main/blender.ts` | Finds Blender, starts the bridge, sends requests over TCP |
| `resources/blender/storyframe_bridge.py` | Runs inside Blender: `ping`, `open_set`, `export_glb`, `sync_cameras`, `render_frame`, `render_take`, `build_set`, `run_python` (an agent's own script; reloads the set if it fails) |
| `src/main/agent/tools.ts` | The agent's tools (`TOOL_DEFS`) and what they do. One list serves the built-in agent and MCP |
| `src/main/agent/hub.ts` | Agent chat, providers, suggestions (proposals), settings, keys. Every tool call is logged to `userData/agent-log.jsonl` |
| `src/main/agent/mcp.ts` | MCP server on `127.0.0.1:47321/mcp`, bearer token, plus a one-off token per built-in run |
| `src/main/agent/claudecode.ts` | Runs the user's own `claude` CLI (their claude.ai sign-in, no API key) |
| `src/main/agent/llm.ts` | Anthropic, OpenAI, Google and local (OpenAI-compatible) API providers |
| `src/main/polyhaven.ts` | Poly Haven's free models for agent-built sets: search, and glTF downloads cached in `userData/polyhaven` |
| `src/main/photos.ts`, `panels/Photos.tsx` | Photos panel: the location bible and a folder per character, each with pictures and `notes.md` |
| `src/shared/promptGuides.ts` | **Prompt guides**: how each generator likes to be prompted (Seedance 2.0 and 2.5 have their own). **Write prompt for …** / **Rewrite for …** in a shot's AI video section sends the guide's rules, the shot, its scene text, notes and up to 6 of its photos to the agent provider picked in the Agent panel (`VideoService.writePrompt`, `AgentHub.ask`: one answer, no tools, outside the chat). **Quick draft** (`quickDraft`) fills the same shape in without an agent. The shot keeps `promptFor` (guide and its `updated` date), so the section can say when a prompt was written for another generator or an older guide (`promptMismatch`) |
| `src/main/video/`, `src/shared/video.ts`, `panels/ShotVideo.tsx` | AI video per shot: prompt, model (Seedance 2.0/2.5 on fal.ai, Wan 3.0 on fal.ai (`alibaba/wan-3.0/reference-to-video`, guide as reference video, up to 10 photos, 480p/720p/1080p in Video settings, 1080p by default since clips go on to Topaz Starlight for 4K), or on aivideoapi.ai with the files stored on fal.ai because aivideoapi only takes URLs; or LTX 2.5 on the user's RunPod endpoint), photo picks, and the Generate button. The Quick export render is the guide video; the clip is filed as a take. As soon as a service takes the job, it is written down in `Generated/Unfinished` (`onQueued`, `PendingJob`) until the clip is in, so a clip still being made when the app closes is picked up when the project is opened again (`VideoService.resume`). `ask` in `services.ts` does all the status checks: lost connections and busy servers are retried and never cancel a job; a new service must use it too, and call `onQueued`. `ClipStillThere` marks errors where the note stays for next time. Keys live encrypted under `video` in settings.json |
| `src/shared/fal.ts`, `src/main/video/falCatalog.ts`, `panels/FalPicker.tsx`, `panels/FalSettings.tsx` | **Every video generator on fal.ai** (`videoModel: 'fal'`, `falModel` the endpoint, `falSettings` its settings by endpoint). The list and each generator's settings are read from fal.ai as the app runs (`fal.ai/api/models`, which fal does not document, and each endpoint's public OpenAPI description), kept in `userData/fal-models.json`, with `resources/fal-models.json` as the copy for when fal.ai can't be reached. `parseFalSpec` turns the description into fields the form draws; `falRoles` finds which of them take the prompt, first and last frame, reference photos, characters (Kling's elements), camera guide, length, sound and scenes; `falPhotos` says where each photo goes; `falInput` builds the request. There is no code per generator: when one is read wrongly, fix the rule, not the model. Settings start from the shot's length, 16:9 and no sound, then `falDefaults` in settings.json ("Keep for every shot"), then the shot's own. Seedance and Wan as set up by the app get the same settings form (`extra`). Files picked for a setting are copied into `<Project>/Media`. The price in the settings is fal's own text |
| `src/renderer/src/FalBalance.tsx`, `src/shared/falPrice.ts`, `VideoService.balance` and `cost` | **fal.ai balance and clip cost.** The balance is at the far right of the top bar, read from fal's Platform API (`GET api.fal.ai/v1/account/billing?expand=credits`) with a separate billing key (`falBillingKey`, encrypted like the others, never used to make clips; without it the generating key is tried, which works only for keys that may read billing). It is read again after a clip, an upscale or a key change (`falBalanceStale`), every 5 minutes and on focus. The cost beside Generate comes from fal's request pricing (`POST …/models/pricing/estimate` with `items` and `expand=account_pricing`, free, any key): main sends the request it would make, with made-up file addresses. When fal has no price for it, `falTextPrice` reads fal's published words, and gives null rather than guess. fal can't measure the guide video before it is rendered, so when its figure looks like it left the guide out the cost is a range. LTX and aivideoapi.ai use `estimateCost` |
| `workers/ltx-runpod/` | The LTX 2.5 RunPod Serverless worker (Dockerfile, `handler.py`, setup README) |
| `src/main/upscale.ts`, `panels/TakeUpscale.tsx` | **Upscale to 4K** on each take, saved as `<take>_4k.mp4` beside it (moved along on approve and reject). The default engine is **Topaz on fal.ai** (`fal-ai/topaz/upscale/video`, fal.ai key from Video settings): the take goes to fal's storage, `upscale_factor` is worked out from the MP4's track size to fit 3840×2160 (`topazFactor`, 1 to 4), and the model is picked in the take's upscale Settings (`TOPAZ_MODELS`, default Starlight Precise 2.5, which rebuilds detail and won the test against Proteus; Proteus only sharpens, and is steadier on close faces). Starlight takes several minutes per clip (about 6 for 4 s). The copy is asked for in H.264 (`H264_output`), because 4K H.265 often won't play without a graphics card. It costs about $0.08 per second of 4K output (Gaia 2 half, 60 fps double) and rents no GPU. The engines SeedVR2 and Real-ESRGAN send the take to an Upscale4K server on RunPod instead. With a RunPod key that has pod access (Video settings), each press first locates a running `upscale4k-auto` pod, or rents a new one through `api.runpod.io/v2/pods` on the first free 48 GB GPU (L40S, RTX 6000 Ada, L40, A6000, A40) with a one-off password; the pod downloads `workers/upscale-pod/start.sh` from this branch and sets itself up (5 to 10 minutes). Video Generating App deletes the pod 5 minutes after the last upscale; the pod also deletes itself after 20 idle minutes, and `stopAt` stops it after 4 hours. Without a key, pod id and password come from settings `upscale`, or else from the Upscale4K tray app's `%APPDATA%\Upscale4K\settings.json`, and that fixed pod is started and stopped instead |
| `src/main/faceRefine.ts`, `workers/face-refine-pod/` | **Fix faces** (a tick box in a take's 4K upscale Settings, off by default, needs the RunPod key): after the upscale, the 4K copy goes to a `facerefine-auto` pod rented for it (48 GB GPU, 120 GB disk, about 56 GB of models, ready in 3 to 5 minutes, deleted when the fix is done; it also deletes itself after 20 idle minutes and `stopAt` stops it after 3 hours). If the fix fails, the plain 4K copy is still saved. The worker runs headless ComfyUI with ComfyUI-H3-FaceRefine and MiniMax H3. For a clip wider than 1920 px, `window.py` finds the stretch where the subject's face is small (under 130 px at 3840 wide) and cuts a 1280×720 (or 1920×1080) window round it, the fix runs on that window with its sizes scaled to the clip, and `composite.py` puts the window back with a soft rim. `pick.py` finds the subject (the biggest face on a body anywhere in the clip), `graph.py` builds the job, `fade.py` hands larger faces back to the source (42 px and taller at 1280 wide) and decides frames with no face found (under 14 px: too small to detect, kept fixed; larger: turned away, left alone). The face is copied from a still of the clip's own clearest view (face of 100 px or more) and then from the shot's character photos (first frame, ticked photos). H3's licence excludes the US, EU, UK and South Korea |
| `workers/upscale-pod/` | The 4K upscale server (SeedVR2 and Real-ESRGAN) for a RunPod pod, used by Upscale4K.exe: `server.py` (HTTP jobs API), `upscale.py`, `start.sh`, setup README. `demesh.py` removes the fine mesh some generators leave. `anchor.py` takes fine detail from the shot's own first and last frame pictures: Video Generating App sends them ahead of the take (`POST /refs`, then `ref_first`/`ref_last` on the job); the worker finds where each picture sits in its frame, follows the motion through the clip (optical flow at source size) and puts the picture's detail wherever it still matches, so that detail is real and does not shimmer. Where no picture reaches, `Steadier` in `upscale.py` carries the upscaler's own detail along the motion. `scripts/upscale-trial.cjs` and `scripts/overnight-runner.cjs` run test jobs on a rented pod |
| `src/main/updater.ts`, `src/renderer/src/UpdateButton.tsx` | **Update app** (top bar and welcome screen): the desktop shortcut runs the code folder itself, so the update fetches the branch it follows, fast-forwards (`git merge --ff-only`, which refuses rather than overwrite local edits), runs `npm install` if package.json or the lock file changed, `npm run build`, then relaunches. In `npm run dev` it skips the build. On start, `src/main/shortcut.ts` renames a desktop shortcut that still has an old app name |
| `src/main/phone.ts`, `resources/phone/index.html` | Phone camera: HTTPS page on port 47322, QR code, WebSocket |
| `src/preload/index.ts` | `window.storyframe`, the only bridge from the interface to main. Types are in `src/shared/types.ts` |
| `src/shared/` | Pure code used on both sides: binder tree, shots, camera keys, agent types |
| `src/renderer/src/` | React interface. `Workspace.tsx` handles layout, the Panels menu and the left rail of folded panels (`collapse.ts`), `layouts.ts` the presets, and `panels/` each panel |
| `src/renderer/src/preview/stage.ts` | The three.js preview: fly and orbit controls, Look and Move speeds, playback, phone input |
| `tests/` | Unit tests, plus Blender bridge tests that need bpy |

### Conventions

- **Style:** Prettier with `--print-width 160 --no-semi --single-quote --trailing-comma none`.
  Some older files are not fully formatted, so format only the files you touch.
- **Interface text** is plain, short and in sentence case, written for a filmmaker, not a
  developer. Every button and setting has a `title` that says what it does; `tooltip.ts` shows
  titles as hover bubbles.
- **The renderer never touches the disk or the network.** Add an IPC handler in `index.ts`, then
  expose it in `preload/index.ts` and type it in `shared/types.ts`.
- **Camera coordinates** are Blender's everywhere they are stored: metres, Z up. The preview
  converts at its edge with `toThree([x, y, z]) = [x, z, -y]`.
- **Secrets:** API keys are stored only encrypted (Electron `safeStorage`) in main and never sent
  to the renderer. The Claude Code runner strips `CLAUDE*`/`ANTHROPIC*` environment variables and
  never uses an API key. Do not log tokens.
- **Agents' changes apply at once.** Tools that change the project create a *proposal* that is
  applied straight away (no approval step) and shown as a card in the Agent chat (`ChatPart`
  `change`). Sets are built in main; other changes go through the window (`store.tsx`) so the open
  editor and shot list change in place, and main applies them itself if the window does not.
  `run_blender_python` runs only when the user has turned on "Let the agent write Blender
  scripts" (off by default: scripts can do anything the user can).
- **Adding an agent tool:** add it to `TOOL_DEFS` in `tools.ts` with a clear description and JSON
  schema, implement it in the same file, and add a test in `tests/agent.test.ts`. MCP and the
  built-in agent both get it automatically.
- **Generators on fal.ai need no code:** they appear in the drop-down by themselves. They share the `general` prompt
  guide until they get their own: add the guide as below and its endpoint to `falGuideId`. Run
  `node scripts/update-fal-models.mjs` with an app update to refresh the shipped list.
- **Adding a video generator that is not on fal.ai, or that needs its own set-up:** add it to `VIDEO_MODELS` and fill in its row of `VIDEO_MODEL_INFO`
  (`src/shared/video.ts`): how many photos it takes (`maxImages`, first and last frames included),
  whether it takes a list of reference photos (`references`) and whether it can open and end a clip
  on set pictures (`frames`). Check these against the service's own docs. The photo menus, the
  counts and the "not sent" marks in the shot list, and `shotPhotos` follow that row; do not test
  for the model's name there. Give it its own prompt guide in `src/shared/promptGuides.ts`, written from its maker's own prompting advice and never copied from another model: an id in `PROMPT_GUIDE_IDS`, its entry in `PROMPT_GUIDES`, its line in `promptGuideId` and its shape in `quickDraft` (typecheck fails until all are there), and whether it makes sound in `writePrompt`. A new version of a model that is already here gets a new guide id if it wants different prompts; removing the old guide is fine, since prompts written by it are still offered a rewrite. Then add its price to `estimateCost`, its photo naming to `composePrompt`,
  its request to `src/main/video/` (`services.ts`, `generate.ts`), its key check and help text to
  `ShotVideo.tsx`, and tests to `tests/video.test.ts`.
- **Prompt guide review (part of every app update):** before pushing to the branch the app updates from,
  check each guide in `src/shared/promptGuides.ts` against its `sources`, and search for a newer model version
  or official prompting advice. Also look for new video generators worth adding: name them to the owner with what they
  do better and cost, and add one only when the owner says so. Change `rules`, `tips` and `quickDraft` where the advice has changed, and prefer
  what the model's maker says, and what this project's own test clips showed, over blog posts. Then set `reviewed`
  to the day you checked. Set `updated` and `whatChanged` only when the rules really changed: that is what makes the
  app offer to rewrite prompts written by the old guide. A guide already reviewed that day needs no second check.
  Say in the pull request what the review found, even if it was nothing.
- **Blender bridge:** each request is one line of JSON over TCP and carries a token. Saving a
  `.blend` never leaves `.blend1` backups. Call `use_png(scene)` before writing a PNG (Blender 5
  needs `media_type` set first). Recorded camera paths are keyed with LINEAR interpolation.
- **Commits** go on a branch and through a pull request. Only the repo owner merges.

### Project folder on disk

```
<Project>/
  project.json            binder tree, scene numbers, saved layouts, active layout
  Draft/NN Title.md       scene text (Markdown)
  Scenes/NN Title/
    shots.json            { format: 1, shots: Shot[] } (see src/shared/shots.ts)
    set.blend             the Blender set and one camera per shot (named by label, e.g. 4A)
    references/           reference pictures
    Takes/                rendered takes waiting for review
    Approved/             approved clips
    Shots/<label>/        exported shot (see "Shot export" below)
  Photos/
    Locations/<name>/     the location bible: pictures and notes.md per location
    Characters/<name>/    reference pictures and notes.md per character
  Media/                  sounds, videos and pictures picked for a generator's settings
  Generated/              every AI video clip as it came back (<time> <label> <model>.mp4) with a .json of
                          its prompt, photos, model, seed and job id; kept even when its take is rejected
    Unfinished/           clips a service is still making (never holds a key); emptied as they come in
  Trash/                  deleted items, never hard-deleted
```

A shot (`src/shared/shots.ts`) has `id`, `description`, `type`, `lens` (mm), `move`, `length`
(seconds), `status` (`draft`, `review` or `approved`), and optional `notes`, `quote` and
`camera`, plus `prompt`, `promptFor` (`{ guide, updated }`, the prompt guide it was written by; missing when typed by hand), `videoModel` (`seedance`, `wan`, `ltx` or `fal`, with `falModel` and `falSettings`) and `refPhotos` (paths under `Photos/`
such as `Characters/Mia/front.jpg`, or `References/<file>` for the scene's own reference pictures) for AI
video. Seedance (9) and Wan 3.0 (10) get the ticked photos; LTX starts the clip from photo 1. Wan's prompt names the files Video 1 and Image 1… instead of @Video1 and @Image1…, and it is treated like Seedance for frames, guides and no-camera shots. Optional `firstFrame` and `lastFrame` (same path form) pin the clip's opening and closing pictures: LTX gets them as keyframes on the first and last frame, Seedance as @Image1 and the last @Image with a line saying so. Every photo of a shot has one place, picked in the same menu (`PhotoPlaceMenu.tsx`) in the References panel, the Photos panel and the shot's AI video section: First frame, Last frame (both optional) or Reference 1, 2… for as many photos as are picked. `placePhoto` in `shared/video.ts` does the moving; reference n is the nth of `refPhotos`, leaving out the frames, and the Image number sent counts the first frame too. LTX shots can also set `guideFollow` (`layout`, the default, `loose`, `camera`, `figure` or `none`): how strongly the grey guide's shapes steer the clip (control strength 1, 0.6 or 0.35). `figure` sends only the walking figure's skeleton, on black (strength 0.75). The AI video section's "Send the Blender camera move" box sets `guideOff` when unticked; then neither model gets the guide (`withoutGuide`). A Seedance shot with no camera also goes without a guide video (photos and prompt only, `@Video1` line dropped, billed for the clip alone). `none` sends no guide at all (no camera needed): the worker runs LTX's DistilledPipeline from the first frame and prompt. Video settings has an LTX size, 720p (made at 1280×768), 1080p (made at 1920×1152, about 2.5 times the GPU time) or 1440p (made at 2560×1536, about 6 times); the first and last frames go at 1.25 times the output width (`ltxFrameSide`), not shrunk to 1280 px like Seedance's photos; the worker scales to 16:9 and caps the bitrate so the base64 result stays under RunPod's ~20 MB response limit. At full strength LTX builds real objects wherever the blockout has shapes. Optional `walker` (`{ from, to, height }`, Blender metres; `src/shared/walker.ts`) is a walking stand-in placed in the 3D preview (Figure: Add here, End here, height): it walks in a straight line from `from` to `to` over the shot. For LTX, main projects its 18 OpenPose points through the shot camera every 1/24 s and sends them as `pose`; the worker draws the OpenPose skeleton (thick limbs, since union control reads the guide at half size) over the guide's Canny edges, or alone with `pose_only`. The figure is not put in the .blend. The Viewport shows how tall it gets at its smallest in a 1080p frame, and the AI video section warns (`figureSizeWarning`) when that is under `MIN_FIGURE_PX` (120) at the output height, where AI video loses legs. `missingMoveWarning` flags a shot whose move is not Static or Rack focus but whose camera has no end (the guide then holds still and near ground morphs); the AI video section shows it and the Viewport marks Set end. A shot's camera is `{ start, end?, path? }`. Each key is `{ pos: [x,y,z], target:
[x,y,z], lens }`. `path` is a move recorded by hand, sampled 24 times a second (`PATH_RATE`), at
most 60 seconds long. Shot labels are the scene number plus a letter (4A, 4B…) and come from the
shot's position in the list, not from storage.

### Shot export

The Export shot button, or the `export_shot` tool, writes `Scenes/<scene>/Shots/<label>/`:

- `animation.mp4`: the camera move rendered in Blender at 1280×720, 24 fps. **Quick** (the default) uses Workbench grey
  shading and is fast on any computer; **Full** uses EEVEE, or Cycles on the CPU where EEVEE crashes. The MP4 is
  rewritten "fast start" (`src/main/mp4.ts`, index before the data) so video tools can read its length
- `first_frame.png`
- `last_frame.png`: optional
- `shot.json`:

```json
{
  "format": 1,
  "project": "Omicron Theory",
  "scene": { "number": 4, "title": "Rooftop", "synopsis": "…" },
  "shot": { "label": "4A", "description": "…", "type": "Wide", "lens_mm": 24, "move": "Dolly",
            "length_seconds": 4, "notes": "", "script_line": "…" },
  "camera": { "start": { "pos": [7, -9, 1.7], "target": [0, 0, 1.2], "lens": 24 }, "end": { … } | null,
              "recorded_by_hand": false, "units": "Blender metres, Z up" },
  "video": { "width": 1280, "height": 720, "fps": 24, "aspect": "16:9", "quality": "final", "engine": "BLENDER_EEVEE_NEXT" },
  "files": { "animation": "animation.mp4", "first_frame": "first_frame.png", "last_frame": "last_frame.png" },
  "exported_at": "2026-12-16T08:00:00.000Z"
}
```

### Phone camera

The 📱 Phone button starts `PhoneLink` (`src/main/phone.ts`), an HTTPS server on
`0.0.0.0:47322`. If that port is taken, it uses a random one. Video Generating App makes its own
certificate, which covers the computer's IP addresses and is cached in
`userData/phone-cert.json`. The page lives at `/p/<random token>` and its WebSocket at
`/ws?t=<token>`. Only one phone connects at a time. The phone sends these messages:

- `{type:'orient', q:[x,y,z,w]}`: a three.js camera quaternion, about 30 times a second
- `{type:'xr', pos, q}`: WebXR pose, on Android with ARCore
- `{type:'stick', x, y, z}`: the move stick
- `{type:'look', x, y}`: the look stick (pan, tilt), added to the phone's own turning
- `{type:'speed', look?, move?}`: Look and Move speeds picked on the phone
- `{type:'view', on}`: turns the live view off or on
- `{type:'recenter'}`
- `{type:'record'}`
- `{type:'stop'}`

The app sends back `{type:'state', countdown, recording, shot, scene, look, move, speeds}`, and, while
the view is on, `{type:'frame', jpeg}` about ten times a second (a data URL of the preview, at most
640 px wide; frames are dropped while the phone is still receiving earlier ones). Held sideways, the
page fills the screen with the view and puts the look stick under the left thumb and the move stick
under the right. The Viewport passes the
messages to `stage.phonePose`, `phoneStick` and `phoneRecenter`, and to Record move. HTTPS is
required because phones only allow motion sensors and WebXR on secure pages.

---

## Part B: using Video Generating App through MCP

See [docs/AGENT_TOOLS.md](docs/AGENT_TOOLS.md).
