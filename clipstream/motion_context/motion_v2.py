"""Toolbox V3 port of Masked Hold and Geiru Drop from Motion Context v0.8.0."""
from __future__ import annotations

import torch
from comfy.nested_tensor import NestedTensor
from comfy_api.latest import io

from ..clipbin.v2_nodes import ClipLink
from .nodes import (FRAME_RESCALE, MiniMaxH3MotionContext, MiniMaxH3MotionContextTrim,
                    _pixel_frames, _settings_from_link, _steps_for_frames, _streams_from_latent)
from .overlap_restore import restore_overlap

DROP_FRAMES = 17
DROP_STEPS = 5
SOUND_RELEASE_STEPS = 12


def av_pair(latent):
    parts = _streams_from_latent(latent)
    if len(parts) != 2 or parts[0].ndim not in (4, 5) or parts[1].ndim not in (3, 4):
        raise ValueError("Motion Context V2 requires an H3 audio-video latent.")
    return parts


def drop_parent_tail(parent):
    video, audio = av_pair(parent)
    keep = video.shape[-3] - DROP_STEPS
    if keep < 1:
        raise ValueError("The previous segment is too short to apply Geiru Drop.")
    audio_end = round(FRAME_RESCALE * _pixel_frames(keep))
    if audio_end > audio.shape[-1]:
        raise ValueError("The previous segment's audio latent is shorter than its video, so Geiru Drop cannot be aligned.")
    result = dict(parent)
    result.pop("noise_mask", None)
    result["samples"] = NestedTensor((video[..., :keep, :, :], audio[..., :audio_end]))
    return result


def mode_for(link):
    mode = (link.get("context") or {}).get("hold_mode", "pinned")
    if mode not in ("pinned", "masked"):
        raise ValueError("The Motion Context V2 continuation mode must be pinned or masked.")
    return mode


def lock_overlap(latent, parent, frames, *, parent_drop=False, hold_audio=False, audio_frames=0):
    """Hold the exact parent video at this pass's resolution, preserving other masks."""
    steps = _steps_for_frames(frames)
    if not steps:
        raise ValueError(f"Masked Hold overlap length {frames} is not on the H3 latent grid.")
    video, audio = av_pair(latent)
    src_video, src_audio = av_pair(parent)
    end = src_video.shape[-3] - (DROP_STEPS if parent_drop else 0)
    start = end - steps
    if start < 0 or start % DROP_STEPS or steps >= video.shape[-3]:
        raise ValueError("The Masked Hold parent cut point or overlap length does not align with the sampling latent.")
    target = video.unsqueeze(0) if video.ndim == 4 else video
    source = src_video.unsqueeze(0) if src_video.ndim == 4 else src_video
    if (target.shape[1:2] != source.shape[1:2] or target.shape[-2:] != source.shape[-2:]
            or source.shape[0] not in (1, target.shape[0])):
        raise ValueError("The previous segment's latent size does not match for Masked Hold; use the parent from the same sampling pass.")
    image = target.clone()
    image[:, :, :steps] = source[:, :, start:end].to(video)
    if video.ndim == 4:
        image = image[0]

    if latent.get("noise_mask") is None:
        vm = torch.ones_like(video, dtype=torch.float32)
        am = torch.ones_like(audio, dtype=torch.float32)
    else:
        vm, am = av_pair({"samples": latent["noise_mask"]})
        if vm.shape != video.shape or am.shape != audio.shape:
            raise ValueError("Masked Hold needs a noise_mask with the same shape as the H3 audio-video latent.")
        vm, am = vm.to(dtype=torch.float32, copy=True), am.to(dtype=torch.float32, copy=True)
    vm[..., :steps, :, :] = 0

    # Upstream holds audio to the real parent end, then releases only after the
    # visual join. Toolbox applies that rule only when 声音接续 is enabled.
    if hold_audio:
        pa = src_audio.unsqueeze(0) if src_audio.ndim == 3 else src_audio
        a = audio.unsqueeze(0) if audio.ndim == 3 else audio
        begin = round(FRAME_RESCALE * _pixel_frames(start))
        count = min(round(FRAME_RESCALE * (_pixel_frames(src_video.shape[-3]) - _pixel_frames(start))),
                    pa.shape[-1] - begin)
        join = round(FRAME_RESCALE * frames)
        # Audio length selects how much of the overlap to hold before the join.
        # Longer windows cannot extend before the start of the target latent.
        offset = max(0, join - round(FRAME_RESCALE * (int(audio_frames) or frames)))
        if (count < join - 1 or count >= a.shape[-1] or a.shape[1:-1] != pa.shape[1:-1]
                or pa.shape[0] not in (1, a.shape[0])):
            raise ValueError("The Masked Hold audio overlap does not match the parent or the current segment.")
        a = a.clone()
        a[..., offset:count] = pa[..., begin + offset:begin + count].to(a)
        audio = a[0] if audio.ndim == 3 else a
        release = min(SOUND_RELEASE_STEPS, max(0, count - join))
        am[..., offset:count - release] = 0
        for i in range(release):
            slot = count - release + i
            am[..., slot].clamp_(max=(i + 1) / (release + 1))

    return {**latent, "samples": NestedTensor((image, audio)), "noise_mask": NestedTensor((vm, am))}


