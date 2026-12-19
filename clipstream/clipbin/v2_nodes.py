"""「H3 片段选择 v2」and「H3 片段保存 v2」.

One Picker / Saver pair for both single-pass and two-pass workflows. Cards use the dual
folder layout, so the original Dual Picker and the Long Builder read them unchanged;
original single-Saver cards are read as 一采-only cards. The original four nodes stay
registered for old workflows.
"""
from __future__ import annotations

import logging
import json
import os
import shutil
import subprocess
import tempfile
from typing import Any, Dict, List, Optional

import torch
from comfy_api.latest import io
from PIL import Image

from ._shared import pack_av_latent
from .clip_bin_manager import (
    clip_asset_kind,
    create_placeholder_card,
    filter_clips_by_kind,
    get_project_dir,
    list_projects,
    load_clip_asset,
    load_project_index,
    pil_to_tensor,
    resolve_source_video_path,
    stage_card_category,
)
from .dual_manager import load_dual_clip_asset, save_dual_clip_asset, save_stage_asset
from .clip_stage import ClipStageError, check_second_size, get_stage_card, stage_parent
from .v2_core import (
    AUDIO_LENGTH_MAX,
    CONTEXT_LENGTHS,
    DEFAULT_AUDIO_LENGTH,
    DEFAULT_CONTEXT_LENGTH,
    LATEST,
    MODE_CONTINUE,
    MODE_NEW,
    MODES,
    FLOW_DUAL,
    FLOW_SINGLE,
    FLOWS,
    check_link,
    make_link,
    normalize_context,
    normalize_mode,
    normalize_passes,
    picker_status,
    resolve_target,
    saver_status,
    shot_label,
    video_variant,
)

logger = logging.getLogger("minimax_clip_bin_v2")
ClipLink = io.Custom("H3_CLIP_LINK")


def _cards(project: str, selection_kind: str = "v2", first_only=False) -> List[Dict[str, Any]]:
    """Newest first; dual cards plus original single-Saver cards (read as 一采 only)."""
    index = load_project_index(project)
    project_dir = get_project_dir(project)
    out = []
    for clip in filter_clips_by_kind(project, index.get("clips", []), selection_kind):
        folder = os.path.join(project_dir, clip["clip_id"])
        if selection_kind == "stage_dual":
            category = stage_card_category(folder, clip)
            if category != "dual" and not (first_only and category == "draft"):
                continue
            if first_only and not clip.get("variants", {}).get("一采", {}).get("has_latent"):
                continue
        out.append({**clip, "_kind": clip_asset_kind(folder)})
    if first_only:
        # Completing an earlier draft must not move the first-pass chain backwards.
        out.sort(key=lambda c: (c.get("created_at") or "", c["clip_id"]), reverse=True)
    return out


def _load(project: str, clip: Dict[str, Any], first_only=False):
    """(latent_一采, latent_二采, tail frame tensor or None) for one card."""
    if clip.get("_kind") == "single":
        video, audio, tail, _first, _meta = load_clip_asset(project, clip["clip_id"])
        return pack_av_latent(video, audio), None, tail
    data = (load_dual_clip_asset(project, clip["clip_id"], variants=("一采",))
            if first_only else load_dual_clip_asset(project, clip["clip_id"]))
    first = data["variants"].get("一采", {})
    second = data["variants"].get("二采", {})
    tail = second.get("tail_frame") if second.get("tail_frame") is not None else first.get("tail_frame")
    return first.get("latent"), second.get("latent"), tail


