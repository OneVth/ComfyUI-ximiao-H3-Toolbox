"""Long-video assembly for the Clip Bin media pool.

A project is generated shot by shot and every run appends one card to the bin; the
archived MP4s then have to be stitched together by hand. This module does that
stitching in one pass: it resolves the shot order, reads the video already stored
inside each card, checks that the pieces are actually joinable, and concatenates
them with ffmpeg.

Two rules keep the result honest:

* The timeline is the shot number the Saver wrote into each card. Lineage
  (``parent_clip_id``) says which card a generation continued from, which is not
  the same as the order the finished film plays in, so it is not used here.
* ``meta.frames`` is a latent-domain number (see
  ``_shared.latent_steps_to_pixel_frames``) and is only used here to detect an
  untrimmed seam. Every number that reaches the output file is measured from the
  file itself with ffprobe.
* Nothing is silently dropped or silently retimed. A missing video, a broken
  lineage, or mismatched stream parameters is reported, and unless the caller
  opted out it raises instead of producing a plausible-looking bad film.
"""

import hashlib
import json
import logging
import math
import os
import re
import shutil
import subprocess
import tempfile
import threading
from datetime import datetime
from typing import Any, Dict, List, Optional, Tuple

from .clip_bin_manager import (
    existing_project_dir,
    get_project_dir,
    filter_clips_by_kind,
    load_project_index,
    sanitize_project_name,
    _find_ffprobe,
)

logger = logging.getLogger("minimax_clip_bin_long")

# Long films live beside the media pool, never inside a project folder, so the
# index rebuild and the gallery can never mistake them for a card.
LONG_DIR_NAME = "h3_long"

SHOT_NUMBER_RE = re.compile(r"(\d+)")

VARIANT_PREFER_UP = "优先二采（无则退回一采）"
VARIANT_ONLY_FIRST = "仅一采"
VARIANT_ONLY_UP = "仅二采"
VARIANT_POLICIES = (VARIANT_PREFER_UP, VARIANT_ONLY_FIRST, VARIANT_ONLY_UP)

JOIN_AUTO = "auto（参数一致无损直拷，否则重编码）"
JOIN_COPY = "copy（只允许无损直拷，参数不一致报错）"
JOIN_REENCODE = "reencode（统一重编码）"
JOIN_MODES = (JOIN_AUTO, JOIN_COPY, JOIN_REENCODE)

PLAYBACK_SPEED_OPTIONS = ("1.0x", "0.75x", "0.5x", "custom")


def parse_playback_speed(playback_speed, playback_speed_custom=1.0) -> float:
    """Returns the slow-motion factor stored by the cutting nodes, in (0, 1]."""
    choice = str(playback_speed if playback_speed is not None else "1.0x").strip()
    if choice.lower() == "custom":
        try:
            value = float(playback_speed_custom)
        except (TypeError, ValueError):
            raise ValueError("Custom clip slow-motion factor must be a number, got %r." % (playback_speed_custom,))
        value = round(value, 1)
        if value <= 0 or value > 1.0:
            raise ValueError("Custom clip slow-motion factor must be within (0, 1.0] (got %s)." % value)
        return value
    text = choice[:-1] if choice.lower().endswith("x") else choice
    try:
        value = float(text)
    except ValueError:
        raise ValueError("Unknown clip slow-motion factor option: %r." % (playback_speed,))
    if value <= 0 or value > 1.0:
        raise ValueError("Clip slow-motion factor must be within (0, 1.0] (got %s)." % value)
    return value


def output_frame_rate(base_fps, source_speed=1.0) -> float:
    """Returns the output rate that keeps every rendered frame after retiming."""
    base = float(base_fps)
    source = float(source_speed)
    if not math.isfinite(base) or base <= 0:
        raise ValueError("Base frame rate must be a number greater than 0.")
    if not math.isfinite(source) or source <= 0:
        raise ValueError("Clip slow-motion factor must be a number greater than 0.")
    return base / source


def atempo_filter(speed: float) -> str:
    """Builds a pitch-preserving tempo chain compatible with older ffmpeg builds."""
    remaining = float(speed)
    if remaining <= 0:
        raise ValueError("Audio speed factor must be greater than 0.")
    stages: List[float] = []
    while remaining > 2.0:
        stages.append(2.0)
        remaining /= 2.0
    while remaining < 0.5:
        stages.append(0.5)
        remaining /= 0.5
    stages.append(remaining)
    return ",".join("atempo=%.6f" % stage for stage in stages)


