"""Select and verify the output graph of the opt-in H3 draft workflow."""
from __future__ import annotations

import copy
import hashlib
import json
import logging
import os

from comfy_api.latest import io

from .clip_bin_manager import filter_clips_by_kind, get_project_dir, load_project_index, stage_card_category
from .v2_core import (FLOW_SINGLE, LATEST, MODE_CONTINUE, is_latest, normalize_mode,
                      normalize_passes, resolve_target, shot_label)

LOGGER = logging.getLogger(__name__)
PICKER = "AmiaomiaoH3_MiniMaxClipStagePicker"
PICKERS = (PICKER, "AmiaomiaoH3_MiniMaxClipStagePickerMotionV2")
SAVER = "AmiaomiaoH3_MiniMaxClipStageSaver"
ERROR = "AmiaomiaoH3_MiniMaxClipStageError"
PREPARE = "AmiaomiaoH3_SecondPassPrepare"
SAMPLER = "SamplerCustomAdvanced"
RELEASE_TEXT_ENCODER = "AmiaomiaoH3_ReleaseTextEncoder"
MOTION = "AmiaomiaoH3_MiniMaxH3MotionContextClipStreamV2"
MOTION_HELPERS = ("AmiaomiaoH3_MiniMaxH3MotionContextPreparedHoldV2",
                  "AmiaomiaoH3_MiniMaxH3OverlapRestoreClipStreamV2")
WIRE_LABELS = {"latent_1": "1st-pass latent", "draft_video": "draft video", "latent_2": "2nd-pass latent", "video": "final video"}


def _fail(title, why, fix):
    """First line is the short title shown in the error list; the rest goes to the details tooltip."""
    return ValueError(f"{title}\nCause: {why}\nFix: {fix}")

# Restore literal settings, never a graph or a connection from disk. The current
# graph (and any non-restored inputs) must still match before we accept a replay.
SNAPSHOT = {
    "AmiaomiaoH3_GenerationSettings": {"seconds", "follow_reference", "ratio", "orientation",
                                      "megapixels", "pad_reference", "custom_width", "custom_height"},
    "AmiaomiaoH3_ReferenceHub": {"references", "target_megapixels", "resampling_method", "upscale_small_images"},
    "AmiaomiaoH3_Prompt": {"text"},
    "PrimitiveStringMultiline": {"value"},
    "AmiaomiaoH3_H3 Guide Timeline v2": {"guides", "enable_guide"},
    "AmiaomiaoH3_H3 Guide Timeline v2 B": {"enable_guide"},
    "Seed (rgthree)": {"seed"},
    "RandomNoise": {"noise_seed"},
}


def _is_link(value):
    return isinstance(value, list) and len(value) == 2 and isinstance(value[0], str) and type(value[1]) is int


def _literal(value):
    return value is None or type(value) in (str, bool, int, float)


def _closure(graph, roots):
    seen, active = set(), set()

    def visit(node_id):
        if node_id in active:
            raise _fail(f"Wiring loop (node #{node_id})", "The output of this node loops back into its own input through the links, so the execution order cannot be determined.",
                        f"Find node #{node_id} on the canvas and disconnect the link that loops back to itself.")
        if node_id in seen:
            return
        if node_id not in graph:
            raise _fail(f"Connected node #{node_id} not found", "A link points to this node, but it is not part of this submission (it may have been deleted or muted).",
                        f"Restore node #{node_id}, or delete the links connected to it.")
        active.add(node_id)
        for value in graph[node_id]["inputs"].values():
            if _is_link(value):
                visit(value[0])
        active.remove(node_id)
        seen.add(node_id)

    for root in roots:
        visit(root)
    return seen


def _wired(inputs, name):
    value = inputs.get(name)
    if not _is_link(value):
        label = WIRE_LABELS.get(name, name)
        raise _fail(f"Clip Saver is missing the '{label}' input ({name})", f"Reroll traces upstream from {name} to find the matching sampling branch.",
                    f"Connect the {label} to the {name} input of 'H3 Clip Saver v2'.")
    return value


def _samplers(graph, nodes):
    return {nid for nid in nodes if graph[nid]["class_type"] == SAMPLER}


