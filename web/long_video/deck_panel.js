// RAFOLIE 2026-10-09: the card deck shared by the Manager and the Smart Split panel.
//
// Both nodes write into the SAME project bin, so both show the same deck: every
// segment in the bin in segment order, with the ones from this node's last run
// marked "this run". Clicking a card sets the output clip number. One implementation on purpose -
// a second copy of this code is how two panels start to look different.
//
// The deck belongs to the bin, not to the node that filled it: a bin written by the
// Manager shows the same cards in the Smart Split panel and vice versa.
//
// No new node inputs and no new saved workflow fields.

import { api } from "../../../scripts/api.js";
import { openPreview } from "./preview_overlay.js";
import { appendThumbnail } from "./thumb_fit.js";
import { createCardZoom } from "./card_zoom.js";
import { addDeleteButton } from "./delete_button.js";
import { fetchJsonShared } from "./json_request.js";
import { adjacentSelection, toggleMergeSelection } from "./deck_selection.js";

export function createDeck({
    node,
    signal,
    container,
    projectField = "project_name",
    segmentField = "segment_id",
    toolLabel = "🎬 Library",
    emptyText = "This library has no clips yet. Run this node to add some.",
    footerLines = [],
    onRefresh = null,
}) {
    // --- Tool row: reload, card size, and what this bin holds ---
    const toolbar = document.createElement("div");
    toolbar.className = "amiao-h3lvm-toolbar h3-tool-card";

    const refreshBtn = document.createElement("button");
    refreshBtn.className = "amiao-h3lvm-refresh-btn";
    refreshBtn.textContent = "🔄 Refresh";
    refreshBtn.title = "Reload the clip list of the current project";

    // Merge mode: pick adjacent cards, then join them into one segment. It uses
    // the same button shell as Refresh so the tool row stays exactly one line tall.
    const mergeBtn = document.createElement("button");
    mergeBtn.className = "amiao-h3lvm-refresh-btn amiao-h3lvm-merge-btn";
    mergeBtn.textContent = "🔗 Merge mode";
    mergeBtn.title = "Click adjacent cards, then merge them into one clip";

    const mergeOkBtn = document.createElement("button");
    mergeOkBtn.className = "amiao-h3lvm-refresh-btn amiao-h3lvm-merge-ok";
    mergeOkBtn.textContent = "✅ Confirm merge";
    mergeOkBtn.title = "Merge the selected adjacent clips into one clip; it keeps the lowest number among them";
    mergeOkBtn.disabled = true;
    mergeOkBtn.style.display = "none";

    const toolSep = document.createElement("span");
    toolSep.className = "amiao-h3lvm-tool-sep";

    const toolText = document.createElement("span");
    toolText.className = "amiao-h3lvm-tool-label";
    toolText.textContent = toolLabel;

    const runText = document.createElement("span");
    runText.className = "amiao-h3lvm-status";
    runText.textContent = "Loading…";

    const spacer = document.createElement("span");
    spacer.className = "amiao-h3lvm-spacer";

    toolbar.append(refreshBtn, mergeBtn, mergeOkBtn);
    createCardZoom({ container, node }).mount(toolbar);
    toolbar.append(toolSep, toolText, runText, spacer);
    container.appendChild(toolbar);

    // --- Card grid ---
    const deck = document.createElement("div");
    deck.className = "amiao-h3lvm-deck";
    container.appendChild(deck);

    // --- Footer legend (caller decides the wording) ---
    const footer = document.createElement("div");
    footer.className = "amiao-h3lvm-footer";
    for (const line of footerLines) {
        const hint = document.createElement("span");
        hint.className = "amiao-h3lvm-hint";
        hint.textContent = line;
        footer.appendChild(hint);
    }
    container.appendChild(footer);

    // Which ids this node produced in its last run; used for a badge, not for
    // filtering the deck.
    let runIds = new Set();
    // Merge mode is a UI mode, not a saved field: leaving the page drops it.
    let mergeMode = false;
    let picked = new Set();
    let merging = false;
    let deleting = false;
    let segmentCount = 0;
    let availableIds = [];
    let rendering = false;
    let pendingRender = false;
    let deletedBeforeRender = new Set();
    let renderedDeckKey = "";
    // Set by the project menu when the user changes bins: the old selection belongs
    // to another bin, so that bin's next render starts at its first card.
    let selectFirstProject = null;

    function selectFirstSegment(project) {
        selectFirstProject = project;
    }

    function widgetFor(name) {
        return node.widgets?.find(item => item.name === name);
    }

    function currentProject() {
        const raw = widgetFor(projectField)?.value;
        return typeof raw === "string" ? raw.trim() : "";
    }

    function selectedSegment() {
        return Number(widgetFor(segmentField)?.value);
    }

    refreshBtn.onclick = (event) => {
        event.stopPropagation();
        if (onRefresh) {
            try {
                onRefresh();
            } catch (error) {
                console.warn("[H3 LVM] deck refresh hook failed:", error);
            }
        }
        void render();
    };

    function pickedIds() {
        return [...picked].sort((a, b) => a - b);
    }

    // Button state only; the status line is written by the callers that know why.
    function updateMergeUi() {
        const busy = merging || deleting;
        mergeBtn.classList.toggle("on", mergeMode);
        mergeBtn.disabled = busy || segmentCount < 2;
        mergeOkBtn.style.display = mergeMode ? "" : "none";
        mergeOkBtn.disabled = !(mergeMode && picked.size >= 2 && !busy && adjacentSelection(picked, availableIds));
        mergeOkBtn.textContent = merging ? "⏳ Merging…" : "✅ Confirm merge";
        deck.querySelectorAll(".h3-asset-delete").forEach(button => {
            button.disabled = mergeMode || busy;
        });
    }

    function setMergeMode(on) {
        if (on && (merging || deleting || segmentCount < 2)) return;
        mergeMode = on;
        if (!on) picked.clear();
        updateMergeUi();
        deck.querySelectorAll(".amiao-h3lvm-card.picked").forEach(item => item.classList.remove("picked"));
    }

    function togglePick(id) {
        picked = toggleMergeSelection(picked, id, availableIds);
        deck.querySelectorAll(".amiao-h3lvm-card").forEach(item => {
            item.classList.toggle("picked", picked.has(Number(item.dataset.segId)));
        });
        updateMergeUi();
        updateStatus(picked.size
            ? `Merge mode: ${picked.size} selected (clips ${formatIds(pickedIds())})`
            : "Merge mode: click adjacent cards (at least two)");
    }

    mergeBtn.onclick = (event) => {
        event.stopPropagation();
        setMergeMode(!mergeMode);
        updateStatus(mergeMode
            ? "Merge mode: click adjacent cards, then press Confirm merge"
            : "Merge mode off");
    };

    mergeOkBtn.onclick = async (event) => {
        event.stopPropagation();
        const ids = pickedIds();
        const project = currentProject();
        if (ids.length < 2 || !project || merging || deleting || !adjacentSelection(picked, availableIds)) return;
        merging = true;
        updateMergeUi();
        try {
            const res = await api.fetchApi("/amiaomiao_h3/lvm/merge", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ project, segment_ids: ids }),
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) {
                updateStatus("Merge failed: " + (data.error || res.status));
                return;
            }
            // The output clip number must keep pointing at something that still exists:
            // a merged id follows the merge, a later id follows the renumbering.
            const widget = widgetFor(segmentField);
            const current = selectedSegment();
            if (widget && Number.isFinite(current)) {
                let next = current;
                if (current >= ids[0] && current <= ids[ids.length - 1]) next = ids[0];
                else if (current > ids[ids.length - 1]) next = current - (ids.length - 1);
                if (next !== current) {
                    widget.value = next;
                    widget.callback?.(next);
                }
            }
            setMergeMode(false);
            updateStatus(`Merged clips ${formatIds(ids)} → clip ${data.merged_id} (removed ${data.dropped_overlap_frames || 0} overlap frames)`);
            void render();
        } catch (error) {
            updateStatus("Merge failed: " + (error?.message || error));
        } finally {
            merging = false;
            updateMergeUi();
        }
    };

    async function deleteCard(project, segmentId) {
        if (merging || deleting || mergeMode) return;
        deleting = true;
        updateMergeUi();
        try {
            document.getElementById("amiao-h3lvm-preview-overlay")?._h3Close?.();
            const response = await api.fetchApi("/amiaomiao_h3/lvm/delete", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ project, segment_id: segmentId }),
            });
            if (!response.ok) {
                const error = await response.json().catch(() => ({}));
                throw new Error(error.error || `Delete failed (${response.status}); make sure ComfyUI has been restarted.`);
            }
            if (!signal.aborted && currentProject() === project) {
                await render(segmentId);
                updateStatus(`Deleted clip ${segmentId}`);
            }
        } finally {
            deleting = false;
            updateMergeUi();
        }
    }

    function formatIds(ids) {
        const sorted = [...ids].sort((a, b) => a - b);
        const parts = [];
        let index = 0;
        while (index < sorted.length) {
            let last = index;
            while (last + 1 < sorted.length && sorted[last + 1] === sorted[last] + 1) last++;
            parts.push(index === last ? String(sorted[index]) : sorted[index] + "–" + sorted[last]);
            index = last + 1;
        }
        return parts.join(", ");
    }

    function updateStatus(text) {
        runText.textContent = text;
    }

    async function render(deletedId = null) {
        if (deletedId != null && Number.isFinite(Number(deletedId))) deletedBeforeRender.add(Number(deletedId));
        // Two triggers can land at once (a run plus a project switch); one redraw
        // at a time keeps the last one authoritative.
        if (rendering) {
            pendingRender = true;
            return;
        }
        rendering = true;
        try {
            do {
                pendingRender = false;
                const deletedIds = deletedBeforeRender;
                deletedBeforeRender = new Set();
                await renderOnce(deletedIds);
            } while (pendingRender && !signal.aborted);
        } finally {
            rendering = false;
        }
    }

    async function renderOnce(deletedIds) {
        if (signal.aborted) return;
        const project = currentProject();
        if (!project) return;

        let segments = [];
        try {
            const { ok, data } = await fetchJsonShared(
                api, `/amiaomiao_h3/lvm/segments?project=${encodeURIComponent(project)}`);
            if (!ok) return;
            segments = data.segments || [];
        } catch (error) {
            if (!signal.aborted) console.warn("[H3 LVM] deck panel could not load segments:", error);
            return;
        }
        if (signal.aborted) return;
        // The bin changed while this reply was on its way: the pending render will
        // read the new bin, and its first-card reset must not be consumed here.
        if (currentProject() !== project) return;

        const ordered = [...segments]
            .map(seg => ({ seg, id: Number(seg.segment_id) }))
            .filter(item => Number.isFinite(item.id))
            .sort((a, b) => a.id - b.id);
        const present = new Set(ordered.map(item => item.id));
        segmentCount = ordered.length;
        availableIds = ordered.map(item => Number(item.seg.segment_id));
        const segmentWidget = widgetFor(segmentField);
        const selected = selectedSegment();
        const selectFirst = selectFirstProject === project;
        if (selectFirst) selectFirstProject = null;
        if (segmentWidget && (selectFirst || deletedIds.has(selected))) {
            const next = ordered[0]?.id ?? 1;
            if (next !== selected) {
                segmentWidget.value = next;
                segmentWidget.callback?.(next);
                node.setDirtyCanvas?.(true, true);
            }
        }
        // Cards deleted in the Picker must lose their badge as well.
        runIds = new Set([...runIds].filter(id => present.has(id)));
        // A merge or a delete elsewhere can take a picked card away; drop it rather
        // than offer a merge the server would refuse.
        picked = new Set([...picked].filter(id => present.has(id)));
        mergeBtn.title = ordered.length < 2
            ? "At least two clips are needed to merge"
            : "Click adjacent cards, then merge them into one clip";
        if (ordered.length < 2 && mergeMode) setMergeMode(false);
        updateMergeUi();

        const currentSel = selectedSegment();
        const renderKey = JSON.stringify({
            project,
            segments: ordered.map(item => item.seg),
            currentSel,
            runIds: [...runIds].sort((a, b) => a - b),
            picked: pickedIds(),
            mergeMode,
            merging,
            deleting,
        });
        const rebuild = renderKey !== renderedDeckKey;

        if (!ordered.length) {
            if (rebuild) {
                deck.innerHTML = '<div class="amiao-h3lvm-empty">' + emptyText + "</div>";
                renderedDeckKey = renderKey;
            }
            updateStatus("Empty library");
            return;
        }

        if (rebuild) {
            deck.innerHTML = "";
            for (const item of ordered) {
                deck.appendChild(makeCard(item.seg, item.id === currentSel, runIds.has(item.id), picked.has(item.id), project));
            }
            renderedDeckKey = renderKey;
        }
        const runNote = runIds.size
            ? ` · ${runIds.size} from this run (clips ${formatIds([...runIds])})`
            : "";
        const mergeNote = mergeMode ? ` · ${picked.size} selected for merge` : "";
        updateStatus(`${ordered.length} clips in library${runNote}${mergeNote}`);
    }

    function makeCard(seg, active, fromRun, isPicked, project) {
        const card = document.createElement("div");
        const classes = ["amiao-h3lvm-card"];
        if (active) classes.push("active");
        if (isPicked) classes.push("picked");
        card.className = classes.join(" ");
        card.dataset.segId = String(seg.segment_id);
        card.title = mergeMode
            ? "Add/remove clip " + seg.segment_id + " from the merge selection"
            : "Output clip " + seg.segment_id + " downstream";

        const thumbWrap = document.createElement("div");
        thumbWrap.className = "amiao-h3lvm-thumb-wrap";
        appendThumbnail(thumbWrap, seg);
        if (fromRun) {
            const badge = document.createElement("span");
            badge.className = "amiao-h3lvm-badge";
            badge.textContent = "This run";
            badge.title = "This clip was saved by the last run of this node";
            thumbWrap.appendChild(badge);
        }
        if (isPicked) {
            const pickBadge = document.createElement("span");
            pickBadge.className = "amiao-h3lvm-pick-badge";
            pickBadge.textContent = "Picked";
            pickBadge.title = "Added to the current merge selection";
            thumbWrap.appendChild(pickBadge);
        }
        if (seg.has_mp4 && seg.mp4_url) {
            const playBtn = document.createElement("button");
            playBtn.className = "amiao-h3lvm-play-btn";
            playBtn.textContent = "▶";
            playBtn.title = "Preview video";
            playBtn.onclick = (event) => {
                event.stopPropagation();
                openPreview(seg, signal);
            };
            thumbWrap.appendChild(playBtn);
        }
        card.appendChild(thumbWrap);

        const meta = document.createElement("div");
        meta.className = "amiao-h3lvm-meta";
        const seconds = seg.duration_sec != null ? seg.duration_sec.toFixed(2) + " s · " : "";
        const labelEl = document.createElement("div");
        labelEl.className = "amiao-h3lvm-seg-label";
        labelEl.textContent = "Clip " + seg.segment_id;
        const infoEl = document.createElement("div");
        infoEl.className = "amiao-h3lvm-seg-info";
        infoEl.textContent = seg.frames + " frames · " + seconds + seg.width + "×" + seg.height;
        meta.append(labelEl, infoEl);
        const deleteBtn = addDeleteButton(meta, {
            description: `clip ${seg.segment_id} of project “${project}”`,
            signal,
            onDelete: () => deleteCard(project, Number(seg.segment_id)),
        });
        deleteBtn.disabled = mergeMode || merging || deleting;
        card.appendChild(meta);

        card.onclick = () => {
            if (merging || deleting) return;
            if (mergeMode) {
                togglePick(Number(seg.segment_id));
                return;
            }
            const widget = widgetFor(segmentField);
            if (widget) {
                widget.value = seg.segment_id;
                widget.callback?.(seg.segment_id);
            }
            // Reflect the choice locally; no refetch, the cards are already correct.
            deck.querySelectorAll(".amiao-h3lvm-card").forEach(item => item.classList.remove("active"));
            card.classList.add("active");
            updateStatus(`Selected clip ${seg.segment_id}`);
            node.setDirtyCanvas?.(true, true);
        };
        return card;
    }

    function onChanged(event) {
        const data = event.detail || {};
        const project = currentProject();
        if (!project || data.project !== project) return;
        if (Array.isArray(data.segments) && data.segments.length) {
            runIds = new Set(data.segments.map(Number).filter(Number.isFinite));
        }
        void render(data.deleted_id);
    }

    api.addEventListener("amiaomiao_h3/lvm/changed", onChanged);
    signal.addEventListener("abort", () => api.removeEventListener("amiaomiao_h3/lvm/changed", onChanged), { once: true });

    return { render, toolbar, deck, footer, selectFirstSegment };
}