def get_output_root() -> str:
    """Returns ComfyUI's output folder; long films are written under it."""
    try:
        import folder_paths
        return folder_paths.get_output_directory()
    except Exception:
        return "output"


def get_long_dir(project_name: str) -> str:
    """Returns and ensures the folder that holds this project's long films."""
    target = os.path.join(get_output_root(), LONG_DIR_NAME, sanitize_project_name(project_name))
    os.makedirs(target, exist_ok=True)
    return target


def list_bin_clips(project_name: str) -> List[Dict[str, Any]]:
    """Returns the project's card metadata, newest first, as stored in the index."""
    index = load_project_index(project_name)
    return [c for c in index.get("clips", []) if isinstance(c, dict) and c.get("clip_id")]


def find_clip(clips: List[Dict[str, Any]], reference: str) -> Optional[Dict[str, Any]]:
    """Resolves a clip_id exactly, or by substring of clip_id/shot_tag (newest match wins)."""
    ref = str(reference or "").strip()
    if not ref:
        return None
    for clip in clips:
        if clip.get("clip_id") == ref:
            return clip
    matched = [c for c in clips
               if ref in str(c.get("clip_id", "")) or ref in str(c.get("shot_tag", ""))]
    return matched[0] if matched else None


def parse_sequence(text: str) -> List[str]:
    """Splits a hand-written shot order into references."""
    return [part.strip() for part in re.split(r"[,\n;]+", str(text or "")) if part.strip()]


def shot_number(shot_tag: Any) -> Optional[int]:
    """Returns the first number in a shot tag, or None when the tag carries none.

    The Saver numbers a project Shot 1, Shot 2, ... in the order the film was
    generated, so that number is the timeline. It is read as an integer because
    "Shot 12" has to come after "Shot 2", not between Shot 1 and Shot 2.
    """
    match = SHOT_NUMBER_RE.search(str(shot_tag or ""))
    return int(match.group(1)) if match else None


def shot_sort_key(clip: Dict[str, Any]) -> Tuple[int, int, str, str]:
    """Sorts cards the way the film was made: shot number first, then creation time.

    A hand-written tag with no number keeps generation order and sorts after the
    numbered cards, so a mixed bin still reads top to bottom.
    """
    created_at = str(clip.get("created_at") or "")
    clip_id = str(clip.get("clip_id") or "")
    number = shot_number(clip.get("shot_tag"))
    if number is None:
        return (1, 0, created_at, clip_id)
    return (0, number, created_at, clip_id)


def resolve_shot_order(clips: List[Dict[str, Any]],
                       exclude_text: str = "",
                       clip_order: str = "") -> Tuple[List[str], List[str]]:
    """Works out which cards to join, and in what order.

    The bin is filled one shot at a time, so the default film is every card in the
    bin ordered by its shot number - it starts at Shot 4 when the earlier takes were
    deleted. ``exclude_text`` lists the cards switched off in the panel (a clip_id or
    part of a shot tag), which is how a rejected take or a branch is left out.
    Lineage is not used: it records which card a generation continued from, not the
    order the finished film plays in.

    ``clip_order`` is the order the user dragged the cards into on the panel, written
    as the same kind of references and read top to bottom. Cards it does not mention
    are appended in shot-number order, so a segment generated after the last drag
    still joins the film instead of silently disappearing; a reference it names that is
    no longer in the bin is silently skipped as stale project state.
    Stale exclusion references are simply ignored: a deleted card cannot be excluded
    again, and old widget state must not bury useful warnings under one line per card.

    Returns (clip_ids in join order, warnings).
    """
    warnings: List[str] = []
    if not clips:
        return [], ["The project library is empty; there are no shots to join"]

    excluded = set()
    for ref in parse_sequence(exclude_text):
        clip = find_clip(clips, ref)
        if clip is not None:
            excluded.add(clip["clip_id"])

    manual: List[str] = []
    for ref in parse_sequence(clip_order):
        clip = find_clip(clips, ref)
        if clip is None:
            continue
        clip_id = str(clip["clip_id"])
        if clip_id in excluded or clip_id in manual:
            continue
        manual.append(clip_id)

    ordered = list(manual)
    ordered.extend(clip["clip_id"] for clip in sorted(clips, key=shot_sort_key)
                   if clip["clip_id"] not in excluded and clip["clip_id"] not in manual)
    if not ordered:
        return [], warnings + ["Every shot in the library is excluded; there are no clips to join"]
    return ordered, warnings


