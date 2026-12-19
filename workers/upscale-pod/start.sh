#!/usr/bin/env bash
# Starts the Upscale4K worker on a RunPod pod (image python:3.12-slim-bookworm, port 8000/http).
# The pod's start command fetches this file from GitHub and runs it, so an update to the repo
# reaches the pod on its next start. Everything slow (Python packages, SeedVR2, model files) is
# kept on the pod's volume at /workspace and only installed the first time.
set -euo pipefail

ROOT=${UPSCALE4K_ROOT:-/workspace/upscale4k}
REPO=${UPSCALE4K_REPO:-https://github.com/andrewhasemail-tech/video-editer.git}
BRANCH=${UPSCALE4K_BRANCH:-main}
# SeedVR2 CLI (numz/ComfyUI-SeedVR2_VideoUpscaler v2.5.24), pinned so an upstream change can't break the pod
SEEDVR2_COMMIT=${SEEDVR2_COMMIT:-4490bd1f482e026674543386bb2a4d176da245b9}
TORCH_INDEX=${TORCH_INDEX:-https://download.pytorch.org/whl/cu128}

mkdir -p "$ROOT"
echo "== Upscale4K worker starting $(date -u)"

export DEBIAN_FRONTEND=noninteractive
apt-get update -qq && apt-get install -y -qq --no-install-recommends ffmpeg git ca-certificates libgl1 libglib2.0-0 >/dev/null
command -v nvidia-smi >/dev/null && nvidia-smi --query-gpu=name,memory.total,driver_version --format=csv,noheader || true

# This worker's own code: a fresh copy of workers/upscale-pod on every start.
rm -rf "$ROOT/code.new"
git clone -q --depth 1 --branch "$BRANCH" --filter=blob:none --sparse "$REPO" "$ROOT/code.new"
git -C "$ROOT/code.new" sparse-checkout set workers/upscale-pod
rm -rf "$ROOT/code" && mv "$ROOT/code.new" "$ROOT/code"
APP="$ROOT/code/workers/upscale-pod"
echo "== Code at $(git -C "$ROOT/code" rev-parse --short HEAD) from $BRANCH"

# SeedVR2
if [ "$(git -C "$ROOT/seedvr2" rev-parse HEAD 2>/dev/null || true)" != "$SEEDVR2_COMMIT" ]; then
  rm -rf "$ROOT/seedvr2"
  git clone -q https://github.com/numz/ComfyUI-SeedVR2_VideoUpscaler.git "$ROOT/seedvr2"
  git -C "$ROOT/seedvr2" checkout -q "$SEEDVR2_COMMIT"
fi

# Python environment, rebuilt only when the requirements change
pip install -q uv
STAMP="$(cat "$APP/requirements.txt" "$ROOT/seedvr2/requirements.txt" | sha1sum | cut -c1-12)-$TORCH_INDEX"
if [ ! -x "$ROOT/venv/bin/python" ] || [ "$(cat "$ROOT/venv/.stamp" 2>/dev/null)" != "$STAMP" ]; then
  echo "== Installing Python packages (first start only, a few minutes)"
  rm -rf "$ROOT/venv"
  uv venv -q --python "$(command -v python3)" "$ROOT/venv"
  UV_LINK_MODE=copy uv pip install -q --python "$ROOT/venv/bin/python" torch torchvision --index-url "$TORCH_INDEX"
  UV_LINK_MODE=copy uv pip install -q --python "$ROOT/venv/bin/python" -r "$APP/requirements.txt" -r "$ROOT/seedvr2/requirements.txt" \
    --extra-index-url "$TORCH_INDEX" --index-strategy unsafe-best-match
  echo "$STAMP" > "$ROOT/venv/.stamp"
fi

export UPSCALE4K_ROOT="$ROOT" SEEDVR2_DIR="$ROOT/seedvr2" HF_HOME="$ROOT/hf-home" PYTHONUNBUFFERED=1
cd "$APP"
echo "== Serving on port 8000"
exec "$ROOT/venv/bin/python" server.py
