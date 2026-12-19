// Panels for "H3 Clip Picker v2" and "H3 Clip Saver v2".
// The picker edits the node's own hidden widgets (project_name, mode,
// clip_selection, passes and continuation settings), so saved workflows keep their values in place.
import { openLibraryBrowser, relativeTime, fullTime } from "./library_browser.js";
import { AUDIO_LENGTH_MAX, CONTEXT_LENGTHS, FLOW_DUAL, FLOW_SINGLE, LATEST, MODE_CONTINUE, MODE_NEW, PASS_ONE, PASS_TWO,
    chainOf, firstPassSources, isLatest, normalizeContext, normalizeMode, normalizePasses, parentLabel, plannedStatus, resolveTarget,
    resolutionOf, shotLabel, splitStageCards, variantsOf } from "./clip_state.js";

const DENSITY_KEY = "amiaomiao.clipv2.density";
const CARD_SCALE_KEY = "amiaomiao.clipv2.card-scale";
const CARD_SCALE_MIN = 0.50;
const CARD_SCALE_MAX = 2.00;
const CARD_SCALE_STEP = 0.05;
const CARD_SCALE_DEFAULT = 1.00;

function normalizeCardScale(value, legacyDensity) {
    const raw = Number(value);
    if (Number.isFinite(raw) && raw > 0) {
        const normalized = raw > 10 ? raw / 100 : raw;
        const clamped = Math.min(CARD_SCALE_MAX, Math.max(CARD_SCALE_MIN, normalized));
        return Math.round(clamped / CARD_SCALE_STEP) * CARD_SCALE_STEP;
    }
    if (legacyDensity === "medium") return 0.80;
    if (legacyDensity === "xlarge" || legacyDensity === "extra") return 1.45;
    return CARD_SCALE_DEFAULT;
}
function scaleToLegacyDensity(scale) {
    if (scale <= 0.85) return "medium";
    if (scale >= 1.30) return "xlarge";
    return "large";
}
function scaleProgress(scale) {
    return `${((scale - CARD_SCALE_MIN) / (CARD_SCALE_MAX - CARD_SCALE_MIN)) * 100}%`;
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
    const node = el("button", `ahc-icon-btn ${className}`.trim());
    node.type = "button";
    node.title = title;
    node.setAttribute("aria-label", title);
    node.append(icon(name));
    node.addEventListener("click", event => { event.stopPropagation(); onClick(event); });
    return node;
}
function textButton(label, iconName, onClick, className = "") {
    const node = el("button", `ahc-btn ${className}`.trim());
    node.type = "button";
    if (iconName) node.append(icon(iconName));
    node.append(el("span", "", label));
    node.addEventListener("click", event => { event.stopPropagation(); onClick(event); });
    return node;
}
function readCardScale() {
    try {
        const savedScale = localStorage.getItem(CARD_SCALE_KEY);
        const legacy = localStorage.getItem(DENSITY_KEY);
        return normalizeCardScale(savedScale, legacy);
    } catch { return CARD_SCALE_DEFAULT; }
}
function thumbPlaceholder() {
    const box = el("div", "ahc-lib-thumb-empty");
    box.append(icon("video"));
    return box;
}
async function copyTextToClipboard(text) {
    if (navigator.clipboard?.writeText) {
        try {
            await navigator.clipboard.writeText(text);
            return true;
        } catch {
            // Fall back to execCommand inside non-secure / embedded contexts.
        }
    }
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.cssText = "position:fixed;left:-9999px;top:-9999px;opacity:0;";
    document.body.append(ta);
    ta.select();
    let ok = false;
    try {
        ok = document.execCommand("copy");
    } catch {
        ok = false;
    }
    ta.remove();
    return ok;
}
function formatSeedVal(value) {
    if (typeof value === "number" && Number.isFinite(value)) return String(Math.trunc(value));
    if (typeof value === "string" && /^-?\d+$/.test(value.trim())) return value.trim();
    return "";
}
function seedInfoOf(clip) {
    const seeds = clip?.seeds && typeof clip.seeds === "object" ? clip.seeds : null;
    const s1 = formatSeedVal(seeds?.[PASS_ONE]);
    const s2 = formatSeedVal(seeds?.[PASS_TWO]);
    if (s1 && s2 && s1 !== s2) {
        return { display: `1st pass ${s1} · 2nd pass ${s2}`, copyText: s1, byPass: { [PASS_ONE]: s1, [PASS_TWO]: s2 } };
    }
    const primary = formatSeedVal(clip?.seed) || s1 || s2;
    if (primary) {
        return { display: primary, copyText: primary, byPass: { [PASS_ONE]: s1 || primary, [PASS_TWO]: s2 || primary } };
    }
    return { display: "", copyText: "", byPass: {} };
}
function shortAssetName(raw) {
    const base = String(raw || "").replace(/\\/g, "/").split("/").pop() || "";
    return base.replace(/\.(safetensors|ckpt|gguf|pt|pth|bin)$/i, "");
}
function normalizeGenMeta(clip) {
    const raw = clip?.gen_meta;
    if (!raw || typeof raw !== "object") return { passes: {}, keys: [], same: true, models: [], loras: [], params: [] };
    const passes = {};
    for (const k of [PASS_ONE, PASS_TWO]) {
        const p = raw[k];
        if (p && typeof p === "object" && (p.model || (Array.isArray(p.loras) && p.loras.length)
                || p.steps !== undefined || p.cfg !== undefined || p.sampler || p.scheduler)) {
            passes[k] = p;
        }
    }
    const keys = Object.keys(passes);
    const hasBoth = Boolean(passes[PASS_ONE] && passes[PASS_TWO]);
    const same = keys.length <= 1 || JSON.stringify(passes[PASS_ONE]) === JSON.stringify(passes[PASS_TWO]);

    // Merge models across passes
    const m1 = passes[PASS_ONE]?.model || "";
    const m2 = passes[PASS_TWO]?.model || "";
    const models = [];
    if (m1 && m2 && m1 !== m2) {
        models.push({ stage: PASS_ONE, name: m1 }, { stage: PASS_TWO, name: m2 });
    } else if (m1 || m2) {
        models.push({ stage: "", name: m2 || m1 });
    }

    // Merge LoRAs across both passes (preserve order, tag which pass(es) & weight(s) used)
    const loraMap = new Map();
    const loras = [];
    const addPassLoras = (passKey, list) => {
        if (!Array.isArray(list)) return;
        for (const item of list) {
            if (!item?.name) continue;
            const st = typeof item.strength === "number" ? item.strength : Number(item.strength);
            const strength = Number.isFinite(st) ? st : 1.0;
            let entry = loraMap.get(item.name);
            if (!entry) {
                entry = { name: item.name, s1: null, s2: null };
                loraMap.set(item.name, entry);
                loras.push(entry);
            }
            if (passKey === PASS_ONE) entry.s1 = strength;
            else entry.s2 = strength;
        }
    };
    addPassLoras(PASS_ONE, passes[PASS_ONE]?.loras);
    addPassLoras(PASS_TWO, passes[PASS_TWO]?.loras);

    // Merge sampler params across passes
    const mergeParam = (label, field, unit = "") => {
        const v1 = passes[PASS_ONE]?.[field];
        const v2 = passes[PASS_TWO]?.[field];
        const has1 = v1 !== undefined && v1 !== null && v1 !== "";
        const has2 = v2 !== undefined && v2 !== null && v2 !== "";
        if (!has1 && !has2) return null;
        if (has1 && has2 && String(v1) !== String(v2)) {
            return { label, value: `${v1} / ${v2}`, title: `1st pass ${v1}${unit} · 2nd pass ${v2}${unit}` };
        }
        const v = String(has2 ? v2 : v1);
        return { label, value: v, title: `${label}：${v}${unit}` };
    };
    const params = [
        mergeParam("Steps", "steps", " steps"),
        mergeParam("CFG", "cfg"),
        mergeParam("Sampler", "sampler"),
        mergeParam("Scheduler", "scheduler"),
    ].filter(Boolean);

    return { passes, keys, hasBoth, same, models, loras, params };
}
function shortClipId(clipId) {
    const s = String(clipId || "");
    if (s.length <= 18) return s;
    const parts = s.split("_");
    const tail = parts[parts.length - 1];
    return tail && tail.length <= 12 ? `…${tail}` : `…${s.slice(-10)}`;
}
function makeCopyButton(label, getText, timers) {
    const btn = el("button", "ahc-copy-btn");
    btn.type = "button";
    const ico = icon("copy");
    const txt = el("span", "", label);
    btn.append(ico, txt);
    btn.title = label;
    btn.setAttribute("aria-label", label);
    btn.disabled = !getText();
    let resetTimer = null;
    btn.addEventListener("click", async () => {
        const value = getText();
        if (!value) return;
        const ok = await copyTextToClipboard(value);
        if (!ok) return;
        clearTimeout(resetTimer);
        btn.classList.add("is-copied");
        ico.className = "pi pi-check";
        txt.textContent = "Copied";
        resetTimer = setTimeout(() => {
            btn.classList.remove("is-copied");
            ico.className = "pi pi-copy";
            txt.textContent = label;
        }, 1600);
        timers.add(resetTimer);
    });
    return btn;
}
function eyebrow(label, { right = null, video = false } = {}) {
    const row = el("div", "ahc-eyebrow");
    const left = el("span", "ahc-eyebrow-title");
    left.append(el("span", `ahc-eyebrow-dot${video ? " is-video" : ""}`), el("span", "", label));
    row.append(left);
    if (right) row.append(right);
    return row;
}