def numbering_gaps(clips: List[Dict[str, Any]]) -> List[str]:
    """Names the shot numbers missing from the bin between its first and last card.

    A hole means a take was deleted, so the film jumps without saying so. Excluding
    a card in the panel is not a hole - the caller passes the bin, not the join list.
    """
    numbers = [shot_number(clip.get("shot_tag")) for clip in clips]
    numbers = [number for number in numbers if number is not None]
    if len(numbers) < 2:
        return []
    present = set(numbers)
    missing = [number for number in range(min(numbers), max(numbers) + 1)
               if number not in present]
    if not missing:
        return []
    return ["The library has no card for Shot %s; the final video will cut straight between the neighboring shots" %
            ", Shot ".join(str(number) for number in missing)]

def pick_variant(meta: Dict[str, Any], policy: str) -> Tuple[str, str, Dict[str, Any]]:
    """Chooses which archived video to use for one card.

    Returns (variant label, video filename, that variant's meta). Single-variant
    cards have no variant dict; their label is "" and the policy does not apply.
    """
    variants = meta.get("variants") or {}
    if isinstance(variants, dict) and variants:
        if policy == VARIANT_ONLY_FIRST:
            order = ["一采"]
        elif policy == VARIANT_ONLY_UP:
            order = ["二采"]
        else:
            order = ["二采", "一采"]
        for name in order:
            variant = variants.get(name)
            if isinstance(variant, dict) and variant.get("has_video") and variant.get("video_file"):
                return name, str(variant["video_file"]), variant
        return "", "", {}

    if meta.get("has_video") and meta.get("video_file"):
        return "", str(meta["video_file"]), meta
    return "", "", {}


def _parse_rate(value: Any) -> float:
    """Converts an ffprobe rate such as 30000/1001 into frames per second."""
    text = str(value or "").strip()
    if not text or text in ("0/0", "N/A"):
        return 0.0
    num, _, den = text.partition("/")
    try:
        if den:
            divisor = float(den)
            return float(num) / divisor if divisor else 0.0
        return float(num)
    except ValueError:
        return 0.0


def parse_probe_json(payload: Dict[str, Any]) -> Dict[str, Any]:
    """Extracts the fields the join decision depends on out of an ffprobe JSON dump.

    Frame count prefers the container's ``nb_frames``; when the muxer did not
    record it, duration x fps is used and flagged as an estimate.
    """
    out: Dict[str, Any] = {
        "width": 0, "height": 0, "fps": 0.0, "frames": 0, "duration": 0.0,
        "frames_estimated": False, "has_audio": False, "sample_rate": 0,
        "vcodec": "", "acodec": "", "video_duration": 0.0,
    }
    format_duration = _parse_rate((payload.get("format") or {}).get("duration"))

    for stream in payload.get("streams", []):
        kind = stream.get("codec_type")
        if kind == "video" and not out["vcodec"]:
            out["width"] = int(stream.get("width") or 0)
            out["height"] = int(stream.get("height") or 0)
            out["fps"] = _parse_rate(stream.get("avg_frame_rate") or stream.get("r_frame_rate"))
            out["video_duration"] = _parse_rate(stream.get("duration"))
            duration = out["video_duration"] or format_duration
            out["duration"] = max(out["duration"], duration)
            out["vcodec"] = str(stream.get("codec_name") or "")
            nb = stream.get("nb_frames")
            try:
                nb_frames = int(nb) if nb not in (None, "N/A", "") else 0
            except (TypeError, ValueError):
                nb_frames = 0
            if nb_frames > 0:
                out["frames"] = nb_frames
            elif duration > 0 and out["fps"] > 0:
                out["frames"] = int(round(duration * out["fps"]))
                out["frames_estimated"] = True
        elif kind == "audio" and not out["has_audio"]:
            out["has_audio"] = True
            out["acodec"] = str(stream.get("codec_name") or "")
            try:
                out["sample_rate"] = int(stream.get("sample_rate") or 0)
            except (TypeError, ValueError):
                out["sample_rate"] = 0
            out["duration"] = max(out["duration"], _parse_rate(stream.get("duration")))

    if out["duration"] <= 0:
        out["duration"] = format_duration
    return out