def _motion_pass(graph, path, stage, config):
    nodes = [nid for nid in path if graph[nid]["class_type"] == MOTION]
    if not nodes:
        return None
    if len(nodes) != 1:
        raise _fail("The current sampling branch has more than one Motion Context V2", "Cannot tell which tail-trim state to save.",
                    "Keep only one Motion Context V2 per sampling branch.")
    inputs = graph[nodes[0]]["inputs"]
    defaults = config.get("motion_passes", {}).get(stage, config)
    mode = inputs.get("hold_mode", "inherit")
    drop = inputs.get("geiru_drop", "inherit")
    if mode not in ("inherit", "pinned", "masked") or drop not in ("inherit", "off", "on"):
        raise _fail("Cannot read the Motion Context V2 continuation settings", "Saving a clip needs this branch's continuation mode and tail-trim state to be known at submission time.",
                    "Choose the continuation mode and Geiru Drop directly on Motion Context V2.")
    return nodes[0], {"hold_mode": defaults.get("hold_mode", "pinned") if mode == "inherit" else mode,
                      "geiru_drop": bool(defaults.get("geiru_drop")) if drop == "inherit" else drop == "on"}


def _resolve_int_input(graph, value, depth=0):
    """Resolve an integer seed literal directly or by following upstream seed/primitive links."""
    if type(value) is int:
        return value
    if not _is_link(value) or depth >= 8:
        return None
    node = graph.get(value[0])
    if not isinstance(node, dict):
        return None
    inputs = node.get("inputs") or {}
    for key in ("seed", "noise_seed", "value", "int", "number", "a"):
        if key in inputs:
            found = _resolve_int_input(graph, inputs[key], depth + 1)
            if found is not None:
                return found
    return None


def _extract_branch_seed(graph, nodes, sampler_ids=None):
    """Extract the effective integer seed feeding a sampling branch."""
    for sid in sorted(sampler_ids or ()):
        node = graph.get(sid)
        if not isinstance(node, dict):
            continue
        inputs = node.get("inputs") or {}
        for key in ("noise", "noise_seed", "seed"):
            if key in inputs:
                found = _resolve_int_input(graph, inputs[key])
                if found is not None:
                    return found
    ordered = sorted(nodes)
    for target_type, key in (("Seed (rgthree)", "seed"), ("RandomNoise", "noise_seed")):
        for nid in ordered:
            node = graph.get(nid)
            if isinstance(node, dict) and node.get("class_type") == target_type:
                found = _resolve_int_input(graph, (node.get("inputs") or {}).get(key))
                if found is not None:
                    return found
    for nid in ordered:
        node = graph.get(nid)
        if not isinstance(node, dict):
            continue
        inputs = node.get("inputs") or {}
        for key in ("seed", "noise_seed"):
            if key in inputs and type(inputs[key]) is int:
                return inputs[key]
    return None


def _resolve_scalar_input(graph, value, kind, depth=0):
    """Resolve a literal scalar (int/float/str) directly or through upstream primitive links."""
    if kind == "int" and type(value) is int:
        return value
    if kind == "float" and isinstance(value, (int, float)) and not isinstance(value, bool):
        return float(value)
    if kind == "str" and isinstance(value, str) and value.strip():
        return value.strip()
    if not _is_link(value) or depth >= 8:
        return None
    node = graph.get(value[0])
    if not isinstance(node, dict):
        return None
    inputs = node.get("inputs") or {}
    for key in ("value", "seed", "noise_seed", "int", "float", "number", "string", "text", "a"):
        if key in inputs:
            found = _resolve_scalar_input(graph, inputs[key], kind, depth + 1)
            if found is not None:
                return found
    return None


