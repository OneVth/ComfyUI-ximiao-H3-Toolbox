"""Dual-variant Clip Bin nodes: Picker and Saver for 一采/二采 workflows.

These are NEW nodes that coexist with the existing MiniMaxClipBinPicker/Saver.
They manage clips containing two latent variants (一采 + 二采) in a single folder.

Usage:
  - DualSaver: receives latent from both 一采 and 二采 paths, saves to one card.
  - DualPicker: selects one card, outputs both latents for continuation.
"""

# Modified by RAFOLIE on 2026-09-28: native ComfyUI V3 schema and execution.
from comfy_api.latest import io

import os
import json
import logging
from typing import Any, Dict, List, Optional

import torch

from ._shared import _unpack_latent, pack_av_latent, _standardize_image_tensor, _standardize_audio_dict
from .dual_manager import (
    save_dual_clip_asset,
    load_dual_clip_asset,
    create_dual_placeholder_card,
    list_projects,
    VARIANTS,
)
from .clip_bin_manager import (
    load_project_index,
    filter_clips_by_kind,
    clip_asset_kind,
    pil_to_tensor,
    create_placeholder_card,
)

logger = logging.getLogger("minimax_clip_bin_dual")








class MiniMaxClipBinDualSaverNode(io.ComfyNode):
    """Saves dual-variant (一采 + 二采) latents into a single Clip Bin card.

    At least one variant must be provided. If only 一采 is connected,
    the card will be marked as '仅一采'. If both are connected, it shows
    '含一采+二采'.
    """

    @classmethod
    def define_schema(cls) -> io.Schema:
        return io.Schema(
            node_id='MiniMaxClipBinDualSaver',
            display_name='MiniMax H3 Dual Clip Saver (1st + 2nd pass)',
            category='MiniMaxH3/ClipStream',
            is_output_node=True,
            inputs=[
                io.Latent.Input('latent_一采', tooltip='[1st-pass latent] Joint audio-video latent output by the first sampler. May be empty (None) for the first segment'),
                io.Latent.Input('latent_二采', optional=True, tooltip='[2nd-pass latent] Joint audio-video latent output by the second (upscale) sampler. Leave unconnected if the second pass was not run'),
                io.Image.Input('images_一采', optional=True, tooltip='[1st-pass frames] Decoded frame sequence of the first-pass path (from VAEDecode/Trim)'),
                io.Image.Input('images_二采', optional=True, tooltip='[2nd-pass frames] Decoded frame sequence of the second-pass path (from VAEDecode/Trim)'),
                io.Audio.Input('audio_一采', optional=True, tooltip='[1st-pass audio] Audio stream of the first-pass path'),
                io.Audio.Input('audio_二采', optional=True, tooltip='[2nd-pass audio] Audio stream of the second-pass path'),
                io.String.Input('project_name', optional=True, default='Default_Project', tooltip='[Project library] Which project pool to archive into'),
                io.String.Input('shot_tag', optional=True, default='Auto (自动编号)', tooltip="[Shot tag] e.g. 'Shot 1', 'Hero looks back'. Auto numbers it automatically"),
                io.String.Input('prompt', optional=True, default='', tooltip='[Prompt] Positive prompt of this segment, stored in meta for review'),
                io.String.Input('parent_clip_id', optional=True, default='', tooltip='[Parent shot ID] Connect the clip_id output of DualPicker to record lineage'),
                io.AnyType.Input('video_file_一采', optional=True, tooltip='[1st-pass video file] Filenames output of VHS_VideoCombine, or a manual path'),
                io.AnyType.Input('video_file_二采', optional=True, tooltip='[2nd-pass video file] Filenames output of VHS_VideoCombine, or a manual path'),
                io.Boolean.Input('save_video', optional=True, default=True, tooltip='[Archive video] Whether to store the full MP4 in the card folder'),
            ],
            outputs=[
                io.String.Output(display_name='clip_id'),
                io.Image.Output(display_name='preview_image'),
                io.String.Output(display_name='project_name'),
            ],
        )


    @classmethod
    def execute(
        cls,
        latent_一采: Dict[str, Any],
        latent_二采: Optional[Dict[str, Any]] = None,
        images_一采: Optional[torch.Tensor] = None,
        images_二采: Optional[torch.Tensor] = None,
        audio_一采: Optional[Dict[str, Any]] = None,
        audio_二采: Optional[Dict[str, Any]] = None,
        project_name: str = "Default_Project",
        shot_tag: str = "Auto (自动编号)",
        prompt: str = "",
        parent_clip_id: str = "",
        video_file_一采: Any = "",
        video_file_二采: Any = "",
        save_video: bool = True,
        **kwargs
    ) -> io.NodeOutput:
        meta_obj, clip_dir, preview_pil = save_dual_clip_asset(
            latent_a=latent_一采,
            latent_b=latent_二采,
            images_a=images_一采,
            images_b=images_二采,
            audio_a=audio_一采,
            audio_b=audio_二采,
            project_name=project_name,
            shot_tag=shot_tag,
            prompt=prompt,
            parent_clip_id=parent_clip_id,
            video_file_name_a=video_file_一采,
            video_file_name_b=video_file_二采,
            save_video=save_video,
        )

        preview_tensor = pil_to_tensor(preview_pil)

        try:
            import folder_paths
            base_dir = folder_paths.get_output_directory()
            subfolder = os.path.relpath(clip_dir, base_dir)
        except Exception:
            subfolder = ""

        ui_images = [{
            "filename": "preview.png",
            "subfolder": subfolder,
            "type": "output"
        }]

        variant_str = " + ".join(meta_obj.variant_labels)
        logger.info("[Dual Saver] Stored '%s' (%s) in '%s'", meta_obj.clip_id, variant_str, project_name)

        return io.NodeOutput(meta_obj.clip_id, preview_tensor, project_name, ui={'images': ui_images})