def probe_video_streams(path: str) -> Optional[Dict[str, Any]]:
    """Measures a video file's real stream parameters. None when ffprobe cannot read it."""
    ffprobe_bin = _find_ffprobe()
    if not ffprobe_bin or not os.path.isfile(path):
        return None
    try:
        proc = subprocess.run(
            [ffprobe_bin, "-v", "error", "-print_format", "json",
             "-show_streams", "-show_format", path],
            capture_output=True, text=True, timeout=30,
        )
        if proc.returncode != 0:
            return None
        return parse_probe_json(json.loads(proc.stdout or "{}"))
    except Exception as exc:
        logger.debug("[Long Builder] ffprobe failed for '%s': %s", path, exc)
        return None


def cached_video_probe(path: str, video_file: str, entry: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    """Return the card's complete probe cache when it still describes this file."""
    cached = entry.get("video_probe")
    if not isinstance(cached, dict):
        return None
    try:
        stat = os.stat(path)
    except OSError:
        return None
    if (cached.get("file") != str(video_file or "")
            or cached.get("size") != int(stat.st_size)
            or cached.get("mtime") != int(stat.st_mtime)):
        return None
    keys = ("width", "height", "fps", "frames", "duration", "frames_estimated",
            "has_audio", "sample_rate", "vcodec", "acodec")
    if any(key not in cached for key in keys):
        return None
    return {key: cached[key] for key in keys}


def classify_join(samples: List[Dict[str, Any]]) -> Tuple[bool, List[str]]:
    """Decides whether every segment can be stream-copied into one file.

    The concat demuxer with ``-c copy`` only produces a playable film when the
    segments share width, height, frame rate, and an audio stream of the same
    sample rate. Anything else has to be re-encoded, and pretending otherwise is
    how a silent or stuttering long video slips out.
    """
    reasons: List[str] = []
    if len(samples) < 2:
        return True, reasons
    base = samples[0]
    for index, sample in enumerate(samples[1:], start=2):
        label = sample.get("label") or ("Segment %d" % index)
        if (sample.get("width"), sample.get("height")) != (base.get("width"), base.get("height")):
            reasons.append("%s: resolution %sx%s differs from the first segment's %sx%s" % (
                label, sample.get("width"), sample.get("height"),
                base.get("width"), base.get("height")))
        if abs(float(sample.get("fps") or 0) - float(base.get("fps") or 0)) > 0.01:
            reasons.append("%s: frame rate %.3f differs from the first segment's %.3f" % (
                label, float(sample.get("fps") or 0), float(base.get("fps") or 0)))
        if bool(sample.get("has_audio")) != bool(base.get("has_audio")):
            reasons.append("%s: audio track presence differs from the first segment" % label)
        elif sample.get("has_audio") and sample.get("sample_rate") and base.get("sample_rate") \
                and sample["sample_rate"] != base["sample_rate"]:
            reasons.append("%s: audio sample rate %s differs from the first segment's %s" % (
                label, sample["sample_rate"], base["sample_rate"]))
    return not reasons, reasons


INITIAL_PARENT_TAG = "[INITIAL"


def is_initial_generation(parent_clip_id: Any) -> bool:
    """True when the card says it was generated with no context (a first shot).

    Both Pickers output '[INITIAL]' / '[INITIAL_GENERATION]' as their clip_id in
    initial mode, and the Saver keeps whatever was wired into parent_clip_id. Such
    a segment was never continued from another one, so it has no pinned frames at
    its head and its video is meant to be exactly as long as its latent.
    """
    return str(parent_clip_id or "").strip().upper().startswith(INITIAL_PARENT_TAG)


def seam_warnings(segments: List[Dict[str, Any]]) -> List[str]:
    """Flags segments whose archived video still contains the overlap frames.

    Continuation re-generates the pinned frames at the head of every segment, and
    the Trim node is what removes them. When a card was saved with the untrimmed
    frames, the long film repeats a beat at that join. The latent frame count and
    the measured video frame count are equal exactly in that case, which is the
    cheapest reliable signal - no frame decoding needed.

    Two segments sit outside that rule. The first one in the film has no seam in
    front of it. A card generated with no context (is_initial) has no pinned frames
    at its head either, wherever it ends up in the order, so equal frame counts
    there are simply what a first shot looks like - trimming it would cut real
    frames off the film.
    """
    warnings: List[str] = []
    for index, segment in enumerate(segments, start=1):
        if index == 1:
            continue  # the first shot has no overlap by definition
        if segment.get("is_initial"):
            continue  # generated with no context: there was never anything to trim
        latent = int(segment.get("latent_frames") or 0)
        video = int(segment.get("frames") or 0)
        if latent <= 0 or video <= 0 or segment.get("frames_estimated"):
            continue
        if video >= latent:
            warnings.append(
                "Segment %d '%s': the video has %d frames, not fewer than the latent's %d frames: the duplicated frames at the seam were not trimmed, "
                "so the long video will repeat a short stretch here. Connect the images/audio after Trim back to the Saver, re-archive this segment, then join again."
                % (index, segment.get("label") or "?", video, latent))
    return warnings


def concat_list_text(paths: List[str]) -> str:
    """Builds an ffmpeg concat list. Paths are forward-slashed and quote-escaped."""
    lines = ["ffconcat version 1.0"]
    for path in paths:
        escaped = path.replace("\\", "/").replace("'", "'\\''")
        lines.append("file '%s'" % escaped)
    return "\n".join(lines) + "\n"


def _normalize_mixed_audio(ffmpeg_bin, paths, folder):
    probes = [probe_video_streams(path) for path in paths]
    if not all(probes) or all(probe["has_audio"] for probe in probes):
        return paths

    # The concat demuxer needs the same stream layout in every file.
    normalized = []
    for index, (path, probe) in enumerate(zip(paths, probes)):
        target = os.path.join(folder, f"{index}.mp4")
        cmd = [ffmpeg_bin, "-hide_banner", "-loglevel", "error", "-nostdin", "-y", "-i", path]
        if probe["has_audio"]:
            cmd += ["-map", "0:v:0", "-map", "0:a:0", "-af", "apad"]
        else:
            cmd += ["-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo", "-map", "0:v:0", "-map", "1:a:0"]
        duration = probe["video_duration"]
        if not duration and probe["fps"] and not probe["frames_estimated"]:
            duration = probe["frames"] / probe["fps"]
        cmd += ["-t", str(duration)] if duration else ["-shortest"]
        cmd += ["-c:v", "copy", "-c:a", "aac", "-ar", "48000", "-ac", "2", target]
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=3600)
        if proc.returncode or not os.path.isfile(target) or os.path.getsize(target) == 0:
            raise ValueError(f"Segment {index + 1}: the audio track cannot be aligned to the video: {(proc.stderr or '').strip()}")
        normalized.append(target)
    return normalized


