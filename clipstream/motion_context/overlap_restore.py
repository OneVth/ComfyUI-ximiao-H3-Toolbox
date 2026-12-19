"""Restore the previous clip's original video tokens after final sampling."""

import logging
import math

import torch
from comfy_api.latest import io

from .nodes import _steps_for_frames
from .local_color import compensate_new_content


_LOG = logging.getLogger("h3_motion_context")
WINDOWS = (5, 22, 39, 56)


def video_stream(latent, label):
    if not isinstance(latent, dict) or "samples" not in latent:
        raise ValueError(f"H3 Overlap Restore: {label} must be a LATENT.")
    samples = latent["samples"]
    if isinstance(samples, torch.Tensor):
        parts = [samples]
    elif isinstance(samples, (list, tuple)):
        parts = list(samples)
    elif getattr(samples, "is_nested", False) and hasattr(samples, "unbind"):
        parts = list(samples.unbind())
    else:
        raise ValueError(f"H3 Overlap Restore: unsupported {label} samples container.")
    if not parts or not isinstance(parts[0], torch.Tensor):
        raise ValueError(f"H3 Overlap Restore: {label} has no video tensor.")
    raw = parts[0]
    video = raw.unsqueeze(0) if raw.ndim == 4 else raw
    if video.ndim != 5 or video.shape[1] != 24:
        raise ValueError(
            f"H3 Overlap Restore: {label} must contain H3 video [B,24,T,H,W]; "
            f"got {tuple(raw.shape)}."
        )
    if not video.is_floating_point():
        raise ValueError(f"H3 Overlap Restore: {label} video must be floating point.")
    return video, raw.ndim, parts


def restore_overlap(samples, trim_frames, enabled=True, context_latent=None,
                    color_compensation=False, color_strength=0.25, color_fade_frames=22,
                    color_follow_overlap=False):
    """Copy only an aligned parent suffix; never mutate either input."""
    if not enabled or trim_frames == 0:
        return samples
    if color_compensation:
        if color_follow_overlap:
            color_fade_frames = trim_frames
        if not math.isfinite(color_strength) or not 0 <= color_strength <= 1:
            raise ValueError("H3 Overlap Restore: color_strength must be finite and in [0, 1].")
        if (isinstance(color_fade_frames, bool)
                or not isinstance(color_fade_frames, int) or not 0 <= color_fade_frames <= 120):
            raise ValueError("H3 Overlap Restore: color_fade_frames must be an integer in [0, 120].")
    if trim_frames not in WINDOWS:
        raise ValueError(
            "H3 Overlap Restore: trim_frames must be 0, 5, 22, 39 or 56. "
            "Connect Motion Context.trim_frames; do not use audio context length."
        )
    if context_latent is None:
        raise ValueError(
            "H3 Overlap Restore: trim_frames is nonzero but context_latent is empty. "
            "Connect the previous clip's original pass-2 latent."
        )
    current, raw_ndim, parts = video_stream(samples, "samples")
    previous, _, _ = video_stream(context_latent, "context_latent")
    steps = _steps_for_frames(trim_frames)
    if previous.shape[2] < steps or current.shape[2] <= steps:
        raise ValueError(
            "H3 Overlap Restore: parent must cover the overlap and current clip "
            "must contain new content after it."
        )
    start = previous.shape[2] - steps
    if start % 5:
        raise ValueError(
            f"H3 Overlap Restore: parent tail starts at temporal cycle {start % 5}, "
            "expected 0. Refusing a shifted overlap."
        )
    if any(previous.shape[d] != current.shape[d] for d in (0, 1, 3, 4)):
        raise ValueError(
            "H3 Overlap Restore: batch, channels and spatial resolution must match. "
            "Use the previous pass-2 latent, not pass-1 or an upscaled substitute."
        )
    if previous.dtype != current.dtype:
        raise ValueError(
            f"H3 Overlap Restore: dtype mismatch ({previous.dtype}, {current.dtype}). "
            "Use matching latent precision; exact restoration does not cast tokens."
        )
    video = current.clone()
    parent_tail = previous[:, :, start:].to(device=current.device)
    video[:, :, :steps].copy_(parent_tail)
    if color_compensation:
        report = compensate_new_content(
            video, parent_tail, current[:, :, :steps], steps,
            color_strength, color_fade_frames,
        )
        _LOG.info("H3 Overlap Restore: experimental local color %s", report)
    if raw_ndim == 4:
        video = video.squeeze(0)
    # Keep the current audio and all other streams by reference, in their container.
    original_container = samples["samples"]
    if isinstance(original_container, torch.Tensor):
        packed = video
    else:
        parts[0] = video
        if isinstance(original_container, list):
            packed = parts
        elif isinstance(original_container, tuple):
            packed = tuple(parts)
        else:
            packed = type(original_container)(parts)
    result = dict(samples)
    result["samples"] = packed
    _LOG.info(
        "H3 Overlap Restore: restored %d video steps (%d frames) from parent "
        "tail; experimental local color enabled=%s.",
        steps, trim_frames, color_compensation,
    )
    return result