def _extract_branch_meta(graph, nodes, sampler_ids=None):
    """Extract model, active LoRAs, and sampler parameters feeding a sampling branch."""
    if not isinstance(graph, dict):
        return {}
    allowed = set(nodes or ())
    meta = {}
    loras = []
    model_name = None

    def _clean_strength(raw, default=1.0):
        val = _resolve_scalar_input(graph, raw, "float")
        return round(val, 3) if val is not None else default

    def _slot_sort_key(key):
        parts = []
        buf = ""
        is_num = False
        for ch in str(key):
            if ch.isdigit() == is_num:
                buf += ch
            else:
                if buf:
                    parts.append((0, int(buf)) if is_num else (1, buf))
                buf = ch
                is_num = ch.isdigit()
        if buf:
            parts.append((0, int(buf)) if is_num else (1, buf))
        return parts

    def _collect_loras_from_node(node):
        ctype = str(node.get("class_type") or "")
        cl = ctype.lower()
        inputs = node.get("inputs") or {}
        if "lora" not in cl:
            return
        node_loras = []
        # Power Lora Loader (rgthree) stores dict slots: lora_1: {on, lora, strength}
        found_slot = False
        for k in sorted(inputs.keys(), key=_slot_sort_key):
            v = inputs[k]
            if isinstance(v, dict) and ("lora" in v or "lora_name" in v):
                found_slot = True
                if v.get("on") is False:
                    continue
                lname = str(v.get("lora") or v.get("lora_name") or "").strip()
                if not lname or lname.lower() == "none":
                    continue
                st = _clean_strength(v.get("strength", v.get("strength_model", 1.0)), 1.0)
                if st == 0:
                    continue
                node_loras.append({"name": lname, "strength": st})
        if found_slot:
            loras.extend(reversed(node_loras))
            return
        # Standard LoraLoader / LoraLoaderModelOnly / WanVideoLoraSelect
        lname = _resolve_scalar_input(graph, inputs.get("lora_name", inputs.get("lora")), "str")
        if lname and lname.lower() != "none":
            raw_st = inputs.get("strength_model", inputs.get("strength", 1.0))
            st = _clean_strength(raw_st, 1.0)
            if st != 0:
                loras.append({"name": lname, "strength": st})

    def _walk_model_chain(start_link):
        nonlocal model_name
        visited = set()
        stack = [start_link]
        while stack:
            link = stack.pop()
            if not _is_link(link):
                continue
            nid = link[0]
            if nid in visited or (allowed and nid not in allowed):
                continue
            visited.add(nid)
            node = graph.get(nid)
            if not isinstance(node, dict):
                continue
            ctype = str(node.get("class_type") or "")
            cl = ctype.lower()
            inputs = node.get("inputs") or {}

            _collect_loras_from_node(node)

            # Check if this node is a diffusion/checkpoint model loader
            if model_name is None and "lora" not in cl and "upscale" not in cl and "vae" not in cl and "clip" not in cl:
                for mkey in ("unet_name", "ckpt_name", "model_name", "diffusion_model"):
                    if mkey in inputs:
                        cand = _resolve_scalar_input(graph, inputs[mkey], "str")
                        if cand and cand.lower() != "none":
                            model_name = cand
                            break

            # Continue walking upstream along model-carrying inputs (fallback to generic passthroughs like ReservedVRAMSetter.anything)
            pushed = False
            for inp_key in ("model", "MODEL", "unet", "diffusion_model", "model_patcher", "pass_through", "pipe", "base_model"):
                if inp_key in inputs and _is_link(inputs[inp_key]):
                    stack.append(inputs[inp_key])
                    pushed = True
            if not pushed:
                for inp_key in ("anything", "any", "input", "input_1", "signal", "value", "obj", "a"):
                    if inp_key in inputs and _is_link(inputs[inp_key]):
                        stack.append(inputs[inp_key])
                        pushed = True

    for sid in sorted(sampler_ids or ()):
        snode = graph.get(sid)
        if not isinstance(snode, dict):
            continue
        sin = snode.get("inputs") or {}

        # 1. Model & LoRA chain via guider -> model (SamplerCustomAdvanced) or direct model (KSampler)
        if _is_link(sin.get("guider")):
            gnode = graph.get(sin["guider"][0])
            if isinstance(gnode, dict):
                gin = gnode.get("inputs") or {}
                if _is_link(gin.get("model")):
                    _walk_model_chain(gin["model"])
                if "cfg" not in meta:
                    for ckey in ("cfg", "cfg_conds"):
                        if ckey in gin:
                            cval = _resolve_scalar_input(graph, gin[ckey], "float")
                            if cval is not None:
                                meta["cfg"] = round(cval, 2)
                                break
        elif _is_link(sin.get("model")):
            _walk_model_chain(sin["model"])

        # 2. Sampler name
        if "sampler" not in meta:
            if _is_link(sin.get("sampler")):
                sp = graph.get(sin["sampler"][0])
                if isinstance(sp, dict):
                    sname = _resolve_scalar_input(graph, (sp.get("inputs") or {}).get("sampler_name"), "str")
                    if sname:
                        meta["sampler"] = sname
            else:
                sname = _resolve_scalar_input(graph, sin.get("sampler_name"), "str")
                if sname:
                    meta["sampler"] = sname

        # 3. Steps & scheduler (via sigmas node, incl. AmiaomiaoH3_TwoPassSigmas, or direct inputs)
        if _is_link(sin.get("sigmas")):
            sg_id, sg_slot = sin["sigmas"][0], sin["sigmas"][1]
            sg = graph.get(sg_id)
            if isinstance(sg, dict):
                sgin = sg.get("inputs") or {}
                if "steps" not in meta:
                    step_key = "steps" if "steps" in sgin else ("first_steps" if sg_slot == 0 and "first_steps" in sgin else ("second_steps" if sg_slot == 1 and "second_steps" in sgin else None))
                    if step_key:
                        st = _resolve_scalar_input(graph, sgin[step_key], "int")
                        if st is not None and st > 0:
                            meta["steps"] = st
                if "scheduler" not in meta and "scheduler" in sgin:
                    sch = _resolve_scalar_input(graph, sgin["scheduler"], "str")
                    if sch:
                        meta["scheduler"] = sch
        if "steps" not in meta and "steps" in sin:
            st = _resolve_scalar_input(graph, sin["steps"], "int")
            if st is not None and st > 0:
                meta["steps"] = st
        if "scheduler" not in meta and "scheduler" in sin:
            sch = _resolve_scalar_input(graph, sin["scheduler"], "str")
            if sch:
                meta["scheduler"] = sch
        if "cfg" not in meta and "cfg" in sin:
            cval = _resolve_scalar_input(graph, sin["cfg"], "float")
            if cval is not None:
                meta["cfg"] = round(cval, 2)

    # Fallback: if a custom passthrough node hid the base loader from _walk_model_chain, scan allowed branch nodes
    if model_name is None:
        for nid in sorted(allowed):
            node = graph.get(nid)
            if not isinstance(node, dict):
                continue
            cl = str(node.get("class_type") or "").lower()
            if any(bad in cl for bad in ("lora", "upscale", "vae", "clip", "depth", "controlnet")):
                continue
            inputs = node.get("inputs") or {}
            for mkey in ("unet_name", "ckpt_name"):
                if mkey in inputs:
                    cand = _resolve_scalar_input(graph, inputs[mkey], "str")
                    if cand and cand.lower() != "none":
                        model_name = cand
                        break
            if model_name:
                break

    if model_name:
        meta["model"] = model_name
    if loras:
        # Reverse so application order runs from base model -> final LoRA
        loras.reverse()
        meta["loras"] = loras
    return meta