class MiniMaxClipBinDualPickerNode(io.ComfyNode):
    """Selects a dual-variant clip card and outputs both 一采 and 二采 latents.

    Modes:
      - Auto: empty bin → outputs empty latents (首段); non-empty → loads latest
      - Force Initial: always outputs empty latents (no continuation)
      - Strict Chaining: requires a clip, errors if bin is empty

    If the selected card only has 一采, the 二采 output will be empty (None).
    """

    @classmethod
    def define_schema(cls) -> io.Schema:
        projects = list_projects()
        default_proj = projects[0] if projects else 'Default_Project'
        return io.Schema(
            node_id='MiniMaxClipBinDualPicker',
            display_name='MiniMax H3 Dual Clip Picker (1st + 2nd pass)',
            category='MiniMaxH3/ClipStream',
            inputs=[
                io.String.Input('project_name', default=default_proj, tooltip='[Project library] Reads only cards saved by Dual Clip Saver; standard Saver cards are not used as continuation sources'),
                io.Combo.Input('mode', options=['Auto (首段全新 / 后续自动接续)', 'Force Initial (强制首段，无上下文)', 'Strict Chaining (严格接续，空库报错)'], default='Auto (首段全新 / 后续自动接续)', tooltip='[Run mode]\n• Auto: first segment when the library is empty; otherwise continue from the latest\n• Force Initial: force a first segment\n• Strict: error when the library is empty'),
                io.String.Input('clip_selection', default='latest', tooltip="[Shot selection] 'latest' = newest automatically; or enter a clip_id / shot name for an exact match"),
            ],
            outputs=[
                io.Latent.Output(display_name='latent_一采'),
                io.Latent.Output(display_name='latent_二采'),
                io.Image.Output(display_name='first_frame'),
                io.Image.Output(display_name='tail_frame'),
                io.String.Output(display_name='clip_id'),
                io.String.Output(display_name='project_name'),
                io.String.Output(display_name='prompt'),
            ],
        )


    @classmethod
    def fingerprint_inputs(cls, **kwargs):
        # Force re-execution on every queued prompt: this node reads mutable disk state.
        # Without it, ComfyUI's RAM-pressure cache serves the stale output of a previous
        # run whenever the widget inputs are unchanged (e.g. Auto + 'latest'), which
        # silently breaks continuation. float('nan') never equals itself -> new key each run.
        return float("nan")

    @classmethod
    def execute(
        cls,
        project_name: str = "Default_Project",
        mode: str = "Auto (首段全新 / 后续自动接续)",
        clip_selection: str = "latest",
        **kwargs
    ) -> io.NodeOutput:
        p_name = (project_name or "Default_Project").strip()

        # --- Helper: find clips from index OR by scanning disk ---
        def _find_clips(proj: str) -> List[Dict[str, Any]]:
            """Returns list of clip dicts. Tries index first, falls back to disk scan."""
            # Try the project index
            try:
                idx = load_project_index(proj)
                clips = filter_clips_by_kind(proj, idx.get("clips", []), "dual")
                if clips:
                    logger.info("[Dual Picker] Found %d clip(s) in index for '%s'", len(clips), proj)
                    return clips
            except Exception as e:
                logger.warning("[Dual Picker] Index load failed for '%s': %s", proj, e)

            # Fallback: scan project directory for clip folders with latent files
            from .clip_bin_manager import get_project_dir
            try:
                proj_dir = get_project_dir(proj)
                scanned = []
                if os.path.isdir(proj_dir):
                    for entry in sorted(os.listdir(proj_dir), reverse=True):
                        entry_path = os.path.join(proj_dir, entry)
                        if not os.path.isdir(entry_path) or entry.startswith("."):
                            continue
                        # Check if this is a valid dual clip folder (has at least one variant latent)
                        if clip_asset_kind(entry_path) == "dual":
                            meta_path = os.path.join(entry_path, "meta.json")
                            meta = {"clip_id": entry, "shot_tag": entry}
                            if os.path.isfile(meta_path):
                                try:
                                    with open(meta_path, "r", encoding="utf-8") as f:
                                        meta = json.load(f)
                                except Exception:
                                    pass
                            scanned.append(meta)
                if scanned:
                    logger.info("[Dual Picker] Found %d clip(s) via disk scan for '%s'", len(scanned), proj)
                return scanned
            except Exception as e:
                logger.warning("[Dual Picker] Disk scan failed for '%s': %s", proj, e)
                return []

        # --- Initial / Force Initial mode ---
        is_initial = mode.startswith("Force Initial")
        auto_latest = (clip_selection or "latest").strip().lower() in ("latest", "", "0", "auto", "default")
        if not is_initial and mode.startswith("Auto") and auto_latest:
            clips_check = _find_clips(p_name)
            if len(clips_check) == 0:
                is_initial = True

        if is_initial:
            logger.info("[Dual Picker] Initial generation for '%s' (no context).", p_name)
            card = create_placeholder_card("✨ First-segment mode", f"Project: {p_name} | no continuation source, generating from scratch")
            placeholder = pil_to_tensor(card)
            return io.NodeOutput(None, None, placeholder, placeholder, '[INITIAL]', p_name, '', ui={'images': []})

        # --- Strict mode with empty bin ---
        if mode.startswith("Strict"):
            if not _find_clips(p_name):
                raise ValueError(f"DualPicker: project '{p_name}' has no cards. Use Auto mode to generate the first segment.")

        # --- Resolve target clip ---
        clips = _find_clips(p_name)
        if not clips:
            raise ValueError(f"DualPicker: project '{p_name}' has no cards.")

        sel = (clip_selection or "latest").strip()
        if sel.lower() in ("latest", "", "0", "auto", "default"):
            target_clip_id = clips[0]["clip_id"]
        else:
            matched = [c for c in clips if sel in c.get("clip_id", "") or sel in c.get("shot_tag", "")]
            if not matched:
                raise ValueError("Dual Picker found no matching card in the current project; select one from the card list.")
            target_clip_id = matched[0]["clip_id"]
        logger.info("[Dual Picker] Resolved target: '%s' (from %d clips, sel='%s')", target_clip_id, len(clips), sel)

        # --- Load dual asset ---
        data = load_dual_clip_asset(p_name, target_clip_id)
        meta = data["meta"]
        variants = data["variants"]

        # Extract latents
        latent_a = variants.get("一采", {}).get("latent")
        latent_b = variants.get("二采", {}).get("latent")

        # Use first available variant's frames for display
        first_frame = None
        tail_frame = None
        for vname in ("一采", "二采"):
            v = variants.get(vname, {})
            if v.get("first_frame") is not None:
                first_frame = v["first_frame"]
                tail_frame = v.get("tail_frame")
                break

        if first_frame is None:
            card = create_placeholder_card(meta.get("shot_tag", "?"), f"{target_clip_id}")
            first_frame = pil_to_tensor(card)
            tail_frame = first_frame

        prompt_str = meta.get("prompt", "")
        variant_str = "+".join([v for v in ("一采", "二采") if variants.get(v, {}).get("has_latent", False)])
        logger.info("[Dual Picker] Loaded '%s' (%s) from '%s'", target_clip_id, variant_str, p_name)

        return io.NodeOutput(latent_a, latent_b, first_frame, tail_frame, target_clip_id, p_name, prompt_str, ui={'images': []})


NODE_LIST = [MiniMaxClipBinDualSaverNode, MiniMaxClipBinDualPickerNode]
