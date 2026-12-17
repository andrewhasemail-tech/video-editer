# Storyframe's LTX 2.5 server for RunPod Serverless.
# RunPod builds this from the GitHub repo (Dockerfile path: workers/ltx-runpod/Dockerfile, build context: workers/ltx-runpod).
# Model weights are NOT in the image: they download once to the endpoint's network volume (see README.md).
FROM python:3.12-slim

ENV DEBIAN_FRONTEND=noninteractive PYTHONUNBUFFERED=1 UV_LINK_MODE=copy UV_COMPILE_BYTECODE=1 \
    HF_XET_HIGH_PERFORMANCE=1 HF_HOME=/runpod-volume/hf-home
RUN apt-get update && apt-get install -y --no-install-recommends build-essential git ffmpeg libgl1 libglib2.0-0 ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY --from=ghcr.io/astral-sh/uv:0.9.9 /uv /usr/local/bin/uv

# LTX-2 pipelines, pinned to a known commit.
ARG LTX_COMMIT=c3a7efb18256cba2d76cc32f5b47811d7c9ad642
RUN git clone https://github.com/Lightricks/LTX-2.git /opt/ltx2 && cd /opt/ltx2 && git checkout ${LTX_COMMIT} \
    && uv sync --frozen --package ltx-pipelines --no-dev || uv sync --package ltx-pipelines --no-dev
ENV PATH=/opt/ltx2/.venv/bin:$PATH
RUN uv pip install --python /opt/ltx2/.venv/bin/python runpod==1.8.* huggingface_hub[hf_transfer] opencv-python-headless

COPY handler.py /opt/storyframe/handler.py
WORKDIR /opt/storyframe
CMD ["python", "-u", "handler.py"]
