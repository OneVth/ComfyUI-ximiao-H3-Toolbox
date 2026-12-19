// RAFOLIE 2026-11-03: the project bin card menu, shared by the Clip Bin Picker and
// the Long Builder panel.
//
// The menu writes through the node widget (project_name), so the graph and any saved
// workflow keep the same field; nothing here is stored twice. Selecting a card still
// only writes project_name, exactly like the dropdown it replaces.
//
// A name alone is hard to scan once a story has several bins, so each project shows
// its newest card as a cover, what it holds, and when it last changed. Create, rename
// and delete live in the same popup, and the project counts come from the same index
// the panels already read.

import { api } from "../../../scripts/api.js";

const DEFAULT_PROJECT = "Default_Project";

// The Picker offers every bin - an empty one is still a valid place to save the next
// shot. The Long Builder only lists bins that already hold an archived video, because
// the rest can never become a film. Both menus act on the same folder on disk.
const MODE_CONFIG = {
    picker: {
        label: "🎞️ Project reference library",
        labelTitle: "Open the menu to switch projects, or to create, rename or delete a project",
        placeholder: "New project name (e.g. Sci-fi short 01)",
        empty: "Empty library",
        count: (total) => `${total} cards`,
        coverIcon: "🎬",
        listUrl: "/amiaomiao_h3/clip_bin/projects",
    },
    builder: {
        label: "🎬 Project video library",
        labelTitle: "Only projects with archived videos are listed here; switch, create, rename or delete from this menu",
        placeholder: "New project name (e.g. Sci-fi short 01)",
        empty: "No archived videos",
        count: (total) => `${total} videos`,
        coverIcon: "📹",
        listUrl: "/amiaomiao_h3/clip_bin/projects?videos_only=1",
    },
};

// One popup at a time. Opening a second menu closes the first one, which is what a
// click outside already looks like.
let openMenuClose = null;
const projectRequests = new Map();

function fetchProjectBins(url) {
    if (!projectRequests.has(url)) {
        const request = (async () => {
            const res = await api.fetchApi(url, { cache: "no-store" });
            if (!res.ok) return [];
            const data = await res.json().catch(() => ({}));
            return Array.isArray(data.projects) ? data.projects : [];
        })().finally(() => { projectRequests.delete(url); });
        projectRequests.set(url, request);
    }
    return projectRequests.get(url);
}

function fullTime(value) {
    return String(value ?? "").trim().replace("T", " ");
}

function makeElement(tag, className, text) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text !== undefined) element.textContent = text;
    return element;
}