class H3ClipPickerV2(io.ComfyNode):
    @classmethod
    def define_schema(cls) -> io.Schema:
        projects = list_projects()
        return io.Schema(
            node_id="MiniMaxClipPickerV2",
            display_name="H3 Clip Picker v2",
            category="MiniMaxH3/ClipStream",
            description="Picks a previous segment from the project library as the continuation source. Works for first-pass and second-pass workflows; the 2nd-pass continuation output can stay unconnected when only the first pass runs.",
            inputs=[
                io.String.Input("project_name", default=projects[0] if projects else "Default_Project",
                                display_name="Project"),
                io.Combo.Input("mode", options=MODES, default=MODE_CONTINUE, display_name="Mode",
                               tooltip="接续前段 (continue previous): keep generating after the selected clip (latest by default); an empty library falls back to a new segment.\n"
                                       "全新段落 (new segment): continue from nothing and generate from scratch."),
                io.String.Input("clip_selection", default=LATEST, display_name="Continuation clip",
                                tooltip="latest = follow latest (always continue the newest segment); any other value = pinned to the segment selected on the card wall."),
                io.Combo.Input("passes", options=FLOWS, default=FLOW_DUAL, display_name="Workflow",
                               tooltip="Pick the one matching your workflow:\n"
                                       "双采 (dual pass): first pass + second-pass upscale workflows (e.g. the 万物皆可接续 workflow); both continuation outputs are used and both passes are saved.\n"
                                       "单采 (single pass): workflows that sample once; only the first-pass continuation is used and only the first pass is saved."),
                io.Combo.Input("context_length", options=CONTEXT_LENGTHS, default=DEFAULT_CONTEXT_LENGTH, optional=True,
                               display_name="Overlap frames",
                               tooltip="How many frames from the end of the previous segment are carried over and pinned at the start of this one; they are trimmed after decoding.\n"
                                       "Once the continuation info is connected to Motion Context, every Motion Context uses this value; no need to set each one.\n"
                                       "5 is barely coherent, 22 is nearly seamless (recommended), 39 / 56 give steadier motion but trim 1.6 / 2.3 s more per segment."),
                io.Boolean.Input("enable_audio_context", default=False, optional=True, display_name="Audio continuation",
                                 tooltip="When on, the audio at the end of the previous segment is carried over too, so music and ambience join up."),
                io.Int.Input("audio_context_length", default=DEFAULT_AUDIO_LENGTH, min=0, max=AUDIO_LENGTH_MAX, optional=True,
                             display_name="Audio frames",
                             tooltip="How many frames of audio are carried over (counted at 24 fps); only used when audio continuation is on. 0 = same as overlap frames.\n"
                                     "Longer keeps the music more continuous but makes the audio at each join slightly more muffled. Multiples of 3 land exactly on the audio grid."),
            ],
            outputs=[
                io.Latent.Output(display_name="1st-pass continuation",
                                 tooltip="Connect to context_latent of the first-pass Motion Context. Empty for a new segment."),
                io.Latent.Output(display_name="2nd-pass continuation",
                                 tooltip="Connect to context_latent of the second-pass Motion Context. Not needed in single-pass workflows."),
                ClipLink.Output(display_name="Continuation info",
                                tooltip="Connect to 'H3 Clip Saver v2': saving then goes to the same project and records which segment it continues.\n"
                                        "Also connect to 'Continuation settings' on each Motion Context: overlap frames and audio continuation all use the settings here."),
                io.Image.Output(display_name="Tail frame", tooltip="The last frame of the previous segment; a placeholder image for a new segment."),
            ],
        )

    @classmethod
    def fingerprint_inputs(cls, **kwargs):
        return float("nan")  # reads mutable disk state every run

    @classmethod
    def execute(cls, project_name="Default_Project", mode=MODE_CONTINUE, clip_selection=LATEST,
                passes=FLOW_DUAL, context_length=DEFAULT_CONTEXT_LENGTH, enable_audio_context=False,
                audio_context_length=DEFAULT_AUDIO_LENGTH) -> io.NodeOutput:
        return cls._pick(project_name, mode, clip_selection, passes, context_length, enable_audio_context,
                         audio_context_length)

    @classmethod
    def _pick(cls, project_name, mode, clip_selection, passes, context_length, enable_audio_context,
              audio_context_length, selection_kind="v2", second_size=None, first_only=False):
        project = (project_name or "Default_Project").strip()
        mode = normalize_mode(mode)
        passes = normalize_passes(passes)
        context = normalize_context(context_length, enable_audio_context, audio_context_length)
        target = None
        empty_fallback = False
        if mode == MODE_CONTINUE:
            cards = _cards(project, selection_kind, first_only) if first_only else _cards(project, selection_kind)
            if not cards and selection_kind != "v2" and clip_selection not in ("", LATEST):
                raise ValueError("The pinned continuation clip is not in the current workflow's clip library. Select again, or turn on 'Follow latest'.")
            target = resolve_target(cards, clip_selection)
            empty_fallback = target is None
        if second_size:
            check_second_size(target, second_size)
        if target is None:
            status = picker_status(project, mode, None, empty_fallback, False, passes)
            placeholder = pil_to_tensor(create_placeholder_card("全新段落", project))
            link = make_link(project, MODE_NEW, None, status, passes, context)
            return io.NodeOutput(None, None, link, placeholder,
                                 ui={"h3_clip_v2": [{"status": status, "target": "", "empty": empty_fallback}]})
        latent_a, latent_b, tail = _load(project, target, first_only=True) if first_only else _load(project, target)
        if first_only and latent_a is None:
            raise ValueError("The previous segment's first-pass latent is unavailable; select the continuation clip again.")
        if passes == FLOW_SINGLE:
            latent_b = None
        status = picker_status(project, mode, target, False, latent_b is None,
                               FLOW_SINGLE if first_only else passes)
        if tail is None:
            tail = pil_to_tensor(create_placeholder_card(shot_label(target), "Tail frame"))
        link = make_link(project, MODE_CONTINUE, target, status, passes, context)
        logger.info("[Clip Picker v2] %s", status)
        return io.NodeOutput(latent_a, latent_b, link, tail,
                             ui={"h3_clip_v2": [{"status": status, "target": target["clip_id"],
                                                 "missing_second": not first_only and passes == FLOW_DUAL and latent_b is None}]})


