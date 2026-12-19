"""Reference libraries: one per kind, each a saved combination of reference media by path.

Why a library is per kind: a reference image and a reference audio are different material
for different ports, and a project that has character images says nothing about which
voice clips belong to it. When both kinds shared one file, the audio loader offered the
image loader's projects and the other way round, and a bin named for a story looked like
it contained both. So each kind has its own library root, its own project list, and its
own one-list file:

    <output>/h3-lvm-image-refs/<project>/h3lvm_references.json
    <output>/h3-lvm-audio-refs/<project>/h3lvm_references.json

Nothing here reads or writes media bytes. A preset stores exactly what a card already
stores - a {filename, subfolder, type} path, an optional display label, plus an audio
window - so it costs a few hundred bytes however big the media is. Each list goes through the same parser the node
uses, so a preset can never hold something the loader would reject nor be longer than the
slots it would have to fill.

The layout before this split kept both kinds in one file inside the video project bin
(<output>/h3-lvm/<project>/h3lvm_references.json). load_references() still reads that file
once and copies the kind's list into its own library, so a preset saved before the split
does not disappear.
"""
from __future__ import annotations

import filecmp
import hashlib
import json
import logging
import os
import shutil
import stat
import tempfile
import threading
from datetime import datetime
from typing import Any, Dict, List, Optional, Set, Tuple
from urllib.parse import urlencode

from ..core.ref_media import (
    CURRENT_INPUT_ROOT,
    LEGACY_INPUT_ROOT,
    MAX_REF_AUDIOS,
    MAX_REF_IMAGES,
    legacy_fallback_subfolder,
    parse_media_list,
)
from .segment_store import (
    MAX_PROJECT_NAME_LENGTH,
    get_base_dir,
    get_project_dir,
    sanitize_project_name,
)

logger = logging.getLogger(__name__)

PRESET_NAME = "h3lvm_references.json"
MIGRATION_STATE_NAME = ".amiaomiao-h3-ref-media-migration-v2.json"

# One library root per kind, and the slot limit that kind's loader has.
KIND_ROOTS = {"image": "h3-lvm-image-refs", "audio": "h3-lvm-audio-refs"}
KIND_LIMITS = {"image": MAX_REF_IMAGES, "audio": MAX_REF_AUDIOS}

# Where the reference loaders upload their media inside ComfyUI's input folder. One
# top-level folder makes every file this plugin imported identifiable at a glance;
# the kind subfolder keeps an image preset from ever pointing at an audio file.
INPUT_ROOT = CURRENT_INPUT_ROOT
INPUT_ROOTS = {"image": INPUT_ROOT + "/image", "audio": INPUT_ROOT + "/audio"}
LEGACY_INPUT_ROOTS = {"image": LEGACY_INPUT_ROOT + "/image", "audio": LEGACY_INPUT_ROOT + "/audio"}

# A per-kind library file holds one list; the shared pre-split file held one per kind.
LIST_KEY = "references"
LEGACY_KEYS = {"image": "images", "audio": "audios"}

_locks: Dict[str, threading.RLock] = {}
_locks_guard = threading.Lock()
_rename_lock = threading.Lock()
_migration_lock = threading.Lock()


def check_kind(kind: Any) -> str:
    """The kind a caller asked for, or a Chinese error the panel can show."""
    if kind not in KIND_ROOTS:
        raise ValueError("The reference library kind must be image or audio.")
    return str(kind)


def library_dir(kind: Any, create: bool = False) -> str:
    """The root of one kind's library (a sibling of the video bin root)."""
    check_kind(kind)
    path = os.path.join(get_base_dir(), KIND_ROOTS[str(kind)])
    if create:
        os.makedirs(path, exist_ok=True)
    return path


def ref_project_dir(kind: Any, project: Any, create: bool = True) -> str:
    """One project inside one kind's library."""
    check_kind(kind)
    path = os.path.join(library_dir(kind), sanitize_project_name(project))
    if create:
        os.makedirs(path, exist_ok=True)
    return path


def preset_path(kind: Any, project: Any) -> str:
    """Where that project's preset lives."""
    return os.path.join(ref_project_dir(kind, project, create=False), PRESET_NAME)


_input_dir_override: Optional[str] = None


def set_input_dir_override(path: Optional[str]) -> None:
    """Tests only: redirect the input folder the reference media lives under."""
    global _input_dir_override
    _input_dir_override = path


def _input_dir() -> str:
    if _input_dir_override:
        return _input_dir_override
    try:
        import folder_paths
        path = folder_paths.get_input_directory()
    except Exception:
        path = None
    return path or os.path.join(".", "input")


def input_media_dir(kind: Any, create: bool = False) -> str:
    """The kind folder inside ComfyUI's input directory."""
    check_kind(kind)
    path = os.path.join(_input_dir(), INPUT_ROOT, str(kind))
    if create:
        os.makedirs(path, exist_ok=True)
    return path


def input_project_dir(kind: Any, project: Any, create: bool = False) -> str:
    """The per-project folder that actually holds this kind's uploads."""
    check_kind(kind)
    path = os.path.join(input_media_dir(kind), sanitize_project_name(project))
    if create:
        os.makedirs(path, exist_ok=True)
    return path


def _library_lock(kind: str, name: str):
    key = os.path.normcase(os.path.realpath(ref_project_dir(kind, name, create=False)))
    with _locks_guard:
        lock = _locks.get(key)
        if lock is None:
            lock = threading.RLock()
            _locks[key] = lock
        return lock


