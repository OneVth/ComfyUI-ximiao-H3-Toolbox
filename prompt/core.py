"""Versioned prompt documents and the shared UI/API compiler."""
from copy import deepcopy
from fractions import Fraction
import json
import re

FIELDS = (
    "subject_definitions", "summary", "retention_analysis",
    "detailed_description", "overall_soundscape", "non_diegetic_music",
)
TASKS = (
    "keyframe completion", "reference generation", "video editing",
    "video continuation", "audio reuse", "audio reference",
)
VISUAL_RELATIONS = ("fully_preserved", "partially_preserved", "attribute_transfer", "weak_reference")
AUDIO_RELATIONS = ("fully_copy", "partially_copy", "reference", "weak_reference")
LANGUAGES = ("Chinese", "English", "Japanese", "Korean", "Cantonese", "French", "Spanish", "German")
TOKEN = re.compile(r"\{\{(ref|def):([^{}]+)\}\}")
MAX_DOCUMENT_BYTES = 1_000_000


def default_document():
    return {
        "version": 1, "mode": "compose", "native_text": "", "duration_ms": 10000,
        "tasks": ["reference generation"], "summary": "", "style": "",
        "assets": [], "definitions": [],
        "shots": [{"id": "shot-first", "start_ms": 0, "runs": []}],
        "mc": {"enabled": False, "mode": "continue", "fps": 24,
               "overlap_frames": 22, "trim_frames": 22, "carry": [], "source": "manual"},
        "soundscape": "", "music": {"enabled": False, "text": ""},
        "overrides": {},
    }


def parse_document(raw):
    if isinstance(raw, str):
        if len(raw.encode("utf-8")) > MAX_DOCUMENT_BYTES:
            raise ValueError("The prompt document exceeds 1 MB.")
        try:
            raw = json.loads(raw)
        except (ValueError, TypeError) as exc:
            raise ValueError("The prompt document is not valid JSON.") from exc
    if not isinstance(raw, dict) or raw.get("version", 1) != 1:
        raise ValueError("Unsupported prompt document version.")
    doc = default_document()
    doc.update(deepcopy(raw))
    if doc["mode"] not in ("compose", "native"):
        raise ValueError("The input mode must be compose or native.")
    for field, limit in (("assets", 300), ("definitions", 100), ("shots", 100)):
        items = doc[field]
        if not isinstance(items, list) or not items and field == "shots" or len(items) > limit:
            raise ValueError(f"The {field} list is empty, malformed or over the count limit.")
        identities = []
        for item in items:
            if not isinstance(item, dict) or not isinstance(item.get("id"), str) or not item["id"]:
                raise ValueError(f"A {field} entry lacks a stable ID.")
            identities.append(item["id"])
        if len(set(identities)) != len(identities):
            raise ValueError(f"{field} has duplicate IDs.")
    if not isinstance(doc["mc"], dict) or not isinstance(doc["music"], dict):
        raise ValueError("The MC or music config is malformed.")
    if not isinstance(doc["overrides"], dict):
        raise ValueError("The six-section lock config is malformed.")
    if not isinstance(doc["native_text"], str):
        raise ValueError("Native input must be text.")
    if "text_fields" in doc and (
            not isinstance(doc["text_fields"], dict)
            or any(not isinstance(doc["text_fields"].get(key), str) for key in FIELDS)):
        raise ValueError("The six-section text is malformed.")
    for key in ("summary", "style", "soundscape"):
        if not isinstance(doc[key], str):
            raise ValueError(f"{key} must be text.")
    if not isinstance(doc["music"].get("text", ""), str) or not isinstance(doc["mc"].get("carry", []), list):
        raise ValueError("The music or carry-over section is malformed.")
    return doc


def timestamp(seconds):
    milliseconds = round(float(seconds) * 1000)
    return f"{milliseconds // 60000:02d}:{milliseconds // 1000 % 60:02d}.{milliseconds % 1000:03d}"