def _slice(graph, reached):
    return {nid: node for nid, node in graph.items() if nid in reached}


def _recipe(graph):
    snapshots = {}
    canonical = {}

    def through_release(value):
        seen = set()
        while _is_link(value) and graph.get(value[0], {}).get("class_type") == RELEASE_TEXT_ENCODER:
            if value[0] in seen:
                raise _fail(f"Wiring loop (node #{value[0]})", "The pass_through of the Release Text Encoder node loops back to itself.",
                            f"Disconnect the link on node #{value[0]} that loops back to itself.")
            seen.add(value[0])
            value = graph[value[0]]["inputs"].get("pass_through")
        return value

    for nid, node in graph.items():
        kind = node["class_type"]
        if kind == RELEASE_TEXT_ENCODER:
            continue
        inputs = {name: through_release(value) for name, value in node["inputs"].items()}
        restorable = {k: v for k, v in inputs.items() if k in SNAPSHOT.get(kind, ()) and _literal(v)}
        if restorable:
            snapshots[nid] = restorable
        if kind in PICKERS:
            inputs = {}
        elif kind == SAVER:
            inputs = {k: v for k, v in inputs.items() if k != "shot_tag"}
        elif kind == "AmiaomiaoH3_GenerationSettings" and _literal(inputs.get("upscale")):
            inputs = {k: v for k, v in inputs.items() if k != "upscale"}
        elif kind == "AmiaomiaoH3_MiniMaxH3OverlapRestoreClipStream" and inputs.get("color_follow_overlap") is False:
            inputs = {k: v for k, v in inputs.items() if k != "color_follow_overlap"}
        canonical[nid] = [kind, inputs]
    digest = hashlib.sha256(json.dumps(canonical, sort_keys=True, ensure_ascii=False).encode("utf-8")).hexdigest()
    return {"version": 1, "digest": digest, "inputs": snapshots}


def _restore(graph, recipe):
    """Put the draft's recorded literals (prompt, seed, references, generation settings) back.

    Everything else comes from the current workflow, so adding a LoRA, changing chunk or
    sampler settings, or editing other nodes does not block a second pass. Real
    incompatibilities are still caught: the graph shape checks in plan_submission, the
    continuation size check, and the frame/size checks inside "H3 二采准备".
    """
    if not isinstance(recipe, dict) or recipe.get("version") != 1 or not isinstance(recipe.get("inputs"), dict):
        raise _fail("This card has no usable second-pass settings", "The card has no record of its first-pass settings (it may come from an older version, or the record is damaged).",
                    "Pick another card for the second pass, or reroll the first pass of this segment with the current workflow.")
    skipped = []
    for nid, fields in recipe["inputs"].items():
        node = graph.get(nid)
        if not node or not isinstance(fields, dict) or not SNAPSHOT.get(node["class_type"]):
            skipped.append(nid)
            continue
        for name, value in fields.items():
            if name not in SNAPSHOT.get(node["class_type"], ()) or name not in node["inputs"] \
                    or not _literal(value) or not _literal(node["inputs"][name]):
                skipped.append(f"{nid}.{name}")
                continue
            node["inputs"][name] = value
    if skipped:
        LOGGER.info("H3 draft second pass: recorded settings not restored for %s (node removed or rewired)",
                    ", ".join(skipped))
    if _recipe(graph)["digest"] != recipe.get("digest"):
        LOGGER.info("H3 draft second pass: workflow differs from the draft; using the current workflow settings")