def _empty(name: str) -> Dict[str, Any]:
    return {"project_name": name, LIST_KEY: []}


def _read_list(kind: str, raw: Any) -> List[Dict[str, Any]]:
    """Re-parse a stored list: media folders may have moved since it was written."""
    try:
        return parse_media_list(raw, KIND_LIMITS[kind], preserve_annotations=True)
    except ValueError:
        return []


def _migrate_legacy(kind: str, name: str) -> Dict[str, Any]:
    """Copy one kind out of the pre-split shared file, once.

    That file is still the user's work, so the first read of a kind that has no library
    yet moves its list into its own library and reports it. An empty or unreadable legacy
    file stays empty - it must not create a bin the user never asked for.
    """
    legacy = os.path.join(get_project_dir(name, create=False), PRESET_NAME)
    if not os.path.isfile(legacy):
        return _empty(name)
    try:
        with open(legacy, "r", encoding="utf-8") as stream:
            raw = json.load(stream)
    except (OSError, ValueError):
        logger.warning("[H3 Ref Libraries] Unreadable legacy preset for '%s'", name)
        return _empty(name)
    data = raw if isinstance(raw, dict) else {}
    cleaned = _read_list(kind, data.get(LEGACY_KEYS[kind], []))
    if not cleaned:
        return _empty(name)
    _write_preset(kind, name, cleaned)
    logger.info("[H3 Ref Libraries] Copied the %s preset of '%s' out of the shared file (%d entries)",
                kind, name, len(cleaned))
    return {"project_name": name, LIST_KEY: cleaned}


def load_references(kind: Any, project: Any) -> Dict[str, Any]:
    """One project's preset in one kind's library; missing or unreadable reads as empty.

    The cards in the graph are the source of truth and a preset is a convenience, so a
    half-written file must not break the panel: it reads as empty and the next save
    rewrites it.
    """
    kind = check_kind(kind)
    name = sanitize_project_name(project)
    path = preset_path(kind, name)
    if not os.path.isfile(path):
        return _migrate_legacy(kind, name)
    try:
        with open(path, "r", encoding="utf-8") as stream:
            raw = json.load(stream)
    except (OSError, ValueError):
        logger.warning("[H3 Ref Libraries] Unreadable %s preset for '%s': starting empty", kind, name)
        return _empty(name)

    data = raw if isinstance(raw, dict) else {}
    out = _empty(name)
    out[LIST_KEY] = _read_list(kind, data.get(LIST_KEY, []))
    return out


def _write_preset(kind: str, name: str, entries: List[Dict[str, Any]]) -> None:
    project_dir = ref_project_dir(kind, name)  # Creates the bin: a preset is a valid reason for it.
    handle, temp = tempfile.mkstemp(prefix=".refs_", dir=project_dir)
    try:
        with os.fdopen(handle, "w", encoding="utf-8") as stream:
            json.dump({"project_name": name, LIST_KEY: entries}, stream, ensure_ascii=False, indent=2)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temp, os.path.join(project_dir, PRESET_NAME))
    finally:
        if os.path.exists(temp):
            os.remove(temp)


class ReferenceProjectConflict(ValueError):
    pass


_UNCONDITIONAL = object()


def read_reference_project(kind: Any, project: Any) -> Dict[str, Any]:
    """Return a versioned snapshot; an empty project still has a revision."""
    kind = check_kind(kind)
    name = sanitize_project_name(project)
    with _library_lock(kind, name):
        try:
            with open(preset_path(kind, name), "rb") as stream:
                payload = stream.read()
        except FileNotFoundError:
            return {**_empty(name), "revision": None}
        except OSError as exc:
            raise ValueError(f"Cannot read reference project '{name}'.") from exc
        try:
            raw = json.loads(payload)
            if not isinstance(raw, dict) or not isinstance(raw.get(LIST_KEY), list):
                raise ValueError("Invalid project payload")
            entries = parse_media_list(raw[LIST_KEY], KIND_LIMITS[kind], preserve_annotations=True)
        except ValueError as exc:
            raise ValueError(f"The saved data of reference project '{name}' cannot be read.") from exc
        return {"project_name": name, LIST_KEY: entries, "revision": hashlib.sha256(payload).hexdigest()}


def _is_reparse_or_symlink(path: str) -> bool:
    """True when ``path`` is a symbolic link or Windows junction/reparse point."""
    try:
        info = os.lstat(path)
    except OSError:
        return False
    return stat.S_ISLNK(info.st_mode) or bool(
        getattr(info, "st_file_attributes", 0)
        & getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0)
    )


def _safe_input_file(subfolder: str, filename: str) -> Optional[str]:
    """Resolve ``<input>/<subfolder>/<filename>`` safely, returning None when absent or unsafe."""
    fn = str(filename or "").strip().replace("\\", "/")
    sf = str(subfolder or "").strip().replace("\\", "/").strip("/")
    if not fn or fn.startswith("/") or ".." in fn.split("/") or ".." in sf.split("/"):
        return None
    input_real = os.path.realpath(_input_dir())
    if not os.path.isdir(input_real):
        return None
    candidate = os.path.join(input_real, sf, fn) if sf else os.path.join(input_real, fn)
    real = os.path.realpath(candidate)
    try:
        if os.path.commonpath([input_real, real]) != input_real:
            return None
    except ValueError:
        return None
    if os.path.isfile(real) and not _is_reparse_or_symlink(candidate) and not _is_reparse_or_symlink(real):
        return real
    return None


def _file_sha256_prefix(path: str, length: int = 8) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as stream:
        for chunk in iter(lambda: stream.read(65536), b""):
            digest.update(chunk)
    return digest.hexdigest()[:length]


