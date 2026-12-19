"""Two-pass helpers: the sigma schedule for both passes and the pass-2 latent preparation.

refine_sigmas is ported from H3 Sigma Refiner (ComfyUI-YCNodes-MiniMax-H3, author 亦诚 / yc,
MIT). reconcile_two_pass is ported from MiniMaxH3TwoPassLatentReconcileT8Advanced
(comfyui-minimax-h3-audio-T8, GPL-3.0-or-later). The algorithms are kept as they are; only the
packaging changed. See toolbox/ATTRIBUTION.md.

No ComfyUI imports at module level, so the pure parts are testable on their own.
"""
from __future__ import annotations

import math

import torch

SPACINGS = ("cosine", "linear", "exponential")
AUDIO_POLICIES = ("auto", "first_pass", "highres_template")
SECOND_PASS_AUDIO_SOURCES = ("legacy_policy", "first_pass", "highres_template")
VIDEO_REF_KINDS = ("video", "video_audio")
PIXELS_PER_H3_LATENT = 16


# ---------- sigmas ----------
def refine_sigmas(sigmas, extra_steps, start_at_sigma, end_at_sigma, spacing):
    """Add extra_steps in the low-noise tail (H3 Sigma Refiner, unchanged)."""
    if extra_steps <= 0:
        return sigmas
    sigmas_cpu = sigmas.detach().cpu()
    idx = -1
    for i, s in enumerate(sigmas_cpu):
        if s <= start_at_sigma:
            idx = i
            break
    if idx == -1 or idx >= len(sigmas_cpu) - 1:
        return sigmas
    unmodified_head = sigmas_cpu[:idx]
    a = sigmas_cpu[idx].item()
    b = max(end_at_sigma, sigmas_cpu[-1].item())
    new_tail_len = len(sigmas_cpu) - idx + extra_steps
    t = torch.linspace(0.0, 1.0, steps=new_tail_len)
    if spacing == "cosine":
        factor = (1.0 - torch.cos(t * math.pi)) / 2.0
    elif spacing == "exponential":
        alpha = 3.0
        factor = (torch.exp(t * alpha) - 1.0) / (math.exp(alpha) - 1.0)
    else:
        factor = t
    new_tail = a + (b - a) * factor
    if sigmas_cpu[-1].item() == 0.0 and b > 0.0:
        new_tail = torch.cat([new_tail, torch.tensor([0.0])])
    return torch.cat([unmodified_head, new_tail]).to(device=sigmas.device, dtype=sigmas.dtype)


def split_two_pass(sigmas, first_steps):
    """SplitSigmas at the end of pass 1: (high, low), sharing the boundary sigma."""
    return sigmas[:first_steps + 1], sigmas[first_steps:]


# ---------- pass-2 latent ----------
def nested_parts(value, field_name):
    if not getattr(value, "is_nested", False):
        raise ValueError(f"{field_name} is not a MiniMax H3 audio-video latent (a video part and an audio part are required).")
    parts = tuple(value.unbind())
    if len(parts) != 2:
        raise ValueError(f"{field_name} should have exactly a video part and an audio part, but has {len(parts)} parts.")
    video, audio = parts
    if not isinstance(video, torch.Tensor) or video.ndim != 5:
        raise ValueError(f"The video part of {field_name} has the wrong shape: {getattr(video, 'shape', None)}; expected [B,C,T,H,W].")
    if not isinstance(audio, torch.Tensor) or audio.ndim != 4:
        raise ValueError(f"The audio part of {field_name} has the wrong shape: {getattr(audio, 'shape', None)}; expected [B,C,F,T].")
    return video, audio


def clone_conditioning(conditioning):
    if not isinstance(conditioning, list):
        raise ValueError("positive must be a ComfyUI CONDITIONING.")
    return [[item[0], item[1].copy()] for item in conditioning]


def filter_video_refs(conditioning):
    """Clone conditioning and drop video / video_audio minimax_refs, preserving images, audio, and text."""
    out = clone_conditioning(conditioning)
    dropped = 0
    for _tensor, metadata in out:
        refs = metadata.get("minimax_refs")
        if not isinstance(refs, list):
            continue
        kept = [ref for ref in refs if not (isinstance(ref, dict) and ref.get("kind") in VIDEO_REF_KINDS)]
        dropped += len(refs) - len(kept)
        if kept:
            metadata["minimax_refs"] = kept
        else:
            metadata.pop("minimax_refs", None)
    return out, dropped


def check_conditioning_size(positive, target_h, target_w):
    """Every keyframe / reference latent in pass-2 conditioning must be rebuilt at pass-2 size."""
    keyframe_count = ref_count = 0
    for entry_index, item in enumerate(positive):
        if not isinstance(item, (list, tuple)) or len(item) != 2 or not isinstance(item[1], dict):
            raise ValueError(f"positive[{entry_index}] is not a valid condition.")
        metadata = item[1]
        for keyframe_index, keyframe in enumerate(metadata.get("minimax_keyframes") or []):
            keyframe_count += 1
            latent = keyframe.get("latent")
            if latent is not None:
                if not isinstance(latent, torch.Tensor) or latent.ndim != 5:
                    raise ValueError("A MiniMax H3 keyframe latent must be 5-dimensional.")
                if tuple(latent.shape[-2:]) != (target_h, target_w):
                    raise ValueError(
                        f"The second-pass conditions were not regenerated at the second-pass resolution: keyframe {keyframe_index} is "
                        f"{latent.shape[-1] * 16}x{latent.shape[-2] * 16}, the second pass is {target_w * 16}x{target_h * 16}. "
                        "Connect the second-pass positive to the second-pass branch (second-pass Ref2V / second-pass Motion Context), not the first-pass one.")
        for ref_index, ref in enumerate(metadata.get("minimax_refs") or []):
            ref_count += 1
            latent = ref.get("latent")
            if ref.get("kind") in {"image", "video", "video_audio"} and latent is not None:
                if not isinstance(latent, torch.Tensor) or latent.ndim != 5:
                    raise ValueError(f"The latent of reference {ref_index} must be 5-dimensional.")
                declared = (int(ref.get("latent_h", -1)), int(ref.get("latent_w", -1)))
                actual = tuple(int(v) for v in latent.shape[-2:])
                if declared != actual:
                    raise ValueError(f"The recorded size of reference {ref_index} does not match the actual latent: recorded {declared}, actual {actual}.")
    return {"keyframes": keyframe_count, "refs": ref_count}


