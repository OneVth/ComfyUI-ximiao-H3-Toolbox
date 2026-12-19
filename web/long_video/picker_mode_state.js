// RAFOLIE 2026-10-19: the Segment Picker's two modes, as plain functions.
//
// The node has exactly three real inputs (project_name, segment_id, source_mode).
// Everything here is UI bookkeeping: which mode the panel is showing, and which
// project/segment belongs to which mode. It is kept free of DOM and of ComfyUI
// imports so it can be checked with node --test like the other pure web modules.
//
// The two libraries are separate on disk (h3-lvm/ vs amiaomiao-h3-video-uploads/), so a
// project name may exist in both at once. That is why the panel keeps one entry per
// mode instead of one shared "current project".

export const MODE_SEGMENTS = "segments";
export const MODE_UPLOADS = "uploads";
export const MODE_ORDER = [MODE_SEGMENTS, MODE_UPLOADS];

// UI-only copy. The stored value is always the ASCII mode name, which is also what
// the backend node compares against.
export const MODE_LABELS = {
    [MODE_SEGMENTS]: {
        button: "🎬 Cut clips",
        title: "Load cut clips saved by H3 Long Video Manager / H3 Smart Split",
        hint: "Loads clips cut and saved by this plugin; save them in Manager or Smart Split first and their cards appear here.",
        footer: "👉 Click card = pick clip · ▶ = preview · 🗑 = delete permanently",
        emptyTitle: "No saved clips yet",
        emptyHint: "Cut and save in the 'H3 Long Video Manager' node first, or create a project from the menu above",
    },
    [MODE_UPLOADS]: {
        button: "📥 Imported videos",
        title: "Load full videos you imported yourself (original file kept, no cutting or transcoding)",
        hint: "Drag video files into the card area, or click '＋ Load video'; importing does not require running the workflow.",
        footer: "👉 Drag in or '＋ Load video' = import · Click card = pick video · ▶ = preview · 🗑 = delete this video",
        emptyTitle: "Drag videos here, or click ＋ Load video",
        emptyHint: "The original file is kept as is and sampled at 24fps to IMAGE/AUDIO at run time; no cutting, no black-frame padding.",
    },
};

export const MODE_STATE_KEY = "h3lvm_picker_modes";
export const DEFAULT_PROJECT = "H3_LVM";
export const TARGET_FPS = 24;

/** Anything that is not the upload mode is the original cut-segment mode. */
export function modeFromValue(value) {
    const text = String(value ?? "").trim().toLowerCase();
    return text === MODE_UPLOADS ? MODE_UPLOADS : MODE_SEGMENTS;
}

export function defaultEntry() {
    return { project_name: DEFAULT_PROJECT, segment_id: 1 };
}

/** A usable entry for one mode; anything unusable falls back to the defaults. */
export function normalizeEntry(entry) {
    const raw = entry && typeof entry === "object" ? entry : {};
    const name = typeof raw.project_name === "string" && raw.project_name.trim()
        ? raw.project_name.trim()
        : DEFAULT_PROJECT;
    const id = Number.parseInt(raw.segment_id, 10);
    return { project_name: name, segment_id: Number.isFinite(id) && id > 0 ? id : 1 };
}

export function emptyState() {
    return { [MODE_SEGMENTS]: defaultEntry(), [MODE_UPLOADS]: defaultEntry() };
}

/** Read the panel state out of node.properties, always filling in both modes. */
export function readModeState(properties) {
    const stored = properties?.[MODE_STATE_KEY];
    const state = emptyState();
    if (stored && typeof stored === "object") {
        for (const mode of MODE_ORDER) state[mode] = normalizeEntry(stored[mode]);
    }
    return state;
}

/** Pure update: returns a new state with one mode's entry replaced. */
export function saveModeState(state, mode, entry) {
    const next = { ...emptyState(), ...(state && typeof state === "object" ? state : {}) };
    next[modeFromValue(mode)] = normalizeEntry(entry);
    return next;
}

/** Store the panel state on the node so a saved workflow restores it. */
export function writeModeState(properties, state) {
    if (!properties || typeof properties !== "object") return null;
    const clean = readModeState({ [MODE_STATE_KEY]: state });
    properties[MODE_STATE_KEY] = clean;
    return clean;
}

export function entryForMode(state, mode) {
    return normalizeEntry(state?.[modeFromValue(mode)]);
}

/**
 * The first time an old workflow is opened there is no source_mode and no stored
 * state. In that case the two real widgets are the truth for the current mode, and
 * the other mode starts at the default bin - never the other way round.
 */
export function seedState(state, mode, entry) {
    const modeKey = modeFromValue(mode);
    const next = readModeState({ [MODE_STATE_KEY]: state });
    next[modeKey] = normalizeEntry(entry);
    return next;
}

