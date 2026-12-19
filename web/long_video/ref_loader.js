// Soft Luminous Studio UI for H3 Image Reference Loader (ref_image_0..8)
// and H3 Audio Reference Loader (ref_audio_0..2).
//
// Zero backend / widget / serialization changes:
//   - Reads/writes the exact hidden widgets (media_files, project_name, and for image:
//     target_megapixels, resampling_method, upscale_small_images) in their original order.
//   - Preserves all ref_state.js serialization, slot rules, replace-in-place, audio trim,
//     and shared project preset libraries (openLibraryBrowser + /amiaomiao_h3/lvm/ref_presets).

import { app } from "../../../scripts/app.js";
import { api } from "../../../scripts/api.js";
import { addPanel } from "./dom_panel.js";
import { imageMetadataPath, imageThumbnailUrl } from "./image_preview.js";
import { openLibraryBrowser } from "../refs/library_browser.js";
import {
    attachLegacyImageFallback,
    buildCardDeleteConfirm,
    buildLegacyRefsBanner,
    entryMatchesRecord,
    entryStorageKey,
    legacyFallbackViewUrl,
    postDeleteUnreferencedMedia,
    postRemoveCard,
    retargetProjectEntries,
    syncSavedEntryPaths,
} from "../refs/ref_storage_sync.js";
import {
    MAX_REF_AUDIOS, MAX_REF_IMAGES, addEntries, applyPreset, audioInfoLine,
    isSkipped, mediaKey, mediaKind, parseMedia, pickPresetEntries, removeEntry,
    replaceEntry, resolveTrim, restoreAll, serializeMedia, sizeLine, slotName,
    slotTitle, splitEntries, trimRange,
} from "./ref_state.js";

