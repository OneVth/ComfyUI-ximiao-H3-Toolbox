"""Independent v2 producers: file streaming, bounded memory, stable v1 untouched."""
from __future__ import annotations

import os
import shutil

import torch
from comfy_api.latest import io

from ..core.frame_rate import PLAYBACK_SPEED_OPTIONS, iter_slowed_frames, parse_playback_speed
from ..core.h3_grid import fixed_slice_frames
from ..core.models import WorkingVideoConfig
from ..core.segmentation import compute_segment_duration_frames
from ..core.smart_split import (
    DEFAULT_SENSITIVITY,
    SENSITIVITY_THRESHOLDS,
    _post_process,
    _prepare_analysis_frames,
    _process_frame,
    _require_detector,
    _to_bgr_uint8,
    assert_lossless,
    build_smart_segments,
)
from ..core.stream_segments import iter_fixed_segment_batches, iter_smart_segment_batches
from .segment_store import (
    DEFAULT_PROJECT, delete_segments_after, normalize_save_dtype, save_segment,
    set_project_playback_meta,
)
from .stream_video import decode_audio_range, iter_video_frames, silent_audio, stack_uint8
from .video_decode import TARGET_FPS, probe_video
from .video_loader_node import list_input_videos, resolve_video_path


def _source_inputs():
    return [
        io.Combo.Input("video", options=list_input_videos() or [""],
                       tooltip="Pick a video inside input, or use the full path below; the file is decoded in batches at run time, without building a full-length IMAGE."),
        io.String.Input("custom_path", default="",
                        placeholder="Optional: paste a full local path (overrides the list above)"),
    ]


def _outputs():
    return [
        io.Image.Output(display_name="IMAGE"),
        io.Audio.Output(display_name="AUDIO"),
        io.Int.Output(display_name="frame_count"),
        io.Int.Output(display_name="total_segments"),
    ]


def _playback_inputs():
    return [
        io.Combo.Input("playback_speed", options=list(PLAYBACK_SPEED_OPTIONS), default="1.0x",
                       tooltip="Slow-motion factor for the reference video: slowed first, then split; frames are duplicated, not interpolated. 1.0x keeps the original behavior"),
        io.Float.Input("playback_speed_custom", optional=True, default=1.0,
                       min=0.1, max=1.0, step=0.1,
                       tooltip="Only applies when playback speed is custom, e.g. 0.6 means 60% of the original speed"),
    ]


def _playback_metadata(info, speed, speed_option, motion_context_frames, smart=False):
    metadata = {
        "playback_speed": float(speed),
        "speed_option": str(speed_option),
        "source_fps": float(info.get("source_fps") or TARGET_FPS),
        "working_fps": int(TARGET_FPS),
        "source_duration_sec": round(float(info.get("duration_sec") or 0), 4),
        "motion_context_frames": int(motion_context_frames),
    }
    if smart:
        metadata["segmentation_method"] = "smart"
    return metadata


def _target_size(info, scale_percent):
    working = WorkingVideoConfig(
        target_fps=TARGET_FPS,
        scale_percent=scale_percent if scale_percent < 100.0 else None,
    )
    return working.compute_working_dimensions(info["width"], info["height"])


def _notify(project, saved_ids):
    if not saved_ids:
        return
    import server
    prompt_server = getattr(server.PromptServer, "instance", None)
    if prompt_server is not None:
        prompt_server.send_sync("amiaomiao_h3/lvm/changed", {
            "project": project, "segments": saved_ids,
        })


