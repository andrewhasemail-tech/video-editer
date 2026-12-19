#!/usr/bin/env bash
# Starts the face refine worker on a RunPod pod (image python:3.12-slim-bookworm, port 8000/http,
# about 120 GB of disk). The pod's start command fetches this file from GitHub and runs it.
# The HTTP server comes up first; ComfyUI, MiniMax H3 and its models (about 56 GB) follow, and
# /health reports "models": true once they are in place (10 to 20 minutes on a fresh pod).
set -euo pipefail

ROOT=${FACEREFINE_ROOT:-/workspace/facerefine}
REPO=${FACEREFINE_REPO:-https://github.com/andrewhasemail-tech/video-editer.git}
BRANCH=${FACEREFINE_BRANCH:-main}
# Pinned so an upstream change can't break the pod
COMFY_COMMIT=${COMFY_COMMIT:-c6350a836ef6d76b9456adc068da868fcbb69a97}
FACEREFINE_COMMIT=${FACEREFINE_COMMIT:-d8521d14fe0d721d80cd9417fff5a559cbc21aba}
TORCH_INDEX=${TORCH_INDEX:-https://download.pytorch.org/whl/cu128}

mkdir -p "$ROOT"
export FACEREFINE_ROOT="$ROOT" PYTHONUNBUFFERED=1
echo "== Face refine worker starting $(date -u)"

export DEBIAN_FRONTEND=noninteractive
apt-get update -qq && apt-get install -y -qq --no-install-recommends ffmpeg git ca-certificates libgl1 libglib2.0-0 >/dev/null
command -v nvidia-smi >/dev/null && nvidia-smi --query-gpu=name,memory.total,driver_version --format=csv,noheader || true

rm -rf "$ROOT/code"
git clone -q --depth 1 --branch "$BRANCH" --filter=blob:none --sparse "$REPO" "$ROOT/code"
git -C "$ROOT/code" sparse-checkout set workers/face-refine-pod
APP="$ROOT/code/workers/face-refine-pod"
echo "== Code at $(git -C "$ROOT/code" rev-parse --short HEAD) from $BRANCH"

# The job server needs only the standard library, so it starts now and answers /health while the rest installs
(cd "$APP" && python3 server.py >> "$ROOT/server.log" 2>&1) &

C="$ROOT/ComfyUI"
if [ "$(git -C "$C" rev-parse HEAD 2>/dev/null || true)" != "$COMFY_COMMIT" ]; then
  rm -rf "$C"
  git clone -q https://github.com/comfyanonymous/ComfyUI.git "$C"
  git -C "$C" checkout -q "$COMFY_COMMIT"
fi
P="$C/custom_nodes/ComfyUI-H3-FaceRefine"
if [ "$(git -C "$P" rev-parse HEAD 2>/dev/null || true)" != "$FACEREFINE_COMMIT" ]; then
  rm -rf "$P"
  git clone -q https://github.com/Carasibana/ComfyUI-H3-FaceRefine.git "$P"
  git -C "$P" checkout -q "$FACEREFINE_COMMIT"
fi

pip install -q uv
STAMP="$COMFY_COMMIT-$FACEREFINE_COMMIT-$TORCH_INDEX"
if [ ! -x "$ROOT/venv/bin/python" ] || [ "$(cat "$ROOT/venv/.stamp" 2>/dev/null)" != "$STAMP" ]; then
  echo "== Installing Python packages"
  rm -rf "$ROOT/venv"
  uv venv -q --python "$(command -v python3)" "$ROOT/venv"
  UV_LINK_MODE=copy uv pip install -q --python "$ROOT/venv/bin/python" torch torchvision torchaudio --index-url "$TORCH_INDEX"
  # insightface is left out: identity matching is off (one subject per clip)
  UV_LINK_MODE=copy uv pip install -q --python "$ROOT/venv/bin/python" -r "$C/requirements.txt" ultralytics scipy "scenedetect>=0.7" \
    "huggingface_hub[hf_xet]" --extra-index-url "$TORCH_INDEX" --index-strategy unsafe-best-match
  echo "$STAMP" > "$ROOT/venv/.stamp"
fi

if [ ! -f "$ROOT/models.ready" ]; then
  echo "== Downloading models (about 56 GB)"
  M="$C/models"
  mkdir -p "$M/ultralytics/bbox"
  "$ROOT/venv/bin/python" - "$M" <<'PY'
import sys, shutil
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from huggingface_hub import hf_hub_download
M = Path(sys.argv[1])
files = [
    ("Comfy-Org/MiniMax-H3", "diffusion_models/minimax_h3_fl2va_pruned_int8_convrot.safetensors", "diffusion_models"),
    ("Comfy-Org/MiniMax-H3", "text_encoders/qwen3vl_32b_minimax_h3_int8_convrot.safetensors", "text_encoders"),
    ("Comfy-Org/MiniMax-H3", "vae/minimax_h3_video_vae_fp16.safetensors", "vae"),
    ("Comfy-Org/MiniMax-H3", "vae/minimax_h3_audio_vae_fp32.safetensors", "vae"),
    ("Comfy-Org/MiniMax-H3", "loras/minimax_h3_fl2v_turbo_8step_v1.0_comfyui_bf16.safetensors", "loras"),
    ("Bingsu/adetailer", "face_yolov8m.pt", "ultralytics/bbox"),
    ("Bingsu/adetailer", "person_yolov8m-seg.pt", "ultralytics/bbox"),
]
def get(f):
    repo, name, sub = f
    dest = M / sub / Path(name).name
    if dest.exists():
        return
    p = hf_hub_download(repo, name, local_dir=M / ".dl")
    dest.parent.mkdir(parents=True, exist_ok=True)
    shutil.move(p, dest)
    print("  got", dest.name, flush=True)
with ThreadPoolExecutor(6) as ex:
    list(ex.map(get, files))
shutil.rmtree(M / ".dl", ignore_errors=True)
PY
  touch "$ROOT/models.ready"
fi

echo "== Starting ComfyUI"
cd "$C"
# Lets the face tracker list both detectors (without this it only offers face_yolov8m.pt)
printf 'storyframe:\n  base_path: %s\n  ultralytics_bbox: ultralytics/bbox\n' "$C/models" > "$C/extra_model_paths.yaml"
exec "$ROOT/venv/bin/python" main.py --listen 127.0.0.1 --port 8188 --disable-auto-launch >> "$ROOT/comfy.log" 2>&1