def compile_document(raw, *, mc_overlap_frames=None, mc_trim_frames=None):
    doc = parse_document(raw)
    issues = []

    def issue(level, path, message):
        row = {"level": level, "path": path, "message": message}
        if row not in issues:
            issues.append(row)

    if doc["mode"] == "native":
        return {"prompt": doc["native_text"], "document": doc, "fields": {},
                "issues": [], "speaker_map": {}, "translation": "Native text output as is"}

    if "text_fields" in doc:
        return compile_text_fields(doc)

    def number(value, path, *, integer=False, minimum=0, maximum=3_600_000):
        if isinstance(value, bool) or not isinstance(value, (int, float, Fraction)):
            issue("error", path, "Enter a valid number.")
            return None
        try:
            result = Fraction(str(value))
            if not minimum <= result <= maximum or integer and result.denominator != 1:
                raise ValueError()
        except (ValueError, ZeroDivisionError, OverflowError):
            issue("error", path, "The value is out of range or must be an integer.")
            return None
        return result

    duration = number(doc["duration_ms"], "duration_ms", minimum=1)
    duration = (duration or 10000) / 1000
    mc = {"fps": 24, "mode": "continue", "carry": [], **doc["mc"]}
    # Motion Context bounds come from the node's number fields by default; the user just fills them in, no wiring needed.
    mc.update(enabled=mc.get("enabled", False))
    if mc.get("enabled"):
        mc.update(overlap_frames=mc_overlap_frames, trim_frames=mc_trim_frames, source="manual")
    doc["mc"] = mc
    overlap = trim = None
    if mc.get("enabled"):
        fps = number(mc["fps"], "mc.fps", integer=True, minimum=1, maximum=240)
        if fps != 24:
            issue("warning", "mc.fps", "This workflow is designed for 24 fps; check the actual frame rate of the continuation node.")
        for key in ("overlap_frames", "trim_frames"):
            if mc.get(key) is None:
                issue("error", "mc." + key, "Motion Context bounds are not set; enter the actual frame counts on the node.")
            else:
                frames = number(mc[key], "mc." + key, integer=True, maximum=4096)
                if frames is not None and fps:
                    if key == "trim_frames":
                        trim = frames / fps
                    else:
                        overlap = frames / fps
        if trim is not None and trim >= duration:
            issue("error", "mc.trim_frames", "The trim zone already covers the whole clip.")
        if mc["mode"] not in ("continue", "cut"):
            issue("error", "mc.mode", "The MC mode must be continue the same shot or cut to the next shot.")

    shots = deepcopy(doc["shots"])
    if shots[0].get("start_ms") != 0:
        issue("error", "shots.0.start_ms", "Shot 1 must start at 0 seconds.")
    if mc.get("enabled") and mc["mode"] == "cut":
        if trim is None:
            issue("error", "mc.trim_frames", "Confirm the actual trim boundary before cutting to the next shot.")
        shots[0]["start_ms"] = (trim or 0) * 1000
        shots.insert(0, {"id": "mc-carry", "start_ms": 0, "runs": mc["carry"], "carry": True})
    elif mc.get("enabled"):
        shots[0]["runs"] = [*mc["carry"], *shots[0].get("runs", [])]

    starts = []
    previous = Fraction(-1)
    for index, shot in enumerate(shots):
        start = number(shot.get("start_ms"), f"shots.{shot['id']}.start_ms")
        start = start / 1000 if start is not None else previous
        if start <= previous or start >= duration:
            issue("error", f"shots.{shot['id']}.start_ms", "Cut times must strictly increase and be shorter than the duration of this segment.")
        if index and overlap is not None and start < overlap:
            issue("warning", f"shots.{shot['id']}.start_ms", "The cut falls in the overlap carry-over zone; check continuity.")
        starts.append(start)
        previous = start
    shot_numbers = {shot["id"]: index + 1 for index, shot in enumerate(shots)}
    assets = {a["id"]: a for a in doc["assets"]}
    definitions = {d["id"]: d for d in doc["definitions"]}
    definition_labels = {}
    counts = {"Subject": 0}
    used_slots = {}

    def asset_label(asset_id, path, expected=None):
        asset = assets.get(asset_id)
        if not asset or asset.get("missing") or asset.get("skip"):
            issue("error", path, "The referenced material is invalid or skipped; refresh and confirm again.")
            return "[失效素材]"
        if asset.get("mapping_changed"):
            issue("error", path, "The actual wiring number of the material has changed; refresh and confirm the official number again.")
        kind = expected or {"image": "Picture", "audio": "Audio", "video": "Video"}.get(asset.get("kind"))
        if kind not in ("Picture", "Audio", "Video"):
            issue("error", path, "Unsupported reference type.")
            return "[未知素材]"
        if expected == "Audio" and asset.get("kind") == "video" and not asset.get("audio_enabled"):
            issue("error", path, "Explicitly enable the original audio track of this video and assign a separate Audio number.")
        # Simple mode: a material without a definition may be referenced directly by the asset's own slot / audio_slot
        slot = asset.get("audio_slot") if kind == "Audio" and asset.get("kind") == "video" else asset.get("slot")
        if isinstance(slot, bool) or not isinstance(slot, int) or not 1 <= slot <= 99:
            issue("error", path, "Assign the official number according to the actual reference input wiring; it cannot be guessed from the card order.")
            return f"<{kind} ?>"
        label = f"<{kind} {slot}>"
        other = used_slots.setdefault(label, asset_id)
        if other != asset_id:
            issue("error", path, f"{label} maps to several different materials; check the actual inputs.")
        return label

    for item in doc["definitions"]:
        kind = item.get("kind", "Subject")
        if kind == "Subject":
            counts[kind] += 1
            definition_labels[item["id"]] = f"<Subject {counts[kind]}>"
        elif kind in ("Picture", "Video", "Audio"):
            sources = item.get("sources", [])
            if len(sources) != 1:
                issue("error", "definitions." + item["id"], "A standalone Picture, Video or Audio definition must select one source.")
            source = sources[0].get("asset_id") if sources else None
            asset = assets.get(source, {})
            valid_kinds = {"Picture": ("image",), "Video": ("video",), "Audio": ("audio", "video")}
            if asset.get("kind") not in valid_kinds[kind]:
                issue("error", "definitions." + item["id"], "The definition kind does not match the kind of the source material.")
            definition_labels[item["id"]] = asset_label(source, "definitions." + item["id"], kind)
        else:
            issue("error", "definitions." + item["id"], "Invalid definition kind.")
            definition_labels[item["id"]] = "[无效定义]"
    labels = list(definition_labels.values())
    if len(set(labels)) != len(labels):
        issue("error", "definitions", "The same official label is defined more than once; merge multiple uses of one audio into a single definition.")

    def text(value, path):
        if not isinstance(value, str):
            issue("error", path, "Malformed text.")
            return ""
        def replace(match):
            kind, identity = match.groups()
            if kind == "ref":
                return asset_label(identity, path)
            if identity not in definition_labels:
                issue("error", path, "The referenced definition has been deleted.")
                return "[失效定义]"
            return definition_labels[identity]
        return TOKEN.sub(replace, value)

    speakers = {}
    vocal_events = []
    for i, shot in enumerate(shots):
        runs = shot.get("runs", [])
        if not isinstance(runs, list) or len(runs) > 2000:
            raise ValueError("The shot body is malformed or too long.")
        end = starts[i + 1] if i + 1 < len(starts) else duration
        for j, run in enumerate(runs):
            if not isinstance(run, dict):
                raise ValueError("A body run must be an object.")
            path = f"shots.{shot['id']}.runs.{j}"
            if run.get("kind") in ("dialogue", "event"):
                moment = run.get("start_ms")
                when = None if moment is None else number(moment, path + ".start_ms")
                when = when / 1000 if when is not None else None
                if when is not None and not starts[i] <= when < end:
                    issue("error", path, "The in-shot time is outside the current shot; it will not be moved automatically.")
                if run["kind"] == "event" and moment is None:
                    issue("error", path, "Enter the in-shot event time.")
                if run["kind"] == "dialogue":
                    if shot.get("carry"):
                        issue("error", path, "No dialogue or vocal events can be placed in the carry-over trim zone.")
                    if when is None:
                        issue("warning", path, "The vocal time is empty; confirm the order and the trim boundary.")
                    elif trim is not None and when < trim:
                        issue("error", path, "The vocal falls in the actual trim zone, so the final clip will lose this sound.")
                    vocal_events.append((when if when is not None else starts[i], i, j, run, path))
    for _, _, _, run, path in sorted(vocal_events, key=lambda entry: entry[:3]):
        speaker = run.get("speaker")
        if speaker not in definitions and speaker != "narrator":
            issue("error", path, "Select a valid speaker; a deleted character is not replaced automatically.")
        elif speaker != "narrator" and definitions[speaker].get("kind") != "Subject":
            issue("error", path, "The speaker must be a Subject definition.")
        if speaker:
            speakers.setdefault(speaker, f"S{len(speakers) + 1}")

    def render_runs(runs, path, carry=False):
        output = []
        for i, run in enumerate(runs):
            location = f"{path}.{i}"
            kind = run.get("kind", "text")
            if kind == "text":
                value = text(run.get("text", ""), location)
                if carry and re.search(r"<d>|[“”「」]|(?:says|speaks|台词|说道)", value):
                    issue("warning", location, "The carry-over zone seems to contain pasted dialogue; confirm the trim zone has no lines.")
                output.append(value)
            elif kind == "ref":
                output.append(text("{{" + run.get("target", "ref") + ":" + str(run.get("id", "")) + "}}", location))
            elif kind == "event":
                moment = run.get("start_ms")
                valid = number(moment, location + ".start_ms") if moment is not None else None
                prefix = f"At {timestamp(valid / 1000)}, " if valid is not None else ""
                output.append(prefix + text(run.get("text", ""), location))
            elif kind == "dialogue":
                speaker = run.get("speaker")
                label = definition_labels.get(speaker, text(run.get("voice_description", ""), location))
                if speaker == "narrator" and not label:
                    issue("error", location, "Narration needs a stable voice description.")
                speech = text(run.get("text", ""), location)
                if not speech.strip():
                    issue("error", location, "The dialogue or vocal content is empty.")
                language = run.get("language")
                verb = run.get("delivery", "says")
                verbs = {"says": "says", "sings": "sings", "offscreen": "speaks off-screen",
                         "voiceover": "speaks in voice-over", "laughs": "laughs", "gasps": "gasps"}
                if verb not in verbs:
                    issue("error", location, "Unsupported delivery type.")
                if language not in LANGUAGES and verb not in ("laughs", "gasps"):
                    issue("error", location, "Select the dialogue language.")
                cues = [text(run.get("mood", ""), location), text(run.get("emphasis", ""), location)]
                voice_refs = [
                    definition_labels[d["id"]] for d in doc["definitions"]
                    if d.get("kind") == "Audio" and d.get("purpose") == "voice"
                    and d.get("speaker") == speaker
                ]
                if voice_refs:
                    cues.append("using the voice timbre referenced from " + ", ".join(voice_refs))
                when = run.get("start_ms")
                valid = number(when, location + ".start_ms") if when is not None else None
                prefix = f"At {timestamp(valid / 1000)}, " if valid is not None else ""
                cue = ", ".join(c for c in cues if c)
                lead = f"{prefix}{label} ({speakers.get(speaker, 'S?')}) {verbs.get(verb, 'says')}"
                if cue:
                    lead += ", " + cue
                output.append(lead + (", " + speech if verb in ("laughs", "gasps")
                                     else f", <d>[{language or '?'}] {speech}</d>"))
            else:
                issue("error", location, "Unsupported body run.")
        return " ".join(part for part in output if part)

    task_list = doc.get("tasks")
    if not isinstance(task_list, list) or any(t not in TASKS for t in task_list):
        issue("error", "tasks", "Invalid task type.")
        task_list = []
    task_list = list(dict.fromkeys(task_list))
    definitions_text, retention = [], []
    for item in doc["definitions"]:
        identity = item["id"]
        path = "definitions." + identity
        label = definition_labels[identity]
        kind = item.get("kind", "Subject")
        relation = item.get("relation", "reference" if kind == "Audio" else "fully_preserved")
        if relation not in (AUDIO_RELATIONS if kind == "Audio" else VISUAL_RELATIONS):
            issue("error", path + ".relation", "This definition kind cannot use that reference relation.")
        desc = text(item.get("description", ""), path)
        if not desc.strip():
            issue("error", path, "Enter the definition content.")
        sources = []
        for source in item.get("sources", []):
            source_label = asset_label(source.get("asset_id"), path, "Audio" if kind == "Audio" else None)
            role = text(source.get("role", ""), path)
            sources.append(source_label + (": " + role if role else ""))
        scope = item.get("scope", [])
        if not isinstance(scope, list):
            issue("error", path + ".scope", "The effective shots are malformed.")
            scope = []
        for shot in scope:
            if shot not in shot_numbers:
                issue("error", path + ".scope", "The effective scope references a deleted shot.")
        scope_text = ", ".join(f"[Shot {shot_numbers[s]}]" for s in scope if s in shot_numbers) or "all shots"
        extras = []
        if item.get("purpose"):
            extras.append("Role: " + text(item["purpose"], path))
        if item.get("anchor_ms") is not None:
            anchor = number(item["anchor_ms"], path + ".anchor_ms")
            if anchor is not None:
                if anchor / 1000 >= duration:
                    issue("error", path, "The anchor time exceeds the duration of this segment.")
                extras.append("Anchor time: " + timestamp(anchor / 1000))
        if kind == "Audio" and item.get("purpose") == "voice":
            speaker = item.get("speaker")
            if speaker not in speakers:
                issue("warning", path, "The character bound to this voice has not spoken in any shot yet.")
            else:
                extras.append(f"Voice-timbre reference for {definition_labels.get(speaker, 'narrator')} ({speakers[speaker]})")
            if relation not in ("reference", "weak_reference"):
                issue("warning", path, "Voice references usually use reference, which does not mean copying the original recording.")
            if "audio reference" not in task_list:
                issue("warning", "tasks", "A voice reference needs the 'Audio reference' task selected.")
        if kind == "Audio" and relation == "fully_copy" and (
                doc["soundscape"].strip() or doc["music"].get("enabled") or vocal_events):
            issue("warning", path, "Full copy requires the source audio to be the entire final track; if other sound is added, check whether it should be a partial copy.")
        if relation == "attribute_transfer" and not item.get("transfer_target"):
            issue("error", path, "Attribute transfer needs a different identifiable target.")
        if item.get("transfer_target"):
            extras.append("Transfer target: " + text(item["transfer_target"], path))
        line = f"{label} {desc}"
        if sources:
            line += " Sources: " + "; ".join(sources) + "."
        if extras:
            line += " " + "; ".join(extras) + "."
        definitions_text.append(line)
        explanation = " ".join(filter(None, (
            text(item.get("keep", ""), path),
            ("Changes: " + text(item["change"], path)) if item.get("change") else "",
        )))
        retention.append(f"{label} ({scope_text}): {relation}" + (" - " + explanation if explanation else ""))

    summary = text(doc["summary"], "summary")
    if "video editing" in task_list:
        video = next((definition_labels[d["id"]] for d in doc["definitions"] if d.get("kind") == "Video"), None)
        if video is None:
            issue("error", "summary", "Video editing needs a standalone Video source definition.")
        summary = f"The target video is an edited version of {video or '<Video ?>'}. " + summary
    detailed = [text(doc["style"], "style")]
    if mc.get("enabled"):
        render_runs(mc["carry"], "mc.carry", carry=True)
        if any(run.get("kind") == "dialogue" for run in mc["carry"]):
            issue("error", "mc.carry", "No dialogue or vocal events can be placed in the carry-over trim zone.")
    for i, shot in enumerate(shots):
        body = render_runs(shot.get("runs", []), "shots." + shot["id"], carry=shot.get("carry", False))
        if not body.strip():
            issue("warning", "shots." + shot["id"], "The shot body is empty.")
        heading = "[Shot 1]" if i == 0 else f"[Shot {i + 1}] At {timestamp(starts[i])},"
        detailed.append(heading + " " + body)
    fields = dict(zip(FIELDS, (
        "\n".join(definitions_text) or "N/A",
        ("[" + " + ".join(task_list) + "] " if task_list else "") + summary,
        "\n".join(retention) or "N/A",
        "\n".join(filter(None, detailed)),
        text(doc["soundscape"], "soundscape") or "N/A",
        text(doc["music"].get("text", ""), "music.text") if doc["music"].get("enabled") else "N/A",
    )))
    if doc["music"].get("enabled") and not fields["non_diegetic_music"].strip():
        issue("error", "music.text", "Music is enabled; describe the instruments, rhythm, mood, dynamics and ending.")
    for key in FIELDS:
        override = doc["overrides"].get(key)
        if isinstance(override, dict) and override.get("locked"):
            fields[key] = text(override.get("text", ""), "overrides." + key)
            issue("warning", "overrides." + key, "This section is manually locked; recheck that numbers, dialogue and shots still match the other sections.")
    for key in FIELDS:
        if key != "detailed_description" and "<d>" in fields[key]:
            issue("error", key, "Full dialogue lines may only appear in the detailed shot description.")
    if re.search(r"[\u3400-\u9fff]", "\n".join(re.sub(r"<d>.*?</d>", "", v, flags=re.S) for v in fields.values())):
        issue("warning", "translation", "The body still contains Chinese; this is deterministic composition only and it is not translated automatically into a complete English result.")
    return {
        "prompt": "\n\n".join(key + ":\n" + fields[key] for key in FIELDS),
        "document": doc, "fields": fields, "issues": issues, "speaker_map": speakers,
        "translation": "Deterministic composition; no translation or generation model was called",
    }