def get_stage_card(project, clip_id, revision):
    if not clip_id.startswith("clip_") or any(c in clip_id for c in "\\/:") or not revision:
        raise _fail("No card selected for the second pass", "Second-pass mode needs a draft card that has finished its first pass.",
                    "Click a draft card in 'H3 Clip Picker', then run again.")
    cards = load_project_index(project).get("clips", [])
    match = next((c for c in cards if isinstance(c, dict) and c.get("clip_id") == clip_id), None)
    if match and filter_clips_by_kind(project, [match], "stage_dual"):
        if match.get("stage_revision") != revision or not match.get("stage_recipe"):
            raise _fail("This card was updated; the selection is stale", "The card was regenerated or modified after it was selected.",
                        "Click this card again in 'H3 Clip Picker'.")
        if match.get("locked") and match.get("variants", {}).get("二采", {}).get("has_latent"):
            raise _fail("This final clip is locked", "It already has a second-pass result, and a locked card cannot be overwritten.",
                        "Unlock the card first, then run the second pass.")
        return match
    raise _fail("This card is not in the current project", f"It was not found in the dual-pass clip library of project '{project}' (it may have been deleted, or the project was renamed).",
                "Check the project name in 'H3 Clip Picker', or select the card again.")


def stage_parent(project, card):
    parent_id = card.get("parent_clip_id")
    if not parent_id or parent_id == "[INITIAL]":
        return None
    cards = load_project_index(project).get("clips", [])
    parent = next((c for c in filter_clips_by_kind(project, cards, "stage_dual") if c["clip_id"] == parent_id), None)
    if not parent:
        raise _fail("Cannot find the previous segment this draft continues from", "The original parent card was removed, or its latent file is unavailable.",
                    "Restore the original card, or choose a new continuation source and reroll the first pass.")
    if not parent.get("variants", {}).get("二采", {}).get("has_latent"):
        raise _fail(f"Finish the second pass of '{shot_label(parent)}' first",
                    "The second pass of this draft needs the second-pass latent of the clip it continues from.",
                    f"Select '{shot_label(parent)}' and run its second pass first; save it, then do this one.")
    return parent


def _second_size(graph, prep):
    from ...refs.core import build_settings

    template = graph[prep]["inputs"].get("template")
    ref = graph.get(template[0], {}) if _is_link(template) else {}
    inputs = ref.get("inputs", {})
    kind = ref.get("class_type")
    settings_id = None
    if kind == "AmiaomiaoH3_ReferenceToVideo" and inputs.get("sampling_pass") == "二采":
        link = inputs.get("settings")
        if _is_link(link) and link[1] == 0:
            settings_id = link[0]
    elif kind == "EmptyMiniMaxH3LatentAV":
        width, height = inputs.get("width"), inputs.get("height")
        if (_is_link(width) and _is_link(height) and width[0] == height[0]
                and (width[1], height[1]) == (3, 4)):
            settings_id = width[0]
    settings = graph.get(settings_id, {})
    if settings.get("class_type") != "AmiaomiaoH3_GenerationSettings":
        raise _fail("Cannot find the second-pass generation settings",
                    "Before continuing, the second-pass width and height are traced from the template of 'Second-Pass Prepare' back to 'H3 Generation Settings'.",
                    "Connect template to the second-pass Ref2V, or to a native H3 empty AV latent driven by the second-pass width and height.")
    params = {k: v for k, v in settings["inputs"].items() if k != "refs"}
    if not all(_literal(v) for v in params.values()):
        raise _fail("Cannot pre-check the second-pass resolution", "Some parameters of 'H3 Generation Settings' come from other nodes through links, so the final size cannot be computed before submission.",
                    "Change those parameters back to directly entered values.")
    size = build_settings(**params)
    return [size["width_2"], size["height_2"]]


