"""'H3 References' and 'H3 Reference to Video (Pack)'.

The hub decodes every card once and emits a single H3_REFS bundle. The Ref2V node
unpacks that bundle into the native MiniMaxH3ReferenceToVideo, so the H3 order and
the <Picture i> / <Video k> / <Audio j> numbering stay exactly the native ones.

Decoding reuses the Long Video Manager helpers. Imports are lazy so a missing helper
or a ComfyUI without MiniMax H3 only fails these nodes, never the whole extension.
"""
from __future__ import annotations

import gc
import hashlib
import json
import logging
import os
import re
import sys

from comfy_api.latest import io

from .core import (MAX_AUDIOS, MAX_IMAGES, MAX_VIDEOS, ORIENTATIONS, RATIO_NAMES, assign_labels,
                   build_settings, check_settings, h3_canvas_long_side, library_keys,
                   manifest_text, pad_to_17n5, parse_document, plan_length, refs_payload)

NODE_ID = "AmiaomiaoH3_ReferenceHub"
REF2V_NODE_ID = "AmiaomiaoH3_ReferenceToVideo"
SETTINGS_NODE_ID = "AmiaomiaoH3_GenerationSettings"
SINGLE_SETTINGS_NODE_ID = "AmiaomiaoH3_GenerationSettingsSingle"
PROMPT_NODE_ID = "AmiaomiaoH3_Prompt"
H3Refs = io.Custom("H3_REFS")
H3Settings = io.Custom("H3_GENERATION_SETTINGS")
logger = logging.getLogger(__name__)

RESAMPLE_OPTIONS = ["Lanczos", "Bicubic", "Bilinear", "Nearest"]
EMPTY_DOC = json.dumps({"version": 1, "images": [], "audios": [], "videos": []})


def _helpers():
    from ..long_video.comfyui import ref_nodes, segment_store, uploaded_video_store, video_decode
    from ..long_video.core import ref_media
    return ref_nodes, segment_store, uploaded_video_store, video_decode, ref_media


def _check_key(card, record, label):
    if card["key"] and card["key"] not in library_keys(card["source"], record):
        raise ValueError(
            f"{label}: in library '{card['project']}', number {card['segment_id']} now points to a different video "
            "(numbers shift after deleting or sorting); select it again on the Video tab.")


def _decode_side(card, record):
    """0 = auto: decode an upload straight to the size H3 will resize it to anyway."""
    if card["max_side"]:
        return card["max_side"]
    return h3_canvas_long_side(record.get("width"), record.get("height"))


def _segment_record(segment_store, card):
    index = segment_store.load_project_index(card["project"])
    return next((row for row in index.get("segments", [])
                 if row.get("segment_id") == card["segment_id"]), None)


def _load_video(card, label="Video"):
    _, segment_store, uploads, video_decode, _ = _helpers()
    if card["source"] == "uploads":
        path, record = uploads.resolve_upload(card["project"], card["segment_id"])
        _check_key(card, record, label)
        video, audio, _info = video_decode.decode_video(path, max_side=_decode_side(card, record))
    else:
        record = _segment_record(segment_store, card)
        if record is None:
            raise ValueError(f"{label}: clip library '{card['project']}' has no clip numbered {card['segment_id']}; select it again.")
        _check_key(card, record, label)
        video, audio, _meta = segment_store.load_segment(card["project"], card["segment_id"])
    return video, audio


def _video_stamp(card):
    """What the cache key needs from one library video: the record and its file on disk.

    A segment re-cut into the same slot, a renumbered library or a replaced file all change
    this, so a cached bundle is reused only while the exact same bytes would be decoded.
    """
    _, segment_store, uploads, _decode, _ = _helpers()
    if card["source"] == "uploads":
        path, record = uploads.resolve_upload(card["project"], card["segment_id"])
        fields = (record.get("storage_name"), _decode_side(card, record))
    else:
        record = _segment_record(segment_store, card)
        if record is None:
            raise LookupError("segment is gone")
        folder = os.path.join(segment_store.get_project_dir(card["project"], create=False),
                              str(record.get("dir") or record.get("tag") or ""))
        path = os.path.join(folder, str(record.get("tensors_file") or ""))
        fields = (record.get("uid"), record.get("dir"), record.get("saved_at"), record.get("frames"))
    stat = os.stat(path)
    return repr((fields, stat.st_size, stat.st_mtime_ns))