try {
    const sheets = [
        ["amiaomiao-h3-refs-style", "../refs/refs.css?v=20261207c"],
        ["amiaomiao-h3-ui-theme-style", "../refs/ui_theme.css?v=20261207a"],
        ["amiaomiao-amiao-h3ref-styles", "./ref_loader.css?v=20261127y"],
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
    console.warn("[H3 Ref Loader] CSS injection failed:", error);
}

const IMAGE_NODE = "AmiaomiaoH3_H3 Image Reference Loader";
const AUDIO_NODE = "AmiaomiaoH3_H3 Audio Reference Loader";
const MEDIA_FIELD = "media_files";
const MP_FIELD = "target_megapixels";
const RESAMPLE_FIELD = "resampling_method";
const UPSCALE_FIELD = "upscale_small_images";
const PROJECT_FIELD = "project_name";
const DEFAULT_PROJECT = "H3_LVM";
const UPLOAD_ROOT = "amiaomiao-h3-refs";
const RESAMPLE_OPTIONS = ["Lanczos", "Bicubic", "Bilinear", "Nearest"];

const CARD_SCALE_MIN = 0.50;
const CARD_SCALE_MAX = 2.00;
const CARD_SCALE_STEP = 0.05;
const CARD_SCALE_DEFAULT = 1.00;

const peakCache = new Map();

function projectFolder(name) {
    const cleaned = String(name ?? "")
        .trim()
        .replace(/[\\/:*?"<>|\x00-\x1f]+/g, "_")
        .trim()
        .replace(/^\.+|\.+$/g, "");
    return cleaned || DEFAULT_PROJECT;
}

function normalizeCardScale(value) {
    const raw = Number(value);
    if (Number.isFinite(raw) && raw > 0) {
        const normalized = raw > 10 ? raw / 100 : raw;
        const clamped = Math.min(CARD_SCALE_MAX, Math.max(CARD_SCALE_MIN, normalized));
        return Math.round(clamped / CARD_SCALE_STEP) * CARD_SCALE_STEP;
    }
    return CARD_SCALE_DEFAULT;
}

function scalePercent(scale) {
    return `${Math.round(scale * 100)}%`;
}

function scaleProgress(scale) {
    return `${((scale - CARD_SCALE_MIN) / (CARD_SCALE_MAX - CARD_SCALE_MIN)) * 100}%`;
}

function formatSeconds(sec) {
    const val = Math.max(0, Number(sec) || 0);
    return `${val.toFixed(1)}s`;
}

function readLocalPref(key, fallback) {
    try {
        const stored = localStorage.getItem(key);
        return stored === null ? fallback : stored;
    } catch {
        return fallback;
    }
}

function writeLocalPref(key, value) {
    try { localStorage.setItem(key, String(value)); } catch { /* optional */ }
}

function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
}

function icon(name) {
    const node = el("i", `pi pi-${name}`);
    node.setAttribute("aria-hidden", "true");
    return node;
}

function iconButton(name, title, onClick, className = "") {
    const button = el("button", `ahr-icon-btn ${className}`.trim());
    button.type = "button";
    button.title = title;
    button.setAttribute("aria-label", title);
    button.append(icon(name));
    button.addEventListener("click", event => { event.stopPropagation(); onClick(event); });
    return button;
}

function textButton(label, iconName, onClick, className = "") {
    const button = el("button", `ahr-btn ${className}`.trim());
    button.type = "button";
    if (iconName) button.append(icon(iconName));
    button.append(el("span", "", label));
    button.addEventListener("click", event => { event.stopPropagation(); onClick(event); });
    return button;
}

// Reorder or move a card between active / parked blocks while preserving canonical order.
function placeEntryAt(entries, fromDeckIndex, targetSkip, targetGroupIndex, max) {
    const list = entries ?? [];
    if (fromDeckIndex < 0 || fromDeckIndex >= list.length) {
        return { ok: false, reason: "missing", entries: list };
    }
    const { active, parked } = splitEntries(list);
    const moving = list[fromDeckIndex];
    const wasSkipped = isSkipped(moving);
    const nextSkip = !!targetSkip;

    if (!nextSkip && wasSkipped && active.length >= max) {
        return { ok: false, reason: "full", entries: list };
    }

    const restActive = wasSkipped ? [...active] : active.filter((_, i) => i !== fromDeckIndex);
    const parkedFrom = fromDeckIndex - active.length;
    const restParked = wasSkipped ? parked.filter((_, i) => i !== parkedFrom) : [...parked];

    const updated = { ...moving };
    if (nextSkip) updated.skip = true;
    else delete updated.skip;

    const targetGroup = nextSkip ? restParked : restActive;
    const insertAt = Math.max(0, Math.min(targetGroup.length, Number.isFinite(targetGroupIndex) ? targetGroupIndex : targetGroup.length));
    targetGroup.splice(insertAt, 0, updated);

    return {
        ok: true,
        entries: [...restActive, ...restParked],
        key: mediaKey(updated),
        slot: nextSkip ? -1 : insertAt,
    };
}

function setAllEntriesSkip(entries, skip, max) {
    const { active, parked } = splitEntries(entries);
    if (skip) {
        if (!active.length) return { entries: [...entries], changed: 0, left: 0 };
        const moved = active.map(item => ({ ...item, skip: true }));
        return { entries: [...parked, ...moved], changed: active.length, left: 0 };
    }
    const result = restoreAll(entries, max);
    return { entries: result.entries, changed: result.restored, left: result.blocked };
}

const SPECS = {
    [IMAGE_NODE]: {
        kind: "image",
        noun: "image",
        brandTitle: "H3 Image Reference",
        brandTag: "9 direct slots",
        stageTitle: "Image reference slots",
        portsLabel: "ref_image_0..8",
        icon: "image",
        max: MAX_REF_IMAGES,
        panelH: 440,
        defaultW: 840,
        defaultH: 640,
        accept: "image/png,image/jpeg,image/webp,image/bmp,image/gif",
        uploadSubfolder: `${UPLOAD_ROOT}/image`,
        scaleKey: "amiaomiao-h3.refloader.image.scale",
        viewKey: "amiaomiao-h3.refloader.image.view",
    },
    [AUDIO_NODE]: {
        kind: "audio",
        noun: "audio",
        brandTitle: "H3 Audio Reference",
        brandTag: "3 direct slots",
        stageTitle: "Audio reference slots",
        portsLabel: "ref_audio_0..2",
        icon: "volume-up",
        max: MAX_REF_AUDIOS,
        panelH: 360,
        defaultW: 820,
        defaultH: 520,
        accept: "audio/*,.wav,.mp3,.m4a,.flac,.ogg,.opus",
        uploadSubfolder: `${UPLOAD_ROOT}/audio`,
        scaleKey: "amiaomiao-h3.refloader.audio.scale",
        viewKey: "amiaomiao-h3.refloader.audio.view",
    },
};

const LABELS = {
    media_files: "🎞 Reference list",
    target_megapixels: "🎯 Target pixels (MP)",
    resampling_method: "🔍 Resampling method",
    upscale_small_images: "↕ Upscale small images to target MP",
    project_name: "📦 Project library",
};

const TOOLTIPS = {
    media_files: "JSON list written by the card panel below; card order is the slot order of ref_image_0..8 / ref_audio_0..2.",
    target_megapixels: "Target pixel count per image (megapixels); each is scaled at its own aspect ratio and aligned to a 32-pixel grid.",
    resampling_method: "Resampling algorithm used for scaling: Lanczos / Bicubic / Bilinear / Nearest.",
    upscale_small_images: "On: small images are upscaled to the target MP. Off: small images keep their area and are only adjusted to a multiple of 32.",
    project_name: "Name of the linked reference project library; only paths and order are saved, original files are not copied.",
};

app.registerExtension({
    name: "Amiaomiao.H3.H3.LVM.RefLoaders",

    async beforeRegisterNodeDef(nodeType, nodeData) {
        const spec = SPECS[nodeData.name];
        if (!spec) return;

        const originalCreated = nodeType.prototype.onNodeCreated;
        nodeType.prototype.onNodeCreated = function () {
            const r = originalCreated ? originalCreated.apply(this, arguments) : undefined;
            try {
                translateWidgets(this);
                installRefPanel(this, spec);
            } catch (error) {
                console.warn("[H3 Ref Loader] panel setup failed (node still works):", error);
            }
            return r;
        };

        const originalConfigure = nodeType.prototype.configure;
        nodeType.prototype.configure = function (info) {
            const r = originalConfigure ? originalConfigure.apply(this, arguments) : undefined;
            this._h3lvmRefRefresh?.();
            return r;
        };

        const originalRemoved = nodeType.prototype.onRemoved;
        nodeType.prototype.onRemoved = function () {
            this._h3lvmRefDispose?.();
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

class RefLoaderPanel {
    constructor(node, spec) {
        this.node = node;
        this.spec = spec;
        this.disposed = false;
        this.entries = this.readEntries();
        this.activeProject = this.readProjectName();

        this.preset = null;
        this.presetRevision = undefined;
        this.presetSeq = 0;
        this.projectOperation = null;
        this.projectChoice = null;
        this.pendingImports = 0;

        this.sourceCache = new Map();
        this.planCache = new Map();
        this.audioDurations = new Map();
        this.audioMetaCache = new Map();
        this.expandedAudioDrawers = new Set();

        this.generation = 0;
        this.cardScale = normalizeCardScale(readLocalPref(spec.scaleKey, CARD_SCALE_DEFAULT));
        this.viewMode = spec.kind === "image"
            ? (readLocalPref(spec.viewKey, "grid") === "list" ? "list" : "grid")
            : (readLocalPref(spec.viewKey, "card") === "strip" ? "strip" : "card");

        this.pointerDragCleanup = null;
        this.suppressPreviewUntil = 0;
        this.flashKey = null;
        this.flashTimer = 0;
        this.toastTimer = 0;
        this.audio = null;
        this.previewAudioKey = null;
        this.previewAudioButton = null;
        this.audioPlayRaf = 0;
        this.preview = null;
        this.previewEscape = null;
        this.fileHoverTarget = null;
        this.pendingRender = false;
        this.sessionUploads = new Set();
        this.confirmDeleteKey = null;
        this.legacyBannerState = { confirmingLegacyDelete: false };

        this.root = el("div", "ahr ahr-hub h3rl-loader");
        this.root.tabIndex = -1;
        this.root.dataset.page = spec.kind;
        this.root.dataset.density = "custom";
        this.root.dataset.hideNotes = "1";

        // Hidden file inputs reused for add & replace-in-place
        this.addInput = el("input");
        this.addInput.type = "file";
        this.addInput.multiple = true;
        this.addInput.accept = spec.accept;
        this.addInput.style.display = "none";
        this.addInput.addEventListener("change", () => {
            const files = [...(this.addInput.files ?? [])];
            this.addInput.value = "";
            void this.addFiles(files);
        });

        this.replaceIndex = -1;
        this.replaceInput = el("input");
        this.replaceInput.type = "file";
        this.replaceInput.accept = spec.accept;
        this.replaceInput.style.display = "none";
        this.replaceInput.addEventListener("change", () => {
            const files = [...(this.replaceInput.files ?? [])];
            this.replaceInput.value = "";
            const index = this.replaceIndex;
            this.replaceIndex = -1;
            if (index >= 0 && files.length) void this.replaceWith(index, files[0]);
        });

        this.root.addEventListener("focusout", event => {
            if (this.pendingRender && !this.isTyping(event.relatedTarget)) {
                this.pendingRender = false;
                requestAnimationFrame(() => this.render());
            }
        });

        this.bindDrop();
        this.hideManagedWidgets();
        this.hookImageSettingWidgets();
        this.render();
        void this.refreshPreset();
    }

    widgetFor(name) {
        return this.node.widgets?.find(item => item.name === name);
    }

    isTyping(target = document.activeElement) {
        return !!target && this.root.contains(target) && target.matches?.("input:not([type=checkbox]):not([type=range]), textarea");
    }

    hideManagedWidgets() {
        const names = this.spec.kind === "image"
            ? [MEDIA_FIELD, PROJECT_FIELD, MP_FIELD, RESAMPLE_FIELD, UPSCALE_FIELD]
            : [MEDIA_FIELD, PROJECT_FIELD];
        for (const name of names) {
            const w = this.widgetFor(name);
            if (!w) continue;
            w.options = { ...w.options, hidden: true };
        }
    }

    hookImageSettingWidgets() {
        if (this.spec.kind !== "image") return;
        for (const field of [MP_FIELD, RESAMPLE_FIELD, UPSCALE_FIELD]) {
            const w = this.widgetFor(field);
            if (!w) continue;
            const orig = w.callback;
            w.callback = (...args) => {
                const res = orig?.apply(w, args);
                if (field !== RESAMPLE_FIELD) {
                    this.planCache.clear();
                    this.refreshAllImageSizes();
                }
                this.syncImageSettingControls();
                return res;
            };
        }
    }

    readEntries() {
        try {
            return parseMedia(this.widgetFor(MEDIA_FIELD)?.value, this.spec.max).entries;
        } catch (error) {
            console.warn("[H3 Ref Loader] media list is not readable:", error);
            return [];
        }
    }

    readProjectName() {
        const raw = String(this.widgetFor(PROJECT_FIELD)?.value ?? "").trim();
        return raw || DEFAULT_PROJECT;
    }

    writeProjectWidget(name) {
        this.activeProject = name || DEFAULT_PROJECT;
        const w = this.widgetFor(PROJECT_FIELD);
        if (w && w.value !== this.activeProject) {
            w.value = this.activeProject;
            w.callback?.(w.value);
        }
        this.node.setDirtyCanvas?.(true, true);
        this.node.graph?.setChanged?.();
    }

    commit(rerender = false) {
        const w = this.widgetFor(MEDIA_FIELD);
        if (w) {
            w.value = serializeMedia(this.entries);
            w.callback?.(w.value);
        }
        this.node.setDirtyCanvas?.(true, true);
        this.node.graph?.setChanged?.();
        if (rerender) this.render();
        else this.syncStatusUi();
    }

    currentMegapixels() {
        const raw = Number(this.widgetFor(MP_FIELD)?.value);
        return Number.isFinite(raw) ? raw : 0.25;
    }

    currentResample() {
        return String(this.widgetFor(RESAMPLE_FIELD)?.value || "Lanczos");
    }

    currentUpscale() {
        const val = this.widgetFor(UPSCALE_FIELD)?.value;
        return val === undefined ? false : Boolean(val);
    }

    setWidgetValue(name, value) {
        const w = this.widgetFor(name);
        if (!w) return;
        w.value = value;
        w.callback?.(value);
        this.node.setDirtyCanvas?.(true, true);
        this.node.graph?.setChanged?.();
    }

    url(path) {
        if (typeof api.apiURL === "function") return api.apiURL(path);
        if (typeof api.getFileUrl === "function") return api.getFileUrl(path);
        return path;
    }

    viewUrl(entry) {
        const query = new URLSearchParams({
            filename: entry.filename,
            subfolder: entry.subfolder || "",
            type: entry.type || "input",
        });
        return this.url(`/view?${query}`);
    }

    async fetchJson(path, options) {
        const response = await api.fetchApi(path, { cache: "no-store", ...options });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) {
            const err = new Error(data.error || `Request failed (HTTP ${response.status})`);
            err.status = response.status;
            err.data = data;
            throw err;
        }
        return data;
    }

    toast(message, error = false) {
        if (!this.statusEl) return;
        this.statusEl.textContent = message;
        this.statusEl.classList.toggle("is-error", error);
        this.statusEl.classList.add("is-visible");
        clearTimeout(this.toastTimer);
        this.toastTimer = setTimeout(() => this.statusEl?.classList.remove("is-visible"), 2800);
    }

    // ---------- Preset / Dirty Tracking ----------
    presetSerialized() {
        const list = pickPresetEntries(this.preset);
        if (!list.length) return "[]";
        try {
            return serializeMedia(applyPreset([], list, this.spec.max).entries);
        } catch {
            return "[]";
        }
    }

    presetDirtyState() {
        const hasDiskPreset = this.presetRevision !== null && this.presetRevision !== undefined;
        const diskEntries = pickPresetEntries(this.preset);
        const currentSig = serializeMedia(this.entries);
        const diskSig = this.presetSerialized();
        const dirty = hasDiskPreset
            ? currentSig !== diskSig
            : this.entries.length > 0;
        return {
            bound: hasDiskPreset,
            dirty,
            diskCount: diskEntries.length,
        };
    }

    syncStatusUi() {
        const { active, parked } = splitEntries(this.entries);
        const { bound, dirty, diskCount } = this.presetDirtyState();

        if (this.stageCountBadge) {
            this.stageCountBadge.textContent = `${active.length} / ${this.spec.max}`;
        }
        if (this.activeSlotValEl) {
            this.activeSlotValEl.textContent = `${active.length} / ${this.spec.max}`;
        }
        if (this.parkedSlotValEl) {
            this.parkedSlotValEl.textContent = `${parked.length} cards`;
        }
        if (this.projectStatusEl) {
            this.projectStatusEl.textContent = bound
                ? (dirty ? "Unsaved changes" : "Synced")
                : (this.entries.length ? "Not saved" : "Empty project");
        }
        if (this.projectSubCountEl) {
            this.projectSubCountEl.textContent = diskCount > 0
                ? `${this.entries.length} cards · library ${diskCount}`
                : `${this.entries.length} cards`;
        }
        if (this.projectDirtyPill) {
            this.projectDirtyPill.textContent = bound ? "Unsaved" : "Not saved";
            this.projectDirtyPill.hidden = !dirty;
        }
        if (this.projectSaveBtn) {
            this.projectSaveBtn.classList.toggle("is-warn-pulse", dirty);
            const span = this.projectSaveBtn.querySelector("span");
            if (span) span.textContent = dirty && bound ? "Save changes" : "Save library";
        }
    }

    async refreshPreset(project = this.activeProject) {
        const seq = ++this.presetSeq;
        try {
            const data = await this.fetchJson(
                `/amiaomiao_h3/lvm/ref_presets?strict=1&kind=${this.spec.kind}&project=${encodeURIComponent(project)}`
            );
            if (seq !== this.presetSeq || this.disposed || project !== this.activeProject) return;
            this.preset = data;
            this.presetRevision = data.revision ?? null;
        } catch (error) {
            if (seq !== this.presetSeq || this.disposed) return;
            this.preset = null;
            this.presetRevision = null;
        }
        this.syncStatusUi();
    }

    syncFromNodeConfigure() {
        const nextProject = this.readProjectName();
        if (nextProject !== this.activeProject) {
            this.activeProject = nextProject;
            this.preset = null;
            this.presetRevision = undefined;
        }
        this.entries = this.readEntries();
        this.planCache.clear();
        this.projectChoice = null;
        this.confirmDeleteKey = null;
        this.render();
        void this.refreshPreset(this.activeProject);
    }

    dispose() {
        this.disposed = true;
        this.projectOperation = null;
        this.cancelPointerDrag();
        this.closePreview();
        this.stopAudio();
        clearTimeout(this.toastTimer);
        clearTimeout(this.flashTimer);
    }

    // ---------- Main Render ----------
    render() {
        const railScrollTop = this.railScroll?.scrollTop ?? 0;
        const stageScrollTop = this.body?.scrollTop ?? 0;
        this.generation++;
        this.cancelPointerDrag();
        this.setFileHover();
        this.root.replaceChildren();

        this.root.dataset.page = this.spec.kind;
        this.root.dataset.compactCards = this.cardScale <= 0.75 ? "1" : "0";
        this.root.style.setProperty("--h3-card-scale", this.cardScale.toFixed(2));
        if (this.spec.kind === "image") this.root.dataset.imageView = this.viewMode;
        else this.root.dataset.audioLayout = this.viewMode;

        const split = el("div", "hub-split");

        // ===== Left Control Rail =====
        const rail = el("aside", "hub-rail");
        const railHead = el("div", "hub-rail-head");
        const brand = el("span", "hub-brand");
        brand.append(el("span", "hub-brand-dot"), el("span", "", this.spec.brandTitle));
        railHead.append(brand, el("span", "hub-brand-tag", this.spec.brandTag));

        this.railScroll = el("div", "hub-rail-scroll");
        this.railScroll.append(this.buildProjectBlock());
        if (this.spec.kind === "image") {
            this.railScroll.append(this.buildImageSettingsBlock());
        }
        this.railScroll.append(this.buildSlotOverviewBlock());

        // Left Rail Footer: Unified 50%-200% Free Card-Size Slider
        const railFoot = el("div", "hub-rail-foot");
        const scaleRow = el("div", "hub-scale-row");
        const scaleLabel = el("span", "hub-scale-lbl", "Card size");
        scaleLabel.title = "Drag to scale the cards on the right (double-click to reset to 100%)";
        const scaleSlider = el("input", "hub-scale-slider");
        scaleSlider.type = "range";
        scaleSlider.min = String(CARD_SCALE_MIN);
        scaleSlider.max = String(CARD_SCALE_MAX);
        scaleSlider.step = String(CARD_SCALE_STEP);
        scaleSlider.value = this.cardScale.toFixed(2);
        scaleSlider.style.setProperty("--slider-pct", scaleProgress(this.cardScale));
        scaleSlider.setAttribute("aria-label", "Card display size");
        scaleSlider.title = "Drag left/right to adjust card size (double-click to reset to 100%)";
        const scaleVal = el("button", "hub-scale-val", scalePercent(this.cardScale));
        scaleVal.type = "button";
        scaleVal.title = "Click to reset to 100%";

        const applyScale = (nextRaw, persist = false) => {
            const next = normalizeCardScale(nextRaw);
            this.cardScale = Number(next.toFixed(2));
            scaleSlider.value = this.cardScale.toFixed(2);
            scaleSlider.style.setProperty("--slider-pct", scaleProgress(this.cardScale));
            scaleVal.textContent = scalePercent(this.cardScale);
            scaleVal.classList.toggle("is-default", Math.abs(this.cardScale - CARD_SCALE_DEFAULT) < 0.001);
            this.root.style.setProperty("--h3-card-scale", this.cardScale.toFixed(2));
            this.root.dataset.compactCards = this.cardScale <= 0.75 ? "1" : "0";
            if (this.spec.kind === "audio") requestAnimationFrame(() => this.drawWaveforms());
            if (persist) writeLocalPref(this.spec.scaleKey, this.cardScale.toFixed(2));
        };
        scaleVal.classList.toggle("is-default", Math.abs(this.cardScale - CARD_SCALE_DEFAULT) < 0.001);
        scaleSlider.addEventListener("pointerdown", event => event.stopPropagation());
        scaleSlider.addEventListener("input", () => applyScale(scaleSlider.value, false));
        scaleSlider.addEventListener("change", () => applyScale(scaleSlider.value, true));
        scaleSlider.addEventListener("dblclick", () => applyScale(CARD_SCALE_DEFAULT, true));
        scaleLabel.addEventListener("dblclick", () => applyScale(CARD_SCALE_DEFAULT, true));
        scaleVal.addEventListener("click", () => applyScale(CARD_SCALE_DEFAULT, true));

        scaleRow.append(scaleLabel, scaleSlider, scaleVal);
        railFoot.append(scaleRow);
        rail.append(railHead, this.railScroll, railFoot);

        // ===== Right Pure Asset Stage =====
        const main = el("div", "hub-main");
        main.append(this.buildStageBar());

        this.body = el("div", "hub-stage-scroll");
        this.body.inert = !!this.projectOperation;
        this.body.setAttribute("aria-busy", String(!!this.projectOperation));
        if (this.projectChoice) this.body.append(this.renderProjectChoice());
        const legacyBanner = buildLegacyRefsBanner({
            fetchJson: (path, options) => this.fetchJson(path, options),
            toast: (msg, err) => this.toast(msg, err),
            onChanged: () => { if (!this.disposed) this.render(); },
            state: this.legacyBannerState,
        });
        if (legacyBanner) this.body.append(legacyBanner);
        this.body.append(...this.renderZones());
        main.append(this.body);

        split.append(rail, main);
        this.statusEl = el("div", "ahr-toast");
        this.statusEl.setAttribute("role", "status");
        this.root.append(split, this.statusEl, this.addInput, this.replaceInput);

        this.syncStatusUi();
        this.railScroll.scrollTop = railScrollTop;
        this.body.scrollTop = stageScrollTop;

        if (this.spec.kind === "image") {
            for (const [deckIndex, entry] of this.entries.entries()) {
                void this.fillImageCard(entry, deckIndex);
            }
        } else {
            requestAnimationFrame(() => this.drawWaveforms());
        }
    }

    eyebrow(titleText, rightText = "", withDot = true) {
        const row = el("div", "hub-eyebrow");
        const left = el("span", "hub-eyebrow-l");
        if (withDot) left.append(el("span", "hub-eyebrow-dot"));
        left.append(el("span", "", titleText));
        row.append(left);
        if (rightText !== undefined && rightText !== null) {
            row.append(el("span", "hub-eyebrow-r", rightText));
        }
        return row;
    }

    buildProjectBlock() {
        const noun = this.spec.noun;
        const { bound, dirty, diskCount } = this.presetDirtyState();

        const block = el("div", "hub-rail-block");
        const headRow = this.eyebrow(
            `${noun} project library`,
            bound ? (dirty ? "Unsaved changes" : "Synced") : (this.entries.length ? "Not saved" : "Empty project"),
            true
        );
        this.projectStatusEl = headRow.querySelector(".hub-eyebrow-r");
        block.append(headRow);

        const cardBtn = el("button", "hub-lib-card");
        cardBtn.type = "button";
        cardBtn.title = `Click to open the ${noun} project library (switch, cover preview, create, rename, delete)`;
        const thumb = el("span", "hub-lib-thumb");
        const firstImg = this.spec.kind === "image"
            ? (this.entries.find(e => !isSkipped(e)) || this.entries[0])
            : null;
        if (firstImg?.filename) {
            const img = el("img");
            img.src = imageThumbnailUrl(api, firstImg);
            img.alt = "";
            img.draggable = false;
            img.addEventListener("error", () => { thumb.replaceChildren(icon("image")); });
            thumb.append(img);
        } else {
            thumb.append(icon(this.spec.icon));
        }

        const info = el("span", "hub-lib-info");
        info.append(el("span", "hub-lib-name", this.activeProject));
        const sub = el("span", "hub-lib-sub");
        this.projectSubCountEl = el("span", "", diskCount > 0 ? `${this.entries.length} cards · library ${diskCount}` : `${this.entries.length} cards`);
        this.projectDirtyPill = el("span", "hub-dirty-pill", bound ? "Unsaved" : "Not saved");
        this.projectDirtyPill.hidden = !dirty;
        sub.append(this.projectSubCountEl, this.projectDirtyPill);
        info.append(sub);

        const chev = el("span", "hub-lib-chev");
        chev.append(icon("chevron-right"));
        cardBtn.append(thumb, info, chev);
        cardBtn.addEventListener("click", () => this.openLibrary());
        block.append(cardBtn);

        const actsWrap = el("div", "hub-lib-acts-wrap");
        const acts = el("div", "hub-lib-acts h3rl-lib-acts");
        const saveBtn = textButton(
            dirty && bound ? "Save changes" : "Save library",
            "save",
            () => void this.saveProjectPreset(),
            `hub-btn${dirty ? " is-warn-pulse" : ""}`
        );
        saveBtn.title = `Save the current ${noun} cards to the "${this.activeProject}" project preset (only paths, names and order are stored; shared with the H3 reference node)`;
        this.projectSaveBtn = saveBtn;

        const createBtn = iconButton("plus", `New ${noun} project`, () => this.showCreateProject(actsWrap), "hub-icon-btn");
        const reloadBtn = iconButton("refresh", "Refresh metadata / reload preset from project library", () => void this.onRefreshOrReloadClick(), "hub-icon-btn");
        const openFolderBtn = iconButton("folder-open", "Open the current project folder", () => void this.openLocalFolder(), "hub-icon-btn");

        acts.append(saveBtn, createBtn, reloadBtn, openFolderBtn);
        actsWrap.append(acts);
        block.append(actsWrap);
        return block;
    }

    buildImageSettingsBlock() {
        const block = el("div", "hub-rail-block");
        block.append(this.eyebrow("Image output settings", "Auto 32-align", true));
        const box = el("div", "hub-param-box");
        box.setAttribute("role", "group");
        box.setAttribute("aria-label", "Image output settings");

        // Row 1: Target Megapixels
        const rowMp = el("div", "hub-param-row");
        rowMp.title = "Target pixel count per image (megapixels); scaled at its own aspect ratio and aligned to 32 pixels";
        const unit = el("span", "hub-unit is-bare");
        const mpInput = el("input");
        mpInput.type = "number";
        mpInput.min = "0.02";
        mpInput.max = "8";
        mpInput.step = "0.01";
        mpInput.value = String(this.currentMegapixels());
        mpInput.setAttribute("aria-label", "Image target pixels (MP)");
        mpInput.addEventListener("change", () => {
            const value = Math.min(8, Math.max(0.02, Math.round((Number(mpInput.value) || 0.25) * 100) / 100));
            mpInput.value = String(value);
            this.setWidgetValue(MP_FIELD, value);
        });
        unit.append(mpInput);
        rowMp.append(el("span", "hub-param-lbl", "Target pixels (MP)"), unit);
        this.mpInputEl = mpInput;

        // Row 2: Resampling method
        const rowMethod = el("div", "hub-param-row");
        const methodSel = el("select", "ahr-select hub-param-select");
        methodSel.title = "Image resampling method";
        methodSel.setAttribute("aria-label", "Image resampling");
        for (const opt of RESAMPLE_OPTIONS) {
            const option = el("option", "", opt);
            option.value = opt;
            methodSel.append(option);
        }
        methodSel.value = this.currentResample();
        methodSel.addEventListener("change", () => this.setWidgetValue(RESAMPLE_FIELD, methodSel.value));
        rowMethod.append(el("span", "hub-param-lbl", "Resampling"), methodSel);
        this.resampleSelectEl = methodSel;

        // Row 3: Upscale small images
        const rowUp = el("div", "hub-param-row");
        rowUp.title = "On: images smaller than the target are upscaled to it\nOff: small images keep their size and are only adjusted to a multiple of 32";
        const toggle = el("label", "hub-toggle");
        const checkbox = el("input");
        checkbox.type = "checkbox";
        checkbox.checked = this.currentUpscale();
        checkbox.setAttribute("aria-label", "Upscale when below target");
        checkbox.addEventListener("change", () => this.setWidgetValue(UPSCALE_FIELD, checkbox.checked));
        toggle.append(checkbox, el("span", "hub-switch"));
        rowUp.append(el("span", "hub-param-lbl", "Upscale small"), toggle);
        this.upscaleCheckEl = checkbox;

        box.append(rowMp, rowMethod, rowUp);
        block.append(box);
        return block;
    }

    syncImageSettingControls() {
        if (this.mpInputEl && document.activeElement !== this.mpInputEl) {
            this.mpInputEl.value = String(this.currentMegapixels());
        }
        if (this.resampleSelectEl) {
            this.resampleSelectEl.value = this.currentResample();
        }
        if (this.upscaleCheckEl) {
            this.upscaleCheckEl.checked = this.currentUpscale();
        }
    }

    buildSlotOverviewBlock() {
        const { active, parked } = splitEntries(this.entries);
        const block = el("div", "hub-rail-block");
        block.append(this.eyebrow("Slot output mapping", this.spec.portsLabel, true));
        const box = el("div", "hub-param-box");

        const r1 = el("div", "hub-param-row");
        this.activeSlotValEl = el("strong", "h3rl-slot-val", `${active.length} / ${this.spec.max}`);
        r1.append(el("span", "hub-param-lbl", "Enabled slots"), this.activeSlotValEl);

        const r2 = el("div", "hub-param-row");
        this.parkedSlotValEl = el("strong", "h3rl-slot-val is-muted", `${parked.length} cards`);
        r2.append(el("span", "hub-param-lbl", "Disabled (kept)"), this.parkedSlotValEl);

        const noteText = this.spec.kind === "image"
            ? "Card order maps directly to the ref_image_0..8 outputs; drag cards to reorder, click for a large preview, empty slots output None."
            : "Card order maps directly to the ref_audio_0..2 outputs; no resampling or mixing, drag on the waveform to trim precisely.";
        const r3 = el("div", "hub-param-row is-note", noteText);

        box.append(r1, r2, r3);
        block.append(box);
        return block;
    }

    buildStageBar() {
        const { active } = splitEntries(this.entries);
        const bar = el("div", "hub-stage-bar");
        const left = el("div", "hub-stage-left");
        const title = el("span", "hub-stage-title");
        title.append(el("span", "", this.spec.stageTitle));
        this.stageCountBadge = el("span", "hub-stage-badge", `${active.length} / ${this.spec.max}`);
        title.append(this.stageCountBadge);
        left.append(title);

        if (this.spec.kind === "audio") {
            const tip = el("span", "hub-stage-tip", "Drag to trim · drag handles to fine-tune · double-click to reset");
            tip.title = "Hold and drag on the waveform to select the trim range; then drag the left/right handles to fine-tune or move it; double-click to reset to full length";
            left.append(tip);
        }

        const right = el("div", "hub-stage-actions");
        const viewSeg = el("div", "hub-seg hub-view-seg");
        viewSeg.setAttribute("role", "group");
        viewSeg.setAttribute("aria-label", `${this.spec.noun} view mode`);
        const modes = this.spec.kind === "image"
            ? [
                ["grid", "th-large", "Grid", "Compact image wall (unobstructed three-part cards, free drag sorting)"],
                ["list", "list", "List", "Horizontal strip list (filenames and output sizes at a glance)"],
            ]
            : [
                ["card", "th-list", "Standard", "Compact two-row audio cards (waveform and precise trim together)"],
                ["strip", "bars", "Minimal", "Minimal DAW track strips (trim drawer expands on demand)"],
            ];
        for (const [mode, iconName, label, tip] of modes) {
            const btn = el("button", "hub-view-btn");
            btn.type = "button";
            btn.title = tip;
            btn.setAttribute("aria-pressed", String(this.viewMode === mode));
            btn.append(icon(iconName), el("span", "", label));
            btn.addEventListener("click", () => {
                if (this.viewMode === mode) return;
                this.viewMode = mode;
                writeLocalPref(this.spec.viewKey, mode);
                this.render();
            });
            viewSeg.append(btn);
        }
        right.append(
            viewSeg,
            this.buildClearButton(),
            textButton(`Add ${this.spec.noun}`, "plus", () => this.addInput.click(), "hub-btn is-primary")
        );
        bar.append(left, right);
        return bar;
    }

    buildClearButton() {
        const total = this.entries.length;
        const noun = this.spec.noun;
        const button = iconButton("trash", `Clear all ${noun} cards (original files and project presets are kept)`, () => {
            const confirm = el("div", "ahr-clear-confirm");
            confirm.setAttribute("role", "group");
            confirm.setAttribute("aria-label", `Confirm clearing ${noun}`);
            const yes = textButton(`Clear ${total}`, "trash", () => {
                this.stopAudio();
                this.entries = [];
                this.commit(true);
                this.toast(`Cleared ${total} cards (original files and project presets were not deleted)`);
            }, "is-danger-solid");
            const no = textButton("Cancel", "", () => confirm.replaceWith(button));
            confirm.append(el("span", "ahr-clear-text", `Clear all ${noun}?`), yes, no);
            button.replaceWith(confirm);
            no.focus();
            confirm.addEventListener("keydown", event => {
                if (event.key === "Escape") { event.stopPropagation(); confirm.replaceWith(button); button.focus(); }
            });
        }, "hub-icon-btn is-danger");
        button.disabled = !total;
        return button;
    }

    // ---------- Zones ----------
    renderZones() {
        const { active, parked } = splitEntries(this.entries);
        const listClass = this.spec.kind === "image"
            ? (this.viewMode === "list" ? "hub-img-list" : "ahr-image-grid")
            : `hub-aud-list${this.viewMode === "strip" ? " is-strip" : ""}`;
        const wideAdd = this.spec.kind === "audio" || this.viewMode === "list";

        const renderItem = (entry, deckIndex, slot) => {
            if (this.spec.kind === "image") {
                return this.viewMode === "list"
                    ? this.imageRow(entry, deckIndex, slot)
                    : this.imageCard(entry, deckIndex, slot);
            }
            return this.viewMode === "strip"
                ? this.audioStrip(entry, deckIndex, slot, active.length)
                : this.audioCard(entry, deckIndex, slot, active.length);
        };

        const activeZone = el("div", "ahr-zone is-active");
        const activeHead = el("div", "ahr-zone-head");
        activeHead.append(
            el("span", "ahr-zone-dot"),
            el("span", "ahr-zone-title", `Enabled · outputs to ${this.spec.portsLabel}`),
            el("span", "ahr-zone-count", `${active.length} / ${this.spec.max}`)
        );
        if (active.length) {
            const off = textButton("Disable all", "pause", () => this.batchSkip(true), "ahr-zone-action is-disable");
            off.title = `Move all ${this.spec.noun} in the enabled zone to the disabled zone`;
            activeHead.append(off);
        }
        const activeList = el("div", listClass);
        for (const [slot, entry] of active.entries()) {
            activeList.append(renderItem(entry, slot, slot));
        }
        if (active.length < this.spec.max) {
            activeList.append(this.buildAddTile(wideAdd));
        }
        activeZone.append(activeHead, activeList);

        const parkedZone = el("div", `ahr-zone is-parked${parked.length ? "" : " is-empty"}`);
        const parkedHead = el("div", "ahr-zone-head");
        parkedHead.append(
            el("span", "ahr-zone-dot"),
            el("span", "ahr-zone-title", "Disabled · no output, no slot used"),
            el("span", "ahr-zone-count", parked.length ? `${parked.length} items` : "Drag cards here to disable")
        );
        if (parked.length) {
            const on = textButton("Enable all", "play", () => this.batchSkip(false), "ahr-zone-action is-enable");
            on.disabled = active.length >= this.spec.max;
            on.title = on.disabled
                ? `Enabled zone is full (${this.spec.max})`
                : `Enable ${this.spec.noun} from the disabled zone in order, up to ${this.spec.max}`;
            parkedHead.append(on);
        }
        parkedZone.append(parkedHead);
        if (parked.length) {
            const parkedList = el("div", listClass);
            for (const [parkedIdx, entry] of parked.entries()) {
                parkedList.append(renderItem(entry, active.length + parkedIdx, -1));
            }
            parkedZone.append(parkedList);
        }

        return [activeZone, parkedZone];
    }

    buildAddTile(wide) {
        const tile = el("button", `ahr-add-tile${wide ? " is-wide" : ""}`);
        tile.type = "button";
        tile.dataset.fileDrop = "";
        tile.append(
            icon(this.spec.icon),
            el("span", "ahr-add-label", `Add ${this.spec.noun}`),
            el("span", "ahr-add-hint", "Click to choose or drop files")
        );
        tile.addEventListener("click", () => this.addInput.click());
        return tile;
    }

    // ---------- Image Cards (Zero-Overlay 3-Band Grid + Horizontal List) ----------
    imageCard(entry, deckIndex, slot) {
        const parked = slot < 0;
        const key = mediaKey(entry);
        const port = parked ? "" : slotName("image", slot);
        const shortTag = parked ? "Off" : `P${slot + 1}`;
        const node = el("article", `ahr-card ahr-image-card hub-img-card${parked ? " is-skipped" : ""}${this.flashKey === key ? " is-flash" : ""}`);
        node.dataset.deckIndex = String(deckIndex);
        node.dataset.skip = String(parked);
        node.dataset.mediaKey = key;

        const preview = () => {
            if (Date.now() < this.suppressPreviewUntil) return;
            this.openPreview(this.viewUrl(entry), entry.label || entry.filename, legacyFallbackViewUrl(p => this.url(p), entry));
        };

        // Band 1: Top Nameplate Bar
        const head = el("div", "hub-img-head");
        const dragBadge = el("span", `hub-img-badge${parked ? " is-off" : ""}`);
        dragBadge.append(el("span", "hub-drag-dots", "⋮⋮"), el("span", "", shortTag));
        dragBadge.title = parked ? "Disabled · drag to the enabled zone to enable" : `${slotTitle("image", slot)} → ${port} · hold and drag to reorder`;
        this.bindPointerDrag(dragBadge, node, entry, deckIndex, parked, "grid");

        const name = el("input", "ahr-name hub-img-name");
        name.value = entry.label || "";
        name.placeholder = entry.filename || slotTitle("image", Math.max(0, slot));
        name.title = `${entry.filename}\nCustom card name (leave empty to show the filename; the port number does not change)`;
        name.maxLength = 60;
        name.setAttribute("aria-label", "Custom card name");
        name.addEventListener("change", () => this.setCardLabel(deckIndex, name.value, name));
        name.addEventListener("keydown", event => {
            event.stopPropagation();
            if (event.key === "Enter") { event.preventDefault(); name.blur(); }
            else if (event.key === "Escape") { name.value = entry.label || ""; name.blur(); }
        });
        head.append(dragBadge, name);

        // Band 2: Pure Unobstructed Image
        const media = el("div", "ahr-image-media hub-img-media");
        media.title = `${entry.label || entry.filename} (hold and drag to reorder / click to enlarge)`;
        const image = el("img");
        image.alt = entry.label || entry.filename;
        image.loading = "lazy";
        image.draggable = false;
        image.src = imageThumbnailUrl(api, entry);
        attachLegacyImageFallback(image, {
            primaryFallbackUrl: this.viewUrl(entry),
            legacyFallbackUrl: legacyFallbackViewUrl(p => this.url(p), entry),
        });
        media.append(image);
        media.addEventListener("click", preview);
        this.bindPointerDrag(media, node, entry, deckIndex, parked, "grid");

        // Band 3: Output Resolution + Port Pill & Actions
        const body = el("div", "hub-img-body");
        const dim = el("div", "hub-img-dim ahr-image-size");
        dim.dataset.deckIndex = String(deckIndex);
        dim.textContent = "Reading size…";

        const foot = el("div", "hub-img-foot");
        const portPill = el("span", `h3rl-port-pill${parked ? " is-off" : ""}`, parked ? "Disabled" : port);
        portPill.title = parked ? "Disabled: no output, no slot used" : `Output port: ${port}`;

        const acts = el("div", "hub-img-acts");
        const replaceBtn = el("button", "hub-tbtn is-replace");
        replaceBtn.type = "button";
        replaceBtn.title = "Replace with a new image (slot and custom name are kept)";
        replaceBtn.setAttribute("aria-label", "Replace image");
        replaceBtn.append(icon("refresh"));
        replaceBtn.addEventListener("click", event => { event.stopPropagation(); this.pickReplacement(deckIndex); });

        const toggleBtn = el("button", `hub-tbtn ${parked ? "is-enable" : "is-pause"}`, parked ? "Enable" : "Off");
        toggleBtn.type = "button";
        toggleBtn.title = parked ? "Enable: add to the output slots" : "Disable: keep the card, but with no output and no slot used";
        toggleBtn.setAttribute("aria-label", parked ? "Enable" : "Disable");
        toggleBtn.addEventListener("click", event => { event.stopPropagation(); this.toggleCardSkip(deckIndex, parked); });

        const delBtn = el("button", "hub-tbtn is-del", "×");
        delBtn.type = "button";
        delBtn.title = "Remove card (an unsaved card has its local file cleaned up; a saved one can optionally be deleted from the library too)";
        delBtn.setAttribute("aria-label", "Remove card");
        delBtn.addEventListener("click", event => { event.stopPropagation(); void this.dropCard(deckIndex); });

        acts.append(replaceBtn, toggleBtn, delBtn);
        foot.append(portPill, acts);
        body.append(dim, foot);
        node.append(head, media, body);
        if (this.confirmDeleteKey === key) {
            node.append(this.buildEntryDeleteConfirm(entry, deckIndex, true));
        }
        return node;
    }

    imageRow(entry, deckIndex, slot) {
        const parked = slot < 0;
        const key = mediaKey(entry);
        const port = parked ? "" : slotName("image", slot);
        const shortTag = parked ? "Off" : `P${slot + 1}`;
        const node = el("article", `ahr-card hub-img-row${parked ? " is-skipped" : ""}${this.flashKey === key ? " is-flash" : ""}`);
        node.dataset.deckIndex = String(deckIndex);
        node.dataset.skip = String(parked);
        node.dataset.mediaKey = key;

        const preview = () => {
            if (Date.now() < this.suppressPreviewUntil) return;
            this.openPreview(this.viewUrl(entry), entry.label || entry.filename, legacyFallbackViewUrl(p => this.url(p), entry));
        };

        const grip = el("div", "hub-row-grip", "⋮⋮");
        grip.title = "Hold and drag up/down to reorder, or drag into the disabled zone";
        grip.setAttribute("aria-label", "Drag to reorder");

        const thumb = el("div", "hub-row-thumb");
        thumb.title = `${entry.label || entry.filename} (click to enlarge / hold and drag to reorder)`;
        const image = el("img");
        image.alt = entry.label || entry.filename;
        image.loading = "lazy";
        image.draggable = false;
        image.src = imageThumbnailUrl(api, entry);
        attachLegacyImageFallback(image, {
            primaryFallbackUrl: this.viewUrl(entry),
            legacyFallbackUrl: legacyFallbackViewUrl(p => this.url(p), entry),
        });
        thumb.append(image, el("span", `hub-row-badge${parked ? " is-off" : ""}`, shortTag));
        thumb.addEventListener("click", preview);

        const fields = el("div", "hub-row-fields");
        const top = el("div", "hub-row-top");
        const name = el("input", "ahr-name hub-img-name");
        name.value = entry.label || "";
        name.placeholder = entry.filename || slotTitle("image", Math.max(0, slot));
        name.title = entry.filename || "";
        name.maxLength = 60;
        name.setAttribute("aria-label", "Custom card name");
        name.addEventListener("change", () => this.setCardLabel(deckIndex, name.value, name));
        name.addEventListener("keydown", event => {
            event.stopPropagation();
            if (event.key === "Enter") { event.preventDefault(); name.blur(); }
            else if (event.key === "Escape") { name.value = entry.label || ""; name.blur(); }
        });

        const portPill = el("span", `h3rl-port-pill is-inline${parked ? " is-off" : ""}`, parked ? "Disabled" : port);
        top.append(name, portPill);

        const sub = el("div", "h3rl-row-sub");
        const fileEl = el("span", "h3rl-row-file", entry.filename);
        fileEl.title = entry.filename;
        const dim = el("span", "h3rl-row-dim ahr-image-size", "Reading size…");
        dim.dataset.deckIndex = String(deckIndex);
        sub.append(fileEl, dim);
        fields.append(top, sub);

        const acts = el("div", "hub-row-acts");
        const replaceBtn = el("button", "ahr-btn hub-btn", "Replace");
        replaceBtn.type = "button";
        replaceBtn.title = "Replace with a new image (slot and custom name are kept)";
        replaceBtn.addEventListener("click", event => { event.stopPropagation(); this.pickReplacement(deckIndex); });

        const toggleBtn = el("button", `ahr-btn hub-btn${parked ? " is-accent" : ""}`, parked ? "Enable" : "Disable");
        toggleBtn.type = "button";
        toggleBtn.title = parked ? "Enable: add to the output slots" : "Disable: keep the card, but with no output and no slot used";
        toggleBtn.addEventListener("click", event => { event.stopPropagation(); this.toggleCardSkip(deckIndex, parked); });

        const delBtn = el("button", "ahr-icon-btn hub-icon-btn is-danger hub-row-del", "×");
        delBtn.type = "button";
        delBtn.title = "Remove card (an unsaved card has its local file cleaned up; a saved one can optionally be deleted from the library too)";
        delBtn.setAttribute("aria-label", "Remove card");
        delBtn.addEventListener("click", event => { event.stopPropagation(); void this.dropCard(deckIndex); });

        acts.append(replaceBtn, toggleBtn, delBtn);
        node.append(grip, thumb, fields, acts);
        if (this.confirmDeleteKey === key) {
            node.append(this.buildEntryDeleteConfirm(entry, deckIndex, false));
        }
        this.bindPointerDrag(grip, node, entry, deckIndex, parked, "vertical");
        this.bindPointerDrag(thumb, node, entry, deckIndex, parked, "vertical");
        return node;
    }

    // ---------- Image Size Planning (exact server planner) ----------
    async loadImageSource(entry) {
        const key = mediaKey(entry);
        if (this.sourceCache.has(key)) return this.sourceCache.get(key);
        let result;
        try {
            const response = await api.fetchApi(imageMetadataPath(entry), { cache: "no-store" });
            const data = await response.json().catch(() => ({}));
            const width = Number(data.width);
            const height = Number(data.height);
            result = response.ok && width > 0 && height > 0
                ? { width, height }
                : { error: data.error || "Failed to read image" };
        } catch {
            result = { error: "Failed to read image" };
        }
        this.sourceCache.set(key, result);
        return result;
    }

    async loadPlan(source, megapixels, upscale) {
        const key = `${source.width}x${source.height}|${megapixels}|${upscale ? 1 : 0}`;
        if (this.planCache.has(key)) return this.planCache.get(key);
        const res = await api.fetchApi(
            `/amiaomiao_h3/lvm/ref_plan?w=${encodeURIComponent(source.width)}&h=${encodeURIComponent(source.height)}&mp=${encodeURIComponent(megapixels)}&upscale=${upscale ? 1 : 0}`,
            { cache: "no-store" }
        );
        const plan = res.ok ? await res.json().catch(() => null) : { error: "Failed to compute size" };
        this.planCache.set(key, plan);
        return plan;
    }

    async fillImageCard(entry, deckIndex) {
        const at = this.generation;
        const source = await this.loadImageSource(entry);
        if (at !== this.generation || this.disposed) return;
        const setDim = (text, tip = text) => {
            const dim = this.root?.querySelector(`.ahr-image-size[data-deck-index="${deckIndex}"]`);
            if (!dim) return;
            dim.textContent = text;
            dim.title = `File: ${entry.filename}\n${tip}`;
        };
        if (source.error) {
            setDim(source.error);
            return;
        }
        const plan = await this.loadPlan(source, this.currentMegapixels(), this.currentUpscale());
        if (at !== this.generation || this.disposed) return;
        if (plan?.error) {
            setDim(plan.error);
            return;
        }
        setDim(sizeLine({ source, plan }), sizeLine({ source, plan, full: true }));
    }

    refreshAllImageSizes() {
        for (const [deckIndex, entry] of this.entries.entries()) {
            void this.fillImageCard(entry, deckIndex);
        }
    }

    // ---------- Audio Cards (DAW Scrub-to-Trim Waveform + Standard & Strip Layouts) ----------
    buildAudioWaveBox(entry, deckIndex, strip = false) {
        const key = mediaKey(entry);
        const waveWrap = el("div", strip ? "hub-wave-wrap is-strip" : "hub-wave-wrap");
        const wave = el("canvas", "ahr-wave");
        wave.dataset.deckIndex = String(deckIndex);
        wave.dataset.mediaKey = key;

        const sel = el("div", "hub-wave-sel");
        sel.hidden = true;
        const leftHandle = el("span", "hub-wave-handle is-left");
        leftHandle.dataset.trimEdge = "start";
        leftHandle.title = "Drag to adjust start";
        const rightHandle = el("span", "hub-wave-handle is-right");
        rightHandle.dataset.trimEdge = "end";
        rightHandle.title = "Drag to adjust end";
        sel.append(leftHandle, rightHandle);

        const timePill = el("span", "hub-wave-time ahr-audio-info");
        timePill.dataset.infoIndex = String(deckIndex);
        waveWrap.append(wave, sel, timePill);
        return { waveWrap, wave };
    }

    syncWaveSelection(waveWrap, total, entry) {
        const sel = waveWrap?.querySelector(".hub-wave-sel");
        if (!sel) return;
        if (!(total > 0)) {
            sel.hidden = true;
            waveWrap.classList.remove("is-trimmed");
            return;
        }
        const trim = trimRange(entry);
        const win = resolveTrim(total, trim.start, trim.duration) || { first: 0, last: total };
        const trimmed = win.first > 0.01 || win.last < total - 0.01;
        const leftPct = Math.max(0, Math.min(100, (win.first / total) * 100));
        const rightPct = Math.max(leftPct, Math.min(100, (win.last / total) * 100));
        sel.hidden = false;
        sel.style.left = `${leftPct}%`;
        sel.style.width = `${Math.max(0.5, rightPct - leftPct)}%`;
        sel.classList.toggle("is-trimmed", trimmed);
        waveWrap.classList.toggle("is-trimmed", trimmed);
    }

    bindWaveScrubTrim(waveWrap, canvas, deckIndex, onSyncUi) {
        const EDGE_HIT_PX = 12;
        const MIN_TRIM_SEC = 0.1;
        const round1 = value => Math.round(value * 10) / 10;

        const currentEntry = () => this.entries[deckIndex];

        const detectMode = (clientX, target) => {
            const entry = currentEntry();
            if (!entry) return "scrub";
            const total = this.audioDurations.get(mediaKey(entry));
            if (!total || !(total > 0)) return "scrub";
            const rect = waveWrap.getBoundingClientRect();
            if (!rect.width) return "scrub";
            const trim = trimRange(entry);
            const win = resolveTrim(total, trim.start, trim.duration) || { first: 0, last: total };
            const trimmed = win.first > 0.01 || win.last < total - 0.01;
            const leftPx = rect.left + (win.first / total) * rect.width;
            const rightPx = rect.left + (win.last / total) * rect.width;
            const distL = Math.abs(clientX - leftPx);
            const distR = Math.abs(clientX - rightPx);

            const edgeEl = target?.closest?.(".hub-wave-handle[data-trim-edge]");
            if (edgeEl) {
                if (distL <= EDGE_HIT_PX && distR <= EDGE_HIT_PX) return distL <= distR ? "start" : "end";
                return edgeEl.dataset.trimEdge === "start" ? "start" : "end";
            }
            if (distL <= EDGE_HIT_PX && distL <= distR) return "start";
            if (distR <= EDGE_HIT_PX) return "end";
            if (trimmed && clientX > leftPx && clientX < rightPx) return "move";
            return "scrub";
        };

        waveWrap.addEventListener("pointermove", event => {
            if (waveWrap.classList.contains("is-scrubbing")) return;
            waveWrap.dataset.hoverMode = detectMode(event.clientX, event.target);
        });
        waveWrap.addEventListener("pointerleave", () => {
            if (!waveWrap.classList.contains("is-scrubbing")) delete waveWrap.dataset.hoverMode;
        });

        waveWrap.addEventListener("dblclick", event => {
            event.preventDefault();
            event.stopPropagation();
            const entry = currentEntry();
            if (!entry) return;
            const trim = trimRange(entry);
            if (trim.start === 0 && trim.duration === 0) return;
            this.applyTrim(deckIndex, 0, 0, false);
            onSyncUi?.(currentEntry());
            void this.drawWaveform(canvas, currentEntry(), deckIndex);
            this.toast(`Reset trim of "${entry.label || entry.filename}" to full length`);
        });

        waveWrap.addEventListener("pointerdown", event => {
            if (event.button !== 0) return;
            const entry = currentEntry();
            if (!entry) return;
            const total = this.audioDurations.get(mediaKey(entry));
            if (!total || !(total > 0)) return;
            event.preventDefault();
            event.stopPropagation();
            this.cancelPointerDrag();

            const rect = waveWrap.getBoundingClientRect();
            if (!rect.width) return;
            const secAt = cx => Math.max(0, Math.min(total, ((cx - rect.left) / rect.width) * total));
            const startX = event.clientX;
            const t0 = secAt(startX);
            const mode = detectMode(startX, event.target);
            const initTrim = trimRange(entry);
            const orig = resolveTrim(total, initTrim.start, initTrim.duration) || { first: 0, last: total };
            const origOpenEnd = initTrim.duration === 0 && orig.last >= total - 0.05;
            const windowLen = Math.max(MIN_TRIM_SEC, orig.last - orig.first);
            const moveThreshold = mode === "scrub" ? 4 : 1;
            let moved = false;
            let draftStart = initTrim.start;
            let draftDuration = initTrim.duration;

            const teardown = () => {
                window.removeEventListener("pointermove", onMove, true);
                window.removeEventListener("pointerup", onUp, true);
                window.removeEventListener("pointercancel", onCancel, true);
                waveWrap.classList.remove("is-scrubbing");
                delete waveWrap.dataset.dragMode;
                this.pointerDragCleanup = null;
            };

            const applyAt = cx => {
                const t = secAt(cx);
                if (mode === "start") {
                    const maxStart = Math.max(0, orig.last - MIN_TRIM_SEC);
                    let nextStart = Math.max(0, Math.min(maxStart, t));
                    if (nextStart <= 0.05) nextStart = 0;
                    draftStart = round1(nextStart);
                    draftDuration = origOpenEnd ? 0 : Math.max(MIN_TRIM_SEC, round1(orig.last - draftStart));
                } else if (mode === "end") {
                    const minEnd = Math.min(total, orig.first + MIN_TRIM_SEC);
                    const nextEnd = Math.max(minEnd, Math.min(total, t));
                    draftStart = round1(orig.first);
                    draftDuration = nextEnd >= total - 0.05 ? 0 : Math.max(MIN_TRIM_SEC, round1(nextEnd - orig.first));
                } else if (mode === "move") {
                    const deltaSec = ((cx - startX) / rect.width) * total;
                    const maxStart = Math.max(0, total - windowLen);
                    let nextStart = Math.max(0, Math.min(maxStart, orig.first + deltaSec));
                    if (nextStart <= 0.05) nextStart = 0;
                    const nextEnd = Math.min(total, nextStart + windowLen);
                    draftStart = round1(nextStart);
                    draftDuration = nextEnd >= total - 0.05 && nextStart <= 0.05 ? 0 : Math.max(MIN_TRIM_SEC, round1(windowLen));
                } else {
                    const a = Math.min(t0, t);
                    const b = Math.max(t0, t);
                    draftStart = a <= 0.05 ? 0 : round1(a);
                    draftDuration = b >= total - 0.05 && draftStart === 0 ? 0 : Math.max(MIN_TRIM_SEC, round1(b - draftStart));
                }
                const previewEntry = { ...currentEntry(), start: draftStart, duration: draftDuration };
                onSyncUi?.(previewEntry);
                this.syncWaveSelection(waveWrap, total, previewEntry);
                void this.drawWaveform(canvas, previewEntry, deckIndex);
            };

            const onMove = e2 => {
                if (!moved) {
                    if (Math.abs(e2.clientX - startX) < moveThreshold) return;
                    moved = true;
                    waveWrap.classList.add("is-scrubbing");
                    waveWrap.dataset.dragMode = mode;
                }
                e2.preventDefault();
                e2.stopPropagation();
                applyAt(e2.clientX);
            };

            const onUp = () => {
                const didMove = moved;
                teardown();
                if (!didMove) return;
                this.applyTrim(deckIndex, draftStart, draftDuration, false);
                const saved = currentEntry();
                onSyncUi?.(saved);
                void this.drawWaveform(canvas, saved, deckIndex);
                const win = resolveTrim(total, draftStart, draftDuration);
                if (win) {
                    const verb = mode === "start" ? "Start adjusted:" : mode === "end" ? "End adjusted:" : mode === "move" ? "Selection moved:" : "Trim selected:";
                    this.toast(`${verb} ${formatSeconds(win.first)}–${formatSeconds(win.last)}`);
                }
            };

            const onCancel = () => {
                teardown();
                const saved = currentEntry();
                if (saved) {
                    onSyncUi?.(saved);
                    void this.drawWaveform(canvas, saved, deckIndex);
                }
            };

            this.pointerDragCleanup = teardown;
            window.addEventListener("pointermove", onMove, true);
            window.addEventListener("pointerup", onUp, true);
            window.addEventListener("pointercancel", onCancel, true);
        });
    }

    buildAudioTrimInput(entry, deckIndex, field, label, tip, canvas, onSyncUi) {
        const trim = trimRange(entry);
        const wrap = el("label", "hub-aud-unit");
        wrap.title = tip;
        const input = el("input");
        input.type = "number";
        input.step = "0.1";
        if (field === "duration") input.min = "0";
        input.value = String(trim[field] || 0);
        input.setAttribute("aria-label", label);
        input.addEventListener("change", () => {
            const val = Number(input.value);
            const ok = Number.isFinite(val) && (field === "start" || val >= 0);
            const nextStart = field === "start" ? (ok ? val : 0) : null;
            const nextDur = field === "duration" ? (ok ? val : 0) : null;
            this.applyTrim(deckIndex, nextStart, nextDur, false);
            const cur = this.entries[deckIndex];
            if (cur) {
                const t = trimRange(cur);
                input.value = String(t[field] || 0);
                onSyncUi?.(cur);
                void this.drawWaveform(canvas, cur, deckIndex);
            }
        });
        wrap.append(el("span", "hub-aud-unit-lbl", label), input, el("span", "hub-aud-unit-s", "s"));
        return { wrap, input };
    }

    audioCard(entry, deckIndex, slot, activeCountTotal) {
        const parked = slot < 0;
        const key = mediaKey(entry);
        const port = parked ? "" : slotName("audio", slot);
        const node = el("article", `ahr-card hub-aud-card hub-aud-s1${parked ? " is-skipped" : ""}${this.flashKey === key ? " is-flash" : ""}`);
        node.dataset.deckIndex = String(deckIndex);
        node.dataset.skip = String(parked);
        node.dataset.mediaKey = key;

        // Row 1: Grip + Play + Slot Badge + Name + Actions
        const r1 = el("div", "hub-aud-r1");
        const grip = el("div", "hub-row-grip hub-aud-grip", "⋮⋮");
        grip.title = "Hold and drag up/down to reorder, or drag into the disabled zone";
        grip.setAttribute("aria-label", "Drag to reorder");

        const play = this.audioPreviewButton(entry, deckIndex);

        const badge = el("span", `hub-aud-badge${parked ? " is-off" : ""}`, parked ? "Off" : port);
        badge.title = parked ? `File: ${entry.filename}\nDisabled` : `File: ${entry.filename}\nOutput port: ${port}`;

        const name = el("input", "ahr-name hub-img-name");
        name.value = entry.label || "";
        name.placeholder = entry.filename || slotTitle("audio", Math.max(0, slot));
        name.title = entry.filename || "";
        name.maxLength = 60;
        name.setAttribute("aria-label", "Custom audio name");
        name.addEventListener("change", () => this.setCardLabel(deckIndex, name.value, name));
        name.addEventListener("keydown", event => {
            event.stopPropagation();
            if (event.key === "Enter") { event.preventDefault(); name.blur(); }
            else if (event.key === "Escape") { name.value = entry.label || ""; name.blur(); }
        });

        const acts = el("div", "hub-row-acts");
        if (!parked) {
            const upBtn = el("button", "ahr-btn hub-btn hub-row-nudge", "↑");
            upBtn.type = "button";
            upBtn.title = "Move up";
            upBtn.disabled = slot <= 0;
            upBtn.addEventListener("click", event => { event.stopPropagation(); this.placeWithFeedback(deckIndex, false, slot - 1); });

            const downBtn = el("button", "ahr-btn hub-btn hub-row-nudge", "↓");
            downBtn.type = "button";
            downBtn.title = "Move down";
            downBtn.disabled = slot >= activeCountTotal - 1;
            downBtn.addEventListener("click", event => { event.stopPropagation(); this.placeWithFeedback(deckIndex, false, slot + 1); });
            acts.append(upBtn, downBtn);
        }

        const replaceBtn = el("button", "ahr-btn hub-btn", "Replace");
        replaceBtn.type = "button";
        replaceBtn.title = "Replace with new audio (slot and custom name are kept)";
        replaceBtn.addEventListener("click", event => { event.stopPropagation(); this.pickReplacement(deckIndex); });

        const toggleBtn = el("button", `ahr-btn hub-btn${parked ? " is-accent" : ""}`, parked ? "Enable" : "Disable");
        toggleBtn.type = "button";
        toggleBtn.title = parked ? "Enable: add to the output slots" : "Disable: keep the card, but with no output and no slot used";
        toggleBtn.addEventListener("click", event => { event.stopPropagation(); this.toggleCardSkip(deckIndex, parked); });

        const delBtn = el("button", "ahr-icon-btn hub-icon-btn is-danger hub-row-del", "×");
        delBtn.type = "button";
        delBtn.title = "Remove card (an unsaved card has its local file cleaned up; a saved one can optionally be deleted from the library too)";
        delBtn.setAttribute("aria-label", "Remove card");
        delBtn.addEventListener("click", event => { event.stopPropagation(); void this.dropCard(deckIndex); });

        acts.append(replaceBtn, toggleBtn, delBtn);
        r1.append(grip, play, badge, name, acts);

        // Row 2: Waveform + Trim Inputs + Reset
        const r2 = el("div", "hub-aud-r2");
        const { waveWrap, wave } = this.buildAudioWaveBox(entry, deckIndex, false);
        const trimGroup = el("div", "hub-aud-trim");
        const metaEl = el("div", "h3rl-aud-meta", "Reading audio info…");
        metaEl.dataset.metaIndex = String(deckIndex);

        const syncUi = cur => {
            if (!cur) return;
            const t = trimRange(cur);
            startCtl.input.value = String(t.start || 0);
            durCtl.input.value = String(t.duration || 0);
            this.updateAudioMetaLine(cur, deckIndex);
        };
        const startCtl = this.buildAudioTrimInput(entry, deckIndex, "start", "Start", "Trim start time (seconds; a negative value counts back from the end)", wave, syncUi);
        const durCtl = this.buildAudioTrimInput(entry, deckIndex, "duration", "Len", "Trim duration (seconds; 0 means up to the end)", wave, syncUi);
        const resetBtn = el("button", "ahr-btn hub-btn h3rl-aud-reset", "↺");
        resetBtn.type = "button";
        resetBtn.title = "Clear trim: output the whole audio";
        resetBtn.addEventListener("click", event => {
            event.stopPropagation();
            this.applyTrim(deckIndex, 0, 0, false);
            const cur = this.entries[deckIndex];
            syncUi(cur);
            void this.drawWaveform(wave, cur, deckIndex);
        });

        trimGroup.append(startCtl.wrap, durCtl.wrap, resetBtn);
        r2.append(waveWrap, trimGroup);
        this.bindWaveScrubTrim(waveWrap, wave, deckIndex, syncUi);

        const r3 = el("div", "hub-aud-r3");
        r3.append(metaEl);

        node.append(r1, r2, r3);
        if (this.confirmDeleteKey === mediaKey(entry)) {
            node.append(this.buildEntryDeleteConfirm(entry, deckIndex, false));
        }
        this.bindPointerDrag(grip, node, entry, deckIndex, parked, "vertical");
        return node;
    }

    audioStrip(entry, deckIndex, slot, activeCountTotal) {
        const parked = slot < 0;
        const key = mediaKey(entry);
        const open = this.expandedAudioDrawers.has(key);
        const port = parked ? "" : slotName("audio", slot);
        const node = el("article", `ahr-card hub-aud-card hub-aud-s2${parked ? " is-skipped" : ""}${this.flashKey === key ? " is-flash" : ""}`);
        node.dataset.deckIndex = String(deckIndex);
        node.dataset.skip = String(parked);
        node.dataset.mediaKey = key;

        const strip = el("div", "hub-aud-strip");
        const grip = el("div", "hub-row-grip hub-aud-grip", "⋮⋮");
        grip.title = "Hold and drag up/down to reorder, or drag into the disabled zone";
        grip.setAttribute("aria-label", "Drag to reorder");

        const play = this.audioPreviewButton(entry, deckIndex);

        const idCol = el("div", "hub-aud-idcol");
        const idTop = el("div", "hub-aud-idtop");
        const miniBadge = el("span", `hub-aud-badge is-mini${parked ? " is-off" : ""}`, parked ? "Off" : `A${slot + 1}`);
        miniBadge.title = parked ? `Disabled\nFile: ${entry.filename}` : `${port}\nFile: ${entry.filename}`;

        const name = el("input", "ahr-name hub-aud-mini-name");
        name.value = entry.label || "";
        name.placeholder = entry.filename || slotTitle("audio", Math.max(0, slot));
        name.title = entry.filename || "";
        name.maxLength = 60;
        name.setAttribute("aria-label", "Custom audio name");
        name.addEventListener("change", () => this.setCardLabel(deckIndex, name.value, name));
        name.addEventListener("keydown", event => {
            event.stopPropagation();
            if (event.key === "Enter") { event.preventDefault(); name.blur(); }
            else if (event.key === "Escape") { name.value = entry.label || ""; name.blur(); }
        });
        idTop.append(miniBadge, name);

        const metaEl = el("div", "h3rl-aud-meta", parked ? "Disabled" : port);
        metaEl.dataset.metaIndex = String(deckIndex);
        idCol.append(idTop, metaEl);

        const { waveWrap, wave } = this.buildAudioWaveBox(entry, deckIndex, true);

        const acts = el("div", "hub-row-acts");
        const drawerBtn = el("button", "ahr-btn hub-btn hub-aud-drawer-btn");
        drawerBtn.type = "button";
        drawerBtn.title = "Expand or collapse precise trim settings";
        const syncDrawerBtn = cur => {
            const t = trimRange(cur || entry);
            const lit = open || t.start !== 0 || t.duration > 0;
            drawerBtn.classList.toggle("is-lit", lit);
            drawerBtn.textContent = open ? "Hide" : "Trim";
        };
        syncDrawerBtn(entry);
        drawerBtn.addEventListener("click", event => {
            event.stopPropagation();
            if (this.expandedAudioDrawers.has(key)) this.expandedAudioDrawers.delete(key);
            else this.expandedAudioDrawers.add(key);
            this.render();
        });
        acts.append(drawerBtn);

        if (!parked) {
            const upBtn = el("button", "ahr-btn hub-btn hub-row-nudge", "↑");
            upBtn.type = "button";
            upBtn.title = "Move up";
            upBtn.disabled = slot <= 0;
            upBtn.addEventListener("click", event => { event.stopPropagation(); this.placeWithFeedback(deckIndex, false, slot - 1); });

            const downBtn = el("button", "ahr-btn hub-btn hub-row-nudge", "↓");
            downBtn.type = "button";
            downBtn.title = "Move down";
            downBtn.disabled = slot >= activeCountTotal - 1;
            downBtn.addEventListener("click", event => { event.stopPropagation(); this.placeWithFeedback(deckIndex, false, slot + 1); });
            acts.append(upBtn, downBtn);
        }

        const replaceBtn = el("button", "ahr-icon-btn hub-icon-btn");
        replaceBtn.type = "button";
        replaceBtn.title = "Replace with new audio";
        replaceBtn.append(icon("refresh"));
        replaceBtn.addEventListener("click", event => { event.stopPropagation(); this.pickReplacement(deckIndex); });

        const toggleBtn = el("button", `ahr-btn hub-btn${parked ? " is-accent" : ""}`, parked ? "Enable" : "Off");
        toggleBtn.type = "button";
        toggleBtn.title = parked ? "Enable" : "Disable";
        toggleBtn.addEventListener("click", event => { event.stopPropagation(); this.toggleCardSkip(deckIndex, parked); });

        const delBtn = el("button", "ahr-icon-btn hub-icon-btn is-danger hub-row-del", "×");
        delBtn.type = "button";
        delBtn.title = "Remove card (an unsaved card has its local file cleaned up; a saved one can optionally be deleted from the library too)";
        delBtn.setAttribute("aria-label", "Remove card");
        delBtn.addEventListener("click", event => { event.stopPropagation(); void this.dropCard(deckIndex); });

        acts.append(replaceBtn, toggleBtn, delBtn);
        strip.append(grip, play, idCol, waveWrap, acts);
        node.append(strip);

        let startCtl = null;
        let durCtl = null;
        const syncUi = cur => {
            if (!cur) return;
            const t = trimRange(cur);
            if (startCtl) startCtl.input.value = String(t.start || 0);
            if (durCtl) durCtl.input.value = String(t.duration || 0);
            syncDrawerBtn(cur);
            this.updateAudioMetaLine(cur, deckIndex);
        };

        if (open) {
            const drawer = el("div", "hub-aud-drawer");
            startCtl = this.buildAudioTrimInput(entry, deckIndex, "start", "Start", "Trim start time (seconds; a negative value counts back from the end)", wave, syncUi);
            durCtl = this.buildAudioTrimInput(entry, deckIndex, "duration", "Duration", "Trim duration (seconds; 0 means up to the end)", wave, syncUi);
            const resetBtn = el("button", "ahr-btn hub-btn hub-aud-reset", "Full length");
            resetBtn.type = "button";
            resetBtn.addEventListener("click", () => {
                this.applyTrim(deckIndex, 0, 0, false);
                const cur = this.entries[deckIndex];
                syncUi(cur);
                void this.drawWaveform(wave, cur, deckIndex);
            });
            drawer.append(startCtl.wrap, durCtl.wrap, resetBtn);
            node.append(drawer);
        }

        this.bindWaveScrubTrim(waveWrap, wave, deckIndex, syncUi);
        if (this.confirmDeleteKey === key) {
            node.append(this.buildEntryDeleteConfirm(entry, deckIndex, false));
        }
        this.bindPointerDrag(grip, node, entry, deckIndex, parked, "vertical");
        return node;
    }

    async peaks(entry) {
        const key = mediaKey(entry);
        if (!peakCache.has(key)) {
            peakCache.set(key, (async () => {
                let response = await fetch(this.viewUrl(entry));
                if (!response.ok) {
                    const altUrl = legacyFallbackViewUrl(p => this.url(p), entry);
                    if (altUrl) response = await fetch(altUrl);
                }
                const buffer = await response.arrayBuffer();
                const Ctor = window.AudioContext || window.webkitAudioContext;
                if (!Ctor) throw new Error("AudioContext unavailable");
                const context = new Ctor();
                try {
                    const audio = await context.decodeAudioData(buffer);
                    const data = audio.getChannelData(0);
                    const bins = 240;
                    const size = Math.max(1, Math.floor(data.length / bins));
                    const values = [];
                    for (let i = 0; i < bins; i++) {
                        let peak = 0;
                        for (let j = i * size; j < Math.min(data.length, (i + 1) * size); j += 16) {
                            peak = Math.max(peak, Math.abs(data[j]));
                        }
                        values.push(peak);
                    }
                    return { values, duration: audio.duration, sampleRate: audio.sampleRate, channels: audio.numberOfChannels };
                } finally {
                    context.close?.();
                }
            })());
            peakCache.get(key).catch(() => peakCache.delete(key));
        }
        return peakCache.get(key);
    }

    updateAudioMetaLine(entry, deckIndex) {
        const metaEl = this.root?.querySelector(`[data-meta-index="${deckIndex}"]`);
        if (!metaEl) return;
        const meta = this.audioMetaCache.get(mediaKey(entry));
        if (!meta) return;
        const trim = trimRange(entry);
        const text = audioInfoLine({
            duration: meta.duration,
            sampleRate: meta.sampleRate,
            channels: meta.channels,
            trimStart: trim.start,
            trimLength: trim.duration,
        });
        metaEl.textContent = text;
        metaEl.title = `${entry.filename}\n${text}`;
        const win = resolveTrim(meta.duration, trim.start, trim.duration);
        metaEl.classList.toggle("is-warn", Boolean(win?.empty));
    }

    drawWaveforms() {
        for (const canvas of this.root.querySelectorAll("canvas.ahr-wave")) {
            const idx = Number(canvas.dataset.deckIndex);
            const entry = this.entries[idx];
            if (entry) void this.drawWaveform(canvas, entry, idx);
        }
    }

    async drawWaveform(canvas, entry, deckIndex) {
        let data;
        try { data = await this.peaks(entry); } catch { return; }
        const key = mediaKey(entry);
        this.audioDurations.set(key, data.duration);
        this.audioMetaCache.set(key, data);
        if (!canvas.isConnected) return;
        const rect = canvas.getBoundingClientRect();
        if (!rect.width || !rect.height) return;
        const ratio = window.devicePixelRatio || 1;
        canvas.width = Math.max(1, Math.round(rect.width * ratio));
        canvas.height = Math.max(1, Math.round(rect.height * ratio));
        const ctx = canvas.getContext("2d");
        const trim = trimRange(entry);
        const win = resolveTrim(data.duration, trim.start, trim.duration) || { first: 0, last: data.duration };
        const width = canvas.width;
        const height = canvas.height;
        const bar = width / data.values.length;
        ctx.clearRect(0, 0, width, height);

        const trimmed = data.duration > 0 && (win.first > 0.01 || win.last < data.duration - 0.01);
        const x1 = data.duration > 0 ? (win.first / data.duration) * width : 0;
        const x2 = data.duration > 0 ? (win.last / data.duration) * width : width;
        if (trimmed) {
            ctx.fillStyle = "rgba(240, 180, 90, 0.14)";
            ctx.fillRect(x1, 0, Math.max(2 * ratio, x2 - x1), height);
        }

        const loudest = Math.max(0.05, ...data.values);
        data.values.forEach((value, index) => {
            const time = (index + 0.5) / data.values.length * data.duration;
            ctx.fillStyle = time >= win.first && time <= win.last ? "#f0b45a" : "#4e402c";
            const h = Math.max(2 * ratio, value / loudest * height * 0.78);
            ctx.fillRect(index * bar + bar * 0.15, (height - h) / 2, Math.max(1, bar * 0.7), h);
        });

        const waveWrap = canvas.closest(".hub-wave-wrap");
        if (waveWrap) this.syncWaveSelection(waveWrap, data.duration, entry);

        if (this.audio && this.previewAudioKey === key && data.duration > 0) {
            const px = Math.max(0, Math.min(width - 2 * ratio, (this.audio.currentTime / data.duration) * width));
            ctx.fillStyle = "#3fc8b4";
            ctx.fillRect(px, 0, Math.max(1.5, 2 * ratio), height);
        }

        const info = this.root.querySelector(`[data-info-index="${deckIndex}"]`);
        if (info) {
            info.textContent = info.closest(".hub-aud-s2")
                ? `${formatSeconds(win.first)}–${formatSeconds(win.last)}`
                : `${formatSeconds(win.first)}–${formatSeconds(win.last)} / ${formatSeconds(data.duration)}`;
        }
        this.updateAudioMetaLine(entry, deckIndex);
    }

    audioPreviewButton(entry, deckIndex) {
        const key = mediaKey(entry);
        const active = this.audio && this.previewAudioKey === key;
        const button = iconButton(active ? "pause" : "play", "Preview trimmed clip", () => this.toggleAudio(deckIndex, button),
            `hub-aud-play${active ? " is-playing" : ""}`);
        if (active) this.previewAudioButton = button;
        return button;
    }

    startAudioPlayhead(deckIndex, key) {
        cancelAnimationFrame(this.audioPlayRaf);
        const tick = () => {
            this.audioPlayRaf = 0;
            if (!this.audio || this.previewAudioKey !== key || this.audio.paused) return;
            const canvas = this.root?.querySelector(`canvas.ahr-wave[data-deck-index="${deckIndex}"]`);
            const cur = this.entries[deckIndex];
            if (canvas && cur) void this.drawWaveform(canvas, cur, deckIndex);
            this.audioPlayRaf = requestAnimationFrame(tick);
        };
        this.audioPlayRaf = requestAnimationFrame(tick);
    }

    stopAudio() {
        cancelAnimationFrame(this.audioPlayRaf);
        this.audioPlayRaf = 0;
        const audio = this.audio;
        if (!audio) return;
        const prevKey = this.previewAudioKey;
        const button = this.previewAudioButton;
        this.audio = null;
        this.previewAudioKey = null;
        this.previewAudioButton = null;
        if (button) {
            button.classList.remove("is-playing");
            if (button.firstChild) button.firstChild.className = "pi pi-play";
        }
        audio.pause();
        audio.removeAttribute("src");
        audio.load();
        if (prevKey) {
            const idx = this.entries.findIndex(item => mediaKey(item) === prevKey);
            const canvas = idx >= 0 ? this.root?.querySelector(`canvas.ahr-wave[data-deck-index="${idx}"]`) : null;
            if (canvas && this.entries[idx]) void this.drawWaveform(canvas, this.entries[idx], idx);
        }
    }

    toggleAudio(deckIndex, button) {
        const entry = this.entries[deckIndex];
        if (!entry) return;
        const key = mediaKey(entry);
        const same = this.previewAudioKey === key;
        this.stopAudio();
        if (same) return;

        const audio = new Audio();
        this.audio = audio;
        this.previewAudioKey = key;
        this.previewAudioButton = button;
        button.classList.add("is-playing");
        button.firstChild.className = "pi pi-pause";

        const finish = (failed = false) => {
            if (this.audio !== audio) return;
            this.stopAudio();
            if (failed) this.toast("Preview failed: cannot play this audio", true);
        };
        audio.addEventListener("loadedmetadata", () => {
            if (this.audio !== audio) return;
            const cur = this.entries[deckIndex] || entry;
            const trim = trimRange(cur);
            const win = resolveTrim(audio.duration, trim.start, trim.duration) || { first: 0, last: audio.duration };
            audio.currentTime = win.first;
            audio.addEventListener("timeupdate", () => { if (audio.currentTime >= win.last) finish(); });
            audio.play().then(() => {
                if (this.audio === audio) this.startAudioPlayhead(deckIndex, key);
            }).catch(() => finish(true));
        }, { once: true });
        audio.addEventListener("pause", () => finish());
        audio.addEventListener("ended", () => finish());
        const altAudioUrl = legacyFallbackViewUrl(p => this.url(p), entry);
        audio.addEventListener("error", () => {
            if (altAudioUrl && !audio.dataset.fallback) {
                audio.dataset.fallback = "1";
                audio.src = altAudioUrl;
                return;
            }
            finish(true);
        });
        audio.src = this.viewUrl(entry);
    }

    // ---------- Pointer Drag Sorting (zoom-immune, active <-> parked) ----------
    cancelPointerDrag() {
        if (!this.pointerDragCleanup) return;
        const cleanup = this.pointerDragCleanup;
        this.pointerDragCleanup = null;
        cleanup();
    }

    bindPointerDrag(handleEl, cardEl, entry, deckIndex, parked, axis) {
        const NO_DRAG = "button, input, textarea, select, label, [contenteditable]";
        const cardSelector = this.spec.kind === "image" ? ".hub-img-card, .hub-img-row" : ".hub-aud-card";
        handleEl.addEventListener("pointerdown", event => {
            if (event.button !== 0 || event.target.closest(NO_DRAG)) return;
            event.preventDefault();
            this.cancelPointerDrag();

            const startX = event.clientX;
            const startY = event.clientY;
            let started = false;
            let ghost = null;
            let dropTarget = null;
            let scrollRaf = 0;
            let lastY = startY;

            const clearIndicators = () => {
                this.root?.querySelectorAll(".is-drop-before, .is-drop-after, .is-drop-full").forEach(n => {
                    n.classList.remove("is-drop-before", "is-drop-after", "is-drop-full");
                    n.removeAttribute("data-drop-hint");
                });
                this.root?.querySelectorAll(".ahr-zone.is-drop").forEach(n => n.classList.remove("is-drop"));
            };

            const stopAutoScroll = () => {
                if (scrollRaf) { cancelAnimationFrame(scrollRaf); scrollRaf = 0; }
            };

            const tickAutoScroll = () => {
                scrollRaf = 0;
                if (!started || !this.body?.isConnected) return;
                const rect = this.body.getBoundingClientRect();
                const edge = 38;
                let delta = 0;
                if (lastY < rect.top + edge) delta = -Math.ceil((rect.top + edge - lastY) / 4);
                else if (lastY > rect.bottom - edge) delta = Math.ceil((lastY - (rect.bottom - edge)) / 4);
                if (delta !== 0) {
                    this.body.scrollTop += delta;
                    scrollRaf = requestAnimationFrame(tickAutoScroll);
                }
            };

            const teardown = () => {
                window.removeEventListener("pointermove", onMove, true);
                window.removeEventListener("pointerup", onUp, true);
                window.removeEventListener("pointercancel", onCancel, true);
                window.removeEventListener("keydown", onKeyDown, true);
                stopAutoScroll();
                ghost?.remove();
                ghost = null;
                clearIndicators();
                cardEl.classList.remove("is-dragging");
                if (this.root) delete this.root.dataset.dragging;
                this.pointerDragCleanup = null;
            };

            const onMove = e2 => {
                lastY = e2.clientY;
                if (!started) {
                    if (Math.hypot(e2.clientX - startX, e2.clientY - startY) < 5) return;
                    started = true;
                    cardEl.classList.add("is-dragging");
                    this.root.dataset.dragging = this.spec.kind;
                    ghost = el("div", `hub-drag-ghost${this.spec.kind === "audio" ? " is-audio" : ""}`);
                    if (this.spec.kind === "image") {
                        const thumb = el("img");
                        thumb.src = imageThumbnailUrl(api, entry);
                        thumb.alt = "";
                        thumb.addEventListener("error", () => { if (!thumb.dataset.fb) { thumb.dataset.fb = "1"; thumb.src = this.viewUrl(entry); } });
                        ghost.append(thumb);
                    } else {
                        ghost.append(icon("volume-up"));
                    }
                    const badgeLabel = parked ? "Off" : slotName(this.spec.kind, deckIndex);
                    ghost.append(el("code", "", badgeLabel), el("span", "", entry.label || entry.filename));
                    document.body.append(ghost);
                }
                e2.preventDefault();
                e2.stopPropagation();
                ghost.style.left = `${e2.clientX}px`;
                ghost.style.top = `${e2.clientY}px`;
                if (!scrollRaf) scrollRaf = requestAnimationFrame(tickAutoScroll);

                clearIndicators();
                dropTarget = null;
                const under = document.elementFromPoint(e2.clientX, e2.clientY);
                const hit = under?.closest?.(cardSelector);
                const { active } = splitEntries(this.entries);

                if (hit && this.root.contains(hit) && Number(hit.dataset.deckIndex) !== deckIndex) {
                    const hitDeckIdx = Number(hit.dataset.deckIndex);
                    const hitSkip = hit.dataset.skip === "true";
                    const rect = hit.getBoundingClientRect();
                    const after = axis === "vertical"
                        ? e2.clientY > rect.top + rect.height / 2
                        : e2.clientX > rect.left + rect.width / 2;

                    if (!hitSkip && parked && active.length >= this.spec.max) {
                        hit.classList.add("is-drop-full");
                        hit.setAttribute("data-drop-hint", `Enabled zone full (${this.spec.max}/${this.spec.max})`);
                    } else {
                        hit.classList.add(after ? "is-drop-after" : "is-drop-before");
                        if (!hitSkip) {
                            const remaining = active.filter((_, i) => i !== deckIndex);
                            const targetItem = this.entries[hitDeckIdx];
                            const tIdx = remaining.indexOf(targetItem);
                            const pos = tIdx < 0 ? remaining.length : tIdx + (after ? 1 : 0);
                            hit.setAttribute("data-drop-hint", `→ ${slotName(this.spec.kind, pos)}`);
                        } else {
                            hit.setAttribute("data-drop-hint", "→ Disabled zone");
                        }
                    }
                    dropTarget = { hitDeckIdx, after, skip: hitSkip };
                } else {
                    const zone = under?.closest?.(".ahr-zone");
                    if (zone && this.root.contains(zone)) {
                        const zoneSkip = zone.classList.contains("is-parked");
                        if (zoneSkip !== parked) {
                            zone.classList.add("is-drop");
                            dropTarget = { hitDeckIdx: -1, after: true, skip: zoneSkip };
                        }
                    }
                }
            };

            const onUp = e2 => {
                const wasStarted = started;
                const target = dropTarget;
                teardown();
                if (!wasStarted) return;
                e2.preventDefault();
                e2.stopPropagation();
                this.suppressPreviewUntil = Date.now() + 260;
                if (!target) return;
                if (target.hitDeckIdx >= 0) {
                    const { active, parked: parkedList } = splitEntries(this.entries);
                    const hitItem = this.entries[target.hitDeckIdx];
                    const group = (target.skip ? parkedList : active).filter(item => item !== entry);
                    const tIdx = group.indexOf(hitItem);
                    const insertIdx = tIdx < 0 ? group.length : tIdx + (target.after ? 1 : 0);
                    this.placeWithFeedback(deckIndex, target.skip, insertIdx);
                } else if (target.skip !== parked) {
                    this.placeWithFeedback(deckIndex, target.skip, Infinity);
                }
            };

            const onCancel = () => {
                const wasStarted = started;
                teardown();
                if (wasStarted) this.suppressPreviewUntil = Date.now() + 260;
            };

            const onKeyDown = e2 => {
                if (e2.key === "Escape") { e2.preventDefault(); e2.stopPropagation(); onCancel(); }
            };

            this.pointerDragCleanup = teardown;
            window.addEventListener("pointermove", onMove, true);
            window.addEventListener("pointerup", onUp, true);
            window.addEventListener("pointercancel", onCancel, true);
            window.addEventListener("keydown", onKeyDown, true);
        });
    }

    // ---------- Card Mutations ----------
    placeWithFeedback(deckIndex, targetSkip, targetGroupIndex) {
        const current = this.entries[deckIndex];
        if (!current) return false;
        const result = placeEntryAt(this.entries, deckIndex, targetSkip, targetGroupIndex, this.spec.max);
        if (!result.ok) {
            if (result.reason === "full") {
                this.toast(`At most ${this.spec.max} ${this.spec.noun} can be enabled; disable one first`, true);
            }
            return false;
        }
        this.entries = result.entries;
        this.flashKey = result.key;
        this.commit(true);
        clearTimeout(this.flashTimer);
        this.flashTimer = setTimeout(() => {
            this.flashKey = null;
            this.root?.querySelector(".is-flash")?.classList.remove("is-flash");
        }, 760);
        const dest = result.slot >= 0 ? slotName(this.spec.kind, result.slot) : "the disabled zone";
        this.toast(`Moved "${current.label || current.filename}" to ${dest}`);
        return true;
    }

    toggleCardSkip(deckIndex, currentlyParked) {
        this.placeWithFeedback(deckIndex, !currentlyParked, Infinity);
    }

    batchSkip(skip) {
        const result = setAllEntriesSkip(this.entries, skip, this.spec.max);
        if (!result.changed && !result.left) return;
        this.entries = result.entries;
        this.commit(true);
        if (skip) this.toast(`Disabled all ${this.spec.noun} (${result.changed})`);
        else if (result.left) this.toast(`Enabled ${result.changed}; the slot limit is ${this.spec.max}, the other ${result.left} stay disabled`, !result.changed);
        else this.toast(`Enabled all ${this.spec.noun} (${result.changed})`);
    }

    isEntrySavedInBoundProject(entry) {
        if (this.presetRevision === null || this.presetRevision === undefined) return false;
        if (this.sessionUploads.has(entryStorageKey(entry))) return false;
        const refs = this.preset?.references;
        if (!Array.isArray(refs)) return false;
        return refs.some(rec => entryMatchesRecord(entry, rec));
    }

    buildEntryDeleteConfirm(entry, deckIndex, compact) {
        const project = this.activeProject;
        return buildCardDeleteConfirm({
            compact,
            project,
            onDeleteBoth: async () => {
                const cur = this.entries[deckIndex];
                if (!cur) return;
                const { bound, dirty } = this.presetDirtyState();
                const remaining = removeEntry(this.entries, deckIndex);
                try {
                    const res = await postRemoveCard({
                        fetchJson: (p, o) => this.fetchJson(p, o),
                        kind: this.spec.kind,
                        project,
                        entry: cur,
                        expectedRevision: bound ? this.presetRevision : undefined,
                        deleteFile: true,
                        keepEntries: JSON.parse(serializeMedia(remaining)),
                    });
                    if (this.disposed) return;
                    if (this.previewAudioKey === mediaKey(cur)) this.stopAudio();
                    this.entries = remaining;
                    this.confirmDeleteKey = null;
                    if (this.preset?.references) {
                        const idx = this.preset.references.findIndex(r => entryMatchesRecord(cur, r));
                        if (idx >= 0) this.preset.references.splice(idx, 1);
                    }
                    if (res.revision !== undefined) this.presetRevision = res.revision;
                    if (!dirty && bound) {
                        this.preset = { project_name: project, references: JSON.parse(serializeMedia(this.entries)) };
                    }
                    this.commit(true);
                    this.toast(res.file_deleted
                        ? "Deleted from the project library and cleaned up the local file"
                        : "Card removed from the project library (the file is still referenced by other projects and was kept)");
                } catch (err) {
                    if (!this.disposed) this.toast(err.message, true);
                }
            },
            onRemoveOnly: () => {
                const cur = this.entries[deckIndex];
                if (cur && this.previewAudioKey === mediaKey(cur)) this.stopAudio();
                this.entries = removeEntry(this.entries, deckIndex);
                this.confirmDeleteKey = null;
                this.commit(true);
                this.toast("Removed from this panel (unreferenced files are cleaned up after you click 'Save changes')");
            },
            onCancel: () => {
                this.confirmDeleteKey = null;
                this.render();
            },
        });
    }

    async dropCard(deckIndex) {
        const target = this.entries[deckIndex];
        if (!target) return;
        if (this.previewAudioKey === mediaKey(target)) this.stopAudio();
        if (this.isEntrySavedInBoundProject(target)) {
            this.confirmDeleteKey = mediaKey(target);
            this.render();
            return;
        }
        const remaining = removeEntry(this.entries, deckIndex);
        this.entries = remaining;
        this.confirmDeleteKey = null;
        this.commit(true);
        if ((target.type || "input") !== "input") return;
        try {
            const res = await postDeleteUnreferencedMedia({
                fetchJson: (p, o) => this.fetchJson(p, o),
                kind: this.spec.kind,
                project: this.activeProject,
                entry: target,
                keepEntries: JSON.parse(serializeMedia(remaining)),
            });
            if (this.disposed) return;
            if (res?.deleted) this.toast("Card removed and local file cleaned up");
            else if (res?.reason === "referenced") this.toast("Card removed (the file is still used by other projects or cards and was kept)");
        } catch (err) {
            if (!this.disposed) this.toast(`Card removed, but local cleanup failed: ${err.message}`, true);
        }
    }

    setCardLabel(deckIndex, value, inputEl) {
        const current = this.entries[deckIndex];
        if (!current) return;
        try {
            this.entries = replaceEntry(this.entries, deckIndex, { ...current, label: value });
            this.commit(false);
            const updated = this.entries[deckIndex];
            if (inputEl) inputEl.value = updated.label || "";
        } catch (error) {
            if (inputEl) inputEl.value = current.label || "";
            this.toast(`Invalid name: ${error.message}`, true);
        }
    }

    applyTrim(deckIndex, startValue, durationValue, rerender = false) {
        const current = this.entries[deckIndex];
        if (!current) return;
        const trim = trimRange(current);
        try {
            this.entries = replaceEntry(this.entries, deckIndex, {
                ...current,
                start: startValue === null ? trim.start : startValue,
                duration: durationValue === null ? trim.duration : durationValue,
            });
            this.commit(rerender);
        } catch (error) {
            this.toast(`Invalid trim: ${error.message}`, true);
            this.render();
        }
    }

    pickReplacement(deckIndex) {
        this.replaceIndex = deckIndex;
        this.replaceInput.click();
    }

    async replaceWith(deckIndex, file) {
        if (mediaKind(file.name) !== this.spec.kind) {
            this.toast(`Choose an ${this.spec.noun} file as the replacement`, true);
            return;
        }
        try {
            const uploaded = await this.uploadFile(file, this.activeProject);
            const old = this.entries[deckIndex];
            if (!old) return;
            if (this.previewAudioKey === mediaKey(old)) this.stopAudio();
            const merged = { ...uploaded };
            if (isSkipped(old)) merged.skip = true;
            this.entries = replaceEntry(this.entries, deckIndex, merged);
            this.commit(true);
            if (old && this.sessionUploads.has(entryStorageKey(old))) {
                void postDeleteUnreferencedMedia({
                    fetchJson: (p, o) => this.fetchJson(p, o),
                    kind: this.spec.kind,
                    project: this.activeProject,
                    entry: old,
                    keepEntries: JSON.parse(serializeMedia(this.entries)),
                }).catch(() => {});
            }
            this.toast(`Replaced with "${uploaded.filename}"`);
        } catch (error) {
            this.toast(error.message || "Replace failed", true);
        }
    }

    // ---------- File Upload & External Drop ----------
    async uploadFile(file, project) {
        const form = new FormData();
        const subfolder = `${this.spec.uploadSubfolder}/${projectFolder(project)}`;
        form.append("image", file);
        form.append("subfolder", subfolder);
        form.append("type", "input");
        const res = await api.fetchApi("/upload/image", { method: "POST", body: form });
        if (!res.ok) throw new Error(`Upload failed: ${res.status} ${res.statusText}`);
        const data = await res.json().catch(() => ({}));
        if (!data.name) throw new Error("Upload failed: the server returned no filename");
        const uploaded = {
            filename: data.name,
            subfolder: typeof data.subfolder === "string" && data.subfolder ? data.subfolder : subfolder,
            type: data.type || "input",
        };
        this.sessionUploads.add(entryStorageKey(uploaded));
        return uploaded;
    }

    async addFiles(fileList) {
        if (this.projectOperation || this.disposed) {
            this.toast("The project is switching; add references again in a moment", true);
            return;
        }
        const files = [...(fileList ?? [])];
        if (!files.length) return;
        const usable = files.filter(file => mediaKind(file.name) === this.spec.kind);
        const wrong = files.length - usable.length;
        if (!usable.length) {
            this.toast(`Only ${this.spec.noun} files can be added`, true);
            return;
        }
        this.pendingImports += 1;
        const project = this.activeProject;
        const incoming = [];
        const failed = [];
        try {
            for (const [pos, file] of usable.entries()) {
                if (this.disposed) return;
                this.toast(`Uploading ${pos + 1}/${usable.length}…`);
                try {
                    incoming.push(await this.uploadFile(file, project));
                } catch {
                    failed.push(file.name);
                }
            }
            if (this.disposed) return;
            const result = addEntries(this.entries, incoming, this.spec.max);
            this.entries = result.entries;
            this.commit(true);
            const notes = [];
            if (result.added) notes.push(`Added ${result.added}`);
            if (result.parked) notes.push(`${result.parked} over the limit disabled`);
            if (result.skipped) notes.push(`Skipped ${result.skipped} duplicates`);
            if (wrong) notes.push(`Ignored ${wrong} non-${this.spec.noun} files`);
            if (failed.length) notes.push(`${failed.length} failed`);
            if (notes.length) this.toast(notes.join(" · "), failed.length > 0 && !result.added);
        } finally {
            this.pendingImports -= 1;
        }
    }

    setFileHover(target = null) {
        if (this.fileHoverTarget !== target) {
            this.fileHoverTarget?.classList.remove("is-drop");
            this.fileHoverTarget = target;
            if (target !== this.root) target?.classList.add("is-drop");
        }
        this.root.classList.toggle("is-file-over", target === this.root);
    }

    bindDrop() {
        const updateHover = event => {
            if (!event.dataTransfer?.types?.includes("Files")) return;
            const target = event.target.closest?.("[data-file-drop]");
            this.setFileHover(target && this.root.contains(target) ? target : this.root);
        };
        this.root.addEventListener("dragenter", updateHover, true);
        this.root.addEventListener("dragover", updateHover, true);
        this.root.addEventListener("drop", () => this.setFileHover(), true);
        this.root.addEventListener("dragover", event => {
            if (!event.dataTransfer?.types?.includes("Files")) return;
            event.preventDefault();
            event.stopPropagation();
            event.dataTransfer.dropEffect = "copy";
        });
        this.root.addEventListener("dragleave", event => {
            if (!this.root.contains(event.relatedTarget)) this.setFileHover();
        });
        this.root.addEventListener("drop", event => {
            if (!event.dataTransfer?.files?.length) return;
            event.preventDefault();
            event.stopPropagation();
            void this.addFiles(event.dataTransfer.files);
        });
    }

    // ---------- Shared Library Browser & Preset Management ----------
    openLibrary() {
        openLibraryBrowser({
            scope: this.spec.kind,
            current: this.activeProject,
            url: path => this.url(path),
            fetchJson: (path, options) => this.fetchJson(path, options),
            directReferenceSwitch: true,
            onUse: name => !this.disposed && void this.switchProject(name),
            onRenamed: (from, to, data) => {
                if (this.disposed) return;
                if (this.activeProject === from) {
                    this.entries = retargetProjectEntries(
                        this.entries, this.spec.kind, from, to, data?.files?.[this.spec.kind]);
                    this.writeProjectWidget(to);
                    this.commit(false);
                    this.presetRevision = undefined;
                    this.render();
                    void this.refreshPreset(to);
                }
            },
            onDeleted: name => {
                if (this.disposed) return;
                if (this.activeProject === name) {
                    this.preset = null;
                    this.presetRevision = null;
                    this.syncStatusUi();
                    this.toast("Project deleted; the current cards stay in the node");
                }
            },
        });
    }

    showCreateProject(container) {
        if (container.classList.contains("is-creating")) return container.querySelector(".hub-create-input")?.focus();
        const noun = this.spec.noun;
        const saved = [...container.children];
        const form = el("form", "hub-create-form");
        const input = el("input", "ahr-name hub-create-input");
        input.placeholder = `New ${noun} project name…`;
        input.maxLength = 80;
        input.setAttribute("aria-label", `New ${noun} project name`);
        const confirm = textButton("Create", "check", () => {}, "hub-btn is-accent");
        confirm.type = "submit";
        confirm.disabled = true;
        const error = el("span", "hub-create-error");
        const restore = () => {
            container.classList.remove("is-creating");
            container.replaceChildren(...saved);
        };
        const cancel = iconButton("times", "Cancel", () => restore(), "hub-icon-btn");
        input.addEventListener("input", () => { confirm.disabled = !input.value.trim(); error.textContent = ""; });
        input.addEventListener("keydown", event => {
            event.stopPropagation();
            if (event.key === "Escape") { event.preventDefault(); restore(); }
        });
        form.addEventListener("submit", async event => {
            event.preventDefault();
            const typed = input.value.trim();
            if (!typed) return;
            confirm.disabled = true;
            const ok = await this.switchProject(projectFolder(typed), { create: true });
            if (!ok && input.isConnected) {
                error.textContent = this.statusEl?.textContent || "Create failed";
                confirm.disabled = false;
                input.focus();
            }
        });
        form.append(input, confirm, cancel);
        container.classList.add("is-creating");
        container.replaceChildren(form, error);
        input.focus();
    }

    async openLocalFolder() {
        try {
            await this.fetchJson("/amiaomiao_h3/lvm/project/open", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ project: this.activeProject, scope: this.spec.kind }),
            });
            this.toast(`Opened the local folder of "${this.activeProject}"`);
        } catch (error) {
            this.toast(`Failed to open folder: ${error.message}`, true);
        }
    }

    chooseProjectAction(message, actions) {
        this.projectChoice = { message, actions };
        this.render();
        if (this.body) {
            this.body.scrollTop = 0;
            this.body.scrollLeft = 0;
        }
        this.body?.querySelector(".ahr-project-choice button:last-child")?.focus({ preventScroll: true });
    }

    renderProjectChoice() {
        const choice = this.projectChoice;
        const box = el("div", "ahr-clear-confirm ahr-project-choice");
        box.setAttribute("role", "group");
        box.setAttribute("aria-label", choice.message);
        const close = () => {
            this.projectChoice = null;
            this.render();
        };
        box.append(el("span", "ahr-clear-text", choice.message));
        const actions = el("div", "hub-choice-actions");
        for (const [label, action, extraClass = ""] of choice.actions) {
            actions.append(textButton(label, "", () => { close(); action(); }, `hub-btn ${extraClass}`.trim()));
        }
        actions.append(textButton("Cancel", "", close, "hub-btn"));
        box.append(actions);
        box.addEventListener("keydown", event => {
            if (event.key === "Escape") { event.stopPropagation(); close(); }
        });
        return box;
    }

    async runProjectAction(action) {
        if (this.projectOperation || this.disposed) return false;
        if (this.pendingImports) {
            this.toast("References are uploading; try project actions again in a moment", true);
            return false;
        }
        const op = {};
        const current = () => this.projectOperation === op && !this.disposed;
        this.projectChoice = null;
        this.projectOperation = op;
        if (this.body) {
            this.body.inert = true;
            this.body.setAttribute("aria-busy", "true");
        }
        let result;
        try {
            result = await action(current);
        } catch (error) {
            if (current()) {
                this.projectOperation = null;
                if (this.body) {
                    this.body.inert = false;
                    this.body.setAttribute("aria-busy", "false");
                }
                this.toast(error.message, true);
            }
            return false;
        }
        if (!current()) return false;
        this.projectOperation = null;
        this.render();
        if (typeof result === "function") result();
        else if (result) this.toast(result);
        return true;
    }

    async onRefreshOrReloadClick() {
        this.sourceCache.clear();
        this.planCache.clear();
        this.audioMetaCache.clear();
        await this.refreshPreset(this.activeProject);
        const { dirty, diskCount } = this.presetDirtyState();
        if (diskCount > 0 && dirty) {
            this.chooseProjectAction(
                `The on-disk preset of project "${this.activeProject}" has ${diskCount} cards and differs from the cards in this node:`,
                [
                    ["Load preset from project library", () => void this.switchProject(this.activeProject, { refresh: true, decision: "discard" }), "is-accent"],
                    ["Only refresh sizes and waveforms", () => { this.render(); this.toast("Refreshed card sizes and audio info"); }],
                ]
            );
            return;
        }
        this.render();
        this.toast("Refreshed project status and card info");
    }

    async readProjectPreset(project) {
        const data = await this.fetchJson(
            `/amiaomiao_h3/lvm/ref_presets?strict=1&kind=${this.spec.kind}&project=${encodeURIComponent(project)}`
        );
        if (!(data.revision === null || typeof data.revision === "string") || !Array.isArray(data.references)) {
            throw new Error("Cannot read the project preset; restart ComfyUI and try again");
        }
        return data;
    }

    async writeProjectPreset(project) {
        // Omit expected_revision so ref_presets.py preserves H3 ReferenceHub annotations
        // (card_id / purpose / note) for retained files on shared libraries.
        const saved = await this.fetchJson("/amiaomiao_h3/lvm/ref_presets", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ kind: this.spec.kind, project, entries: serializeMedia(this.entries) }),
        });
        if (Array.isArray(saved.entries)) {
            if (syncSavedEntryPaths(this.entries, saved.entries)) {
                this.commit(false);
            }
            for (const entry of saved.entries) {
                this.sessionUploads.delete(entryStorageKey(entry));
            }
        }
        return saved;
    }

    switchProject(target, { refresh = false, create = false, decision, forceSave = false } = {}) {
        if (this.projectOperation || this.disposed) return false;
        const source = this.activeProject;
        const { bound, dirty } = this.presetDirtyState();
        if (!refresh && !create && target === source && bound) return false;

        if (dirty && !decision && (refresh || !bound)) {
            const proceed = choice => void this.switchProject(target, { refresh, create, decision: choice });
            const message = refresh
                ? `Loading "${target}" will replace the unsaved changes in this node.`
                : `The current cards are not saved to "${source}" yet. What should happen before switching?`;
            this.chooseProjectAction(message, refresh ? [
                ["Discard changes and load", () => proceed("discard"), "is-danger-solid"],
            ] : [
                ["Save and switch", () => proceed("save"), "is-accent"],
                ["Switch without saving", () => proceed("discard")],
            ]);
            return true;
        }

        return this.runProjectAction(async current => {
            let data;
            if (!create) {
                data = await this.readProjectPreset(target);
                if (!current()) return;
                if (!data.revision && target !== source && target !== DEFAULT_PROJECT) {
                    throw new Error(`Project "${target}" does not exist; the current cards were not changed`);
                }
            }
            const shouldSaveOld = !refresh && (decision === "save" || forceSave
                || (bound && dirty && decision !== "discard"));
            if (shouldSaveOld) {
                if (!forceSave && bound) {
                    const latest = await this.readProjectPreset(source);
                    if (!current()) return;
                    if (latest.revision !== this.presetRevision) {
                        const verb = create ? `create "${target}"` : `switch to "${target}"`;
                        return () => this.chooseProjectAction(
                            `The original project "${source}" was updated on disk (${latest.references.length} cards on disk). What should happen before switching?`,
                            [
                                [`Overwrite "${source}" and switch`, () => void this.switchProject(target, { refresh, create, decision: "save", forceSave: true }), "is-accent"],
                                [`Do not save, ${verb}`, () => void this.switchProject(target, { refresh, create, decision: "discard" })],
                            ]
                        );
                    }
                }
                const saved = await this.writeProjectPreset(source);
                if (!current()) return;
                this.presetRevision = saved.revision ?? null;
                if (!create && target === source) data = await this.readProjectPreset(target);
            }

            if (create) {
                const created = await this.fetchJson("/amiaomiao_h3/lvm/project", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ project: target, scope: this.spec.kind }),
                });
                if (!current()) return;
                target = created.name || target;
                data = await this.readProjectPreset(target);
            }
            if (!current()) return;

            this.closePreview();
            this.stopAudio();
            this.writeProjectWidget(data?.project_name || target);
            this.preset = data || { project_name: target, references: [] };
            this.presetRevision = data?.revision ?? null;
            this.entries = applyPreset([], pickPresetEntries(this.preset), this.spec.max).entries;
            this.commit(false);
            return `${refresh ? "Loaded" : "Switched to"} ${this.spec.noun} project "${this.activeProject}": ${this.entries.length} cards`;
        });
    }

    saveProjectPreset(force = false) {
        const project = this.activeProject;
        const { bound } = this.presetDirtyState();
        return this.runProjectAction(async current => {
            if (!force) {
                const latest = await this.readProjectPreset(project);
                if (!current()) return;
                if (bound && latest.revision !== this.presetRevision) {
                    return () => this.chooseProjectAction(
                        `Project "${project}" was updated on disk (${latest.references.length} cards on disk). What should happen?`,
                        [
                            ["Overwrite with current cards", () => void this.saveProjectPreset(true), "is-accent"],
                            ["Discard changes and load the latest from disk", () => void this.switchProject(project, { refresh: true, decision: "discard" }), "is-danger-solid"],
                        ]
                    );
                }
                if (!bound && latest.references.length) {
                    const diskSig = serializeMedia(applyPreset([], latest.references, this.spec.max).entries);
                    if (diskSig !== serializeMedia(this.entries)) {
                        return () => this.chooseProjectAction(
                            `Replace the ${latest.references.length} references saved in "${project}" with the current ${this.entries.length} cards?`,
                            [["Confirm save", () => void this.saveProjectPreset(true), "is-accent"]]
                        );
                    }
                }
            }
            const saved = await this.writeProjectPreset(project);
            if (!current()) return;
            this.preset = { project_name: saved.name || project, references: JSON.parse(serializeMedia(this.entries)) };
            this.presetRevision = saved.revision ?? null;
            const prunedCount = Array.isArray(saved.pruned) ? saved.pruned.length : 0;
            return prunedCount
                ? `Saved to ${this.spec.noun} project "${project}" (${this.entries.length} cards, cleaned up ${prunedCount} unreferenced files)`
                : `Saved to ${this.spec.noun} project "${project}" (${this.entries.length} cards)`;
        });
    }

    // ---------- Lightbox Preview ----------
    openPreview(src, title, fallbackSrc = "") {
        this.closePreview();
        const overlay = el("div", "ahr-preview");
        const frame = el("div", "ahr-preview-frame");
        const head = el("div", "ahr-preview-head");
        head.append(el("span", "", title || ""), iconButton("times", "Close", () => this.closePreview()));
        const img = el("img");
        img.src = src;
        if (fallbackSrc) {
            img.addEventListener("error", () => {
                if (!img.dataset.fallback) {
                    img.dataset.fallback = "1";
                    img.src = fallbackSrc;
                }
            });
        }
        frame.append(head, img);
        overlay.append(frame);
        overlay.addEventListener("click", event => { if (event.target === overlay) this.closePreview(); });
        this.previewEscape = event => { if (event.key === "Escape") this.closePreview(); };
        document.addEventListener("keydown", this.previewEscape);
        document.body.append(overlay);
        this.preview = overlay;
    }

    closePreview() {
        this.preview?.remove();
        this.preview = null;
        if (this.previewEscape) {
            document.removeEventListener("keydown", this.previewEscape);
            this.previewEscape = null;
        }
    }
}

function installRefPanel(node, spec) {
    const panel = new RefLoaderPanel(node, spec);
    addPanel(node, "h3ref_panel", panel.root, spec.panelH);
    node.size = [
        Math.max(node.size?.[0] || 0, spec.defaultW),
        Math.max(node.size?.[1] || 0, spec.defaultH),
    ];
    node._h3lvmRefPanel = panel;
    node._h3lvmRefRefresh = () => panel.syncFromNodeConfigure();
    node._h3lvmRefDispose = () => panel.dispose();
}
