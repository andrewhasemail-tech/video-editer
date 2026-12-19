# Face refine pod

Re-generates small, distorted faces in an AI video clip. AI video models squeeze the frame about
16 to 32 times before they work on it, so a face only a few dozen pixels tall gets one or two
"cells" and comes out smeared or shifting; no upscaler can put back a face that was never made.
This worker uses [ComfyUI-H3-FaceRefine](https://github.com/Carasibana/ComfyUI-H3-FaceRefine)
(MIT): it tracks the face, crops it so it fills a 768 px canvas, has MiniMax H3 re-generate the
crop at low denoise from your reference pictures, and pastes it back. Larger faces are left
mostly alone (H3 Per-Frame Denoise lowers the strength as the face grows).

**Licence of the model:** MiniMax H3's weights come under the MiniMax H3 Community License, which
does not cover use in the European Union, the United Kingdom, South Korea or the United States, and
asks companies above US$20 million a year in revenue for written permission.

## What it runs

| | |
| --- | --- |
| ComfyUI | pinned commit (`COMFY_COMMIT` in `start.sh`) |
| ComfyUI-H3-FaceRefine | pinned commit (`FACEREFINE_COMMIT`) |
| H3 model | `minimax_h3_fl2va_pruned_int8_convrot` (21 GB) with the 8-step turbo LoRA |
| Text encoder | `qwen3vl_32b_minimax_h3_int8_convrot` (27 GB) |
| Face detector | `face_yolov8m.pt` (Bingsu/adetailer) |

It needs a 48 GB GPU (L40S or similar) or bigger and about 120 GB of disk. The first start
downloads about 56 GB and takes 10 to 25 minutes.

## API (port 8000, `Authorization: Bearer <FACEREFINE_TOKEN>`)

See the docstring at the top of `server.py`. In short: `POST /files?name=` for the clip and each
reference picture, `POST /jobs` with `{video, refs, prompt, params}`, then poll `GET /jobs/{id}`
and fetch `/result` (the clip, source audio kept) and `/crops` (face crops before | after).

`params` (all optional, see `graph.DEFAULTS`): `denoise` (0.4; higher re-draws more and can drift
from the body), `small_face`/`large_face` (multipliers at `face_px_small`/`face_px_large`),
`confidence` (0.35, face detector threshold), `crop_factor`, `canvas`, `steps`, `seed`, `mask_dilation`, `feather`, `paste_region`, `tiny_px` (14: frames where no face is found are still fixed when the face would be under this height, so faces too small to detect get fixed while a head turned away is left alone; 0 turns that off), and `keep_from`/`keep_to` (32/42 px: faces this tall or taller fade back to the source clip, see `fade.py`; `keep_to=0` turns that off).

## Upscaled clips

A clip wider than 1920 px is treated as an upscaled take. A far-off face is three times as tall
there, so the redraw has room for eyes and a mouth. `window.py` follows the subject, takes the
longest stretch where the face is small (under 240 px at 3840 wide, never across a cut) and plans one fixed window
round it (1280×720, or 1920×1080 when the face travels further). The fix runs on that window, with
`keep_from`, `keep_to`, `tiny_px`, `face_px_small` and `face_px_large` scaled to the clip's width,
and `composite.py` puts the fixed window back into the full clip with a soft rim and a short fade
at the end of the stretch. The result is HEVC at the clip's own size. When no stretch has a small
face, the clip comes back unchanged and the job carries a `note`. In this mode the whole redrawn area round the head is pasted back (`paste_region=full_crop`,
`feather=60`), not only the face: a generator smears the background next to someone who moves
fast, and beside a sharp upscale that shows as a soft patch following their head and hair. `params.window = "off"` runs
the whole frame as before.

## Trying it

From Story Creator's code folder on Windows (it uses Story Creator's saved RunPod key):

```
node_modules\electron\dist\electron.exe scripts\face-refine-trial.cjs --branch <branch> ^
  --src <clip.mp4> --out <folder> --ref <close-up still.jpg> --prompt "<the clip's prompt>" ^
  --variant a:denoise=0.4 --variant b:denoise=0.55
```
