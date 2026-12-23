# Video Generating App

A desktop app for taking a scene from prose to approved camera clips: write it, break it into
shots, block the shots in a Blender environment, and file the approved takes by scene. Any AI
agent can help, through a built-in agent panel or the app's local MCP server.

All five milestones are in: the workspace and scene editor, the shot list, the Blender bridge,
rendered takes with approval, and the AI agent.

## Run it

Needs Node.js 22 or newer.

```bash
npm install        # also downloads Electron (about 100 MB)
npm run dev        # opens the app with hot reload
npm test           # unit tests; set STORYFRAME_TEST_BPY_PYTHON to a Python with `pip install bpy` to also test the Blender bridge
npm run typecheck
npm run build      # production build into out/
```

On Windows, `powershell -ExecutionPolicy Bypass -File scripts\desktop-shortcut.ps1` builds the app and puts a Video Generating App shortcut with its icon on the desktop. After that, **Update app** in the top bar (or on the welcome screen) pulls the newest version of the branch, rebuilds and restarts Video Generating App for you.

## What works now

- **Projects:** create a project in any folder, open an existing one, recent projects list.
- **Workspace:** every pane is a dockable panel. Drag tabs to move or stack them, drag edges to
  resize, close what you don't need and bring it back from **Panels**. **⇤** on a panel's tab
  bar folds it into a rail on the left edge; click its name there to open it again where it was.
  **Panels → Reset layout** puts everything back. Presets: Layout A, Writing, Shot planning,
  Blender. **Save layout as…** keeps your own. The arrangement you leave, folded panels
  included, is restored when you reopen the project.
- **Blender panel:** a live 3D preview of the scene's set. Drag to orbit, right-drag to pan,
  scroll to dolly, W A S D Q E to fly (Shift for faster), lens slider. Pick a shot, then **Set
  start** and **Set end** to key its camera move, **Play** or scrub it, and **Render in Blender**
  to see the real render from that view. Expand fills the window (Esc collapses), Pop out moves it
  to its own window.
- **Camera control:** two pads on the preview, hold a button to keep going. **Look** turns the
  camera where it stands (pan and tilt; keys: the arrow keys). **Move** moves it (W S forward and
  back, A D left and right, E Q up and down; Shift is faster). Two speed sliders, each 0.1× to 10×:
  **Look** (keys , and .) for turning and **Move** (keys [ and ]) for moving, and **Length** beside Play sets how long
  a keyed or recorded move takes (a recorded move is replayed faster or slower to fit). Mouse: drag to orbit, right-drag to
  pan, scroll to zoom. The **Manual / Auto** switch says who drives the shot cameras: in Manual
  you set them (Set start / Set end, or **● Record move**: a 3-2-1 countdown, then every move you
  make is recorded until Space or Stop; Esc discards). With no shot picked these make a new shot.
  In Auto the agent sets them, its camera changes apply at once, and **Agent: frame 4A** asks it
  to frame the selected shot (or every shot).
- **Phone camera (📱 Phone):** your phone becomes a handheld virtual camera. Video Generating App serves a
  small page over your Wi-Fi (HTTPS on port 47322, with a certificate it makes itself, and a secret
  link in a QR code). Scan it, accept the "not private" warning once, tap **Start motion**: turning
  the phone turns the camera, the stick moves it (at the Move speed) and Up/Down change height.
  **Record move** and **Stop** on the phone use the same 3-2-1 countdown, which the phone shows
  and buzzes. On Android Chrome with ARCore, **Track position too (AR)** also follows the phone as
  you walk. On iPhone, Safari asks once to allow motion. Windows may ask to let Video Generating App on
  private networks; allow it, or the phone cannot reach the page.
- **Export shot:** renders one shot into its own folder, `Scenes/<scene>/Shots/4A/`, ready for an
  AI video generator: `animation.mp4` (the Blender move), `first_frame.png`, `last_frame.png`
  (optional, "Last frame too") and `shot.json` (description, lens, move, length, camera keys,
  script line). **Quick** (the default) renders the move in plain grey shading, several times
  faster and fine on a computer without a graphics card; **Full** renders it lit. The video is
  written with its index at the front, so video generators can read its length. Agents can do
  it too with the `export_shot` and `list_shot_exports` tools.
- **Blender:** Video Generating App finds Blender (or **Find Blender…** points to it) and runs it in the
  background with `resources/blender/storyframe_bridge.py`, talking over a local socket with a
  random token. Each scene gets `Scenes/<scene>/set.blend`, started from a simple blockout, and
  every shot with a camera becomes a keyed camera named `SF_<shot>` in it. Without Blender the
  preview still works on the same starter set.