def _run_batches(
    path,
    batches,
    segment_id,
    project_name,
    save_enabled,
    save_preview_mp4,
    save_dtype,
    smart=False,
    playback=None,
    playback_stats=None,
):
    project = project_name if str(project_name or "").strip() else DEFAULT_PROJECT
    playback = dict(playback or {"playback_speed": 1.0})
    speed = float(playback["playback_speed"])
    selected = None
    saved_ids = []
    total = 0
    processed_frames = 0
    previews = 0
    for meta, frames in batches:
        total += 1
        processed_frames = max(processed_frames, int(meta["main_end"]))
        number = int(meta["segment_id"]) + 1
        video = stack_uint8(frames)
        audio = decode_audio_range(
            path, meta["extract_start"], meta["extract_frames"], playback_speed=speed)
        if audio is None:
            audio = silent_audio(meta["extract_frames"])
        if save_enabled:
            extra = {
                "main_start": meta["main_start"],
                "main_end": meta["main_end"],
                "main_frames": meta["main_frames"],
                "context_frames": meta["context_frames"],
                "playback_speed": speed,
            }
            if smart:
                extra.update({"segmentation_method": "smart", "scene_id": meta["scene_id"]})
            try:
                saved = save_segment(
                    project=project,
                    seg_index_1based=number,
                    video=video,
                    audio=audio,
                    fps=TARGET_FPS,
                    save_mp4=save_preview_mp4,
                    save_dtype=save_dtype,
                    thumbnail_frame=meta["context_frames"] if smart else 0,
                    meta=extra,
                )
                if save_preview_mp4 and segment_id is None and saved["has_mp4"]:
                    previews += 1
                saved_ids.append(number)
            except Exception as exc:
                raise RuntimeError(
                    f"H3 v2: project '{project}': failed to save clip #{number}. "
                    "Check disk space, write permission and file locks; this save did not complete."
                ) from exc
        if number == segment_id:
            selected = (video, audio)
    if total == 0:
        raise ValueError("H3 v2: the input video has no decodable frames.")
    if segment_id is not None and selected is None:
        raise ValueError(f"segment_id={segment_id} is out of range [1, {total}].")
    if save_enabled:
        source_frames = int((playback_stats or {}).get("source_frames") or
                            max(1, int(round(processed_frames * speed))))
        playback.update({
            "source_frames": source_frames,
            "processed_frames": int(processed_frames),
            "processed_duration_sec": round(processed_frames / float(TARGET_FPS), 4),
        })
        set_project_playback_meta(project, playback)
        try:
            removed = delete_segments_after(project, total)
            if removed:
                print(f"[H3 v2] re-cut cleanup: removed stale segments {removed} from '{project}'")
        except Exception as exc:
            print(f"[H3 v2] WARNING: re-cut cleanup failed for '{project}': {exc}")
        _notify(project, saved_ids)
        print(f"[H3 v2] saved {total} streaming segments -> '{project}' "
              f"({normalize_save_dtype(save_dtype)})")
    if segment_id is None:
        return io.NodeOutput(ui={"segments": total, "previews": previews})
    video, audio = selected
    result = video.to(torch.float32).div(255.0)
    return io.NodeOutput(result, audio, int(result.shape[0]), total)


def _detect_file_cuts(path, sensitivity, estimated_total=0,
                      playback_speed=1.0, playback_stats=None):
    """First Smart v2 pass: one small analysis frame at a time, never the full tensor."""
    AdaptiveDetector, FrameTimecode = _require_detector()
    key = str(sensitivity or DEFAULT_SENSITIVITY).strip().lower()
    if key not in SENSITIVITY_THRESHOLDS:
        key = DEFAULT_SENSITIVITY
    threshold = SENSITIVITY_THRESHOLDS[key]
    detector = AdaptiveDetector(adaptive_threshold=float(threshold))
    cuts = []
    total = 0
    analysis = "unknown"
    frames = iter_slowed_frames(
        iter_video_frames(path), playback_speed, stats=playback_stats)
    for frame in frames:
        source = frame.to(torch.float32).div(255.0).unsqueeze(0)
        resized = _prepare_analysis_frames(source, 1)
        analysis = f"{int(resized.shape[2])}x{int(resized.shape[1])}"
        new_cuts = _process_frame(
            detector, FrameTimecode, total, _to_bgr_uint8(resized[0]),
            max(int(estimated_total), total + 1), TARGET_FPS)
        cuts.extend(int(cut.get_frames()) for cut in new_cuts)
        total += 1
    if total:
        cuts.extend(int(cut.get_frames()) for cut in _post_process(
            detector, FrameTimecode, total, TARGET_FPS))
    interior = sorted({cut for cut in cuts if 0 < cut < total})
    meta = {
        "method": "pyscenedetect_adaptive_stream",
        "detector": "AdaptiveDetector",
        "sensitivity": key,
        "adaptive_threshold": threshold,
        "min_scene_len": int(getattr(detector, "min_scene_len", 0) or 0),
        "analysis_size": analysis,
        "cut_count": len(interior),
        "scene_count": len(interior) + 1 if total else 0,
    }
    return total, interior, meta


