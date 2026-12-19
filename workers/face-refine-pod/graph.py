"""Builds the ComfyUI API prompt for one face-refine job (ComfyUI-H3-FaceRefine's Auto Select
template, without lipsync: the source clip's audio is put back unchanged afterwards)."""

MODEL = "minimax_h3_fl2va_pruned_int8_convrot.safetensors"
TEXT_ENCODER = "qwen3vl_32b_minimax_h3_int8_convrot.safetensors"
VIDEO_VAE = "minimax_h3_video_vae_fp16.safetensors"
AUDIO_VAE = "minimax_h3_audio_vae_fp32.safetensors"
TURBO_LORA = "minimax_h3_fl2v_turbo_8step_v1.0_comfyui_bf16.safetensors"
DETECTOR = "face_yolov8m.pt"
BODY_DETECTOR = "person_yolov8m-seg.pt"  # finds the head from the body where the face is too small to detect

DEFAULTS = {
    "denoise": 0.4,  # base denoise; H3 Per-Frame Denoise scales it down for larger faces
    "small_face": 1.0,  # multiplier at face_px_small and below
    "large_face": 1.0,  # multiplier at face_px_large and above (frames given less than 1 came out scribbled over)
    "face_px_small": 30.0,
    "face_px_large": 120.0,
    "crop_factor": 3.0,
    "confidence": 0.35,  # face detector threshold; lower finds tinier faces
    "canvas": 768,
    "steps": 8,
    "seed": 42,
    "mask_dilation": 24,
    "feather": 24,
    "paste_region": "face_only",
    "tiny_px": 14.0,  # fix faces the detector cannot see when they would be under this height; 0 leaves every such frame alone
}


def build(video: str, refs: list[str], prompt: str, prefix: str, p: dict) -> dict:
    o = {**DEFAULTS, **{k: v for k, v in p.items() if k in DEFAULTS}}
    tiny = float(o["tiny_px"]) > 0
    g = {
        "load": {"class_type": "LoadVideo", "inputs": {"file": video}},
        "parts": {"class_type": "GetVideoComponents", "inputs": {"video": ["load", 0]}},
        "track": {
            "class_type": "H3FaceTrackCrop",
            "inputs": {
                "images": ["parts", 0],
                "detector": DETECTOR,
                "confidence": float(o["confidence"]),
                "crop_factor": float(o["crop_factor"]),
                "canvas_width": int(o["canvas"]),
                "canvas_height": int(o["canvas"]),
                "canvas_mode": "auto_capped_768",
                "smooth_window": 21,
                "size_smooth_window": 51,
                "smooth_method": "gaussian",
                "size_mode": "per_frame",
                "identity_track": False,
                "select": "closest_to_xy" if p.get("pick") else "largest_face",
                "cut_detection": "none",
                "fallback_detector": BODY_DETECTOR if tiny else "none",
                "fallback_head_frac": 0.7,
            },
        },
        "unet": {"class_type": "UNETLoader", "inputs": {"unet_name": MODEL, "weight_dtype": "default"}},
        "clip": {"class_type": "CLIPLoader", "inputs": {"clip_name": TEXT_ENCODER, "type": "minimax", "device": "default"}},
        "vae": {"class_type": "VAELoader", "inputs": {"vae_name": VIDEO_VAE}},
        "avae": {"class_type": "VAELoader", "inputs": {"vae_name": AUDIO_VAE}},
        "cond": {
            "class_type": "MiniMaxH3ReferenceToVideo",
            "inputs": {
                "clip": ["clip", 0],
                "vae": ["vae", 0],
                "audio_vae": ["avae", 0],
                "prompt": prompt,
                "width": ["track", 4],
                "height": ["track", 5],
                "length": ["track", 6],
                "ref_image_size": "match",
            },
        },
        "inject": {"class_type": "H3InjectVideoLatent", "inputs": {"av_latent": ["cond", 1], "images": ["track", 0], "vae": ["vae", 0]}},
        "lora": {"class_type": "LoraLoaderModelOnly", "inputs": {"model": ["unet", 0], "lora_name": TURBO_LORA, "strength_model": 1.0}},
        "perframe": {
            "class_type": "H3PerFrameDenoise",
            "inputs": {
                "model": ["lora", 0],
                "av_latent": ["inject", 0],
                "transform": ["track", 1],
                "denoise_multiplier_small_face": float(o["small_face"]),
                "denoise_multiplier_large_face": float(o["large_face"]),
                "scale_mode": "absolute_px",
                "face_px_small": float(o["face_px_small"]),
                "face_px_large": float(o["face_px_large"]),
                "gamma": 1.0,
                "smooth_frames": 9,
            },
        },
        "guider": {"class_type": "BasicGuider", "inputs": {"model": ["perframe", 2], "conditioning": ["cond", 0]}},
        "sampler": {"class_type": "KSamplerSelect", "inputs": {"sampler_name": "er_sde"}},
        "sigmas": {"class_type": "BasicScheduler", "inputs": {"model": ["perframe", 2], "scheduler": "simple", "steps": int(o["steps"]), "denoise": float(o["denoise"])}},
        "noise": {"class_type": "RandomNoise", "inputs": {"noise_seed": int(o["seed"])}},
        "sample": {
            "class_type": "SamplerCustomAdvanced",
            "inputs": {"noise": ["noise", 0], "guider": ["guider", 0], "sampler": ["sampler", 0], "sigmas": ["sigmas", 0], "latent_image": ["perframe", 0]},
        },
        "decode": {"class_type": "VAEDecode", "inputs": {"samples": ["sample", 0], "vae": ["vae", 0]}},
        "stitch": {
            "class_type": "H3FaceStitch",
            "inputs": {
                "base_images": ["parts", 0],
                "refined_crops": ["decode", 0],
                "transform": ["track", 1],
                "paste_region": o["paste_region"],
                "mask_dilation": int(o["mask_dilation"]),
                "feather": int(o["feather"]),
                "colour_match": 1.0,
                "blend": 1.0,
                "undetected_frames": "composite_anyway" if tiny else "fade_out",  # fade.py then hands turned-away heads back
            },
        },
        "save": {"class_type": "SaveImage", "inputs": {"images": ["stitch", 0], "filename_prefix": f"{prefix}/out"}},
        "save_in": {"class_type": "SaveImage", "inputs": {"images": ["track", 0], "filename_prefix": f"{prefix}/crops_in"}},
        "save_out": {"class_type": "SaveImage", "inputs": {"images": ["decode", 0], "filename_prefix": f"{prefix}/crops_out"}},
    }
    if p.get("pick"):  # the subject found by pick.py: {"frame_index", "X", "Y"}
        g["track"]["inputs"].update({k: int(p["pick"][k]) for k in ("frame_index", "X", "Y")})
    for i, r in enumerate(refs[:3]):
        g[f"ref{i}"] = {"class_type": "LoadImage", "inputs": {"image": r}}
        g["cond"]["inputs"][f"ref_images.ref_image_{i}"] = [f"ref{i}", 0]
    return g