def concat_videos(paths: List[str], output_path: str, mode: str,
                  fps: float = 24.0, has_audio: bool = False,
                  output_speed: float = 1.0) -> Tuple[str, str]:
    """Runs ffmpeg over the concat list. Returns ("copy"|"reencode", stderr tail)."""
    ffmpeg_bin = shutil.which("ffmpeg")
    if not ffmpeg_bin:
        raise ValueError("h3_clipstream: ffmpeg not found, cannot join. Make sure ffmpeg is on PATH (it is also needed when archiving card videos).")

    with tempfile.TemporaryDirectory(prefix="_h3_concat_", dir=os.path.dirname(os.path.abspath(output_path))) as folder:
        if mode != JOIN_COPY and has_audio and len(paths) > 1:
            paths = _normalize_mixed_audio(ffmpeg_bin, paths, folder)
        list_path = os.path.join(folder, "input.ffconcat")
        with open(list_path, "w", encoding="utf-8") as stream:
            stream.write(concat_list_text([os.path.abspath(path) for path in paths]))
        base = [ffmpeg_bin, "-y", "-f", "concat", "-safe", "0", "-i", list_path]
        if mode == JOIN_COPY:
            cmd = base + ["-c", "copy", "-movflags", "+faststart", output_path]
        else:
            cmd = base + ["-c:v", "libx264", "-pix_fmt", "yuv420p"]
            if abs(float(output_speed) - 1.0) > 1e-9:
                cmd += ["-filter:v", "setpts=(PTS-STARTPTS)/%.8f,fps=%s"
                        % (float(output_speed), fps)]
            else:
                cmd += ["-r", str(fps)]
            cmd += ["-movflags", "+faststart"]
            if has_audio:
                cmd += ["-map", "0:v:0", "-map", "0:a:0", "-c:a", "aac", "-b:a", "192k"]
                if abs(float(output_speed) - 1.0) > 1e-9:
                    cmd += ["-filter:a", atempo_filter(output_speed)]
            cmd.append(output_path)
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=3600)
        if proc.returncode != 0 or not os.path.isfile(output_path) or os.path.getsize(output_path) == 0:
            tail = (proc.stderr or "").strip().splitlines()[-12:]
            raise ValueError("h3_clipstream: ffmpeg join failed (exit code %s): %s"
                             % (proc.returncode, " | ".join(tail) or "ffmpeg printed no error message"))
        return ("copy" if mode == JOIN_COPY else "reencode"), (proc.stderr or "")