export class ClipPickerPanel {
    // fields: { get(name), set(name, value) } bound to the node widgets. fetchJson(path, options), url(path).
    constructor({ fields, fetchJson, url, stageWorkflow = false }) {
        this.fields = fields;
        this.fetchJson = fetchJson;
        this.url = url || (path => path);
        this.stageWorkflow = stageWorkflow;
        this.clips = [];
        this.drafts = [];
        this.page = "complete";
        this.projects = null;
        this.projectRows = new Map();
        this.loading = true;
        this.error = "";
        this.lastRun = null;
        this.cardScale = readCardScale();
        this.view = "all";          // all | chain (only the chain the next run continues)
        this.batch = false;         // batch lock / delete mode
        this.marked = new Set();
        this.root = el("div", "ahr ahc ahc-picker");
        this.root.tabIndex = -1;
        // one toast for the panel's lifetime, so a re-render does not swallow a message
        this.status = el("div", "ahr-toast ahc-toast");
        this.status.setAttribute("role", "status");
        this.request = 0;
        this.root.addEventListener("dblclick", event => {
            const node = event.target.closest?.(".ahc-card[data-clip-id]");
            if (!node || this.batch || event.target.closest("button, input, .ahr-clear-confirm, .ahc-rerun-confirm")) return;
            const clip = this.cards.find(c => c.clip_id === node.dataset.clipId);
            if (!clip) return;
            const before = this.beforeClick;
            if (before && Date.now() - before.at < 800) {
                this.fields.set("mode", before.mode);
                this.fields.set("clip_selection", before.selection);
                this.status.classList.remove("is-visible");
                this.render();
            }
            this.beforeClick = null;
            this.openDetail(clip);
        });
        this.render();
        this.reload();
    }

    get project() { return String(this.fields.get("project_name") || "Default_Project"); }
    get mode() { return normalizeMode(this.fields.get("mode")); }
    get passes() { return normalizePasses(this.fields.get("passes")); }
    get selection() { return String(this.fields.get("clip_selection") ?? LATEST); }
    get dualStage() { return this.stageWorkflow && this.passes === FLOW_DUAL; }
    get assetKind() { return !this.stageWorkflow ? "v2" : this.dualStage ? "stage_dual" : "stage_single"; }
    get refineId() { return this.dualStage ? String(this.fields.get("refine_clip") || "") : ""; }
    get cards() { return [...this.clips, ...this.drafts]; }
    get firstOnly() { return this.dualStage && Boolean(this.fields.get("draft_only")); }
    get sources() { return this.firstOnly ? firstPassSources(this.cards) : this.clips; }
    get draftPage() { return this.dualStage && this.page === "draft"; }
    get context() {
        return normalizeContext(this.fields.get("context_length"), this.fields.get("enable_audio_context"),
            this.fields.get("audio_context_length"));
    }

    set(name, value) {
        this.fields.set(name, value);
        this.render();
    }

    clearRefine() {
        this.fields.set("refine_clip", "");
        this.fields.set("refine_revision", "");
    }

    openPage(page) {
        this.page = page;
        this.batch = false;
        this.marked.clear();
        this.render();
    }

    chooseRefine(clip) {
        this.fields.set("refine_clip", clip.clip_id);
        this.fields.set("refine_revision", clip.stage_revision);
        this.render();
    }

    saved(info) {
        if (!this.stageWorkflow) return;
        const folder = name => String(name || "").replace(/[^\p{L}\p{N} _-]/gu, "").trim() || "Default_Project";
        if (info.project && folder(info.project) !== folder(this.project)) return;
        if (info.stage === "first" && this.dualStage && !this.refineId && !this.openedDraftOnSave) {
            this.openedDraftOnSave = true;
            this.openPage("draft");
        }
        if (info.stage === "second" && this.refineId === info.clip_id) {
            this.clearRefine();
            this.openPage("complete");
        }
        this.lastRun = info;
        this.reload({ projects: true });
    }

    // What the next run continues from, or null. Only meaningful in continue-previous mode.
    target() {
        if (this.mode !== MODE_CONTINUE) return null;
        return resolveTarget(this.sources, this.selection) || null;
    }

    // Picking a clip always means "continue from this one":
    //  - in new-segment mode it switches back to continue-previous mode;
    //  - picking the newest while following keeps following;
    //  - anything else pins that clip.
    pick(clip) {
        const following = isLatest(this.selection);
        const wasNew = this.mode !== MODE_CONTINUE;
        if (wasNew) this.fields.set("mode", MODE_CONTINUE);
        if (following && clip === this.sources[0]) {
            this.render();
            this.toast(wasNew ? `Switched to Continue previous, following latest: ${shotLabel(clip)}`
                : `Following the latest (${shotLabel(clip)}). To pin it, turn off “Follow latest”`);
            return;
        }
        this.set("clip_selection", clip.clip_id);
        if (wasNew) this.toast(`Switched to Continue previous, pinned: ${shotLabel(clip)}`);
    }

    setFollow(on) {
        if (this.mode !== MODE_CONTINUE) this.fields.set("mode", MODE_CONTINUE);
        if (on) return this.set("clip_selection", LATEST);
        const newest = this.sources[0];
        if (newest) this.set("clip_selection", newest.clip_id);
        else this.render();
    }

    toast(message, error = false) {
        if (!this.status) return;
        this.status.textContent = message;
        this.status.classList.toggle("is-error", error);
        this.status.classList.add("is-visible");
        clearTimeout(this.toastTimer);
        this.toastTimer = setTimeout(() => this.status?.classList.remove("is-visible"), 2600);
    }

    async reload({ projects = false, restorePage = false } = {}) {
        const id = ++this.request;
        if (projects) this.projects = null;
        this.ensureProjects();
        try {
            const data = await this.fetchJson(`/amiaomiao_h3/clip_bin/list?project=${encodeURIComponent(this.project)}&asset_kind=${this.assetKind}`);
            if (id !== this.request) return;
            const { drafts, completed } = splitStageCards(data.clips || []);
            this.clips = completed;
            this.drafts = drafts;
            if (restorePage && this.refineId) this.page = drafts.some(c => c.clip_id === this.refineId) ? "draft" : "complete";
            this.error = "";
        } catch (error) {
            if (id !== this.request) return;
            this.clips = [];
            this.drafts = [];
            this.error = error.message;
        }
        this.loading = false;
        this.render();
    }

    ensureProjects() {
        if (!this.projects) {
            const query = this.stageWorkflow ? `?asset_kind=${this.assetKind}` : "";
            const req = this.fetchJson(`/amiaomiao_h3/clip_bin/projects${query}`);
            this.projects = req;
            req.then(data => {
                if (this.projects !== req) return;
                this.projectRows = new Map((data.projects || []).filter(r => r?.name).map(r => [r.name, r]));
                this.syncProjectCardMeta();
            }).catch(() => {
                if (this.projects === req) this.projects = null;
            });
        }
        return this.projects;
    }

    clipThumbUrl(clip) {
        if (!clip?.thumbnail_url) return "";
        return this.url(clip.thumbnail_url + (clip.stage_revision ? `&v=${encodeURIComponent(clip.stage_revision)}` : ""));
    }

    currentProjectVisual() {
        const meta = this.projectRows.get(this.project);
        const newest = this.clips[0] || this.drafts[0] || null;
        const coverUrl = newest ? this.clipThumbUrl(newest) : (meta?.cover_url ? this.url(meta.cover_url) : "");
        const updatedAt = newest?.created_at || meta?.updated_at || "";
        return { coverUrl, updatedAt, meta };
    }

    syncProjectCardMeta() {
        if (!this.libCardRefs || !this.libCardRefs.card.isConnected) return;
        const { thumb, metaBox, card } = this.libCardRefs;
        const { coverUrl, updatedAt } = this.currentProjectVisual();
        if (coverUrl && thumb.dataset.src !== coverUrl) {
            thumb.dataset.src = coverUrl;
            const img = el("img");
            img.src = coverUrl;
            img.alt = "";
            img.draggable = false;
            img.addEventListener("error", () => {
                thumb.dataset.src = "";
                thumb.replaceChildren(thumbPlaceholder());
            });
            thumb.replaceChildren(img);
        } else if (!coverUrl && thumb.dataset.src !== "") {
            thumb.dataset.src = "";
            thumb.replaceChildren(thumbPlaceholder());
        }
        const full = fullTime(updatedAt);
        card.title = full
            ? `Click to open the clip project library (last updated: ${full})`
            : "Click to open the clip project library (switch, search, create, rename or delete)";
        if (this.loading && !this.clips.length && !this.drafts.length) {
            const count = Number(this.projectRows.get(this.project)?.clips);
            if (Number.isFinite(count) && count > 0) {
                metaBox.classList.remove("is-empty");
                const when = relativeTime(updatedAt);
                metaBox.replaceChildren(el("span", "ahc-lib-count", `${count} clips`));
                if (when) metaBox.append(el("span", "ahc-lib-dot", "·"), el("span", "ahc-lib-time", when));
            }
        }
    }

    showResult(message) {
        const info = message?.h3_clip_v2?.[0];
        if (info) this.lastRun = info;
        this.reload({ projects: true });
    }

    dispose() {
        clearTimeout(this.toastTimer);
        document.querySelector(".ahc-modal")?._close?.();
    }

    // ---------- layout: Scheme A Studio Split (Soft Luminous + Resize-Proof) ----------
    render() {
        // never rebuild under a text field being typed in (checkbox/radio/range is fine)
        if (this.root.contains(document.activeElement)
            && document.activeElement.matches?.("input:not([type=checkbox]):not([type=radio]):not([type=range]), textarea")) return;
        const railTop = this.railScroll?.scrollTop || 0;
        const stageTop = this.stageScroll?.scrollTop || 0;
        this.root.replaceChildren();
        const scale = normalizeCardScale(this.cardScale);
        this.cardScale = scale;
        this.root.dataset.density = "custom";
        this.root.dataset.compactCards = scale <= 0.75 ? "1" : "0";
        this.root.style.setProperty("--h3-card-scale", scale.toFixed(2));

        const split = el("div", "ahc-split");
        const rail = el("aside", "ahc-rail");
        this.railScroll = el("div", "ahc-rail-scroll");
        this.railScroll.append(this.projectBlock());
        if (this.refineId) {
            this.railScroll.append(this.refineBlock());
        } else {
            this.railScroll.append(this.modeBlock());
            const params = this.paramsBlock();
            if (params) this.railScroll.append(params);
        }
        rail.append(this.railScroll, this.planHud(), this.scaleFooter());

        const main = el("div", "ahc-main");
        const visible = this.visibleClips();
        main.append(this.stageTopbar(visible));
        const subbar = this.followSubbar();
        if (subbar) main.append(subbar);
        this.stageScroll = el("div", "ahc-stage-scroll");
        if (this.batch) this.stageScroll.append(this.batchBar(visible));
        this.stageScroll.append(this.clipGrid(visible));
        main.append(this.stageScroll);

        split.append(rail, main);
        this.root.append(split, this.status);
        this.railScroll.scrollTop = railTop;
        this.stageScroll.scrollTop = stageTop;
    }

