"""Clip Bin nodes: a visual, searchable media pool of MiniMax H3 clips.

These nodes reuse the original PrefixStream Clip Bin (Saver + Picker) but are
decoupled from its continuation engine. They archive each generated clip's
joint AV latent plus preview card, shot tag and lineage, and load a
chosen clip back out as an H3 AV latent that the Motion-Context engine can
consume as ``context_latent``.
"""

# Modified by RAFOLIE on 2026-09-28: native ComfyUI V3 schema and execution.
from comfy_api.latest import io

import os
import logging
from typing import Any, Dict, Optional

import torch

from ._shared import (
    _unpack_latent,
    pack_av_latent,
    latent_steps_to_pixel_frames,
    _standardize_image_tensor,
    _standardize_audio_dict,
)
from .clip_bin_manager import (
    save_clip_asset,
    load_clip_asset,
    load_project_index,
    filter_clips_by_kind,
    list_projects,
    pil_to_tensor,
    create_placeholder_card,
)

logger = logging.getLogger("minimax_clip_bin")








class MiniMaxClipBinSaverNode(io.ComfyNode):
    """Saves a unified MiniMax H3 AV Latent into the Clip Bin media pool with keyframes, preview card, and rich metadata."""

    @classmethod
    def define_schema(cls) -> io.Schema:
        return io.Schema(
            node_id='MiniMaxClipBinSaver',
            display_name='MiniMax H3 Clip Bin Saver (Media Pool)',
            category='MiniMaxH3/ClipStream',
            is_output_node=True,
            inputs=[
                io.Latent.Input('latent', tooltip='[Core audio-video latent] Native joint audio-video latent from the sampler (supports the official MiniMax H3 NestedTensor with full video and audio latents)'),
                io.String.Input('project_name', default='Default_Project', tooltip='[Project / shot bin name] The project library this shot is archived into (e.g. Sci-fi Short, Ad Scene 1). Material is fully isolated between projects, so separate stories are managed independently'),
                io.String.Input('shot_tag', default='Auto (自动编号)', tooltip="[Shot tag / note] Shot number or a short action description (e.g. 'Shot 1', 'Hero looks back', 'Wide establishing shot'). With 'Auto (自动编号)' the next number after the highest standard-card Shot number in the project is used: Shot 1, Shot 2..."),
                io.Image.Input('images', optional=True, tooltip='[Rendered frames] Connect the decoded frames of this clip (from VAEDecode or Trim). The real first and last frames are captured automatically to build a side-by-side thumbnail card.'),
                io.Audio.Input('audio', optional=True, tooltip='[Audio stream] Connect the audio of this clip (from Trim or VAEDecodeAudio). It is muxed as the audio track when the MP4 is encoded and saved'),
                io.String.Input('prompt', optional=True, default='', tooltip='[Positive prompt] Connect the input text (Input Text/Prompt). Saved to meta.json so the shot content can be reviewed and used as continuation reference later'),
                io.String.Input('parent_clip_id', optional=True, default='', tooltip='[Parent shot lineage ID] Connect the clip_id output of the previous Clip Bin Picker. Records branch history and lineage in the metadata'),
                io.AnyType.Input('video_file_name', optional=True, tooltip='[Linked video file] Connect the Filenames output of the video save node (VHS_VideoCombine), or type the MP4 file name; the video is archived into the asset pack automatically'),
                io.Boolean.Input('save_video', optional=True, default=True, tooltip='[Archive full video] Whether to archive or encode the full MP4 inside the asset pack. When on, the Clip Bin Picker gallery supports hover playback and an audio-video preview popup.'),
            ],
            outputs=[
                io.String.Output(display_name='clip_id'),
                io.Image.Output(display_name='preview_image'),
                io.String.Output(display_name='bin_path'),
            ],
        )


    @classmethod
    def execute(
        cls,
        latent: Dict[str, Any],
        project_name: str = "Default_Project",
        shot_tag: str = "Auto (自动编号)",
        images: Optional[torch.Tensor] = None,
        audio: Optional[Dict[str, Any]] = None,
        prompt: str = "",
        parent_clip_id: str = "",
        video_file_name: Any = "",
        save_video: bool = True,
        **kwargs
    ) -> io.NodeOutput:
        if latent is None:
            raise ValueError("MiniMaxClipBinSaver: 'latent' input is required.")

        video, audio_lat = _unpack_latent(latent)
        if video is None:
            raise ValueError("MiniMaxClipBinSaver: latent contains no video samples.")

        images = _standardize_image_tensor(images)
        audio = _standardize_audio_dict(audio)

        actual_shot = (shot_tag or "").strip()

        # Handle video_file_name if passed as list/tuple from VHS_VideoCombine Filenames
        resolved_video_name = ""
        def _extract_filename(val: Any) -> str:
            if isinstance(val, (list, tuple)):
                if not val:
                    return ""
                # Prioritize video extensions in list/tuple
                for item in val:
                    if isinstance(item, (list, tuple)):
                        extracted = _extract_filename(item)
                        if extracted and any(extracted.lower().endswith(e) for e in (".mp4", ".webm", ".mov", ".mkv")):
                            return extracted
                    elif isinstance(item, str) and any(item.lower().endswith(e) for e in (".mp4", ".webm", ".mov", ".mkv")):
                        return item.strip()
                return _extract_filename(val[-1])
            s = str(val).strip()
            return s if s.lower() not in ("true", "false", "none") else ""

        if video_file_name is not None:
            resolved_video_name = _extract_filename(video_file_name)
            # If it's a full path, keep basename for friendly display
            if resolved_video_name:
                resolved_video_name = os.path.basename(resolved_video_name)

        meta_obj, clip_dir, preview_pil = save_clip_asset(
            video_tensor=video,
            audio_tensor=audio_lat,
            images=images,
            project_name=project_name,
            shot_tag=actual_shot,
            prompt=prompt if isinstance(prompt, str) else str(prompt),
            parent_clip_id=parent_clip_id if isinstance(parent_clip_id, str) else str(parent_clip_id),
            associated_video_path=resolved_video_name,
            raw_video_source=video_file_name,
            audio_dict=audio,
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

        logger.info("[Clip Bin Saver] Stored clip '%s' in '%s' (%s frames | tag: %s | video: '%s')",
                    meta_obj.clip_id, project_name, meta_obj.frames, meta_obj.shot_tag, resolved_video_name)

        return io.NodeOutput(meta_obj.clip_id, preview_tensor, clip_dir, ui={'images': ui_images})


class MiniMaxClipBinPickerNode(io.ComfyNode):
    """Visually browses and loads clips from the Clip Bin, with a three-mode switch (Auto / Force Initial / Strict Chaining)."""

    @classmethod
    def define_schema(cls) -> io.Schema:
        projects = list_projects()
        default_proj = projects[0] if projects else 'Default_Project'
        return io.Schema(
            node_id='MiniMaxClipBinPicker',
            display_name='MiniMax H3 Clip Bin Picker (Gallery Loader)',
            category='MiniMaxH3/ClipStream',
            inputs=[
                io.String.Input('project_name', default=default_proj, tooltip='[Project library] Reads only cards saved by the standard Clip Bin Saver. This is the project folder name (e.g. Default_Project). Existing project names are listed in the ComfyUI console'),
                io.Combo.Input('mode', options=['Auto (首段全新 / 后续自动接续)', 'Force Initial (强制新建首段，无上下文)', 'Strict Chaining (必须接续指定或最新镜头)'], default='Auto (首段全新 / 后续自动接续)', tooltip='[Run mode]\n• Auto (strongly recommended): an empty project library generates a brand-new first segment; later runs continue from the previous segment automatically, with no rewiring or manual steps.\n• Force Initial: force a new first segment and ignore all history in the library.\n• Strict Chaining: strict continuation; errors out when the library has no shots'),
                io.String.Input('clip_selection', default='latest', tooltip="[Shot selection]\n• 'latest' (default): continue seamlessly from the newest shot\n• a clip_id (e.g. clip_20260908...): jump back to a specific earlier shot and start a new branch\n• a shot name: match by shot tag"),
            ],
            outputs=[
                io.Latent.Output(display_name='latent'),
                io.Image.Output(display_name='tail_frame'),
                io.Image.Output(display_name='first_frame'),
                io.String.Output(display_name='prompt'),
                io.String.Output(display_name='clip_id'),
                io.String.Output(display_name='project_name'),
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

        idx = load_project_index(p_name)
        clips = filter_clips_by_kind(p_name, idx.get("clips", []), "single")

        # Initial (no-context) generation: Force Initial, or Auto with an empty bin.
        selection = (clip_selection or "latest").strip().lower()
        auto_latest = selection in ("latest", "", "0", "auto", "default")
        is_initial_mode = mode.startswith("Force Initial") or (
            mode.startswith("Auto") and not clips and auto_latest)

        if is_initial_mode:
            logger.info("[Clip Bin Picker] Initial generation for project '%s' (mode: %s).", p_name, mode)
            card = create_placeholder_card("✨ Initial Clip Mode", f"Project: {p_name} | Ready for First Clip (No Context)")
            placeholder_tensor = pil_to_tensor(card)
            return io.NodeOutput(None, placeholder_tensor, placeholder_tensor, '', '[INITIAL_GENERATION]', p_name, ui={'images': []})

        # Strict Chaining with an empty bin -> loud failure.
        if not clips:
            raise ValueError(f"MiniMaxClipBinPicker: No clips found in project '{p_name}'. "
                             f"Switch mode to 'Auto' to generate the first clip.")

        sel = (clip_selection or "latest").strip()
        if sel.lower() in ("latest", "", "0", "auto", "default"):
            target_clip = clips[0]
            target_clip_id = target_clip["clip_id"]
        else:
            # Substring / exact match
            matched = [c for c in clips if sel in c.get("clip_id", "") or sel in c.get("shot_tag", "")]
            if matched:
                target_clip_id = matched[0]["clip_id"]
            else:
                raise ValueError("The standard Picker found no matching card in the current project; select one from the card list.")

        video, audio, tail_tensor, first_tensor, meta_dict = load_clip_asset(p_name, target_clip_id)
        out_latent = pack_av_latent(video, audio)

        prompt_str = meta_dict.get("prompt", "")
        frames = meta_dict.get("frames", latent_steps_to_pixel_frames(video.shape[2]))
        logger.info("[Clip Bin Picker] Loaded clip '%s' (%s frames | tag: '%s')",
                    target_clip_id, frames, meta_dict.get("shot_tag", ""))

        return io.NodeOutput(out_latent, tail_tensor, first_tensor, prompt_str, target_clip_id, p_name, ui={'images': []})


NODE_LIST = [MiniMaxClipBinSaverNode, MiniMaxClipBinPickerNode]