def _video_frames(path: str):
    """First and last frame of a video file as PIL images, via ffmpeg. (None, None) on failure."""
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg or not path or not os.path.isfile(path):
        return None, None
    folder = tempfile.mkdtemp(prefix="h3_clip_v2_")
    try:
        first = os.path.join(folder, "first.png")
        last = os.path.join(folder, "last.png")
        flags = {"creationflags": subprocess.CREATE_NO_WINDOW} if os.name == "nt" else {}
        subprocess.run([ffmpeg, "-v", "error", "-y", "-i", path, "-frames:v", "1", first],
                       check=False, timeout=60, **flags)
        subprocess.run([ffmpeg, "-v", "error", "-y", "-sseof", "-0.5", "-i", path, "-update", "1", last],
                       check=False, timeout=60, **flags)
        images = []
        for file in (first, last):
            images.append(Image.open(file).convert("RGB").copy() if os.path.isfile(file) else None)
        return images[0], images[1] or images[0]
    finally:
        shutil.rmtree(folder, ignore_errors=True)


def _frames_tensor(first, last):
    if first is None:
        return None
    a = pil_to_tensor(first)
    b = pil_to_tensor(last.resize(first.size) if last is not None and last.size != first.size else (last or first))
    return torch.cat([a, b], dim=0)