def _unique_target_path(project_dir: str, source: str, filename: str) -> Tuple[str, str, bool]:
    """Return ``(target_path, final_filename, need_copy)`` avoiding overwrites on byte mismatch."""
    leaf_name = os.path.basename(str(filename or "").replace("\\", "/")) or "file"
    target = os.path.join(project_dir, leaf_name)
    if os.path.exists(target):
        if not _is_reparse_or_symlink(target) and os.path.isfile(target) and filecmp.cmp(source, target, shallow=False):
            return target, leaf_name, False
        stem, ext = os.path.splitext(leaf_name)
        tag = _file_sha256_prefix(source)
        candidate_name = f"{stem}_{tag}{ext}"
        candidate = os.path.join(project_dir, candidate_name)
        suffix = 2
        while os.path.exists(candidate):
            if not _is_reparse_or_symlink(candidate) and os.path.isfile(candidate) and filecmp.cmp(source, candidate, shallow=False):
                return candidate, candidate_name, False
            candidate_name = f"{stem}_{tag}_{suffix}{ext}"
            candidate = os.path.join(project_dir, candidate_name)
            suffix += 1
        return candidate, candidate_name, True
    return target, leaf_name, True


def _migration_state_path() -> str:
    return os.path.join(get_base_dir(), MIGRATION_STATE_NAME)


def _read_migration_state() -> Dict[str, Any]:
    path = _migration_state_path()
    if not os.path.isfile(path):
        return {"version": 2, "legacy_prompt_dismissed": False}
    try:
        with open(path, "r", encoding="utf-8") as stream:
            data = json.load(stream)
        return data if isinstance(data, dict) else {"version": 2, "legacy_prompt_dismissed": False}
    except (OSError, ValueError):
        return {"version": 2, "legacy_prompt_dismissed": False}


def _write_migration_state(patch: Dict[str, Any]) -> Dict[str, Any]:
    path = _migration_state_path()
    os.makedirs(os.path.dirname(path), exist_ok=True)
    current = _read_migration_state()
    current.update(patch)
    current["version"] = 2
    handle, temp = tempfile.mkstemp(prefix=".ref_mig_", dir=os.path.dirname(path))
    try:
        with os.fdopen(handle, "w", encoding="utf-8") as stream:
            json.dump(current, stream, ensure_ascii=False, indent=2)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temp, path)
    finally:
        if os.path.exists(temp):
            os.remove(temp)
    return current


def _collect_all_referenced_paths(
    kind: str,
    *,
    extra_entries: Optional[List[Dict[str, Any]]] = None,
) -> Optional[Set[str]]:
    """Collect normalized real paths of all input files referenced by any valid preset of ``kind``.

    Returns ``None`` if any project's preset file is unreadable or corrupt so callers can safely abort GC.
    """
    base = library_dir(kind)
    input_real = os.path.realpath(_input_dir())
    referenced: Set[str] = set()

    def record_entry(entry: Dict[str, Any]) -> None:
        if entry.get("type") != "input":
            return
        fn = str(entry.get("filename") or "").strip().replace("\\", "/")
        sf = str(entry.get("subfolder") or "").strip().replace("\\", "/").strip("/")
        if not fn or ".." in fn.split("/") or ".." in sf.split("/"):
            return
        for candidate_sf in (sf, legacy_fallback_subfolder(sf)):
            if candidate_sf is None:
                continue
            joined = os.path.join(input_real, candidate_sf, fn) if candidate_sf else os.path.join(input_real, fn)
            real = os.path.realpath(joined)
            try:
                if os.path.commonpath([input_real, real]) == input_real:
                    referenced.add(os.path.normcase(real))
            except ValueError:
                pass

    if os.path.isdir(base):
        for proj_name in sorted(os.listdir(base)):
            preset = os.path.join(base, proj_name, PRESET_NAME)
            if not os.path.isfile(preset):
                continue
            try:
                with open(preset, "r", encoding="utf-8") as stream:
                    raw = json.load(stream)
                if not isinstance(raw, dict) or not isinstance(raw.get(LIST_KEY), list):
                    raise ValueError("Invalid preset format")
                entries = parse_media_list(raw[LIST_KEY], KIND_LIMITS[kind], preserve_annotations=True)
            except (OSError, ValueError) as exc:
                logger.warning("[H3 Ref Libraries] Aborting orphan cleanup; unreadable %s preset for '%s': %s",
                               kind, proj_name, exc)
                return None
            for entry in entries:
                record_entry(entry)

    for entry in extra_entries or ():
        if isinstance(entry, dict):
            record_entry(entry)
    return referenced


