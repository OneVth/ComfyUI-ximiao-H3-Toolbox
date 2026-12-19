"""Clip Bin long-video builder: pick the shots in the panel, get one film back.

The bin already holds every generated segment's video; the missing step is the
stitching. This node reads the archived videos back in the card order shown on the
panel and writes one long film, so the user no longer has to line the segments up by
hand.

It is a read-side node like the Pickers: it never writes into a card and never
touches a latent. Matching segments are still stream-copied; re-encoding happens
only when the segments cannot be joined as they are or the user restores the
original speed of slowed-down cuts. The node itself exposes one VIDEO output,
which the front-end panel and the inline preview both use; the per-segment audit
goes to the ComfyUI log.
"""

from comfy_api.latest import io, InputImpl, ui

import logging

from .long_builder import (
    build_long_video,
    long_video_fingerprint,
    record_long_video_output,
    JOIN_AUTO,
    JOIN_MODES,
    PLAYBACK_SPEED_OPTIONS,
    VARIANT_PREFER_UP,
    VARIANT_POLICIES,
)

logger = logging.getLogger("minimax_clip_bin_long")


class MiniMaxClipBinLongBuilderNode(io.ComfyNode):
    """Concatenates the archived videos of a project into one long video.

    Order comes from the card deck on the panel: by shot number (Shot 1, Shot 2, ...),
    which is the order the film was generated in, or in the order the user dragged the
    cards into. The panel lists the cards, one click leaves a take out, and dragging a
    card moves it along the timeline. Every segment is measured with ffprobe before anything is
    written, so mismatched resolution, frame rate or audio parameters are reported
    instead of producing a broken film.
    """

    @classmethod
    def define_schema(cls) -> io.Schema:
        return io.Schema(
            node_id='MiniMaxClipBinLongBuilder',
            display_name='MiniMax H3 Clip Long Builder (long video join)',
            category='MiniMaxH3/ClipStream',
            description='Reads the archived MP4s of Clip Bin cards in shot order, checks parameter consistency, joins them into one long video with ffmpeg and previews it on the node.',
            is_output_node=True,
            inputs=[
                io.String.Input('project_name', advanced=True, default='Default_Project',
                                tooltip='[Project library name] The project dropdown on the panel writes here. You can also type it; then click Refresh on the panel and pick cards.'),
                io.String.Input('exclude_clips', optional=True, advanced=True, default='',
                                tooltip='[Excluded shots] Cards deselected on the panel are written here (clip_ids separated by commas). They are left out of the join; typing part of a shot tag also works.'),
                io.String.Input('clip_order', optional=True, advanced=True, default='',
                                tooltip='[Manual order] Written automatically after dragging cards on the panel (clip_ids separated by commas); the final video plays in this order. Empty = shot number order; cards not listed here are still appended by number, and "By shot number" on the panel clears it.'),
                io.Combo.Input('variant_policy', options=list(VARIANT_POLICIES), advanced=True, default=VARIANT_PREFER_UP,
                               tooltip='[Which variant video]\n• 优先二采 (prefer 2nd pass): use the second-pass video when the card has one, otherwise fall back to the first pass (recommended).\n• 仅一采 / 仅二采 (1st pass only / 2nd pass only): use only that variant; a segment without it is skipped and noted in the log.'),
                io.Combo.Input('join_mode', options=list(JOIN_MODES), advanced=True, default=JOIN_AUTO,
                               tooltip='[Join method]\n• auto: lossless stream copy when resolution, frame rate and audio parameters match (fastest, no quality loss), otherwise re-encode to unify.\n• copy: lossless copy only; mismatched parameters raise an error. For projects whose parameters are known to match.\n• reencode: always re-encode, to force clips of different resolutions together.'),
                io.Float.Input('fps', optional=True, advanced=True, default=24.0, min=1.0, max=240.0, step=0.001,
                               tooltip='[Base frame rate] The frame rate the clips were generated at (default 24). Normal re-encoding outputs at this value; when restoring original speed it is divided by the slow-motion factor, e.g. 24fps + 0.5x → 48fps, 24fps + 0.75x → 32fps, so no frames are dropped.'),
                io.String.Input('output_name', optional=True, advanced=True, default='',
                                tooltip='[Output file name] Optional; empty = project_segments_timestamp.mp4. Output goes to output/h3_long/<project>/ and does not enter the card library.'),
                io.Combo.Input('playback_speed', options=list(PLAYBACK_SPEED_OPTIONS), optional=True,
                               advanced=True, default='1.0x',
                               tooltip='[Clip slow-motion factor] If the clips were slowed down in Manager / Smart Split, pick the same factor here to restore original speed: 0.5x → 2x, 0.75x → about 1.3333x. 1.0x restores nothing and keeps the normal join.'),
                io.Float.Input('playback_speed_custom', optional=True, advanced=True, default=1.0,
                               min=0.1, max=1.0, step=0.1,
                               tooltip='[Custom clip slow-motion factor] Only used when the previous option is custom; range 0.1–1.0. Builder restores the final speed by the reciprocal, with audio atempo keeping pitch.'),
                io.Combo.Input('asset_kind', options=['dual', 'single'], optional=True,
                               advanced=True, default='dual',
                               tooltip='[Card type] dual: Dual Saver only; single: standard Saver only. Types are strictly separated and never mixed in one join.'),
            ],
            outputs=[
                io.Video.Output('video', tooltip='The joined long video: connect to SaveVideo / VHS_VideoCombine; the node also previews it inline.'),
            ],
        )

    @classmethod
    def fingerprint_inputs(cls,
                           project_name: str = "Default_Project",
                           exclude_clips: str = "",
                           clip_order: str = "",
                           variant_policy: str = VARIANT_PREFER_UP,
                           join_mode: str = JOIN_AUTO,
                           fps: float = 24.0,
                           output_name: str = "",
                           playback_speed: str = "1.0x",
                           playback_speed_custom: float = 1.0,
                           asset_kind: str = "dual",
                           **kwargs):
        return long_video_fingerprint(
            project_name=project_name,
            asset_kind=asset_kind,
            exclude_clips=exclude_clips,
            clip_order=clip_order,
            variant_policy=variant_policy,
            join_mode=join_mode,
            fps=fps,
            output_name=output_name,
            playback_speed=playback_speed,
            playback_speed_custom=playback_speed_custom,
            owner=cls.__name__,
        )

    @classmethod
    def execute(cls,
               project_name: str = "Default_Project",
               exclude_clips: str = "",
               clip_order: str = "",
               variant_policy: str = VARIANT_PREFER_UP,
               join_mode: str = JOIN_AUTO,
               fps: float = 24.0,
               output_name: str = "",
               playback_speed: str = "1.0x",
               playback_speed_custom: float = 1.0,
               asset_kind: str = "dual",
               **kwargs) -> io.NodeOutput:
        result = build_long_video(
            project_name=project_name,
            asset_kind=asset_kind,
            exclude_clips=exclude_clips,
            clip_order=clip_order,
            variant_policy=variant_policy,
            join_mode=join_mode,
            fps=fps,
            output_name=output_name,
            playback_speed=playback_speed,
            playback_speed_custom=playback_speed_custom,
        )
        fp = cls.fingerprint_inputs(
            project_name=project_name,
            exclude_clips=exclude_clips,
            clip_order=clip_order,
            variant_policy=variant_policy,
            join_mode=join_mode,
            fps=fps,
            output_name=output_name,
            playback_speed=playback_speed,
            playback_speed_custom=playback_speed_custom,
            asset_kind=asset_kind,
        )
        record_long_video_output(cls.__name__, fp, result["path"])
        for warning in result["warnings"]:
            logger.warning("[Long Builder] %s", warning)
        # The sockets were dropped on purpose, so the audit trail lives in the log.
        logger.info("[Long Builder]\n%s", result["report"])
        return cls.result_output(result)

    @classmethod
    def result_output(cls, result):
        return io.NodeOutput(
            InputImpl.VideoFromFile(result["path"]),
            ui=ui.PreviewVideo([ui.SavedResult(result["filename"], result["subfolder"],
                                              io.FolderType.output)]),
        )


class H3LongBuilderV3(MiniMaxClipBinLongBuilderNode):
    @classmethod
    def define_schema(cls):
        schema = super().define_schema()
        schema.node_id = "H3LongBuilderV3"
        schema.display_name = "H3 Long Video Join V3"
        schema.outputs = []
        return schema

    @classmethod
    def result_output(cls, result):
        return io.NodeOutput(ui={
            "h3v3_film": [{
                "filename": result["filename"], "subfolder": result["subfolder"], "type": "output",
                "frames": result["total_frames"], "seconds": result["duration_seconds"],
                "report": result["report"], "warnings": result["warnings"],
            }],
        })


NODE_LIST = [MiniMaxClipBinLongBuilderNode, H3LongBuilderV3]