class _V2Schema:
    @classmethod
    def validate_inputs(cls, video="", custom_path="", **kwargs):
        try:
            resolve_video_path(video, custom_path)
        except (OSError, ValueError) as exc:
            return str(exc)
        return True

    @classmethod
    def fingerprint_inputs(cls, save_enabled=True, **kwargs):
        if save_enabled:
            return float("nan")
        try:
            path = resolve_video_path(kwargs.get("video"), kwargs.get("custom_path"))
            stat = os.stat(path)
            return (path, stat.st_mtime_ns, stat.st_size, repr(sorted(kwargs.items())))
        except (OSError, ValueError):
            return repr(sorted(kwargs.items()))


class H3LongVideoManagerV2(_V2Schema, io.ComfyNode):
    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id="H3 Long Video Manager v2",
            display_name="H3 Long Video Manager v2",
            category="H3/Video",
            description="Streaming fixed-length split: reads the video straight from disk and saves clip by clip, so memory does not grow with the source length; the stable v1 is unchanged.",
            is_output_node=True,
            inputs=[
                *_source_inputs(),
                io.Float.Input("segment_duration", default=6.0, min=0.5, max=120.0, step=0.001),
                io.Combo.Input("motion_context_frames", options=["0", "5", "22", "39", "56"], default="22"),
                io.Int.Input("segment_id", default=1, min=1, max=999),
                io.Float.Input("scale_percent", optional=True, default=100.0, min=10.0, max=100.0, step=1.0),
                io.Boolean.Input("align_to_h3_grid", optional=True, default=True),
                io.String.Input("project_name", optional=True, default=DEFAULT_PROJECT),
                io.Boolean.Input("save_enabled", optional=True, default=True),
                io.Boolean.Input("save_preview_mp4", optional=True, default=False),
                io.Combo.Input("save_dtype", options=["int8", "fp16"], optional=True, default="int8"),
                *_playback_inputs(),
            ],
            outputs=_outputs(),
        )

    @classmethod
    def execute(cls, video, custom_path, segment_duration, motion_context_frames, segment_id,
                scale_percent=100.0, align_to_h3_grid=True, project_name=DEFAULT_PROJECT,
                save_enabled=True, save_preview_mp4=False, save_dtype="int8",
                playback_speed="1.0x", playback_speed_custom=1.0):
        path = resolve_video_path(video, custom_path)
        speed = parse_playback_speed(playback_speed, playback_speed_custom)
        info = probe_video(path)
        target_size = _target_size(info, scale_percent)
        slice_frames = fixed_slice_frames(
            compute_segment_duration_frames(segment_duration, TARGET_FPS), align_to_h3_grid)
        playback_stats = {}
        frames = iter_slowed_frames(
            iter_video_frames(path, target_size=target_size, source_info=info),
            speed, stats=playback_stats)
        batches = iter_fixed_segment_batches(frames, slice_frames, int(motion_context_frames))
        playback = _playback_metadata(
            info, speed, playback_speed, motion_context_frames)
        return _run_batches(path, batches, segment_id, project_name, save_enabled,
                            save_preview_mp4, save_dtype, playback=playback,
                            playback_stats=playback_stats)


class H3SmartSplitV2(_V2Schema, io.ComfyNode):
    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id="H3 Smart Split v2",
            display_name="H3 Smart Split v2",
            category="H3/Video",
            description="Streaming shot split: a low-memory detection pass first, then a second pass that saves shot by shot; no 17n+5 alignment, the stable v1 is unchanged.",
            is_output_node=True,
            inputs=[
                *_source_inputs(),
                io.Combo.Input("detection_sensitivity", options=["low", "medium", "high"], default="medium"),
                io.Combo.Input("motion_context_frames", options=["0", "5", "22", "39", "56"], default="0"),
                io.Int.Input("segment_id", default=1, min=1, max=999),
                io.Float.Input("scale_percent", optional=True, default=100.0, min=10.0, max=100.0, step=1.0),
                io.String.Input("project_name", optional=True, default=DEFAULT_PROJECT),
                io.Boolean.Input("save_enabled", optional=True, default=True),
                io.Boolean.Input("save_preview_mp4", optional=True, default=False),
                io.Combo.Input("save_dtype", options=["int8", "fp16"], optional=True, default="int8"),
                *_playback_inputs(),
            ],
            outputs=_outputs(),
        )

    @classmethod
    def execute(cls, video, custom_path, detection_sensitivity, motion_context_frames, segment_id,
                scale_percent=100.0, project_name=DEFAULT_PROJECT, save_enabled=True,
                save_preview_mp4=False, save_dtype="int8",
                playback_speed="1.0x", playback_speed_custom=1.0):
        path = resolve_video_path(video, custom_path)
        speed = parse_playback_speed(playback_speed, playback_speed_custom)
        info = probe_video(path)
        estimated_total = int(round((info.get("duration_sec") or 0) * TARGET_FPS))
        playback_stats = {}
        total, cuts, detect_meta = _detect_file_cuts(
            path, detection_sensitivity, estimated_total=int(round(estimated_total / speed)),
            playback_speed=speed, playback_stats=playback_stats)
        if total <= 0:
            raise ValueError("H3 Smart Split v2: the input video has no decodable frames.")
        print(f"[H3 Smart Split v2] {detect_meta['method']}: {total} frames @24fps, cuts={cuts}")
        context = int(motion_context_frames)
        segments = build_smart_segments(total, cuts, context)
        assert_lossless(segments, total)
        target_size = _target_size(info, scale_percent)
        frames = iter_slowed_frames(
            iter_video_frames(path, target_size=target_size, source_info=info), speed)
        batches = iter_smart_segment_batches(frames, segments, context)
        playback = _playback_metadata(
            info, speed, playback_speed, motion_context_frames, smart=True)
        return _run_batches(path, batches, segment_id, project_name, save_enabled,
                            save_preview_mp4, save_dtype, smart=True,
                            playback=playback, playback_stats=playback_stats)