def save_references(kind: Any, project: Any, entries: Any, expected_revision=_UNCONDITIONAL) -> Dict[str, Any]:
    """Replace one project's preset with the cards currently in the panel.

    Paths only, never the media. The list is validated by the node's own parser, so the
    stored preset is guaranteed loadable, and it can only ever be read by the loader of
    that kind - the other kind's library is a different folder and is never touched.
    """
    kind = check_kind(kind)
    name = sanitize_project_name(project)
    try:
        cleaned = parse_media_list(entries, KIND_LIMITS[kind], preserve_annotations=True)
    except ValueError as exc:
        raise ValueError("The preset content cannot be saved: %s" % exc) from None

    with _library_lock(kind, name):
        if expected_revision is not _UNCONDITIONAL:
            if read_reference_project(kind, name)["revision"] != expected_revision:
                raise ReferenceProjectConflict(f"Project '{name}' was updated elsewhere and was not overwritten. Keep your changes first, then refresh.")
        else:
            # The older loaders do not send annotations. Keep them for files they retain.
            def key(entry):
                return entry["type"], entry["subfolder"], entry["filename"]

            old = {key(entry): entry for entry in load_references(kind, name)[LIST_KEY]}
            for entry in cleaned:
                for field in ("card_id", "purpose", "note"):
                    value = old.get(key(entry), {}).get(field)
                    if value:
                        entry.setdefault(field, value)
        _adopt_input_entries(kind, name, cleaned, include_other_projects=True)
        # Workflows can reference uploads that are not in any saved preset.
        _write_preset(kind, name, cleaned)
        revision = read_reference_project(kind, name)["revision"]

    logger.info("[H3 Ref Libraries] Saved the %s preset for '%s' (%d entries)",
                kind, name, len(cleaned))
    return {
        "name": name,
        "kind": kind,
        "saved": len(cleaned),
        "revision": revision,
        "entries": cleaned,
        "pruned": [],
        "cover_url": _reference_cover_url(kind, name, cleaned),
        "updated_at": _preset_updated_at(kind, name),
    }


def _entry_source(kind: str, entry: Dict[str, Any]) -> Optional[str]:
    """Where one card's file really is right now, before it is adopted into its project folder."""
    filename = str(entry.get("filename") or "")
    if not filename:
        return None
    current = str(entry.get("subfolder") or "").strip().replace("\\", "/").strip("/")
    candidates: List[Optional[str]] = []
    if current == INPUT_ROOTS[kind]:
        candidates = [
            _safe_input_file(INPUT_ROOTS[kind], filename),
            _safe_input_file("", filename),
        ]
    elif current == "":
        candidates = [
            _safe_input_file("", filename),
            _safe_input_file(INPUT_ROOTS[kind], filename),
        ]
    else:
        candidates = [_safe_input_file(current, filename)]
        fallback_sf = legacy_fallback_subfolder(current)
        if fallback_sf:
            candidates.append(_safe_input_file(fallback_sf, filename))
    for path in candidates:
        if path:
            return path
    return None


def _should_adopt_subfolder(kind: str, current: str, target_subfolder: str, include_other_projects: bool) -> bool:
    if current == target_subfolder:
        return False
    if current in ("", INPUT_ROOTS[kind]):
        return True
    if current == LEGACY_INPUT_ROOT or current.startswith(LEGACY_INPUT_ROOT + "/"):
        return True
    if include_other_projects and (current == INPUT_ROOT or current.startswith(INPUT_ROOTS[kind] + "/")):
        return True
    return False


def _adopt_input_entries(
    kind: str,
    project: str,
    entries: List[Dict[str, Any]],
    *,
    include_other_projects: bool = False,
) -> int:
    """Point one preset's input cards at copies inside its project folder.

    Copies, never deletes originals from legacy ``h3-lvm-refs/``: older workflows stay intact
    while the project folder becomes self-contained. Handles byte mismatches safely with a
    short content hash suffix instead of overwriting. Returns the number of changed cards.
    """
    changed = 0
    target_subfolder = INPUT_ROOTS[kind] + "/" + sanitize_project_name(project)
    for entry in entries:
        if entry.get("type") != "input":
            continue
        current = str(entry.get("subfolder") or "").strip().replace("\\", "/").strip("/")
        if not _should_adopt_subfolder(kind, current, target_subfolder, include_other_projects):
            continue
        source = _entry_source(kind, entry)
        if not source and current and not os.path.isdir(os.path.join(_input_dir(), current)):
            # The folder the card names is gone (its project was renamed): the same file
            # now sits in the project being saved, so adopt that instead of a dead path.
            source = _safe_input_file(target_subfolder, str(entry.get("filename") or ""))
        if not source:
            continue
        filename = str(entry.get("filename") or "")
        proj_dir = input_project_dir(kind, project, create=True)
        target, final_filename, need_copy = _unique_target_path(proj_dir, source, filename)
        if need_copy:
            try:
                shutil.copy2(source, target)
            except OSError as exc:
                logger.warning("[H3 Ref Libraries] Could not copy '%s' into %s: %s",
                               filename, proj_dir, exc)
                continue
        entry["subfolder"] = target_subfolder
        entry["filename"] = final_filename
        changed += 1
    return changed


def migrate_input_media() -> Dict[str, Any]:
    """Idempotent migration of legacy/scattered reference files into per-project input folders.

    Copies referenced files into ``<input>/amiaomiao-h3-refs/<kind>/<project>`` while preserving
    ``card_id`` / ``purpose`` / ``note`` annotations and leaving ``<input>/h3-lvm-refs`` untouched
    as a user-managed backup. Keep the original paths usable by saved workflows.
    """
    report: Dict[str, Any] = {
        "projects": 0,
        "entries": 0,
        "broken_projects": [],
    }
    with _migration_lock:
        for kind in KIND_ROOTS:
            base = library_dir(kind)
            if not os.path.isdir(base):
                continue
            for name in sorted(os.listdir(base)):
                path = os.path.join(base, name, PRESET_NAME)
                if not os.path.isfile(path):
                    continue
                with _library_lock(kind, name):
                    try:
                        snap = read_reference_project(kind, name)
                    except ValueError:
                        logger.warning("[H3 Ref Libraries] Unreadable or invalid %s preset for '%s': left unchanged", kind, name)
                        report["broken_projects"].append(f"{kind}/{name}")
                        continue
                    if snap["revision"] is None:
                        continue
                    live_entries = snap[LIST_KEY]
                    changed = _adopt_input_entries(kind, name, live_entries, include_other_projects=True)
                    if not changed:
                        continue
                    _write_preset(kind, name, live_entries)
                    report["projects"] += 1
                    report["entries"] += changed
                    logger.info("[H3 Ref Libraries] Migrated %s preset of '%s' into %s (%d entries)",
                                kind, name, INPUT_ROOTS[kind] + "/" + sanitize_project_name(name), changed)

        try:
            _write_migration_state({
                "last_run_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
                "last_report": report,
            })
        except OSError:
            pass
    return report