    // ---------- Left Rail Block 1: Visual Project Card + Flow Switch + Actions ----------
    projectBlock() {
        const block = el("div", "ahc-block");
        const flowSeg = el("div", "ahc-seg");
        flowSeg.setAttribute("role", "radiogroup");
        flowSeg.setAttribute("aria-label", "Workflow");
        for (const [value, tip] of [
            [FLOW_DUAL, "Two-pass workflow (1st pass + 2nd-pass upscale): both continuation outputs are used, and both passes are saved"],
            [FLOW_SINGLE, "Single-pass workflow (samples once): only the 1st-pass continuation is used, and only the 1st pass is saved"]]) {
            const btn = el("button", "", value === FLOW_DUAL ? "Dual-pass" : "Single-pass");
            btn.type = "button";
            btn.title = tip;
            btn.setAttribute("role", "radio");
            btn.setAttribute("aria-checked", String(this.passes === value));
            btn.addEventListener("click", () => {
                if (this.passes === value) return;
                this.fields.set("passes", value);
                if (this.stageWorkflow) this.switchProject(this.project);
                else this.render();
            });
            flowSeg.append(btn);
        }
        const label = this.stageWorkflow ? (this.dualStage ? "Two-pass library" : "Single-pass library") : "Project library";
        block.append(eyebrow(label, { right: flowSeg }));

        // Visual Project Library Card Button (thumbnail + name + count/time -> opens library modal)
        const card = el("button", "ahc-lib-card");
        card.type = "button";
        card.setAttribute("aria-label", `Switch project library: ${this.project}`);
        card.addEventListener("click", () => this.openLibrary());

        const { coverUrl, updatedAt } = this.currentProjectVisual();
        const thumb = el("div", "ahc-lib-thumb");
        thumb.dataset.src = coverUrl;
        if (coverUrl) {
            const img = el("img");
            img.src = coverUrl;
            img.alt = "";
            img.draggable = false;
            img.addEventListener("error", () => {
                thumb.dataset.src = "";
                thumb.replaceChildren(thumbPlaceholder());
            });
            thumb.append(img);
        } else {
            thumb.append(thumbPlaceholder());
        }

        const info = el("div", "ahc-lib-info");
        info.append(el("strong", "ahc-lib-name", this.project));
        const metaBox = el("div", "ahc-lib-meta");
        const clipCount = this.clips.length;
        const draftCount = this.drafts.length;
        if (this.loading && !clipCount && !draftCount) {
            metaBox.append(el("span", "ahc-lib-time", "Loading…"));
        } else if (clipCount || draftCount) {
            if (this.dualStage && draftCount) {
                metaBox.append(
                    el("span", "ahc-lib-count", `${clipCount} final`),
                    el("span", "ahc-lib-dot", "·"),
                    el("span", "ahc-lib-time", `${draftCount} drafts`)
                );
            } else {
                const when = relativeTime(updatedAt);
                metaBox.append(el("span", "ahc-lib-count", `${clipCount} clips`));
                if (when) metaBox.append(el("span", "ahc-lib-dot", "·"), el("span", "ahc-lib-time", when));
            }
        } else {
            metaBox.classList.add("is-empty");
            metaBox.append(el("span", "ahc-lib-count", "Empty"), el("span", "ahc-lib-dot", "·"), el("span", "ahc-lib-time", "No clips yet"));
        }
        info.append(metaBox);

        const chev = el("span", "ahc-lib-chevron");
        chev.setAttribute("aria-hidden", "true");
        chev.append(icon("chevron-down"));
        card.append(thumb, info, chev);
        const full = fullTime(updatedAt);
        card.title = full
            ? `Click to open the clip project library (last updated: ${full})`
            : "Click to open the clip project library (switch, search, create, rename or delete)";
        this.libCardRefs = { card, thumb, metaBox };
        this.ensureProjects();
        block.append(card);

        // Action row directly underneath project card
        const actionsWrap = el("div", "ahc-lib-actions-wrap");
        const actions = el("div", "ahc-lib-actions");
        const browse = textButton("Browse", "folder-open", () => this.openLibrary());
        browse.title = "Open the clip project library (covers, content preview, rename, delete)";
        const create = textButton("New", "plus", () => this.showCreateProject(actionsWrap));
        create.title = "New clip project";
        const refresh = iconButton("refresh", "Refresh clips", () => this.reload({ projects: true }));
        actions.append(browse, create, refresh);
        actionsWrap.append(actions);
        block.append(actionsWrap);

        const openDir = textButton("Open project folder", "folder-open", () => this.openProjectFolder(openDir), "is-full ahc-open-dir-btn");
        openDir.title = `Open the local folder of “${this.project}” in the file manager`;
        block.append(openDir);

        return block;
    }

