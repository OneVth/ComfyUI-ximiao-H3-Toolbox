import json
import math
from comfy_api.latest import io
from .core import compile_document, default_document

NODE_ID = "AmiaomiaoH3_PromptComposer"


class H3PromptComposer(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id=NODE_ID, display_name="H3 Prompt Composer",
            category="Amiaomiao H3/Prompt",
            description="Compose mode edits the Chinese prompt in six sections, with sentence patterns, reference links and format marks. Native mode edits the full text directly.",
            inputs=[
                io.String.Input("document", default=json.dumps(default_document(), ensure_ascii=False),
                                multiline=True, tooltip="Versioned structured draft, saved with the workflow; it can also be filled in directly through the API."),
                io.Boolean.Input("strict", default=True, display_name="Block output with errors",
                                 tooltip="When on, errors such as invalid references or missing official numbers block execution. Reminders about content still to fill in do not."),
                io.Int.Input("mc_overlap_frames", default=22, min=0, max=4096,
                             display_name="Overlap frames",
                             tooltip="Match the Motion Context overlap frames. Default 22 frames (about 0.92 s at 24fps)."),
                io.Int.Input("mc_trim_frames", default=22, min=0, max=4096,
                             display_name="Trim frames",
                             tooltip="Match the Motion Context trim frames. Default 22 frames; only applies in cut-to-next-shot mode."),
            ],
            outputs=[
                io.String.Output(display_name="Prompt"),
                io.String.Output(display_name="Structured draft"),
                io.String.Output(display_name="Check report"),
                io.Float.Output(display_name="Video duration (s)"),
            ],
        )

    @classmethod
    def execute(cls, document, strict=True, mc_overlap_frames=22, mc_trim_frames=22):
        result = compile_document(document, mc_overlap_frames=mc_overlap_frames,
                                  mc_trim_frames=mc_trim_frames)
        duration_ms = result["document"]["duration_ms"]
        if (isinstance(duration_ms, bool) or not isinstance(duration_ms, (int, float))
                or not math.isfinite(duration_ms) or duration_ms <= 0):
            raise ValueError("The video duration must be a valid number of seconds greater than zero; check the duration in the video plan.")
        duration_seconds = duration_ms / 1000.0
        errors = [row for row in result["issues"] if row["level"] == "error"]
        if strict and errors:
            raise ValueError("H3 prompt check failed:\n" + "\n".join(
                row["path"] + "：" + row["message"] for row in errors))
        report = json.dumps({"issues": result["issues"], "speaker_map": result["speaker_map"],
                             "translation": result["translation"]}, ensure_ascii=False)
        return io.NodeOutput(result["prompt"], json.dumps(result["document"], ensure_ascii=False),
                             report, duration_seconds, ui={"h3_prompt": [result]})


NODE_LIST = [H3PromptComposer]