def compile_text_fields(doc):
    """Resolve stable media references without interpreting the user's prose."""
    issues = []
    assets = {asset["id"]: asset for asset in doc["assets"]}

    def report(level, path, message):
        row = {"level": level, "path": path, "message": message}
        if row not in issues:
            issues.append(row)

    def resolve(match, path):
        identity = match[2]
        audio_track = identity.endswith("#audio")
        asset = assets.get(identity[:-6] if audio_track else identity)
        if match[1] != "ref" or not asset:
            report("error", path, "The referenced material does not exist.")
            return "[失效引用]"
        if asset.get("skip") or asset.get("missing") or audio_track and not asset.get("audio_enabled"):
            report("error", path, "The referenced material or audio track is disabled or invalid.")
        kind = "Audio" if audio_track else {"image": "Picture", "video": "Video", "audio": "Audio"}.get(asset.get("kind"))
        slot = asset.get("audio_slot" if audio_track else "slot")
        if not kind or isinstance(slot, bool) or not isinstance(slot, int) or not 1 <= slot <= 99:
            report("error", path, "The referenced material lacks an official input number; confirm it on the material card.")
            return "[待确认编号]"
        return f"<{kind} {slot}>"

    fields = {}
    for key in FIELDS:
        fields[key] = TOKEN.sub(lambda match: resolve(match, key), doc["text_fields"][key])
        if re.search(r"【[^】]*】", fields[key]):
            report("warning", key, "This section still has content to fill in.")
    definitions = set(re.findall(r"<Subject\s+(\d+)>", fields["subject_definitions"]))
    for key in FIELDS[1:]:
        for number in set(re.findall(r"<Subject\s+(\d+)>", fields[key])) - definitions:
            report("warning", key, f"Subject {number} is not yet defined in the reference definitions section.")
    return {
        "prompt": "\n\n".join(key + ":\n" + fields[key] for key in FIELDS),
        "document": doc, "fields": fields, "issues": issues, "speaker_map": {},
        "translation": "Text composition",
    }