def build_bundle(doc, target_megapixels=0.25, resampling_method="Lanczos", upscale_small_images=False):
    """Decode the active cards into one H3_REFS bundle (tensors + description)."""
    rows = assign_labels(doc)
    ref_nodes, _store, _uploads, _decode, ref_media = _helpers()
    roots = ref_nodes._media_roots()
    images, videos, audios = [], [], []
    summary = []
    for row in rows:
        card = row["card"]
        if row["kind"] == "image":
            path = ref_media.resolve_media_path(roots, card)
            tensor, plan, _source = ref_nodes.build_image_slot(
                path, target_megapixels, resampling_method, upscale_small_images)
            images.append(tensor)
            summary.append({"id": card["id"], "label": row["label"], "size": [plan["width"], plan["height"]]})
        elif row["kind"] == "audio":
            path = ref_media.resolve_media_path(roots, card)
            audio = ref_nodes.build_audio_slot(path, card["start"], card["duration"])
            audios.append(audio)
            summary.append({"id": card["id"], "label": row["label"],
                            "seconds": round(audio["waveform"].shape[-1] / audio["sample_rate"], 3)})
        else:
            video, audio = _load_video(card, row["label"][1:-1])
            if card["use_audio"] and (audio is None or audio["waveform"].shape[-1] == 0):
                raise ValueError(
                    f"{row['label']} '{card['name'] or 'Video reference'}' has 'Include original audio' on, but no usable audio track was read. "
                    "Select a video with sound again, or turn off 'Include original audio'.")
            videos.append({"frames": video, "audio": audio if card["use_audio"] else None})
            summary.append({"id": card["id"], "label": row["label"], "audio_label": row["audio_label"],
                            "frames": int(video.shape[0]), "size": [int(video.shape[2]), int(video.shape[1])]})
    bundle = refs_payload(doc, rows)
    bundle.update(images=images, videos=videos, audios=audios)
    return bundle, summary


def _pad_video(frames):
    """Repeat the last frame so the native node's 17n+5 cut removes no real frame."""
    extra = pad_to_17n5(int(frames.shape[0]))
    if not extra:
        return frames
    import torch
    return torch.cat([frames, frames[-1:].expand(extra, *frames.shape[1:])], dim=0)


def bundle_inputs(bundle, pad_videos=False):
    """Native Autogrow dictionaries in H3 order (images, videos + soundtracks, audios)."""
    if not isinstance(bundle, dict) or bundle.get("version") != 1:
        raise ValueError("Invalid reference pack: connect the reference pack output of the 'H3 References' node.")
    images = list(bundle.get("images") or [])
    videos = list(bundle.get("videos") or [])
    audios = list(bundle.get("audios") or [])
    if len(images) > MAX_IMAGES or len(videos) > MAX_VIDEOS or len(audios) > MAX_AUDIOS:
        raise ValueError("The reference pack exceeds the H3 limits: 9 images, 3 videos, 3 audios.")
    if sum(1 for video in videos if video.get("audio") is not None) + len(audios) > MAX_AUDIOS + MAX_VIDEOS:
        raise ValueError("The number of audios in the reference pack exceeds the limit.")
    return {
        "ref_images": {f"ref_image_{i}": value for i, value in enumerate(images)},
        "ref_videos": {f"ref_video_{i}": _pad_video(video["frames"]) if pad_videos else video["frames"]
                       for i, video in enumerate(videos)},
        "ref_video_audios": {f"ref_video_audio_{i}": video["audio"] for i, video in enumerate(videos)
                             if video.get("audio") is not None},
        "ref_audios": {f"ref_audio_{i}": value for i, value in enumerate(audios)},
    }


