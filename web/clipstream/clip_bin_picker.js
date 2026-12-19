// Modified by RAFOLIE 2026-09-28: Nodes 2.0 DOM layout and lifecycle.
import { addDeleteButton } from "./delete_button.js";
import { addPanel } from "./dom_panel.js";
import { createProjectMenu } from "./project_menu.js";
import { app } from "../../../scripts/app.js";
import { api } from "../../../scripts/api.js";

/**
 * MiniMax H3 Clip Bin - Visual Non-Linear Timeline & Interactive Card Deck Extension.
 *
 * Implements:
 * - Horizontal carousel of clip cards directly inside MiniMaxClipBinPicker node.
 * - Thumbnail previews (First Frame & Tail Handover Frame).
 * - Click-to-select active continuation source (highlights card, syncs clip_selection widget).
 * - Special Auto / Initial mode card.
 * - Auto-refresh on generation completion.
 */

// Inject CSS stylesheet into page header
const styleId = "amiaomiao-amiao-minimax-clip-bin-styles";
if (!document.getElementById(styleId)) {
    const link = document.createElement("link");
    link.id = styleId;
    link.rel = "stylesheet";
    link.type = "text/css";
    link.href = new URL("./clip_bin_picker.css", import.meta.url).href;
    document.head.appendChild(link);
}

app.registerExtension({
    name: "Amiaomiao.H3.MiniMaxH3.ClipBinPicker",

    async beforeRegisterNodeDef(nodeType, nodeData, appInstance) {
        if (nodeData.name !== "AmiaomiaoH3_MiniMaxClipBinPicker" && nodeData.name !== "AmiaomiaoH3_MiniMaxClipBinDualPicker") {
            return;
        }

        // Prevent node from shrinking below one card's display size
        nodeType.prototype.min_size = [320, 200];

        const onNodeCreated = nodeType.prototype.onNodeCreated;
        nodeType.prototype.onNodeCreated = function () {
            const r = onNodeCreated ? onNodeCreated.apply(this, arguments) : undefined;
            this.imgs = null;
            // Force minimum size so cards are always visible
            if (this.size[0] < 320 || this.size[1] < 200) {
                this.setSize([Math.max(this.size[0], 320), Math.max(this.size[1], 200)]);
            }
            setupClipBinPickerWidget(this, nodeData.name === "AmiaomiaoH3_MiniMaxClipBinDualPicker" ? "dual" : "single");
            if (nodeData.name === "AmiaomiaoH3_MiniMaxClipBinDualPicker") {
                // Leave room for seven outputs, controls and the card gallery.
                // Only creation sets this default; saved workflow sizes win later.
                this.setSize([Math.max(this.size[0], 680), Math.max(this.size[1], 640)]);
            }
            return r;
        };

        const onConfigure = nodeType.prototype.onConfigure;
        nodeType.prototype.onConfigure = function () {
            const r = onConfigure ? onConfigure.apply(this, arguments) : undefined;
            this.imgs = null;
            this._h3ClipRefresh?.();
            return r;
        };

        const onExecuted = nodeType.prototype.onExecuted;
        nodeType.prototype.onExecuted = function (message) {
            const r = onExecuted ? onExecuted.apply(this, arguments) : undefined;
            // Prevent ComfyUI from displaying default preview image in this picker node
            this.imgs = null;
            this._h3ClipExecutionRefresh?.();
            return r;
        };

        nodeType.prototype.setSizeForImage = function () {
            // Prevent auto-resizing picker node for image previews
        };
    }
});

function dualVariantName(label, clip) {
    if (label === "一采") return "1st pass · raw";
    if (label === "二采") {
        const parent = String(clip?.parent_clip_id || "").trim();
        const initial = ["[INITIAL]", "[INITIAL_GENERATION]"].includes(parent.toUpperCase());
        if (initial) return "2nd pass · raw";
        if (parent) return "2nd pass · trimmed";
    }
    return label;
}