def count_references(kind: Any, project: Any) -> int:
    """How many cards one project's preset holds.

    The project menu prints this beside the bin name so a name is never chosen from
    memory. A missing or broken preset counts as zero, which is what load_references()
    returns for it; counting never creates a bin.
    """
    return len(load_references(kind, project)[LIST_KEY])


def _reference_cover_url(kind: str, project: str, entries=None) -> str:
    """First reference card's /view URL; audio libraries have no image cover."""
    if kind != "image":
        return ""
    if entries is None:
        try:
            entries = load_references(kind, project)[LIST_KEY]
        except ValueError:
            return ""
    if not entries:
        return ""
    entry = entries[0]
    filename = str(entry.get("filename") or "")
    if not filename:
        return ""
    return "/amiaomiao_h3/lvm/image_thumbnail?" + urlencode({
        "filename": filename,
        "subfolder": str(entry.get("subfolder") or ""),
        "type": str(entry.get("type") or "input"),
    })


def _preset_updated_at(kind: str, project: str) -> str:
    try:
        mtime = os.path.getmtime(preset_path(kind, project))
    except OSError:
        return ""
    return datetime.fromtimestamp(mtime).strftime("%Y-%m-%d %H:%M:%S")


def list_reference_projects(kind: Any) -> List[Dict[str, Any]]:
    """Every project in one kind's library, with count, cover and update time.

    A library bin is a folder that holds a preset file - an empty project holds an empty
    list, which is still a valid place to save the next combination, so nothing here is
    filtered out.
    """
    kind = check_kind(kind)
    base = library_dir(kind)
    if not os.path.isdir(base):
        return []
    out: List[Dict[str, Any]] = []
    for name in sorted(os.listdir(base)):
        if not os.path.isfile(os.path.join(base, name, PRESET_NAME)):
            continue
        entries = load_references(kind, name)[LIST_KEY]
        out.append({
            "name": name,
            LIST_KEY: len(entries),
            "cover_url": _reference_cover_url(kind, name, entries),
            "updated_at": _preset_updated_at(kind, name),
        })
    return out


def _checked_name(project: Any) -> str:
    typed = str("" if project is None else project).strip()
    if not any(c.isalnum() for c in typed):
        raise ValueError("The project name needs at least one letter or digit (e.g. 'Sci-Fi Short 01').")
    name = sanitize_project_name(typed)
    if len(name) > MAX_PROJECT_NAME_LENGTH:
        raise ValueError("The project name is too long; keep it within %d characters." % MAX_PROJECT_NAME_LENGTH)
    return name


def create_reference_project(kind: Any, project: Any) -> Dict[str, Any]:
    """Create an empty project in one kind's library, or confirm an existing one.

    Creating is idempotent - an existing name is selected, not duplicated - and the name
    returned is the sanitized one the folder really uses, so the menu can never drift
    from disk. An empty preset is written because list_reference_projects() only offers
    folders that already have one; without it a new project would stay invisible.
    """
    kind = check_kind(kind)
    name = _checked_name(project)
    with _library_lock(kind, name):
        existed = os.path.isfile(preset_path(kind, name))
        if not existed:
            _write_preset(kind, name, [])
    logger.info("[H3 Ref Libraries] %s the %s project '%s'",
                "Reusing" if existed else "Created", kind, name)
    return {"name": name, "kind": kind, "created": not existed, LIST_KEY: count_references(kind, name)}


def _parse_single_entry(kind: str, raw: Any) -> Dict[str, Any]:
    if not isinstance(raw, dict):
        raise ValueError("Invalid card data format.")
    cleaned = parse_media_list([raw], 1, preserve_annotations=True)
    if not cleaned:
        raise ValueError("The card data is empty.")
    return cleaned[0]


def _entry_match_index(entries: List[Dict[str, Any]], target: Dict[str, Any]) -> int:
    t_cid = target.get("card_id") or ""
    t_type = target.get("type") or "input"
    t_sf = str(target.get("subfolder") or "").strip().replace("\\", "/").strip("/")
    t_alt_sf = legacy_fallback_subfolder(t_sf)
    t_fn = target.get("filename") or ""
    t_leaf = os.path.basename(t_fn.replace("\\", "/"))

    def matches_path(cand: Dict[str, Any], allow_alt: bool) -> bool:
        if (cand.get("type") or "input") != t_type:
            return False
        if (cand.get("filename") or "") != t_fn and os.path.basename((cand.get("filename") or "").replace("\\", "/")) != t_leaf:
            return False
        c_sf = str(cand.get("subfolder") or "").strip().replace("\\", "/").strip("/")
        if c_sf == t_sf:
            return True
        if allow_alt and t_alt_sf and c_sf == t_alt_sf:
            return True
        return False

    if t_cid:
        for i, cand in enumerate(entries):
            if cand.get("card_id") == t_cid and matches_path(cand, allow_alt=True):
                return i
    for i, cand in enumerate(entries):
        if matches_path(cand, allow_alt=False):
            return i
    if t_alt_sf:
        for i, cand in enumerate(entries):
            if matches_path(cand, allow_alt=True):
                return i
    if t_cid:
        for i, cand in enumerate(entries):
            if cand.get("card_id") == t_cid and os.path.basename((cand.get("filename") or "").replace("\\", "/")) == t_leaf:
                return i
    return -1