class MotionContextV2(MiniMaxH3MotionContext):
    @classmethod
    def define_schema(cls):
        schema = super().define_schema()
        schema.node_id = "MiniMaxH3MotionContextClipStreamV2"
        schema.display_name = "H3 Motion Context V2 (Toolbox)"
        schema.description = "This node controls the continuation mode and tail trim of the current sampling pass; overlap frames and audio settings can come from the Clip Picker."
        schema.inputs.extend([
            io.Boolean.Input("defer_hold", default=False, optional=True, display_name="Hold frames after 2nd-pass prep"),
            io.Combo.Input("hold_mode", options=["inherit", "pinned", "masked"], default="inherit",
                           optional=True, display_name="Continuation mode",
                           tooltip="masked = Masked Hold; inherit = keep the setting from the old Clip Picker or the saved draft."),
            io.Combo.Input("geiru_drop", options=["inherit", "off", "on"], default="inherit",
                           optional=True, display_name="Geiru Drop · trim last 17 frames",
                           tooltip="Trims only the video and audio exported by this branch; the other branch is set separately. inherit keeps the old setting."),
        ])
        schema.outputs.extend([
            io.Latent.Output(display_name="latent"),
            io.Int.Output(display_name="tail_drop"),
            io.Latent.Output(display_name="parent_for_restore"),
            ClipLink.Output(display_name="Continuation settings (this branch)"),
        ])
        return schema

    @classmethod
    def execute(cls, conditioning, vae, latent, context_length, audio_context_length=18,
                context_frames=None, context_latent=None, audio_vae=None, context_audio=None,
                enable_audio_context=True, link=None, defer_hold=False, hold_mode="inherit", geiru_drop="inherit"):
        link = link or {}
        config = link.get("context") or {}
        stage = "second" if defer_hold else "first"
        saved = config.get("motion_passes", {}).get(stage, {})
        parent_saved = link.get("parent_motion_passes", {}).get(stage, {})
        config = {**config,
                  "hold_mode": saved.get("hold_mode", config.get("hold_mode", "pinned")) if hold_mode == "inherit" else hold_mode,
                  "geiru_drop": saved.get("geiru_drop", config.get("geiru_drop", False)) if geiru_drop == "inherit" else geiru_drop == "on"}
        parent_drop = parent_saved.get("geiru_drop", bool(link.get("parent_geiru_drop")))
        link = {**link, "context": config, "parent_geiru_drop": parent_drop}
        masked = mode_for(link) == "masked"
        tail_drop = DROP_FRAMES if config.get("geiru_drop") else 0
        if context_latent is None and (context_frames is None or masked or parent_drop):
            if context_frames is not None:
                raise ValueError("Masked Hold / Geiru Drop needs the previous segment's original latent.")
            return io.NodeOutput(conditioning, 0, latent, tail_drop, None, link)
        parent = drop_parent_tail(context_latent) if parent_drop else context_latent
        length, audio_length, audio_on = _settings_from_link(link, context_length, audio_context_length,
                                                             enable_audio_context)
        if parent_drop and _pixel_frames(av_pair(parent)[0].shape[-3]) < int(length):
            raise ValueError("After tail trim the previous segment is too short for the selected overlap frames; shorten the continuation window.")
        cond, trim = cls._condition(
            conditioning, vae, latent, length, audio_length, context_frames, parent,
            audio_vae, context_audio, audio_on and not masked, masked=masked).args
        if masked and not defer_hold:
            latent = lock_overlap(latent, context_latent, trim, parent_drop=parent_drop,
                                  hold_audio=audio_on, audio_frames=audio_length)
        return io.NodeOutput(cond, trim, latent, tail_drop, parent, link)