    async openProjectFolder(btn) {
        const project = this.project;
        if (!project || btn?.disabled) return;
        if (btn) btn.disabled = true;
        try {
            await this.fetchJson("/amiaomiao_h3/clip_bin/project/open", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ project }),
            });
            this.toast(`Opened the local folder of “${project}”`);
        } catch (error) {
            this.toast(`Failed to open folder: ${error.message}`, true);
        } finally {
            if (btn) btn.disabled = false;
        }
    }

    // Inline create inside the left rail action bar: Enter submits, Esc cancels.
    showCreateProject(container) {
        if (container.classList.contains("is-creating")) return container.querySelector(".ahc-create-input")?.focus();
        const saved = [...container.children];
        const form = el("form", "ahc-create-form");
        const input = el("input", "ahc-create-input");
        input.placeholder = "New project name…";
        input.maxLength = 80;
        input.setAttribute("aria-label", "New clip project name");
        const confirm = textButton("Create", "", () => {}, "is-solid");
        confirm.type = "submit";
        confirm.disabled = true;
        const error = el("div", "ahc-create-error");
        error.hidden = true;
        const restore = () => {
            container.classList.remove("is-creating");
            container.replaceChildren(...saved);
        };
        const cancel = iconButton("times", "Cancel", () => restore());
        input.addEventListener("input", () => {
            confirm.disabled = !input.value.trim();
            error.textContent = "";
            error.hidden = true;
        });
        input.addEventListener("keydown", event => {
            event.stopPropagation();
            if (event.key === "Escape") { event.preventDefault(); restore(); }
        });
        form.addEventListener("submit", async event => {
            event.preventDefault();
            const typed = input.value.trim();
            if (!typed) return;
            confirm.disabled = true;
            try {
                const data = await this.fetchJson("/amiaomiao_h3/clip_bin/project", { method: "POST",
                    headers: { "Content-Type": "application/json" }, body: JSON.stringify({ project: typed }) });
                input.blur();
                this.switchProject(data.name || typed);
                this.toast(`Created clip project “${data.name || typed}”`);
            } catch (err) {
                error.textContent = err.message;
                error.hidden = false;
                confirm.disabled = false;
                input.focus();
            }
        });
        form.append(input, confirm, cancel);
        container.classList.add("is-creating");
        container.replaceChildren(form, error);
        input.focus();
    }

    // ---------- Left Rail Block 2: Generation Mode Cards ----------
    modeBlock() {
        const block = el("div", "ahc-block");
        block.append(eyebrow("Generation mode"));
        const group = el("div", "ahc-mode-grid");
        group.setAttribute("role", "radiogroup");
        group.setAttribute("aria-label", "Mode");
        const target = this.target();
        const contSub = this.loading ? "Loading clips…"
            : isLatest(this.selection) ? this.sources.length ? `Follow latest · ${shotLabel(this.sources[0])}` : "Starts from scratch when there is no clip to continue"
            : target ? `Pinned · ${shotLabel(target)}`
            : "The pinned clip cannot be used for this stage";
        for (const [value, title, sub, tip] of [
            [MODE_CONTINUE, "Continue previous", contSub, "Continues from the selected clip (the latest by default); with an empty library it runs as a new segment"],
            [MODE_NEW, "New segment", "No context, start a new shot", "Continues from no clip; generates from scratch"],
        ]) {
            const card = el("button", "ahc-mode-card");
            card.type = "button";
            card.title = tip;
            card.setAttribute("role", "radio");
            card.setAttribute("aria-checked", String(this.mode === value));
            const top = el("div", "ahc-mode-card-top");
            top.append(el("strong", "", title), el("span", "ahc-mode-radio"));
            card.append(top, el("small", "", sub));
            card.addEventListener("click", () => { if (this.mode !== value) this.set("mode", value); });
            group.append(card);
        }
        block.append(group);
        return block;
    }

    // ---------- Left Rail Refine Mode Card (replaces Mode + Params while refining) ----------
    refineBlock() {
        const block = el("div", "ahc-block");
        block.append(eyebrow("2nd-pass-only mode", { video: true }));
        const selected = this.cards.find(c => c.clip_id === this.refineId && c.stage_revision === this.fields.get("refine_revision"));
        const card = el("div", "ahc-refine-card");
        const top = el("div", "ahc-refine-top");
        const thumbUrl = this.clipThumbUrl(selected);
        if (thumbUrl) {
            const thumb = el("div", "ahc-refine-thumb");
            const img = el("img");
            img.src = thumbUrl;
            img.alt = "";
            img.draggable = false;
            img.addEventListener("error", () => thumb.remove());
            thumb.append(img);
            top.append(thumb);
        }
        const meta = el("div", "ahc-refine-meta");
        meta.append(el("strong", "", selected ? shotLabel(selected) : "The selected card has changed"));
        let note = "Pick a card again or exit 2nd-pass-only";
        if (selected) {
            const parent = this.clips.find(c => c.clip_id === selected.parent_clip_id);
            const size = parent && resolutionOf(parent);
            if (parent) note = `From ${shotLabel(parent)}${size ? ` · 2nd pass needs ${size}` : ""}`;
            else if (selected.parent_clip_id && selected.parent_clip_id !== "[INITIAL]") note = "The original source clip was not found";
            else note = "2nd pass for a first-segment draft";
        }
        meta.append(el("small", "", note));
        top.append(meta);
        const cancel = textButton("Exit 2nd-pass-only, back to normal", "times", () => { this.clearRefine(); this.render(); }, "is-full");
        card.append(top, cancel);
        block.append(card);
        return block;
    }

    // ---------- Left Rail Block 3: Sampling & Continuation Params (1px hairline card) ----------
    paramsBlock() {
        const hasContext = this.fields.get("context_length") != null;
        if (!this.dualStage && !hasContext) return null;
        const block = el("div", "ahc-block");
        block.append(eyebrow(this.dualStage ? "Sampling & continuation" : "Continuation"));
        const box = el("div", "ahc-params-box");

        if (this.dualStage) {
            const row = el("div", "ahc-param-row");
            row.append(el("span", "ahc-param-lbl", "Passes"));
            const seg = el("div", "ahc-seg");
            seg.setAttribute("role", "group");
            seg.setAttribute("aria-label", "Sampling passes");
            for (const [label, draft] of [["1st + 2nd", false], ["1st only", true]]) {
                const btn = el("button", "", label);
                btn.type = "button";
                btn.title = draft ? "Run only the 1st pass and save it as a 1st-pass draft" : "Run the full 1st pass and 2nd-pass upscale";
                btn.setAttribute("aria-pressed", String(Boolean(this.fields.get("draft_only")) === draft));
                btn.addEventListener("click", () => this.set("draft_only", draft));
                seg.append(btn);
            }
            row.append(seg);
            box.append(row);
        }

        if (hasContext) {
            const { video_frames, audio, audio_frames } = this.context;
            const disabled = this.mode !== MODE_CONTINUE;

            const rOverlap = el("div", `ahc-param-row${disabled ? " is-dim" : ""}`);
            const lbl = el("span", "ahc-param-lbl", "Overlap frames");
            lbl.title = "Number of frames reused from the end of the previous clip. Motion Context uses this setting once the continuation info input is connected.";
            const frames = el("div", "ahc-seg is-compact");
            frames.setAttribute("role", "group");
            frames.setAttribute("aria-label", "Overlap frames");
            for (const value of CONTEXT_LENGTHS) {
                const btn = el("button", "", value);
                btn.type = "button";
                btn.disabled = disabled;
                btn.title = `${value} frames · ${(Number(value) / 24).toFixed(2)} s`;
                btn.setAttribute("aria-pressed", String(video_frames === Number(value)));
                btn.addEventListener("click", () => {
                    this.fields.set("context_length", value);
                    for (const item of frames.children) item.setAttribute("aria-pressed", String(item === btn));
                });
                frames.append(btn);
            }
            rOverlap.append(lbl, frames);
            box.append(rOverlap);

            const rAudio = el("div", `ahc-param-row${disabled ? " is-dim" : ""}`);
            const toggle = el("label", "ahc-toggle");
            toggle.title = "Carries over the audio from the end of the previous clip. Turning it off does not affect picture continuation.";
            const check = el("input");
            check.type = "checkbox";
            check.checked = audio;
            check.disabled = disabled;
            toggle.append(check, el("span", "ahc-switch"), el("span", "", "Audio continuation"));

            const field = el("label", `ahc-unit-field${disabled || !audio ? " is-disabled" : ""}`);
            const length = el("input");
            Object.assign(length, { type: "number", min: 0, max: AUDIO_LENGTH_MAX, step: 1, value: audio_frames, disabled: disabled || !audio });
            length.setAttribute("aria-label", "Audio continuation frames");
            length.title = "Counted in video frames. 0 means the same as the overlap frames.";
            field.append(length, el("span", "", "frames"));

            check.addEventListener("change", () => {
                this.fields.set("enable_audio_context", check.checked);
                length.disabled = disabled || !check.checked;
                field.classList.toggle("is-disabled", length.disabled);
            });
            length.addEventListener("change", () => {
                const value = normalizeContext(undefined, undefined, length.value).audio_frames;
                length.value = String(value);
                this.fields.set("audio_context_length", value);
            });

            rAudio.append(toggle, field);
            box.append(rAudio);
        }

        block.append(box);
        return block;
    }

    // ---------- Left Rail Bottom HUD: Next Run Plan ----------
    planHud() {
        const selected = this.cards.find(c => c.clip_id === this.refineId && c.stage_revision === this.fields.get("refine_revision"));
        const plan = this.loading ? { text: "Loading clips…", tone: "continue" }
            : this.refineId ? selected ? { text: `2nd pass only · ${shotLabel(selected)}`, tone: "refine" }
                : { text: "The selected card has changed; pick a card again", tone: "error" }
            : plannedStatus({ project: this.project, mode: this.mode, passes: this.firstOnly ? FLOW_SINGLE : this.passes,
                clips: this.sources, selection: this.selection });

        let mainText = plan.text;
        if (!this.refineId && this.dualStage && this.fields.get("draft_only") && plan.tone !== "error" && !this.loading) {
            mainText = `${mainText} · 1st pass only, saved as draft`;
        }

        const newest = this.sources[0];
        const pinned = !this.refineId && !this.loading && this.mode === MODE_CONTINUE && !isLatest(this.selection) ? this.target() : null;
        const isPinnedOld = Boolean(pinned && newest && pinned !== newest);
        const tone = isPinnedOld && plan.tone === "continue" ? "warn" : plan.tone;

        const hud = el("div", `ahc-hud is-${tone}`);
        hud.setAttribute("role", "status");
        const head = el("div", "ahc-hud-head");
        head.append(el("span", `ahc-status-dot is-${tone}`), el("span", "", "Next run"));
        hud.append(head, el("div", "ahc-hud-main", mainText));

        if (selected) {
            const parent = this.cards.find(c => c.clip_id === selected.parent_clip_id);
            const size = parent && resolutionOf(parent);
            if (parent && !parent.variants?.[PASS_TWO]?.has_latent) {
                hud.append(el("div", "ahc-hud-sub is-warn", `Finish the 2nd pass of ${shotLabel(parent)} first`));
            } else if (parent) hud.append(el("div", "ahc-hud-sub", `From ${shotLabel(parent)}${size ? ` · 2nd pass needs ${size}` : ""}`));
            else if (selected.parent_clip_id && selected.parent_clip_id !== "[INITIAL]") {
                hud.append(el("div", "ahc-hud-sub is-warn", "The original source clip was not found"));
            }
        } else if (isPinnedOld) {
            hud.append(el("div", "ahc-hud-sub is-warn", `Pinned to older clip ${shotLabel(pinned)} (latest is ${shotLabel(newest)}); a new branch starts here`));
        } else if (!this.refineId && !this.loading && this.mode === MODE_CONTINUE && !plan.missing && this.sources.length) {
            hud.append(el("div", "ahc-hud-sub", isLatest(this.selection) ? this.firstOnly ? "Follow latest · advances after a draft is saved" : "Follow latest · advances after a new final clip" : "This shot is pinned as the continuation source"));
        }

        if (plan.missing || isPinnedOld) {
            const fix = textButton("Back to follow latest", "history", () => {
                this.setFollow(true);
                this.toast("Back to following the latest");
            }, "ahc-hud-fix");
            hud.append(fix);
        }
        if (this.lastRun?.status && !this.loading) {
            hud.append(el("div", "ahc-hud-last", `Last run: ${this.lastRun.status}`));
        }
        return hud;
    }

    // ---------- Left Rail Bottom-Left Free Card-Size Slider (50%–200%, unified across all 4 nodes) ----------
    scaleFooter() {
        const foot = el("div", "ahc-rail-foot");
        const row = el("div", "ahc-scale-row");
        const label = el("span", "ahc-scale-lbl", "Card size");
        label.title = "Drag to scale the cards on the right (double-click to reset to 100%)";
        const slider = el("input", "ahc-scale-slider");
        slider.type = "range";
        slider.min = String(CARD_SCALE_MIN);
        slider.max = String(CARD_SCALE_MAX);
        slider.step = String(CARD_SCALE_STEP);
        slider.value = this.cardScale.toFixed(2);
        slider.style.setProperty("--slider-pct", scaleProgress(this.cardScale));
        slider.setAttribute("aria-label", "Card display size");
        slider.title = "Drag left or right to scale the cards (50%–200%, double-click to reset to 100%)";

        const valBtn = el("button", "ahc-scale-val", `${Math.round(this.cardScale * 100)}%`);
        valBtn.type = "button";
        valBtn.title = "Click to reset to 100%";

        const applyScale = (nextRaw, persist = false) => {
            const next = normalizeCardScale(nextRaw);
            this.cardScale = next;
            slider.value = next.toFixed(2);
            slider.style.setProperty("--slider-pct", scaleProgress(next));
            valBtn.textContent = `${Math.round(next * 100)}%`;
            valBtn.classList.toggle("is-default", Math.abs(next - CARD_SCALE_DEFAULT) < 0.001);
            this.root.dataset.density = "custom";
            this.root.dataset.compactCards = next <= 0.75 ? "1" : "0";
            this.root.style.setProperty("--h3-card-scale", next.toFixed(2));
            if (persist) {
                try {
                    localStorage.setItem(CARD_SCALE_KEY, next.toFixed(2));
                    localStorage.setItem(DENSITY_KEY, scaleToLegacyDensity(next));
                } catch { /* optional */ }
            }
        };
        valBtn.classList.toggle("is-default", Math.abs(this.cardScale - CARD_SCALE_DEFAULT) < 0.001);
        slider.addEventListener("pointerdown", event => event.stopPropagation());
        slider.addEventListener("input", () => applyScale(slider.value, false));
        slider.addEventListener("change", () => applyScale(slider.value, true));
        slider.addEventListener("dblclick", () => applyScale(CARD_SCALE_DEFAULT, true));
        label.addEventListener("dblclick", () => applyScale(CARD_SCALE_DEFAULT, true));
        valBtn.addEventListener("click", () => applyScale(CARD_SCALE_DEFAULT, true));

        row.append(label, slider, valBtn);
        foot.append(row);
        return foot;
    }

    visibleClips() {
        if (this.draftPage) return this.drafts;
        if (this.view !== "chain") return this.clips;
        return chainOf(this.cards, this.target()).filter(card => card.clip_stage !== "draft");
    }

    // ---------- Right Stage Topbar: Underline Tabs + View/Batch/Density ----------
    stageTopbar(visible) {
        const bar = el("div", "ahc-stage-topbar");
        if (this.dualStage) {
            const tabs = el("div", "ahc-utabs");
            tabs.setAttribute("role", "tablist");
            tabs.setAttribute("aria-label", "Clip library");
            for (const [page, label, count, cls] of [
                ["complete", "Final clips", this.clips.length, ""],
                ["draft", "1st-pass drafts", this.drafts.length, "is-draft"],
            ]) {
                const tab = el("button", `ahc-utab ${cls}`.trim());
                tab.type = "button";
                tab.setAttribute("role", "tab");
                tab.setAttribute("aria-selected", String(this.page === page));
                tab.append(el("span", "", label), el("span", "ahc-utab-num", this.loading ? "…" : String(count)));
                tab.addEventListener("click", () => this.openPage(page));
                tabs.append(tab);
            }
            bar.append(tabs);
        } else {
            const title = el("div", "ahc-stage-title");
            const countText = this.loading ? "…" : this.view === "chain" ? `${visible.length} / ${this.clips.length}` : String(this.clips.length);
            title.append(el("strong", "", this.stageWorkflow ? "Single-pass clips" : "Clips"), el("span", "ahc-utab-num", countText));
            bar.append(title);
        }

        const tools = el("div", "ahc-stage-tools");
        if (!this.draftPage) {
            const view = el("div", "ahc-seg");
            view.setAttribute("role", "radiogroup");
            view.setAttribute("aria-label", "View");
            for (const [value, label, tip] of [
                ["all", "All", "Show every clip in the project"],
                ["chain", "Chain", "Show only the branch the next run continues: the selected clip, the clip it came from, and so on back"],
            ]) {
                const option = el("button", "", label);
                option.type = "button";
                option.title = tip;
                option.setAttribute("role", "radio");
                option.setAttribute("aria-checked", String(this.view === value));
                option.disabled = value === "chain" && !this.target();
                option.addEventListener("click", () => { if (this.view !== value) { this.view = value; this.render(); } });
                view.append(option);
            }
            tools.append(view);
        }

        const batch = textButton(this.batch ? "Done" : "Batch", this.batch ? "check" : "check-square",
            () => { this.batch = !this.batch; this.marked.clear(); this.render(); }, this.batch ? "is-active" : "");
        batch.title = this.batch ? "Exit batch selection" : "Lock, unlock or delete clips in batch";
        batch.setAttribute("aria-pressed", String(this.batch));
        batch.disabled = !visible.length;
        tools.append(batch);

        bar.append(tools);
        return bar;
    }

    // ---------- Right Stage Subbar: Compact Follow Latest Toggle ----------
    followSubbar() {
        if ((this.draftPage && !this.firstOnly) || this.refineId) return null;
        const follow = isLatest(this.selection);
        const newest = this.sources[0];
        const pinned = follow ? null : resolveTarget(this.sources, this.selection);
        const bar = el("div", `ahc-stage-subbar${this.mode === MODE_NEW ? " is-idle" : ""}`);

        const box = el("label", "ahc-toggle");
        box.title = follow ? "On: every run continues from the latest clip and moves on when a new clip is saved. Click any card to pin that clip instead."
            : "Off: always continues from the selected clip. Turn on to continue from the latest each time.";
        const input = el("input");
        input.type = "checkbox";
        input.checked = follow;
        input.setAttribute("aria-label", "Follow latest");
        input.addEventListener("change", () => this.setFollow(input.checked));
        box.append(input, el("span", "ahc-switch"), el("span", "", "Follow latest"));

        let detail;
        if (this.loading) detail = "Loading the clip list…";
        else if (!newest && follow) detail = "No clip to continue; this run generates the first segment";
        else if (this.mode === MODE_NEW) detail = "New-segment mode: click any card to switch back to continuing";
        else if (follow) detail = `Auto-continuing the latest: ${shotLabel(newest)} · click a card to pin it`;
        else detail = pinned ? `Pinned: ${shotLabel(pinned)} · click another card to switch` : "The pinned clip is gone; pick a card again or turn on Follow latest";

        const hint = el("span", "ahc-stage-subbar-hint", detail);
        hint.title = detail;
        bar.append(box, hint);
        return bar;
    }

    batchBar(visible) {
        const bar = el("div", "ahc-batch-bar");
        const all = el("label", "ahc-batch-all");
        const box = el("input");
        box.type = "checkbox";
        const ids = visible.map(c => c.clip_id);
        const markedVisible = ids.filter(id => this.marked.has(id));
        box.checked = ids.length > 0 && markedVisible.length === ids.length;
        box.indeterminate = markedVisible.length > 0 && !box.checked;
        box.setAttribute("aria-label", "Select all");
        box.addEventListener("change", () => {
            if (box.checked) ids.forEach(id => this.marked.add(id)); else ids.forEach(id => this.marked.delete(id));
            this.render();
        });
        const chosen = this.cards.filter(c => this.marked.has(c.clip_id));
        const unlocked = chosen.filter(c => !c.locked);
        all.append(box, el("span", "", `Select all (${chosen.length} selected)`));

        const lock = textButton("Lock", "lock", () => this.setLocks(chosen, true));
        lock.disabled = !chosen.some(c => !c.locked);
        const unlock = textButton("Unlock", "unlock", () => this.setLocks(chosen, false));
        unlock.disabled = !chosen.some(c => c.locked);
        const remove = textButton(`Delete ${unlocked.length}`, "trash", () => {
            const confirm = el("div", "ahr-clear-confirm");
            confirm.setAttribute("role", "group");
            confirm.setAttribute("aria-label", "Confirm batch delete");
            const skipped = chosen.length - unlocked.length;
            const yes = textButton(`Delete ${unlocked.length}`, "trash", () => this.deleteMany(unlocked), "is-danger-solid");
            const no = textButton("Cancel", "", () => confirm.replaceWith(remove));
            confirm.append(el("span", "ahr-clear-text", skipped ? `Delete? ${skipped} locked will be kept` : "Delete?"), yes, no);
            confirm.addEventListener("keydown", event => {
                if (event.key === "Escape") { event.stopPropagation(); confirm.replaceWith(remove); remove.focus(); }
            });
            remove.replaceWith(confirm);
            no.focus();
        }, "is-danger");
        remove.disabled = !unlocked.length;
        if (chosen.length && !unlocked.length) remove.title = "All selected clips are locked";

        const spacer = el("span", "ahc-spacer");
        bar.append(all, spacer, lock, unlock, remove);
        return bar;
    }

    clipGrid(visible) {
        const grid = el("div", `ahc-grid${this.draftPage ? " is-drafts" : this.mode === MODE_NEW && !this.refineId ? " is-idle" : ""}`);
        grid.setAttribute("role", "listbox");
        grid.setAttribute("aria-label", this.draftPage ? "1st-pass drafts" : this.dualStage ? "Final clips" : "Clips");
        if (this.error) {
            grid.append(this.empty("exclamation-triangle", `Failed to load: ${this.error}`, true));
        } else {
            for (const clip of visible) grid.append(this.card(clip));
            if (!this.loading && this.draftPage && !visible.length) {
                grid.append(this.empty("inbox", "No 1st-pass drafts yet", false, "Run with “1st only” enabled in the left column and drafts will appear here to pick for the 2nd pass"));
            } else if (!this.loading && !this.clips.length && !this.draftPage) {
                grid.append(this.empty("inbox", this.dualStage ? "No final clips yet" : "This project has no clips yet", false, "Just run to generate the first shot, or click the project card on the left to switch libraries"));
            } else if (!this.loading && !visible.length) {
                grid.append(this.empty("share-alt", "No continuation chain to show"));
            }
        }
        return grid;
    }

    async setLocks(clips, locked) {
        const targets = clips.filter(c => !!c.locked !== locked);
        if (!targets.length) return;
        try {
            await this.fetchJson("/amiaomiao_h3/clip_bin/lock", { method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ project: this.project, clip_ids: targets.map(c => c.clip_id), locked }) });
            for (const clip of targets) clip.locked = locked;
            this.render();
            this.toast(`${targets.length} clips ${locked ? "locked" : "unlocked"}`);
        } catch (error) {
            this.toast(`${locked ? "Lock" : "Unlock"} failed: ${error.message}`, true);
        }
    }

    async deleteMany(clips) {
        try {
            const result = await this.fetchJson("/amiaomiao_h3/clip_bin/delete_many", { method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ project: this.project, clip_ids: clips.map(c => c.clip_id) }) });
            const deleted = result.deleted || [];
            if (deleted.includes(this.selection)) this.fields.set("clip_selection", LATEST);
            for (const id of deleted) this.marked.delete(id);
            const kept = (result.locked || []).length;
            this.toast(`Deleted ${deleted.length} clips${kept ? `; ${kept} locked kept` : ""}`);
            await this.reload({ projects: true });
        } catch (error) {
            this.toast(`Delete failed: ${error.message}`, true);
        }
    }

    // Rename in place. Click the name to edit; Enter / blur saves, Esc cancels.
    nameEditor(clip) {
        const name = el("button", "ahc-name ahc-name-edit", shotLabel(clip));
        name.type = "button";
        name.title = "Click to rename";
        name.setAttribute("aria-label", `Rename: ${shotLabel(clip)}`);
        name.addEventListener("click", event => {
            event.stopPropagation();
            const input = el("input", "ahr-name ahc-name-input");
            input.value = shotLabel(clip);
            input.maxLength = 60;
            input.setAttribute("aria-label", "Shot name");
            let done = false;
            const finish = async save => {
                if (done) return;
                done = true;
                const next = input.value.trim();
                if (!save || !next || next === shotLabel(clip)) { input.replaceWith(name); return; }
                try {
                    const data = await this.fetchJson("/amiaomiao_h3/clip_bin/rename", { method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ project: this.project, clip_id: clip.clip_id, shot_tag: next }) });
                    clip.shot_tag = data.shot_tag || next;
                    input.blur();
                    this.render();
                    this.toast(`Renamed to “${clip.shot_tag}”`);
                } catch (error) {
                    input.replaceWith(name);
                    this.toast(`Rename failed: ${error.message}`, true);
                }
            };
            input.addEventListener("keydown", e => {
                e.stopPropagation();
                if (e.key === "Enter") { e.preventDefault(); finish(true); }
                if (e.key === "Escape") { e.preventDefault(); finish(false); }
            });
            input.addEventListener("blur", () => finish(true));
            for (const type of ["click", "dblclick", "pointerdown"]) input.addEventListener(type, e => e.stopPropagation());
            name.replaceWith(input);
            input.focus();
            input.select();
        });
        return name;
    }

    empty(glyph, text, error = false, sub = "") {
        const box = el("div", `ahc-empty${error ? " is-error" : ""}`);
        box.append(icon(glyph), el("strong", "", text));
        if (sub) box.append(el("small", "", sub));
        return box;
    }

    videoUrl(clip, variant) {
        const file = clip.variants?.[variant]?.video_file;
        if (file && clip.subfolder) {
            const query = new URLSearchParams({ filename: file, subfolder: clip.subfolder, type: "output" });
            if (clip.stage_revision) query.set("v", clip.stage_revision);
            return this.url(`/view?${query}`);
        }
        return clip.video_url ? this.url(clip.video_url) : "";
    }

    bestVideo(clip) {
        for (const variant of [PASS_TWO, PASS_ONE]) {
            if (clip.variants?.[variant]?.has_video) return this.videoUrl(clip, variant);
        }
        return clip.has_video ? this.url(clip.video_url) : "";
    }

    // ---------- cards ----------
    card(clip) {
        const draft = clip.clip_stage === "draft";
        const refining = clip.clip_id === this.refineId && clip.stage_revision === this.fields.get("refine_revision");
        const newest = clip === this.sources[0];
        const canContinue = this.firstOnly ? Boolean(clip.variants?.[PASS_ONE]?.has_latent) : !draft;
        const continuing = canContinue && !this.refineId && this.mode === MODE_CONTINUE;
        const auto = continuing && isLatest(this.selection) && newest;
        const on = refining || auto || (continuing && this.selection === clip.clip_id);
        const card = el("article", `ahc-card${on ? " is-selected" : ""}${auto ? " is-auto" : ""}${refining ? " is-refining" : ""}${clip.locked ? " is-locked" : ""}`);
        card.setAttribute("role", "option");
        card.setAttribute("aria-selected", String(on));
        card.tabIndex = 0;
        card.dataset.clipId = clip.clip_id;
        card.title = !canContinue || this.refineId ? "Double-click for details" : "Click to continue from this clip, double-click for details";

        const cover = el("div", "ahc-cover");
        const thumbUrl = this.clipThumbUrl(clip);
        if (thumbUrl) {
            const image = el("img");
            image.src = thumbUrl;
            image.alt = "";
            image.loading = "lazy";
            image.draggable = false;
            image.addEventListener("error", () => image.replaceWith(icon("image")));
            cover.append(image);
        } else {
            cover.append(icon("image"));
        }
        cover.append(el("div", "ahc-cover-scrim"));

        if (this.bestVideo(clip)) {
            const play = el("button", "ahc-play");
            play.type = "button";
            play.title = "Play";
            play.setAttribute("aria-label", "Play");
            play.append(icon("play"));
            play.addEventListener("click", event => { event.stopPropagation(); this.openDetail(clip); });
            cover.append(play);
            this.hoverPreview(card, cover, clip);
        }

        if (refining) cover.append(el("span", "ahc-badge is-refining", "2nd pass only"));
        else if (on) cover.append(el("span", "ahc-badge", auto ? "Continue · auto" : "Continue · pinned"));
        else if (draft) cover.append(el("span", "ahc-badge is-draft", "1st-pass draft"));

        if (newest) cover.append(el("span", "ahc-newest", "Latest"));
        if (clip.locked) {
            const lockDot = el("span", "ahc-lock-dot");
            lockDot.title = "Locked";
            lockDot.append(icon("lock"));
            cover.append(lockDot);
        }

        // Hover-reveal frosted glass card tools
        const tools = el("div", "ahc-card-tools");
        const lock = el("button", `ahc-tbtn${clip.locked ? " is-locked" : ""}`);
        lock.type = "button";
        lock.title = clip.locked ? "Locked; click to unlock" : "Lock to prevent accidental deletion";
        lock.setAttribute("aria-label", lock.title);
        lock.setAttribute("aria-pressed", String(!!clip.locked));
        lock.append(icon(clip.locked ? "lock" : "lock-open"));
        lock.addEventListener("click", event => { event.stopPropagation(); this.setLock(clip, !clip.locked); });
        tools.append(lock, this.deleteButton(clip));

        if (this.dualStage && !draft && clip.stage_ready && !this.batch) {
            const confirm = el("div", "ahc-rerun-confirm");
            confirm.hidden = true;
            const cancel = () => { confirm.hidden = true; rerun.focus(); };
            const rerun = el("button", "ahc-tbtn ahc-tbtn-text");
            rerun.type = "button";
            rerun.disabled = Boolean(clip.locked);
            rerun.title = clip.locked ? "Unlock this final clip first" : "Keep the 1st-pass result and rerun the 2nd pass";
            rerun.append(icon("refresh"), el("span", "", "2nd pass"));
            rerun.addEventListener("click", event => {
                event.stopPropagation();
                confirm.hidden = !confirm.hidden;
                if (!confirm.hidden) confirm.querySelector("button")?.focus();
            });
            confirm.append(
                el("p", "", "When the 2nd pass succeeds it replaces the current 2nd-pass result; the 1st pass is unchanged."),
                textButton("Cancel", "", cancel),
                textButton("Rerun", "check", () => this.chooseRefine(clip), "is-danger-solid")
            );
            confirm.addEventListener("click", e => e.stopPropagation());
            card.addEventListener("keydown", event => {
                if (event.key === "Escape" && !confirm.hidden) { event.stopPropagation(); cancel(); }
            });
            tools.append(rerun);
            card.append(confirm);
        }
        cover.append(tools);

        if (this.batch) {
            const mark = el("input", "ahc-mark");
            mark.type = "checkbox";
            mark.checked = this.marked.has(clip.clip_id);
            mark.setAttribute("aria-label", `Select ${shotLabel(clip)}`);
            mark.addEventListener("click", e => e.stopPropagation());
            mark.addEventListener("change", () => {
                if (mark.checked) this.marked.add(clip.clip_id); else this.marked.delete(clip.clip_id);
                this.render();
            });
            cover.append(mark);
            card.classList.toggle("is-marked", mark.checked);
        }

        const body = el("div", "ahc-body");
        const nameRow = el("div", "ahc-name-row");
        nameRow.append(this.nameEditor(clip));
        const when = relativeTime(clip.created_at);
        if (when) {
            const time = el("span", "ahc-time", when);
            time.title = fullTime(clip.created_at);
            nameRow.append(time);
        }
        body.append(nameRow);

        const meta = el("div", "ahc-meta");
        const parent = parentLabel(clip, this.cards);
        meta.append(el("span", "", parent ? `From ${parent}` : "New segment"), el("span", "", resolutionOf(clip)));
        body.append(meta);

        const passes = el("div", "ahc-passes");
        const have = variantsOf(clip);
        for (const name of [PASS_ONE, PASS_TWO]) {
            if (have[name] === undefined) continue;
            const pill = el("span", `ahc-pass${name === PASS_TWO ? " is-two" : ""}`);
            pill.append(el("b", "", name === PASS_ONE ? "1st pass" : "2nd pass"), el("span", "", have[name] ? `${have[name].toFixed(1)}s` : "—"));
            passes.append(pill);
        }
        body.append(passes);

        if (refining || (draft && clip.stage_ready && !this.batch)) {
            const actions = el("div", "ahc-draft-actions");
            if (refining) {
                const selected = el("span", "ahc-draft-selected");
                selected.append(icon("check"), el("span", "", "Selected for 2nd pass only"));
                actions.append(selected);
            } else {
                actions.append(textButton("Run 2nd pass on this", "arrow-right", () => this.chooseRefine(clip), "is-solid is-full"));
            }
            body.append(actions);
        }
        card.append(cover, body);

        card.addEventListener("click", event => {
            if (event.detail > 1 || event.target.closest("button, input, .ahr-clear-confirm, .ahc-rerun-confirm")) return;
            if (this.batch) {
                if (this.marked.has(clip.clip_id)) this.marked.delete(clip.clip_id); else this.marked.add(clip.clip_id);
                this.render();
                return;
            }
            if (!canContinue || this.refineId) return;
            this.beforeClick = { at: Date.now(), mode: this.fields.get("mode"), selection: this.selection };
            this.pick(clip);
        });
        card.addEventListener("keydown", event => {
            if (event.target !== card) return;
            if (event.key === "Enter") { event.preventDefault(); this.openDetail(clip); }
            if (event.key === " ") {
                event.preventDefault();
                if (this.batch) {
                    if (this.marked.has(clip.clip_id)) this.marked.delete(clip.clip_id);
                    else this.marked.add(clip.clip_id);
                    this.render();
                } else if (canContinue && !this.refineId) this.pick(clip);
            }
        });
        return card;
    }

    hoverPreview(card, cover, clip) {
        const src = this.bestVideo(clip);
        let video = null, timer = null;
        const stop = () => {
            clearTimeout(timer);
            if (video) { video.pause(); video.removeAttribute("src"); video.load(); video.remove(); video = null; }
        };
        card.addEventListener("mouseenter", () => {
            timer = setTimeout(() => {
                if (!card.isConnected) return;
                video = el("video", "ahc-hover");
                Object.assign(video, { src, muted: true, loop: true, playsInline: true, autoplay: true });
                cover.insertBefore(video, cover.querySelector(".ahc-play"));
            }, 220);
        });
        card.addEventListener("mouseleave", stop);
    }

    // Delete with inline confirm (no browser dialog); locked cards cannot be deleted.
    deleteButton(clip) {
        const button = el("button", "ahc-tbtn is-danger");
        button.type = "button";
        button.title = clip.locked ? "Locked; unlock before deleting" : "Delete this clip";
        button.setAttribute("aria-label", button.title);
        button.append(icon("trash"));
        button.disabled = !!clip.locked;
        button.addEventListener("click", event => {
            event.stopPropagation();
            const confirm = el("div", "ahr-clear-confirm");
            confirm.setAttribute("role", "group");
            confirm.setAttribute("aria-label", "Confirm clip deletion");
            const yes = textButton("Delete", "trash", async () => {
                yes.disabled = true;
                try {
                    await this.fetchJson("/amiaomiao_h3/clip_bin/delete", { method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ project: this.project, clip_id: clip.clip_id }) });
                    if (this.selection === clip.clip_id) this.fields.set("clip_selection", LATEST);
                    this.toast(`Deleted ${shotLabel(clip)}`);
                    await this.reload({ projects: true });
                } catch (error) {
                    this.toast(`Delete failed: ${error.message}`, true);
                    confirm.replaceWith(button);
                }
            }, "is-danger-solid");
            const no = textButton("Cancel", "", () => confirm.replaceWith(button));
            confirm.append(el("span", "ahr-clear-text", "Delete?"), yes, no);
            confirm.addEventListener("click", e => e.stopPropagation());
            confirm.addEventListener("keydown", e => {
                if (e.key === "Escape") { e.stopPropagation(); confirm.replaceWith(button); button.focus(); }
            });
            button.replaceWith(confirm);
            no.focus();
        });
        return button;
    }

    async setLock(clip, locked) {
        try {
            await this.fetchJson("/amiaomiao_h3/clip_bin/lock", { method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ project: this.project, clip_ids: [clip.clip_id], locked }) });
            clip.locked = locked;
            this.render();
            this.toast(`${shotLabel(clip)} ${locked ? "locked" : "unlocked"}`);
        } catch (error) {
            this.toast(`Lock failed: ${error.message}`, true);
        }
    }

    openLibrary() {
        openLibraryBrowser({
            scope: "clips", current: this.project, url: this.url, clipAssetKind: this.assetKind,
            fetchJson: (path, options) => this.fetchJson(path, options),
            onUse: name => { this.switchProject(name); this.toast(`Switched to “${name}”`); },
            onPickClip: (name, clip) => {
                if (clip.clip_stage === "draft") {
                    this.switchProject(name);
                    this.openPage("draft");
                    this.chooseRefine(clip);
                } else {
                    this.switchProject(name, clip.clip_id);
                    this.toast(`Continuing ${shotLabel(clip)}`);
                }
            },
            onRenamed: (from, to) => { this.projects = null; if (this.project === from) this.switchProject(to); else this.render(); },
            onDeleted: (name, next) => { this.projects = null; if (next) this.switchProject(next); else this.render(); },
        });
    }

    switchProject(name, selection = LATEST) {
        this.batch = false;
        this.marked.clear();
        this.fields.set("project_name", name);
        this.fields.set("clip_selection", selection);
        this.clearRefine();
        this.page = "complete";
        this.openedDraftOnSave = false;
        this.projects = null;
        this.loading = true;
        this.clips = [];
        this.drafts = [];
        this.render();
        this.reload();
    }

    // ---------- detail (library-browser dialog shell) ----------
    openDetail(clip) {
        document.querySelector(".ahc-modal")?._close?.();
        const overlay = el("div", "ahl-overlay ahc-modal is-open");
        overlay.setAttribute("role", "dialog");
        overlay.setAttribute("aria-modal", "true");
        overlay.setAttribute("aria-label", shotLabel(clip));
        const dialog = el("div", "ahl-dialog ahc-dialog");
        const head = el("header", "ahl-head");
        const badge = el("span", "ahl-head-icon");
        badge.append(icon("video"));
        const close = el("button", "ahl-icon-btn ahl-close");
        close.type = "button";
        close.title = "Close";
        close.setAttribute("aria-label", "Close");
        close.append(icon("times"));
        const copyTimers = new Set();
        const headMeta = el("div", "ahc-head-meta");
        const createdText = fullTime(clip.created_at);
        if (createdText) headMeta.append(el("span", "ahc-head-time", createdText));
        if (clip.clip_id) {
            const idChip = el("button", "ahc-id-chip", `ID: ${shortClipId(clip.clip_id)}`);
            idChip.type = "button";
            idChip.title = `Click to copy the clip ID: ${clip.clip_id}`;
            let idReset = null;
            idChip.addEventListener("click", async () => {
                if (!(await copyTextToClipboard(clip.clip_id))) return;
                clearTimeout(idReset);
                idChip.classList.add("is-copied");
                idChip.textContent = "ID copied";
                idReset = setTimeout(() => {
                    idChip.classList.remove("is-copied");
                    idChip.textContent = `ID: ${shortClipId(clip.clip_id)}`;
                }, 1400);
                copyTimers.add(idReset);
            });
            headMeta.append(idChip);
        }
        head.append(badge, el("h2", "ahl-title", shotLabel(clip)), el("span", "ahl-count", this.project), headMeta, close);
        const body = el("div", "ahc-detail");
        const stage = el("div", "ahc-stage");
        const have = variantsOf(clip);
        const available = [PASS_TWO, PASS_ONE].filter(v => clip.variants?.[v]?.has_video);
        const player = el("video", "ahc-player");
        player.controls = true;
        player.playsInline = true;
        let activePass = available[0] || PASS_TWO;
        let onStagePassChange = null;
        const show = variant => {
            if (variant) activePass = variant;
            const src = variant ? this.videoUrl(clip, variant) : this.bestVideo(clip);
            if (src) { player.src = src; player.play().catch(() => {}); }
            onStagePassChange?.(activePass);
        };
        if (available.length > 1) {
            const seg = el("div", "ahl-seg");
            seg.setAttribute("role", "group");
            seg.setAttribute("aria-label", "Video");
            for (const variant of available) {
                const option = el("button", "ahl-seg-btn", variant);
                option.type = "button";
                option.setAttribute("aria-pressed", String(variant === available[0]));
                option.addEventListener("click", () => {
                    for (const b of seg.children) b.setAttribute("aria-pressed", String(b === option));
                    show(variant);
                });
                seg.append(option);
            }
            stage.append(seg);
        }
        if (this.bestVideo(clip)) { stage.append(player); show(available[0]); }
        else {
            const still = el("div", "ahc-still");
            if (clip.thumbnail_url) { const img = el("img"); img.src = this.url(clip.thumbnail_url); img.alt = ""; still.append(img); }
            else still.append(icon("image"));
            stage.append(still);
        }

        const info = el("aside", "ahc-info");
        const seedInfo = seedInfoOf(clip);
        const genMeta = normalizeGenMeta(clip);
        let activeTab = "overview";

        const hasGenMeta = genMeta.keys.length > 0;
        const totalLoraCount = genMeta.loras.length;
        const headlineModel = genMeta.models[0]?.name || "";

        // Top Segmented Tab Bar
        const tabWrap = el("div", "ahc-info-tabs");
        const tabList = el("div", "ahc-tab-seg");
        tabList.setAttribute("role", "tablist");
        const overviewTab = el("button", "ahc-tab-btn", "Overview · Prompt");
        overviewTab.type = "button";
        overviewTab.setAttribute("role", "tab");
        const recipeTab = el("button", "ahc-tab-btn");
        recipeTab.type = "button";
        recipeTab.setAttribute("role", "tab");
        recipeTab.append(el("span", "", "Recipe"));
        if (hasGenMeta) {
            recipeTab.append(el("span", "ahc-tab-badge", totalLoraCount ? `LoRA×${totalLoraCount}` : "Model"));
        }
        tabList.append(overviewTab, recipeTab);
        tabWrap.append(tabList);

        const infoBody = el("div", "ahc-info-body");

        const formatPassDur = name => {
            if (have[name] === undefined) return "";
            const v = clip.variants?.[name] || clip;
            return [have[name] ? `${have[name].toFixed(2)} s` : "", v.frames ? `${v.frames} frames` : ""].filter(Boolean).join(" · ");
        };

        const buildSpecBar = () => {
            const bar = el("div", "ahc-spec-bar");
            const items = [];
            for (const name of [PASS_ONE, PASS_TWO]) {
                const dur = formatPassDur(name);
                if (dur) items.push({ lbl: name === PASS_ONE ? "1st pass" : "2nd pass", val: dur, mono: true });
            }
            const res = resolutionOf(clip);
            if (res) items.push({ lbl: "Resolution", val: res, mono: true });
            const parent = parentLabel(clip, this.cards) || "New segment";
            items.push({ lbl: "From", val: parent, mono: false });

            items.forEach((item, idx) => {
                const isLastOdd = items.length % 2 === 1 && idx === items.length - 1;
                const c = el("div", `ahc-spec-cell${isLastOdd ? " is-wide" : ""}`);
                c.append(el("span", "ahc-spec-lbl", item.lbl));
                const v = el("strong", `ahc-spec-val${item.mono ? " is-mono" : ""}`, item.val || "—");
                v.title = item.val || "";
                c.append(v);
                bar.append(c);
            });
            return bar;
        };

        const buildSeedStrip = (label, displayText, copyVal) => {
            const row = el("div", "ahc-strip-card");
            const left = el("div", "ahc-strip-main");
            left.append(
                el("span", "ahc-strip-lbl", label),
                el("span", `ahc-seed-val${displayText ? "" : " is-empty"}`, displayText || "Not recorded"),
            );
            row.append(left);
            if (copyVal) row.append(makeCopyButton("Copy", () => copyVal, copyTimers));
            return row;
        };

        const renderOverview = () => {
            const frag = document.createDocumentFragment();
            frag.append(buildSpecBar());
            frag.append(buildSeedStrip("Seed", seedInfo.display, seedInfo.copyText));

            if (hasGenMeta) {
                const pill = el("button", "ahc-recipe-summary");
                pill.type = "button";
                const left = el("div", "ahc-recipe-summary-main");
                left.append(
                    el("span", "ahc-strip-lbl", "Model & LoRA"),
                    el("strong", "ahc-recipe-summary-name", headlineModel ? shortAssetName(headlineModel) : "Sampling recipe recorded"),
                );
                if (headlineModel) left.lastChild.title = headlineModel;
                const right = el("div", "ahc-recipe-summary-right");
                if (totalLoraCount) {
                    right.append(el("span", "ahc-lora-pill", `LoRA ×${totalLoraCount}`));
                }
                right.append(el("span", "ahc-recipe-jump", "Details →"));
                pill.append(left, right);
                pill.addEventListener("click", () => switchTab("recipe"));
                frag.append(pill);
            }

            const promptBox = el("section", "ahl-contents ahc-prompt");
            const promptHead = el("div", "ahl-section-head");
            promptHead.append(
                el("span", "", "Prompt"),
                makeCopyButton("Copy prompt", () => clip.prompt || "", copyTimers),
            );
            promptBox.append(promptHead, el("pre", clip.prompt ? "" : "is-empty", clip.prompt || "No prompt was connected when saving"));
            frag.append(promptBox);
            return frag;
        };

        const renderRecipe = () => {
            const frag = document.createDocumentFragment();

            if (!hasGenMeta) {
                const empty = el("div", "ahc-recipe-empty");
                empty.append(
                    icon("sliders-h"),
                    el("strong", "", "No model & LoRA recipe recorded"),
                    el("p", "", "This clip was saved by an older version; newly generated clips record the main model, LoRA weights and sampling parameters automatically."),
                );
                frag.append(empty);
            } else {
                // Model block(s) — full wrapped name, never truncated
                if (genMeta.models.length) {
                    const mBlock = el("div", "ahc-recipe-section");
                    const mHead = el("div", "ahc-recipe-head");
                    mHead.append(el("span", "", "Main model"));
                    if (genMeta.models.length === 1) {
                        mHead.append(makeCopyButton("Copy", () => genMeta.models[0].name, copyTimers));
                    }
                    mBlock.append(mHead);
                    for (const m of genMeta.models) {
                        const box = el("div", "ahc-model-box");
                        if (m.stage) box.append(el("span", "ahc-stage-tag", m.stage));
                        const mName = el("span", "ahc-model-name", shortAssetName(m.name));
                        mName.title = m.name;
                        box.append(mName);
                        if (genMeta.models.length > 1) {
                            box.append(makeCopyButton("Copy", () => m.name, copyTimers));
                        }
                        mBlock.append(box);
                    }
                    frag.append(mBlock);
                }

                // LoRAs block — unified across 1st & 2nd pass, full wrapped name + read-only weight pill
                const lBlock = el("div", "ahc-recipe-section");
                const lHead = el("div", "ahc-recipe-head");
                lHead.append(el("span", "", "LoRAs"), el("span", "ahc-recipe-count", `${genMeta.loras.length}`));
                lBlock.append(lHead);
                if (!genMeta.loras.length) {
                    lBlock.append(el("div", "ahc-lora-empty", "No LoRA used"));
                } else {
                    const list = el("div", "ahc-lora-list");
                    for (const item of genMeta.loras) {
                        const row = el("div", "ahc-lora-item");
                        const nameEl = el("div", "ahc-lora-name", shortAssetName(item.name));
                        nameEl.title = item.name;
                        const metaRow = el("div", "ahc-lora-meta");
                        const has1 = item.s1 !== null;
                        const has2 = item.s2 !== null;
                        if (genMeta.hasBoth) {
                            const stageText = has1 && has2 ? "1st · 2nd pass" : (has1 ? "1st pass only" : "2nd pass only");
                            metaRow.append(el("span", `ahc-stage-tag${has1 && has2 ? " is-both" : ""}`, stageText));
                        }
                        if (has1 && has2 && item.s1 !== item.s2) {
                            metaRow.append(
                                el("span", "ahc-weight-pill", `1st-pass weight ${item.s1.toFixed(2)}`),
                                el("span", "ahc-weight-pill", `2nd-pass weight ${item.s2.toFixed(2)}`),
                            );
                        } else {
                            const st = has1 ? item.s1 : item.s2;
                            metaRow.append(el("span", "ahc-weight-pill", `Weight ${st.toFixed(2)}`));
                        }
                        row.append(nameEl, metaRow);
                        list.append(row);
                    }
                    lBlock.append(list);
                }
                frag.append(lBlock);

                // Sampler params
                if (genMeta.params.length) {
                    const sBlock = el("div", "ahc-recipe-section");
                    const sHead = el("div", "ahc-recipe-head");
                    sHead.append(el("span", "", "Sampling parameters"));
                    if (genMeta.hasBoth && genMeta.params.some(p => p.value.includes(" / "))) {
                        sHead.append(el("span", "ahc-recipe-hint", "1st / 2nd pass"));
                    }
                    const grid = el("div", "ahc-param-grid");
                    for (const p of genMeta.params) {
                        const pc = el("div", "ahc-param-cell");
                        pc.title = p.title;
                        pc.append(el("span", "ahc-param-lbl", p.label));
                        pc.append(el("strong", "ahc-param-val", p.value));
                        grid.append(pc);
                    }
                    sBlock.append(sHead, grid);
                    frag.append(sBlock);
                }
            }

            // Seed strip
            frag.append(buildSeedStrip("Video seed", seedInfo.display, seedInfo.copyText));

            // Traceability footer
            const trace = el("div", "ahc-trace");
            const d1 = formatPassDur(PASS_ONE);
            const d2 = formatPassDur(PASS_TWO);
            if (d1 && d2 && d1 !== d2) {
                const r = el("div", "ahc-trace-row");
                r.append(el("span", "ahc-trace-lbl", "Duration detail"), el("span", "ahc-trace-val", `1st pass ${d1} / 2nd pass ${d2}`));
                trace.append(r);
            }
            if (createdText) {
                const r = el("div", "ahc-trace-row");
                r.append(el("span", "ahc-trace-lbl", "Created"), el("span", "ahc-trace-val", createdText));
                trace.append(r);
            }
            if (clip.clip_id) {
                const r = el("div", "ahc-trace-row");
                const right = el("div", "ahc-trace-id");
                const val = el("span", "ahc-trace-val", clip.clip_id);
                val.title = clip.clip_id;
                right.append(val, makeCopyButton("Copy", () => clip.clip_id, copyTimers));
                r.append(el("span", "ahc-trace-lbl", "Clip ID"), right);
                trace.append(r);
            }
            if (trace.childElementCount) frag.append(trace);
            return frag;
        };

        const renderInfoBody = () => {
            overviewTab.setAttribute("aria-selected", String(activeTab === "overview"));
            recipeTab.setAttribute("aria-selected", String(activeTab === "recipe"));
            infoBody.replaceChildren(activeTab === "overview" ? renderOverview() : renderRecipe());
            infoBody.scrollTop = 0;
        };
        const switchTab = tab => {
            if (activeTab === tab) return;
            activeTab = tab;
            renderInfoBody();
        };
        overviewTab.addEventListener("click", () => switchTab("overview"));
        recipeTab.addEventListener("click", () => switchTab("recipe"));
        onStagePassChange = null;

        renderInfoBody();

        // Sticky Footer Actions
        const actions = el("div", "ahl-actions ahc-info-foot");
        const use = el("button", "ahl-btn is-primary");
        use.type = "button";
        const current = this.target() === clip;
        const draft = clip.clip_stage === "draft";
        const label = draft ? "Run 2nd pass on this" :
            !current ? "Continue from this" : isLatest(this.selection) ? "Continuing (follow latest)" : "Continuing (pinned)";
        use.append(icon(current ? "check" : "link"), el("span", "", label));
        use.disabled = draft ? !clip.stage_ready || this.refineId === clip.clip_id : current || Boolean(this.refineId);
        use.addEventListener("click", () => { if (draft) this.chooseRefine(clip); else this.pick(clip); done(); });
        actions.append(use);

        info.append(tabWrap, infoBody, actions);
        body.append(stage, info);
        dialog.append(head, body);
        overlay.append(dialog);
        const onKey = event => { if (event.key === "Escape") { event.stopPropagation(); done(); } };
        const done = () => {
            for (const t of copyTimers) clearTimeout(t);
            copyTimers.clear();
            player.pause(); player.removeAttribute("src"); player.load();
            document.removeEventListener("keydown", onKey, true);
            overlay.remove();
        };
        overlay._close = done;
        close.addEventListener("click", done);
        overlay.addEventListener("pointerdown", event => { overlay._down = event.target === overlay; });
        overlay.addEventListener("click", event => { if (event.target === overlay && overlay._down) done(); });
        for (const type of ["pointerdown", "mousedown", "wheel", "dblclick"]) overlay.addEventListener(type, e => e.stopPropagation());
        document.addEventListener("keydown", onKey, true);
        document.body.append(overlay);
        use.focus();
    }
}

export class ClipSaverPanel {
    constructor() {
        this.root = el("div", "ahr ahc ahc-saver");
        this.result = null;
        this.render();
    }

    showResult(message) {
        this.result = message?.h3_clip_v2?.[0] || null;
        this.render();
    }

    render() {
        this.root.replaceChildren();
        const line = el("div", `ahc-plan is-${this.result ? "continue" : "idle"}`);
        line.setAttribute("role", "status");
        const head = el("div", "ahc-plan-main");
        head.append(icon(this.result ? "check-circle" : "save"),
            el("span", "ahc-plan-label", this.result ? "Saved" : "Save to"),
            el("span", "", this.result ? this.result.status.replace(/^Saved as /, "") : "the Clip Picker project"));
        line.append(head);
        if (this.result?.project) line.append(el("div", "ahc-plan-last", `Clip project library: ${this.result.project}`));
        this.root.append(line);
    }
}
