# Storyframe

A desktop app for taking a scene from prose to approved camera clips: write it, break it into
shots, block the shots in a Blender environment, and file the approved takes by scene. Any AI
agent can help, through a built-in agent panel or the app's local MCP server.

This is **milestone 1**: the app shell, the layout-A workspace in dockable panels, the project
folder on disk, and the Scrivener-style binder and scene editor. The shot list, Blender bridge,
clip approval and AI agent arrive in milestones 2 to 5; their panels are in place and say so.

## Run it

Needs Node.js 22 or newer.

```bash
npm install        # also downloads Electron (about 100 MB)
npm run dev        # opens the app with hot reload
npm test           # unit tests; set STORYFRAME_TEST_BPY_PYTHON to a Python with `pip install bpy` to also test the Blender bridge
npm run typecheck
npm run build      # production build into out/
```

On Windows, `powershell -ExecutionPolicy Bypass -File scripts\desktop-shortcut.ps1` builds the app and puts a Storyframe shortcut with its icon on the desktop. Run it again after pulling a new version.

## What works now

- **Projects:** create a project in any folder, open an existing one, recent projects list.
- **Workspace:** every pane is a dockable panel. Drag tabs to move or stack them, drag edges to
  resize, close what you don't need and bring it back from **Panels**. Presets: Layout A,
  Writing, Shot planning, Blender. **Save layout as…** keeps your own. The arrangement you
  leave is restored when you reopen the project.
- **Blender panel:** a live 3D preview of the scene's set. Drag to orbit, right-drag to pan,
  scroll to dolly, W A S D Q E to fly (Shift for faster), lens slider. Pick a shot, then **Set
  start** and **Set end** to key its camera move, **Play** or scrub it, and **Render in Blender**
  to see the real render from that view. Expand fills the window (Esc collapses), Pop out moves it
  to its own window.
- **Blender:** Storyframe finds Blender (or **Find Blender…** points to it) and runs it in the
  background with `resources/blender/storyframe_bridge.py`, talking over a local socket with a
  random token. Each scene gets `Scenes/<scene>/set.blend`, started from a simple blockout, and
  every shot with a camera becomes a keyed camera named `SF_<shot>` in it. Without Blender the
  preview still works on the same starter set.
- **Takes:** in an open shot, **Render draft** (fast solid shading) or **Render final** (EEVEE)
  renders the camera move to `Scenes/<scene>/Takes/4B_take1.mp4` with live frame progress and
  Cancel. Play it in place, then **Approve** to file it in `Approved/` (the shot is marked
  approved) or **Reject** to move it to `Trash/Rejected takes/`. `takes.json` lists them.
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
      shots.json          shot list (milestone 2)
      references/         reference images
      Approved/           approved clips (milestone 4)
  Research/
  Trash/                  scenes removed from the binder
```

Moving or renaming a scene renames its Markdown file and its Scenes folder to match. Removing a
scene moves its files to `Trash/`; nothing is deleted.

## Code map

| Path | What it is |
| --- | --- |
| `src/main/index.ts` | Electron main process: window, file dialogs, IPC |
| `src/main/project.ts` | Project folder logic: create, load, save, renames, Trash |
| `src/preload/index.ts` | The `window.storyframe` API the interface calls |
| `src/shared/` | Types and binder tree helpers used on both sides |
| `src/renderer/src/` | React interface: workspace, layouts, panels |
| `tests/` | Vitest unit tests |