function setupClipBinPickerWidget(node, assetKind) {
    // Find relevant widgets
    const projectWidget = node.widgets?.find(w => w.name === "project_name");
    const selectionWidget = node.widgets?.find(w => w.name === "clip_selection");
    const modeWidget = node.widgets?.find(w => w.name === "mode");

    // Container DOM
    const container = document.createElement("div");
    container.className = "amiao-minimax-clip-bin-container";

    // The hidden combo remains the serialized source of truth, so old workflows and
    // the Python mode prefix checks keep their existing behavior.
    const modeDefinitions = [
        {
            prefix: "Auto",
            label: "🔁 Auto continue",
            hint: "An empty project generates the first clip; when cards exist it continues from the latest shot.",
        },
        {
            prefix: "Force Initial",
            label: "🎬 Force first clip",
            hint: "Ignores the library history; this run is always generated as a first clip without context.",
        },
        {
            prefix: "Strict Chaining",
            label: "🔗 Strict continue",
            hint: "Must continue from the specified or latest shot; raises an error if the project is empty.",
        },
    ];
    const modeRow = document.createElement("div");
    modeRow.className = "amiao-minimax-clip-bin-mode-row";
    const modeButtons = new Map();
    const modeHint = document.createElement("div");
    modeHint.className = "amiao-minimax-clip-bin-mode-hint";

    function syncModeButtons() {
        const current = String(modeWidget?.value || "");
        const active = modeDefinitions.find(item => current.startsWith(item.prefix)) || modeDefinitions[0];
        for (const item of modeDefinitions) {
            const button = modeButtons.get(item.prefix);
            if (!button) continue;
            const selected = item.prefix === active.prefix;
            button.classList.toggle("active", selected);
            button.setAttribute("aria-pressed", String(selected));
        }
        modeHint.textContent = active.hint;
    }

    if (modeWidget) {
        const values = Array.isArray(modeWidget.options?.values) ? modeWidget.options.values : [];
        modeWidget.label = "Run mode";
        modeWidget.options = modeWidget.options || {};
        modeWidget.options.hidden = true;
        for (const item of modeDefinitions) {
            const value = values.find(candidate => String(candidate).startsWith(item.prefix));
            const button = document.createElement("button");
            button.type = "button";
            button.className = "amiao-minimax-clip-bin-mode-btn";
            button.dataset.mode = item.prefix;
            button.textContent = item.label;
            button.title = `${item.hint}\nSaved value: ${value || item.prefix}`;
            button.disabled = !value;
            button.onclick = event => {
                event.stopPropagation();
                if (!value) return;
                modeWidget.value = value;
                modeWidget.callback?.(value);
                syncModeButtons();
                node.setDirtyCanvas?.(true, true);
            };
            modeButtons.set(item.prefix, button);
            modeRow.appendChild(button);
        }
        modeRow.appendChild(modeHint);
        container.appendChild(modeRow);
        syncModeButtons();
    }

    // Header
    const header = document.createElement("div");
    header.className = "amiao-minimax-clip-bin-header";

    const titleWrap = document.createElement("div");
    titleWrap.className = "amiao-minimax-clip-bin-title";
    const titleText = document.createElement("span");
    titleText.textContent = "🎞️ MiniMax Project Clip Bin:";
    titleWrap.appendChild(titleText);

    const actionsWrap = document.createElement("div");
    actionsWrap.className = "amiao-minimax-clip-bin-actions";

    const batchModeButton = document.createElement("button");
    batchModeButton.type = "button";
    batchModeButton.className = "amiao-minimax-clip-bin-refresh-btn";
    batchModeButton.textContent = "Batch lock";
    batchModeButton.setAttribute("aria-pressed", "false");
    actionsWrap.appendChild(batchModeButton);

    const refreshBtn = document.createElement("button");
    refreshBtn.className = "amiao-minimax-clip-bin-refresh-btn";
    refreshBtn.innerText = "🔄 Refresh";
    actionsWrap.appendChild(refreshBtn);

    // Zoom controls
    const zoomLabel = document.createElement("span");
    zoomLabel.className = "amiao-minimax-clip-bin-zoom-label";
    zoomLabel.textContent = "100%";
    const btnZoomIn = document.createElement("button");
    btnZoomIn.className = "amiao-minimax-clip-bin-refresh-btn";
    btnZoomIn.textContent = "+";
    btnZoomIn.title = "Enlarge cards";
    const btnZoomOut = document.createElement("button");
    btnZoomOut.className = "amiao-minimax-clip-bin-refresh-btn";
    btnZoomOut.textContent = "−";
    btnZoomOut.title = "Shrink cards";
    actionsWrap.appendChild(btnZoomOut);
    actionsWrap.appendChild(zoomLabel);
    actionsWrap.appendChild(btnZoomIn);

    header.appendChild(titleWrap);
    header.appendChild(actionsWrap);
    container.appendChild(header);

    const marked = new Set();
    let markedProject = "";
    let visibleClips = [];
    let lockBusy = false;
    let batchMode = false;
    const batchRow = document.createElement("div");
    batchRow.className = "amiao-clip-lock-toolbar";
    batchRow.style.cssText = "display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding:6px 8px;border-bottom:1px solid #555";
    batchRow.style.display = "none";
    const allLabel = document.createElement("label");
    const selectAll = document.createElement("input");
    selectAll.type = "checkbox";
    allLabel.append(selectAll, document.createTextNode(" Select all"));
    const markedCount = document.createElement("span");
    const batchLock = document.createElement("button");
    const batchUnlock = document.createElement("button");
    batchLock.textContent = "Lock selected";
    batchUnlock.textContent = "Unlock selected";
    for (const button of [batchLock, batchUnlock]) {
        button.type = "button";
        button.className = "amiao-minimax-clip-bin-refresh-btn";
    }
    const lockStatus = document.createElement("span");
    lockStatus.setAttribute("role", "status");
    titleWrap.appendChild(lockStatus);
    batchRow.append(allLabel, markedCount, batchLock, batchUnlock);
    container.appendChild(batchRow);
    function syncMarked() {
        batchRow.style.display = batchMode ? "flex" : "none";
        batchModeButton.textContent = batchMode ? "Exit batch" : "Batch lock";
        batchModeButton.setAttribute("aria-pressed", String(batchMode));
        batchModeButton.disabled = lockBusy;
        deck.querySelectorAll("input[data-clip-id]").forEach(input => {
            input.hidden = !batchMode;
            input.checked = marked.has(input.dataset.clipId);
        });
        markedCount.textContent = `${marked.size} checked`;
        selectAll.checked = visibleClips.length > 0 && marked.size === visibleClips.length;
        selectAll.indeterminate = marked.size > 0 && !selectAll.checked;
        selectAll.disabled = lockBusy || !visibleClips.length;
        batchLock.disabled = lockBusy || !visibleClips.some(c => marked.has(c.clip_id) && !c.locked);
        batchUnlock.disabled = lockBusy || !visibleClips.some(c => marked.has(c.clip_id) && c.locked);
        container.querySelectorAll("[data-card-lock]").forEach(button => { button.disabled = lockBusy; });
    }
    batchModeButton.onclick = event => {
        event.stopPropagation();
        if (lockBusy) return;
        batchMode = !batchMode;
        if (!batchMode) marked.clear();
        lockStatus.textContent = "";
        syncMarked();
    };
    selectAll.onchange = event => {
        event.stopPropagation();
        marked.clear();
        if (selectAll.checked) visibleClips.forEach(c => marked.add(c.clip_id));
        deck.querySelectorAll("input[data-clip-id]").forEach(input => {
            input.checked = marked.has(input.dataset.clipId);
        });
        syncMarked();
    };
    async function changeLocks(ids, locked, project) {
        if (lockBusy || signal.aborted) return;
        lockBusy = true;
        lockStatus.textContent = "Saving…";
        syncMarked();
        try {
            const response = await api.fetchApi("/amiaomiao_h3/clip_bin/lock", {
                method: "POST", headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ project, clip_ids: ids, locked }),
            });
            const data = await response.json().catch(() => ({}));
            if (!response.ok) throw new Error(data.error || `Save failed (${response.status}); make sure ComfyUI has been restarted.`);
            if ((projectWidget?.value || "Default_Project") === project && !signal.aborted) {
                await loadClips();
                lockStatus.textContent = `${ids.length} ${locked ? "locked" : "unlocked"}`;
            }
        } catch (error) {
            lockStatus.textContent = error.message || "Save failed; please try again.";
        } finally {
            lockBusy = false;
            syncMarked();
        }
    }
    batchLock.onclick = event => {
        event.stopPropagation();
        void changeLocks([...marked], true, projectWidget?.value || "Default_Project");
    };
    batchUnlock.onclick = event => {
        event.stopPropagation();
        void changeLocks([...marked], false, projectWidget?.value || "Default_Project");
    };

    // --- Card Zoom State ---
    const ZOOM_STEPS = [1, 1.5, 2, 3, 4]; // 100%, 150%, 200%, 300%, 400%
    let zoomIdx = 0;
    const BASE_CARD_MIN = 150; // px
    const BASE_THUMB_H = 85;   // px

    function applyCardZoom() {
        const z = ZOOM_STEPS[zoomIdx];
        const cardMin = Math.round(BASE_CARD_MIN * z);
        const thumbH = Math.round(BASE_THUMB_H * z);
        container.style.setProperty("--card-min", cardMin + "px");
        container.style.setProperty("--thumb-h", thumbH + "px");
        zoomLabel.textContent = Math.round(z * 100) + "%";
        requestAnimationFrame(fitToContent);
    }

    btnZoomIn.onclick = (e) => {
        e.stopPropagation();
        if (zoomIdx < ZOOM_STEPS.length - 1) { zoomIdx++; applyCardZoom(); }
    };
    btnZoomOut.onclick = (e) => {
        e.stopPropagation();
        if (zoomIdx > 0) { zoomIdx--; applyCardZoom(); }
    };

    // Deck carousel
    const deck = document.createElement("div");
    deck.className = "amiao-minimax-clip-bin-deck";
    container.appendChild(deck);

    // Footer bar
    const footer = document.createElement("div");
    footer.className = "amiao-minimax-clip-bin-footer";
    const selectionInfo = document.createElement("div");
    selectionInfo.className = "amiao-minimax-clip-bin-selection-info";
    selectionInfo.innerHTML = `Selected shot: <span class="amiao-minimax-clip-bin-selected-target">${selectionWidget?.value || "latest"}</span>`;

    const hintText = document.createElement("div");
    hintText.innerText = "👉 Click a clip to use it as the continuation source";
    footer.appendChild(selectionInfo);
    footer.appendChild(hintText);
    container.appendChild(footer);

    // Add DOM widget to node
    const { signal } = addPanel(node, "clip_bin_gallery", container);

    // Library selection sits above the mode row: the story is chosen before the run
    // mode, and both the card grid and the Long Builder read the same paint.
    const projectMenu = createProjectMenu({ node, widget: projectWidget, signal, mode: "picker", assetKind });
    container.insertBefore(projectMenu.element, container.firstChild);

    node.imgs = null;

    // Ensure a sensible minimum width for the deck layout
    if (node.size[0] < 520) node.setSize([520, node.size[1]]);

    // Fit node height: shrink so bottom edge flush with container bottom
    function fitToContent() {
        // Nodes 2.0 and Canvas allocate the DOM widget height; keep user sizing.
        node.setDirtyCanvas?.(true, true);
    }

    // Function to open full-featured audio/video modal preview
    function openVideoModal(clip, projectName) {
        const existing = document.getElementById("amiao-minimax-video-modal-overlay");
        if (existing) existing._h3Close?.();

        const overlay = document.createElement("div");
        overlay.id = "amiao-minimax-video-modal-overlay";
        overlay.className = "amiao-minimax-video-modal-overlay";

        const modal = document.createElement("div");
        modal.className = "amiao-minimax-video-modal";

        // Modal Header
        const mHeader = document.createElement("div");
        mHeader.className = "amiao-minimax-modal-header";
        mHeader.innerHTML = `
            <div class="amiao-minimax-modal-title">
                <span class="amiao-minimax-modal-shot-title">🎬 ${clip.shot_tag || "Shot"}</span>
                <span class="amiao-minimax-modal-clip-id">${clip.clip_id}</span>
            </div>
            <button class="amiao-minimax-modal-close-btn" title="Close (Esc)">✕</button>
        `;

        // Modal Body
        const mBody = document.createElement("div");
        mBody.className = "amiao-minimax-modal-body";

        const videoWrap = document.createElement("div");
        videoWrap.className = "amiao-minimax-modal-video-wrap";
        const video = document.createElement("video");
        video.className = "amiao-minimax-modal-video";
        video.src = clip.video_url;
        video.controls = true;
        video.autoplay = true;
        video.playsInline = true;
        videoWrap.appendChild(video);

        const metaPanel = document.createElement("div");
        metaPanel.className = "amiao-minimax-modal-meta";
        metaPanel.innerHTML = `
            <div class="amiao-minimax-modal-meta-title">Shot properties</div>
            <div class="amiao-minimax-modal-row">
                <span class="label">Project:</span>
                <span class="value">${projectName}</span>
            </div>
            ${(() => {
                if (clip.variants) {
                    const rows = Object.entries(clip.variants)
                        .filter(([, v]) => v && v.has_latent)
                        .map(([label, v]) => `
                            <div class="amiao-minimax-modal-row">
                                <span class="label">${dualVariantName(label, clip)} duration:</span>
                                <span class="value">${v.duration_seconds != null ? Number(v.duration_seconds).toFixed(2) + " s" : "?"}${v.frames ? ` (${v.frames} frames)` : ""}</span>
                            </div>`);
                    return rows.join("") || `<div class="amiao-minimax-modal-row"><span class="label">Specs:</span><span class="value">—</span></div>`;
                }
                const durTxt = clip.duration_seconds != null ? Number(clip.duration_seconds).toFixed(2) + " s" : "";
                return `<div class="amiao-minimax-modal-row"><span class="label">Specs:</span><span class="value">${[clip.frames ? `${clip.frames} frames` : "", durTxt, `${clip.fps || 24} fps`].filter(Boolean).join(" | ")}</span></div>`;
            })()}
            <div class="amiao-minimax-modal-row">
                <span class="label">Created:</span>
                <span class="value">${clip.created_at || "unknown"}</span>
            </div>
            ${clip.parent_clip_id ? `
            <div class="amiao-minimax-modal-row">
                <span class="label">Parent shot:</span>
                <span class="value parent-link" title="${clip.parent_clip_id}">${clip.parent_clip_id}</span>
            </div>` : ""}
            ${clip.prompt ? `
            <div class="amiao-minimax-modal-prompt-wrap">
                <div class="label">Positive prompt:</div>
                <div class="prompt-content">${clip.prompt}</div>
            </div>` : ""}
        `;

        mBody.appendChild(videoWrap);
        mBody.appendChild(metaPanel);

        // Modal Footer
        const mFooter = document.createElement("div");
        mFooter.className = "amiao-minimax-modal-footer";

        const selectBtn = document.createElement("button");
        selectBtn.className = "amiao-minimax-modal-select-btn";
        selectBtn.innerHTML = `🎯 Set as continuation source`;
        selectBtn.onclick = () => {
            if (selectionWidget) {
                selectionWidget.value = clip.clip_id;
                selectionWidget.callback?.(selectionWidget.value);
            }
            updateSelectionDisplay(clip.shot_tag ? `${clip.shot_tag} (${clip.clip_id.slice(-8)})` : clip.clip_id);
            closeModal();
        };

        const closeBtn = document.createElement("button");
        closeBtn.className = "amiao-minimax-modal-cancel-btn";
        closeBtn.innerText = "Close";
        closeBtn.onclick = closeModal;

        mFooter.appendChild(selectBtn);
        mFooter.appendChild(closeBtn);

        modal.appendChild(mHeader);
        modal.appendChild(mBody);
        modal.appendChild(mFooter);
        overlay.appendChild(modal);
        document.body.appendChild(overlay);

        function closeModal() {
            video.pause();
            video.removeAttribute("src");
            video.load();
            overlay.remove();
            window.removeEventListener("keydown", onKeyDown);
            signal.removeEventListener("abort", closeModal);
        }
        overlay._h3Close = closeModal;
        signal.addEventListener("abort", closeModal, { once: true });

        function onKeyDown(e) {
            if (e.key === "Escape") {
                closeModal();
            }
        }
        window.addEventListener("keydown", onKeyDown);

        mHeader.querySelector(".amiao-minimax-modal-close-btn").onclick = closeModal;
        overlay.onclick = (e) => {
            if (e.target === overlay) closeModal();
        };
    }

    // Function to load and render clips
    const previewCleanups = new Set();
    function releasePreviews() {
        for (const cleanup of previewCleanups) cleanup();
        previewCleanups.clear();
    }
    signal.addEventListener("abort", releasePreviews, { once: true });

    let requestId = 0;
    let executionRefreshTimer = null;
    function scheduleExecutionRefresh() {
        clearTimeout(executionRefreshTimer);
        executionRefreshTimer = setTimeout(() => {
            executionRefreshTimer = null;
            if (!signal.aborted) void loadClips();
        }, 60);
    }
    signal.addEventListener("abort", () => clearTimeout(executionRefreshTimer), { once: true });
    async function loadClips(deletedId = null) {
        syncModeButtons();
        if (signal.aborted) return;
        const currentRequest = ++requestId;
        await projectMenu.refresh();
        if (signal.aborted || currentRequest !== requestId) return;
        const currentProject = projectWidget?.value || "Default_Project";
        if (markedProject !== currentProject) {
            marked.clear();
            markedProject = currentProject;
            visibleClips = [];
            lockStatus.textContent = "";
            syncMarked();
        }
        if (deletedId != null && selectionWidget?.value === deletedId) {
            selectionWidget.value = "latest";
            node.setDirtyCanvas?.(true, true);
        }
        const currentSelection = (selectionWidget?.value || "latest").trim();
        updateSelectionDisplay(currentSelection);

        try {
            const res = await api.fetchApi(`/amiaomiao_h3/clip_bin/list?project=${encodeURIComponent(currentProject)}&asset_kind=${assetKind}`, { cache: "no-store" });
            if (signal.aborted || currentRequest !== requestId) return;
            if (!res.ok) {
                releasePreviews();
                deck.innerHTML = `<div style="padding: 10px; color: #94a3b8; font-size: 11px;">Not connected to the backend, or the library is empty</div>`;
                return;
            }
            const data = await res.json();
            if (signal.aborted || currentRequest !== requestId) return;
            const clips = data.clips || [];
            if (markedProject !== currentProject) {
                marked.clear();
                markedProject = currentProject;
                lockStatus.textContent = "";
            }
            visibleClips = clips;
            const available = new Set(clips.map(c => c.clip_id));
            for (const id of marked) if (!available.has(id)) marked.delete(id);
            syncMarked();
            const scrollTop = deck.scrollTop;
            const scrollLeft = deck.scrollLeft;

            releasePreviews();
            deck.innerHTML = "";

            // 1. Always append "Auto / Initial" Special Card
            const autoCard = document.createElement("div");
            const isAutoActive = currentSelection.toLowerCase() === "latest" || currentSelection.toLowerCase() === "auto" || currentSelection === "";
            autoCard.className = `amiao-minimax-clip-card auto-card ${isAutoActive ? "active" : ""}`;
            autoCard.innerHTML = `
                <div class="amiao-minimax-clip-thumb-wrap">
                    <div class="amiao-minimax-clip-thumb-placeholder">⚡</div>
                    ${isAutoActive ? '<div class="amiao-minimax-clip-active-badge">Current source</div>' : ""}
                </div>
                <div class="amiao-minimax-clip-body">
                    <div class="amiao-minimax-clip-shot-name">✨ Auto / latest</div>
                    <div class="amiao-minimax-clip-metrics">
                        <span>First clip / auto continue</span>
                    </div>
                    <div class="amiao-minimax-clip-lineage">Auto chaining | no manual setup</div>
                </div>
            `;
            autoCard.onclick = () => {
                if (selectionWidget) {
                    selectionWidget.value = "latest";
                    selectionWidget.callback?.(selectionWidget.value);
                }
                updateSelectionDisplay("latest");
            };
            deck.appendChild(autoCard);

            // 2. Render all clips
            if (clips.length === 0) {
                const emptyMsg = document.createElement("div");
                emptyMsg.style.cssText = "padding: 20px 10px; color: #64748b; font-size: 11px; white-space: nowrap;";
                emptyMsg.innerText = "No clips in the library yet; they are added automatically after generation...";
                deck.appendChild(emptyMsg);
            } else {
                clips.forEach(clip => {
                    const card = document.createElement("div");
                    const isActive = currentSelection === clip.clip_id;
                    card.className = `amiao-minimax-clip-card ${isActive ? "active" : ""}`;

                    // Thumbnail
                    const thumbWrap = document.createElement("div");
                    thumbWrap.className = "amiao-minimax-clip-thumb-wrap";

                    if (clip.thumbnail_url) {
                        const img = document.createElement("img");
                        img.className = "amiao-minimax-clip-thumb";
                        img.src = clip.thumbnail_url;
                        img.loading = "lazy";
                        img.onerror = () => {
                            thumbWrap.innerHTML = `<div class="amiao-minimax-clip-thumb-placeholder">🎬</div>`;
                        };
                        thumbWrap.appendChild(img);
                    } else {
                        thumbWrap.innerHTML = `<div class="amiao-minimax-clip-thumb-placeholder">🎬</div>`;
                    }

                    // Video badge & play trigger
                    if (clip.has_video && clip.video_url) {
                        const vidBadge = document.createElement("div");
                        vidBadge.className = "amiao-minimax-clip-video-badge";
                        vidBadge.innerHTML = "▶ MP4";
                        vidBadge.title = "Click to play fullscreen with audio";
                        vidBadge.onclick = (e) => {
                            e.stopPropagation();
                            openVideoModal(clip, currentProject);
                        };
                        thumbWrap.appendChild(vidBadge);

                        const playOverlay = document.createElement("button");
                        playOverlay.className = "amiao-minimax-clip-play-overlay";
                        playOverlay.innerHTML = "▶";
                        playOverlay.title = "Play with audio";
                        playOverlay.onclick = (e) => {
                            e.stopPropagation();
                            openVideoModal(clip, currentProject);
                        };
                        thumbWrap.appendChild(playOverlay);

                        // Hover-to-Play dynamic preview (muted, lightweight loop)
                        let hoverVideo = null;
                        let hoverTimer = null;
                        const stopHover = () => {
                            clearTimeout(hoverTimer);
                            hoverTimer = null;
                            if (hoverVideo) {
                                hoverVideo.pause();
                                hoverVideo.removeAttribute("src");
                                hoverVideo.load();
                                hoverVideo.remove();
                                hoverVideo = null;
                            }
                        };
                        previewCleanups.add(stopHover);

                        card.addEventListener("mouseenter", () => {
                            if (signal.aborted) return;
                            stopHover();
                            hoverTimer = setTimeout(() => {
                                if (signal.aborted || !card.isConnected) return;
                                if (!hoverVideo) {
                                    hoverVideo = document.createElement("video");
                                    hoverVideo.className = "amiao-minimax-clip-hover-video";
                                    hoverVideo.src = clip.video_url;
                                    hoverVideo.muted = true;
                                    hoverVideo.loop = true;
                                    hoverVideo.playsInline = true;
                                    hoverVideo.autoplay = true;
                                    thumbWrap.appendChild(hoverVideo);
                                }
                                hoverVideo.play().catch(() => {});
                                hoverVideo.style.opacity = "1";
                            }, 180);
                        });

                        card.addEventListener("mouseleave", stopHover);

                        // Double click to open full video modal
                        card.ondblclick = (e) => {
                            e.stopPropagation();
                            openVideoModal(clip, currentProject);
                        };
                    }

                    if (isActive) {
                        const badge = document.createElement("div");
                        badge.className = "amiao-minimax-clip-active-badge";
                        badge.innerText = "Current source";
                        thumbWrap.appendChild(badge);
                    }
                    card.appendChild(thumbWrap);

                    // Body
                    const body = document.createElement("div");
                    body.className = "amiao-minimax-clip-body";

                    // Shot tag
                    const shotName = document.createElement("div");
                    shotName.className = "amiao-minimax-clip-shot-name";
                    shotName.innerText = clip.shot_tag || "Shot";
                    shotName.title = `${clip.shot_tag} (${clip.clip_id})`;
                    body.appendChild(shotName);

                    if (!clip.variants) {
                        // Metrics (real durations: probed from the archived video when available)
                        const metrics = document.createElement("div");
                        metrics.className = "amiao-minimax-clip-metrics";
                        const durTxt = clip.duration_seconds != null ? Number(clip.duration_seconds).toFixed(2) + "s" : "";
                        metrics.innerHTML = [clip.frames ? `${clip.frames}f` : "", durTxt].filter(Boolean).join(" ") || `<span>—</span>`;
                        body.appendChild(metrics);
                    }

                    // Dual variants already need a status row. Put the duration in that row
                    // instead of repeating 一采/二采 in a separate metrics line above it.
                    if (clip.variants) {
                        const variantBar = document.createElement("div");
                        variantBar.className = "amiao-minimax-clip-variants";
                        for (const [label, variant] of Object.entries(clip.variants)) {
                            if (!variant?.has_latent) continue;
                            const duration = variant.duration_seconds != null ? Number(variant.duration_seconds).toFixed(2) + "s" : "?";
                            const badge = document.createElement("div");
                            badge.className = `variant-badge ${label === "二采" ? "variant-b" : "variant-a"}`;
                            if (label === "二采") {
                                const parent = String(clip.parent_clip_id || "").trim();
                                const initial = ["[INITIAL]", "[INITIAL_GENERATION]"].includes(parent.toUpperCase());
                                if (initial) badge.title = "Generated as a first clip; no continuation trim applied.";
                                else if (parent) badge.title = "A continued 2nd pass is trimmed, so a duration different from the 1st pass is normal.";
                            }
                            const name = document.createElement("span");
                            name.className = "variant-name";
                            name.textContent = dualVariantName(label, clip);
                            const time = document.createElement("span");
                            time.className = "variant-duration";
                            time.textContent = duration;
                            badge.append(name, time);
                            variantBar.appendChild(badge);
                        }
                        body.appendChild(variantBar);
                    }

                    // Lineage / Parent
                    if (clip.parent_clip_id) {
                        const lineage = document.createElement("div");
                        lineage.className = "amiao-minimax-clip-lineage";
                        lineage.innerText = `↳ From: ${clip.parent_clip_id.slice(-8)}`;
                        lineage.title = `Parent shot: ${clip.parent_clip_id}`;
                        body.appendChild(lineage);
                    }

                    const tools = document.createElement("div");
                    tools.style.cssText = "display:flex;align-items:center;gap:6px;padding-top:6px";
                    const check = document.createElement("input");
                    check.type = "checkbox";
                    check.dataset.clipId = clip.clip_id;
                    check.hidden = !batchMode;
                    check.checked = marked.has(clip.clip_id);
                    check.setAttribute("aria-label", `Check ${clip.shot_tag || clip.clip_id}`);
                    check.onclick = event => event.stopPropagation();
                    check.ondblclick = event => event.stopPropagation();
                    check.onchange = () => {
                        if (check.checked) marked.add(clip.clip_id);
                        else marked.delete(clip.clip_id);
                        syncMarked();
                    };
                    const lockButton = document.createElement("button");
                    lockButton.type = "button";
                    lockButton.dataset.cardLock = clip.clip_id;
                    lockButton.className = "amiao-minimax-clip-bin-refresh-btn";
                    lockButton.textContent = clip.locked ? "Locked" : "Lock";
                    lockButton.title = clip.locked ? "Remove delete protection from this shot" : "Lock this shot to prevent accidental deletion";
                    lockButton.setAttribute("aria-pressed", String(Boolean(clip.locked)));
                    lockButton.disabled = lockBusy;
                    lockButton.ondblclick = event => event.stopPropagation();
                    lockButton.onclick = event => {
                        event.stopPropagation();
                        void changeLocks([clip.clip_id], !clip.locked, currentProject);
                    };
                    tools.append(check, lockButton);
                    body.appendChild(tools);
                    const deleteButton = addDeleteButton(body, {
                        description: `${clip.shot_tag || clip.clip_id} of project "${currentProject}"${clip.variants ? " (1st and 2nd pass)" : ""}`,
                        signal,
                        onDelete: async () => {
                            releasePreviews();
                            document.getElementById("amiao-minimax-video-modal-overlay")?._h3Close?.();
                            const response = await api.fetchApi("/amiaomiao_h3/clip_bin/delete", {
                                method: "POST", headers: { "Content-Type": "application/json" },
                                body: JSON.stringify({ project: currentProject, clip_id: clip.clip_id }),
                            });
                            if (!response.ok) {
                                const error = await response.json().catch(() => ({}));
                                throw new Error(error.error || `Delete failed (${response.status}); make sure ComfyUI has been restarted.`);
                            }
                            if (!signal.aborted && (projectWidget?.value || "Default_Project") === currentProject) {
                                await loadClips(clip.clip_id);
                            }
                        },
                    });
                    deleteButton.disabled = Boolean(clip.locked);
                    if (clip.locked) deleteButton.title = "Unlock this shot before deleting it";
                    card.appendChild(body);

                    // Click to select
                    card.onclick = () => {
                        if (selectionWidget) {
                            selectionWidget.value = clip.clip_id;
                            selectionWidget.callback?.(selectionWidget.value);
                        }
                        updateSelectionDisplay(clip.shot_tag ? `${clip.shot_tag} (${clip.clip_id.slice(-8)})` : clip.clip_id);
                    };

                    deck.appendChild(card);
                });
            }

            deck.scrollTop = scrollTop;
            deck.scrollLeft = scrollLeft;
            requestAnimationFrame(fitToContent);
        } catch (e) {
            console.warn("[Clip Bin] Error loading clips:", e);
        }
    }

    function updateSelectionDisplay(val) {
        selectionInfo.innerHTML = `Selected shot: <span class="amiao-minimax-clip-bin-selected-target">${val}</span>`;
    }

    // Bind refresh button
    refreshBtn.onclick = (e) => {
        e.stopPropagation();
        loadClips();
    };

    // Watch projectWidget changes
    if (projectWidget) {
        const origCallback = projectWidget.callback;
        projectWidget.callback = function (v) {
            const r = origCallback ? origCallback.apply(this, arguments) : undefined;
            loadClips();
            return r;
        };
    }

    if (modeWidget) {
        const origModeCallback = modeWidget.callback;
        modeWidget.callback = function (v) {
            const r = origModeCallback ? origModeCallback.apply(this, arguments) : undefined;
            syncModeButtons();
            return r;
        };
    }

    // Watch clip_selection changes
    if (selectionWidget) {
        const origSelCallback = selectionWidget.callback;
        selectionWidget.callback = function (v) {
            const r = origSelCallback ? origSelCallback.apply(this, arguments) : undefined;
            updateSelectionDisplay(v);
            loadClips();
            return r;
        };
    }

    const onDeleted = event => {
        if (event.detail?.project === (projectWidget?.value || "Default_Project")) {
            loadClips(event.detail.deleted_id);
        }
    };
    api.addEventListener("amiaomiao_h3/clip_bin/changed", onDeleted);
    signal.addEventListener("abort", () => api.removeEventListener("amiaomiao_h3/clip_bin/changed", onDeleted), { once: true });
    node._h3ClipRefresh = loadClips;
    node._h3ClipExecutionRefresh = scheduleExecutionRefresh;
    const onExecuted = scheduleExecutionRefresh;
    api.addEventListener("execution_success", onExecuted);
    signal.addEventListener("abort", () => {
        api.removeEventListener("execution_success", onExecuted);
        delete node._h3ClipRefresh;
        delete node._h3ClipExecutionRefresh;
    }, { once: true });
    loadClips();
}
