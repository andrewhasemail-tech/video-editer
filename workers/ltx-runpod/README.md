# Storyframe LTX 2.5 server (RunPod Serverless)

Storyframe's **Generate with LTX 2.5** button sends a shot here: the prompt, the grey Blender render
of the camera move (the guide video), and optional photos. This worker turns the guide into an edge
video, runs Lightricks' LTX 2.5 IC-LoRA pipeline with the union-control adapter on it, and returns
the clip. The request and reply are described at the top of `handler.py`.

## Set up on runpod.io

1. **Hugging Face:** accept the terms of `Lightricks/LTX-2.5` and
   `Lightricks/LTX-2.3-22b-IC-LoRA-Union-Control`, and make a Read token.
2. **Network volume** (Storage → New network volume): 100 GB, in a data centre with H100 or A100
   80 GB GPUs. About $7 a month. The model files (about 75 GB) download into it on the first run.
3. **Endpoint** (Serverless → New endpoint → GitHub repo): this repo, branch with this folder,
   Dockerfile path `workers/ltx-runpod/Dockerfile`, build context `workers/ltx-runpod`.
   - GPU: 80 GB (H100 or A100 80 GB). CUDA version 13 or newer.
   - Max workers 1, active workers 0, idle timeout 5 s, execution timeout 1800 s.
   - Attach the network volume.
   - Environment variable `HF_TOKEN` = the Hugging Face token (as a RunPod secret).
4. Copy the endpoint id into Storyframe's Video settings with a RunPod API key, and press Test.

The first job after setting up downloads the models (10 to 20 minutes, billed as GPU time on
some data centres). After that a cold start loads them from the volume in a minute or two.

Optional environment variables: `LTX_QUANTIZATION` (`fp8-cast` by default, `none` for full
precision), `LTX_CONTROL_STRENGTH` and `LTX_LORA_STRENGTH` (both 1.0), and
`STORYFRAME_FIRST_FRAME_HINT=1` to use the first photo as a soft first-frame hint.