def reconcile_two_pass(learned_latent, highres_template, positive, audio_policy="auto",
                       second_pass_audio_source="legacy_policy", second_pass_audio_strength=0.0,
                       keep_video_refs=True):
    """Pass-1 values on the pass-2 template (T8 reconcile, same behaviour).

    Returns (latent, positive, report dict).
    """
    import comfy.nested_tensor

    if audio_policy not in AUDIO_POLICIES:
        raise ValueError(f"Unknown audio_policy: {audio_policy!r}")
    if second_pass_audio_source not in SECOND_PASS_AUDIO_SOURCES:
        raise ValueError(f"Unknown second_pass_audio_source: {second_pass_audio_source!r}")
    second_pass_audio_strength = float(second_pass_audio_strength)
    if not math.isfinite(second_pass_audio_strength) or not 0.0 <= second_pass_audio_strength <= 1.0:
        raise ValueError("second_pass_audio_strength must be between 0 and 1.")
    learned_video, learned_audio = nested_parts(learned_latent["samples"], "upscaled first-pass latent")
    template_video, template_audio = nested_parts(highres_template["samples"], "second-pass template latent")
    if tuple(learned_video.shape) != tuple(template_video.shape):
        lw, lh = learned_video.shape[-1] * PIXELS_PER_H3_LATENT, learned_video.shape[-2] * PIXELS_PER_H3_LATENT
        tw, th = template_video.shape[-1] * PIXELS_PER_H3_LATENT, template_video.shape[-2] * PIXELS_PER_H3_LATENT
        raise ValueError(
            f"The upscaled first pass is {lw}x{lh} ({tuple(learned_video.shape)}), the second-pass template is {tw}x{th} "
            f"({tuple(template_video.shape)}); the two must be identical. Connect the second-pass Ref2V to 'H3 Generation Settings' and select '二采'.")
    if tuple(learned_audio.shape) != tuple(template_audio.shape):
        raise ValueError(f"The audio lengths of the first pass and the second-pass template differ: first pass {tuple(learned_audio.shape)}, template {tuple(template_audio.shape)}. "
                         "Both passes must use the same length.")
    if not torch.isfinite(learned_video).all() or not torch.isfinite(learned_audio).all():
        raise ValueError("The first-pass latent contains NaN or Inf, so the second pass cannot continue.")
    if keep_video_refs:
        positive_out, dropped_video_refs = clone_conditioning(positive), 0
    else:
        positive_out, dropped_video_refs = filter_video_refs(positive)
    counts = check_conditioning_size(positive_out, int(learned_video.shape[-2]), int(learned_video.shape[-1]))

    template_mask = highres_template.get("noise_mask")
    locked_or_partial_audio = False
    template_video_mask = template_audio_mask = None
    if template_mask is not None:
        template_video_mask, template_audio_mask = nested_parts(template_mask, "noise_mask of the second-pass template")
        if tuple(template_video_mask.shape) != tuple(template_video.shape):
            raise ValueError("The video mask of the second-pass template has the wrong shape.")
        if tuple(template_audio_mask.shape) != tuple(template_audio.shape):
            raise ValueError("The audio mask of the second-pass template has the wrong shape.")
        locked_or_partial_audio = bool(torch.any(template_audio_mask < 1.0).item())
    if second_pass_audio_source == "legacy_policy":
        use_template_audio = audio_policy == "highres_template" or (audio_policy == "auto" and locked_or_partial_audio)
    else:
        use_template_audio = second_pass_audio_source == "highres_template"
    selected_audio = template_audio if use_template_audio else learned_audio
    audio_source = "highres_template" if use_template_audio else "first_pass"

    output = highres_template.copy()
    output["samples"] = comfy.nested_tensor.NestedTensor((learned_video, selected_audio))
    video_mask_source = "none"
    if second_pass_audio_source == "legacy_policy" and template_mask is not None:
        output["noise_mask"] = comfy.nested_tensor.NestedTensor((template_video_mask, template_audio_mask))
        video_mask_source = "highres_template"
    elif second_pass_audio_source != "legacy_policy":
        if template_video_mask is None:
            template_video_mask = torch.ones_like(template_video)
            video_mask_source = "generated_all_ones"
        else:
            video_mask_source = "highres_template"
        template_audio_mask = torch.full_like(selected_audio, second_pass_audio_strength)
        output["noise_mask"] = comfy.nested_tensor.NestedTensor((template_video_mask, template_audio_mask))
    report = {"video_shape": list(learned_video.shape), "audio_shape": list(selected_audio.shape),
              "audio_source": audio_source, "video_mask_source": video_mask_source,
              "template_has_mask": template_mask is not None, "audio_locked_or_partial": locked_or_partial_audio,
              "keep_video_refs": bool(keep_video_refs), "dropped_video_refs": dropped_video_refs,
              "conditioning": counts}
    return output, positive_out, report