_LAST_OUTPUTS: Dict[Tuple[str, str], str] = {}
_LAST_OUTPUTS_LOCK = threading.Lock()


def record_long_video_output(owner: str, fingerprint: Any, output_path: str) -> None:
    """Remembers the latest generated output path for a content fingerprint so deleting the film invalidates cache."""
    if not isinstance(fingerprint, str) or not fingerprint or not output_path:
        return
    key = (str(owner or ""), fingerprint)
    with _LAST_OUTPUTS_LOCK:
        _LAST_OUTPUTS[key] = str(output_path)
        if len(_LAST_OUTPUTS) > 128:
            oldest = next(iter(_LAST_OUTPUTS))
            _LAST_OUTPUTS.pop(oldest, None)


def long_video_fingerprint(project_name: str,
                           exclude_clips: str = "",
                           clip_order: str = "",
                           variant_policy: str = VARIANT_PREFER_UP,
                           join_mode: str = JOIN_AUTO,
                           fps: float = 24.0,
                           output_name: str = "",
                           playback_speed: str = "1.0x",
                           playback_speed_custom: float = 1.0,
                           asset_kind: str = "dual",
                           owner: str = "") -> Any:
    """Computes a disk-state fingerprint for ComfyUI's execution cache (fingerprint_inputs).

    Invalidates whenever any participating clip is added, deleted, replaced, renamed,
    reordered, excluded, upgraded between variants, modified on disk, or when the
    previously generated output MP4 has been removed from disk.
    """
    try:
        p_name = (project_name or "Default_Project").strip()
        source_speed = parse_playback_speed(playback_speed, playback_speed_custom)
        output_frame_rate(fps, source_speed)
        if asset_kind not in ("single", "dual"):
            return float("nan")
        project_dir = existing_project_dir(p_name)
        clips = filter_clips_by_kind(p_name, list_bin_clips(p_name), asset_kind)
        chain, _warnings = resolve_shot_order(clips, exclude_clips, clip_order)
        if not chain:
            return float("nan")
    except Exception:
        return float("nan")

    digest = hashlib.sha256()
    header = {
        "project": sanitize_project_name(p_name),
        "asset_kind": asset_kind,
        "variant_policy": str(variant_policy or ""),
        "join_mode": str(join_mode or ""),
        "fps": round(float(fps), 6),
        "output_name": (output_name or "").strip(),
        "source_speed": round(float(source_speed), 6),
        "exclude_clips": str(exclude_clips or ""),
        "clip_order": str(clip_order or ""),
        "all_clips": sorted((str(c.get("clip_id") or ""), str(c.get("shot_tag") or "")) for c in clips),
    }
    digest.update(json.dumps(header, sort_keys=True, ensure_ascii=False).encode("utf-8"))

    clips_by_id = {c.get("clip_id"): c for c in clips}
    for clip_id in chain:
        meta = clips_by_id.get(clip_id, {})
        variant, video_file, variant_meta = pick_variant(meta, variant_policy)
        video_path = os.path.join(project_dir, clip_id, video_file) if video_file else ""
        if video_path and os.path.isfile(video_path):
            try:
                stat = os.stat(video_path)
                file_stamp = [int(stat.st_size), int(stat.st_mtime_ns)]
            except OSError:
                return float("nan")
        else:
            file_stamp = None
        entry = [
            str(clip_id),
            str(meta.get("shot_tag") or ""),
            str(meta.get("parent_clip_id") or ""),
            str(meta.get("created_at") or ""),
            str(meta.get("stage_completed_at") or ""),
            str(variant or ""),
            str(video_file or ""),
            int(variant_meta.get("frames") or meta.get("frames") or 0),
            file_stamp,
        ]
        digest.update(json.dumps(entry, ensure_ascii=False).encode("utf-8"))

    token = digest.hexdigest()
    key = (str(owner or ""), token)
    with _LAST_OUTPUTS_LOCK:
        previous_output = _LAST_OUTPUTS.get(key)
        if previous_output and not os.path.isfile(previous_output):
            _LAST_OUTPUTS.pop(key, None)
            return float("nan")
    return token


