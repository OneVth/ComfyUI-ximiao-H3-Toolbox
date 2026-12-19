// RAFOLIE 2026-10-22: the Guide Timeline editor.
//
// What this file is: the panel for the one node that replaces a chain of native
// MiniMaxH3AddGuide nodes. Every rule (what may run, what is out of range, what
// overlaps, what the quotas are) lives in web/guide_state.js, which mirrors
// core/guide_timeline.py, so a card can never disagree with the node. This file is
// only DOM, media and input handling.
//
// UI rules this plugin already learned, restated here because they are the reason the
// file is shaped the way it is:
//   - the node body is a fixed-height summary strip: Refresh / Zoom / Expand must never
//     resize the node, which is the bug class that keeps coming back;
//   - the editor is a floating panel on document.body, so it cannot change the node
//     size either, and closing it never clears data;
//   - the card pool is the shared .amiao-h3lvm-deck grid with the shared 100%-400% card
//     zoom and portrait-aware thumbnails, so it looks like every other panel here;
//   - one coordinate transform (createScale) for the ruler, both lanes, the image
//     markers and the audio clips. The prototype put images at 4%-96% and audio at
//     0%-100%, which is exactly what must not ship;
//   - a drag moves the elements that move. Rebuilding the pool on every pointermove
//     loses input focus and costs a frame per pixel.
//
// frame_index stays the authority and seconds are only an input and a label; audio
// trim stays in sample points. Nothing here re-derives those rules.

import { localPointerX, sidebarWidthsFor, laneSpaceBonus, createGuideHistory, referencePosition, releaseFromPosition, referenceDescription, stripLayout, summaryStatus } from "./guide_editor_state.js";
import { app } from "../../../scripts/app.js";
import { api } from "../../../scripts/api.js";
import { addPanel } from "./dom_panel.js";
import { isGenerationSettingsNode } from "../refs/refs_state.js";
import { createCardZoom } from "./card_zoom.js";
import { appendThumbnail } from "./thumb_fit.js";
import { insertPosition } from "./ref_state.js";
import { imageMetadataPath, imageThumbnailUrl } from "./image_preview.js";
import {
    alignFrameCount, AUDIO_DECODING, AUDIO_FAILED, AUDIO_KIND, AUDIO_METADATA_ONLY, AUDIO_READY, DEFAULT_DOCUMENT, DEFAULT_FPS, IMAGE_KIND, KINDS,
    MAX_GUIDE_AUDIOS, MAX_GUIDE_IMAGES, MAX_GUIDE_TOTAL, STRENGTH_OFF,
    TRACK_PADDING, addGuides, audioSpans, audioStatus, clampScroll, countRunnable, createScale, guideStatusCounts,
    declutterMarkers, duplicateGuide, formatSeconds, frameFromLanePointer, frameToSeconds, guideFramesFor, mediaKind, mediaKeyOf,
    moveGuide, nextFreeFrame, panBy, panWindow, parseDocument, patchGuide, pendingAudioCount, ensureLabels, removeGuide,
    scrollForPanThumb, scrollForPointerPan, scrollToFrame, secondsToFrame,
    squareMarkerPlan, stripCardPlan, stripMarkerPlan,
    hasStripMarkerSide, stripMarkerSide,
    STRENGTH_MAX, STRENGTH_MIN, STRENGTH_STEP, isMutedImage, normalizeStrength, strengthOf,
    MARKER_INSET, MARKER_SIDE_HARD_MAX, clampLaneHeight, laneHeights, stepLaneHeight,
    serializeDocument, tickMarks, trimFromSeconds, trimWindow, validateGuides, validateGuidesV2, validationState, zoomStepAt,
    DRAG_START_PX, passedDragThreshold, resolveDropTarget, resolveTimelineRange,
} from "./guide_state.js";

try {
    // The deck/card styling is the picker's; only the timeline and the editor shell
    // are new. Loading the picker sheet is what makes the two panels one family.
    const sheets = [
        ["amiaomiao-h3-refs-style", "../refs/refs.css?v=20261207c"],
        ["amiaomiao-amiao-h3lvm-styles", "./h3lvm_picker.css"],
        ["amiaomiao-amiao-h3guide-styles", "./guide_timeline.css"],
        ["amiaomiao-amiao-h3guide-workbench-styles", "./guide_workbench.css"],
    ];
    for (const [styleId, path] of sheets) {
        if (document.getElementById(styleId)) continue;
        const link = document.createElement("link");
        link.id = styleId;
        link.rel = "stylesheet";
        link.type = "text/css";
        link.href = new URL(path, import.meta.url).href;
        document.head.appendChild(link);
    }
} catch (error) {
    console.warn("[H3 Guide Timeline] CSS injection failed:", error);
}

const GUIDE_NODE = "AmiaomiaoH3_H3 Guide Timeline";
const GUIDE_NODE_V2 = "AmiaomiaoH3_H3 Guide Timeline v2";
// The stable node and the strength node share this one file. The panel difference is a
// single control, so it is one flag below rather than a second copy of 3000 lines.
const GUIDE_NODES = new Set([GUIDE_NODE, GUIDE_NODE_V2]);
const GUIDE_STRENGTH_NODES = new Set([GUIDE_NODE_V2]);
const GUIDES_FIELD = "guides";

// A constant, not a measured value: pressing Refresh or Open editor must not resize the
// node, and a self-sizing panel is how that bug starts.
const NODE_PANEL_H = 112;
const NEW_NODE_H = 475;
const SCROLL_EDGE = 28;
const PAN_THUMB_MIN_PX = 28;
const MAX_DECODE_BYTES = 40 * 1024 * 1024;
const SECOND_STEP = 1 / DEFAULT_FPS;

const LABELS = {
    guides: "🎬 Guide list (JSON)",
    length_seconds: "⏱ Timeline length (s)",
};
const TOOLTIPS = {
    length_seconds: "Only used by the editor ruler: enter the target timeline length (seconds); the panel converts seconds × 24fps to frames and aligns up to the H3 17n+5 grid "
        + "(10 s → 240 → 243 frames). 0 means unset; the ruler then uses the real frame count from the last run. "
        + "This value takes no part in execution and does not change the output.",
    guides: "JSON list read and written by the Guide editor panel. frame_index is the authoritative time position; "
        + "seconds are only for display and input; the audio source_start_sample / source_end_sample are sample boundaries. "
        + "enabled=false means disabled and a null frame_index means unplaced; both are kept but not executed. "
        + "resolved_frame_count and view_state are panel state only and take no part in execution.",
};

app.registerExtension({
    name: "Amiaomiao.H3.H3.LVM.GuideTimeline",

    async beforeRegisterNodeDef(nodeType, nodeData) {
        if (!GUIDE_NODES.has(nodeData.name)) return;

        const originalCreated = nodeType.prototype.onNodeCreated;
        nodeType.prototype.onNodeCreated = function () {
            const r = originalCreated ? originalCreated.apply(this, arguments) : undefined;
            try {
                translateWidgets(this);
                hideGuidesWidget(this);
                installGuideNode(this);
            } catch (error) {
                console.warn("[H3 Guide Timeline] panel setup failed (the node still runs):", error);
            }
            return r;
        };

        const originalConfigure = nodeType.prototype.configure;
        nodeType.prototype.configure = function (info) {
            const r = originalConfigure ? originalConfigure.apply(this, arguments) : undefined;
            // The guides belong to the saved graph, not to this page visit: reopening a
            // workflow shows the cards and the timeline again without a refresh click.
            this._h3guideReload?.();
            return r;
        };

        const originalExecuted = nodeType.prototype.onExecuted;
        const originalConnections = nodeType.prototype.onConnectionsChange;
        nodeType.prototype.onConnectionsChange = function (side, slot) {
            const result = originalConnections?.apply(this, arguments);
            if (side === 1 && ["latent", "length_seconds"].includes(this.inputs?.[slot]?.name)) {
                this._h3guideDurationChanged?.();
            }
            return result;
        };
        nodeType.prototype.onExecuted = function (message) {
            const r = originalExecuted ? originalExecuted.apply(this, arguments) : undefined;
            // execution.py sends the node's ui dict as the executed message's output, so
            // this is where the real latent length arrives. The ruler uses it from then on.
            const entry = message?.h3_guide_timeline?.[0] ?? message?.ui?.h3_guide_timeline?.[0];
            const frames = Math.trunc(Number(entry?.frame_count) || 0);
            if (frames > 0) this._h3guideResolved?.(frames);
            return r;
        };

        const originalRemoved = nodeType.prototype.onRemoved;
        nodeType.prototype.onRemoved = function () {
            // Closing the node must take the floating editor, its players and its
            // ResizeObserver with it.
            this._h3guideDispose?.();
            return originalRemoved ? originalRemoved.apply(this, arguments) : undefined;
        };

    },
});

function translateWidgets(node) {
    for (const widget of node.widgets ?? []) {
        const label = LABELS[widget.name];
        if (label) widget.label = label;
        const tooltip = TOOLTIPS[widget.name];
        if (tooltip) widget.tooltip = tooltip;
    }
}

// The panel is the only editor for this list, so the raw JSON box is noise on the
// node and its tooltip only competes with the panel. options.hidden is what the
// frontend layout filters on; the value is still serialised by position, so saved
// graphs and the panel's read/write keep working exactly as before.
function hideGuidesWidget(node) {
    const widget = node.widgets?.find((item) => item.name === GUIDES_FIELD);
    if (!widget) return;
    widget.options = widget.options || {};
    widget.options.hidden = true;
}

