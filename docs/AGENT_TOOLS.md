# Using Video Generating App as an AI agent (MCP)

Video Generating App is a film pre-production app. A writer drafts scenes, plans each scene's shots, places
the shot cameras in a rough 3D set, and exports every shot as a folder that an AI video
generator can load. You can do most of that through its tools. Paste this file into an agent's
instructions to brief it.

## Connecting

Video Generating App must be running, with a project open. It serves MCP over streamable HTTP on this
computer only:

```
URL:    http://127.0.0.1:47321/mcp
Header: Authorization: Bearer <token>
```

The token, the port and ready-made snippets are in **Agent → Settings → Outside agents (MCP)**.
Examples:

```
# Claude Code
claude mcp add --transport http storyframe http://127.0.0.1:47321/mcp --header "Authorization: Bearer <token>"

# Clients that only speak stdio (Claude Desktop and others)
{ "mcpServers": { "storyframe": { "command": "npx",
  "args": ["-y", "mcp-remote", "http://127.0.0.1:47321/mcp", "--header", "Authorization: Bearer <token>"] } } }
```

## How to work

1. Call `list_scenes`, then `read_scene` for the scene you are working on. Leave out `scene_id`
   to use the scene open in the app.
2. Refer to shots by label: scene number plus a letter (4A, 4B…). Labels follow list order, so
   they change when shots are reordered. Read the scene again before acting on an old label.
3. **Changes apply at once.** `propose_shots`, `set_shot_camera`, `build_environment` and
   `suggest_edit` change the project straight away (there is no approval step) and show as cards
   in the Agent panel's chat. If a change fails, the tool returns an error that says why.
   `run_blender_python` additionally needs the user's "Let the agent write Blender scripts" setting.
4. **Keep things consistent.** `list_photos` shows the location bible and the character folders,
   with the user's notes; look at them with `view_photo` before building a set for a named
   location or framing a named character.
5. Check framing with `render_preview` before or after placing a camera.
6. **Sets from a photo:** `view_reference`, work out the camera the photo was taken from (height
   about 1.6 m, horizon gives the tilt, 24–35 mm for phone photos), then `build_environment` with
   that `camera` and the `reference`. Compare the render with the photo and build again; two or
   three rounds is usually enough. Use `sky` for the sky: never a dome or giant sphere. Keep the
   camera level unless the photo's horizon is far from the middle, and build trees with `tree`.
7. **Real props:** `search_models` finds free Poly Haven models; place them with shape `model`.
   Keep plain shapes for the ground, walls and buildings.
8. **Detailed sets:** when `run_blender_python` is allowed, block out the big masses first, render
   against the photo, then refine in several calls until it matches.

## Tools

| Tool | What it does |
| --- | --- |
| `list_scenes` | Lists the scenes in reading order: ids, numbers, titles, synopses, and which one is open |
| `read_scene` | Returns the scene's title, synopsis, full Markdown text, and its shot list with labels, settings and cameras. A camera recorded by hand shows as `recorded_by_hand: N samples` |
| `propose_shots` | Suggests a shot list. For each shot: `description`, `type`, `lens`, `move`, `length` (seconds), and optionally `quote` (the exact words in the scene it covers) |
| `set_shot_camera` | Places a shot's camera: `start` and, for a move, `end` |
| `run_blender_python` | Runs your own Python in Blender on the set and saves it (bmesh, modifiers, materials, lights; helpers `add_box`, `import_model`, `clear_set`, `set_world`). Only when the user turns on "Let the agent write Blender scripts". A script that raises leaves the set as it was. Give `camera` and `reference` for a render beside the photo |
| `search_models` | Searches Poly Haven's free CC0 models (furniture, props, plants, rocks, vehicles) and returns ids, names and real sizes in metres; `pictures: true` adds previews of the first six |
| `build_environment` | Builds a blockout set in Blender from shapes (`box`, `plane`, `cylinder`, `sphere`, `cone`, `wedge`, `tree` (trunk and lumpy crown, for any tree or bush), `stairs` (steps rising towards +y), `railing` (posts and rail along x, or a handrail climbing towards +y when deeper than 0.3 m), or `model` with a Poly Haven id in `model`, scaled to fit `size` and standing on the box's floor, with `recolor: true` to paint it in `color`; `pos` is the centre, `size` the full width, depth and height, plus `rotation` in degrees and `color` in linear RGB), a sky colour and a sun. It replaces the set and keeps the shot cameras. Give `camera` (where the photo was taken from) and `reference` (the photo's file name): when the set builds at once, you get a render from that camera beside the photo to compare. Sky domes and anything enclosing the camera are left out. The result warns when the camera tilts 8° or more, and names shots whose cameras sit far outside the new set |
| `list_references` / `view_reference` | Lists the scene's reference pictures, or shows one to you |
| `list_photos` / `view_photo` | Lists the project's location bible and character folders (names, notes, picture files), or shows one picture (`kind`, `folder`, `file`) |
| `render_preview` | Renders one frame in Blender from a shot's camera or from a camera key you give. With `reference`, it renders at that picture's shape and returns both pictures |
| `export_shot` | Renders a shot into `Scenes/<scene>/Shots/<label>/` (see below). `quality`: `quick` (default, grey shading, fast) or `final` (lit, slow without a graphics card) |
| `list_shot_exports` | Lists the exported shot folders with their full paths and shot.json details |
| `suggest_edit` | Suggests replacing one exact passage of the scene text with new words. The passage must appear exactly once |