export function formatDuration(seconds) {
    // null/"" mean "the index has no duration", which is not the same as 0 seconds.
    if (seconds === null || seconds === "" || seconds === undefined) return "Duration unknown";
    const value = Number(seconds);
    if (!Number.isFinite(value) || value < 0) return "Duration unknown";
    return `${value.toFixed(1)} s`;
}

export function formatFps(value) {
    const fps = Number(value);
    if (!Number.isFinite(fps) || fps <= 0) return "Frame rate unknown";
    return `${Math.round(fps * 100) / 100} fps`;
}

/** True when the source is not already 24fps, so the card has to say what runs. */
export function needsFpsNote(record) {
    if (record?.variable_fps) return true;
    const fps = Number(record?.source_fps);
    return !(Number.isFinite(fps) && Math.abs(fps - TARGET_FPS) < 0.01);
}

/** Card lines for an uploaded video: size/duration, decode size, fps, audio. */
export function uploadInfoLines(record) {
    const width = Number(record?.width);
    const height = Number(record?.height);
    const size = Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0
        ? `${width}×${height}`
        : "Size unknown";
    const lines = [`${size} · ${formatDuration(record?.duration_sec)}`];
    // The node's output resolution caps the decode, never the file, so the card has to say which
    // of the two numbers a run produces. The server plans the size; this only formats it.
    const outWidth = Number(record?.out_width);
    const outHeight = Number(record?.out_height);
    if (record?.out_scaled && Number.isFinite(outWidth) && Number.isFinite(outHeight)) {
        lines.push(`Source ${size} → output ${outWidth}×${outHeight} (original file unchanged)`);
    }
    if (needsFpsNote(record)) {
        lines.push(`${formatFps(record?.source_fps)} → output sampled at ${TARGET_FPS}fps`);
    } else {
        lines.push(`${TARGET_FPS}fps (same as output)`);
    }
    lines.push(record?.has_audio ? "Has audio" : "No audio track (silent output)");
    return lines;
}

/** The browser can only play a few containers; the node can still decode them. */
export function canBrowserPreview(record) {
    return Boolean(record?.browser_preview) && !record?.missing_file;
}

export function browserPreviewHint(record) {
    const suffix = String(record?.storage_name ?? "").toLowerCase();
    return `The browser cannot play this container (${suffix.slice(suffix.lastIndexOf(".")) || "unknown"}) directly,`
        + " but node execution is unaffected; convert to MP4 first if you need a preview.";
}
// --- Card order in the upload library (pure, so it is testable without a browser) ---
//
// The panel sends the ids in the order the user arranged them and the store renumbers
// the cards to match, because segment_id is how a workflow picks a card. These helpers
// only compute: moveIds() turns a drag into that id list, renumberedId() says which
// number the dragged video ends up with, and followCardAfterDelete() says where the
// selection lands once a delete has closed the gap.
//
// The rule all three lean on: the numbers are the card order, always 1..N. Import adds
// a card at the end, a delete moves the later cards up one, a drag renumbers the deck.
/** The same ids with the one at `from` moved to `to`; null when nothing would move. */
export function moveIds(ids, from, to) {
    const list = Array.isArray(ids) ? ids.map((value) => Number(value)).filter(Number.isFinite) : [];
    if (!list.length) return null;
    if (!Number.isInteger(from) || !Number.isInteger(to)) return null;
    if (from < 0 || to < 0 || from >= list.length || to >= list.length) return null;
    if (from === to) return null;
    const next = [...list];
    const [moved] = next.splice(from, 1);
    next.splice(to, 0, moved);
    return next;
}

/** The number one id gets after a reorder; null when it is not in the new order. */
export function renumberedId(order, assetId) {
    if (!Array.isArray(order)) return null;
    const at = order.findIndex((value) => Number(value) === Number(assetId));
    return at < 0 ? null : at + 1;
}

/**
 * Where the selected card lands after a delete renumbered the deck; null when it is gone.
 *
 * beforeIds is the deck order as the panel showed it, so dropping the deleted card and
 * counting again is the whole rule - no file names, no server round trip.
 */
export function followCardAfterDelete(beforeIds, deletedId, selectedId) {
    const list = Array.isArray(beforeIds) ? beforeIds.map((value) => Number(value)).filter(Number.isFinite) : [];
    const gone = Number(deletedId);
    const wanted = Number(selectedId);
    // Card numbers start at 1, so anything else (null, 0, "abc") means nothing to follow.
    if (!Number.isInteger(gone) || gone < 1 || !Number.isInteger(wanted) || wanted < 1) return null;
    if (gone === wanted) return null;
    const at = list.filter((value) => value !== gone).indexOf(wanted);
    return at < 0 ? null : at + 1;
}