def _managed_project_file_path(kind: str, name: str, entry: Dict[str, Any]) -> Optional[str]:
    """Return physical path ONLY when ``entry`` targets ``<input>/amiaomiao-h3-refs/<kind>/<project>/``."""
    if (entry.get("type") or "input") != "input":
        return None
    sf = str(entry.get("subfolder") or "").strip().replace("\\", "/").strip("/")
    target_sf = f"{INPUT_ROOTS[kind]}/{name}"
    if sf != target_sf and legacy_fallback_subfolder(sf) != target_sf:
        return None
    leaf = os.path.basename(str(entry.get("filename") or "").replace("\\", "/"))
    if not leaf:
        return None
    proj_dir = input_project_dir(kind, name, create=False)
    if not os.path.isdir(proj_dir) or _is_reparse_or_symlink(proj_dir):
        return None
    return _safe_input_file(target_sf, leaf)


def remove_reference_card(
    kind: Any,
    project: Any,
    entry: Any,
    *,
    expected_revision=_UNCONDITIONAL,
    delete_file: bool = True,
    keep_entries: Optional[List[Dict[str, Any]]] = None,
) -> Dict[str, Any]:
    """Remove one card from a saved preset and delete its local file if no preset references it."""
    kind = check_kind(kind)
    name = sanitize_project_name(project)
    target = _parse_single_entry(kind, entry)

    extra_keep: List[Dict[str, Any]] = []
    if isinstance(keep_entries, list):
        for item in keep_entries:
            try:
                extra_keep.append(_parse_single_entry(kind, item))
            except ValueError:
                pass

    removed = False
    revision: Optional[str] = None
    updated_entries: List[Dict[str, Any]] = []
    file_deleted = False
    kept_reason: Optional[str] = None

    with _library_lock(kind, name):
        snap = read_reference_project(kind, name)
        if expected_revision is not _UNCONDITIONAL and snap["revision"] != expected_revision:
            raise ReferenceProjectConflict(f"Project '{name}' was updated elsewhere; refresh and retry.")
        revision = snap["revision"]
        updated_entries = list(snap[LIST_KEY])
        if revision is not None:
            idx = _entry_match_index(updated_entries, target)
            if idx >= 0:
                updated_entries.pop(idx)
                _write_preset(kind, name, updated_entries)
                revision = read_reference_project(kind, name)["revision"]
                removed = True

        if delete_file:
            candidate = _managed_project_file_path(kind, name, target)
            if not candidate:
                kept_reason = "outside_managed_dir"
            else:
                referenced = _collect_all_referenced_paths(kind, extra_entries=extra_keep)
                if referenced is None:
                    kept_reason = "index_unreadable"
                elif os.path.normcase(os.path.realpath(candidate)) in referenced:
                    kept_reason = "still_referenced"
                else:
                    try:
                        os.remove(candidate)
                        file_deleted = True
                    except OSError as exc:
                        logger.warning("[H3 Ref Libraries] Failed removing file %s: %s", candidate, exc)
                        kept_reason = "os_error"

    return {
        "name": name,
        "kind": kind,
        "removed": removed,
        "revision": revision,
        "file_deleted": file_deleted,
        "kept_reason": kept_reason,
        "saved": len(updated_entries),
        "cover_url": _reference_cover_url(kind, name, updated_entries),
        "updated_at": _preset_updated_at(kind, name),
    }


def delete_unreferenced_media(
    kind: Any,
    project: Any,
    entry: Any,
    *,
    keep_entries: Optional[List[Dict[str, Any]]] = None,
) -> Dict[str, Any]:
    """Safely delete an unreferenced uploaded file in ``<input>/amiaomiao-h3-refs/<kind>/<project>/``."""
    kind = check_kind(kind)
    name = sanitize_project_name(project)
    target = _parse_single_entry(kind, entry)
    filename = os.path.basename(target["filename"].replace("\\", "/"))

    extra_keep: List[Dict[str, Any]] = []
    if isinstance(keep_entries, list):
        for item in keep_entries:
            try:
                extra_keep.append(_parse_single_entry(kind, item))
            except ValueError:
                pass

    with _library_lock(kind, name):
        candidate = _managed_project_file_path(kind, name, target)
        if not candidate:
            return {"deleted": False, "filename": filename, "reason": "outside_managed_dir"}
        referenced = _collect_all_referenced_paths(kind, extra_entries=extra_keep)
        if referenced is None:
            return {"deleted": False, "filename": filename, "reason": "index_unreadable"}
        if os.path.normcase(os.path.realpath(candidate)) in referenced:
            return {"deleted": False, "filename": filename, "reason": "referenced"}
        try:
            os.remove(candidate)
        except OSError as exc:
            logger.warning("[H3 Ref Libraries] Failed removing unreferenced upload %s: %s", candidate, exc)
            return {"deleted": False, "filename": filename, "reason": "os_error"}
    return {"deleted": True, "filename": filename}