class H3ClipSaverV2(io.ComfyNode):
    @classmethod
    def define_schema(cls) -> io.Schema:
        return io.Schema(
            node_id="MiniMaxClipSaverV2",
            display_name="H3 Clip Saver v2",
            category="MiniMaxH3/ClipStream",
            is_output_node=True,
            description="Stores this segment in the project library. With the continuation info of Clip Picker v2 connected, the project and continuation source follow automatically.",
            inputs=[
                ClipLink.Input("link", display_name="Continuation info",
                               tooltip="Connect the continuation info from 'H3 Clip Picker v2'."),
                io.Latent.Input("latent_1", display_name="1st-pass latent",
                                tooltip="Output of the first-pass sampler (needed to continue the next segment)."),
                io.Latent.Input("latent_2", optional=True, display_name="2nd-pass latent",
                                tooltip="Output of the second-pass sampler. Not needed when the Clip Picker v2 workflow is 单采 (single pass); it is not saved even if connected."),
                io.AnyType.Input("video", optional=True, display_name="Final video",
                                 tooltip="Connect the Filenames of Video Combine (or a video path). First/last frames and the cover are taken from the video; "
                                         "it counts as the second-pass video in dual-pass workflows and as the first-pass video in single-pass workflows."),
                io.Image.Input("images", optional=True, display_name="Frames",
                               tooltip="Used when no final video is connected: the decoded frames are encoded together with the audio into an archived video."),
                io.Audio.Input("audio", optional=True, display_name="Audio",
                               tooltip="Used together with 'Frames'."),
                io.String.Input("prompt", optional=True, default="", force_input=True, display_name="Prompt",
                                tooltip="The prompt used for this segment, stored in the card for review."),
                io.String.Input("shot_tag", default="Auto", display_name="Shot name",
                                tooltip="Auto = automatic numbering (Shot 1, Shot 2…); or write your own, e.g. 'Hero looks back'."),
            ],
            outputs=[io.String.Output(display_name="Clip ID")],
        )

    @classmethod
    def execute(cls, link, latent_1, latent_2=None, video=None, images=None, audio=None, prompt="",
                shot_tag="Auto") -> io.NodeOutput:
        link = check_link(link)
        if latent_1 is None:
            raise ValueError("H3 Clip Saver v2: no first-pass latent received.")
        project = str(link["project"]).strip()
        passes = normalize_passes(link.get("passes"))
        plan = link.get("stage_plan")
        stage = plan["stage"] if plan else ""
        if passes == FLOW_SINGLE or stage == "first":
            latent_2 = None
        elif latent_2 is None:
            raise ValueError("H3 Clip Saver v2: the Clip Picker v2 workflow is 双采 (dual pass), but no second-pass latent is connected. "
                             "For workflows that sample once, switch the Clip Picker v2 workflow to 单采 (single pass).")
        variant = "一采" if stage == "first" else video_variant(passes)
        path = resolve_source_video_path(video) if video not in (None, "") else None
        frames = _frames_tensor(*_video_frames(path)) if path else None
        kwargs = {"video_file_name_a": "", "video_file_name_b": "", "images_a": None, "images_b": None,
                  "audio_a": None, "audio_b": None}
        key = "b" if variant == "二采" else "a"
        if path:
            kwargs[f"video_file_name_{key}"] = path
            kwargs[f"images_{key}"] = frames  # keyframes and preview; the file itself is copied
        elif images is not None:
            kwargs[f"images_{key}"] = images
            kwargs[f"audio_{key}"] = audio
        tag = (shot_tag or "").strip()
        kwargs.update(
            latent_a=latent_1, latent_b=latent_2, project_name=project,
            shot_tag="Auto" if not tag or tag.lower().startswith("auto") else tag,
            prompt=prompt if isinstance(prompt, str) else str(prompt or ""),
            parent_clip_id=link.get("parent_clip_id") or "[INITIAL]",
            save_video=True)
        if plan:
            meta = save_stage_asset(plan=plan, context=link["context"], workflow_mode=passes, **kwargs)
        else:
            meta, _clip_dir, _preview = save_dual_clip_asset(workflow_mode=passes, **kwargs)
        status = (f"{meta.shot_tag} saved as first-pass draft" if stage == "first" else
                  f"{meta.shot_tag} second pass done" if stage == "second" else
                  saver_status(meta.shot_tag, link, meta.variant_labels))
        logger.info("[Clip Saver v2] %s in '%s'", status, project)
        return io.NodeOutput(meta.clip_id, ui={"h3_clip_v2": [{"status": status, "clip_id": meta.clip_id,
                                                              "project": project, "stage": stage}]})