def build_long_video(project_name: str,
                     exclude_clips: str = "",
                     clip_order: str = "",
                     variant_policy: str = VARIANT_PREFER_UP,
                     join_mode: str = JOIN_AUTO,
                     fps: float = 24.0,
                     output_name: str = "",
                     playback_speed: str = "1.0x",
                     playback_speed_custom: float = 1.0,
                     asset_kind: str = "dual") -> Dict[str, Any]:
    """Joins a project's archived videos into one MP4, in the panel's card order.

    Returns a dict with path, filename, subfolder, total_frames, duration_seconds,
    segments, warnings, join_method and a human-readable report.
    """
    p_name = (project_name or "Default_Project").strip()
    source_speed = parse_playback_speed(playback_speed, playback_speed_custom)
    output_speed = 1.0 / source_speed
    output_fps = output_frame_rate(fps, source_speed)
    if asset_kind not in ("single", "dual"):
        raise ValueError("Card type must be single (standard) or dual (Dual).")
    clips = filter_clips_by_kind(p_name, list_bin_clips(p_name), asset_kind)
    chain, warnings = resolve_shot_order(clips, exclude_clips, clip_order)
    if not chain:
        raise ValueError("h3_clipstream: project '%s' has no shots to join. %s" % (p_name, " ".join(warnings)))
    warnings.extend(numbering_gaps(clips))

    project_dir = get_project_dir(p_name)
    clips_by_id = {c.get("clip_id"): c for c in clips}
    segments: List[Dict[str, Any]] = []
    missing: List[str] = []
    for clip_id in chain:
        meta = clips_by_id.get(clip_id, {})
        label = "%s (%s)" % (meta.get("shot_tag") or clip_id, clip_id)
        variant, video_file, variant_meta = pick_variant(meta, variant_policy)
        video_path = os.path.join(project_dir, clip_id, video_file) if video_file else ""
        if not video_path or not os.path.isfile(video_path):
            missing.append("%s [%s]" % (label, variant) if variant else label)
            continue
        probe = cached_video_probe(video_path, video_file, meta) or probe_video_streams(video_path)
        if probe is None:
            raise ValueError("h3_clipstream: cannot read the video parameters of '%s' (%s). Make sure ffprobe is available "
                             "and the file is not in use by another program." % (label, video_path))
        segments.append({
            "clip_id": clip_id,
            "label": label,
            "variant": variant,
            "video_path": video_path,
            "latent_frames": int(variant_meta.get("frames") or meta.get("frames") or 0),
            "is_initial": is_initial_generation(meta.get("parent_clip_id")),
            **probe,
        })

    if missing:
        warnings.append("These shots have no archived video and were skipped (turn on save_video in the Saver to archive): "
                        + ", ".join(missing))

    if not segments:
        raise ValueError("h3_clipstream: no segment in project '%s' has an archived video, so nothing can be joined." % p_name)

    warnings.extend(seam_warnings(segments))

    can_copy, mismatch = classify_join(segments)
    if join_mode == JOIN_COPY and not can_copy:
        raise ValueError("h3_clipstream: segment parameters differ; a lossless copy would produce a broken file: " + "; ".join(mismatch) +
                         ". Use auto or reencode instead.")
    if join_mode == JOIN_COPY and source_speed < 1.0:
        raise ValueError("h3_clipstream: restoring original speed requires re-encoding; a lossless copy cannot change playback speed. "
                         "Use auto or reencode, or set the clip slow-motion factor to 1.0x.")
    if not can_copy:
        warnings.append("Segment parameters differ; switched to re-encoding to unify: " + "; ".join(mismatch))

    mode = JOIN_COPY if can_copy else JOIN_REENCODE
    if join_mode == JOIN_REENCODE or source_speed < 1.0:
        mode = JOIN_REENCODE

    slug = re.sub(r"[^0-9A-Za-z_-]+", "_", sanitize_project_name(p_name)) or "project"
    name = (output_name or "").strip().strip('"').strip("'")
    if not name:
        name = "%s_%02dshots_%s.mp4" % (slug, len(segments), datetime.now().strftime("%Y%m%d_%H%M%S"))
    if not name.lower().endswith(".mp4"):
        name += ".mp4"
    long_dir = get_long_dir(p_name)
    out_path = os.path.join(long_dir, name)
    subfolder = os.path.relpath(long_dir, get_output_root()).replace(os.sep, "/")

    join_method, _stderr = concat_videos(
        [segment["video_path"] for segment in segments], out_path, mode,
        fps=output_fps, has_audio=any(segment.get("has_audio") for segment in segments),
        output_speed=output_speed)

    source_frames = sum(int(segment.get("frames") or 0) for segment in segments)
    duration = sum(float(segment.get("duration") or 0.0)
                   for segment in segments) / output_speed
    total_frames = (source_frames if join_method == "copy"
                    else int(round(duration * output_fps)))
    final_probe = probe_video_streams(out_path)
    if final_probe and final_probe.get("frames"):
        total_frames = int(final_probe["frames"])
        duration = float(final_probe.get("duration") or duration)

    report = format_report(p_name, segments, out_path, join_method, total_frames, duration, warnings,
                           source_speed=source_speed, output_speed=output_speed,
                           base_fps=float(fps), output_fps=output_fps)
    logger.info("[Long Builder] '%s' -> '%s' (%d frames, %.2fs, %s)",
                p_name, out_path, total_frames, duration, join_method)
    return {
        "path": out_path,
        "filename": name,
        "subfolder": subfolder,
        "total_frames": total_frames,
        "duration_seconds": round(duration, 3),
        "segments": segments,
        "warnings": warnings,
        "join_method": join_method,
        "playback_speed": source_speed,
        "output_speed": output_speed,
        "base_fps": float(fps),
        "output_fps": output_fps,
        "report": report,
    }