- **Prompts made for each video model:** in an open shot's AI video section, **Write prompt for Wan 3.0**
  (or whichever model is picked) has the agent write the prompt the way that model likes, from the
  shot, its scene and its photos. With a prompt already there it becomes **Rewrite for …** and keeps
  what you asked for; **Undo** brings the old one back. Change the model and the app says when the
  prompt was written for a different one. **Quick draft** fills in a simple version without the agent,
  and **What Wan 3.0 likes** shows the tips, which are reviewed with each app update.
- **Takes:** in an open shot, **Render draft** (fast solid shading) or **Render final** (EEVEE)
  renders the camera move to `Scenes/<scene>/Takes/4B_take1.mp4` with live frame progress and
  Cancel. Play it in place, then **Approve** to file it in `Approved/` (the shot is marked
  approved) or **Reject** to move it to `Trash/Rejected takes/`. `takes.json` lists them.
- **Agent panel:** chat with a built-in agent. By default it is **Claude through your own
  Claude sign-in**: Video Generating App runs the Claude Code program on this computer (`claude -p`) with
  your claude.ai plan, so no API key is needed; **Sign in** in Settings opens Claude's sign-in if
  you aren't. Claude Code's own tools are switched off for these runs, so Claude can only use
  Video Generating App's tools, reached through the local MCP server with a token made for each run.
  Other providers ask for an API key: Anthropic API, OpenAI, Google (Gemini) or any
  OpenAI-compatible local server (Ollama, LM Studio). Keys are encrypted with the system
  keychain and never reach the window.
  The agent reads the scene, proposes shots, frames shot cameras, builds Blender sets, looks at
  reference pictures and renders previews to check its work. Changes it wants to make land in
  **Suggestions** with Accept / Reject; script and shot-list changes always ask, camera and set
  changes can be applied at once if you tick the setting. **Activity** lists every tool call.
- **Outside agents (MCP):** the app runs a Model Context Protocol server at
  `http://127.0.0.1:47321/mcp` with a bearer token (Agent → Settings shows it, with ready-made
  snippets). Claude Code, Claude Desktop, Cursor, Gemini CLI, Codex or any MCP client gets the
  same tools and the same Suggestions flow, for example:
  `claude mcp add --transport http storyframe http://127.0.0.1:47321/mcp --header "Authorization: Bearer <token>"`.
  It listens on this computer only, and refuses browser pages and wrong tokens.
- **References panel:** import pictures (button or drag and drop) into the scene's
  `references/` folder, view them with zoom and pan, lay one over the 3D preview to match the
  framing, and **Generate environment** to have the agent build a Blender blockout from it.
  **Send to 4A** adds the picture to the open shot; its menu makes it the first frame, last frame or reference 1, 2…
- **Binder:** folders and scenes, add, rename (double-click), reorder, delete to Trash, open a
  scene's folder. Scenes are numbered in reading order; word count per scene.
- **Editor:** rich-text scene editor saved as Markdown, title and one-line synopsis, autosave,
  scene and draft word counts.

## Project folder

```
Night Shift/
  project.json            binder order, saved layouts
  Draft/
    04 Rooftop.md         scene text (Markdown)
  Scenes/
    04 Rooftop/
      shots.json          shot list
      set.blend           the scene's Blender set
      references/         reference pictures
      Takes/              rendered takes waiting for review
      Shots/4A/           exported shot: animation.mp4, first_frame.png, last_frame.png, shot.json
      Approved/           approved clips
      takes.json          take list
  Research/
  Trash/                  scenes removed from the binder
```

Moving or renaming a scene renames its Markdown file and its Scenes folder to match. Removing a
scene moves its files to `Trash/`; nothing is deleted.

## Code map

| Path | What it is |
| --- | --- |
| `src/main/index.ts` | Electron main process: window, file dialogs, IPC |
| `src/main/project.ts` | Project folder logic: create, load, save, renames, Trash, takes |
| `src/main/blender.ts` | Finds and runs Blender, talks to the bridge script |
| `src/main/phone.ts`, `resources/phone/` | Phone camera: the HTTPS page, its link and QR code |
| `src/main/agent/` | Agent tools, model providers, MCP server, suggestions (`hub.ts`) |
| `resources/blender/storyframe_bridge.py` | Runs inside Blender: sets, cameras, renders |
| `src/preload/index.ts` | The `window.storyframe` API the interface calls |
| `src/shared/` | Types and binder tree helpers used on both sides |
| `src/renderer/src/` | React interface: workspace, layouts, panels |
| `tests/` | Vitest unit tests |

Guides for AI agents: [AGENTS.md](AGENTS.md) (working on the code) and [docs/AGENT_TOOLS.md](docs/AGENT_TOOLS.md) (using the app through MCP).