class H3ReferenceHub(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id=NODE_ID, display_name="H3 References",
            category="Amiaomiao H3/References",
            description="Manages reference images, audios and videos in one node and bundles them into one reference pack for 'H3 Reference to Video (Pack)'.",
            inputs=[
                io.String.Input("references", default=EMPTY_DOC, multiline=True,
                                tooltip="Reference record (JSON) written by the panel, saved with the workflow."),
                io.Float.Input("target_megapixels", default=0.25, min=0.02, max=8.0, step=0.01,
                               round=0.01, display_name="Image target pixels (MP)"),
                io.Combo.Input("resampling_method", options=RESAMPLE_OPTIONS, default="Lanczos",
                               display_name="Image resampling"),
                io.Boolean.Input("upscale_small_images", default=False, display_name="Upscale if below target",
                                 tooltip="On: images smaller than the target pixels are upscaled to the target. Off: small images keep their size and are only nudged to a multiple of 32."),
            ],
            outputs=[
                H3Refs.Output(display_name="Reference pack"),
                io.String.Output(display_name="Reference list"),
            ],
        )

    @classmethod
    def validate_inputs(cls, references, **_kwargs):
        try:
            parse_document(references)
        except ValueError as exc:
            return str(exc)
        return True

    @classmethod
    def fingerprint_inputs(cls, references, target_megapixels=0.25, resampling_method="Lanczos",
                           upscale_small_images=False):
        try:
            doc = parse_document(references)
            ref_nodes, *_rest, ref_media = _helpers()
            roots = ref_nodes._media_roots()
        except Exception:
            return float("nan")
        digest = hashlib.sha256(repr((target_megapixels, resampling_method,
                                      bool(upscale_small_images))).encode())
        for card in doc["videos"]:
            digest.update(json.dumps([card["skip"], card["name"], card["purpose"], card["note"],
                                      card["source"], card["project"], card["segment_id"],
                                      card["use_audio"], card["max_side"], card["key"]],
                                     ensure_ascii=False).encode())
            if card["skip"]:
                continue
            try:
                digest.update(_video_stamp(card).encode())
            except Exception:
                return float("nan")  # let execute report the problem
        for card in doc["images"] + doc["audios"]:
            digest.update(json.dumps([card["skip"], card["name"], card["purpose"], card["note"]],
                                     ensure_ascii=False).encode())
            if card["skip"]:
                continue
            digest.update(repr((card["filename"], card["subfolder"], card["type"],
                                card.get("start"), card.get("duration"))).encode())
            try:
                stat = os.stat(ref_media.resolve_media_path(roots, card))
                digest.update(f"{stat.st_size}:{stat.st_mtime_ns}".encode())
            except (OSError, ValueError):
                digest.update(b"missing")
        return digest.hexdigest()

    @classmethod
    def execute(cls, references, target_megapixels=0.25, resampling_method="Lanczos",
                upscale_small_images=False):
        doc = parse_document(references)
        bundle, summary = build_bundle(doc, target_megapixels, resampling_method, upscale_small_images)
        logger.info("[H3 Reference Hub] %d images, %d videos, %d audios",
                    len(bundle["images"]), len(bundle["videos"]), len(bundle["audios"]))
        return io.NodeOutput(bundle, bundle["manifest"],
                             ui={"h3_refs": [{"items": summary, "manifest": bundle["manifest"]}]})