def format_report(project_name: str, segments: List[Dict[str, Any]], output_path: str,
                  join_method: str, total_frames: int, duration: float,
                  warnings: List[str], source_speed: float = 1.0,
                  output_speed: float = 1.0, base_fps: float = 24.0,
                  output_fps: Optional[float] = None) -> str:
    """Renders the per-segment audit that the node returns as its report output."""
    lines = ["Long video join report · project '%s'" % project_name,
             "Shot order (%d segments):" % len(segments)]
    for index, segment in enumerate(segments, start=1):
        variant = " [%s]" % segment["variant"] if segment.get("variant") else ""
        audio = "audio" if segment.get("has_audio") else "silent"
        lines.append("  %d. %s%s  %sx%s %.3ffps %d frames %.2fs %s" % (
            index, segment.get("label") or "?", variant,
            segment.get("width"), segment.get("height"), float(segment.get("fps") or 0),
            int(segment.get("frames") or 0), float(segment.get("duration") or 0), audio))
    lines.append("Join method: %s" % ("lossless copy (no re-encode)" if join_method == "copy" else "re-encoded to unify"))
    if source_speed < 1.0:
        lines.append("Original speed restored: clips %.2fx → final %.4fx (audio atempo keeps pitch)"
                     % (source_speed, output_speed))
        if output_fps is None:
            output_fps = output_frame_rate(base_fps, source_speed)
        lines.append("Output frame rate: base %.3ffps ÷ clips %.2fx = %.3ffps (rendered frames kept)"
                     % (float(base_fps), source_speed, output_fps))
    lines.append("Output: %s  %d frames total / %.2fs" % (output_path, total_frames, duration))
    if warnings:
        lines.append("Note:")
        for warning in warnings:
            lines.append("  - " + warning)
    return "\n".join(lines)