def delete_reference_project(kind: Any, project: Any, confirm: Any = "") -> Dict[str, Any]:
    """Delete a whole project from one kind's library and clean its unreferenced input media."""
    kind = check_kind(kind)
    name = _checked_name(project)
    if str("" if confirm is None else confirm).strip() != name:
        raise ValueError("Confirm the name of the project to delete before pressing delete.")
    deleted_media_files = 0
    with _library_lock(kind, name):
        base = os.path.realpath(library_dir(kind))
        target = os.path.realpath(os.path.join(base, name))
        if target == base or os.path.dirname(target) != base:
            raise ValueError("Invalid project name; only project folders inside the reference library can be deleted.")
        existed = os.path.isdir(target)
        cards = count_references(kind, name) if existed else 0
        if existed:
            shutil.rmtree(target)  # Never hide permission / in-use errors from the UI.

        # Clean unreferenced files inside input/amiaomiao-h3-refs/<kind>/<name>.
        media_root = os.path.realpath(input_media_dir(kind))
        media_dir = input_project_dir(kind, name, create=False)
        media_real = os.path.realpath(media_dir)
        if (os.path.isdir(media_dir) and not _is_reparse_or_symlink(media_dir)
                and media_real != media_root and os.path.dirname(media_real) == media_root):
            referenced = _collect_all_referenced_paths(kind)
            if referenced is not None:
                try:
                    with os.scandir(media_dir) as entries:
                        for item in entries:
                            if item.name.startswith(".") or item.is_symlink() or _is_reparse_or_symlink(item.path):
                                continue
                            if not item.is_file(follow_symlinks=False):
                                continue
                            if os.path.normcase(os.path.realpath(item.path)) not in referenced:
                                os.remove(item.path)
                                deleted_media_files += 1
                    if not os.listdir(media_dir):
                        os.rmdir(media_dir)
                except OSError as exc:
                    logger.warning("[H3 Ref Libraries] Partial media cleanup on project delete '%s': %s", name, exc)
        if not existed and not deleted_media_files:
            return {"name": name, "kind": kind, "deleted": False, LIST_KEY: 0, "deleted_media_files": 0}
    logger.info("[H3 Ref Libraries] Deleted the %s project '%s' (%d cards, %d media files)",
                kind, name, cards, deleted_media_files)
    return {"name": name, "kind": kind, "deleted": True, LIST_KEY: cards, "deleted_media_files": deleted_media_files}


def rename_reference_project(kind: Any, project: Any, new_name: Any) -> Dict[str, Any]:
    """Rename one kind's reference project, move its input media folder, and rewrite its preset."""
    kind = check_kind(kind)
    old = sanitize_project_name(project)
    new = _checked_name(new_name)
    if old == new:
        return {"old": old, "name": new, "kind": kind, "renamed": False, "files": {}}
    with _rename_lock, _library_lock(kind, old), _library_lock(kind, new):
        old_dir = ref_project_dir(kind, old, create=False)
        new_dir = ref_project_dir(kind, new, create=False)
        if not os.path.isfile(os.path.join(old_dir, PRESET_NAME)):
            raise FileNotFoundError("%s reference library project '%s' does not exist." % (kind, old))
        if os.path.exists(new_dir):
            raise ValueError("%s reference library project '%s' already exists; choose another name." % (kind, new))

        old_media = input_project_dir(kind, old, create=False)
        new_media = input_project_dir(kind, new, create=False)
        moved_media_dir = False
        old_sf = f"{INPUT_ROOTS[kind]}/{old}"
        new_sf = f"{INPUT_ROOTS[kind]}/{new}"
        legacy_old_sf = f"{LEGACY_INPUT_ROOTS[kind]}/{old}"
        renamed_map: Dict[str, str] = {}

        if os.path.isdir(old_media) and not _is_reparse_or_symlink(old_media):
            media_root = os.path.realpath(input_media_dir(kind))
            old_real = os.path.realpath(old_media)
            new_real = os.path.realpath(new_media)
            if os.path.dirname(old_real) == media_root and os.path.dirname(new_real) == media_root:
                if not os.path.exists(new_media):
                    os.makedirs(os.path.dirname(new_media), exist_ok=True)
                    shutil.move(old_media, new_media)
                    moved_media_dir = True
                elif os.path.isdir(new_media) and not _is_reparse_or_symlink(new_media):
                    with os.scandir(old_media) as items:
                        for item in items:
                            if not item.is_file(follow_symlinks=False) or item.is_symlink() or _is_reparse_or_symlink(item.path):
                                continue
                            dst, final_name, need_copy = _unique_target_path(new_media, item.path, item.name)
                            if need_copy:
                                shutil.move(item.path, dst)
                            else:
                                os.remove(item.path)
                            renamed_map[item.name] = final_name
                    try:
                        if not os.listdir(old_media):
                            os.rmdir(old_media)
                    except OSError:
                        pass

        shutil.move(old_dir, new_dir)
        try:
            entries = load_references(kind, new)[LIST_KEY]
            for entry in entries:
                if entry.get("type") != "input":
                    continue
                cur_sf = str(entry.get("subfolder") or "").strip().replace("\\", "/").strip("/")
                if cur_sf in (old_sf, legacy_old_sf):
                    entry["subfolder"] = new_sf
                    leaf = os.path.basename(str(entry.get("filename") or "").replace("\\", "/"))
                    if leaf in renamed_map:
                        entry["filename"] = renamed_map[leaf]
            _adopt_input_entries(kind, new, entries, include_other_projects=True)
            _write_preset(kind, new, entries)
        except Exception:
            shutil.move(new_dir, old_dir)
            if moved_media_dir and os.path.isdir(new_media) and not os.path.exists(old_media):
                shutil.move(new_media, old_media)
            raise
    logger.info("[H3 Ref Libraries] Renamed the %s project '%s' -> '%s'", kind, old, new)
    # files: the panel's cards still name the old filenames when a merge had to suffix them.
    return {"old": old, "name": new, "kind": kind, "renamed": True, "files": renamed_map}