def check_second_size(parent, requested):
    if parent:
        shape = parent["variants"]["二采"].get("video_shape")
        if not isinstance(shape, list) or len(shape) != 5 or not all(type(n) is int and n > 0 for n in shape):
            raise _fail(f"Previous segment '{shot_label(parent)}' has no resolution record",
                        "Its second pass was saved without the frame size, so it cannot be verified as joinable.",
                        "Regenerate the second pass of the previous segment, or continue from a different clip.")
        before, after = [shape[4] * 16, shape[3] * 16], requested
        if list(after) != before:
            old, new = f"{before[0]}×{before[1]}", f"{after[0]}×{after[1]}"
            raise _fail(f"Continuation resolution mismatch (previous {old}, this run {new})",
                        f"Continuation hands the ending frames of the previous segment '{shot_label(parent)}' to this segment, so both second passes must have the same size.",
                        f"Do one of: (1) in 'H3 Generation Settings', set ratio, orientation, pixel count and second-pass upscale factor back to the previous segment's values so the second pass is {old}; "
                        "(2) in 'H3 Clip Picker', continue from a clip with the same size; (3) if no continuation is needed, switch to 全新段落 (new segment).")


def continued_card(project, selection):
    clips = load_project_index(project).get("clips", [])
    folder = get_project_dir(project)
    completed = [c for c in filter_clips_by_kind(project, clips, "stage_dual")
                 if stage_card_category(os.path.join(folder, c["clip_id"]), c) == "dual"]
    if not completed and not is_latest(selection):
        raise _fail("The pinned continuation clip is no longer available", "The Clip Picker is pinned to continue after a specific segment, but it was deleted or has not finished its second pass.",
                    "Choose a continuation clip again in 'H3 Clip Picker', or turn on 'Follow latest'.")
    return resolve_target(completed, selection)