Shot types are Wide, Full, Medium, Medium close-up, Close-up, Extreme close-up, Over the
shoulder, Two-shot, POV, Insert and Establishing.

Moves are Static, Pan, Tilt, Push in, Pull out, Dolly, Truck, Crane, Handheld, Steadicam, Zoom
and Rack focus.

## Camera keys

```json
{ "pos": [x, y, z], "target": [x, y, z], "lens": 35 }
```

- Units are Blender metres, with **Z up** and the ground at z = 0.
- An eye-level camera is about z = 1.6.
- `lens` is the focal length in mm on a 36 mm sensor: 24 is wide, 35 and 50 are normal, 85 is a
  close-up.
- The starter set is centred on the origin, and the default camera is
  `{pos:[7,-9,1.7], target:[0,0,1.2], lens:35}`.
- A shot with only `start` is locked off. With `end`, the camera eases from start to end over the
  shot's length.
- Moves the user records by hand (with the mouse, keyboard or phone) are stored as a sampled
  `path`. You can read them but not write them.

## Exported shot folders (for video generators)

`Scenes/<NN Title>/Shots/<label>/` holds:

- `animation.mp4`: the camera move through the blockout set, H.264 with a silent AAC track, 24 fps, 1280×720, fast start
- `first_frame.png`: the opening frame
- `last_frame.png`: only if asked for (`last_frame: true`) or the shot has an end key
- `shot.json`: everything about the shot:

```json
{
  "format": 1,
  "project": "…",
  "scene": { "number": 4, "title": "Rooftop", "synopsis": "…" },
  "shot": { "label": "4A", "description": "…", "type": "Wide", "lens_mm": 24, "move": "Dolly",
            "length_seconds": 4, "notes": "", "script_line": "…" },
  "camera": { "start": {…}, "end": {…} | null, "recorded_by_hand": false, "units": "Blender metres, Z up" },
  "video": { "width": 1280, "height": 720, "fps": 24, "aspect": "16:9", "quality": "final", "engine": "…" },
  "files": { "animation": "animation.mp4", "first_frame": "first_frame.png", "last_frame": "last_frame.png" },
  "exported_at": "…"
}
```

A good recipe for an image-to-video or video-to-video generator is:

- Use `first_frame.png`, and `last_frame.png` if it exists, as start and end frames.
- Use `animation.mp4` as the motion or camera reference.
- Write the prompt from `shot.description`, `shot.script_line`, `shot.type`, `shot.lens_mm` and
  `shot.move`.
- Match `shot.length_seconds`.

## Project folder

```
<Project>/
  project.json             binder tree and layouts (do not edit while the app is open)
  Draft/NN Title.md        scene text
  Scenes/NN Title/
    shots.json, set.blend, references/, Takes/, Approved/, Shots/<label>/
```

Change the project through the tools, not by editing these files. The app holds them open and
autosaves, so edits made outside it can be overwritten.

## Things the user does by hand

These have no tools:

- **Recording a camera move** with the mouse, keyboard or phone, using Record move with its 3-2-1
  countdown.
- **The phone camera** (📱 Phone): the phone's motion drives the 3D camera over Wi-Fi.
- **Approving rendered takes** into `Approved/`.

If a task needs one of these, tell the user what to do.