// --- The node body and the editor it opens: one closure, one state source ---
// doc is the only copy of the guide list. Cards, markers, clips, the detail fields and
// the serialized widget value are all derived from it, so there is nothing to keep in
// sync by hand.
function installGuideNode(node) {
    const lifetime = node._h3guideLifetime ?? new AbortController();
    node._h3guideLifetime = lifetime;
    const signal = lifetime.signal;

    const widgetFor = (name) => node.widgets?.find((item) => item.name === name);
    const documentWidget = () => widgetFor(GUIDES_FIELD);
    // v2 only: per-image guide strength. Everything else is the same panel, so this flag is
    // the whole difference. It is read from the node type, not from the document, because a
    // v1 node must not grow the control just because a v2 document was pasted into it.
    const perImageStrength = GUIDE_STRENGTH_NODES.has(String(node.type || "").trim());

    // Declared before the first readDoc() call: readDoc writes it, so a let below that
    // call would be in the temporal dead zone and the whole panel would fail to build.
    // Why an unreadable list is kept rather than replaced is explained above readDoc().
    let parseError = null;

    let doc = readDoc();
    const widget = documentWidget();
    if (!parseError && widget && !doc.guides.length && widget.value === DEFAULT_DOCUMENT) {
        // configure() restores saved widgets and the original size when loading a graph.
        doc.view_state.strip_open = true;
        widget.value = serializeDocument(doc);
        if (node.size) node.setSize?.([Math.max(420, node.size[0]), Math.max(NEW_NODE_H, node.size[1])]);
    }
    const editHistory = createGuideHistory(doc);
    let restoringHistory = false;
    let strengthExpanded = false;
    // mediaKey -> {duration, sampleRate, sampleCount, peaks} | {error}. Waveforms are
    // CPU work; one decode per file, not per render.
    const audioCache = new Map();
    // Bumped on every pool render so a slow decode cannot write into an old card.
    let generation = 0;

    function make(tag, className, text) {
        const element = document.createElement(tag);
        if (className) element.className = className;
        if (text !== undefined) element.textContent = text;
        return element;
    }

    function tool(glyph, label, extra = "") {
        const button = make("button", `ahr-icon-btn ${extra}`);
        button.type = "button";
        button.title = label;
        button.setAttribute("aria-label", label);
        const icon = make("i", `pi pi-${glyph}`);
        icon.setAttribute("aria-hidden", "true");
        button.append(icon);
        return button;
    }

    // ---------- the node body: a summary strip and one button ----------
    const container = document.createElement("div");
    container.className = "ahr ahg-node";

    const toolbar = document.createElement("div");
    toolbar.className = "ahr-header";

    const title = make("strong", "ahr-title");
    title.append(make("i", "pi pi-sliders-h"), make("span", "", "H3 Guide Timeline"));
    const actions = make("div", "ahr-actions");
    const openBtn = make("button", "ahr-btn", "Open editor");
    openBtn.type = "button";
    openBtn.title = "Open the Guide timeline editor";
    openBtn.setAttribute("aria-expanded", "false");
    const refreshBtn = tool("refresh", "Refresh reference info");
    const stripBtn = tool("eye", "Show node timeline");
    actions.append(openBtn, stripBtn, refreshBtn);
    toolbar.append(title, actions);
    const nodeFooter = make("div", "ahg-summary");
    const body = make("div", "ahr-body ahg-node-body");

    // ---------- the timeline inside the node ----------
    // addPanel hands this panel every pixel the user drags the node taller, so the
    // leftover space is ours to use rather than leave blank. This is the same renderer
    // as the editor's, on a second surface: fit to width, no zoom, but the markers,
    // clips and dragging are real, so a guide can be placed here too. It never writes
    // node.size; when the panel is too short for it, it hides itself instead.
    let nodeSurface = null;
    let stripOn = false;
    let stripFrame = 0;
    // What the strip is drawing right now, which is not always what the document asked for:
    // the panel owns its height, so stripLaneHeights may clamp the two lanes.

    const strip = make("div", "amiao-h3guide-strip amiao-h3guide-strip-off");
    const stripHead = make("div", "amiao-h3guide-strip-head");
    const density = make("div", "ahr-density");
    const densityButtons = [["large", tool("stop", "Large cards", "is-seg")], ["medium", tool("th-large", "Medium cards", "is-seg")]];
    for (const [value, button] of densityButtons) {
        button.onclick = () => {
            doc.view_state.strip_density = value;
            writeDoc({ dirty: false });
            fitStrip();
        };
        density.append(button);
    }
    const stripHint = make("span", "amiao-h3guide-strip-hint", "Make the node taller to show the timeline");
    const quickRelease = make("label", "ahg-quick-release");
    const quickValue = make("span", "ahg-quick-release-value", "Image constraint 100");
    const quickRange = make("input", "ahg-quick-release-range");
    Object.assign(quickRange, { type: "range", min: "0", max: "100", step: "0.1" });
    quickRange.setAttribute("aria-label", "Image constraint");
    quickRange.addEventListener("input", () => paintQuickRelease(releaseFromPosition(quickRange.value)));
    quickRange.addEventListener("change", () => commitRelease(quickRange.value));
    quickRelease.append(quickValue, quickRange);
    stripHead.append(density, stripHint);
    const stripBody = make("div", "amiao-h3guide-strip-body amiao-h3guide-strip-body-off");
    const stripRuler = make("div", "amiao-h3guide-ruler");
    const stripRulerRow = make("div", "amiao-h3guide-row amiao-h3guide-strip-row");
    stripRulerRow.append(make("span", "amiao-h3guide-lane-label", "Ruler"), stripRuler);
    const stripImageTrack = make("div", "amiao-h3guide-track");
    const stripImageRow = make("div", "amiao-h3guide-row amiao-h3guide-strip-row amiao-h3guide-strip-row-track amiao-h3guide-strip-row-image");
    stripImageRow.append(make("span", "amiao-h3guide-lane-label", "Images"), stripImageTrack);
    const stripAudioTrack = make("div", "amiao-h3guide-track amiao-h3guide-track-audio");
    const stripAudioRow = make("div", "amiao-h3guide-row amiao-h3guide-strip-row amiao-h3guide-strip-row-track");
    stripAudioRow.append(make("span", "amiao-h3guide-lane-label", "Audio"), stripAudioTrack);
    stripBody.append(stripRulerRow, stripImageRow, stripAudioRow);
    strip.append(stripHead, stripBody);
    nodeSurface = createSurface({
        ruler: stripRuler,
        trackImage: stripImageTrack,
        trackAudio: stripAudioTrack,
        fitWidth: true,
        // Only a starting value: renderSurface() re-plans the padding from the lane every time.
        padding: MARKER_SIDE_HARD_MAX / 2 + 4,
        tickGapPx: 64,
    });

    body.append(nodeFooter, strip);
    container.append(toolbar, body);
    addPanel(node, "h3guide_panel", container, NODE_PANEL_H);


    function afterWidgetWrite(dirty) {
        node.setDirtyCanvas?.(true, true);
        if (dirty) node.graph?.setChanged?.();
    }

    function readDoc() {
        try {
            parseError = null;
            return parseDocument(documentWidget()?.value);
        } catch (error) {
            parseError = String(error?.message || error);
            console.warn("[H3 Guide Timeline] the guide list is not readable:", error);
            return parseDocument("");
        }
    }

    function resetDocumentToEmpty() {
        const widget = documentWidget();
        if (!widget) return;
        widget.value = DEFAULT_DOCUMENT;
        widget.callback?.(widget.value);
        afterWidgetWrite(true);
        doc = readDoc();
        editHistory.reset(doc);
        syncHistoryButtons();
        renderSummary();
        if (root) renderAll();
    }

    // dirty=false is for view_state only (which card is selected, the zoom, the
    // scroll): those must not mark the workflow modified and must not re-encode.
    function writeDoc({ dirty = true } = {}) {
        const widget = documentWidget();
        if (!widget) return;
        if (parseError) {
            // Unreadable original text: keep it until the user chooses to replace it.
            console.warn("[H3 Guide Timeline] not writing the guide list while it is unreadable");
            return;
        }
        try {
            widget.value = serializeDocument(doc);
        } catch (error) {
            console.warn("[H3 Guide Timeline] could not serialize the guide list:", error);
            return;
        }
        if (dirty && !restoringHistory) editHistory.record(doc);
        syncHistoryButtons();
        syncReleaseControls();
        widget.callback?.(widget.value);
        afterWidgetWrite(dirty);
    }

    // ---------- how long the video is ----------
    // resolveTimelineRange in web/guide_state.js owns the order: a number typed in this
    // node's own duration box (seconds, because that is how a person plans a shot), then the
    // frame count from the last real run, then a guess read from the upstream generator's
    // length widget - that one really is frames, so it is read as-is. The alignment to 17n+5
    // is the native node's own (comfy_extras/nodes_minimax_h3.py: align_frame_count), so the
    // ruler the panel draws is the length the run will produce.
    function linkedNode(target, name) {
        const input = target?.inputs?.find(item => item.name === name);
        const links = target?.graph?.links;
        const link = input?.link != null ? (links?.get?.(input.link) ?? links?.[input.link]) : null;
        return link ? target.graph.getNodeById?.(link.origin_id) : null;
    }

    function generationSettings() {
        const direct = linkedNode(node, "length_seconds");
        if (isGenerationSettingsNode(direct?.type)) return direct;
        if (direct || ownSecondsRaw() > 0) return null;
        const generator = linkedNode(node, "latent");
        const settings = generator?.type === "AmiaomiaoH3_ReferenceToVideo" ? linkedNode(generator, "settings") : null;
        return isGenerationSettingsNode(settings?.type) ? settings : null;
    }

    function upstreamLength() {
        try {
            const source = linkedNode(node, "latent");
            if (!source) return null;
            const widget = source.widgets?.find((item) => item.name === "length");
            const raw = Number(widget?.value);
            if (!Number.isFinite(raw) || raw <= 0) return null;
            return { frames: alignFrameCount(raw), label: String(source.title || source.type || "upstream node") };
        } catch (error) {
            return null;
        }
    }

    // The seconds this node is told the video should be. A typed number is what the ruler is
    // drawn from even when an earlier run left a different frame count behind - that is the only
    // way the box is usable before anything has been run.
    //
    // A Float input also gets a socket, so the same value can be wired in instead of typed (a Float
    // primitive, or a duration computed elsewhere in the workflow). The widget is hidden and stays
    // at its old value when a link is connected, so reading only the widget would leave the ruler
    // empty for a wired duration - follow one link, the same way upstreamLength() does. If the
    // source cannot be read, return 0: no ruler is better than a made-up one.
    function ownSecondsRaw() {
        const source = linkedNode(node, "length_seconds");
        if (source) {
            const widget = source.widgets?.find((item) => Number(item.value) > 0);
            const wired = Number(widget?.value);
            return Number.isFinite(wired) && wired > 0 ? wired : 0;
        }
        const raw = Number(widgetFor("length_seconds")?.value);
        return Number.isFinite(raw) && raw > 0 ? raw : 0;
    }

    // frames 0 means "nothing to draw yet"; the panel says so instead of inventing a
    // ruler, because a made-up length is how a guide ends up out of range.
    function timelineRange() {
        const settings = generationSettings();
        const frames = settings?.h3GuideDurationFrames?.();
        return resolveTimelineRange({
            resolvedFrameCount: frames > 0 ? 0 : doc.resolved_frame_count,
            resolvedSource: doc.resolved_source,
            ownSeconds: settings ? 0 : ownSecondsRaw(),
            fps: doc.fps,
            upstream: settings ? { frames, label: "H3 generation settings" } : upstreamLength(),
        });
    }

    // ---------- media metadata, cached by file ----------
    function audioMetaFor(guide) {
        return audioCache.get(mediaKeyOf(guide)) || null;
    }

    function audioMetaById() {
        const map = {};
        for (const guide of doc.guides) {
            if (guide.kind !== AUDIO_KIND) continue;
            const meta = audioMetaFor(guide);
            // Only a confirmed sample rate and sample count can produce a real span. A file
            // whose duration is known but whose samples are not stays out, and the footer says
            // the overlap check is incomplete instead of pretending it passed.
            if (!meta || !meta.sampleRate || !meta.sampleCount) continue;
            map[guide.id] = { sample_rate: meta.sampleRate, sample_count: meta.sampleCount };
        }
        return map;
    }

    // A guide image is always one still frame here (_decode_image_frames returns
    // [1,H,W,3]), so the held length is guideFramesFor(1) = 1. Kept explicit rather
    // than implied so the check matches the node.
    function imageFramesById() {
        const map = {};
        for (const guide of doc.guides) {
            if (guide.kind === IMAGE_KIND) map[guide.id] = 1;
        }
        return map;
    }

    function currentSpans() {
        return audioSpans(doc.guides, audioMetaById());
    }

    function currentProblems() {
        const range = timelineRange();
        const counts = guideStatusCounts(doc.guides, perImageStrength);
        if (!range.frames && !counts.images && !counts.audios) return [];
        // v2: a 0.00 card is not part of the run, so its placement is not a problem either.
        const check = perImageStrength ? validateGuidesV2 : validateGuides;
        return check(doc.guides, range.frames, {
            spans: currentSpans(),
            imageFrames: imageFramesById(),
            fps: doc.fps,
        });
    }

    function guideById(id) {
        return doc.guides.find((guide) => guide.id === id) || null;
    }

    function selectedGuide() {
        return doc.view_state.selected_id ? guideById(doc.view_state.selected_id) : null;
    }

    function viewUrl(asset) {
        const path = `/view?filename=${encodeURIComponent(asset?.filename ?? "")}`
            + `&subfolder=${encodeURIComponent(asset?.subfolder || "")}`
            + `&type=${encodeURIComponent(asset?.type || "input")}`;
        if (typeof api.apiURL === "function") return api.apiURL(path);
        if (typeof api.getFileUrl === "function") return api.getFileUrl(path);
        return path;
    }

    // Evidence for a drag a human reports as broken. The panel does not log on its own: a probe
    // sets window.__h3guideDebug and the handlers report what they actually saw. That is the only
    // way to tell "the handler never ran" from "the handler ran and returned early", which is the
    // difference between two different fixes.
    function debugEvent(name, fields = {}) {
        const sink = typeof window === "undefined" ? null : window.__h3guideDebug;
        if (typeof sink !== "function") return;
        try {
            sink({ node: node.id, event: name, at: Date.now(), ...fields });
        } catch {
            // a probe must never break a drag
        }
    }

    function describeTarget(el) {
        if (!(el instanceof Element)) return null;
        return { tag: el.tagName, cls: String(el.className || "").slice(0, 80), id: el.id || null };
    }

    function describePoint(x, y) {
        try {
            return describeTarget(document.elementFromPoint(x, y));
        } catch {
            return null;
        }
    }

    // ---------- the floating editor ----------
    // It lives on document.body, never inside the node: a self-sizing panel is how the
    // "the node grew again" bug starts. Closing it stops the players and the observers
    // but never clears data, so reopening shows the same timeline.
    let root = null;
    let scope = null;          // listeners for the open editor only
    let els = null;            // editor DOM by role
    let cardEls = new Map();   // guide.id -> card element
    let observer = null;
    // One renderer, two surfaces. The editor's zoomed timeline and the node's
    // fit-to-width timeline can be on screen at the same time, and each needs its own
    // pixels-per-frame, scroll offset and lane items; sharing one scale between the two
    // is what would make them disagree about where a frame is.
    let editorSurface = null;
    let measureFrame = 0;
    // Set while a pool card is held: the preview lives on document.body, so removing the editor
    // would leave it on screen.
    let poolDragCleanup = null;
    const players = new Set();

    function openEditor() {
        if (root) return;
        doc = readDoc();
        buildEditor();
        renderAll();
        openBtn.setAttribute("aria-expanded", "true");
    }

    function closeEditor() {
        if (!root) return;
        clearTimeout(noteTimer);
        pendingReplaceId = null;
        for (const player of players) {
            player.onended = null;
            player.pause();
            player.src = "";
        }
        players.clear();
        detailPlayer = null;
        observer?.disconnect();
        observer = null;
        if (measureFrame) cancelAnimationFrame(measureFrame);
        measureFrame = 0;
        poolDragCleanup?.();
        endAllDragSessions();
        scope?.abort();
        scope = null;
        root.remove();
        root = null;
        els = null;
        editorSurface = null;
        cardEls.clear();
        openBtn.setAttribute("aria-expanded", "false");
        if (openBtn.isConnected) openBtn.focus({ preventScroll: true });
    }

    // Workbench controls reuse the original document and media pipeline.
    function syncHistoryButtons() {
        if (!els) return;
        els.undoBtn.disabled = !editHistory.canUndo || Boolean(parseError);
        els.redoBtn.disabled = !editHistory.canRedo || Boolean(parseError);
    }
    function restoreHistory(direction) {
        if (parseError) return;
        endAllDragSessions();
        const value = editHistory[direction]();
        if (!value) return;
        const existingIds = new Set(doc.guides.map(guide => guide.id));
        doc.guides = value.guides;
        if (value.keyframe_release) doc.keyframe_release = value.keyframe_release;
        else delete doc.keyframe_release;
        if (!guideById(doc.view_state.selected_id)) {
            const restored = doc.guides.find(guide => !existingIds.has(guide.id));
            doc.view_state.selected_id = restored?.id || doc.guides[0]?.id || null;
            if (restored) doc.view_state.active_tab = restored.kind;
        }
        restoringHistory = true;
        try { writeDoc(); } finally { restoringHistory = false; }
        renderAll();
    }
    function filterCards() {
        if (!els) return;
        const query = els.search.value.trim().toLocaleLowerCase();
        let found = 0;
        for (const [id, card] of cardEls) {
            const guide = guideById(id);
            const text = ((guide?.label || "") + " " + (guide?.asset?.filename || "")).toLocaleLowerCase();
            const hidden = !text.includes(query);
            card.classList.toggle("amiao-h3guide-filtered", hidden);
            if (!hidden) found++;
        }
        els.deck.querySelector(".amiao-h3guide-library-empty")?.remove();
        if (!found) els.deck.append(make("div", "amiao-h3guide-library-empty", query ? "No matching references" : "No references yet. Use the buttons above to import."));
        // A canvas measured while filtered has zero width; repaint after revealing it.
        for (const [id, card] of cardEls) {
            const guide = guideById(id);
            if (guide?.kind === AUDIO_KIND && !card.classList.contains("amiao-h3guide-filtered")) paintCardAudio(card, guide);
        }
    }
    function renderReferencePreview() {
        if (!els?.preview || !doc.view_state.editor_preview_open) return;
        const guide = selectedGuide();
        const key = guide ? guide.id + ":" + mediaKeyOf(guide) : "";
        els.previewName.textContent = guide?.label || "Nothing selected";
        if (els.preview.dataset.key === key && els.preview.childNodes.length) return;
        els.preview.dataset.key = key;
        els.preview.replaceChildren();
        if (!guide) {
            els.preview.append(make("div", "amiao-h3guide-preview-empty", "Nothing selected"));
        } else if (guide.kind === IMAGE_KIND) {
            const image = make("img", "amiao-h3guide-preview-image");
            image.alt = guide.label || guide.asset.filename;
            image.draggable = false;
            image.src = viewUrl(guide.asset);
            image.onerror = () => {
                if (image.isConnected) els.preview.replaceChildren(make("div", "amiao-h3guide-preview-empty", "The reference image cannot be previewed right now. Check the file or use Replace file."));
            };
            els.preview.appendChild(image);
        } else {
            const name = make("div", "amiao-h3guide-preview-empty");
            name.append(make("strong", null, "Reference audio"), make("p", null, guide.asset.filename));
            els.preview.appendChild(name);
        }
    }
    function paintQuickRelease(config) {
        quickValue.textContent = `Image constraint ${Number(referencePosition(config).toFixed(1))}`;
        quickRange.setAttribute("aria-valuetext", referenceDescription(config));
        quickRelease.title = referenceDescription(config);
    }
    function commitRelease(position) {
        if (parseError) return;
        doc.keyframe_release = releaseFromPosition(position, doc.keyframe_release);
        writeDoc();
    }
    function syncReleaseControls() {
        const config = doc.keyframe_release || { enabled: false, threshold: 0.9 };
        if (document.activeElement !== quickRange) {
            quickRange.value = String(referencePosition(config));
            paintQuickRelease(config);
        }
        quickRange.disabled = Boolean(parseError);
        if (!els) return;
        els.releaseEnabled.checked = config.enabled;
        els.releaseThreshold.disabled = !config.enabled;
        if (document.activeElement !== els.releaseThreshold) els.releaseThreshold.value = String(config.threshold);
        const slider = els.settings.querySelector(".amiao-h3guide-reference-range");
        if (slider) slider.disabled = Boolean(parseError);
        if (slider && document.activeElement !== slider) slider.value = String(referencePosition(config));
        const label = els.settings.querySelector(".amiao-h3guide-reference-value");
        if (label) label.textContent = referenceDescription(config);
        if (slider) slider.setAttribute("aria-valuetext", referenceDescription(config));
    }
    function buildReferenceControl() {
        const panel = make("section", "amiao-h3guide-reference-control");
        const title = make("div", "amiao-h3guide-reference-heading");
        title.append(make("strong", null, "Image reference constraint"), make("span", "amiao-h3guide-scope", "All timeline images"));
        const config = doc.keyframe_release || { enabled: false, threshold: 0.9 };
        const value = make("div", "amiao-h3guide-reference-value", referenceDescription(config));
        const slider = make("input", "amiao-h3guide-reference-range");
        Object.assign(slider, { type: "range", min: "0", max: "100", step: "0.1", value: String(referencePosition(config)) });
        slider.setAttribute("aria-label", "How long the image reference constraint lasts; affects all timeline images");
        slider.setAttribute("aria-valuetext", value.textContent);
        slider.addEventListener("input", () => {
            const next = releaseFromPosition(slider.value, config);
            value.textContent = referenceDescription(next);
            slider.setAttribute("aria-valuetext", value.textContent);
        });
        slider.addEventListener("change", () => commitRelease(slider.value));
        const ends = make("div", "amiao-h3guide-reference-ends");
        ends.append(make("span", null, "Earlier release"), make("span", null, "Keep throughout"));
        slider.title = "Relative constraint scale; early release requires connecting the H3 Guide keyframe stage control MODEL node";
        panel.append(title, value, slider, ends);
        return panel;
    }
    function buildEditor() {
        scope = new AbortController();
        const signal = scope.signal;
        root = make("div", "ahr amiao-h3guide-root amiao-h3guide-workbench");
        root.setAttribute("role", "dialog");
        root.setAttribute("aria-label", "Guide timeline editor");

        const head = make("div", "amiao-h3guide-bar ahr-header");
        const headSub = make("span", "amiao-h3guide-sub");
        const feedback = make("div", "ahr-toast");
        feedback.setAttribute("role", "status");
        const zoomOut = tool("minus", "Zoom out timeline");
        const zoomIn = tool("plus", "Zoom in timeline");
        const fitBtn = tool("arrows-h", "Fit full length");
        const closeBtn = tool("times", "Close editor");
        const undoBtn = tool("undo", "Undo");
        const redoBtn = tool("refresh", "Redo");
        undoBtn.onclick = () => restoreHistory("undo");
        redoBtn.onclick = () => restoreHistory("redo");
        const focusBtn = tool("window-maximize", "Focus timeline");
        focusBtn.onclick = () => {
            const focus = root.classList.toggle("amiao-h3guide-focus");
            focusBtn.setAttribute("aria-pressed", String(focus));
            focusBtn.title = focus ? "Show library" : "Focus timeline";
            focusBtn.setAttribute("aria-label", focusBtn.title);
            scheduleMeasure();
        };
        head.append(make("strong", "amiao-h3guide-editor-title", "H3 · Guide Timeline"),
            headSub, make("span", "amiao-h3guide-spacer"), undoBtn, redoBtn, focusBtn, closeBtn);
        const settings = make("section", "amiao-h3guide-settings");
        settings.append(buildReferenceControl());


        const releaseConfig = doc.keyframe_release || { enabled: false, threshold: 0.9 };
        const releaseLabel = make("label", "amiao-h3guide-setting-row");
        const releaseEnabled = make("input");
        releaseEnabled.type = "checkbox";
        releaseEnabled.checked = releaseConfig.enabled;
        const releaseThreshold = make("input");
        releaseThreshold.type = "number";
        releaseThreshold.min = "0";
        releaseThreshold.max = "1";
        releaseThreshold.step = "0.01";
        releaseThreshold.value = String(releaseConfig.threshold);
        releaseThreshold.disabled = !releaseConfig.enabled;
        releaseThreshold.style.width = "64px";
        releaseLabel.title = "Requires connecting the H3 Guide keyframe stage control MODEL node. Only the images of this timeline are released; audio and other references are kept. The threshold is a noise value, not a percentage of sampling steps; higher usually releases earlier, and 0 means normal sampling with no release.";
        releaseLabel.append(releaseEnabled, make("span", null, "Images apply early only"));
        const thresholdLabel = make("label", "amiao-h3guide-setting-threshold", "Exact release threshold · Sigma");
        thresholdLabel.append(releaseThreshold);
        const advancedRelease = make("details", "amiao-h3guide-advanced-strength");
        advancedRelease.append(make("summary", "", "Advanced release settings"), releaseLabel, thresholdLabel);
        settings.append(advancedRelease);
        const saveRelease = () => {
            if (parseError) { syncReleaseControls(); return; }
            const threshold = Number(releaseThreshold.value);
            if (!releaseThreshold.value.trim() || !Number.isFinite(threshold) || threshold < 0 || threshold > 1) {
                releaseThreshold.value = String(doc.keyframe_release?.threshold ?? 0.9);
                syncReleaseControls();
                showLiveNote("The release threshold must be between 0 and 1");
                return;
            }
            doc.keyframe_release = { enabled: releaseEnabled.checked, threshold };
            releaseThreshold.disabled = !releaseEnabled.checked;
            writeDoc();
            syncReleaseControls();
        };
        releaseEnabled.addEventListener("change", saveRelease, { signal });
        releaseThreshold.addEventListener("change", saveRelease, { signal });
        releaseLabel.addEventListener("pointerdown", event => event.stopPropagation(), { signal });
        releaseThreshold.addEventListener("keydown", event => event.stopPropagation(), { signal });

        const ruler = make("div", "amiao-h3guide-ruler");
        const trackImage = make("div", "amiao-h3guide-track");
        const trackAudio = make("div", "amiao-h3guide-track amiao-h3guide-track-audio");
        // The pan slider is a fourth row so it lines up with the lanes: same label column,
        // same width. It hides itself while the whole video fits.
        const panBar = make("div", "amiao-h3guide-pan");
        const panThumb = make("div", "amiao-h3guide-pan-thumb");
        panBar.appendChild(panThumb);

        // Each lane owns a header. The lane name is the tab that decides which cards the pool
        // below shows, adding material is a secondary button under it, and the height control
        // sits on the same line. They used to be one flat row of identical buttons above the
        // pool, which read as four unrelated actions - "Image cards" is not the same kind of
        // control as "＋ Add image".
        const laneHead = (title, addLabel, addTitle) => {
            const head = make("div", "amiao-h3guide-lane-head");
            const tab = make("button", "ahr-tab", title);
            tab.setAttribute("role", "tab");
            tab.title = "Switch the card pool to: " + title;
            const count = make("span", "ahr-tab-count");
            tab.append(count);
            const add = make("button", "ahr-add-tile is-wide", addLabel);
            add.title = addTitle;
            const px = make("span", "amiao-h3guide-lane-count amiao-h3guide-lane-px");
            const shrink = make("button", "amiao-h3guide-secondary", "− Height");
            shrink.title = "Make this track shorter; cards shrink with it";
            const grow = make("button", "amiao-h3guide-secondary", "＋ Height");
            grow.title = "Make this track taller; cards grow with it (portrait references are clearer)";
            head.append(make("span", "amiao-h3guide-spacer"), px, shrink, grow);
            return { head, tab, add, count, px, shrink, grow };
        };
        const imageLane = laneHead("Image cards", "＋ Add image", "Choose images to add to the card pool");
        const audioLane = laneHead("Audio cards", "＋ Add audio", "Choose audio files to add to the card pool");
        const tabImage = imageLane.tab;
        const tabAudio = audioLane.tab;
        const addImage = imageLane.add;
        const addAudio = audioLane.add;
        const imageResize = make("div", "amiao-h3guide-lane-resize");
        imageResize.title = "Drag up/down to resize the image track";
        const audioResize = make("div", "amiao-h3guide-lane-resize");
        audioResize.title = "Drag up/down to resize the audio track";

        const timeline = make("div", "amiao-h3guide-timeline");
        const laneRows = {};
        for (const [row, label, track, head, grip] of [
            ["ruler", "Ruler", ruler, null, null],
            ["image", "", trackImage, imageLane.head, imageResize],
            ["audio", "", trackAudio, audioLane.head, audioResize],
            ["pan", "Pan", panBar, null, null],
        ]) {
            if (head) timeline.appendChild(head);
            const line = make("div", "amiao-h3guide-row");
            if (row === "pan") line.classList.add("amiao-h3guide-pan-row");
            // The label column stays - it is what aligns the ruler, both lanes and the pan
            // slider - but the lane name now lives in the header, so it is not printed twice.
            line.append(make("span", "amiao-h3guide-lane-label", label), track);
            laneRows[row] = line;
            timeline.appendChild(line);
            if (grip) timeline.appendChild(grip);
        }


        const pool = make("div", "amiao-h3guide-pool");
        const poolBar = make("div", "amiao-h3guide-bar amiao-h3guide-pool-bar");
        const poolKind = make("span", "amiao-h3guide-sub");
        const poolCounts = make("span", "amiao-h3guide-sub");
        poolBar.append(make("strong", null, "Card pool"), poolKind, make("span", "amiao-h3guide-spacer"), poolCounts);
        // Compact library cards keep the original controls for event reuse; visible editing
        // is centralized in the inspector. Card zoom never changes node dimensions.
        createCardZoom({ container: pool, node, baseCardMin: 108, baseThumbH: 86 }).mount(poolBar);
        const deck = make("div", "amiao-h3lvm-deck");
        const imageInput = make("input", "amiao-h3guide-file-input");
        imageInput.type = "file";
        imageInput.accept = "image/*";
        imageInput.multiple = true;
        const audioInput = make("input", "amiao-h3guide-file-input");
        audioInput.type = "file";
        audioInput.accept = "audio/*";
        audioInput.multiple = true;
        const search = make("input", "amiao-h3guide-search");
        search.type = "search";
        search.placeholder = "Search references…";
        search.setAttribute("aria-label", "Search references");
        search.addEventListener("input", filterCards, { signal });
        const libraryTabs = make("div", "ahr-tabs");
        libraryTabs.setAttribute("role", "tablist");
        libraryTabs.append(tabImage, tabAudio);
        const imports = make("div", "amiao-h3guide-imports");
        imports.append(addImage, addAudio);
        imageLane.head.prepend(make("strong", null, "Image keyframes"));
        audioLane.head.prepend(make("strong", null, "Audio clips"));
        pool.append(libraryTabs, search, imports, poolBar, deck, poolCounts, imageInput, audioInput);

        const detail = make("div", "amiao-h3guide-detail");
        const foot = make("div", "amiao-h3guide-foot");

        els = {
            releaseEnabled, releaseThreshold, undoBtn, redoBtn, search, settings,
            head, headSub, feedback, timeline, ruler, trackImage, trackAudio, panBar, panThumb, pool, deck, poolKind, poolCounts,
            detail, foot, tabImage, tabAudio, countImage: imageLane.count, countAudio: audioLane.count,
            pxImage: imageLane.px, pxAudio: audioLane.px, imageInput, audioInput,
            // The row is the drop target for a card coming from the pool: the lane plus its
            // label column, and nothing else. The header above it and the grip below it are
            // siblings, so they are not part of the hit area.
            rowImage: laneRows.image, rowAudio: laneRows.audio,
        };
        editorSurface = createSurface({ ruler, trackImage, trackAudio });
        // The library, timeline and inspector share selection without changing node size.
        const body = make("div", "amiao-h3guide-workspace");
        const center = make("section", "amiao-h3guide-center");
        const previewHead = make("div", "amiao-h3guide-preview-head");
        const previewName = make("span", "amiao-h3guide-sub");
        previewHead.append(make("strong", null, "Reference preview"), make("span", "amiao-h3guide-spacer"), previewName);
        const preview = make("div", "amiao-h3guide-reference-preview");
        const timelineBar = make("div", "amiao-h3guide-timeline-tools");
        const previewBtn = tool("image", "Show reference preview");
        timelineBar.append(make("strong", null, "Timeline layout"), make("span", "amiao-h3guide-spacer"),
            zoomOut, zoomIn, fitBtn, previewBtn);
        const previewPanel = make("section", "ahg-preview");
        previewPanel.append(previewHead, preview);
        center.append(timelineBar, timeline, previewPanel);
        const syncPreview = () => {
            const visible = doc.view_state.editor_preview_open;
            previewPanel.hidden = !visible;
            previewBtn.setAttribute("aria-pressed", String(visible));
            previewBtn.title = visible ? "Hide reference preview" : "Show reference preview";
            previewBtn.setAttribute("aria-label", previewBtn.title);
            if (visible) renderReferencePreview();
            if (els) els.laneSpaceKey = "";
            scheduleMeasure();
        };
        previewBtn.onclick = () => {
            doc.view_state.editor_preview_open = !doc.view_state.editor_preview_open;
            writeDoc({ dirty: false });
            syncPreview();
        };
        const inspector = make("aside", "amiao-h3guide-inspector");
        const inspectorTabs = make("div", "amiao-h3guide-inspector-tabs ahr-tabs");
        const propertiesTab = make("button", "ahr-tab", "Selected item");
        const settingsTab = make("button", "ahr-tab", "Generation settings");
        inspectorTabs.append(propertiesTab, settingsTab);
        const setInspector = (showSettings) => {
            detail.classList.toggle("amiao-h3guide-hidden", showSettings);
            settings.classList.toggle("amiao-h3guide-hidden", !showSettings);
            propertiesTab.classList.toggle("active", !showSettings);
            settingsTab.classList.toggle("active", showSettings);
            propertiesTab.setAttribute("aria-selected", String(!showSettings));
            settingsTab.setAttribute("aria-selected", String(showSettings));
        };
        propertiesTab.onclick = () => setInspector(false);
        settingsTab.onclick = () => setInspector(true);
        settings.classList.add("amiao-h3guide-hidden");
        inspector.append(inspectorTabs, detail, settings);
        const sidePreferences = node._h3guideSidebarWidths ||= { left: 280, right: 320 };
        const syncSidebarWidths = () => {
            const widths = sidebarWidthsFor(body.clientWidth, sidePreferences);
            body.style.setProperty("--amiao-h3guide-library-width", `${widths.left}px`);
            body.style.setProperty("--amiao-h3guide-inspector-width", `${widths.right}px`);
            for (const [side, grip] of sidebarGrips) grip.setAttribute("aria-valuenow", String(widths[side]));
        };
        const sidebarGrips = [];
        for (const [side, panel, title, direction] of [["left", pool, "library width", 1], ["right", inspector, "inspector width", -1]]) {
            const grip = make("div", `amiao-h3guide-sidebar-resize amiao-h3guide-sidebar-${side}`);
            grip.tabIndex = 0;
            grip.setAttribute("role", "separator");
            grip.setAttribute("aria-orientation", "vertical");
            grip.setAttribute("aria-label", title);
            grip.setAttribute("aria-valuemin", side === "left" ? "200" : "250");
            grip.setAttribute("aria-valuemax", side === "left" ? "420" : "440");
            grip.title = `Drag left/right to adjust the ${title}; double-click to reset; arrow keys also work`;
            grip.addEventListener("pointerdown", event => {
                if (event.button !== 0 || body.clientWidth <= 810) return;
                event.preventDefault();
                event.stopPropagation();
                const startX = event.clientX;
                const startWidth = panel.getBoundingClientRect().width;
                const other = side === "left" ? "right" : "left";
                const otherPanel = side === "left" ? inspector : pool;
                sidePreferences[other] = otherPanel.getBoundingClientRect().width;
                const max = Math.min(side === "left" ? 420 : 440, body.clientWidth - 300 - sidePreferences[other]);
                grip.classList.add("dragging");
                beginDragSession(move => {
                    sidePreferences[side] = Math.max(side === "left" ? 200 : 250, Math.min(max, startWidth + direction * (move.clientX - startX)));
                    syncSidebarWidths();
                    scheduleMeasure();
                }, () => { grip.classList.remove("dragging"); scheduleMeasure(); }, event, grip);
            }, { signal });
            grip.addEventListener("keydown", event => {
                if (!["ArrowLeft", "ArrowRight", "Home"].includes(event.key)) return;
                event.preventDefault();
                const actual = panel.getBoundingClientRect().width;
                sidePreferences[side] = event.key === "Home" ? (side === "left" ? 280 : 320) : actual + direction * (event.key === "ArrowRight" ? 16 : -16);
                sidePreferences[side] = Math.max(side === "left" ? 200 : 250, Math.min(side === "left" ? 420 : 440, sidePreferences[side]));
                syncSidebarWidths(); scheduleMeasure();
            }, { signal });
            grip.addEventListener("dblclick", () => { sidePreferences[side] = side === "left" ? 280 : 320; syncSidebarWidths(); scheduleMeasure(); }, { signal });
            panel.appendChild(grip);
            sidebarGrips.push([side, grip]);
        }
        els.syncSidebarWidths = syncSidebarWidths;
        body.append(pool, center, inspector);
        Object.assign(els, { center, preview, previewName, propertiesTab, settingsTab, setInspector, syncPreview });
        root.append(head, body, foot, feedback);
        syncHistoryButtons();
        document.body.appendChild(root);
        syncSidebarWidths();
        setInspector(!selectedGuide());
        syncPreview();
        closeBtn.focus({ preventScroll: true });
        root.addEventListener("keydown", event => {
            if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
            event.stopPropagation();
            closeEditor();
        }, { signal });

        closeBtn.onclick = (event) => {
            event.stopPropagation();
            closeEditor();
        };
        zoomOut.onclick = (event) => {
            event.stopPropagation();
            setZoom(zoomStepAt(doc.view_state.zoom, -1));
        };
        zoomIn.onclick = (event) => {
            event.stopPropagation();
            setZoom(zoomStepAt(doc.view_state.zoom, 1));
        };
        fitBtn.onclick = (event) => {
            event.stopPropagation();
            setZoom(1);
        };
        tabImage.onclick = (event) => {
            event.stopPropagation();
            setTab(IMAGE_KIND);
        };
        tabAudio.onclick = (event) => {
            event.stopPropagation();
            setTab(AUDIO_KIND);
        };
        addImage.onclick = (event) => {
            event.stopPropagation();
            imageInput.click();
        };
        addAudio.onclick = (event) => {
            event.stopPropagation();
            audioInput.click();
        };
        // The two height steps and the grip under the lane are the same control; both are
        // view state, so neither marks the workflow dirty.
        const stepHeight = (kind, delta) => {
            if (!setLaneHeight(kind, stepLaneHeight(kind, laneHeights(doc.view_state)[kind], delta))) return;
            writeDoc({ dirty: false });
            renderTimeline();
        };
        imageLane.shrink.onclick = (event) => {
            event.stopPropagation();
            stepHeight(IMAGE_KIND, -1);
        };
        imageLane.grow.onclick = (event) => {
            event.stopPropagation();
            stepHeight(IMAGE_KIND, 1);
        };
        audioLane.shrink.onclick = (event) => {
            event.stopPropagation();
            stepHeight(AUDIO_KIND, -1);
        };
        audioLane.grow.onclick = (event) => {
            event.stopPropagation();
            stepHeight(AUDIO_KIND, 1);
        };
        attachLaneResize(imageResize, IMAGE_KIND, signal);
        attachLaneResize(audioResize, AUDIO_KIND, signal);
        applyLaneHeights();
        for (const [input, kind] of [[imageInput, IMAGE_KIND], [audioInput, AUDIO_KIND]]) {
            input.addEventListener("change", () => {
                const files = [...(input.files ?? [])];
                const replaceId = pendingReplaceId;
                pendingReplaceId = null;
                input.value = "";
                void importFiles(files, kind, replaceId);
            }, { signal });
            input.addEventListener("cancel", () => { pendingReplaceId = null; }, { signal });
        }

        dragTitleBar(signal);
        timelinePanning(signal);
        laneKeyboard(signal);
        poolFileDrop(signal);
        poolPointerDrag(signal);

        if (typeof ResizeObserver !== "undefined") {
            // The user resizes the editor with the CSS corner; the lanes follow the new
            // width instead of keeping the transform they were built with.
            observer = new ResizeObserver(() => { els?.syncSidebarWidths?.(); scheduleMeasure(); });
            observer.observe(root);
        }
    }

    // The editor has no title bar of its own beyond section A, so that bar doubles as
    // the handle. Moving it is view state only.
    function dragTitleBar(signal) {
        els.head.addEventListener("pointerdown", (event) => {
            if (event.target?.closest?.("button")) return;
            const startX = event.clientX;
            const startY = event.clientY;
            // The panel opens centred: left/top 50% plus translate(-50%, -50%). offsetLeft is
            // that 50% value, not the painted corner, so dropping the transform moves the
            // panel by half its own size - a small drag lands it off to the bottom right.
            // Read the painted rect and switch to left/top in one style batch: no jump, and
            // the pointer keeps holding the same point of the panel.
            const rect = root.getBoundingClientRect();
            const startLeft = rect.left;
            const startTop = rect.top;
            root.style.transform = "none";
            root.style.left = `${startLeft}px`;
            root.style.top = `${startTop}px`;
            try {
                els.head.setPointerCapture(event.pointerId);
            } catch (error) {
                // no pointer capture; a fast drag that leaves the bar still stops here
            }
            const onMove = (moveEvent) => {
                const left = startLeft + (moveEvent.clientX - startX);
                const top = startTop + (moveEvent.clientY - startY);
                root.style.left = `${Math.max(4, Math.min(window.innerWidth - rect.width - 4, left))}px`;
                root.style.top = `${Math.max(4, Math.min(window.innerHeight - rect.height - 4, top))}px`;
            };
            const onUp = (endEvent) => {
                try {
                    els.head.releasePointerCapture?.(endEvent.pointerId);
                } catch (error) {
                    // already released
                }
                els.head.removeEventListener("pointermove", onMove);
                els.head.removeEventListener("pointerup", onUp);
                els.head.removeEventListener("pointercancel", onUp);
            };
            els.head.addEventListener("pointermove", onMove);
            els.head.addEventListener("pointerup", onUp);
            els.head.addEventListener("pointercancel", onUp);
            event.preventDefault();
        }, { signal });
    }
    // ---------- one coordinate transform per surface ----------
    // Zoom 1 means the whole video fits; above that the content is wider than the
    // panel and the ruler plus both lanes scroll together. The node surface is always
    // zoom 1, so it never scrolls. Nothing else in this file converts frames to pixels.
    function createSurface({ ruler, trackImage, trackAudio, fitWidth = false, padding = TRACK_PADDING, tickGapPx = 90 }) {
        return {
            ruler,
            trackImage,
            trackAudio,
            fitWidth,
            padding,
            tickGapPx,
            scale: null,
            scroll: 0,
            marks: [],
            laneItems: [],
            playhead: null,
            playheadFrame: 0,
        };
    }

    // The lane height is the only thing that sizes a lane card, so the header steps and the
    // grip under the lane go through one function. Like the zoom and the scroll it is view
    // state: it never marks the workflow dirty.
    function applyLaneHeights() {
        if (!els) return;
        const heights = laneHeights(doc.view_state);
        doc.view_state.lane_heights = heights;
        const bonus = els.laneBonus || { image: 0, audio: 0 };
        const image = heights[IMAGE_KIND] + bonus.image;
        const audio = heights[AUDIO_KIND] + bonus.audio;
        els.trackImage.style.height = `${image}px`;
        els.trackAudio.style.height = `${audio}px`;
        els.pxImage.textContent = `Image track ${image}px`;
        els.pxAudio.textContent = `Audio track ${audio}px`;
    }

    function fitEditorLaneSpace() {
        if (!els?.center || !root) return;
        const key = `${els.center.clientWidth}:${els.center.clientHeight}`;
        if (els.laneSpaceKey === key) return;
        els.laneSpaceKey = key;
        // Refit only when the viewport changes. A grip keeps its measured bonus
        // during a gesture, so moving down by N pixels still moves its edge by N.
        els.laneBonus = { image: 0, audio: 0 };
        applyLaneHeights();
        const box = els.timeline;
        const style = getComputedStyle(box);
        let used = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
        for (const child of box.children) {
            if (!child.getClientRects().length) continue;
            const css = getComputedStyle(child);
            used += child.getBoundingClientRect().height + parseFloat(css.marginTop) + parseFloat(css.marginBottom);
        }
        els.laneBonus = laneSpaceBonus(box.clientHeight - used);
        applyLaneHeights();
    }

    // The node strip draws the same lanes with the same numbers, clamped to the height the
    // panel really has. Card sizing is deliberately absent: the two controls are independent
    // in both directions. Returns false when the tracks do not fit; their header stays visible.
    function applyStripHeights() {
        const chrome = strip.offsetHeight - strip.clientHeight + 36;
        const plan = stripLayout(doc.view_state.strip_open, strip.clientHeight - stripHead.offsetHeight - chrome,
            laneHeights(doc.view_state));
        const custom = !doc.view_state.strip_density && hasStripMarkerSide(doc.view_state);
        strip.classList.toggle("amiao-h3guide-strip-custom-card", custom);
        if (!plan) return false;
        stripImageTrack.style.height = `${plan.image}px`;
        stripAudioTrack.style.height = `${plan.audio}px`;
        return true;
    }

    // Returns false when nothing changed, so the caller can skip a re-render.
    function setLaneHeight(kind, value) {
        const heights = laneHeights(doc.view_state);
        const next = clampLaneHeight(kind, value);
        if (next === heights[kind]) return false;
        heights[kind] = next;
        doc.view_state.lane_heights = heights;
        // Either place can change the number, so both views follow it - the editor when it is
        // open, the node strip whenever it is drawn.
        applyLaneHeights();
        applyStripHeights();
    // The editor cards follow their lane; an independent node card does not.
        // While a grip is held that is the cheap part only; the full render waits for release.
        syncMarkerSide(editorSurface);
        syncMarkerSide(nodeSurface);
        return true;
    }

    function markerPlanFor(surface, placedCount) {
        const laneHeight = surface.trackImage.clientHeight;
        if (surface.fitWidth) {
            const custom = !doc.view_state.strip_density && hasStripMarkerSide(doc.view_state);
            const budget = custom ? 0 : stripMarkerPlan({
                laneWidth: surface.trackImage.clientWidth,
                count: placedCount,
                max: doc.view_state.strip_density === "medium" ? 56 : 128,
            }).markerWidth;
            return stripCardPlan({
                laneHeight,
                widthBudget: budget,
                markerSide: custom ? stripMarkerSide(doc.view_state) : null,
            });
        }
        const max = Math.min(MARKER_SIDE_HARD_MAX, laneHeight - MARKER_INSET * 2);
        return squareMarkerPlan({ laneHeight, widthBudget: 0, max });
    }

    function syncMarkerSide(surface) {
        if (!surface?.trackImage) return;
        const plan = markerPlanFor(surface, surface.laneItems?.length || 0);
        surface.padding = plan.padding;
        surface.trackImage.style.setProperty("--amiao-h3guide-marker-side", `${plan.side}px`);
    }

    // Dragging the grip under a lane is the direct way to make a 9:16 frame readable. The
    // document is written once, on release, for the same reason a card drag is: one gesture
    // is one history step.
    function attachLaneResize(grip, kind, signal) {
        grip.addEventListener("pointerdown", (event) => {
            if (event.button) return;
            event.preventDefault();
            // Lock the preview only during explicit lane sizing, so its flexible
            // initial layout fills the workspace without pushing the ruler backwards.
            if (els.preview) els.preview.style.flex = `0 0 ${els.preview.getBoundingClientRect().height}px`;
            const startHeight = laneHeights(doc.view_state)[kind];
            const startY = event.clientY;
            const pointerId = event.pointerId;
            grip.classList.add("dragging");
            beginDragSession((moveEvent) => {
                if (pointerId !== undefined && moveEvent.pointerId !== pointerId) return;
                setLaneHeight(kind, startHeight + (moveEvent.clientY - startY));
            }, () => {
                grip.classList.remove("dragging");
                writeDoc({ dirty: false });
                renderTimeline();
            }, event, grip);
        }, { signal });
    }

    function measureSurface(surface) {
        const range = timelineRange();
        surface.scale = createScale({
            frameCount: range.frames || 1,
            width: surface.trackImage.clientWidth || 0,
            zoom: surface.fitWidth ? 1 : doc.view_state.zoom,
            padding: surface.padding,
        });
        if (surface.fitWidth) {
            surface.scroll = 0;
            return;
        }
        // A zoom change asks for one frame to stay in the middle of the view. That only
        // means anything against the new transform, so it is applied here and dropped.
        if (surface.pendingCenter !== null && surface.pendingCenter !== undefined) {
            surface.scroll = scrollToFrame(surface.scale, surface.pendingCenter);
            surface.pendingCenter = null;
        } else {
            surface.scroll = clampScroll(doc.view_state.scroll, surface.scale.scrollMax);
        }
        doc.view_state.scroll = surface.scroll;
    }

    function setZoom(value) {
        const surface = editorSurface;
        if (surface?.scale && surface.scale.scrollMax > 0) {
            // Whatever is in the middle of the view stays there instead of jumping back
            // to the start of the video.
            surface.pendingCenter = surface.scale.pxToFrame(surface.scroll + surface.scale.viewWidth / 2, { clamp: false });
        }
        doc.view_state.zoom = Math.max(1, Number(value) || 1);
        writeDoc({ dirty: false });
        renderTimeline();
    }

    // One place changes the editor's scroll offset, whatever asked for it - the slider, the
    // wheel, dragging empty lane space or dragging a card. It is view state: it never marks
    // the workflow dirty, and the ruler and both lanes always move together.
    function setScroll(value) {
        const surface = editorSurface;
        if (!surface?.scale) return;
        surface.scroll = clampScroll(value, surface.scale.scrollMax);
        doc.view_state.scroll = surface.scroll;
        applyAllScrolls();
    }

    // The slider under the lanes is the explicit way to reach the rest of the video.
    // Stretching the panel or scrolling the page cannot do it: a lane is one row that fills
    // the panel and clips what does not fit, which is the "I can never see the rest" bug.
    function renderPanBar() {
        if (!els?.panBar) return;
        const surface = editorSurface;
        const view = panWindow(surface?.scale, surface?.scroll || 0);
        els.panBar.classList.toggle("amiao-h3guide-pan-off", !view.scrollable);
        if (els.headSub) {
            const zoom = Math.round((surface?.scale?.zoom || 1) * 100);
            els.headSub.textContent = view.scrollable
                ? `Timeline ${zoom}% · drag the slider below, scroll, or drag empty track space to see the rest`
                : "Timeline 100% · fully visible";
        }
        if (!view.scrollable) return;
        const barWidth = els.panBar.clientWidth || 0;
        if (!barWidth) return;
        const width = Math.max(PAN_THUMB_MIN_PX, Math.min(barWidth, view.widthFraction * barWidth));
        const left = Math.max(0, Math.min(barWidth - width, view.leftFraction * barWidth));
        els.panThumb.style.left = `${left}px`;
        els.panThumb.style.width = `${width}px`;
    }

    // Three gestures move the view: the slider, the wheel over a lane, and dragging the
    // empty space of a lane. Cards keep their own drag (attachLaneDrag), so anything that
    // is a card is left alone here.
    function timelinePanning(signal) {
        const surface = editorSurface;
        // The view offset is part of the saved document, so every gesture that moves it has to
        // write it back. A wheel is a burst of events, so the write waits for the burst to stop;
        // the slider and the lane drag write when their pointer is released.
        let settleWrite = 0;
        const settleViewWrite = () => {
            clearTimeout(settleWrite);
            settleWrite = setTimeout(() => { settleWrite = 0; writeDoc({ dirty: false }); }, 260);
        };
        signal.addEventListener("abort", () => {
            if (settleWrite) clearTimeout(settleWrite);
            settleWrite = 0;
        });
        for (const el of [els.ruler, els.trackImage, els.trackAudio]) {
            el.addEventListener("wheel", (event) => {
                if (!surface.scale || surface.scale.scrollMax <= 0) return;
                const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
                if (!delta) return;
                event.preventDefault();
                setScroll(panBy(surface.scale, surface.scroll, delta));
                settleViewWrite();
            }, { signal, passive: false });

            el.addEventListener("pointerdown", (event) => {
                if (event.button || !surface.scale || surface.scale.scrollMax <= 0) return;
                if (event.target?.closest?.(".amiao-h3guide-marker, .amiao-h3guide-clip, .amiao-h3guide-playhead")) return;
                const startX = event.clientX;
                const startScroll = surface.scroll;
                const pointerId = event.pointerId;
                let moved = false;
                el.classList.add("amiao-h3guide-panning");
                beginDragSession((moveEvent) => {
                    if (pointerId !== undefined && moveEvent.pointerId !== pointerId) return;
                    const dx = moveEvent.clientX - startX;
                    if (!dx) return;
                    moved = true;
                    // The content follows the pointer, so the view moves the other way.
                    setScroll(panBy(surface.scale, startScroll, -dx));
                }, () => {
                    el.classList.remove("amiao-h3guide-panning");
                    if (moved) writeDoc({ dirty: false });
                });
                event.preventDefault();
            }, { signal });
        }

        els.panThumb.addEventListener("pointerdown", (event) => {
            if (event.button || !surface.scale || surface.scale.scrollMax <= 0) return;
            const rect = els.panBar.getBoundingClientRect();
            const pointerId = event.pointerId;
            els.panThumb.classList.add("dragging");
            beginDragSession((moveEvent) => {
                if (pointerId !== undefined && moveEvent.pointerId !== pointerId) return;
                const fraction = (moveEvent.clientX - rect.left) / Math.max(1, rect.width);
                setScroll(scrollForPanThumb(surface.scale, fraction));
            }, () => {
                els.panThumb.classList.remove("dragging");
                writeDoc({ dirty: false });
            });
            event.preventDefault();
            event.stopPropagation();
        }, { signal });
    }

    function setTab(kind) {
        if (!KINDS.includes(kind) || doc.view_state.active_tab === kind) return;
        doc.view_state.active_tab = kind;
        writeDoc({ dirty: false });
        renderPool();
    }

    function scheduleMeasure() {
        if (measureFrame || !root) return;
        measureFrame = requestAnimationFrame(() => {
            measureFrame = 0;
            renderTimeline();
        });
    }

    function applyScroll(surface) {
        if (!surface || !surface.scale) return;
        // One transform for everything on the lanes: the ruler ticks, the gridlines, the
        // markers, the audio clips, the anchor ticks and the locator line. A marker may carry an
        // offsetPx because declutterMarkers moved it aside; its anchor tick never does, so the
        // true frame stays readable even when the card itself had to shift.
        const at = (frame, offset = 0) => `${surface.scale.markerPx(frame) - surface.scroll + (Number(offset) || 0)}px`;
        for (const item of surface.marks) item.el.style.left = at(item.frame, item.offsetPx);
        for (const item of surface.laneItems) {
            item.el.style.left = at(item.frame, item.offsetPx);
            if (item.link) {
                const delta = Number(item.offsetPx) || 0;
                item.link.style.left = delta >= 0 ? at(item.frame) : at(item.frame, delta);
                item.link.style.width = `${Math.abs(delta)}px`;
            }
            // Only an audio clip spans frames. An image marker is one frame wide and its
            // size is the measured square in CSS; setting a width here used to squash it
            // to pxPerFrame, which is how the cards became unreadable at fit-to-width.
            if (item.isAudio && item.widthFrames) {
                item.el.style.width = `${Math.max(0, item.widthFrames * surface.scale.pxPerFrame)}px`;
            }
        }
        for (const line of surface.playhead || []) line.style.left = at(surface.playheadFrame);
    }

    // Both copies of the timeline move together, each with its own transform.
    // Both copies of the timeline move together, each with its own transform. The pan
    // slider shows the same offset, so it stays honest during a card drag too.
    function applyAllScrolls() {
        if (root) applyScroll(editorSurface);
        if (stripOn) applyScroll(nodeSurface);
        renderPanBar();
    }

    // Which cards a validation message names. The messages start with the card label,
    // and the footer turns each one into a button that selects that card.
    function problemsForGuide(problems, guide) {
        const label = guide.label;
        return label ? problems.filter(text => text.startsWith(label + " ") || text.includes(" and " + label + " ")) : [];
    }

    function placedGuides() {
        return doc.guides.filter((guide) => guide.frame_index !== null && guide.frame_index !== undefined);
    }

    function paintLocation(surface) {
        for (const line of surface.playhead || []) line.remove();
        const guide = selectedGuide();
        surface.playhead = null;
        if (!guide || !isPlaced(guide) || !surface.scale) return;
        surface.playheadFrame = Math.trunc(Number(guide.frame_index));
        surface.playhead = [surface.ruler, surface.trackImage, surface.trackAudio].map((track, index) => {
            const line = make("div", "amiao-h3guide-playhead" + (index ? "" : " cap"));
            if (!index) line.dataset.frame = `${surface.playheadFrame} f`;
            track.append(line);
            return line;
        });
    }

    function renderTimeline() {
        if (!root) return;
        fitEditorLaneSpace();
        renderSurface(editorSurface);
        renderPanBar();
    }

    // One renderer for both copies of the timeline. The node surface fits the whole video
    // to its own width and can have an independently sized image marker; the thumbnails,
    // labels and waveforms are the same DOM as in the editor.
    function renderSurface(surface) {
        if (!surface) return;
        const range = timelineRange();
        const placed = placedGuides();
        for (const track of [surface.ruler, surface.trackImage, surface.trackAudio]) track.replaceChildren();
        surface.laneItems = [];
        surface.marks = [];
        surface.playhead = null;

        if (!range.frames) {
            surface.scale = null;
            surface.ruler.append(make("span", "amiao-h3guide-lane-hint", "Duration unknown"));
            surface.trackImage.append(make("span", "amiao-h3guide-lane-hint", "No keyframes to show"));
            surface.trackAudio.append(make("span", "amiao-h3guide-lane-hint", "No clips to show"));
            return;
        }

        const plan = markerPlanFor(surface, placed.length);
        surface.padding = plan.padding;
        surface.trackImage.style.setProperty("--amiao-h3guide-marker-side", `${plan.side}px`);
        measureSurface(surface);

        const { ticks } = tickMarks(surface.scale, doc.fps, { minGapPx: surface.tickGapPx });
        for (const tick of ticks) {
            const mark = make("div", "amiao-h3guide-tick");
            mark.title = `Frame ${tick.frame}`;
            mark.append(make("span", null, tick.label));
            surface.ruler.appendChild(mark);
            surface.marks.push({ el: mark, frame: tick.frame });
            for (const track of [surface.trackImage, surface.trackAudio]) {
                const grid = make("div", "amiao-h3guide-gridline");
                track.appendChild(grid);
                surface.marks.push({ el: grid, frame: tick.frame });
            }
        }

        const spans = currentSpans();
        const problems = currentProblems();
        if (!placed.some(guide => guide.kind === IMAGE_KIND)) surface.trackImage.append(make("span", "amiao-h3guide-lane-hint", "No image keyframes"));
        if (!placed.some(guide => guide.kind === AUDIO_KIND)) surface.trackAudio.append(make("span", "amiao-h3guide-lane-hint", "No audio clips"));

        // Dense markers are spread apart in display space only. declutterMarkers never touches
        // frame_index, and every square keeps an anchor tick at its true frame plus a connector
        // to the shifted card, so the time is always readable. groupSize > 1 gets a badge: that
        // is the honest answer to "I cannot pick the card that is hidden behind another one",
        // and it beats raising z-index on hover, which hides the same problem.
        const laidOut = new Map();
        for (const item of declutterMarkers({
            anchors: placed.filter((guide) => guide.kind === IMAGE_KIND)
                .map((guide) => ({ id: guide.id, px: surface.scale.markerPx(Math.trunc(Number(guide.frame_index))) })),
            size: plan.side,
            laneWidth: surface.scale.contentWidth,
            minGap: 6,
        })) {
            laidOut.set(item.id, item);
        }

        for (const guide of placed) {
            const frame = Math.trunc(Number(guide.frame_index));
            const classes = [guide.kind === AUDIO_KIND ? "amiao-h3guide-clip" : "amiao-h3guide-marker"];
            if (guide.id === doc.view_state.selected_id) classes.push("selected");
            const problem = problemsForGuide(problems, guide).join(" · ");
            if (problem) classes.push("invalid");
            const el = make("div", classes.join(" "));
            el.dataset.guideId = guide.id;
            const status = guide.enabled === false ? "Disabled" : (perImageStrength && isMutedImage(guide) ? "Strength 0" : "");
            if (status) el.classList.add("ahg-inactive");
            if (problem || status) {
                const marker = make("span", "ahg-lane-status", problem ? "!" : status);
                marker.title = problem || status;
                el.append(marker);
            }

            let widthFrames = 1;
            let offsetPx = 0;
            let link = null;
            if (guide.kind === IMAGE_KIND) {
                const laid = laidOut.get(guide.id);
                offsetPx = Number(laid?.offset) || 0;
                const tick = make("div", "amiao-h3guide-anchor-tick");
                surface.trackImage.appendChild(tick);
                surface.marks.push({ el: tick, frame });
                if (offsetPx) {
                    link = make("div", "amiao-h3guide-anchor-link");
                    surface.trackImage.appendChild(link);
                }
                const img = make("img", "amiao-h3guide-marker-thumb");
                img.src = imageThumbnailUrl(api, guide.asset);
                img.alt = guide.label || "";
                img.draggable = false;
                el.append(img, make("span", "amiao-h3guide-marker-cap",
                    surface.fitWidth && doc.view_state.strip_density === "medium" ? `${frame} f` : `${guide.label} · ${frame} f`));
                el.title = [guide.label, `Frame ${frame}`, problem, status].filter(Boolean).join(" · ");
                if (perImageStrength) el.appendChild(makeStrengthBadge(guide, true));
                if (laid?.groupSize > 1) el.append(make("span", "amiao-h3guide-group", `×${laid.groupSize}`));
                widthFrames = 1;
            } else {
                widthFrames = Number(spans[guide.id]) || 0;
                const audio = audioStatus(audioMetaFor(guide));
                const start = formatSeconds(frameToSeconds(frame, doc.fps), 2);
                const end = formatSeconds(frameToSeconds(frame + widthFrames, doc.fps), 2);
                const timing = widthFrames ? `${start}–${end}s` : `${start}s`;
                el.append(make("span", "amiao-h3guide-clip-cap", guide.label),
                    make("span", "amiao-h3guide-clip-cap ahg-clip-time", timing));
                el.title = [guide.label, guide.asset.filename, timing, problem, status, audio.label].filter(Boolean).join(" · ");
                const wave = make("canvas", "amiao-h3guide-clip-wave");
                el.appendChild(wave);
                if (!audio.waveform) {
                    // drawn once the element is in the DOM, where it has a size
                    el.classList.add("amiao-h3guide-wave-none");
                    el.append(make("span", "amiao-h3guide-wave-note", audio.label));
                }
            }

            el.addEventListener("pointerdown", () => select(guide.id));
            attachLaneDrag(surface, el, guide, widthFrames);
            (guide.kind === AUDIO_KIND ? surface.trackAudio : surface.trackImage).appendChild(el);
            surface.laneItems.push({
                guide, el, frame, widthFrames, offsetPx, link,
                isAudio: guide.kind === AUDIO_KIND,
                wave: el.querySelector(".amiao-h3guide-clip-wave"),
            });
        }
        paintLocation(surface);
        applyScroll(surface);
        for (const item of surface.laneItems) {
            if (!item.wave) continue;
            const meta = audioMetaFor(item.guide);
            const trim = trimWindow(item.guide, metaSource(meta));
            paintWave(item.wave, meta, { first: trim.startSeconds, last: trim.endSeconds, total: meta?.duration || 0 });
        }
    }

    // One place owns "a pointer gesture is in progress". Dragging a card on a lane, dragging
    // empty lane space and dragging the pan thumb all register here, and the session is gone
    // the moment the gesture ends. Closing the editor or deleting the node ends every open
    // session: scope.abort() only removes listeners that were given the signal, and these live
    // on window on purpose - a lane has overflow:hidden, so an element-level listener stops
    // firing the moment the pointer leaves it, which is what "the card does not follow the
    // mouse" looked like.
    const dragSessions = new Set();

    function beginDragSession(onMove, onEnd, startEvent = null, captureTarget = null) {
        const session = { pointerId: startEvent?.pointerId, captureTarget };
        const matches = event => session.pointerId == null || event.pointerId === session.pointerId;
        const finish = (event, cancelled) => {
            if (!dragSessions.has(session)) return;
            endDragSession(session);
            onEnd?.(event, cancelled);
        };
        session.move = event => {
            if (!matches(event)) return;
            // A release outside the browser may not deliver pointerup. Do not resume
            // the stale gesture when the pointer returns with no button pressed.
            if (event.buttons === 0) { finish(event, true); return; }
            onMove(event);
        };
        session.up = event => { if (matches(event)) finish(event, false); };
        session.cancel = () => finish(null, true);
        window.addEventListener("pointermove", session.move);
        window.addEventListener("pointerup", session.up);
        window.addEventListener("pointercancel", session.cancel);
        window.addEventListener("blur", session.cancel);
        dragSessions.add(session);
        if (captureTarget && session.pointerId != null) {
            captureTarget.addEventListener("lostpointercapture", session.cancel);
            try { captureTarget.setPointerCapture(session.pointerId); } catch { /* detached host */ }
        }
        return session;
    }

    function endDragSession(session) {
        if (!dragSessions.has(session)) return;
        dragSessions.delete(session);
        window.removeEventListener("pointermove", session.move);
        window.removeEventListener("pointerup", session.up);
        window.removeEventListener("pointercancel", session.cancel);
        window.removeEventListener("blur", session.cancel);
        if (session.captureTarget) {
            session.captureTarget.removeEventListener("lostpointercapture", session.cancel);
            try { session.captureTarget.releasePointerCapture(session.pointerId); } catch { /* already released */ }
        }
    }

    function endAllDragSessions() {
        for (const session of Array.from(dragSessions)) session.cancel();
    }

    // Dragging a marker or a clip moves that element, its card's two time fields and the
    // detail fields on every pointermove; the document is written once, on release, so one
    // drag is one history step. Dragging is clamped inside the video; typing an out-of-range
    // number is allowed and reported instead - silently moving a guide is what the plan forbids.
    // The guide is re-found by id on every move: writing into a stale object is how a drag
    // can "undo itself" after the list was rebuilt underneath it.
    function attachLaneDrag(surface, el, guide, widthFrames) {
        el.addEventListener("pointerdown", (event) => {
            if (event.button || !surface.scale) return;
            const range = timelineRange();
            if (!range.frames) return;
            const guideId = guide.id;
            const track = guide.kind === AUDIO_KIND ? surface.trackAudio : surface.trackImage;
            const pointerX = clientX => localPointerX(clientX, track.getBoundingClientRect(), track.offsetWidth, track.clientLeft);
            const grabbed = surface.scale.pxToFrame(pointerX(event.clientX) + surface.scroll, { clamp: false });
            const offset = grabbed - Math.trunc(Number(guide.frame_index) || 0);
            const laneFrame = clientX => frameFromLanePointer({
                scale: surface.scale, scroll: surface.scroll, clientX: pointerX(clientX), trackLeft: 0,
                offset, widthFrames, frameCount: range.frames,
            });
            const pointerId = event.pointerId;
            let moved = false;
            let panned = false;
            el.classList.add("dragging");
            // Preserve its resting declutter offset so the grabbed point does not jump.
            beginDragSession((moveEvent) => {
                if (pointerId !== undefined && moveEvent.pointerId !== pointerId) return;
                const live = guideById(guideId);
                if (!live) return;
                // Only the zoomed surface runs out of room: the node surface shows the whole
                // video, so there is nothing there to pan.
                const localX = pointerX(moveEvent.clientX);
                if (!surface.fitWidth) {
                    const wanted = scrollForPointerPan(surface.scale, surface.scroll, localX, track.clientWidth, SCROLL_EDGE);
                    if (wanted !== null && wanted !== surface.scroll) {
                        surface.scroll = wanted;
                        doc.view_state.scroll = surface.scroll;
                        panned = true;
                    }
                }
                // The card stays pointerX minus the grab offset on screen whatever the scroll is,
                // so an edge pan moves the view without moving the card away from the cursor.
                const frame = laneFrame(moveEvent.clientX);
                if (frame !== live.frame_index) {
                    live.frame_index = frame;
                    for (const item of surface.laneItems) {
                        if (item.guide.id === guideId) item.frame = frame;
                    }
                    moved = true;
                    syncCardTime(live);
                    syncDetail(live);
                    showLiveNote(`${live.label} -> frame ${frame} (${formatSeconds(frameToSeconds(frame, doc.fps))} s)`);
                }
                const visualFrame = Math.max(0, Math.min(range.frames - Math.max(1, widthFrames),
                    surface.scale.pxToFrame(localX + surface.scroll, { clamp: false }) - offset));
                for (const item of surface.laneItems) if (item.guide.id === guideId) item.frame = visualFrame;
                applyAllScrolls();
            }, () => {
                el.classList.remove("dragging");
                if (moved && guideById(guideId)) writeDoc({ dirty: true });
                // A drag that only panned the view (a card held against an edge) still has to
                // keep that view after a reload.
                else if (panned) writeDoc({ dirty: false });
                renderAll();
            });
            event.preventDefault();
        });
    }

    // Left/Right moves the selected card by one frame, Shift by one second. Inside an
    // input the keys belong to the input.
    function laneKeyboard(signal) {
        root.addEventListener("keydown", (event) => {
            if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
            if (["INPUT", "TEXTAREA", "SELECT"].includes(event.target?.tagName)) return;
            const guide = selectedGuide();
            if (!guide || guide.frame_index === null || guide.frame_index === undefined) return;
            const range = timelineRange();
            if (!range.frames) return;
            const spans = currentSpans();
            const widthFrames = guide.kind === AUDIO_KIND
                ? Math.ceil(Number(spans[guide.id]) || 0)
                : 1;
            const maxFrame = Math.max(0, range.frames - Math.max(1, widthFrames));
            const step = (event.shiftKey ? Math.max(1, Math.trunc(doc.fps)) : 1)
                * (event.key === "ArrowLeft" ? -1 : 1);
            const frame = Math.max(0, Math.min(maxFrame, Math.trunc(Number(guide.frame_index)) + step));
            if (frame === guide.frame_index) return;
            event.preventDefault();
            guide.frame_index = frame;
            writeDoc({ dirty: true });
            renderAll();
        }, { signal });
    }
    // ---------- the card pool ----------
    // One grid per tab, in list order, exactly like the picker and the reference
    // loaders: same grid, same 100%-400% card zoom, same drag-to-reorder. A card that
    // is not on the timeline yet keeps its place in the list and is marked Unplaced
    // instead of being moved into a separate area, which would make the drag order and
    // the list order disagree.
    function activeTab() {
        return [IMAGE_KIND, AUDIO_KIND].includes(doc.view_state.active_tab) ? doc.view_state.active_tab : IMAGE_KIND;
    }

    function visibleGuides() {
        const kind = activeTab();
        return doc.guides.filter((guide) => guide.kind === kind);
    }

    function isPlaced(guide) {
        return guide.frame_index !== null && guide.frame_index !== undefined;
    }

    // v2 only: the strength belongs to the card, so it is shown on the card and edited in
    // the detail area - both from the same guide.strength. A v2 card always shows its
    // value, including 1.00, because "this card has no strength set" and "this card is at
    // the native 1.00" must not look like two different things. A 0.00 card also says not added:
    // the card is still on the timeline, and the node still will not encode it - both facts
    // have to be readable at the same time.
    function paintStrengthBadge(badge, guide, compact = false) {
        const strength = strengthOf(guide);
        const off = strength <= STRENGTH_OFF;
        badge.textContent = compact
            ? strength.toFixed(2)
            : (off ? "Strength 0.00 · not added" : `Strength ${strength.toFixed(2)}`);
        badge.title = off
            ? "Guide strength 0.00: the card and its position are kept, but this image is not decoded or added to conditioning in this run"
            : `Guide strength ${strength.toFixed(2)}: select the card to edit it in the details area; 1.00 is the native behavior`;
        badge.classList.toggle("amiao-h3guide-strength-native", strength >= STRENGTH_MAX);
        badge.classList.toggle("amiao-h3guide-strength-off", off);
    }

    function makeStrengthBadge(guide, compact = false) {
        const badge = make("div", `amiao-h3guide-strength${compact ? " amiao-h3guide-strength-compact" : ""}`);
        paintStrengthBadge(badge, guide, compact);
        return badge;
    }

    function syncStrengthBadge(card, guide) {
        const wrap = card.querySelector(".amiao-h3lvm-thumb-wrap");
        if (!wrap) return;
        const old = wrap.querySelector(".amiao-h3guide-strength");
        if (!perImageStrength || guide.kind !== IMAGE_KIND) {
            old?.remove();
            return;
        }
        if (old) {
            paintStrengthBadge(old, guide);
            return;
        }
        wrap.appendChild(makeStrengthBadge(guide));
    }

    function updateCardState(card, guide) {
        const placed = isPlaced(guide);
        card.classList.toggle("amiao-h3guide-off", guide.enabled === false);
        // v2 only: a 0.00 image card is enabled and placed but never encoded. It is drawn
        // between those two states, never greyed out like a disabled card.
        card.classList.toggle("amiao-h3guide-muted", perImageStrength && isMutedImage(guide));
        card.classList.toggle("is-skipped", guide.enabled === false);
        card.classList.toggle("amiao-h3guide-unplaced", !placed);
        card.classList.toggle("active", guide.id === doc.view_state.selected_id);
        card.setAttribute("aria-pressed", String(guide.id === doc.view_state.selected_id));
        let position = card.querySelector(".amiao-h3guide-card-position");
        if (!position) { position = make("div", "amiao-h3guide-card-position"); card.appendChild(position); }
        const timing = placed ? formatSeconds(frameToSeconds(guide.frame_index, doc.fps), 2) + " s" : "Unplaced";
        const problem = problemsForGuide(currentProblems(), guide)[0];
        position.textContent = [timing, guide.enabled === false ? "Disabled" : "",
            perImageStrength && isMutedImage(guide) ? "Strength 0" : "", problem ? "Has issues" : ""].filter(Boolean).join(" · ");
        position.title = problem || "";
        card.classList.toggle("ahg-invalid", Boolean(problem));
        // Place only makes sense for material that is not on the timeline yet. Leaving it on
        // every placed card pushed the buttons that are always needed onto a second row.
        const place = card.querySelector(".amiao-h3guide-place");
        if (place) place.hidden = placed;
        const wrap = card.querySelector(".amiao-h3lvm-thumb-wrap");
        if (!wrap) return;
        syncStrengthBadge(card, guide);
        const badge = wrap.querySelector(".amiao-h3lvm-active-badge");
        const text = !placed ? "Unplaced" : (guide.enabled === false ? "Disabled" : "");
        if (!text) {
            badge?.remove();
            return;
        }
        if (badge) {
            badge.textContent = text;
            return;
        }
        wrap.appendChild(make("div", "amiao-h3lvm-active-badge", text));
    }

    // The card shows what a decision needs: the label, the file, the state and the time.
    // Resolution, occupied frames and the placeable range come from the video and change with
    // the latent, so they belong to the detail area - repeating them on every card is what
    // turned the pool into a wall of technical text with a big empty area beside it.
    function infoLinesFor(guide) {
        if (guide.kind === IMAGE_KIND) {
            const meta = imageCache.get(mediaKeyOf(guide));
            return meta?.error ? [meta.error] : [];
        }
        const status = audioStatus(audioMetaFor(guide));
        return status.waveform ? [] : [status.label];
    }

    function setCardInfo(card, lines) {
        for (const old of card.querySelectorAll(".amiao-h3lvm-seg-info")) old.remove();
        const meta = card.querySelector(".amiao-h3lvm-meta");
        if (!meta) return;
        for (const text of lines) meta.append(make("div", "amiao-h3lvm-seg-info", text));
    }

    function placeGuideOnTimeline(guide) {
        const range = timelineRange();
        const frame = nextFreeFrame(doc.guides, range.frames, currentSpans(), doc.fps);
        if (frame === null) {
            showLiveNote(range.frames ? "The timeline is full; there is no room for another Guide" : "No timeline length yet: fill in the “Timeline length (s)” input, or connect a latent and run once");
            return;
        }
        const next = patchGuide(doc.guides, guide.id, { frame_index: frame, enabled: true });
        if (!tryQuota(next, guide.kind)) return;
        mutate(next);
    }

    function buildCard(guide) {
        const card = make("div", "ahr-card amiao-h3lvm-card amiao-h3guide-card");
        card.dataset.id = guide.id;
        card.tabIndex = 0;
        card.setAttribute("role", "button");
        card.setAttribute("aria-label", guide.label || guide.asset.filename);
        card.addEventListener("keydown", event => {
            if (event.target === card && ["Enter", " "].includes(event.key)) { event.preventDefault(); select(guide.id); }
        });

        // Only the picture/waveform is a drag handle. The card also holds two number fields
        // and five buttons, and a card that can be dragged from any of them turns "I am typing
        // a frame number" into "I started dragging the card". The picker and the manager still
        // drag the whole card, which is why this is not a shared-module change.
        // Nothing inside the card starts a native HTML5 drag. The card is a pointer-drag handle
        // except for its fields and buttons (see poolPointerDrag), and a draggable <img> would
        // start a browser drag image that competes with that gesture.
        const thumbWrap = make("div", "amiao-h3lvm-thumb-wrap");
        if (guide.kind === IMAGE_KIND) {
            // The thumbnail renderer only needs a url, and it is the same portrait-aware
            // one the picker uses, so a 9:16 frame shows whole here too.
            appendThumbnail(thumbWrap, { thumbnail_url: imageThumbnailUrl(api, guide.asset) });
        } else {
            const wave = make("canvas", "amiao-h3guide-wave");
            const play = make("button", "amiao-h3guide-play", "▶");
            play.title = "Listen: plays only the part that will be output";
            play.draggable = false;
            thumbWrap.append(wave, play);
            wirePlayer(play, guide);
        }
        card.appendChild(thumbWrap);

        const meta = make("div", "amiao-h3lvm-meta");
        meta.append(
            make("div", "amiao-h3lvm-seg-label", guide.label || ""),
            make("div", "amiao-h3lvm-seg-name", String(guide.asset.filename).split("/").pop()),
        );
        card.appendChild(meta);

        const time = make("div", "amiao-h3guide-time");
        const seconds = make("input", "amiao-h3guide-num amiao-h3guide-seconds");
        seconds.type = "number";
        seconds.step = String(SECOND_STEP);
        seconds.min = "0";
        seconds.placeholder = "Unplaced";
        seconds.title = "The second of the output where this reference is placed (snaps to whole frames)";
        const frames = make("input", "amiao-h3guide-num amiao-h3guide-frames");
        frames.type = "number";
        frames.step = "1";
        frames.min = "0";
        frames.placeholder = "Unplaced";
        frames.title = "The frame of the output where this reference is placed";
        for (const [field, label] of [[seconds, "Insert sec"], [frames, "Insert frame"]]) {
            const box = make("label", "amiao-h3guide-time-field");
            box.append(make("span", null, label), field);
            time.appendChild(box);
        }
        card.appendChild(time);

        // The crop belongs to the material, so it is editable on the card that owns it.
        // The detail area shows the same two fields; both write the same sample points.
        if (guide.kind === AUDIO_KIND) {
            // The crop fields start closed: the Trim button is what opens them. Without this the
            // box is visible on a fresh card, so the first click only flips the flag and looks dead.
            const crop = trimFields(guide);
            crop.hidden = !cropOpen.has(guide.id);
            card.appendChild(crop);
        }

        const acts = make("div", "amiao-h3guide-acts");
        const toggle = make("button", "amiao-h3guide-act", guide.enabled === false ? "Enable" : "Disable");
        toggle.title = "Disabling keeps this card and its time, but it will not run";
        const place = make("button", "amiao-h3guide-act amiao-h3guide-place", "Place");
        place.title = "Place in the next free slot (you can also drag the card or a track marker onto the timeline)";
        const replace = make("button", "amiao-h3guide-act", "Replace");
        replace.title = "Swap the file: keeps the ID and time of this Guide";
        const copy = make("button", "amiao-h3guide-act", "Duplicate");
        copy.title = "Duplicate as a new card, unplaced by default so it does not collide with frame 0 right away";
        const remove = make("button", "amiao-h3guide-act warn", "Delete");
        toggle.onclick = (event) => {
            event.stopPropagation();
            const next = patchGuide(doc.guides, guide.id, { enabled: guide.enabled === false });
            if (!tryQuota(next, guide.kind)) return;
            mutate(next);
        };
        place.onclick = (event) => {
            event.stopPropagation();
            placeGuideOnTimeline(guide);
        };
        replace.onclick = (event) => {
            event.stopPropagation();
            pendingReplaceId = guide.id;
            (guide.kind === AUDIO_KIND ? els.audioInput : els.imageInput).click();
        };
        copy.onclick = (event) => {
            event.stopPropagation();
            mutate(duplicateGuide(doc.guides, guide.id));
        };
        remove.onclick = (event) => {
            event.stopPropagation();
            mutate(removeGuide(doc.guides, guide.id));
        };
        acts.append(toggle, place, replace, copy, remove);
        if (guide.kind === AUDIO_KIND) {
            const cropBtn = make("button", "amiao-h3guide-act amiao-h3guide-crop-btn", "Trim");
            cropBtn.title = "Edit source in/out directly on this card (same data as the details area)";
            cropBtn.onclick = (event) => {
                event.stopPropagation();
                const open = !cropOpen.has(guide.id);
                if (open) cropOpen.add(guide.id);
                else cropOpen.delete(guide.id);
                const box = card.querySelector(".amiao-h3guide-crop");
                if (box) box.hidden = !open;
                cropBtn.classList.toggle("on", open);
                if (open) keepCardVisible(card);
            };
            if (cropOpen.has(guide.id)) cropBtn.classList.add("on");
            acts.insertBefore(cropBtn, replace);
        }
        card.appendChild(acts);

        seconds.addEventListener("change", () => applyTimeInput(guide, seconds.value, "seconds"));
        frames.addEventListener("change", () => applyTimeInput(guide, frames.value, "frames"));
        card.addEventListener("click", () => select(guide.id));
        cardEls.set(guide.id, card);
        syncCardTime(guide);
        updateCardState(card, guide);
        setCardInfo(card, infoLinesFor(guide));
        return card;
    }

    function applyTimeInput(guide, raw, unit) {
        const text = String(raw ?? "").trim();
        if (!text) {
            if (!isPlaced(guide)) return;
            doc.guides = ensureLabels(patchGuide(doc.guides, guide.id, { frame_index: null }));
            commitEdit();
            return;
        }
        const value = Number(text);
        if (!Number.isFinite(value)) return;
        const frame = unit === "seconds" ? secondsToFrame(value, doc.fps) : Math.round(value);
        if (isPlaced(guide) && frame === Math.trunc(Number(guide.frame_index))) return;
        // Out of range is kept, not clamped: the footer reports it and the marker is
        // drawn in red. Silently moving a guide to fit is what the plan forbids.
        const next = patchGuide(doc.guides, guide.id, { frame_index: frame, enabled: guide.enabled !== false });
        if (!tryQuota(next, guide.kind)) return;
        doc.guides = ensureLabels(next);
        commitEdit();
    }

    // The widget JSON must always be readable again, so the panel never writes a list
    // the node would reject: a change that would exceed the quota is refused with a
    // reason instead of being stored and lost on the next load.
    function tryQuota(candidate, kind) {
        const counts = countRunnable(candidate);
        if (kind === IMAGE_KIND && counts[IMAGE_KIND] > MAX_GUIDE_IMAGES) {
            showLiveNote(`At most ${MAX_GUIDE_IMAGES} image Guides can be enabled`);
            return false;
        }
        if (kind === AUDIO_KIND && counts[AUDIO_KIND] > MAX_GUIDE_AUDIOS) {
            showLiveNote(`At most ${MAX_GUIDE_AUDIOS} audio Guides can be enabled`);
            return false;
        }
        const total = counts[IMAGE_KIND] + counts[AUDIO_KIND];
        if (total > MAX_GUIDE_TOTAL) {
            showLiveNote(`At most ${MAX_GUIDE_TOTAL} Guides can be enabled in total`);
            return false;
        }
        return true;
    }

    function mutate(next) {
        if (!Array.isArray(next)) return;
        doc.guides = ensureLabels(next);
        if (doc.view_state.selected_id && !doc.guides.some((guide) => guide.id === doc.view_state.selected_id)) {
            doc.view_state.selected_id = null;
        }
        writeDoc({ dirty: true });
        renderAll();
    }

    function select(id) {
        els?.setInspector(false);
        if (doc.view_state.selected_id === id) return;
        doc.view_state.selected_id = id;
        writeDoc({ dirty: false });
        // Selection is view state. Rebuilding the pool here would destroy the input the
        // user is typing in, so only classes, the locator line and the detail area move.
        refreshSelection();
    }

    function syncCardTime(guide) {
        const card = cardEls.get(guide.id);
        if (!card) return;
        const placed = isPlaced(guide);
        const fields = [
            [".amiao-h3guide-seconds", placed ? formatSeconds(frameToSeconds(guide.frame_index, doc.fps), 3) : ""],
            [".amiao-h3guide-frames", placed ? String(Math.trunc(Number(guide.frame_index))) : ""],
        ];
        if (guide.kind === AUDIO_KIND) {
            const trim = trimWindow(guide, metaSource(audioMetaFor(guide)));
            fields.push(
                [".amiao-h3guide-crop-in", formatSeconds(trim.startSeconds, 3)],
                [".amiao-h3guide-crop-out", trim.endSeconds ? formatSeconds(trim.endSeconds, 3) : ""],
            );
        }
        for (const [selector, value] of fields) {
            const field = card.querySelector(selector);
            if (field && document.activeElement !== field) field.value = value;
        }
        updateCardState(card, guide);
    }

    function renderPool() {
        if (!root) return;
        generation += 1;
        cardEls.clear();
        const kind = activeTab();
        els.tabImage.classList.toggle("active", kind === IMAGE_KIND);
        els.tabAudio.classList.toggle("active", kind === AUDIO_KIND);
        els.tabImage.setAttribute("aria-selected", String(kind === IMAGE_KIND));
        els.tabAudio.setAttribute("aria-selected", String(kind === AUDIO_KIND));
        els.poolKind.textContent = `Showing ${kind === IMAGE_KIND ? "image cards" : "audio cards"}`;
        const held = { [IMAGE_KIND]: 0, [AUDIO_KIND]: 0 };
        for (const guide of doc.guides) {
            if (held[guide.kind] !== undefined) held[guide.kind] += 1;
        }
        els.countImage.textContent = String(held[IMAGE_KIND]);
        els.countAudio.textContent = String(held[AUDIO_KIND]);
        const counts = countRunnable(doc.guides);
        els.poolCounts.textContent = `Enabled: images ${counts[IMAGE_KIND]}/${MAX_GUIDE_IMAGES} · audio ${counts[AUDIO_KIND]}/${MAX_GUIDE_AUDIOS}`
            + ` · total ${counts[IMAGE_KIND] + counts[AUDIO_KIND]}/${MAX_GUIDE_TOTAL} · cards ${doc.guides.length}/${MAX_GUIDE_TOTAL}`;
        // Rebuilding the pool throws away the cards, so the players they own go with them:
        // a preview must not keep playing (or hold a decoded file) after its card is gone.
        for (const player of players) {
            player.onended = null;
            player.pause();
            player.src = "";
        }
        players.clear();
        els.deck.replaceChildren();
        for (const guide of visibleGuides()) els.deck.appendChild(buildCard(guide));
        filterCards();
        void fillCards();
    }
    // ---------- media: uploaded, measured, drawn ----------
    const imageCache = new Map();     // mediaKey -> {width,height} | {error}
    let pendingReplaceId = null;

    function metaSource(meta) {
        if (!meta || !meta.sampleRate || !meta.sampleCount) return {};
        return { sample_rate: meta.sampleRate, sample_count: meta.sampleCount };
    }

    async function uploadFile(file) {
        const form = new FormData();
        // ComfyUI only has /upload/image and /upload/mask; the audio loader in this
        // plugin already uploads through /upload/image, and so does this one.
        form.append("image", file);
        form.append("subfolder", "");
        form.append("type", "input");
        const res = await api.fetchApi("/upload/image", { method: "POST", body: form });
        if (!res.ok) {
            const body = await res.text().catch(() => "");
            const detail = body.replace(/\s+/g, " ").trim().slice(0, 240);
            throw new Error(`HTTP ${res.status} ${res.statusText}${detail ? `：${detail}` : ""}`);
        }
        const data = await res.json().catch(() => ({}));
        if (!data.name) throw new Error("The server returned no file name");
        return { filename: data.name, subfolder: data.subfolder || "", type: data.type || "input" };
    }

    function fileError(error) {
        return String(error?.message || error || "Unknown error").replace(/\s+/g, " ").trim().slice(0, 300);
    }

    function importFiles(files, kind = null, replaceId = null) {
        return addFiles(files, kind, replaceId).catch((error) => {
            const reason = fileError(error);
            debugEvent("native-import-failed", { reason });
            showLiveNote(`Failed to load reference: ${reason}`);
        });
    }

    // Normalize FileList and Array at the same boundary. A native drop is not restricted to
    // the visible tab: each file becomes the card its own extension says it is.
    async function addFiles(files, kind = null, replaceId = null) {
        if (!root) return;
        const list = Array.from(files ?? []);
        if (!list.length) {
            showLiveNote("No file was read. Drop it again or use the add button");
            debugEvent("native-import-rejected", { reason: "empty-file-list" });
            return;
        }
        const wanted = KINDS.includes(kind) ? kind : null;
        const usable = list.filter((file) => {
            const found = mediaKind(file.name);
            return wanted ? found === wanted : KINDS.includes(found);
        });
        const wrong = list.length - usable.length;
        if (!usable.length) {
            const reason = wanted ? `Only ${wanted === IMAGE_KIND ? "image" : "audio"} files can be added` : "Only image or audio files can be added";
            showLiveNote(`${reason}（${list.map((file) => file.name).join("、")}）`);
            debugEvent("native-import-rejected", {
                reason: "unsupported-files",
                names: list.map((file) => file.name),
                kinds: list.map((file) => mediaKind(file.name)),
            });
            return;
        }
        const incoming = [];
        const failed = [];
        for (const [position, file] of usable.entries()) {
            showLiveNote(`Uploading ${position + 1}/${usable.length}: ${file.name}`);
            debugEvent("native-upload-start", { name: file.name, size: file.size, kind: mediaKind(file.name) });
            try {
                incoming.push(await uploadFile(file));
                debugEvent("native-upload-success", { name: file.name });
            } catch (error) {
                const reason = fileError(error);
                failed.push({ name: file.name, reason });
                debugEvent("native-upload-failed", { name: file.name, size: file.size, reason });
            }
        }
        const notes = [];
        if (failed.length) {
            notes.push(`${failed.length} uploads failed: ${failed.map((item) => `${item.name} (${item.reason})`).join("; ")}`);
        }
        if (wrong) notes.push(wanted ? `Ignored ${wrong} non-${wanted === IMAGE_KIND ? "image" : "audio"} files` : `Ignored ${wrong} unsupported files`);

        if (replaceId) {
            // Replacing keeps the Guide ID and its time: only the media changes.
            const guide = guideById(replaceId);
            if (!guide) return;
            if (!incoming.length) {
                renderFooter();
                return;
            }
            const next = patchGuide(doc.guides, guide.id, { asset: incoming[0] });
            imageCache.delete(mediaKeyOf(guide));
            doc.guides = ensureLabels(next);
            writeDoc({ dirty: true });
            renderAll();
            showLiveNote(notes.length ? notes.join(" · ") : "Reference replaced");
            return;
        }

        const result = addGuides(doc.guides, incoming, { maxTotal: MAX_GUIDE_TOTAL });
        doc.guides = result.guides;
        writeDoc({ dirty: true });
        // A dropped mp3 while the image grid is open adds a card the user cannot see, which is the
        // second way a working drop looks like a dead one. Follow the file instead of the tab.
        const addedKinds = [...new Set(incoming.map((asset) => mediaKind(asset.filename)))];
        if (!wanted && addedKinds.length === 1 && addedKinds[0] !== activeTab()) {
            setTab(addedKinds[0]);
            notes.push(`Switched to ${addedKinds[0] === AUDIO_KIND ? "audio" : "image"} cards`);
        }
        renderAll();
        const summary = [`Added ${result.added} cards (new cards start as Unplaced, so they do not pile up at frame 0)`];
        if (result.rejected) summary.push(`Skipped ${result.rejected} (duplicate, wrong type, or over ${MAX_GUIDE_TOTAL} cards)`);
        if (notes.length) summary.push(...notes);
        showLiveNote(summary.join(" · "));
    }

    async function loadImageMeta(guide) {
        const key = mediaKeyOf(guide);
        if (imageCache.has(key)) return imageCache.get(key);
        let meta;
        try {
            const response = await api.fetchApi(imageMetadataPath(guide.asset), { cache: "no-store" });
            const data = await response.json().catch(() => ({}));
            const width = Number(data.width);
            const height = Number(data.height);
            meta = response.ok && width > 0 && height > 0
                ? { width, height }
                : { error: data.error || "Failed to read image" };
        } catch (_error) {
            meta = { error: "Failed to read image" };
        }
        imageCache.set(key, meta);
        return meta;
    }

    // Audio readiness is a state machine, not a spinner. The cache entry is created as
    // {status: decoding} before the fetch starts, so a second render cannot start the same
    // decode twice, and it ends as ready / metadata_only / failed. Every label in the UI comes
    // from audioStatus(), so a card, a lane clip and the footer cannot disagree - which is
    // exactly how "reading audio..." and "validation passed" were shown at the same time.
    const audioInflight = new Set();

    async function loadAudioMeta(guide, { retry = false, persist = true } = {}) {
        const key = mediaKeyOf(guide);
        if (audioInflight.has(key)) return audioCache.get(key) || null;
        const cached = audioCache.get(key);
        if (cached && !retry && cached.status !== AUDIO_FAILED) {
            if (persist) storeAudioTrimDefaults(key, cached);
            return cached;
        }
        audioInflight.add(key);
        audioCache.set(key, { status: AUDIO_DECODING });
        const url = viewUrl(guide.asset);
        let meta = null;
        try {
            const res = await fetch(url);
            const buffer = await res.arrayBuffer();
            // Waveforms are CPU work. Decoding is what gives the real sample rate and sample
            // count, so it is worth doing - but not for a file big enough to stall the page.
            if (buffer.byteLength <= MAX_DECODE_BYTES) {
                const Ctor = window.AudioContext || window.webkitAudioContext;
                if (Ctor) {
                    const context = new Ctor();
                    try {
                        const decoded = await context.decodeAudioData(buffer.slice(0));
                        meta = {
                            status: AUDIO_READY,
                            duration: decoded.duration,
                            sampleRate: decoded.sampleRate,
                            sampleCount: decoded.length,
                            channels: decoded.numberOfChannels,
                            peaks: waveformPeaks(decoded),
                        };
                    } finally {
                        context.close?.();
                    }
                }
            }
        } catch (error) {
            meta = null;
        }
        if (!meta) {
            // No waveform, but a real duration: that is enough for the trim fields and the
            // preview, so it is its own state rather than a failure.
            const duration = await new Promise((resolve) => {
                const probe = new Audio();
                probe.preload = "metadata";
                probe.onloadedmetadata = () => resolve(probe.duration);
                probe.onerror = () => resolve(0);
                probe.src = url;
            });
            meta = duration > 0
                ? { status: AUDIO_METADATA_ONLY, duration }
                : { status: AUDIO_FAILED, error: "Failed to read audio: the browser cannot decode this file" };
        }
        audioCache.set(key, meta);
        audioInflight.delete(key);
        if (persist) storeAudioTrimDefaults(key, meta);
        return meta;
    }

    function storeAudioTrimDefaults(key, meta) {
        if (meta.status !== AUDIO_READY || signal.aborted) return;
        let changed = false;
        for (const other of doc.guides) {
            if (other.kind !== AUDIO_KIND || mediaKeyOf(other) !== key) continue;
            if (!other.sample_rate) { other.sample_rate = meta.sampleRate; changed = true; }
            if (!other.source_end_sample) { other.source_end_sample = meta.sampleCount; changed = true; }
        }
        if (changed) writeDoc({ dirty: false });
    }

    let stripAudioLoading = false;
    async function loadStripAudio() {
        if (stripAudioLoading) return;
        stripAudioLoading = true;
        try {
            await loadVisibleStripAudio();
        } finally {
            stripAudioLoading = false;
        }
    }

    async function loadVisibleStripAudio() {
        for (const guide of placedGuides()) {
            if (!stripOn || signal.aborted) return;
            if (guide.kind !== AUDIO_KIND || audioCache.has(mediaKeyOf(guide))) continue;
            const meta = await loadAudioMeta(guide, { persist: false });
            if (signal.aborted) return;
            if (root && meta) {
                storeAudioTrimDefaults(mediaKeyOf(guide), meta);
                for (const other of doc.guides) {
                    const card = cardEls.get(other.id);
                    if (card && other.kind === AUDIO_KIND && mediaKeyOf(other) === mediaKeyOf(guide)) paintCardAudio(card, other);
                }
                syncDetail(selectedGuide());
                renderTimeline();
                renderFooter();
            }
            renderSummary();
        }
    }

    // Every audio guide gets its metadata, not only the cards on the visible tab: the audio
    // lane is drawn under the image tab too, and the overlap check needs all of them. One
    // decode per file (keyed by mediaKey), and the lanes/footer refresh as each one lands.
    async function refreshAudioMeta() {
        const at = generation;
        const seen = new Set();
        for (const guide of doc.guides) {
            if (guide.kind !== AUDIO_KIND) continue;
            const key = mediaKeyOf(guide);
            if (seen.has(key)) continue;
            seen.add(key);
            await loadAudioMeta(guide);
            if (at !== generation || !root) return;
            for (const other of doc.guides) {
                if (other.kind !== AUDIO_KIND || mediaKeyOf(other) !== key) continue;
                const card = cardEls.get(other.id);
                if (card) paintCardAudio(card, other);
            }
            renderTimeline();
            renderFooter();
            renderSummary();
        }
    }

    function waveformPeaks(buffer, buckets = 96) {
        try {
            const data = buffer.getChannelData(0);
            if (!data?.length) return null;
            const step = Math.max(1, Math.floor(data.length / buckets));
            const peaks = [];
            for (let start = 0; start < data.length; start += step) {
                let peak = 0;
                for (let index = start; index < Math.min(data.length, start + step); index++) {
                    const value = Math.abs(data[index]);
                    if (value > peak) peak = value;
                }
                peaks.push(peak);
            }
            return peaks;
        } catch (error) {
            return null;
        }
    }

    // Blue bars are what H3 receives, grey bars are what it does not. On a lane clip the
    // whole bar is the trimmed window, so everything is blue (win = null).
    function drawWave(canvas, peaks, win) {
        const box = canvas.getBoundingClientRect();
        if (!box.width || !box.height) return;
        const ratio = window.devicePixelRatio || 1;
        canvas.width = Math.round(box.width * ratio);
        canvas.height = Math.round(box.height * ratio);
        const ctx = canvas.getContext("2d");
        if (!ctx) return;

        const total = Number(win?.total) || 0;
        const from = total > 0 ? (Number(win?.first) || 0) / total : 0;
        const to = total > 0 ? (Number(win?.last) ?? total) / total : 1;
        const bars = Math.max(14, Math.min(72, Math.floor(box.width / 4)));
        const barWidth = canvas.width / bars;
        const middle = canvas.height / 2;

        ctx.clearRect(0, 0, canvas.width, canvas.height);
        for (let index = 0; index < bars; index++) {
            const at = (index + 0.5) / bars;
            const peak = peaks?.length
                ? Math.max(0.03, Math.min(1, peaks[Math.min(peaks.length - 1, Math.floor(at * peaks.length))] || 0))
                : 0.05;
            const height = Math.max(2, peak * middle * 1.7);
            ctx.fillStyle = at >= from && at <= to ? "#60a5fa" : "#4b5563";
            ctx.fillRect(index * barWidth + 1, middle - height / 2, Math.max(1, barWidth - 2), height);
        }
    }

    // One card plays at a time, and only the trimmed window: that is the difference
    // between a real preview and a decoration.
    // A flat line is not a waveform. When there are no peaks the canvas is cleared and the
    // card shows the status text instead, so "reading", "no waveform" and "failed" are visible
    // states instead of a decoration that looks like audio.
    function paintWave(canvas, meta, win) {
        const status = audioStatus(meta);
        if (canvas) {
            const ctx = canvas.getContext("2d");
            if (ctx) ctx.clearRect(0, 0, canvas.width, canvas.height);
            if (status.waveform) drawWave(canvas, meta.peaks, win);
        }
        return status;
    }

    // One place paints an audio card's thumbnail area: the waveform (or the honest placeholder
    // for the state we are in) and, when reading failed, a retry that is not a spinner.
    function paintCardAudio(card, guide) {
        const wrap = card.querySelector(".amiao-h3lvm-thumb-wrap");
        const canvas = card.querySelector(".amiao-h3guide-wave");
        const meta = audioMetaFor(guide);
        const trim = trimWindow(guide, metaSource(meta));
        const status = paintWave(canvas, meta, { first: trim.startSeconds, last: trim.endSeconds, total: meta?.duration || 0 });
        if (!wrap) return status;
        wrap.classList.toggle("amiao-h3guide-wave-none", !status.waveform);
        let note = wrap.querySelector(".amiao-h3guide-wave-note");
        if (!note) {
            note = make("span", "amiao-h3guide-wave-note");
            wrap.appendChild(note);
        }
        note.textContent = status.waveform ? "" : status.label;
        const retry = wrap.querySelector(".amiao-h3guide-retry");
        if (status.retry) {
            const button = retry || make("button", "amiao-h3guide-retry", "Retry");
            button.onclick = (event) => {
                event.stopPropagation();
                void retryAudio(guide.id);
            };
            if (!button.parentElement) wrap.appendChild(button);
        } else if (retry) {
            retry.remove();
        }
        return status;
    }

    async function retryAudio(guideId) {
        const guide = guideById(guideId);
        if (!guide) return;
        audioCache.delete(mediaKeyOf(guide));
        await loadAudioMeta(guide, { retry: true });
        if (!root) return;
        for (const [id, card] of cardEls) {
            const other = guideById(id);
            if (other && other.kind === AUDIO_KIND) paintCardAudio(card, other);
        }
        renderTimeline();
        renderFooter();
    }

    // One card plays at a time, and only the trimmed window: that is the difference between a
    // real preview and a decoration. The source trim decides which part of the recording is
    // used; the insert time decides where it lands in the video. They are never mixed here.
    function wirePlayer(play, guide) {
        const audio = new Audio();
        audio.preload = "none";
        audio.src = viewUrl(guide.asset);
        players.add(audio);

        const reset = () => { play.textContent = "▶"; };
        // The document is immutable: patchGuide() hands back a new object, and a committed edit
        // deliberately does not rebuild the card. So the guide captured when the card was built goes
        // stale the moment the user types a new trim - re-resolve it by id on every read, or the
        // player keeps using the window that existed before the edit.
        const liveGuide = () => guideById(guide.id) || guide;
        const trimOf = () => {
            const live = liveGuide();
            return trimWindow(live, metaSource(audioMetaFor(live)));
        };
        audio.addEventListener("ended", reset);
        audio.addEventListener("timeupdate", () => {
            const trim = trimOf();
            if (!audio.paused && trim.endSeconds && audio.currentTime >= trim.endSeconds) {
                audio.pause();
                reset();
            }
            const canvas = play.parentElement?.querySelector(".amiao-h3guide-wave");
            if (canvas) {
                const meta = audioMetaFor(liveGuide());
                paintWave(canvas, meta, { first: trim.startSeconds, last: trim.endSeconds, total: meta?.duration || 0 });
            }
        });
        play.onclick = (event) => {
            event.stopPropagation();
            if (!audio.paused) {
                audio.pause();
                reset();
                return;
            }
            for (const other of players) {
                if (other !== audio) other.pause();
            }
            const trim = trimOf();
            const end = trim.endSeconds || Number(audio.duration) || 0;
            if (!(audio.currentTime >= trim.startSeconds && audio.currentTime < end)) {
                audio.currentTime = trim.startSeconds;
            }
            audio.play?.().catch(() => {
                // the browser blocked it, or the file is gone; the card stays usable
            });
            play.textContent = "⏸";
        };
    }

    async function fillCards() {
        const at = generation;
        for (const guide of visibleGuides()) {
            if (guide.kind === IMAGE_KIND) await loadImageMeta(guide);
            if (at !== generation || !root) return;
            const card = cardEls.get(guide.id);
            if (!card) continue;
            setCardInfo(card, infoLinesFor(guide));
            if (guide.kind === AUDIO_KIND) paintCardAudio(card, guide);
        }
        if (at === generation && root) void refreshAudioMeta();
    }
    // ---------- two different things can land on the pool ----------
    // An external file drag stays native HTML5 drag and drop: it reports "Files" and uploads.
    // Everything internal - reordering a card, dropping a card onto a lane - is a pointer
    // gesture that shares the session, the coordinate maths and the cleanup rules of the lane
    // drag. Two reasons, both learned the hard way: a native drag cannot be driven by a real
    // mouse through CDP, so it can never be verified here; and its drag image, dragleave
    // ordering and "which element is under the pointer" rules are not the ones the timeline
    // needs. A pointer session decides the target from coordinates, which is what the lane drag
    // already does correctly.
    function poolFileDrop(signal) {
        const dragTypes = (event) => Array.from(event.dataTransfer?.types ?? []);
        const isFileDrag = (event) => dragTypes(event).includes("Files");
        let activeTile;
        function markDrop(active, tile = null) {
            els.deck.classList.toggle("amiao-h3guide-drop", active && !tile);
            if (tile === activeTile) return;
            activeTile?.classList.remove("is-drop-target");
            activeTile = tile;
            activeTile?.classList.add("is-drop-target");
        }

        // The whole card pool section accepts a file, not only the card grid. The title bar with the
        // card size control is part of the area a user aims at, and a drop on the section's padding
        // would otherwise be thrown away without a word. The highlight still goes on the grid,
        // because that is where the cards appear.
        const insidePool = (event) => {
            const rect = els.pool.getBoundingClientRect();
            return event.clientX >= rect.left && event.clientX <= rect.right
                && event.clientY >= rect.top && event.clientY <= rect.bottom;
        };

        root.addEventListener("dragstart", (event) => {
            const card = event.target?.closest?.(".amiao-h3lvm-card");
            if (!card || !els.deck.contains(card)) return;
            // Our own cards never start a native drag: the pointer gesture owns them. Without
            // this Chrome starts one for the <img> inside the card and two systems fight over
            // the same press.
            event.preventDefault();
            debugEvent("native-dragstart-suppressed", { guideId: card.dataset.id, types: dragTypes(event) });
        }, { signal });

        root.addEventListener("dragover", (event) => {
            if (!isFileDrag(event)) {
                debugEvent("native-dragover-rejected", { reason: "not-a-file-drag", types: dragTypes(event) });
                return;
            }
            if (!insidePool(event)) {
                markDrop(false);
                debugEvent("native-dragover-rejected", {
                    reason: "outside-pool",
                    point: [event.clientX, event.clientY],
                    hit: describePoint(event.clientX, event.clientY),
                });
                return;
            }
            // ComfyUI also listens for file drops on the document and would create a
            // LoadImage node from the same file.
            event.preventDefault();
            event.stopPropagation();
            event.dataTransfer.dropEffect = "copy";
            markDrop(true, event.target?.closest?.(".ahr-add-tile") || null);
            debugEvent("native-dragover", {
                types: dragTypes(event),
                defaultPrevented: event.defaultPrevented,
                dropEffect: event.dataTransfer.dropEffect,
            });
        }, { signal });

        root.addEventListener("dragleave", (event) => {
            if (!isFileDrag(event)) return;
            if (els.pool.contains(event.relatedTarget)) return;
            markDrop(false);
        }, { signal });

        root.addEventListener("drop", (event) => {
            if (!isFileDrag(event)) {
                debugEvent("native-drop-rejected", { reason: "not-a-file-drag", types: dragTypes(event) });
                return;
            }
            if (!insidePool(event)) {
                debugEvent("native-drop-rejected", {
                    reason: "outside-pool",
                    point: [event.clientX, event.clientY],
                    hit: describePoint(event.clientX, event.clientY),
                });
                return;
            }
            event.preventDefault();
            event.stopPropagation();
            markDrop(false);
            const files = Array.from(event.dataTransfer?.files ?? []);
            debugEvent("native-drop", {
                types: dragTypes(event),
                files: files.length,
                kinds: files.map((file) => mediaKind(file.name)),
            });
            void importFiles(files, null);
        }, { signal });
    }

    // Press a card anywhere that is not a field or a button, move a few pixels, and a small
    // fixed preview follows the pointer. The landing spot comes from coordinates
    // (resolveDropTarget + frameFromLanePointer), never from event.target: during a pointer
    // gesture the target is the card, not the lane. One ghost per gesture - it is moved, never
    // rebuilt. A cross-kind lane is refused out loud instead of silently landing elsewhere.
    function poolPointerDrag(signal) {
        const NOT_A_HANDLE = "input, button, select, textarea, .amiao-h3guide-time, .amiao-h3guide-acts, .amiao-h3guide-crop, .amiao-h3guide-play";
        const PREVIEW_OFFSET = 14;
        let gesture = null;
        let session = null;
        let scrollFrame = 0;

        const hideLaneHint = () => {
            if (gesture?.ghost) {
                gesture.ghost.remove();
                gesture.ghost = null;
                gesture.ghostTrack = null;
            }
            for (const track of [editorSurface?.trackImage, editorSurface?.trackAudio]) {
                if (track) track.classList.remove("amiao-h3guide-lane-drop");
            }
        };

        const hideCardHint = () => {
            for (const card of els.deck.querySelectorAll(".amiao-h3guide-drop-before, .amiao-h3guide-drop-after")) {
                card.classList.remove("amiao-h3guide-drop-before", "amiao-h3guide-drop-after");
            }
        };

        const cardRects = (visible) => {
            const rects = [];
            for (const [index, guide] of visible.entries()) {
                const rect = cardEls.get(guide.id)?.getBoundingClientRect();
                if (rect) rects.push({ index, left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom });
            }
            return rects;
        };

        const showCardHint = (at, visible) => {
            hideCardHint();
            if (at < 0) return;
            if (at >= visible.length) {
                cardEls.get(visible[visible.length - 1]?.id)?.classList.add("amiao-h3guide-drop-after");
                return;
            }
            cardEls.get(visible[at].id)?.classList.add("amiao-h3guide-drop-before");
        };

        // The lane ROW is the target: the track plus its label column. The lane header (tabs,
        // add, height) and the resize grip are siblings of the row, so they are not targets -
        // "any blank space is a lane" is what made the old hint impossible to trust.
        const laneRects = () => {
            const rows = [];
            for (const [kind, row, track] of [
                [IMAGE_KIND, els.rowImage, editorSurface?.trackImage],
                [AUDIO_KIND, els.rowAudio, editorSurface?.trackAudio],
            ]) {
                if (!row || !track) continue;
                const rect = row.getBoundingClientRect();
                rows.push({
                    kind,
                    left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom,
                    trackLeft: track.getBoundingClientRect().left,
                });
            }
            return rows;
        };

        const deckRect = () => {
            const rect = els.deck.getBoundingClientRect();
            return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom };
        };

        // One answer for "where would this land", used by the ghost and by the drop, so the
        // preview can never promise a frame the drop does not use.
        const targetAt = (clientX, clientY) => {
            const guide = guideById(gesture.guideId);
            if (!guide) return { type: "none", reason: "guide-gone" };
            const range = timelineRange();
            if (!range.frames) return { type: "none", reason: "no-frame-count" };
            const hit = resolveDropTarget({
                clientX, clientY, kind: guide.kind, lanes: laneRects(), deck: deckRect(),
            });
            if (hit.type !== "lane") return hit;
            const widthFrames = guide.kind === AUDIO_KIND
                ? Math.max(1, Math.ceil(Number(currentSpans()[guide.id]) || 0))
                : 1;
            const frame = frameFromLanePointer({
                scale: editorSurface.scale, scroll: editorSurface.scroll, clientX,
                trackLeft: hit.lane.trackLeft, widthFrames, frameCount: range.frames,
            });
            if (frame === null) return { type: "none", reason: "frame-null" };
            return {
                type: "lane",
                frame,
                widthFrames,
                track: guide.kind === AUDIO_KIND ? editorSurface.trackAudio : editorSurface.trackImage,
            };
        };

        const showGhost = (target) => {
            if (!gesture.ghost) {
                gesture.ghost = make("div", "amiao-h3guide-drop-ghost");
                target.track.appendChild(gesture.ghost);
                gesture.ghostTrack = target.track;
            } else if (gesture.ghostTrack !== target.track) {
                gesture.ghost.remove();
                target.track.appendChild(gesture.ghost);
                gesture.ghostTrack = target.track;
            }
            const scale = editorSurface.scale;
            gesture.ghost.style.left = `${scale.markerPx(target.frame) - editorSurface.scroll}px`;
            if (target.widthFrames > 1) {
                gesture.ghost.style.width = `${Math.max(12, Math.round(scale.markerPx(target.frame + target.widthFrames) - scale.markerPx(target.frame)))}px`;
            } else {
                gesture.ghost.style.width = "";
            }
            gesture.ghost.textContent = `${target.frame}f`;
            target.track.classList.add("amiao-h3guide-lane-drop");
        };

        const setNote = (text) => {
            if (gesture?.note) gesture.note.textContent = text || "";
        };

        const showPreview = (clientX, clientY, guide) => {
            if (!gesture.preview) {
                const preview = make("div", "amiao-h3guide-drag-preview");
                if (guide.kind === IMAGE_KIND) {
                    const shot = make("img", "amiao-h3guide-drag-shot");
                    shot.src = imageThumbnailUrl(api, guide.asset);
                    preview.appendChild(shot);
                } else {
                    preview.appendChild(make("span", "amiao-h3guide-drag-shot", "♪"));
                }
                preview.append(make("span", "amiao-h3guide-drag-label", guide.label || ""));
                const note = make("span", "amiao-h3guide-drag-note");
                preview.appendChild(note);
                document.body.appendChild(preview);
                gesture.preview = preview;
                gesture.note = note;
            }
            gesture.preview.style.left = `${clientX + PREVIEW_OFFSET}px`;
            gesture.preview.style.top = `${clientY + PREVIEW_OFFSET}px`;
        };

        // The deck scrolls on its own (the pool grows with the panel), so a row out of view has
        // to be reachable while the pointer is held near the deck edge.
        const startAutoScroll = () => {
            if (scrollFrame) return;
            const step = () => {
                scrollFrame = requestAnimationFrame(step);
                if (!gesture || !gesture.pointerY || !root) return;
                const rect = els.deck.getBoundingClientRect();
                if (gesture.pointerY < rect.top + SCROLL_EDGE) els.deck.scrollTop -= 12;
                else if (gesture.pointerY > rect.bottom - SCROLL_EDGE) els.deck.scrollTop += 12;
            };
            scrollFrame = requestAnimationFrame(step);
        };
        const stopAutoScroll = () => {
            if (!scrollFrame) return;
            cancelAnimationFrame(scrollFrame);
            scrollFrame = 0;
        };

        const placeOnLane = (guideId, frame) => {
            const guide = guideById(guideId);
            if (!guide) return;
            if (isPlaced(guide) && Math.trunc(Number(guide.frame_index)) === frame) return;
            const next = patchGuide(doc.guides, guideId, { frame_index: frame, enabled: true });
            if (!tryQuota(next, guide.kind)) return;
            mutate(next);
            showLiveNote(`${guide.label} -> frame ${frame} (${formatSeconds(frameToSeconds(frame, doc.fps))} s)`);
        };

        const targetIndex = (at, visible, fromId) => {
            const withoutMoved = doc.guides.filter((guide) => guide.id !== fromId);
            if (at >= visible.length) {
                const last = withoutMoved.findIndex((guide) => guide.id === visible[visible.length - 1]?.id);
                return last < 0 ? withoutMoved.length : last + 1;
            }
            return withoutMoved.findIndex((guide) => guide.id === visible[at].id);
        };

        // Every exit goes through here: release, Escape, pointercancel, closing the editor and
        // removing the node. The preview lives on document.body, so forgetting this leaves a
        // card-shaped ghost on screen forever.
        const cleanup = () => {
            if (!gesture) return;
            const { preview, ghost, card } = gesture;
            gesture = null;
            session = null;
            preview?.remove();
            ghost?.remove();
            card?.classList.remove("amiao-h3guide-dragging");
            if (root && els) {
                hideLaneHint();
                hideCardHint();
            }
            stopAutoScroll();
        };

        const move = (event) => {
            if (!gesture) return;
            if (!guideById(gesture.guideId)) {
                debugEvent("pointer-drag-cancel", { reason: "guide-gone", guideId: gesture.guideId });
                cleanup();
                return;
            }
            const dragged = guideById(gesture.guideId);
            showPreview(event.clientX, event.clientY, dragged);
            const target = targetAt(event.clientX, event.clientY);
            gesture.target = target;
            if (target.type === "lane") {
                // Aiming at a lane must not scroll the card pool at the same time.
                gesture.pointerY = 0;
                hideCardHint();
                showGhost(target);
                setNote(`Place at frame ${target.frame}`);
            } else if (target.type === "wrong-lane") {
                gesture.pointerY = 0;
                hideCardHint();
                hideLaneHint();
                // The hint names the lane the card belongs to, not the lane under the pointer.
                // "Drop on the image track" while the pointer is already on the image lane says nothing useful.
                setNote(dragged?.kind === IMAGE_KIND ? "Drop on the image track" : "Drop on the audio track");
            } else if (target.type === "pool") {
                gesture.pointerY = event.clientY;
                hideLaneHint();
                const visible = visibleGuides().filter(guide => !cardEls.get(guide.id)?.classList.contains("amiao-h3guide-filtered"));
                const from = visible.findIndex((item) => item.id === gesture.guideId);
                const at = insertPosition(cardRects(visible), event.clientX, event.clientY, from);
                showCardHint(at === from || at === from + 1 ? -1 : at, visible);
                setNote("Reorder card pool");
            } else {
                gesture.pointerY = 0;
                hideLaneHint();
                hideCardHint();
                setNote("");
            }
            debugEvent("pointer-dragmove", {
                guideId: gesture.guideId,
                target: {
                    type: target.type,
                    frame: target.frame ?? null,
                    laneKind: target.laneKind ?? null,
                    reason: target.reason ?? null,
                },
                hit: describePoint(event.clientX, event.clientY),
                rootConnected: Boolean(root?.isConnected),
                deckConnected: Boolean(els?.deck?.isConnected),
                sourceInDom: Boolean(gesture.card?.isConnected),
                composedPath: (event.composedPath?.() ?? []).slice(0, 6).map((item) => describeTarget(item)),
            });
        };

        const start = (guideId, card, event) => {
            const guide = guideById(guideId);
            if (!guide) return false;
            gesture = {
                guideId, card, pointerId: event.pointerId,
                pointerY: 0, target: null, preview: null, ghost: null, ghostTrack: null, note: null,
            };
            card.classList.add("amiao-h3guide-dragging");
            showPreview(event.clientX, event.clientY, guide);
            startAutoScroll();
            debugEvent("pointer-dragstart", {
                guideId,
                kind: guide.kind,
                rootConnected: Boolean(root?.isConnected),
                deckConnected: Boolean(els?.deck?.isConnected),
                sourceInDom: Boolean(card.isConnected),
                lanes: laneRects().map((lane) => ({
                    kind: lane.kind,
                    left: Math.round(lane.left), top: Math.round(lane.top),
                    right: Math.round(lane.right), bottom: Math.round(lane.bottom),
                })),
                deck: deckRect(),
            });
            return true;
        };

        const finish = (event, cancelled) => {
            if (!gesture) return;
            const guideId = gesture.guideId;
            const hasPoint = !cancelled && Number.isFinite(event?.clientX) && Number.isFinite(event?.clientY);
            const target = hasPoint ? targetAt(event.clientX, event.clientY) : gesture.target;
            debugEvent("pointer-dragend", {
                guideId,
                cancelled: Boolean(cancelled),
                target: { type: target?.type ?? null, frame: target?.frame ?? null, reason: target?.reason ?? null },
                clientX: event?.clientX ?? null,
                clientY: event?.clientY ?? null,
            });
            cleanup();
            if (!hasPoint || !target) return;
            if (target.type === "lane") {
                placeOnLane(guideId, target.frame);
                return;
            }
            // A cross-kind lane and "nowhere" leave the data exactly as it was.
            if (target.type !== "pool") return;
            const visible = visibleGuides().filter(guide => !cardEls.get(guide.id)?.classList.contains("amiao-h3guide-filtered"));
            const from = visible.findIndex((guide) => guide.id === guideId);
            if (from < 0) return;
            const at = insertPosition(cardRects(visible), event.clientX, event.clientY, from);
            if (at < 0) return;
            const to = targetIndex(at, visible, guideId);
            if (to < 0) return;
            doc.guides = moveGuide(doc.guides, guideId, to);
            writeDoc({ dirty: true });
            renderPool();
            renderFooter();
        };

        root.addEventListener("pointerdown", (event) => {
            if (event.button !== 0) return;
            // Touch keeps its own behaviour: the deck scrolls with a swipe, and a
            // threshold-based pointer drag would fight that.
            if (event.pointerType === "touch") return;
            const card = event.target?.closest?.(".amiao-h3lvm-card");
            if (!card || !els.deck.contains(card)) return;
            if (event.target?.closest?.(NOT_A_HANDLE)) {
                debugEvent("pointerdown-ignored", {
                    reason: "interactive-control", guideId: card.dataset.id, hit: describeTarget(event.target),
                });
                return;
            }
            const guideId = card.dataset.id;
            const startX = event.clientX;
            const startY = event.clientY;
            const pointerId = event.pointerId;
            let started = false;
            debugEvent("pointerdown", { guideId, startX, startY, hit: describeTarget(event.target) });
            session = beginDragSession((moveEvent) => {
                if (pointerId !== undefined && moveEvent.pointerId !== pointerId) return;
                if (!started) {
                    if (!passedDragThreshold({ dx: moveEvent.clientX - startX, dy: moveEvent.clientY - startY, threshold: DRAG_START_PX })) return;
                    started = start(guideId, card, moveEvent);
                    if (!started) return;
                }
                move(moveEvent);
            }, (endEvent, cancelled) => {
                session = null;
                finish(endEvent, cancelled);
            });
        }, { signal });

        // On window, not on root: grabbing a card with the mouse leaves focus on <body>, so a
        // keydown bound to the panel would never reach this handler. The guard on `gesture` keeps
        // the key harmless whenever no card is held.
        window.addEventListener("keydown", (event) => {
            if (event.key !== "Escape" || !gesture) return;
            debugEvent("pointer-drag-cancel", { reason: "escape", guideId: gesture.guideId });
            if (session) endDragSession(session);
            cleanup();
        }, { signal });

        // Closing the editor and removing the node both end here: the preview is not inside
        // root, so removing root would not remove it.
        poolDragCleanup = cleanup;
    }
    // ---------- F. selected item detail ----------
    // The card has the two time fields; the detail area is where the audio trim and the
    // derived numbers live, because those need labels the card has no room for.
    function detailField(labelText, className, { type = "number", step = "1", min = "0", width = null } = {}) {
        const box = make("label", "amiao-h3guide-field");
        box.append(make("span", null, labelText));
        const input = make("input", `amiao-h3guide-num ${className}`);
        input.type = type;
        input.step = step;
        input.min = min;
        if (width) input.style.width = `${width}px`;
        box.appendChild(input);
        return { box, input };
    }

    // Which audio cards show their crop fields. This is panel behaviour, not document data:
    // the values themselves are the guide's own sample points, which the detail area edits too.
    const cropOpen = new Set();

    // The card pool is a scroll container that is often shorter than one card, so opening the
    // crop fields can push the button that opens them (and the fields themselves) below its
    // bottom edge. scrollIntoView({block:"nearest"}) under-scrolls here because the card grows in
    // the same frame, so the deck is scrolled by the measured difference instead.
    function keepCardVisible(card) {
        const deck = card.closest(".amiao-h3lvm-deck");
        if (!deck) return;
        const deckBox = deck.getBoundingClientRect();
        const cardBox = card.getBoundingClientRect();
        if (cardBox.bottom > deckBox.bottom) deck.scrollTop += cardBox.bottom - deckBox.bottom;
        else if (cardBox.top < deckBox.top) deck.scrollTop -= deckBox.top - cardBox.top;
    }
    let detailPlayer = null;

    function releaseDetailPlayer() {
        if (!detailPlayer) return;
        detailPlayer.pause();
        detailPlayer.onended = null;
        detailPlayer.src = "";
        players.delete(detailPlayer);
        detailPlayer = null;
    }

    // One trim editor, used by the card and by the detail area, so the two cannot disagree.
    function trimFields(guide, className = "amiao-h3guide-crop") {
        const meta = audioMetaFor(guide);
        const trim = trimWindow(guide, metaSource(meta));
        const box = make("div", className);
        const start = detailField("Source in (s)", "amiao-h3guide-crop-in", { step: String(SECOND_STEP) });
        const end = detailField("Source out (s)", "amiao-h3guide-crop-out", { step: String(SECOND_STEP) });
        start.input.title = "Which part of the original recording to use (start)";
        end.input.title = "Which part of the original recording to use (end); empty or 0 means up to the end";
        start.input.value = formatSeconds(trim.startSeconds, 3);
        end.input.value = trim.endSeconds ? formatSeconds(trim.endSeconds, 3) : "";
        const apply = () => applyTrimSeconds(guide, start.input.value, end.input.value);
        start.input.addEventListener("change", apply);
        end.input.addEventListener("change", apply);
        box.append(start.box, end.box);
        return box;
    }

    function applyTrimSeconds(guide, rawStart, rawEnd) {
        const meta = audioMetaFor(guide);
        const next = patchGuide(doc.guides, guide.id,
            trimFromSeconds({ ...metaSource(meta), sample_count: meta?.sampleCount }, rawStart, rawEnd));
        doc.guides = ensureLabels(next);
        commitEdit();
    }

    // v2 only. Clamped and snapped to the 0.05 grid here, so typing 0.75 or 0.9 lands on a
    // step the node accepts instead of an arbitrary float.
    function applyStrengthInput(guide, raw) {
        let strength;
        try {
            strength = normalizeStrength(raw);
        } catch (error) {
            showLiveNote(`Invalid guide strength: ${error.message}`);
            syncDetail(guide);
            return;
        }
        mutate(patchGuide(doc.guides, guide.id, { strength }));
    }

    // The detail area is a list of labelled rows, not one long line. renderDetail builds the
    // rows and syncDetail refills them, so a drag updates exactly what the user can edit.
    function detailSpec(guide) {
        const range = timelineRange();
        const placed = isPlaced(guide);
        const rows = [
            { label: "Label", key: "label", value: guide.label || "Pending" },
            { label: "File name", key: "file", value: String(guide.asset.filename).split("/").pop() },
            {
                label: placed ? "Insert sec" : "Insert sec (unplaced)", key: "seconds", step: String(SECOND_STEP),
                title: "The second of the output where this reference is placed (snaps to whole frames)",
                value: placed ? formatSeconds(frameToSeconds(guide.frame_index, doc.fps), 3) : "",
            },
            {
                label: placed ? "Insert frame" : "Insert frame (unplaced)", key: "frames", step: "1",
                title: "The frame of the output where this reference is placed",
                value: placed ? String(Math.trunc(Number(guide.frame_index))) : "",
            },
        ];
        if (guide.kind === IMAGE_KIND) {
            if (perImageStrength) {
                rows.push({
                    label: "Guide strength", key: "strength", step: String(STRENGTH_STEP),
                    min: String(STRENGTH_MIN), max: String(STRENGTH_MAX),
                    title: "How strongly this image constrains the generated picture (0.00 - 1.00; the default 1.00 is the native behavior). "
                        + "Lower values give the picture more freedom and more room for motion and scene transitions; it is not a percentage of pixels kept. "
                        + "0.00 leaves this image out of this generation: the card, its position and this value are kept, but it is not decoded or added to conditioning.",
                    value: strengthOf(guide).toFixed(2),
                });
            }
            const meta = imageCache.get(mediaKeyOf(guide));
            const held = guideFramesFor(1);
            rows.push({
                label: "Reference info", key: "media",
                value: meta?.error ? meta.error
                    : (meta ? `Source ${meta.width}×${meta.height} · holds ${held} frames` : "Loading…"),
            });
            if (range.frames) {
                rows.push({ label: "Placeable range", key: "room", value: `frames 0 – ${range.frames - held} (video has ${range.frames} frames)` });
            }
            return rows;
        }
        const meta = audioMetaFor(guide);
        const status = audioStatus(meta);
        const trim = trimWindow(guide, metaSource(meta));
        const span = Number(currentSpans()[guide.id]) || 0;
        rows.push({ label: "Source in (s)", key: "in", step: String(SECOND_STEP), title: "Which part of the original recording to use (start)", value: formatSeconds(trim.startSeconds, 3) });
        rows.push({
            label: "Source out (s)", key: "out", step: String(SECOND_STEP),
            title: "Which part of the original recording to use (end); empty or 0 means up to the end",
            value: trim.endSeconds ? formatSeconds(trim.endSeconds, 3) : "",
        });
        rows.push({
            label: "Audio info", key: "audio",
            value: status.label + (meta?.sampleRate ? ` · ${meta.sampleCount} samples · ${meta.channels || "?"} ch` : ""),
        });
        rows.push({
            label: "Usable duration", key: "usable",
            value: status.confirmed ? `${formatSeconds(trim.durationSeconds, 3)}s · ${trim.sampleCount} samples` : "Audio info not confirmed yet; cannot compute",
        });
        const tail = Math.round(Math.trunc(Number(guide.frame_index)) + span);
        rows.push({
            label: "Output end", key: "tail",
            value: placed ? `Frame ${tail} (${formatSeconds(frameToSeconds(tail, doc.fps), 3)}s)` : "Unplaced",
        });
        if (range.frames) rows.push({ label: "Video length", key: "room", value: `${range.frames} frames` });
        return rows;
    }

    function renderDetail() {
        if (!root) return;
        releaseDetailPlayer();
        renderReferencePreview();
        els.detail.replaceChildren();
        const guide = selectedGuide();
        if (!guide) {
            els.detail.append(make("span", "amiao-h3guide-note", "Nothing selected"));
            return;
        }

        const head = make("div", "amiao-h3guide-detail-head");
        head.append(
            make("strong", "amiao-h3guide-detail-id", guide.label || ""),
            make("span", "amiao-h3guide-note", `${guide.kind === AUDIO_KIND ? "Audio" : "Image"} · ${String(guide.asset.filename).split("/").pop()}`),
        );
        const actions = make("div", "amiao-h3guide-detail-actions");
        const toggle = make("button", `ahr-btn amiao-h3guide-act amiao-h3guide-action-toggle ${guide.enabled === false ? "is-enable" : "is-disable"}`, guide.enabled === false ? "Enable" : "Disable");
        toggle.title = "Disabling keeps this entry, its trim and time, but it will not run";
        toggle.onclick = (event) => {
            event.stopPropagation();
            const next = patchGuide(doc.guides, guide.id, { enabled: guide.enabled === false });
            if (!tryQuota(next, guide.kind)) return;
            mutate(next);
        };
        actions.appendChild(toggle);
        // Disable is not the same as taking a card off the timeline. Remove from timeline clears frame_index
        // only - the record, its crop and its enabled state stay, and the card returns to the
        // pool. The same slot becomes Place while the card is in the pool, so the action row
        // never gains or loses a button and the neighbouring buttons do not change width.
        const placed = guide.frame_index !== null && guide.frame_index !== undefined;
        const place = make("button", "amiao-h3guide-act amiao-h3guide-action-place", placed ? "Remove from timeline" : "Place");
        place.title = placed
            ? "Take it off the timeline and back to the card pool as unplaced; the entry, trim and enabled state are kept"
            : "Place in the next free slot (you can also drag the card or a track marker onto the timeline)";
        place.onclick = (event) => {
            event.stopPropagation();
            if (!placed) {
                placeGuideOnTimeline(guide);
                return;
            }
            mutate(patchGuide(doc.guides, guide.id, { frame_index: null }));
        };
        actions.appendChild(place);
        const drop = tool("trash", "Delete", "is-danger amiao-h3guide-action-delete");
        drop.title = "Delete this Guide (same as Delete in the card pool)";
        drop.onclick = (event) => {
            event.stopPropagation();
            const current = actions.querySelector(".ahr-clear-confirm");
            if (current) { current.querySelector("button")?.focus(); return; }
            const confirm = make("div", "ahr-clear-confirm");
            const yes = make("button", "ahr-btn is-danger-solid", "Confirm delete");
            const no = make("button", "ahr-btn", "Cancel");
            const dismiss = () => { confirm.remove(); drop.focus(); };
            no.onclick = dismiss;
            yes.onclick = () => mutate(removeGuide(doc.guides, guide.id));
            confirm.addEventListener("keydown", key => {
                if (key.key !== "Escape") return;
                key.preventDefault();
                key.stopPropagation();
                dismiss();
            });
            confirm.append(make("span", "ahr-clear-text", `Delete ${guide.label}?`), yes, no);
            actions.append(confirm);
            no.focus();
        };
        const replace = make("button", "amiao-h3guide-act amiao-h3guide-action-replace", "Replace file");
        replace.onclick = () => {
            pendingReplaceId = guide.id;
            (guide.kind === AUDIO_KIND ? els.audioInput : els.imageInput).click();
        };
        const copy = make("button", "amiao-h3guide-act amiao-h3guide-action-copy", "Duplicate");
        copy.onclick = () => mutate(duplicateGuide(doc.guides, guide.id));
        actions.append(replace, copy, drop);
        if (guide.kind === AUDIO_KIND) {
            // Previewing is the card's job when the card is on screen; the detail area only
            // owns its own player when the selection came from the other lane.
            const play = make("button", "amiao-h3guide-act amiao-h3guide-action-play", "▶ Play current trim");
            play.title = "Plays only the part that will be output: the source trim decides which part of the recording is used, the insert time decides where it goes in the video";
            const onCard = cardEls.get(guide.id)?.querySelector(".amiao-h3guide-play");
            if (onCard) play.onclick = (event) => { event.stopPropagation(); onCard.click(); };
            else wirePlayer(play, guide);
            actions.appendChild(play);
        }
        head.appendChild(actions);
        els.detail.appendChild(head);

        const fields = make("div", "amiao-h3guide-fields");
        const advanced = make("details", "amiao-h3guide-advanced-strength");
        advanced.open = strengthExpanded;
        advanced.append(make("summary", null, "Advanced: condition strength · current image"));
        advanced.addEventListener("toggle", () => { strengthExpanded = advanced.open; });
        for (const row of detailSpec(guide)) {
            const box = make("div", "amiao-h3guide-field");
            box.append(make("span", "amiao-h3guide-flabel", row.label));
            if (row.step !== undefined) {
                const input = make("input", "amiao-h3guide-num");
                input.type = "number";
                input.step = row.step;
                input.min = row.min !== undefined ? row.min : "0";
                input.max = row.max !== undefined ? row.max : "";
                input.dataset.key = row.key;
                if (row.title) input.title = row.title;
                input.value = row.value;
                input.addEventListener("change", () => onDetailInput(guide, row.key, input.value));
                box.appendChild(input);
                if (row.key === "strength") {
                    box.classList.add("amiao-h3guide-field-strength");
                    const controls = make("div", "amiao-h3guide-strength-controls");
                    const slider = make("input", "amiao-h3guide-strength-range");
                    slider.type = "range";
                    slider.min = String(STRENGTH_MIN);
                    slider.max = String(STRENGTH_MAX);
                    slider.step = String(STRENGTH_STEP);
                    slider.value = row.value;
                    slider.dataset.strengthRange = "";
                    slider.title = row.title;
                    slider.setAttribute("aria-label", "Image guide strength");
                    const presets = make("div", "amiao-h3guide-strength-presets");
                    const syncPresets = (raw) => {
                        const value = Number(raw);
                        for (const button of presets.children) {
                            const active = Math.abs(Number(button.dataset.strength) - value) < 0.001;
                            button.classList.toggle("active", active);
                            button.setAttribute("aria-pressed", String(active));
                        }
                    };
                    for (const preset of [
                        { value: 1, label: "Native 1.00", title: "Use the native image Guide behavior" },
                        { value: 0.8, label: "0.80", title: "Loosen the constraint of this image" },
                        { value: 0.6, label: "0.60", title: "Give motion and scene transitions more room" },
                        { value: 0, label: "Off 0.00", title: "Keep the card and its time position, but do not encode it or add it to conditioning" },
                    ]) {
                        const button = make("button", "amiao-h3guide-act amiao-h3guide-strength-preset", preset.label);
                        button.type = "button";
                        button.dataset.strength = String(preset.value);
                        button.title = preset.title;
                        button.onclick = (event) => {
                            event.stopPropagation();
                            applyStrengthInput(guide, preset.value);
                        };
                        presets.appendChild(button);
                    }
                    slider.addEventListener("input", () => {
                        input.value = Number(slider.value).toFixed(2);
                        syncPresets(slider.value);
                    });
                    slider.addEventListener("change", () => applyStrengthInput(guide, slider.value));
                    syncPresets(row.value);
                    controls.append(slider, presets);
                    box.appendChild(controls);
                }
            } else {
                const value = make("div", "amiao-h3guide-fvalue", row.value);
                value.dataset.key = row.key;
                box.appendChild(value);
            }
            if (row.key === "strength") {
                box.querySelector(".amiao-h3guide-flabel").textContent = "Condition strength · current image";
                advanced.appendChild(box);
            } else fields.appendChild(box);
        }
        els.detail.appendChild(fields);
        if (guide.kind === IMAGE_KIND) {
            if (perImageStrength) els.detail.appendChild(advanced);
        }
        els.detail.appendChild(actions);
    }

    function onDetailInput(guide, key, value) {
        if (key === "seconds" || key === "frames") {
            applyTimeInput(guide, value, key === "seconds" ? "seconds" : "frames");
            return;
        }
        if (key === "strength") {
            applyStrengthInput(guide, value);
            return;
        }
        if (key === "in" || key === "out") {
            const read = (name) => els.detail.querySelector(`.amiao-h3guide-num[data-key="${name}"]`)?.value;
            applyTrimSeconds(guide, read("in"), read("out"));
        }
    }

    function syncDetail(guide) {
        if (!root || !guide || doc.view_state.selected_id !== guide.id) return;
        for (const row of detailSpec(guide)) {
            const field = els.detail.querySelector(`[data-key="${row.key}"]`);
            if (!field) continue;
            if (field.tagName === "INPUT") {
                if (document.activeElement !== field) field.value = row.value;
            } else {
                field.textContent = row.value;
            }
        }
        if (guide.kind === IMAGE_KIND && perImageStrength) {
            const strength = strengthOf(guide);
            const slider = els.detail.querySelector("[data-strength-range]");
            if (slider && document.activeElement !== slider) slider.value = strength.toFixed(2);
            for (const button of els.detail.querySelectorAll("[data-strength]")) {
                const active = Math.abs(Number(button.dataset.strength) - strength) < 0.001;
                button.classList.toggle("active", active);
                button.setAttribute("aria-pressed", String(active));
            }
        }
    }

    // ---------- G. validation footer ----------
    // Every message names the card it is about, so each one is a button that switches
    // tab, selects the card and scrolls to it.
    // Which audio files already have confirmed metadata. The footer needs this because an
    // empty problem list is only "passed" when the derived checks could actually run.
    function readyAudioKeys() {
        const keys = new Set();
        for (const [key, meta] of audioCache) {
            if (meta?.sampleRate && meta?.sampleCount) keys.add(key);
        }
        return keys;
    }

    function renderFooter() {
        if (!root) return;
        els.foot.replaceChildren();
        els.foot.classList.remove("ok", "pending");
        if (parseError) {
            // Unreadable list: the panel works on an empty document, but the original text is
            // still in the widget until the user chooses. Replacing it must be their decision.
            els.foot.append(make("span", null, `The Guide list cannot be read: ${parseError}. An empty list is shown and the original content is kept for now; you can also choose to continue with an empty list.`));
            const reset = make("button", "amiao-h3guide-error", "Continue with empty list");
            reset.title = "Overwrites the original content; edits are only saved after this";
            reset.onclick = () => resetDocumentToEmpty();
            els.foot.appendChild(reset);
            return;
        }
        const state = validationState(currentProblems(), pendingAudioCount(doc.guides, readyAudioKeys()));
        if (state.level === "pending") {
            els.foot.classList.add("pending");
            els.foot.append(make("span", null, state.text));
            return;
        }
        if (state.level === "ok") {
            els.foot.classList.add("ok");
            els.foot.append(make("span", null, "Valid"));
            return;
        }
        for (const text of state.problems) {
            const guide = doc.guides.find(item => problemsForGuide([text], item).length);
            const button = make("button", "amiao-h3guide-error", text);
            button.title = guide ? "Click to jump to this card" : "";
            button.onclick = () => {
                if (!guide) return;
                setTab(guide.kind);
                select(guide.id);
                cardEls.get(guide.id)?.scrollIntoView({ block: "center", behavior: "smooth" });
            };
            els.foot.appendChild(button);
        }
    }

    let noteTimer;

    function showLiveNote(text) {
        if (!root) return;
        clearTimeout(noteTimer);
        const feedback = els.feedback;
        feedback.textContent = text;
        feedback.classList.add("is-visible");
        noteTimer = setTimeout(() => {
            feedback.classList.remove("is-visible");
            feedback.textContent = "";
        }, 3000);
    }

    // A committed edit does not rebuild the pool: the card that was typed into keeps its
    // focus, and only the derived views are redrawn.
    function commitEdit() {
        writeDoc({ dirty: true });
        for (const guide of doc.guides) syncCardTime(guide);
        if (root) {
            // A trim change moves the waveform window, so the audio cards repaint with it.
            for (const [id, card] of cardEls) {
                const other = guideById(id);
                if (other?.kind === AUDIO_KIND) paintCardAudio(card, other);
            }
            renderTimeline();
            renderDetail();
            renderFooter();
        }
        renderSummary();
    }

    function refreshSelection() {
        for (const [id, card] of cardEls) {
            const guide = guideById(id);
            if (guide) updateCardState(card, guide);
        }
        for (const surface of [editorSurface, nodeSurface]) {
            if (!surface) continue;
            if (surface === editorSurface && !root) continue;
            if (surface === nodeSurface && !stripOn) continue;
            for (const item of surface.laneItems) {
                item.el.classList.toggle("selected", item.guide.id === doc.view_state.selected_id);
            }
            paintLocation(surface);
            applyScroll(surface);
        }
        if (root) renderDetail();
    }

    // ---------- the node summary ----------
    // Fixed height, always the same shape: the summary is text, and nothing here can
    // make the node grow. The node surface below fills whatever the panel still has.
    function renderSummary() {
        const range = timelineRange();
        const counts = guideStatusCounts(doc.guides, perImageStrength);
        const active = counts.images + counts.audios;
        const validation = validationState(currentProblems(), pendingAudioCount(doc.guides, readyAudioKeys()));
        const [label, severity] = summaryStatus({
            unreadable: parseError, validation, active,
            inactive: counts.unplaced + counts.disabled + counts.muted,
        });
        const status = make("span", `ahg-chip ${severity}`, label);
        status.title = parseError || validation.problems.join("\n") ||
            `Unplaced ${counts.unplaced} · disabled ${counts.disabled}${perImageStrength ? ` · strength 0: ${counts.muted}` : ""}`;
        const image = make("span", "ahg-chip is-image", `Images ${counts.images}`);
        const audio = make("span", "ahg-chip is-audio", `Audio ${counts.audios}`);
        const duration = make("span", "ahg-chip", range.frames
            ? `${formatSeconds(frameToSeconds(range.frames, doc.fps), 2)}s / ${range.frames} frames`
            : "Duration unknown");
        duration.title = range.label ? `${range.label} · ${doc.fps} FPS` : `${doc.fps} FPS`;
        nodeFooter.replaceChildren(image, audio, duration, status, quickRelease);
        scheduleStrip();
    }

    // ---------- the node surface ----------
    // Drawing it is a two-step decision: first whether the panel still has room for the two
    // lanes at their floor (an absolute check, never a CSS guess, and never a write to
    // node.size), then the render itself. Once it is on, a width change re-renders it,
    // because fit-to-width means every pixel is a scale change.

    function scheduleStrip() {
        if (stripFrame) return;
        stripFrame = requestAnimationFrame(() => {
            stripFrame = 0;
            fitStrip();
        });
    }

    // Two conditions, and the user's choice is the first one: the button has to be on and
    // the panel has to really have room for both lanes. That height check is absolute
    // (measured pixels, never a CSS guess) and it never writes node.size - a node that is
    // too short simply hides the helper view. Applying the heights is part of the same call:
    // the panel size is the only reason the requested lane heights would ever change.
    function fitStrip() {
        syncReleaseControls();
        const wanted = doc.view_state.strip_open === true;
        strip.classList.toggle("amiao-h3guide-strip-off", !wanted);
        const fits = wanted && applyStripHeights();
        stripBtn.setAttribute("aria-pressed", String(wanted));
        stripBtn.title = wanted ? "Hide node timeline" : "Show node timeline";
        stripBtn.setAttribute("aria-label", stripBtn.title);
        stripBtn.firstChild.className = wanted ? "pi pi-eye-slash" : "pi pi-eye";
        for (const [value, button] of densityButtons) {
            const active = value === (doc.view_state.strip_density || "large");
            button.setAttribute("aria-pressed", String(active));
            button.classList.toggle("active", active);
        }
        stripBody.classList.toggle("amiao-h3guide-strip-body-off", !fits);
        stripHint.hidden = fits;
        const next = wanted && fits;
        stripOn = next;
        if (stripOn) {
            renderSurface(nodeSurface);
            if (!root) void loadStripAudio();
        }
    }

    function renderAll() {
        renderSummary();
        if (!root) return;
        els.syncPreview();
        const release = doc.keyframe_release || { enabled: false, threshold: 0.9 };
        els.releaseEnabled.checked = release.enabled;
        els.releaseThreshold.disabled = !release.enabled;
        if (document.activeElement !== els.releaseThreshold) els.releaseThreshold.value = String(release.threshold);
        renderTimeline();
        renderPool();
        renderDetail();
        renderFooter();
        syncReleaseControls();
    }

    // ---------- wiring ----------
    openBtn.onclick = (event) => {
        event.stopPropagation();
        if (root) closeEditor();
        else openEditor();
    };
    stripBtn.onclick = (event) => {
        event.stopPropagation();
        doc.view_state.strip_open = doc.view_state.strip_open !== true;
        writeDoc({ dirty: false });
        fitStrip();
        renderSummary();
    };
    refreshBtn.onclick = (event) => {
        event.stopPropagation();
        audioCache.clear();
        imageCache.clear();
        doc = readDoc();
        renderSummary();
        if (root) renderAll();
    };

    // The duration box is what the ruler is drawn from before anything has been run, so typing
    // into it has to redraw the ruler and the placement checks straight away rather than on the
    // next Refresh. The node's own callback still runs first - this only adds a repaint.
    const lengthWidget = node.widgets?.find((item) => item.name === "length_seconds");
    if (lengthWidget) {
        const innerLengthCallback = lengthWidget.callback;
        lengthWidget.callback = function (value, ...rest) {
            const result = innerLengthCallback?.apply(this, [value, ...rest]);
            renderSummary();
            if (root) renderAll();
            return result;
        };
    }

    // The three hooks the extension entry point calls: reopening a workflow, a finished
    // run, and a removed node.
    node._h3guideReload = () => {
        doc = readDoc();
        editHistory.reset(doc);
        syncHistoryButtons();
        renderSummary();
        if (root) renderAll();
    };
    let durationRefreshQueued = false;
    node._h3guideDurationChanged = () => {
        if (durationRefreshQueued) return;
        durationRefreshQueued = true;
        queueMicrotask(() => {
            durationRefreshQueued = false;
            if (signal.aborted) return;
            renderSummary();
            if (!root) return;
            renderTimeline();
            renderDetail();
            renderFooter();
        });
    };
    window.addEventListener("amiaomiao-h3-guide-duration-changed", ({ detail }) => {
        if (detail && (detail === generationSettings() || detail === linkedNode(node, "latent"))) {
            node._h3guideDurationChanged();
        }
    }, { signal });
    node._h3guideResolved = (frames) => {
        const value = Math.max(0, Math.trunc(Number(frames) || 0));
        if (!value) return;
        doc = readDoc();
        doc.resolved_frame_count = value;
        doc.resolved_source = "run";
        writeDoc({ dirty: false });
        renderSummary();
        if (root) renderAll();
    };
    node._h3guideDispose = () => {
        closeEditor();
        endAllDragSessions();
        stripObserver?.disconnect();
        if (stripFrame) cancelAnimationFrame(stripFrame);
        stripFrame = 0;
        lifetime.abort();
    };

    // The node surface follows the node size; it never asks the node for one.
    let stripObserver = null;
    try {
        stripObserver = new ResizeObserver(() => scheduleStrip());
        stripObserver.observe(container);
        stripObserver.observe(stripHead);
    } catch (error) {
        console.warn("[H3 Guide Timeline] the node timeline cannot follow the node size:", error);
    }

    renderSummary();
}