class H3ReferenceToVideo(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id=REF2V_NODE_ID, display_name="H3 Reference to Video (Pack)",
            category="Amiaomiao H3/References",
            description="Takes the reference pack from 'H3 References' and builds conditions in the order and numbering of the native MiniMax H3 Reference to Video.",
            inputs=[
                io.Clip.Input("clip"),
                H3Refs.Input("refs", display_name="Reference pack"),
                io.Vae.Input("vae", optional=True, tooltip="Video VAE. When not connected, reference images and videos only affect text encoding."),
                io.Vae.Input("audio_vae", optional=True, tooltip="Audio VAE. When not connected, reference audios only affect text encoding."),
                io.String.Input("prompt", multiline=True, dynamic_prompts=True),
                io.Int.Input("width", default=1344, min=32, max=16384, step=32),
                io.Int.Input("height", default=768, min=32, max=16384, step=32),
                io.Int.Input("length", default=124, min=5, max=3600, step=17,
                             tooltip="Frame count at 24fps (124 is about 5 s; the trained range is about 124-362)."),
                io.Combo.Input("ref_image_size", options=["match", "max"], default="match",
                               tooltip="match: reference images are shrunk to the generated frame area; max: uses the 2048 short side of the reference pipeline, more accurate identity but slower."),
                # Appended last: saved workflows restore widget values by position.
                io.Boolean.Input("follow_reference", default=False, display_name="Follow reference video length",
                                 label_on="Yes", label_off="No",
                                 tooltip="Yes: generated length = length of Video 1 (aligned to 17n+5) and the length above no longer applies; "
                                         "connect the 'Reference frames' output to frames_cap of Motion Context Trim so the final clip is as long as the reference video.\n"
                                         "No: generate with the length above."),
                io.Boolean.Input("pad_reference", default=True, display_name="Keep reference video ending",
                                 tooltip="H3 can only read reference videos at fixed frame counts. When the length does not fit, the native node trims a little off the end. "
                                         "When on, the last frame is repeated to fill the length, so all of the original motion is kept."),
                H3Settings.Input("settings", optional=True, display_name="Generation settings",
                                 tooltip="With 'H3 Generation Settings' connected, width/height, length, follow reference video length and keep reference video ending all come from it, "
                                         "and those fields on this node are hidden."),
                io.Combo.Input("sampling_pass", options=["一采", "二采"], default="一采", display_name="Used for",
                               tooltip="With generation settings connected, decides which size is used: 一采 (first pass) uses the base size, 二采 (second pass) uses the upscaled size."),
            ],
            outputs=[
                io.Conditioning.Output(display_name="positive"),
                io.Latent.Output(),
                io.Int.Output(display_name="length",
                              tooltip="The generation length actually used this run; it can feed other nodes that need the same length."),
                io.Int.Output(display_name="Reference frames",
                              tooltip="When following the reference video this is the real frame count of Video 1; connect it to frames_cap of Motion Context Trim "
                                      "to cut off the padding tail after decoding; 0 when not following (no tail trim)."),
            ],
        )

    @classmethod
    def execute(cls, clip, refs, prompt, width, height, length, ref_image_size="match",
                vae=None, audio_vae=None, follow_reference=False, pad_reference=True,
                settings=None, sampling_pass="一采"):
        try:
            from comfy_extras.nodes_minimax_h3 import MiniMaxH3ReferenceToVideo
        except ImportError as exc:
            raise RuntimeError("The current ComfyUI has no native MiniMax H3 nodes; update ComfyUI first.") from exc
        if settings is not None:
            check_settings(settings)
            second = sampling_pass == "二采"
            if second and settings.get("single_pass"):
                raise ValueError("'H3 Generation Settings (Single Pass)' only supports the first pass. Switch Reference to Video to '一采', or use 'H3 Generation Settings' instead.")
            width = settings["width_2"] if second else settings["width"]
            height = settings["height_2"] if second else settings["height"]
            length = settings["length"]
            follow_reference, pad_reference = settings["follow_reference"], settings["pad_reference"]
        inputs = bundle_inputs(refs, pad_videos=bool(pad_reference))
        if inputs["ref_video_audios"] and (vae is None or audio_vae is None):
            missing = ", ".join(name for name, value in (("vae (video VAE)", vae),
                                                         ("audio_vae (audio VAE)", audio_vae))
                               if value is None)
            raise ValueError(f"To encode the original audio of reference videos, connect {missing} on 'H3 Reference to Video (Pack)'.")
        videos = (refs or {}).get("videos") or []
        first = int(videos[0]["frames"].shape[0]) if videos else 0
        length, frames_cap = plan_length(bool(follow_reference), length, first)
        result = MiniMaxH3ReferenceToVideo.execute(
            clip, prompt, width, height, length, ref_image_size=ref_image_size,
            vae=vae, audio_vae=audio_vae, **inputs)
        return io.NodeOutput(*result.result, length, frames_cap)