class H3VideoCutterV3(_V2Schema, io.ComfyNode):
    @classmethod
    def fingerprint_inputs(cls, **kwargs):
        return float("nan")

    @classmethod
    def define_schema(cls):
        fixed = H3LongVideoManagerV2.define_schema()
        smart = H3SmartSplitV2.define_schema()
        return io.Schema(
            node_id="H3VideoCutterV3",
            display_name="H3 Video Split V3",
            category="H3/Video",
            description="Fixed-length split or smart shot split; saves all clips straight to the split project library.",
            is_output_node=True,
            inputs=[
                io.Combo.Input("split_mode", options=["fixed", "smart"], default="fixed"),
                # Keep the old widget positions, including the now-ignored output segment/save switch.
                *[io.Boolean.Input("save_preview_mp4", optional=True, default=True)
                  if field.id == "save_preview_mp4" else field
                  for field in fixed.inputs if field.id != "motion_context_frames"],
                next(field for field in smart.inputs if field.id == "detection_sensitivity"),
                io.Combo.Input("motion_context_frames", options=["auto", "0", "5", "22", "39", "56"],
                               default="auto"),
            ],
            outputs=[],
        )

    @classmethod
    def execute(cls, video, custom_path, split_mode="fixed", segment_duration=6.0,
                detection_sensitivity="medium", align_to_h3_grid=True,
                motion_context_frames="auto", segment_id=1, save_enabled=True,
                save_preview_mp4=True, **settings):
        if split_mode not in ("fixed", "smart"):
            raise ValueError("Unknown H3 video split mode.")
        smart = split_mode == "smart"
        context = ("0" if smart else "22") if motion_context_frames == "auto" else motion_context_frames
        has_encoder = bool(save_preview_mp4 and shutil.which("ffmpeg"))
        common = dict(video=video, custom_path=custom_path, motion_context_frames=context,
                      segment_id=None, save_enabled=True, save_preview_mp4=has_encoder, **settings)
        if smart:
            result = H3SmartSplitV2.execute(detection_sensitivity=detection_sensitivity, **common)
        else:
            result = H3LongVideoManagerV2.execute(
                segment_duration=segment_duration, align_to_h3_grid=align_to_h3_grid, **common)
        stats = result.ui
        warning = ""
        if save_preview_mp4:
            if not has_encoder:
                warning = ("No MP4 preview was generated: ffmpeg was not found. On the machine running ComfyUI, install an FFmpeg build that includes ffmpeg and ffprobe, "
                           "add its bin folder to PATH, confirm in a new terminal that ffmpeg -version and ffprobe -version "
                           "both run, then fully restart ComfyUI and split again.")
            elif stats["previews"] < stats["segments"]:
                warning = f"{stats['segments'] - stats['previews']} clips got no MP4 preview; check the encoder log of the ComfyUI backend."
        return io.NodeOutput(ui={
            "h3v3_cut": [{**stats, "project": settings.get("project_name") or DEFAULT_PROJECT,
                          "warning": warning}],
        })


NODE_LIST = [H3LongVideoManagerV2, H3SmartSplitV2, H3VideoCutterV3]

__all__ = ["H3LongVideoManagerV2", "H3SmartSplitV2", "H3VideoCutterV3", "NODE_LIST"]