class H3ClipStagePicker(H3ClipPickerV2):
    supports_motion_v2 = False

    @classmethod
    def define_schema(cls):
        schema = super().define_schema()
        schema.node_id = "MiniMaxClipStagePicker"
        schema.description = "Picks the continuation clip for the reroll workflow, or runs only the second pass from a saved first-pass draft."
        schema.inputs.extend([
            io.Boolean.Input("draft_only", default=False, optional=True, display_name="First pass only"),
            io.String.Input("refine_clip", default="", optional=True, display_name="2nd-pass card"),
            io.String.Input("refine_revision", default="", optional=True, display_name="2nd-pass card revision"),
            io.String.Input("stage_plan", default="", optional=True, display_name="Reroll execution plan"),
        ])
        schema.outputs.append(io.Latent.Output(display_name="Saved 1st pass", tooltip="Used automatically by the reroll workflow when only the second pass runs."))
        return schema

    @classmethod
    def execute(cls, project_name="Default_Project", mode=MODE_CONTINUE, clip_selection=LATEST,
                passes=FLOW_DUAL, context_length=DEFAULT_CONTEXT_LENGTH, enable_audio_context=False,
                audio_context_length=DEFAULT_AUDIO_LENGTH, draft_only=False, refine_clip="", refine_revision="",
                stage_plan=""):
        if not stage_plan:
            raise ValueError("Reroll scheduling is not enabled; the job was stopped. Restart ComfyUI running the current Toolbox version.")
        plan = json.loads(stage_plan)
        project = (project_name or "Default_Project").strip()
        if plan["stage"] == "second":
            card = get_stage_card(project, plan["clip_id"], plan["revision"])
            context = card.get("stage_context") or normalize_context()
            if not cls.supports_motion_v2 and (context.get("hold_mode") == "masked" or context.get("geiru_drop")
                    or any(p.get("hold_mode") == "masked" or p.get("geiru_drop")
                           for p in context.get("motion_passes", {}).values())):
                raise ValueError("This card uses Motion Context V2; use the V2 workflow to run its second pass.")
            parent = stage_parent(project, card)
            if plan.get("second_size"):
                check_second_size(parent, plan["second_size"])
            prior = _load(project, {**parent, "_kind": "dual"}) if parent else (None, None, None)
            if parent and prior[1] is None:
                raise ValueError("The previous segment's second-pass latent is unavailable; the job was stopped.")
            data = load_dual_clip_asset(project, card["clip_id"], variants=("一采",), frames=False)
            latent = data["variants"]["一采"]["latent"]
            if latent is None:
                raise ValueError("This card's first-pass latent is unavailable.")
            status = f"2nd pass only · {shot_label(card)}"
            link = make_link(project, MODE_CONTINUE if parent else MODE_NEW, parent, status, FLOW_DUAL, context)
            link["stage_plan"] = plan
            tail = prior[2] if prior[2] is not None else pil_to_tensor(create_placeholder_card("2nd pass only", project))
            return io.NodeOutput(prior[0], prior[1], link, tail, latent,
                                 ui={"h3_clip_v2": [{"status": status, "stage": "second"}]})
        kind = "stage_single" if plan["stage"] == "single" else "stage_dual"
        result = cls._pick(project, mode, clip_selection, passes, context_length, enable_audio_context,
                           audio_context_length, kind, plan.get("second_size"), first_only=plan["stage"] == "first")
        a, b, link, tail = result.args
        link["stage_plan"] = plan
        return io.NodeOutput(a, b, link, tail, None, ui=result.ui)


class H3ClipStagePickerMotionV2(H3ClipStagePicker):
    supports_motion_v2 = True

    @classmethod
    def define_schema(cls):
        schema = super().define_schema()
        schema.node_id = "MiniMaxClipStagePickerMotionV2"
        schema.display_name = "H3 Clip Picker · Motion Context V2"
        schema.inputs.extend([
            io.Combo.Input("hold_mode", options=["pinned", "masked"], default="pinned", optional=True,
                           display_name="Continuation mode"),
            io.Boolean.Input("geiru_drop", default=False, optional=True, display_name="Trim last 17 frames on export",
                             tooltip="Trims the current clip only. The next segment reads the tail-trim state saved in the parent card; old cards already exported are not rewritten."),
        ])
        return schema

    @classmethod
    def execute(cls, hold_mode="pinned", geiru_drop=False, **kwargs):
        result = super().execute(**kwargs)
        link = result.args[2]
        if link["stage_plan"]["stage"] != "second":
            link["context"].update(hold_mode=hold_mode, geiru_drop=bool(geiru_drop))
        if link["stage_plan"].get("motion_passes"):
            link["context"] = {**link["context"], "motion_passes": {
                **link["context"].get("motion_passes", {}), **link["stage_plan"]["motion_passes"],
            }}
        return result


class H3ClipStageSaver(H3ClipSaverV2):
    @classmethod
    def define_schema(cls):
        schema = super().define_schema()
        schema.node_id = "MiniMaxClipStageSaver"
        schema.inputs.append(io.AnyType.Input("draft_video", optional=True, display_name="1st-pass preview video"))
        return schema

    @classmethod
    def execute(cls, link, draft_video=None, **kwargs):
        if not check_link(link).get("stage_plan"):
            raise ValueError("This saver node must be used with the new reroll workflow.")
        return super().execute(link, **kwargs)


NODE_LIST = [H3ClipPickerV2, H3ClipSaverV2]
STAGE_NODES = [H3ClipStagePicker, H3ClipStagePickerMotionV2, H3ClipStageSaver, ClipStageError]