class H3GenerationSettings(io.ComfyNode):
    """Duration, picture size for both passes and the reference options, in one place."""

    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id=SETTINGS_NODE_ID, display_name="H3 Generation Settings",
            category="Amiaomiao H3/References",
            description="Sets the video duration, aspect ratio (ratio + orientation + pixels) and the second-pass upscale factor; one wire feeds both the first and the second pass.",
            inputs=[
                io.Float.Input("seconds", default=5.0, min=0.2, max=150.0, step=0.1, round=0.01,
                               display_name="Video duration (s)"),
                io.Boolean.Input("follow_reference", default=False, display_name="Follow Video 1",
                                 label_on="Yes", label_off="No"),
                io.Combo.Input("ratio", options=RATIO_NAMES, default="16:9", display_name="Ratio"),
                io.Combo.Input("orientation", options=ORIENTATIONS, default="横", display_name="Orientation"),
                io.Float.Input("megapixels", default=0.98, min=0.1, max=8.0, step=0.01, round=0.01,
                               display_name="Pixels (MP)"),
                io.Float.Input("upscale", default=2.0, min=1.0, max=4.0, step=0.05, round=0.01,
                               display_name="2nd-pass upscale factor"),
                io.Boolean.Input("pad_reference", default=True, display_name="Keep reference video ending",
                                 tooltip="H3 can only read reference videos at fixed frame counts. When the length does not fit, the native node trims a little off the end. "
                                         "When on, the last frame is repeated to fill the length, so all of the original motion is kept."),
                io.Int.Input("custom_width", default=1344, min=64, max=8192, step=32, display_name="Custom width"),
                io.Int.Input("custom_height", default=768, min=64, max=8192, step=32, display_name="Custom height"),
                H3Refs.Input("refs", optional=True, display_name="Reference pack",
                             tooltip="Used to read the reference video length when following Video 1 (optional)."),
            ],
            outputs=[
                H3Settings.Output(display_name="Generation settings"),
                io.Int.Output(display_name="1st-pass width", tooltip="First-pass frame width (aligned to 32). A Ref2V with 'Generation settings' connected does not need this."),
                io.Int.Output(display_name="1st-pass height", tooltip="First-pass frame height (aligned to 32). A Ref2V with 'Generation settings' connected does not need this."),
                io.Int.Output(display_name="2nd-pass width",
                              tooltip="Connect to width of the native 'MiniMax H3 Latent Upscale With Model'. "
                                      "A second-pass Ref2V with 'Generation settings' connected and '二采' selected uses the same value, so the upscaled latent matches the second-pass size."),
                io.Int.Output(display_name="2nd-pass height",
                              tooltip="Connect to height of the native 'MiniMax H3 Latent Upscale With Model'. "
                                      "A second-pass Ref2V with 'Generation settings' connected and '二采' selected uses the same value, so the upscaled latent matches the second-pass size."),
                io.Int.Output(display_name="length", tooltip="Generated frame count (24fps, aligned to 17n+5)."),
                io.Float.Output(display_name="Video duration (s)", tooltip="length ÷ 24. Can feed the duration of the prompt composer."),
            ],
        )

    @classmethod
    def execute(cls, seconds, follow_reference, ratio, orientation, megapixels, upscale,
                pad_reference=True, custom_width=1344, custom_height=768, refs=None):
        settings = build_settings(seconds, follow_reference, ratio, orientation, megapixels, upscale,
                                  pad_reference, custom_width, custom_height)
        videos = (refs or {}).get("videos") or [] if isinstance(refs, dict) else []
        ui = {k: settings[k] for k in ("width", "height", "width_2", "height_2", "length", "seconds")}
        if settings["follow_reference"]:
            if not videos:
                raise ValueError("'H3 Generation Settings' has the final clip length following Video 1, but the reference pack has no enabled video. Enable a video, or turn this switch off.")
            frames = int(videos[0]["frames"].shape[0])
            settings["length"], settings["seconds"] = plan_length(True, 0, frames)[0], frames / 24.0
            item = next((row for row in (refs.get("items") or []) if row.get("kind") == "video"), {})
            ui.update(length=settings["length"], seconds=settings["seconds"], reference_frames=frames,
                      reference_name=item.get("name") or "Video 1")
        return io.NodeOutput(settings, settings["width"], settings["height"], settings["width_2"],
                             settings["height_2"], settings["length"], settings["length"] / 24.0,
                             ui={"h3_settings": [ui]})


