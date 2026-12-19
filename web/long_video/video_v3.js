import { app } from "../../../scripts/app.js";
import { api } from "../../../scripts/api.js";
import { addPanel } from "./dom_panel.js";
import { adjacentSelection, toggleMergeSelection } from "./deck_selection.js";
import { moveCard, parseOrder, pruneMissingExclusions, resolveDeckOrder } from "../clipstream/long_builder_order.js";
import {
    button,
    createFields,
    createPreview,
    createProjectBar,
    createShell,
    el,
    fetchJson,
    icon,
    mediaUrl,
    outputUrl,
    post,
    railGroup,
} from "./video_v3_ui.js";

const CUT = "AmiaomiaoH3_H3VideoCutterV3";
const BUILD = "AmiaomiaoH3_H3LongBuilderV3";
const LVM = "/amiaomiao_h3/lvm";
const CLIPS = "/amiaomiao_h3/clip_bin";
const SPEED = [["1.0x", "1.0× original"], ["0.75x", "0.75×"], ["0.5x", "0.5×"], ["custom", "Custom"]];

function stylesheet(id, file) {
    if (document.getElementById(id)) return;
    const link = el("link");
    link.id = id;
    link.rel = "stylesheet";
    link.href = new URL(file, import.meta.url).href;
    document.head.append(link);
}

function mediaCard({ name, badge, badgeKind = "video", imageUrl, durationText = "", facts = "", onPlay = null }) {
    const card = el("article", "ahv3-card");
    const cover = el("div", "ahv3-cover");
    const placeholder = icon("video");
    cover.append(placeholder);
    if (imageUrl) {
        const image = el("img");
        image.alt = "";
        image.draggable = false;
        image.loading = "lazy";
        image.src = mediaUrl(imageUrl);
        image.addEventListener("error", () => image.remove(), { once: true });
        cover.append(image);
    }
    cover.append(el("div", "ahv3-cover-scrim"));
    cover.append(el("span", `ahv3-card-badge is-${badgeKind}`, badge));
    if (durationText) cover.append(el("span", "ahv3-card-dur", durationText));
    if (onPlay) {
        const play = el("button", "ahv3-cover-play");
        play.type = "button";
        play.title = `Play ${name}`;
        play.setAttribute("aria-label", `Play ${name}`);
        play.append(icon("play"));
        play.addEventListener("click", event => {
            event.stopPropagation();
            onPlay();
        });
        cover.append(play);
    }

    const body = el("div", "ahv3-card-body");
    const titleRow = el("div", "ahv3-card-title-row");
    const title = el("strong", "ahv3-card-name", name);
    title.title = name;
    titleRow.append(title);
    const factsEl = el("div", "ahv3-facts", facts);
    const tools = el("div", "ahv3-card-tools");
    body.append(titleRow, factsEl, tools);
    card.append(cover, body);
    return { card, cover, body, titleRow, title, factsEl, tools };
}