class MotionContextPreparedHoldV2(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id="MiniMaxH3MotionContextPreparedHoldV2", display_name="H3 2nd-Pass Frame Hold · Motion Context V2",
            category="conditioning/minimax",
            inputs=[io.Latent.Input("latent"), ClipLink.Input("link"),
                    io.Int.Input("trim_frames", force_input=True),
                    io.Latent.Input("context_latent", optional=True)],
            outputs=[io.Latent.Output(display_name="latent")])

    @classmethod
    def execute(cls, latent, link, trim_frames, context_latent=None):
        if mode_for(link) == "masked" and trim_frames:
            if context_latent is None:
                raise ValueError("2nd-pass frame hold needs the previous segment's complete second-pass latent connected.")
            _, audio_frames, audio_on = _settings_from_link(link, str(trim_frames), 0, False)
            latent = lock_overlap(latent, context_latent, trim_frames,
                                  parent_drop=bool(link.get("parent_geiru_drop")),
                                  hold_audio=audio_on, audio_frames=audio_frames)
        return io.NodeOutput(latent)


class MotionContextRestoreV2(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id="MiniMaxH3OverlapRestoreClipStreamV2", display_name="H3 Original Overlap Restore V2",
            category="conditioning/minimax",
            inputs=[io.Latent.Input("samples"), io.Int.Input("trim_frames", force_input=True),
                    io.Latent.Input("context_latent", optional=True), ClipLink.Input("link"),
                    io.Boolean.Input("enabled", default=True, optional=True)],
            outputs=[io.Latent.Output(display_name="latent")])

    @classmethod
    def execute(cls, samples, trim_frames, link, context_latent=None, enabled=True):
        if mode_for(link) == "masked":
            return io.NodeOutput(samples)
        return io.NodeOutput(restore_overlap(samples, trim_frames, enabled, context_latent))


class MotionContextTrimV2(MiniMaxH3MotionContextTrim):
    @classmethod
    def define_schema(cls):
        schema = super().define_schema()
        schema.node_id = "MiniMaxH3MotionContextTrimClipStreamV2"
        schema.display_name = "H3 Motion Context Trim V2 (Toolbox)"
        schema.inputs.append(io.Int.Input("tail_drop", default=0, min=0, max=DROP_FRAMES,
                                          optional=True, force_input=True))
        return schema

    @classmethod
    def execute(cls, images, trim_frames, audio=None, fps=24.0, match_tail=True,
                frames_cap=0, tail_drop=0):
        if tail_drop:
            end = images.shape[0] - DROP_FRAMES
            if tail_drop != DROP_FRAMES or fps != 24.0 or end <= trim_frames:
                raise ValueError("Geiru Drop needs 24 fps and must leave at least one frame after trimming.")
            if 0 < frames_cap < end:
                raise ValueError("The reference length ends before the Geiru join point, so the next segment cannot be guaranteed to continue from the exported last frame.")
            frames_cap = end
            match_tail = True
        return super().execute(images, trim_frames, audio, fps, match_tail, frames_cap)


NODE_LIST = [MotionContextV2, MotionContextPreparedHoldV2, MotionContextRestoreV2, MotionContextTrimV2]