def plan_submission(graph):
    """Return (prepared API graph, output allowlist). None means unrelated workflow."""
    pickers = [nid for nid, node in graph.items() if node.get("class_type") in PICKERS]
    if not pickers and not any(node.get("class_type") == SAVER for node in graph.values()):
        return None
    if len(pickers) != 1:
        if not pickers:
            raise _fail("Missing 'H3 Clip Picker'", "The workflow has a Clip Saver but no Clip Picker, so it cannot decide which step to run.",
                        "Add 'H3 Clip Picker' and connect its 'Continuation info' to the link input of the Clip Saver.")
        raise _fail(f"There are {len(pickers)} 'H3 Clip Picker' nodes", "Reroll must be driven by exactly one Clip Picker.",
                    "Keep only one; delete or mute the rest.")
    graph = copy.deepcopy(graph)
    # Older workflow files wired these helpers directly to the picker.
    for node in graph.values():
        if node["class_type"] in MOTION_HELPERS:
            inputs = node["inputs"]
            trim = inputs.get("trim_frames")
            if _is_link(trim) and trim[1] == 1 and graph.get(trim[0], {}).get("class_type") == MOTION:
                inputs["link"] = [trim[0], 5]
    picker = pickers[0]
    savers = [nid for nid, node in graph.items() if node["class_type"] == SAVER]
    if len(savers) != 1:
        raise _fail(f"There are {len(savers)} 'H3 Clip Saver v2' nodes", "Reroll needs exactly one Clip Saver to receive the result.",
                    "Keep one Clip Saver; delete or mute the rest." if savers else "Add 'H3 Clip Saver v2' and connect the Clip Picker's 'Continuation info' to its link input.")
    if graph[savers[0]]["inputs"].get("link") != [picker, 2]:
        raise _fail("Clip Picker and Clip Saver are not connected", "The Clip Saver gets this run's continuation info from the Clip Picker.",
                    "Connect the 'Continuation info' output of 'H3 Clip Picker' to the link input of 'H3 Clip Saver v2'.")
    saver = savers[0]
    pin, sin = graph[picker]["inputs"], graph[saver]["inputs"]
    first = _wired(sin, "latent_1")
    first_path = _closure(graph, [first[0]])
    first_samplers = _samplers(graph, first_path)
    if len(first_samplers) != 1:
        raise _fail(f"Wrong number of samplers in the first-pass branch (found {len(first_samplers)})",
                    f"Tracing upstream from the Clip Saver's latent_1 should pass through exactly one {SAMPLER} (the only sampler type recognized for now).",
                    f"Connect latent_1 to the output of the first-pass {SAMPLER}; remove extra samplers from the branch.")

    flow = normalize_passes(pin.get("passes"))
    refine_id = str(pin.get("refine_clip") or "")
    revision = str(pin.get("refine_revision") or "")
    project = str(pin.get("project_name") or "Default_Project").strip()
    stage = "single" if flow == FLOW_SINGLE else "second" if refine_id else "first" if pin.get("draft_only") else "full"
    plan = {"stage": stage}
    motion_passes = {}
    defaults = {"hold_mode": pin.get("hold_mode", "pinned"), "geiru_drop": pin.get("geiru_drop", False)}
    if stage != "second":
        motion = _motion_pass(graph, first_path, "first", defaults)
        if motion is not None:
            motion_id, motion_passes["first"] = motion
            graph[motion_id]["inputs"]["defer_hold"] = False
    seed_1 = _extract_branch_seed(graph, first_path, first_samplers) if stage in ("first", "full", "single") else None
    seed_2 = None
    meta_1 = _extract_branch_meta(graph, first_path, first_samplers) if stage in ("first", "full", "single") else None
    meta_2 = None

    if stage in ("full", "second"):
        second = _wired(sin, "latent_2")
        second_video = _wired(sin, "video")
        second_path = _closure(graph, [second[0]])
        second_samplers = _samplers(graph, second_path) - first_samplers
        prep = [nid for nid in second_path if graph[nid]["class_type"] == PREPARE]
        if len(prep) != 1:
            raise _fail(f"Wrong number of 'Second-Pass Prepare' nodes in the second-pass branch (found {len(prep)})",
                        "Tracing upstream from the Clip Saver's latent_2 should pass through exactly one 'Second-Pass Prepare'.",
                        "Connect latent_2 to the output of the second-pass sampler that goes through 'Second-Pass Prepare'; remove any extra 'Second-Pass Prepare'.")
        if graph[prep[0]]["inputs"].get("first_pass") != first:
            raise _fail("first_pass of 'Second-Pass Prepare' is not connected to the first-pass latent",
                        "The second pass must start from the same first-pass latent that feeds the Clip Saver's latent_1.",
                        "Connect the output that feeds latent_1 to first_pass of 'Second-Pass Prepare' as well.")
        if len(second_samplers) != 1:
            raise _fail(f"Wrong number of samplers in the second-pass branch (found {len(second_samplers)})",
                        f"Apart from the first pass, there should be exactly one {SAMPLER} upstream of latent_2.",
                        f"Connect latent_2 to the output of the second-pass {SAMPLER}; remove extra samplers.")
        if not second_samplers <= _closure(graph, [second_video[0]]):
            raise _fail("The final video is not a second-pass result", "Tracing upstream from the Clip Saver's video does not reach the second-pass sampler.",
                        "Connect the video decoded from the second pass to the Clip Saver's video.")
        replay = copy.deepcopy(graph)
        replay[prep[0]]["inputs"]["first_pass"] = [picker, 4]
        replay_saver = replay[saver]["inputs"]
        replay_saver["latent_1"] = [picker, 4]
        replay_saver.pop("draft_video", None)
        reach = _closure(replay, [saver])
        if _samplers(replay, reach) != second_samplers or first[0] in reach:
            raise _fail("The second-pass branch still depends on the first pass",
                        "When only the second pass runs, the first pass is skipped, but the second-pass branch has links other than first_pass that come from the first pass.",
                        "Check the second-pass branch and remove links coming directly from the first-pass sampler or anything downstream of it.")
        replay = _slice(replay, reach)
        card = get_stage_card(project, refine_id, revision) if stage == "second" else None
        motion = _motion_pass(replay, reach, "second", (card.get("stage_context") or {}) if card else defaults)
        if motion is not None:
            motion_id, motion_passes["second"] = motion
            if motion_id in first_path:
                raise _fail("The first and second pass share one Motion Context V2",
                            "The two sampling passes hold frames at different positions, so each needs its own continuation node.",
                            "Connect a separate Motion Context V2 to each of the first and second pass.")
            # Full runs execute the original branch; replay uses its own copy.
            for branch in (graph, replay):
                branch[motion_id]["inputs"]["defer_hold"] = True
        if stage == "second":
            _restore(replay, card["stage_recipe"])
            seed_2 = _extract_branch_seed(replay, set(replay.keys()), second_samplers)
            meta_2 = _extract_branch_meta(replay, set(replay.keys()), second_samplers)
            parent = stage_parent(project, card)
            if parent:
                requested = _second_size(replay, prep[0])
                check_second_size(parent, requested)
                plan["second_size"] = requested
            plan.update(clip_id=refine_id, revision=revision)
            graph = replay
        else:
            plan["recipe"] = _recipe(replay)
            seed_2 = _extract_branch_seed(replay, set(replay.keys()), second_samplers)
            meta_2 = _extract_branch_meta(replay, set(replay.keys()), second_samplers)
            if normalize_mode(pin.get("mode")) == MODE_CONTINUE:
                requested = _second_size(graph, prep[0])
                check_second_size(continued_card(project, pin.get("clip_selection", LATEST)), requested)
                plan["second_size"] = requested

    seeds = {}
    if seed_1 is not None:
        seeds["一采"] = seed_1
    if seed_2 is not None:
        seeds["二采"] = seed_2
    primary_seed = seed_1 if seed_1 is not None else seed_2
    if primary_seed is not None:
        plan["seed"] = primary_seed
    if seeds:
        plan["seeds"] = seeds
    gen_meta = {}
    if meta_1:
        gen_meta["一采"] = meta_1
    if meta_2:
        gen_meta["二采"] = meta_2
    if gen_meta:
        plan["gen_meta"] = gen_meta

    if stage in ("first", "single"):
        first_video = _wired(sin, "draft_video")
        sin["video"] = first_video
        for key in ("latent_2", "draft_video", "images", "audio"):
            sin.pop(key, None)
        reach = _closure(graph, [saver])
        if _samplers(graph, reach) != first_samplers or not first_samplers <= _closure(graph, [first_video[0]]) \
                or any(graph[nid]["class_type"] == PREPARE for nid in reach):
            raise _fail("The draft video is connected to the second pass", "When only the first pass runs, the Clip Saver's draft_video must come from the first pass only.",
                        "Connect the video decoded from the first pass to the Clip Saver's draft_video.")
        graph = _slice(graph, reach)
        if stage == "first":
            plan["recipe"] = _recipe(graph)
    if stage == "full":
        sin.pop("draft_video", None)
        _closure(graph, graph)
    if motion_passes:
        plan["motion_passes"] = motion_passes
    graph[picker]["inputs"]["stage_plan"] = json.dumps(plan, ensure_ascii=False)
    # Removing all unneeded nodes also protects hosts that do not support partial targets.
    # Keep every original output for normal dual mode (compare, cache cleanup, etc.).
    return graph, (None if stage == "full" else [saver])