# Register as a peer: ComfyUI caches output metadata on the node class, and a
# subclass would inherit the dual node's cached RETURN_TYPES once it is loaded.
class H3GenerationSettingsSingle(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        schema = H3GenerationSettings.define_schema()
        schema.node_id = SINGLE_SETTINGS_NODE_ID
        schema.display_name = "H3 Generation Settings (Single Pass)"
        schema.description = "Sets the video duration, reference video and final clip aspect ratio for single-pass sampling. Connect it to the first pass of 'H3 Reference to Video'."
        schema.inputs = [item for item in schema.inputs if item.id != "upscale"]
        schema.outputs = [
            schema.outputs[0],
            io.Int.Output(display_name="Final width", tooltip="Final clip width aligned to 32."),
            io.Int.Output(display_name="Final height", tooltip="Final clip height aligned to 32."),
            *schema.outputs[5:],
        ]
        return schema

    @classmethod
    def execute(cls, seconds, follow_reference, ratio, orientation, megapixels,
                pad_reference=True, custom_width=1344, custom_height=768, refs=None):
        result = H3GenerationSettings.execute(seconds, follow_reference, ratio, orientation, megapixels,
                                              1.0, pad_reference, custom_width, custom_height, refs)
        settings, width, height, _, _, length, duration = result.result
        ui = result.ui["h3_settings"][0]
        return io.NodeOutput({**settings, "single_pass": True}, width, height, length, duration,
                             ui={"h3_settings": [{k: v for k, v in ui.items() if k not in ("width_2", "height_2")}]})


class H3TwoPassSigmas(io.ComfyNode):
    """v3.2's sigma subgraph in one node: one schedule for both passes, low-noise extra steps, split."""

    @classmethod
    def define_schema(cls):
        import comfy.samplers
        from .two_pass import SPACINGS
        return io.Schema(
            node_id="AmiaomiaoH3_TwoPassSigmas", display_name="H3 Two-Pass Sigmas",
            category="Amiaomiao H3/References",
            description="The first and second pass share one noise schedule: it is generated from the total steps, refined with extra steps in the low-noise stage, then split at the first-pass step count.",
            inputs=[
                io.Model.Input("model"),
                io.Combo.Input("scheduler", options=comfy.samplers.SCHEDULER_NAMES, default="simple"),
                io.Int.Input("first_steps", default=6, min=1, max=200, display_name="First-pass steps",
                             tooltip="4–8 recommended."),
                io.Int.Input("second_steps", default=4, min=1, max=200, display_name="Second-pass steps",
                             tooltip="3–5 recommended."),
                io.Int.Input("extra_steps", default=1, min=0, max=15, display_name="Extra low-noise steps",
                             tooltip="Extra steps added in the low-noise stage so the detail-forming stage runs finer, reducing grain and flicker on fast-moving edges. 0 = none."),
                io.Float.Input("start_at_sigma", default=0.7, min=0.0, max=20.0, step=0.01,
                               display_name="Extra-step start sigma", advanced=True),
                io.Float.Input("end_at_sigma", default=0.0, min=0.0, max=5.0, step=0.01,
                               display_name="Extra-step end sigma", advanced=True),
                io.Combo.Input("spacing", options=list(SPACINGS), default="cosine", display_name="Extra-step spacing",
                               advanced=True, tooltip="cosine gets denser toward 0."),
            ],
            outputs=[
                io.Sigmas.Output(display_name="1st-pass sigmas"),
                io.Sigmas.Output(display_name="2nd-pass sigmas"),
            ],
        )

    @classmethod
    def execute(cls, model, scheduler, first_steps, second_steps, extra_steps=1, start_at_sigma=0.7,
                end_at_sigma=0.0, spacing="cosine"):
        import comfy.samplers
        from .two_pass import refine_sigmas, split_two_pass
        sigmas = comfy.samplers.calculate_sigmas(model.get_model_object("model_sampling"), scheduler,
                                                 int(first_steps) + int(second_steps)).cpu()
        sigmas = refine_sigmas(sigmas, int(extra_steps), float(start_at_sigma), float(end_at_sigma), spacing)
        return io.NodeOutput(*split_two_pass(sigmas, int(first_steps)))


class H3SecondPassPrepare(io.ComfyNode):
    """Upscale the pass-1 latent to the pass-2 template size and reconcile it with the template."""

    @classmethod
    def define_schema(cls):
        from .two_pass import AUDIO_POLICIES, SECOND_PASS_AUDIO_SOURCES
        return io.Schema(
            node_id="AmiaomiaoH3_SecondPassPrepare", display_name="H3 Second Pass Prepare",
            category="Amiaomiao H3/References",
            description="Upscales the first-pass result to the second-pass size (native MiniMax H3 latent upscale), then aligns and checks it against the second-pass template and conditions, "
                        "and outputs a latent and positive ready for the second pass.",
            inputs=[
                io.LatentUpscaleModel.Input("upscale_model", display_name="Upscale model",
                                            tooltip="Connect the native 'Load Latent Upscale Model'."),
                io.Latent.Input("first_pass", display_name="1st-pass latent", tooltip="Output of the first-pass sampler."),
                io.Latent.Input("template", display_name="2nd-pass template",
                                tooltip="LATENT of the second-pass 'H3 Reference to Video (Pack)'. The upscale size is taken from it, so no separate width/height is needed."),
                io.Conditioning.Input("positive", display_name="2nd-pass positive",
                                      tooltip="The conditions of the second-pass branch (after the second-pass Motion Context / timeline). Connecting the first-pass conditions by mistake raises an error."),
                io.Combo.Input("audio_policy", options=list(AUDIO_POLICIES), default="auto", advanced=True,
                               tooltip="auto: uses the template audio when it is locked or partially remixed, otherwise keeps the first-pass audio."),
                io.Combo.Input("second_pass_audio_source", options=list(SECOND_PASS_AUDIO_SOURCES),
                               default="legacy_policy", advanced=True,
                               tooltip="legacy_policy: decided by audio_policy; the second pass keeps refining the audio (default). "
                                       "first_pass: locks the first-pass audio; the second pass only refines the picture."),
                io.Float.Input("second_pass_audio_strength", default=0.0, min=0.0, max=1.0, step=0.01, advanced=True,
                               tooltip="Only applies when second_pass_audio_source is not legacy_policy. 0 = fully lock the selected audio."),
                # Appended last: saved workflows restore widget values by position.
                io.Boolean.Input("keep_video_refs", default=True, display_name="Keep reference videos",
                                 label_on="Keep", label_off="Filter",
                                 tooltip="Keep (default): the second pass uses all references.\n"
                                         "Filter: removes only the reference videos (with their original audio) from the second-pass conditions, keeping reference images, standalone reference audios and the encoded prompt, "
                                         "without re-encoding text; this clearly lowers the second-pass token count and VRAM use (good when the first pass has fixed the motion and the second pass only refines detail)."),
            ],
            outputs=[
                io.Latent.Output(display_name="2nd-pass latent"),
                io.Conditioning.Output(display_name="positive"),
                io.String.Output(display_name="Report"),
            ],
        )

    @classmethod
    def execute(cls, upscale_model, first_pass, template, positive, audio_policy="auto",
                second_pass_audio_source="legacy_policy", second_pass_audio_strength=0.0,
                keep_video_refs=True):
        from comfy_extras.nodes_minimax_h3 import MiniMaxH3LatentUpscaleWithModel
        from .two_pass import nested_parts, reconcile_two_pass
        first_video, _audio = nested_parts(first_pass["samples"], "1st-pass latent")
        template_video, _audio = nested_parts(template["samples"], "2nd-pass template")
        if first_video.shape[2] != template_video.shape[2]:
            raise ValueError(f"The first pass has {first_video.shape[2]} latent frames, the second-pass template has {template_video.shape[2]}. "
                             "Both passes must use the same length (connect both to 'H3 Generation Settings').")
        height, width = int(template_video.shape[3]) * 16, int(template_video.shape[4]) * 16
        src_h, src_w = int(first_video.shape[3]) * 16, int(first_video.shape[4]) * 16
        if width < src_w or height < src_h:
            raise ValueError(f"The second-pass template {width}x{height} is smaller than the first pass {src_w}x{src_h}. The latent upscale model can only upscale; "
                             "check that the second-pass Ref2V has '二采' selected.")
        upscaled = MiniMaxH3LatentUpscaleWithModel.execute(upscale_model, first_pass, width, height).result[0]
        latent, positive_out, report = reconcile_two_pass(
            upscaled, template, positive, audio_policy, second_pass_audio_source, second_pass_audio_strength,
            keep_video_refs=bool(keep_video_refs))
        if report["dropped_video_refs"]:
            logger.info("[H3 Second Pass Prepare] Filtered out %d reference videos (%d references remain).",
                        report["dropped_video_refs"], report["conditioning"]["refs"])
        report.update(first_pass_size=[src_w, src_h], second_pass_size=[width, height])
        return io.NodeOutput(latent, positive_out, json.dumps(report, ensure_ascii=False))


class H3Prompt(io.ComfyNode):
    """Plain H3 prompt text. The panel adds @ references to the connected hub's cards."""

    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id=PROMPT_NODE_ID, display_name="H3 Prompt",
            category="Amiaomiao H3/References",
            description="Type or paste an H3 prompt directly; with 'H3 References' connected, @ inserts reference numbers.",
            inputs=[
                io.String.Input("text", multiline=True, dynamic_prompts=True, default="",
                                display_name="Prompt"),
                H3Refs.Input("refs", optional=True, display_name="Reference pack",
                             tooltip="Connect 'H3 References' to @-mention references in the panel; this does not affect the output text."),
            ],
            outputs=[io.String.Output(display_name="Prompt")],
        )

    @classmethod
    def execute(cls, text, refs=None):
        if isinstance(refs, dict):
            known = {item.get("label") for item in refs.get("items") or []}
            known |= {item.get("audio_label") for item in refs.get("items") or [] if item.get("audio_label")}
            missing = sorted(set(re.findall(r"<(?:Picture|Video|Audio) \d+>", text or "")) - known)
            if missing:
                logger.warning("[H3 Prompt] %s in the prompt has no matching enabled reference", ", ".join(missing))
        return io.NodeOutput(text or "")