export function createProjectMenu({ node, widget, signal, mode = "picker", assetKind = "" }) {
    const config = { ...(MODE_CONFIG[mode] ?? MODE_CONFIG.picker) };
    if (mode === "picker" && assetKind) {
        config.listUrl += `?asset_kind=${assetKind}`;
        config.label = assetKind === "dual" ? "🎞️ Dual project reference library" : "🎞️ Standard project reference library";
        config.empty = assetKind === "dual" ? "No Dual cards" : "No standard cards";
    }
    let bins = [];
    let currentPaintKey = "";
    let inFlight = null;
    let search = "";
    let editingName = "";
    let pendingDelete = "";
    let modalOpen = false;
    let sortField = "name"; // name | updated
    let sortDir = "asc";    // asc | desc
    let projectColumns = 5; // 3..6 cards per row
    const sortStoreKey = `amiaomiao.minimax.clipBin.projectSort.${mode}`;
    const columnsStoreKey = "amiaomiao.minimax.clipBin.projectColumns";
    try {
        const saved = JSON.parse(localStorage.getItem(sortStoreKey) || "{}");
        if (saved.field === "name" || saved.field === "updated") sortField = saved.field;
        if (saved.dir === "asc" || saved.dir === "desc") sortDir = saved.dir;
        const savedColumns = parseInt(localStorage.getItem(columnsStoreKey) || "", 10);
        if (savedColumns >= 3 && savedColumns <= 6) projectColumns = savedColumns;
    } catch (_) {
        // Private mode or a broken preference must not break the menu.
    }

    const root = document.createElement("div");

    // Row 1 - the current bin is a card, not a bare line of text. Its cover is the
    // newest card's thumbnail; clicking anywhere on it opens the grid.
    const projectRow = makeElement("div", "amiao-minimax-project-row");

    const projectLabel = makeElement("span", "amiao-minimax-project-label", config.label);
    projectLabel.title = config.labelTitle;

    const currentCard = makeElement("button", "amiao-minimax-project-current");
    currentCard.type = "button";
    currentCard.title = config.labelTitle;
    const currentCover = makeElement("div", "amiao-minimax-project-current-cover");
    const currentBody = makeElement("div", "amiao-minimax-project-current-body");
    const currentNameText = makeElement("span", "amiao-minimax-project-current-name");
    const currentMeta = makeElement("span", "amiao-minimax-project-current-meta");
    const projectCount = makeElement("span", "amiao-minimax-project-count");
    const currentUpdated = makeElement("span", "amiao-minimax-project-updated");
    currentMeta.append(projectCount, currentUpdated);
    currentBody.append(currentNameText, currentMeta);
    currentCard.append(currentCover, currentBody);

    const chevron = makeElement("span", "amiao-minimax-project-chevron", "▾");
    currentCard.append(chevron);

    const openDirBtn = makeElement("button", "amiao-minimax-project-open", "📂 Open local folder");
    openDirBtn.type = "button";
    openDirBtn.title = "Open the current project's library folder in the file manager";

    projectRow.append(projectLabel, currentCard, openDirBtn);
    root.appendChild(projectRow);

    // Popup: a fixed overlay escapes the DOM widget's overflow clipping, so the grid
    // can be larger than the node without resizing the canvas node.
    const overlay = makeElement("div", "amiao-minimax-project-overlay");
    overlay.hidden = true;
    const modal = makeElement("div", "amiao-minimax-project-modal");

    const head = makeElement("div", "amiao-minimax-project-modal-head");
    const title = makeElement("span", "amiao-minimax-project-modal-title", config.label);
    const modalCount = makeElement("span", "amiao-minimax-project-modal-count");
    const closeBtn = makeElement("button", "amiao-minimax-project-close", "✕");
    closeBtn.type = "button";
    closeBtn.title = "Close project menu";
    head.append(title, modalCount, closeBtn);

    const searchRow = makeElement("div", "amiao-minimax-project-search-row");
    const searchInput = document.createElement("input");
    searchInput.type = "search";
    searchInput.className = "amiao-minimax-project-search";
    searchInput.placeholder = "Search projects…";
    const sortSelect = document.createElement("select");
    sortSelect.className = "amiao-minimax-project-sort";
    sortSelect.title = "Project sort field";
    for (const [value, text] of [["name", "By name"], ["updated", "By modified time"]]) {
        const option = document.createElement("option");
        option.value = value;
        option.textContent = text;
        sortSelect.appendChild(option);
    }
    const sortDirBtn = makeElement("button", "amiao-minimax-project-sort-dir");
    sortDirBtn.type = "button";
    const columnsSelect = document.createElement("select");
    columnsSelect.className = "amiao-minimax-project-columns";
    columnsSelect.title = "Projects per row";
    for (const count of [3, 4, 5, 6]) {
        const option = document.createElement("option");
        option.value = String(count);
        option.textContent = `${count} columns`;
        columnsSelect.appendChild(option);
    }
    const newBtn = makeElement("button", "amiao-minimax-project-new-btn", "＋ New project");
    newBtn.type = "button";
    newBtn.title = "Focus the project name field";

    const createGroup = makeElement("div", "amiao-minimax-project-create");
    const nameInput = document.createElement("input");
    nameInput.type = "text";
    nameInput.className = "amiao-minimax-project-name";
    nameInput.placeholder = config.placeholder;
    const createBtn = makeElement("button", "amiao-minimax-project-create-btn", "✔ Create");
    createBtn.type = "button";
    const cancelCreateBtn = makeElement("button", "amiao-minimax-project-cancel-btn", "✕ Cancel");
    cancelCreateBtn.type = "button";
    const createError = makeElement("span", "amiao-minimax-project-error");
    createGroup.append(nameInput, createBtn, cancelCreateBtn, createError);

    searchRow.append(newBtn, createGroup, searchInput, sortSelect, sortDirBtn, columnsSelect);

    const deleteRow = makeElement("div", "amiao-minimax-project-confirm");
    deleteRow.hidden = true;
    const confirmCard = makeElement("div", "amiao-minimax-project-confirm-card");
    const confirmTitle = makeElement("span", "amiao-minimax-project-confirm-title");
    const deleteText = makeElement("span", "amiao-minimax-project-confirm-text");
    const deleteBtn = makeElement("button", "amiao-minimax-clip-bin-danger-btn");
    deleteBtn.type = "button";
    const cancelDeleteBtn = makeElement("button", "amiao-minimax-clip-bin-refresh-btn", "✕ Cancel");
    cancelDeleteBtn.type = "button";
    const deleteError = makeElement("span", "amiao-minimax-clip-bin-new-error");
    const confirmActions = makeElement("div", "amiao-minimax-project-confirm-actions");
    confirmActions.append(cancelDeleteBtn, deleteBtn);
    confirmCard.append(confirmTitle, deleteText, confirmActions, deleteError);
    deleteRow.appendChild(confirmCard);

    const grid = makeElement("div", "amiao-minimax-project-grid");
    const modalHint = makeElement("span", "amiao-minimax-project-modal-hint");
    modalHint.textContent = "Click a card to switch project · ✎ Rename moves the whole folder · 🗑 Delete wipes the whole library.";
    modal.append(head, searchRow, grid, modalHint, deleteRow);
    overlay.appendChild(modal);

    document.body.appendChild(overlay);
    // The popup sits above the canvas; keep its pointer events from panning or
    // zooming the graph behind it.
    for (const type of ["pointerdown", "mousedown", "click", "dblclick", "wheel"]) {
        overlay.addEventListener(type, event => event.stopPropagation(), { signal });
    }

    function currentName() {
        const raw = widget?.value;
        return typeof raw === "string" && raw.trim() ? raw.trim() : DEFAULT_PROJECT;
    }

    function rawCount(bin, field) {
        const value = Number(bin?.[field]);
        return Number.isFinite(value) && value > 0 ? value : 0;
    }

    function countTextFor(bin) {
        const total = rawCount(bin, mode === "builder" ? "videos" : "clips");
        return total ? `${config.count(total)} total` : config.empty;
    }

    function updatedValue(bin) {
        const raw = String(bin?.updated_at ?? "").trim();
        if (!raw) return 0;
        const stamp = Date.parse(raw.replace(" ", "T"));
        return Number.isFinite(stamp) ? stamp : 0;
    }

    function sortedBins() {
        const list = bins.slice();
        list.sort((a, b) => {
            if (sortField === "updated") {
                const diff = updatedValue(a) - updatedValue(b);
                if (diff) return diff;
            }
            return a.name.localeCompare(b.name, "zh-Hans-CN", {
                numeric: true,
                sensitivity: "base",
            });
        });
        if (sortDir === "desc") list.reverse();
        return list;
    }

    function saveSort() {
        try {
            localStorage.setItem(sortStoreKey, JSON.stringify({ field: sortField, dir: sortDir }));
        } catch (_) {
            // Preference storage is optional.
        }
    }

    function syncSortUi() {
        sortSelect.value = sortField;
        sortDirBtn.textContent = sortDir === "asc" ? "↑" : "↓";
        sortDirBtn.title = sortDir === "asc" ? "Ascending now; click for descending" : "Descending now; click for ascending";
    }

    function saveColumns() {
        try {
            localStorage.setItem(columnsStoreKey, String(projectColumns));
        } catch (_) {
            // Preference storage is optional.
        }
    }

    function applyColumns() {
        grid.style.setProperty("--project-cols", String(projectColumns));
        columnsSelect.value = String(projectColumns);
    }

    function deleteWarning(name, bin) {
        if (mode === "picker" && assetKind) {
            return `Deleting "${name}" removes all ${bin.total_clips ?? bin.clips ?? 0} cards of the project, both standard and Dual. This cannot be undone.`;
        }
        const cards = rawCount(bin, "clips");
        const videos = rawCount(bin, "videos");
        if (!cards) return `Deleting "${name}" removes this empty library folder. This cannot be undone.`;
        const detail = videos
            ? `${cards} cards (including ${videos} saved video files)`
            : `${cards} cards`;
        return `Deleting "${name}" also removes ${detail}. This cannot be undone.`;
    }

    function makeCover(bin) {
        const box = makeElement("div", "amiao-minimax-project-cover");
        if (bin?.cover_url) {
            const image = document.createElement("img");
            image.loading = "lazy";
            image.decoding = "async";
            image.alt = "";
            image.src = bin.cover_url;
            image.onerror = () => {
                image.remove();
                box.appendChild(makeElement("span", "amiao-minimax-project-cover-icon", config.coverIcon));
            };
            box.appendChild(image);
        } else {
            box.appendChild(makeElement("span", "amiao-minimax-project-cover-icon", config.coverIcon));
        }
        return box;
    }

    function paintCurrent() {
        const active = currentName();
        const bin = bins.find(item => item.name === active)
            || { name: active, clips: 0, videos: 0, cover_url: "", updated_at: "" };
        const paintKey = JSON.stringify([active, bin]);
        if (paintKey === currentPaintKey) return;
        currentPaintKey = paintKey;
        currentCover.textContent = "";
        currentCover.appendChild(makeCover(bin));
        currentNameText.textContent = active;
        projectCount.textContent = countTextFor(bin);
        const updated = fullTime(bin.updated_at);
        currentUpdated.textContent = updated ? `Updated ${updated}` : "";
        currentUpdated.title = updated ? `Last modified: ${updated}` : "";
        currentUpdated.hidden = !updated;
        currentCard.title = `${config.labelTitle}. Current: "${active}"`;
    }

    function makeAction(label, titleText, handler) {
        const button = makeElement("button", "amiao-minimax-project-action", label);
        button.type = "button";
        button.title = titleText;
        button.onclick = (event) => {
            event.preventDefault();
            event.stopPropagation();
            handler();
        };
        return button;
    }

    function renderTile(bin) {
        const tile = makeElement("div", "amiao-minimax-project-tile");
        tile.tabIndex = 0;
        tile.setAttribute("role", "button");
        tile.dataset.name = bin.name;
        if (bin.name === currentName()) tile.classList.add("active");
        tile.appendChild(makeCover(bin));

        const body = makeElement("div", "amiao-minimax-project-tile-body");
        if (editingName === bin.name) {
            const input = document.createElement("input");
            input.type = "text";
            input.className = "amiao-minimax-project-rename-input";
            input.value = bin.name;
            const error = makeElement("span", "amiao-minimax-clip-bin-new-error");
            const actions = makeElement("div", "amiao-minimax-project-rename-actions");
            const save = makeElement("button", "amiao-minimax-clip-bin-refresh-btn", "✔ Save");
            save.type = "button";
            const cancel = makeElement("button", "amiao-minimax-clip-bin-refresh-btn", "✕");
            cancel.type = "button";
            save.onclick = (event) => {
                event.preventDefault();
                event.stopPropagation();
                void commitRename(bin.name, input.value, error, save);
            };
            cancel.onclick = (event) => {
                event.preventDefault();
                event.stopPropagation();
                editingName = "";
                renderGrid();
            };
            input.onkeydown = (event) => {
                event.stopPropagation();
                if (event.key === "Enter") {
                    event.preventDefault();
                    void commitRename(bin.name, input.value, error, save);
                }
                if (event.key === "Escape") {
                    event.preventDefault();
                    editingName = "";
                    renderGrid();
                }
            };
            actions.append(save, cancel);
            body.append(input, actions, error);
        } else {
            body.appendChild(makeElement("span", "amiao-minimax-project-tile-name", bin.name));
            const meta = makeElement("div", "amiao-minimax-project-tile-meta");
            meta.appendChild(makeElement("span", "amiao-minimax-project-tile-count", countTextFor(bin)));
            const updated = fullTime(bin.updated_at);
            if (updated) {
                const time = makeElement("span", "amiao-minimax-project-tile-time", updated);
                time.title = `Last modified: ${updated}`;
                meta.appendChild(time);
            }
            body.appendChild(meta);
            const actions = makeElement("div", "amiao-minimax-project-actions");
            actions.append(
                makeAction("✎", "Rename this project", () => {
                    pendingDelete = "";
                    editingName = bin.name;
                    renderGrid();
                }),
                makeAction("🗑", "Delete this project", () => {
                    editingName = "";
                    showDeleteConfirm(bin);
                }),
            );
            body.appendChild(actions);
        }
        tile.appendChild(body);

        tile.onclick = (event) => {
            if (event.target.closest("button, input")) return;
            void chooseProject(bin.name);
        };
        tile.onkeydown = (event) => {
            if (event.target !== tile) return;
            if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                void chooseProject(bin.name);
            }
        };
        return tile;
    }

    function renderGrid() {
        const needle = search.trim().toLowerCase();
        const ordered = sortedBins();
        const filtered = needle
            ? ordered.filter(bin => bin.name.toLowerCase().includes(needle))
            : ordered;
        grid.textContent = "";
        modalCount.textContent = `${bins.length} libraries`;
        if (!filtered.length) {
            grid.appendChild(makeElement("div", "amiao-minimax-project-empty",
                bins.length ? "No matching projects." : "No projects yet. Click '＋ New project' to start."));
            return;
        }
        const fragment = document.createDocumentFragment();
        filtered.forEach(bin => fragment.appendChild(renderTile(bin)));
        grid.appendChild(fragment);
        if (editingName) {
            const input = grid.querySelector(".amiao-minimax-project-rename-input");
            if (input) requestAnimationFrame(() => {
                input.focus();
                input.select();
            });
        }
    }

    function resetCreateInput() {
        nameInput.value = "";
        showCreateError("");
        syncCreateButtons();
        nameInput.blur();
    }

    function syncCreateButtons() {
        const ready = nameInput.value.trim().length > 0;
        createBtn.disabled = !ready;
        cancelCreateBtn.disabled = !ready;
    }

    function showCreateError(message) {
        createError.textContent = message;
        createError.title = message;
    }

    function closeDeleteRow() {
        deleteRow.hidden = true;
        pendingDelete = "";
        deleteError.textContent = "";
    }

    function openModal() {
        if (openMenuClose && openMenuClose !== closeModal) openMenuClose();
        openMenuClose = closeModal;
        modalOpen = true;
        overlay.hidden = false;
        searchInput.value = search;
        resetCreateInput();
        closeDeleteRow();
        editingName = "";
        renderGrid();
        void refresh();
    }

    function closeModal() {
        modalOpen = false;
        overlay.hidden = true;
        editingName = "";
        pendingDelete = "";
        resetCreateInput();
        closeDeleteRow();
        if (openMenuClose === closeModal) openMenuClose = null;
    }

    currentCard.onclick = (event) => {
        event.preventDefault();
        event.stopPropagation();
        openModal();
    };

    const OPEN_DIR_LABEL = "📂 Open local folder";
    const OPEN_DIR_TITLE = "Open the current project's library folder in the file manager";
    let openDirTimer = 0;
    function flashOpenDir(text, tip) {
        openDirBtn.textContent = text;
        openDirBtn.title = tip;
        window.clearTimeout(openDirTimer);
        openDirTimer = window.setTimeout(() => {
            openDirBtn.textContent = OPEN_DIR_LABEL;
            openDirBtn.title = OPEN_DIR_TITLE;
        }, 2600);
    }

    openDirBtn.onclick = async (event) => {
        event.preventDefault();
        event.stopPropagation();
        const project = currentName();
        openDirBtn.disabled = true;
        try {
            const res = await api.fetchApi("/amiaomiao_h3/clip_bin/project/open", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ project }),
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) {
                flashOpenDir("⚠ Cannot open folder", data.error || `Open failed (HTTP ${res.status})`);
                return;
            }
            flashOpenDir("📂 Opened", `Opened "${project}" in the file manager`);
        } catch (error) {
            console.warn("[Clip Bin] open project folder failed:", error);
            flashOpenDir("⚠ Cannot open folder", "Open failed: cannot reach the backend.");
        } finally {
            openDirBtn.disabled = false;
        }
    };

    closeBtn.onclick = (event) => {
        event.preventDefault();
        event.stopPropagation();
        closeModal();
    };
    overlay.onclick = (event) => {
        if (event.target === overlay) closeModal();
    };
    document.addEventListener("keydown", (event) => {
        if (event.key !== "Escape" || !modalOpen) return;
        event.stopPropagation();
        if (!deleteRow.hidden) {
            closeDeleteRow();
            return;
        }
        closeModal();
    }, { signal });

    searchInput.oninput = () => {
        search = searchInput.value;
        renderGrid();
    };
    sortSelect.onchange = () => {
        sortField = sortSelect.value === "updated" ? "updated" : "name";
        saveSort();
        syncSortUi();
        renderGrid();
    };
    sortDirBtn.onclick = (event) => {
        event.preventDefault();
        event.stopPropagation();
        sortDir = sortDir === "asc" ? "desc" : "asc";
        saveSort();
        syncSortUi();
        renderGrid();
    };
    columnsSelect.onchange = () => {
        const next = parseInt(columnsSelect.value, 10);
        if (next >= 3 && next <= 6) {
            projectColumns = next;
            saveColumns();
            applyColumns();
        }
    };
    newBtn.onclick = (event) => {
        event.preventDefault();
        event.stopPropagation();
        closeDeleteRow();
        nameInput.focus();
        nameInput.select();
    };
    cancelCreateBtn.onclick = (event) => {
        event.preventDefault();
        event.stopPropagation();
        resetCreateInput();
    };
    createBtn.onclick = (event) => {
        event.preventDefault();
        event.stopPropagation();
        void createProject();
    };
    nameInput.oninput = syncCreateButtons;
    nameInput.onkeydown = (event) => {
        event.stopPropagation();
        if (event.key === "Enter") {
            event.preventDefault();
            void createProject();
        }
        if (event.key === "Escape") resetCreateInput();
    };

    function showDeleteConfirm(bin) {
        pendingDelete = bin.name;
        resetCreateInput();
        confirmTitle.textContent = `Delete project "${bin.name}"`;
        deleteText.textContent = deleteWarning(bin.name, bin);
        deleteBtn.textContent = `✔ Delete "${bin.name}"`;
        deleteBtn.disabled = Boolean(bin.locked_clips);
        deleteError.textContent = bin.locked_clips
            ? `This project has ${bin.locked_clips} locked shots; unlock them in the Clip Picker first.` : "";
        deleteRow.hidden = false;
        cancelDeleteBtn.focus();
    }

    cancelDeleteBtn.onclick = (event) => {
        event.preventDefault();
        event.stopPropagation();
        closeDeleteRow();
    };
    deleteBtn.onclick = (event) => {
        event.preventDefault();
        event.stopPropagation();
        void deleteProject();
    };

    async function refreshBins() {
        let list = [];
        const kind = typeof assetKind === "function" ? assetKind() : assetKind;
        try {
            const url = mode === "builder" && kind
                ? `${config.listUrl}&asset_kind=${encodeURIComponent(kind)}` : config.listUrl;
            list = (await fetchProjectBins(url)).slice();
        } catch (error) {
            if (!signal.aborted) console.warn("[Clip Bin] projects lookup failed:", error);
        }
        if (signal.aborted) return;
        if (typeof assetKind === "function" && kind !== assetKind()) return refreshBins();

        const active = currentName();
        if (!assetKind && !list.some(bin => bin.name === active)) {
            list.unshift({ name: active, clips: 0, videos: 0, cover_url: "", updated_at: "" });
        }
        const changed = JSON.stringify(list) !== JSON.stringify(bins);
        bins = list;
        paintCurrent();
        if (modalOpen && !editingName && changed) renderGrid();
    }

    function refresh() {
        if (!inFlight) {
            inFlight = refreshBins().finally(() => { inFlight = null; });
        }
        return inFlight;
    }

    async function setProject(name, closeAfter = false) {
        resetCreateInput();
        closeDeleteRow();
        editingName = "";
        if (widget) {
            widget.value = name;
            widget.callback?.(name);
            node.setDirtyCanvas?.(true, true);
        }
        await refresh();
        if (closeAfter) closeModal();
    }

    async function chooseProject(name) {
        if (!name) return;
        if (name === currentName()) {
            closeModal();
            return;
        }
        await setProject(name, true);
    }

    async function createProject() {
        const typed = nameInput.value.trim();
        if (!typed) {
            showCreateError("Enter a name first.");
            nameInput.focus();
            return;
        }
        createBtn.disabled = true;
        cancelCreateBtn.disabled = true;
        showCreateError("");
        try {
            const res = await api.fetchApi("/amiaomiao_h3/clip_bin/project", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ project: typed }),
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) {
                showCreateError(data.error || `Create failed (HTTP ${res.status})`);
                return;
            }
            await setProject(data.name || typed, true);
        } catch (error) {
            console.warn("[Clip Bin] create project failed:", error);
            showCreateError("Create failed: cannot reach the backend.");
        } finally {
            syncCreateButtons();
        }
    }

    async function commitRename(oldName, value, error, saveButton) {
        const typed = value.trim();
        if (!typed) {
            error.textContent = "Enter a name first.";
            return;
        }
        if (typed === oldName) {
            editingName = "";
            renderGrid();
            return;
        }
        saveButton.disabled = true;
        error.textContent = "";
        try {
            const res = await api.fetchApi("/amiaomiao_h3/clip_bin/project/rename", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ project: oldName, new_name: typed }),
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) {
                error.textContent = data.error || `Rename failed (HTTP ${res.status})`;
                return;
            }
            const newName = data.name || typed;
            const wasCurrent = currentName() === oldName;
            editingName = "";
            if (wasCurrent) await setProject(newName, false);
            else await refresh();
        } catch (err) {
            console.warn("[Clip Bin] rename project failed:", err);
            error.textContent = "Rename failed: cannot reach the backend.";
        } finally {
            saveButton.disabled = false;
        }
    }

    function nextProjectAfter(name) {
        const remaining = bins.map(item => item.name).filter(item => item && item !== name);
        if (remaining.includes(DEFAULT_PROJECT)) return DEFAULT_PROJECT;
        return remaining[0] || DEFAULT_PROJECT;
    }

    async function deleteProject() {
        const name = pendingDelete;
        if (!name) return;
        deleteBtn.disabled = true;
        deleteError.textContent = "";
        try {
            const res = await api.fetchApi("/amiaomiao_h3/clip_bin/project/delete", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ project: name, confirm: name }),
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) {
                deleteError.textContent = data.error || `Delete failed (HTTP ${res.status})`;
                return;
            }
            const wasCurrent = currentName() === name;
            pendingDelete = "";
            deleteRow.hidden = true;
            if (wasCurrent) await setProject(nextProjectAfter(name), true);
            else await refresh();
        } catch (error) {
            console.warn("[Clip Bin] delete project failed:", error);
            deleteError.textContent = "Delete failed: cannot reach the backend.";
        } finally {
            deleteBtn.disabled = false;
        }
    }

    signal.addEventListener("abort", () => {
        window.clearTimeout(openDirTimer);
        overlay.remove();
        if (openMenuClose === closeModal) openMenuClose = null;
    }, { once: true });

    syncSortUi();
    applyColumns();
    syncCreateButtons();
    paintCurrent();
    void refresh();

    return { element: root, refresh, name: currentName };
}