class ClipStageError(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        return io.Schema(node_id="MiniMaxClipStageError", display_name="H3 Reroll Check", category="MiniMaxH3/ClipStream",
                         inputs=[io.String.Input("message")], is_output_node=True)

    @classmethod
    def validate_inputs(cls, message):
        return message or "The reroll workflow did not pass the check."

    @classmethod
    def execute(cls, message):
        raise ValueError(message)


def _targets_touch_stage(prompt, targets):
    """True when partial_execution_targets is absent or actually reaches PICKER / SAVER."""
    if not isinstance(targets, (list, tuple)) or not targets:
        return True
    valid = [str(tid) for tid in targets if str(tid) in prompt]
    if not valid:
        return True
    try:
        reached = _closure(prompt, valid)
    except ValueError:
        return True
    return any(
        isinstance(prompt.get(nid), dict) and prompt[nid].get("class_type") in (*PICKERS, SAVER)
        for nid in reached
    )


def route_submission(data):
    prompt = data.get("prompt")
    if not isinstance(prompt, dict) or not any(isinstance(node, dict) and node.get("class_type") in (*PICKERS, SAVER)
                                              for node in prompt.values()):
        return data
    if not _targets_touch_stage(prompt, data.get("partial_execution_targets")):
        return data
    try:
        outcome = plan_submission(prompt)
        if outcome is None:
            return data
        graph, targets = outcome
        if targets is None:
            return {**data, "prompt": graph}
        return {**data, "prompt": graph, "partial_execution_targets": targets}
    except Exception as exc:
        if isinstance(exc, ValueError):
            LOGGER.warning("H3 draft workflow rejected: %s", str(exc).split("\n", 1)[0])
            message = f"H3 Reroll: {exc}"
        else:
            LOGGER.exception("H3 draft workflow check crashed")
            message = (f"H3 Reroll: Pre-submission check failed\nCause: {type(exc).__name__}: {exc}\n"
                       "Fix: this is a plugin problem, not a problem with your settings. Please send the console error and the workflow to the author.")
        error_id = next((nid for nid, node in prompt.items()
                         if isinstance(node, dict) and node.get("class_type") in PICKERS), "1")
        error = {"class_type": ERROR, "inputs": {"message": message}}
        return {**data, "prompt": {error_id: error}, "partial_execution_targets": [error_id]}


def register_clip_stage_router():
    from server import PromptServer
    server = PromptServer.instance
    if route_submission not in server.on_prompt_handlers:
        server.add_on_prompt_handler(route_submission)