def _can_detach(patcher):
    """Return True when detaching does not trip ModelPatcherDynamic's non-CPU assert."""
    load_device = getattr(patcher, "load_device", None)
    return not getattr(patcher, "is_dynamic", lambda: False)() or getattr(load_device, "type", None) != "cpu"


def _unload_loaded_entries(model_management, patcher):
    """Unload and remove loaded-model entries matching the base patcher."""
    for index in range(len(model_management.current_loaded_models) - 1, -1, -1):
        entry = model_management.current_loaded_models[index]
        loaded = entry.model
        if loaded is None or loaded.clone_base_uuid != patcher.clone_base_uuid:
            continue
        # model_unload() releases Dynamic VRAM vbars and aimdo HostBuffers before popping.
        if _can_detach(loaded):
            if getattr(entry, "model_finalizer", None) is not None:
                entry.model_unload(unpatch_weights=True)
            else:
                loaded.detach(unpatch_all=True)
        model_management.current_loaded_models.pop(index)


def _release_dynamic_ram(patcher):
    """Release Dynamic VRAM vbars and HostBuffers while keeping dynamic_pins for prompt end."""
    if _can_detach(patcher):
        patcher.detach(unpatch_all=True)
    if hasattr(patcher, "partially_unload_ram"):
        # Keep model.dynamic_pins intact so PromptModelTracker.end() can call
        # release_prompt_ref() without hitting KeyError after execution finishes.
        load_device = getattr(patcher, "load_device", None)
        dynamic_pins = getattr(getattr(patcher, "model", None), "dynamic_pins", None)
        if not isinstance(dynamic_pins, dict) or load_device in dynamic_pins:
            patcher.partially_unload_ram(1e32)