def get_legacy_refs_status() -> Dict[str, Any]:
    """Inspect ``<input>/h3-lvm-refs`` backup size/count and whether any presets still point to it."""
    input_real = os.path.realpath(_input_dir())
    legacy_dir = os.path.join(input_real, LEGACY_INPUT_ROOT)
    exists = os.path.isdir(legacy_dir) and not _is_reparse_or_symlink(legacy_dir)
    file_count = 0
    total_bytes = 0
    legacy_projects: Dict[str, List[str]] = {"image": [], "audio": []}

    if exists:
        for k in KIND_ROOTS:
            kdir = os.path.join(legacy_dir, k)
            if os.path.isdir(kdir) and not _is_reparse_or_symlink(kdir):
                legacy_projects[k] = sorted(
                    d for d in os.listdir(kdir)
                    if not d.startswith(".") and os.path.isdir(os.path.join(kdir, d))
                )
        for walk_root, dirs, files in os.walk(legacy_dir, followlinks=False):
            dirs[:] = [d for d in dirs if not _is_reparse_or_symlink(os.path.join(walk_root, d))]
            for fn in files:
                fp = os.path.join(walk_root, fn)
                if _is_reparse_or_symlink(fp):
                    continue
                try:
                    total_bytes += os.path.getsize(fp)
                    file_count += 1
                except OSError:
                    pass

    unmigrated = 0
    for k in KIND_ROOTS:
        base = library_dir(k)
        if not os.path.isdir(base):
            continue
        for pname in os.listdir(base):
            preset = os.path.join(base, pname, PRESET_NAME)
            if not os.path.isfile(preset):
                continue
            try:
                with open(preset, "r", encoding="utf-8") as stream:
                    raw = json.load(stream)
                for entry in (raw.get(LIST_KEY, []) if isinstance(raw, dict) else []):
                    if not isinstance(entry, dict) or (entry.get("type") or "input") != "input":
                        continue
                    sf = str(entry.get("subfolder") or "").strip().replace("\\", "/").strip("/")
                    if sf == LEGACY_INPUT_ROOT or sf.startswith(LEGACY_INPUT_ROOT + "/"):
                        unmigrated += 1
            except (OSError, ValueError):
                pass

    state = _read_migration_state()
    dismissed = bool(state.get("legacy_prompt_dismissed"))
    has_legacy = bool(exists and (file_count > 0 or any(legacy_projects.values())))
    return {
        "has_legacy": has_legacy,
        "legacy_path": os.path.realpath(legacy_dir) if exists else legacy_dir,
        "file_count": file_count,
        "total_bytes": total_bytes,
        "size_mb": round(total_bytes / (1024 * 1024), 2),
        "projects": legacy_projects,
        "unmigrated_references": unmigrated,
        "dismissed": dismissed,
    }


def cleanup_legacy_refs(action: Any, confirm: Any = "") -> Dict[str, Any]:
    """Open, dismiss, or safely delete the retired ``<input>/h3-lvm-refs`` backup folder."""
    act = str(action or "").strip().lower()
    input_real = os.path.realpath(_input_dir())
    legacy_dir = os.path.join(input_real, LEGACY_INPUT_ROOT)
    legacy_real = os.path.realpath(legacy_dir)

    if act == "open":
        if not os.path.isdir(legacy_dir) or _is_reparse_or_symlink(legacy_dir):
            raise FileNotFoundError("The legacy backup folder does not exist.")
        from .system_file_picker import open_local_folder
        open_local_folder(legacy_real)
        return {"action": "open", "opened": True, "path": legacy_real}

    if act == "dismiss":
        _write_migration_state({"legacy_prompt_dismissed": True})
        return {"action": "dismiss", "dismissed": True}

    if act == "delete":
        if str(confirm or "").strip() != "DELETE_LEGACY_REFS":
            raise ValueError("Deleting the legacy backup folder needs a confirmation parameter.")
        # Run a catch-up migration first so late-copied legacy presets get adopted before deletion.
        migrate_input_media()
        status = get_legacy_refs_status()
        if status["unmigrated_references"] > 0:
            raise ReferenceProjectConflict(
                f"{status['unmigrated_references']} reference index entries have not finished migrating; deleting the legacy backup folder was aborted."
            )
        if not os.path.isdir(legacy_dir):
            return {"action": "delete", "deleted": False, "file_count": 0, "total_bytes": 0}
        if (_is_reparse_or_symlink(legacy_dir)
                or legacy_real == input_real
                or os.path.dirname(legacy_real) != input_real):
            raise ValueError("The legacy backup folder path is abnormal and deletion was refused.")
        shutil.rmtree(legacy_dir)
        _write_migration_state({
            "legacy_deleted_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
            "legacy_deleted_files": status["file_count"],
            "legacy_deleted_bytes": status["total_bytes"],
        })
        logger.info("[H3 Ref Libraries] Deleted legacy backup folder %s (%d files, %.2f MB)",
                    legacy_real, status["file_count"], status["size_mb"])
        return {
            "action": "delete",
            "deleted": True,
            "file_count": status["file_count"],
            "total_bytes": status["total_bytes"],
            "size_mb": status["size_mb"],
        }

    raise ValueError("Unsupported legacy backup operation type.")