export function installVideoV3(node, cut) {
    stylesheet("amiaomiao-h3-refs-style", "../refs/refs.css?v=20261207c");
    stylesheet("amiaomiao-h3-ui-theme-style", "../refs/ui_theme.css?v=20261207a");
    stylesheet("amiaomiao-ahv3", "./video_v3.css?v=20261216b");

    const lifetime = new AbortController();
    const { signal } = lifetime;
    const fields = createFields(node, signal);
    const { read, write, fieldRow } = fields;

    for (const widget of node.widgets || []) {
        widget.options ??= {};
        widget.options.hidden = true;
    }

    const { root, subtitleEl, rail, railScroll, railFoot, stage, toast, refreshDensity } = createShell(
        node,
        cut ? "H3 Video Cut V3" : "H3 Long Video Join V3",
        cut ? "Fixed-length cut · 24fps" : "Dual-pass clips",
        cut ? "sliders-h" : "video",
        cut ? "video" : "accent",
        signal,
    );
    root.classList.add(cut ? "ahv3-cutter" : "ahv3-builder");

    const preview = createPreview(signal);
    const clipKind = () => read("asset_kind") || "dual";
    const num = (min, max, step) => ({ numeric: { min, max, step, required: true } });

    let cards = [], ticket = 0, loading = false, loadError = "";
    let merge = null, confirmId = null, mutating = false;
    let pointerDragCleanup = null;
    let visualMode = () => {};
    let syncCutSource = () => {};

    function cancelPointerDrag() {
        if (!pointerDragCleanup) return;
        const cleanup = pointerDragCleanup;
        pointerDragCleanup = null;
        cleanup();
    }
    signal.addEventListener("abort", cancelPointerDrag, { once: true });

    function resetOrder() {
        write("clip_order", "");
        write("exclude_clips", "");
    }

    // ==================== LEFT CONTROL RAIL ====================
    let buildKindSeg = null;
    let syncBuildKind = () => {};
    if (!cut) {
        buildKindSeg = el("div", "ahv3-seg");
        buildKindSeg.setAttribute("role", "radiogroup");
        buildKindSeg.setAttribute("aria-label", "Clip source");
        const kindBtns = [["dual", "Dual-pass"], ["single", "Single-pass"]].map(([val, lbl]) => {
            const btn = el("button", "", lbl);
            btn.type = "button";
            btn.setAttribute("role", "radio");
            btn.dataset.segKey = val;
            btn.addEventListener("click", () => {
                if (btn.disabled || clipKind() === val) return;
                write("asset_kind", val);
                resetOrder();
                visualMode();
                syncBuildKind();
                void project.refresh();
                void reload();
            });
            buildKindSeg.append(btn);
            return { btn, val };
        });
        syncBuildKind = () => {
            const cur = clipKind();
            const locked = fields.isLocked("asset_kind", {});
            for (const { btn, val } of kindBtns) {
                btn.setAttribute("aria-checked", String(val === cur));
                btn.setAttribute("aria-pressed", String(val === cur));
                btn.disabled = locked;
            }
        };
    }

    const project = createProjectBar({
        parent: railScroll,
        fields,
        cut,
        signal,
        toast,
        kind: clipKind,
        headerRight: buildKindSeg,
        onRefresh: () => void reload(),
        onSelect(changed) {
            if (changed && !cut) resetOrder();
            merge = confirmId = null;
            void reload();
        },
    });

    if (cut) {
        // ---- Cutter Left Rail: Source Video, Split Mode & Params, Archive ----
        const srcGroup = railGroup(railScroll, "Source video input", "Windows file picker");
        const srcMetaEl = srcGroup.metaEl;

        const srcCard = el("button", "ahv3-src-card");
        srcCard.type = "button";
        srcCard.setAttribute("aria-label", "Choose the source video with the Windows file dialog");
        const srcCardIcon = el("span", "ahv3-src-card-icon");
        const srcCardInfo = el("span", "ahv3-src-card-info");
        const srcCardName = el("span", "ahv3-src-card-name", "Choose source video");
        const srcCardPath = el("span", "ahv3-src-card-path", "Opens the Windows file dialog");
        const srcCardPick = el("span", "ahv3-src-pick");
        srcCardPick.append(icon("folder-open"), el("span", "", "Choose"));
        srcCardInfo.append(srcCardName, srcCardPath);
        srcCard.append(srcCardIcon, srcCardInfo, srcCardPick);
        srcGroup.group.append(srcCard);

        const srcPreview = el("div", "ahv3-src-preview is-empty");
        const srcEmpty = el("div", "ahv3-src-empty");
        const srcEmptyMark = el("span", "ahv3-src-empty-mark");
        srcEmptyMark.append(icon("video"));
        srcEmpty.append(
            srcEmptyMark,
            el("strong", "", "No source video selected"),
            el("span", "", "The preview shows right in the node once a video is chosen"),
        );
        const srcVideo = el("video", "ahv3-src-video");
        srcVideo.controls = srcVideo.playsInline = true;
        srcVideo.preload = "metadata";
        srcVideo.hidden = true;
        const srcTop = el("div", "ahv3-src-top");
        const srcNameChip = el("span", "ahv3-src-name");
        const srcExpand = el("button", "ahv3-src-expand");
        srcExpand.type = "button";
        srcExpand.title = "Large preview";
        srcExpand.setAttribute("aria-label", "Large preview");
        srcExpand.append(icon("window-maximize"));
        srcTop.append(srcNameChip, srcExpand);
        srcTop.hidden = true;
        const srcOverlay = el("div", "ahv3-src-overlay", "Loading source preview…");
        srcOverlay.hidden = true;
        srcPreview.append(srcEmpty, srcVideo, srcTop, srcOverlay);
        srcGroup.group.append(srcPreview);

        const compatBar = el("div", "ahv3-src-compat");
        compatBar.hidden = true;
        compatBar.append(el("span", "", "The browser may not be able to play this codec"));
        const compatBtn = el("button", "ahv3-src-compat-btn", "Generate compatible preview");
        compatBtn.type = "button";
        compatBar.append(compatBtn);
        srcGroup.group.append(compatBar);

        const localBox = el("div", "ahv3-src-local");
        const localHead = el("button", "ahv3-src-local-head");
        localHead.type = "button";
        localHead.setAttribute("aria-expanded", "false");
        const localCaret = el("span", "ahv3-src-caret", "›");
        const localDot = el("span", "ahv3-src-local-dot");
        localDot.hidden = true;
        const localSummary = el("span", "ahv3-src-local-summary", "Paste a path manually (optional)");
        const localTag = el("span", "ahv3-src-local-tag", "Enabled");
        localTag.hidden = true;
        localHead.append(localCaret, localDot, localSummary, localTag);
        const localBody = el("div", "ahv3-src-local-body");
        localBody.hidden = true;
        const localInput = el("textarea", "ahv3-src-local-input");
        localInput.rows = 2;
        localInput.spellcheck = false;
        localInput.placeholder = "Paste a full path, e.g. C:\\Footage\\clip.mov (leave empty to use the video chosen above)";
        localBody.append(
            localInput,
            el("span", "ahv3-src-hint", "Only for when the system dialog is unavailable or on remote setups; leave empty to use the video above."),
        );
        localBox.append(localHead, localBody);
        srcGroup.group.append(localBox);

        let sourceResult = null;
        let sourceKey = "";
        let sourceToken = 0;
        let compatAttempted = false;

        function setLocalOpen(open) {
            localBox.classList.toggle("is-open", open);
            localHead.setAttribute("aria-expanded", String(open));
            localBody.hidden = !open;
        }

        function currentSource() {
            const custom = String(read("custom_path") || "").trim();
            const video = String(read("video") || "").trim();
            if (custom) return { key: `local:${custom}`, custom, video: "" };
            if (video) return { key: `input:${video}`, custom: "", video };
            return { key: "", custom: "", video: "" };
        }

        function stopSourcePreview() {
            sourceToken++;
            sourceResult = null;
            sourceKey = "";
            compatAttempted = false;
            compatBtn.disabled = false;
            compatBar.hidden = true;
            srcOverlay.hidden = true;
            srcOverlay.classList.remove("is-error");
            srcTop.hidden = true;
            srcVideo.hidden = true;
            srcVideo.pause();
            srcVideo.removeAttribute("src");
            srcVideo.load();
            srcPreview.classList.add("is-empty");
            srcEmpty.hidden = false;
        }

        function showSourceOverlay(text, error = false) {
            srcOverlay.hidden = false;
            srcOverlay.classList.toggle("is-error", error);
            srcOverlay.textContent = text;
        }

        function loadSourcePreview(src, token) {
            sourceResult = null;
            compatAttempted = false;
            compatBtn.disabled = false;
            compatBar.hidden = true;
            srcPreview.classList.remove("is-empty");
            srcEmpty.hidden = true;
            srcVideo.hidden = false;
            srcTop.hidden = false;
            const fallbackName = src.custom
                ? (src.custom.split(/[\\/]/).pop() || src.custom)
                : (src.video.split("/").pop() || src.video);
            srcNameChip.textContent = fallbackName;
            srcNameChip.title = fallbackName;
            srcVideo.pause();
            srcVideo.removeAttribute("src");
            srcVideo.load();
            showSourceOverlay("Loading source preview…");
            post(`${LVM}/source_preview`, { video: src.video, custom_path: src.custom }, signal)
                .then(result => {
                    if (signal.aborted || token !== sourceToken) return;
                    sourceResult = result;
                    if (result.name) {
                        srcNameChip.textContent = result.name;
                        srcNameChip.title = result.name;
                    }
                    srcVideo.src = mediaUrl(result.url);
                    srcVideo.load();
                })
                .catch(error => {
                    if (signal.aborted || token !== sourceToken) return;
                    showSourceOverlay(error.message || "Cannot load source preview", true);
                });
        }

        function syncSourcePreview(force = false) {
            const src = currentSource();
            if (!src.key) {
                if (sourceKey || !srcPreview.classList.contains("is-empty")) stopSourcePreview();
                return;
            }
            if (!force && src.key === sourceKey) return;
            stopSourcePreview();
            sourceKey = src.key;
            loadSourcePreview(src, sourceToken);
        }

        function renderSourceSummary() {
            const src = currentSource();
            const hasLocal = Boolean(src.custom);
            const hasSource = Boolean(src.key);
            const name = hasLocal
                ? (src.custom.split(/[\\/]/).pop() || src.custom)
                : src.video ? (src.video.split("/").pop() || src.video) : "";
            srcCard.classList.toggle("is-empty", !hasSource);
            srcCardIcon.replaceChildren(icon(hasLocal ? "folder-open" : "video"));
            srcCardName.textContent = hasSource ? name : "Choose source video";
            srcCardPath.textContent = hasLocal
                ? `Local · ${src.custom}`
                : src.video ? `input/${src.video}` : "Opens the Windows file dialog";
            srcCardPath.classList.toggle("is-local", hasLocal);
            srcCardPath.title = hasLocal ? src.custom : src.video ? `input/${src.video}` : "";
            srcCardName.title = hasSource ? name : "";
            srcCardPick.lastElementChild.textContent = hasSource ? "Change" : "Choose";
            srcCard.title = hasSource
                ? `Click to change the source video · current: ${hasLocal ? src.custom : `input/${src.video}`}`
                : "Click to open the Windows file dialog";
            srcMetaEl.textContent = hasLocal ? "Local path takes priority" : "Windows file picker";

            localBox.classList.toggle("is-active", hasLocal);
            localDot.hidden = !hasLocal;
            localTag.hidden = !hasLocal;
            localSummary.classList.toggle("is-mono", hasLocal);
            localSummary.textContent = hasLocal ? src.custom : "Paste a path manually (optional)";
            localSummary.title = hasLocal ? src.custom : "";
            if (document.activeElement !== localInput) localInput.value = hasLocal ? src.custom : "";
        }

        let pickerBusy = false;
        srcCard.addEventListener("click", async () => {
            if (pickerBusy || srcCard.disabled) return;
            pickerBusy = true;
            srcCard.disabled = true;
            try {
                const data = await post(`${LVM}/system_video_picker`, {}, signal);
                if (signal.aborted || data.cancelled || !data.path) return;
                const options = fields.widget("video")?.options?.values;
                const knownInput = data.inside_input && data.relative_path
                    && (!Array.isArray(options) || options.includes(data.relative_path));
                if (knownInput) {
                    write("custom_path", "");
                    write("video", data.relative_path);
                } else {
                    write("custom_path", data.path);
                }
                setLocalOpen(false);
                localInput.value = "";
                syncCutSource(true);
            } catch (error) {
                if (!signal.aborted) toast(error.message || "Cannot choose a video with the system file dialog", true);
            } finally {
                pickerBusy = false;
                srcCard.disabled = false;
            }
        });

        srcVideo.addEventListener("loadeddata", () => {
            if (!srcVideo.getAttribute("src")) return;
            srcOverlay.hidden = true;
            srcOverlay.classList.remove("is-error");
        });
        srcVideo.addEventListener("error", () => {
            if (!srcVideo.getAttribute("src") || signal.aborted) return;
            if (sourceResult?.proxy_url && !compatAttempted) {
                compatBtn.disabled = false;
                compatBar.hidden = false;
                showSourceOverlay("The browser cannot play this codec directly; generate a compatible preview.", true);
            } else {
                showSourceOverlay("Cannot play this video. Check that the file still exists, or choose again.", true);
            }
        });
        compatBtn.addEventListener("click", async () => {
            if (!sourceResult?.proxy_url || compatBtn.disabled) return;
            compatAttempted = true;
            compatBtn.disabled = true;
            compatBar.hidden = true;
            showSourceOverlay("Generating compatible preview…");
            try {
                const result = await post(sourceResult.proxy_url, {}, signal);
                if (signal.aborted) return;
                srcVideo.src = mediaUrl(result.url);
                srcVideo.load();
            } catch (error) {
                if (signal.aborted) return;
                compatAttempted = false;
                compatBtn.disabled = false;
                compatBar.hidden = false;
                showSourceOverlay(error.message || "Failed to generate compatible preview", true);
            }
        });
        srcExpand.addEventListener("click", () => {
            if (sourceResult) {
                preview.open(sourceResult.name || "Source video", sourceResult.url, sourceResult.proxy_url);
            }
        });
        signal.addEventListener("abort", () => {
            sourceToken++;
            srcVideo.pause();
            srcVideo.removeAttribute("src");
            srcVideo.load();
        }, { once: true });

        localHead.addEventListener("click", () => setLocalOpen(!localBox.classList.contains("is-open")));
        localInput.addEventListener("keydown", event => {
            if (event.key === "Enter" && !event.isComposing) {
                event.preventDefault();
                localInput.blur();
            }
        });
        localInput.addEventListener("input", () => {
            if (/[\r\n]/.test(localInput.value)) localInput.value = localInput.value.replace(/[\r\n]+/g, "");
        });
        localInput.addEventListener("change", () => {
            write("custom_path", localInput.value.trim());
            syncCutSource(true);
        });

        syncCutSource = (force = false) => {
            renderSourceSummary();
            syncSourcePreview(force);
        };

        const splitGroup = railGroup(railScroll, "Cut mode & parameters");
        const choices = el("div", "ahv3-mode-pair");
        choices.setAttribute("role", "group");
        choices.setAttribute("aria-label", "Cut mode");
        const fixed = () => read("split_mode") !== "smart";
        for (const [modeKey, label, desc, mark] of [
            ["fixed", "Fixed length", "Default overlap 22 frames", "clock"],
            ["smart", "Smart shots", "Default overlap 0 frames", "bolt"],
        ]) {
            const control = el("button", "ahv3-mode-card");
            control.type = "button";
            control.dataset.mode = modeKey;
            const headLine = el("strong", "ahv3-mode-head");
            headLine.append(icon(mark), el("span", "", label));
            control.append(headLine, el("small", "", desc));
            control.addEventListener("click", () => {
                write("split_mode", modeKey);
                visualMode();
                fields.refresh();
            });
            choices.append(control);
        }
        splitGroup.group.append(choices);

        const splitBox = el("div", "ahv3-param-box");
        fieldRow(splitBox, "segment_duration", "Clip duration (s)", { ...num(0.5, 120, 0.001), show: fixed });
        fieldRow(splitBox, "detection_sensitivity", "Cut sensitivity", {
            options: [["low", "Low"], ["medium", "Medium (recommended)"], ["high", "High"]],
            show: () => !fixed(),
        });
        const overlap = fieldRow(splitBox, "motion_context_frames", "Continuation overlap", {
            options: [
                ["auto", "Default (22 frames)"],
                ["0", "0 frames"],
                ["5", "5 frames"],
                ["22", "22 frames"],
                ["39", "39 frames"],
                ["56", "56 frames"],
            ],
        });
        fieldRow(splitBox, "scale_percent", "Scale (%)", num(10, 100, 1));
        fieldRow(splitBox, "playback_speed", "Clip slow motion", { options: SPEED });
        fieldRow(splitBox, "playback_speed_custom", "Custom slow motion", {
            ...num(0.1, 1, 0.1),
            show: () => read("playback_speed") === "custom",
        });
        fieldRow(splitBox, "align_to_h3_grid", "Align to H3 frame grid", { toggle: true, show: fixed });
        splitGroup.group.append(splitBox);

        visualMode = () => {
            const isFixed = fixed();
            for (const control of choices.children) {
                control.setAttribute("aria-pressed", String((control.dataset.mode === "fixed") === isFixed));
            }
            if (overlap.options?.[0]) {
                overlap.options[0].textContent = `Default (${isFixed ? 22 : 0} frames)`;
            }
            subtitleEl.textContent = isFixed ? "Fixed-length cut · 24fps" : "Smart shots · 24fps";
        };

        const archiveGroup = railGroup(railScroll, "Archive & preview");
        const archiveBox = el("div", "ahv3-param-box");
        fieldRow(archiveBox, "save_preview_mp4", "Generate MP4 preview", { toggle: true });
        fieldRow(archiveBox, "save_dtype", "Storage precision", {
            segments: [["int8", "int8"], ["fp16", "fp16"]],
        });
        archiveGroup.group.append(archiveBox);
    } else {
        // ---- Long Builder Left Rail: Join Params + Bottom Film Dock ----
        const optValues = (name, fallback) => {
            const values = fields.widget(name)?.options?.values;
            return Array.isArray(values) && values.length ? values : fallback;
        };
        const joinOpts = optValues("join_mode", [
            "auto（参数一致无损直拷，否则重编码）",
            "copy（只允许无损直拷，参数不一致报错）",
            "reencode（统一重编码）",
        ]).map((val, idx) => [val, ["Auto", "Lossless copy", "Re-encode"][idx] || val]);

        const paramGroup = railGroup(railScroll, "Join parameters");
        const paramBox = el("div", "ahv3-param-box");
        fieldRow(paramBox, "variant_policy", "Pass version", {
            options: optValues("variant_policy", ["优先二采（无则退回一采）", "仅一采", "仅二采"]),
            change: () => void reload(),
        });
        fieldRow(paramBox, "join_mode", "Join mode", {
            segments: joinOpts,
            fullSeg: true,
            stack: true,
        });
        fieldRow(paramBox, "fps", "Base frame rate", num(1, 240, 0.001));
        fieldRow(paramBox, "playback_speed", "Restore speed", {
            options: SPEED.map(([val, label]) => [
                val,
                val === "1.0x" ? "No restore" : val === "custom" ? label : `Restore from ${label}`,
            ]),
        });
        fieldRow(paramBox, "playback_speed_custom", "Clip slow-motion rate", {
            ...num(0.1, 1, 0.1),
            show: () => read("playback_speed") === "custom",
        });
        fieldRow(paramBox, "output_name", "Output filename (optional)", {
            stack: true,
            placeholder: "Leave empty to auto-name (project_clips_time.mp4)",
        });
        paramGroup.group.append(paramBox);

        visualMode = () => {
            subtitleEl.textContent = clipKind() === "single" ? "Single-pass clips" : "Dual-pass clips";
            syncBuildKind();
        };
    }

    // ==================== RIGHT MAIN STAGE ====================
    const stageTop = el("div", "ahv3-stage-top");
    const stageTopLeft = el("div", "ahv3-stage-top-left");
    const stageHeading = el("strong", "ahv3-stage-heading", cut ? "Cut clip wall" : "Shot timeline");
    const summaryPill = el("span", `ahv3-stat-pill ${cut ? "is-video" : "is-accent"}`);
    summaryPill.setAttribute("role", "status");
    const manualPill = cut ? null : el("span", "ahv3-stat-pill is-warn", "Manual order");
    if (manualPill) manualPill.hidden = true;
    stageTopLeft.append(stageHeading, summaryPill);
    if (manualPill) stageTopLeft.append(manualPill);

    const stageTopRight = el("div", "ahv3-stage-top-right");
    const refreshBtn = button("Refresh clips", "refresh", () => { void project.refresh(); void reload(); }, true);

    let confirmMergeBtn = null;
    let restoreAllBtn = null;
    const specialBtn = cut
        ? button("Merge adjacent clips", "link", () => { merge = merge ? null : new Set(); confirmId = null; renderDeck(); })
        : button("By shot number", "sort-amount-down", () => { write("clip_order", ""); renderDeck(); });

    if (cut) {
        confirmMergeBtn = button("Confirm merge", "check", () => void mutate("merge"));
        confirmMergeBtn.classList.add("is-primary");
        confirmMergeBtn.hidden = true;
        stageTopRight.append(confirmMergeBtn, specialBtn, refreshBtn);
    } else {
        restoreAllBtn = button("Restore all", "replay", () => {
            write("exclude_clips", "");
            renderDeck();
        });
        restoreAllBtn.classList.add("is-ok");
        restoreAllBtn.hidden = true;
        stageTopRight.append(restoreAllBtn, specialBtn, refreshBtn);
    }
    stageTop.append(stageTopLeft, stageTopRight);

    const banners = el("div", "ahv3-banners");
    const warningBanner = cut ? el("div", "ahv3-banner is-error") : null;
    const resultBanner = cut ? el("div", "ahv3-banner is-ok") : null;
    if (warningBanner) {
        warningBanner.hidden = true;
        warningBanner.setAttribute("role", "status");
        banners.append(warningBanner);
    }
    if (resultBanner) {
        resultBanner.hidden = true;
        resultBanner.setAttribute("role", "status");
        banners.append(resultBanner);
    }

    const stageScroll = el("div", "ahv3-stage-scroll");
    if (cut) {
        stageScroll.tabIndex = 0;
        stageScroll.setAttribute("role", "region");
        stageScroll.setAttribute("aria-label", "Cut clip list");
    }
    const deck = el("div", "ahv3-deck");
    stageScroll.append(deck);
    stage.append(stageTop, banners, stageScroll);

    // ==================== LONG BUILDER BOTTOM FILM DOCK ====================
    let showFilm = () => {};
    if (!cut) {
        const dock = el("div", "ahv3-film-dock");
        const dockHead = el("div", "ahv3-film-head");
        const dockTitle = el("strong", "ahv3-film-title");
        const liveDot = el("span", "ahv3-live-dot");
        liveDot.hidden = true;
        dockTitle.append(liveDot, el("span", "", "Final clip monitor"));
        const filmHud = el("span", "ahv3-film-hud", "Waiting to run");
        filmHud.setAttribute("role", "status");
        dockHead.append(dockTitle, filmHud);

        const filmPlayer = el("video", "ahv3-dock-player");
        filmPlayer.controls = filmPlayer.playsInline = true;
        filmPlayer.preload = "metadata";
        filmPlayer.hidden = true;

        const dockActs = el("div", "ahv3-film-acts");
        dockActs.hidden = true;
        const downloadLink = el("a", "ahv3-btn is-ok", "Download final clip");
        downloadLink.prepend(icon("download"));
        let latestFilm = null;
        const expandBtn = button("Enlarge", "window-maximize", () => {
            if (!latestFilm) return;
            preview.open(latestFilm.filename || "Joined final clip", latestFilm.href, null, { autoplay: true });
        });
        const reportBtn = button("Report", "file", () => {
            const open = reportBox.hidden;
            reportBox.hidden = !open;
            reportBtn.setAttribute("aria-pressed", String(open));
        });
        reportBtn.setAttribute("aria-pressed", "false");
        dockActs.append(downloadLink, expandBtn, reportBtn);

        const reportBox = el("pre", "ahv3-report-box");
        reportBox.hidden = true;

        dock.append(dockHead, filmPlayer, dockActs, reportBox);
        rail.insertBefore(dock, railFoot);

        filmPlayer.addEventListener("error", () => toast("Cannot play the final clip inline; click Enlarge or download it to view.", true));
        signal.addEventListener("abort", () => {
            filmPlayer.pause();
            filmPlayer.removeAttribute("src");
            filmPlayer.load();
        }, { once: true });

        showFilm = data => {
            const href = outputUrl(data);
            latestFilm = { ...data, href };
            filmPlayer.pause();
            filmPlayer.src = href;
            liveDot.hidden = false;
            filmPlayer.hidden = false;
            dockActs.hidden = false;
            filmHud.textContent = `${data.frames} frames · ${Number(data.seconds).toFixed(2)} s`;
            filmHud.classList.add("is-ready");
            downloadLink.href = href;
            downloadLink.download = data.filename;
            const warns = (data.warnings || []).filter(Boolean);
            reportBox.textContent = [data.report, ...warns].filter(Boolean).join("\n");
            reportBtn.classList.toggle("is-warn", warns.length > 0);
            reportBtn.title = warns.length ? `Join report (${warns.length} warnings)` : "Join report";
        };
    }

    // ==================== CUTTER ACTIONS ====================
    const cutIds = () => cards.map(card => Number(card.segment_id));

    async function mutate(action, id) {
        if (mutating) return;
        const name = project.current();
        const chosen = [...(merge || [])].sort((a, b) => a - b);
        if (action === "merge" && (chosen.length < 2 || !adjacentSelection(chosen, cutIds()))) return;
        mutating = true;
        try {
            await post(`${LVM}/${action}`, action === "merge"
                ? { project: name, segment_ids: chosen }
                : { project: name, segment_id: id }, signal);
            if (signal.aborted || project.current() !== name) return;
            merge = confirmId = null;
            toast(action === "merge" ? "Clips merged" : "Clip deleted");
            void project.refresh();
            await reload();
        } catch (error) {
            toast(error.message, true);
        } finally {
            mutating = false;
        }
    }

    function appendCut(card) {
        const id = Number(card.segment_id);
        const marked = Boolean(merge?.has(id));
        const durText = card.duration_sec ? `${Number(card.duration_sec).toFixed(2)}s` : "";
        const facts = [
            card.width && card.height ? `${card.width}×${card.height}` : "",
            card.frames ? `${card.frames} frames` : "",
        ].filter(Boolean).join(" · ");
        const item = mediaCard({
            name: card.tag || `Clip ${id}`,
            badge: `#${id}`,
            badgeKind: "video",
            imageUrl: card.thumbnail_url,
            durationText: durText,
            facts,
            onPlay: card.mp4_url ? () => preview.open(`Clip ${id}`, card.mp4_url, null, { autoplay: true }) : null,
        });
        item.card.classList.toggle("is-current", marked);
        item.card.dataset.card = String(id);

        if (confirmId === id) {
            const remove = el("button", "ahv3-card-btn is-danger", "Delete permanently");
            remove.type = "button";
            remove.prepend(icon("trash"));
            remove.addEventListener("click", () => void mutate("delete", id));
            const cancelBtn = el("button", "ahv3-card-btn", "Cancel");
            cancelBtn.type = "button";
            cancelBtn.addEventListener("click", () => { confirmId = null; renderDeck(); });
            item.tools.append(remove, cancelBtn);
        } else if (merge) {
            const pick = el("button", `ahv3-card-btn ahv3-pick${marked ? " is-ok" : ""}`);
            pick.type = "button";
            pick.append(icon(marked ? "check" : "plus"), el("span", "", marked ? "Selected" : "Select to merge"));
            pick.setAttribute("aria-pressed", String(marked));
            pick.style.flex = "1";
            pick.addEventListener("click", () => {
                merge = toggleMergeSelection(merge, id, cutIds());
                renderDeck(`[data-card="${id}"] .ahv3-pick`);
            });
            item.tools.append(pick);
        } else {
            const playBtn = el("button", "ahv3-card-btn");
            playBtn.type = "button";
            playBtn.append(icon("play"), el("span", "", "Preview"));
            playBtn.disabled = !card.mp4_url;
            playBtn.title = card.mp4_url ? "Preview clip MP4" : "No MP4 preview file";
            playBtn.addEventListener("click", () => preview.open(`Clip ${id}`, card.mp4_url, null, { autoplay: true }));

            const delBtn = el("button", "ahv3-card-ico is-danger");
            delBtn.type = "button";
            delBtn.title = "Delete clip";
            delBtn.setAttribute("aria-label", "Delete clip");
            delBtn.append(icon("trash"));
            delBtn.addEventListener("click", () => {
                confirmId = id;
                renderDeck(`[data-card="${id}"] .is-danger`);
            });
            item.tools.append(playBtn, delBtn);
        }
        deck.append(item.card);
    }

    // ==================== LONG BUILDER ORDERING & POINTER DRAG ====================
    function orderState() {
        const references = parseOrder(read("exclude_clips"));
        const excluded = new Set(references
            .map(reference => cards.find(card => String(card.clip_id) === reference)
                || cards.find(card => String(card.clip_id).includes(reference)
                    || String(card.shot_tag || "").includes(reference)))
            .filter(Boolean)
            .map(card => String(card.clip_id)));
        return { excluded, ...resolveDeckOrder(cards, read("clip_order"), excluded) };
    }

    function applyBuildMove(joinIds, sourceId, targetId, before, focusSelector) {
        write("clip_order", moveCard(joinIds, sourceId, targetId, before).join(","));
        renderDeck(focusSelector);
    }

    function bindBuildPointerDrag(handleEl, cardEl, card, state) {
        const dragId = String(card.clip_id);
        handleEl.addEventListener("pointerdown", event => {
            if (event.button !== 0) return;
            if (event.target.closest?.("button, a, input, select")) return;
            event.preventDefault();
            event.stopPropagation();
            cancelPointerDrag();

            const startX = event.clientX;
            const startY = event.clientY;
            let active = false;
            let ghost = null;
            let ghostBadge = null;
            let dropTargetId = "";
            let dropBefore = true;
            let scrollRaf = 0;
            let lastClientY = startY;

            const clearDrops = () => {
                for (const nodeEl of deck.querySelectorAll(".ahv3-card.is-drop-before, .ahv3-card.is-drop-after")) {
                    nodeEl.classList.remove("is-drop-before", "is-drop-after");
                }
            };

            const autoScroll = () => {
                scrollRaf = 0;
                if (!active) return;
                const box = stageScroll.getBoundingClientRect();
                const edge = 36;
                let dy = 0;
                if (lastClientY < box.top + edge) dy = -10;
                else if (lastClientY > box.bottom - edge) dy = 10;
                if (dy) {
                    stageScroll.scrollTop += dy;
                    scrollRaf = requestAnimationFrame(autoScroll);
                }
            };

            const finish = commit => {
                window.removeEventListener("pointermove", onMove, true);
                window.removeEventListener("pointerup", onUp, true);
                window.removeEventListener("pointercancel", onCancel, true);
                window.removeEventListener("keydown", onKeyDown, true);
                if (scrollRaf) cancelAnimationFrame(scrollRaf);
                clearDrops();
                cardEl.classList.remove("is-dragging");
                root.classList.remove("is-dragging-deck");
                ghost?.remove();
                ghost = null;
                pointerDragCleanup = null;
                if (commit && active && dropTargetId && dropTargetId !== dragId) {
                    applyBuildMove(state.joinIds, dragId, dropTargetId, dropBefore);
                }
            };

            const startGhost = ev => {
                active = true;
                cardEl.classList.add("is-dragging");
                root.classList.add("is-dragging-deck");
                ghost = el("div", "ahv3-drag-ghost");
                const thumbBox = el("div", "ahv3-drag-ghost-thumb");
                if (card.thumbnail_url) {
                    const img = el("img");
                    img.alt = "";
                    img.src = mediaUrl(card.thumbnail_url);
                    thumbBox.append(img);
                } else {
                    thumbBox.append(icon("video"));
                }
                const label = el("span", "ahv3-drag-ghost-name", card.shot_tag || "Shot");
                ghostBadge = el("span", "ahv3-drag-ghost-badge", "");
                ghost.append(thumbBox, label, ghostBadge);
                document.body.append(ghost);
                ghost.style.left = `${ev.clientX + 14}px`;
                ghost.style.top = `${ev.clientY - 14}px`;
            };

            const onMove = ev => {
                lastClientY = ev.clientY;
                if (!active) {
                    if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < 5) return;
                    startGhost(ev);
                }
                ev.preventDefault();
                ev.stopPropagation();
                ghost.style.left = `${ev.clientX + 14}px`;
                ghost.style.top = `${ev.clientY - 14}px`;

                clearDrops();
                dropTargetId = "";
                const candidates = [...deck.querySelectorAll(".ahv3-card.is-joinable")];
                for (const candidate of candidates) {
                    const cid = candidate.dataset.card;
                    if (!cid || cid === dragId) continue;
                    const rect = candidate.getBoundingClientRect();
                    if (ev.clientX >= rect.left - 10 && ev.clientX <= rect.right + 10
                        && ev.clientY >= rect.top - 10 && ev.clientY <= rect.bottom + 10) {
                        dropTargetId = cid;
                        dropBefore = ev.clientX < rect.left + rect.width / 2;
                        candidate.classList.add(dropBefore ? "is-drop-before" : "is-drop-after");
                        const previewIds = moveCard(state.joinIds, dragId, cid, dropBefore);
                        const nextPos = previewIds.indexOf(dragId) + 1;
                        if (ghostBadge) ghostBadge.textContent = nextPos > 0 ? `→ #${nextPos}` : "";
                        break;
                    }
                }
                if (!dropTargetId && ghostBadge) ghostBadge.textContent = "";
                if (!scrollRaf) scrollRaf = requestAnimationFrame(autoScroll);
            };

            const onUp = ev => {
                if (active) {
                    ev.preventDefault();
                    ev.stopPropagation();
                }
                finish(true);
            };
            const onCancel = () => finish(false);
            const onKeyDown = ev => {
                if (ev.key === "Escape") {
                    ev.preventDefault();
                    ev.stopPropagation();
                    finish(false);
                }
            };

            pointerDragCleanup = () => finish(false);
            window.addEventListener("pointermove", onMove, true);
            window.addEventListener("pointerup", onUp, true);
            window.addEventListener("pointercancel", onCancel, true);
            window.addEventListener("keydown", onKeyDown, true);
        });
    }

    function appendBuild(card, state) {
        const id = String(card.clip_id);
        const index = state.joinIds.indexOf(id);
        const excluded = state.excluded.has(id);
        const name = card.shot_tag || "Shot";
        const video = card.join_video_url ?? (card.join_has_video === false ? "" : card.video_url);
        const durText = card.video_duration_seconds ? `${Number(card.video_duration_seconds).toFixed(2)}s` : "";
        const facts = [
            card.video_width && card.video_height ? `${card.video_width}×${card.video_height}` : "",
            card.video_fps ? `${card.video_fps} fps` : "",
        ].filter(Boolean).join(" · ");

        const item = mediaCard({
            name,
            badge: index >= 0 ? `#${index + 1}` : excluded ? "Excluded" : "No video",
            badgeKind: index >= 0 ? "order" : excluded ? "off" : "muted",
            imageUrl: card.thumbnail_url,
            durationText: durText,
            facts,
            onPlay: video ? () => preview.open(name, video, null, { autoplay: true }) : null,
        });

        const parentId = String(card.parent_clip_id || "").trim();
        const initial = parentId.toUpperCase().startsWith("[INITIAL");
        const parentName = state.namesById.get(parentId);
        const lineageRow = el("div", "ahv3-lineage");
        const lineagePill = el(
            "span",
            `ahv3-lineage-pill${initial ? " is-init" : parentId ? " is-derived" : ""}`,
            initial ? "First" : parentId ? `From ${parentName || parentId.slice(-8)}` : "Source not recorded",
        );
        lineageRow.title = initial
            ? "First clip, no continuation source"
            : parentId
                ? `Derived from ${parentName ? `${parentName} · ` : ""}${parentId}`
                : "The archive did not record a continuation source";
        lineageRow.append(lineagePill);
        if (card.join_variant) {
            lineageRow.append(el("span", "ahv3-variant-tag", card.join_variant));
        }
        item.factsEl.before(lineageRow);

        item.card.classList.toggle("is-skipped", excluded || !card.has_video);
        item.card.classList.toggle("is-joinable", index >= 0);
        item.card.dataset.card = id;
        const selector = `[data-card="${CSS.escape(id)}"]`;

        if (index >= 0) {
            const grip = el("span", "ahv3-drag-grip", "⋮⋮");
            grip.title = "Hold and drag to reorder the final clip";
            grip.setAttribute("aria-hidden", "true");
            item.titleRow.append(grip);
            bindBuildPointerDrag(item.body, item.card, card, state);

            const nudge = el("div", "ahv3-nudge-group");
            nudge.setAttribute("role", "group");
            nudge.setAttribute("aria-label", "Reorder shot");
            for (const [delta, label, mark, key, opposite] of [
                [-1, "Move earlier", "arrow-left", "before", "after"],
                [1, "Move later", "arrow-right", "after", "before"],
            ]) {
                const moveBtn = el("button", `ahv3-card-ico ahv3-move-${key}`);
                moveBtn.type = "button";
                moveBtn.title = label;
                moveBtn.setAttribute("aria-label", label);
                moveBtn.append(icon(mark));
                moveBtn.disabled = !state.joinIds[index + delta];
                moveBtn.addEventListener("click", () => {
                    const next = index + delta;
                    const focus = state.joinIds[next + delta] ? key : opposite;
                    applyBuildMove(state.joinIds, id, state.joinIds[next], delta < 0, `${selector} .ahv3-move-${focus}`);
                });
                nudge.append(moveBtn);
            }
            item.tools.append(nudge);
        } else {
            item.tools.append(el("span"));
        }

        const toggleBtn = el("button", `ahv3-card-btn ahv3-include${excluded ? " is-ok" : ""}`);
        toggleBtn.type = "button";
        toggleBtn.append(icon(excluded ? "plus" : "minus"), el("span", "", excluded ? "Include" : "Exclude"));
        toggleBtn.disabled = !card.has_video;
        toggleBtn.addEventListener("click", () => {
            if (excluded) state.excluded.delete(id);
            else state.excluded.add(id);
            write("exclude_clips", [...state.excluded].join(","));
            renderDeck(`${selector} .ahv3-include`);
        });
        item.tools.append(toggleBtn);

        deck.append(item.card);
    }

    // ==================== DECK RENDER & RELOAD ====================
    function renderDeck(focus) {
        if (signal.aborted) return;
        cancelPointerDrag();
        deck.replaceChildren();
        refreshBtn.disabled = loading;
        summaryPill.classList.toggle("is-error", Boolean(loadError));
        deck.setAttribute("aria-busy", String(loading));

        if (cut) {
            confirmMergeBtn.hidden = !merge;
            confirmMergeBtn.disabled = !merge || merge.size < 2;
            confirmMergeBtn.lastElementChild.textContent = merge ? `Confirm merge (${merge.size})` : "Confirm merge";
            const label = merge ? "Cancel merge" : "Merge adjacent clips";
            specialBtn.lastElementChild.textContent = label;
            specialBtn.title = label;
            specialBtn.setAttribute("aria-label", label);
            specialBtn.classList.toggle("is-danger", Boolean(merge));
            specialBtn.disabled = cards.length < 2 && !merge;
        } else {
            const hasOrder = Boolean(read("clip_order"));
            specialBtn.disabled = !hasOrder;
            if (manualPill) manualPill.hidden = !hasOrder;
        }

        if (!cards.length) {
            if (!loading) project.syncDeck({ count: 0, coverUrl: "", updatedAt: "", loaded: !loadError });
            if (restoreAllBtn) restoreAllBtn.hidden = true;
            summaryPill.textContent = loadError || (loading ? "Reading…" : "0 clips");
            deck.append(el(
                "div",
                loading ? "ahv3-empty is-loading" : "ahv3-empty",
                loadError
                    ? `Cannot read clips: ${loadError}`
                    : loading
                        ? "Reading project clips…"
                        : cut
                            ? "Choose a source video and run the cut; clips are archived here automatically."
                            : "After results are archived with the H3 clip save node, shots appear here automatically.",
            ));
            return;
        }

        const coverCard = cards.find(c => c.thumbnail_url) || cards[0];
        project.syncDeck({
            count: cards.length,
            coverUrl: coverCard?.thumbnail_url || "",
            updatedAt: coverCard?.created_at || "",
            loaded: true,
        });

        if (cut) {
            summaryPill.textContent = merge ? `${merge.size} adjacent selected` : `${cards.length} clips`;
            cards.forEach(appendCut);
        } else {
            const state = orderState();
            state.namesById = new Map(cards.map(card => [String(card.clip_id), card.shot_tag]));
            const included = state.deck.filter(card => state.joinIds.includes(String(card.clip_id)));
            const seconds = included.reduce((total, card) => total + Number(card.video_duration_seconds || 0), 0);
            summaryPill.textContent = `${included.length} / ${cards.length} clips included${seconds ? ` · ${seconds.toFixed(2)}s` : ""}`;
            if (restoreAllBtn) {
                const offCount = state.excluded.size;
                restoreAllBtn.hidden = offCount === 0;
                if (offCount > 0) restoreAllBtn.lastElementChild.textContent = `Restore all (${offCount})`;
            }
            state.deck.forEach(card => appendBuild(card, state));
        }

        if (focus) deck.querySelector(focus)?.focus({ preventScroll: true });
    }

    async function reload() {
        const current = ++ticket;
        const name = project.current();
        const kind = clipKind();
        loading = true;
        loadError = "";
        cards = [];
        renderDeck();
        try {
            const query = new URLSearchParams({ project: name });
            if (!cut) {
                query.set("asset_kind", kind);
                query.set("variant_policy", read("variant_policy") || "");
                query.set("probe", "1");
                query.set("join_view", "1");
            }
            const data = await fetchJson(`${cut ? `${LVM}/segments` : `${CLIPS}/list`}?${query}`, { signal });
            if (signal.aborted || current !== ticket) return;
            cards = cut
                ? [...(data.segments || [])].sort((a, b) => a.segment_id - b.segment_id)
                : (data.clips || []).map(card => ({ ...card, has_video: card.join_has_video ?? card.has_video }));

            // Clean up deleted clip_ids lingering in exclude_clips so old exclusions stay tidy.
            if (!cut && cards.length > 0) {
                const rawExcluded = read("exclude_clips");
                if (rawExcluded) {
                    const pruned = pruneMissingExclusions(rawExcluded, cards);
                    if (pruned !== String(rawExcluded)) write("exclude_clips", pruned);
                }
            }
        } catch (error) {
            if (signal.aborted || current !== ticket) return;
            loadError = error.message;
        } finally {
            if (current === ticket) {
                loading = false;
                renderDeck();
            }
        }
    }

    deck.addEventListener("keydown", event => {
        if (event.key === "Escape" && confirmId != null) {
            confirmId = null;
            renderDeck();
        }
    });

    const changeEvent = cut ? "amiaomiao_h3/lvm/changed" : "amiaomiao_h3/clip_bin/changed";
    const onChanged = event => {
        const name = event.detail?.project;
        if (!name || name === project.current()) {
            void project.refresh();
            void reload();
        }
    };
    api.addEventListener(changeEvent, onChanged);
    signal.addEventListener("abort", () => api.removeEventListener(changeEvent, onChanged), { once: true });

    addPanel(node, "h3_video_v3", root, cut ? 560 : 540);
    return {
        root,
        destroy: () => lifetime.abort(),
        controls: () => {
            fields.refresh();
            syncBuildKind();
            syncCutSource();
        },
        refresh() {
            fields.refresh();
            refreshDensity();
            visualMode();
            syncCutSource();
            void project.refresh();
            void reload();
        },
        executed(data) {
            const row = (cut ? data?.h3v3_cut : data?.h3v3_film)?.[0];
            if (!row) return;
            if (cut) {
                resultBanner.textContent = `Saved ${row.segments} clips to "${row.project}"${row.previews ? ` · ${row.previews} MP4 previews` : ""}`;
                resultBanner.hidden = false;
                warningBanner.textContent = row.warning || "";
                warningBanner.hidden = !row.warning;
                void project.refresh();
                void reload();
            } else {
                showFilm(row);
            }
        },
    };
}

app.registerExtension({
    name: "Amiaomiao.H3.VideoWorkflowV3",
    async beforeRegisterNodeDef(type, data) {
        if (data.name !== CUT && data.name !== BUILD) return;
        const proto = type.prototype;
        for (const [event, action] of Object.entries({
            onNodeCreated() {
                this._h3VideoV3 = installVideoV3(this, data.name === CUT);
                this._h3VideoV3.refresh();
            },
            onConfigure() {
                if (this.outputs?.length) {
                    // Let LiteGraph finish restoring downstream slots before disconnecting old links.
                    queueMicrotask(() => {
                        for (let index = (this.outputs?.length ?? 0) - 1; index >= 0; index--) {
                            this.removeOutput(index);
                        }
                    });
                }
                this._h3VideoV3?.refresh();
            },
            onConnectionsChange() { this._h3VideoV3?.controls(); },
            onExecuted(message) { this._h3VideoV3?.executed(message); },
            onRemoved() { this._h3VideoV3?.destroy(); },
        })) {
            const original = proto[event];
            proto[event] = function (...args) {
                const output = original?.apply(this, args);
                action.apply(this, args);
                return output;
            };
        }
    },
});