class H3ReleaseTextEncoder(io.ComfyNode):
    """Free one CLIP after its prompts are encoded, and make the next run load it again."""

    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id="AmiaomiaoH3_ReleaseTextEncoder", display_name="H3 Release Text Encoder",
            category="Amiaomiao H3/VRAM",
            description="After both the first- and second-pass prompts are encoded, frees the VRAM and RAM used by CLIP; it is reloaded on the next run.",
            inputs=[
                io.AnyType.Input("pass_through", display_name="Pass through",
                                 tooltip="Connect a wire from before the second pass prepare, e.g. the LATENT of the second-pass Ref2V; this node outputs it unchanged."),
                io.Clip.Input("clip", display_name="CLIP",
                              tooltip="Connect the output of the same CLIP loader."),
                io.Boolean.Input("enabled", default=False, display_name="Release text encoder",
                                 label_on="On", label_off="Off",
                                 tooltip="When off, passes through unchanged. When on, the next run has to reload the text encoder, which takes a few extra seconds."),
            ],
            outputs=[io.AnyType.Output(display_name="Pass through")],
        )

    @classmethod
    def execute(cls, pass_through, clip, enabled=False):
        if not enabled:
            return io.NodeOutput(pass_through)
        import comfy.model_management as model_management
        from server import PromptServer

        patcher = getattr(clip, "patcher", None)
        model = getattr(patcher, "model", None)
        if model is None:
            raise ValueError("H3 Release Text Encoder: no CLIP to release was found. Connect the output of a CLIP loader.")
        _unload_loaded_entries(model_management, patcher)
        _release_dynamic_ram(patcher)
        model.to("meta")
        PromptServer.instance.prompt_queue.set_flag("free_memory", True)
        model_management.cleanup_models_gc()
        gc.collect()
        model_management.soft_empty_cache()
        if sys.platform.startswith("linux"):
            try:
                import ctypes
                ctypes.CDLL("libc.so.6").malloc_trim(0)
            except OSError:
                pass
        logger.info("[H3 Release Text Encoder] CLIP released; the node cache is cleared after this run and it is reloaded on the next run.")
        return io.NodeOutput(pass_through)


NODE_LIST = [H3ReferenceHub, H3ReferenceToVideo, H3GenerationSettings, H3GenerationSettingsSingle, H3TwoPassSigmas, H3SecondPassPrepare,
             H3Prompt, H3ReleaseTextEncoder]