class MiniMaxH3OverlapRestoreClipStream(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id="MiniMaxH3OverlapRestoreClipStream",
            display_name="H3 Overlap Restore (ClipStream)",
            category="latent/minimax",
            description=(
                "Restores the previous segment's original video overlap tokens after final sampling; place it before decoding and latent saving. "
                "Optional experimental local color compensation estimates a per-channel offset from the overlap region "
                "and applies it with a fade over a short window after the join. Detected values and corrections are logged to the console."
            ),
            inputs=[
                io.Latent.Input("samples", tooltip="Final sampling output of the current segment, not yet decoded or trimmed."),
                io.Int.Input(
                    "trim_frames", default=0, min=0, max=56, force_input=True,
                    tooltip="Connect trim_frames from this segment's Motion Context; 0 for the first segment passes through automatically.",
                ),
                io.Boolean.Input("enabled", default=True, tooltip="When off, passes through unchanged for easy comparison."),
                io.Latent.Input(
                    "context_latent", optional=True,
                    tooltip="Original latent of the previous segment from the same sampling pass and resolution. "
                            "If context noise is used, branch it off before the noise is added.",
                ),
                io.Boolean.Input(
                    "color_compensation", default=False, optional=True,
                    display_name="Local color compensation (experimental)",
                    tooltip="Estimates a stable offset from the old and new overlap regions before grafting and compensates only a short window after the join. "
                            "Verify with decoded frames; off by default for old workflows.",
                ),
                io.Float.Input(
                    "color_strength", default=0.25, min=0, max=1, step=0.05, optional=True,
                    display_name="Compensation strength",
                    tooltip="The per-channel offset, after confidence and magnitude limits, is multiplied by this strength. 0 only restores the overlap.",
                ),
                io.Int.Input(
                    "color_fade_frames", default=22, min=0, max=120, optional=True,
                    display_name="Manual fade frames",
                    tooltip="Fades along a cosine curve after the join. Only covers whole latent time steps inside the window, "
                            "so the actual range is rounded down; 0 only restores the overlap. This is not spatial region grading.",
                ),
                io.Boolean.Input(
                    "color_follow_overlap", default=False, optional=True,
                    display_name="Compensation fade range", label_on="Follow overlap", label_off="Manual",
                    tooltip="Uses the overlap frame count actually output by the Motion Context of the matching sampling pass; no extra wiring needed.",
                ),
            ],
            outputs=[io.Latent.Output(display_name="latent")],
        )

    @classmethod
    def execute(cls, samples, trim_frames, enabled=True, context_latent=None,
                color_compensation=False, color_strength=0.25, color_fade_frames=22,
                color_follow_overlap=False):
        return io.NodeOutput(restore_overlap(
            samples, trim_frames, enabled, context_latent,
            color_compensation, color_strength, color_fade_frames, color_follow_overlap,
        ))


NODE_LIST = [MiniMaxH3OverlapRestoreClipStream]
NODE_CLASS_MAPPINGS = {"MiniMaxH3OverlapRestoreClipStream": MiniMaxH3OverlapRestoreClipStream}
NODE_DISPLAY_NAME_MAPPINGS = {
    "MiniMaxH3OverlapRestoreClipStream": "H3 Overlap Restore (ClipStream)",
}
