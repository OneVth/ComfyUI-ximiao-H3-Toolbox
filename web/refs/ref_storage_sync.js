// Shared frontend helpers for reference media lifecycle sync, legacy subfolder fallback,
// card delete confirmation, and legacy backup folder (input/h3-lvm-refs) cleanup banner.

export const LEGACY_INPUT_ROOT = "h3-lvm-refs";
export const CURRENT_INPUT_ROOT = "amiaomiao-h3-refs";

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

export function legacyFallbackSubfolder(subfolder) {
    const sf = String(subfolder || "").trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    if (sf === LEGACY_INPUT_ROOT) return CURRENT_INPUT_ROOT;
    if (sf.startsWith(`${LEGACY_INPUT_ROOT}/`)) {
        return `${CURRENT_INPUT_ROOT}${sf.slice(LEGACY_INPUT_ROOT.length)}`;
    }
    return null;
}

export function entryStorageKey(entry) {
    const sf = String(entry?.subfolder || "").trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    return `${entry?.type || "input"}/${sf}/${entry?.filename || ""}`;
}

export function entryMatchesRecord(entry, record) {
    if (!entry || !record) return false;
    if ((entry.type || "input") !== (record.type || "input")) return false;
    const eFn = String(entry.filename || "").split("/").pop();
    const rFn = String(record.filename || "").split("/").pop();
    if (eFn !== rFn) return false;
    const eSf = String(entry.subfolder || "").trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    const rSf = String(record.subfolder || "").trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    if (eSf === rSf) return true;
    const eAlt = legacyFallbackSubfolder(eSf);
    const rAlt = legacyFallbackSubfolder(rSf);
    return Boolean((eAlt && eAlt === rSf) || (rAlt && rAlt === eSf));
}

export function legacyFallbackViewUrl(buildUrl, entry, endpoint = "/view") {
    if ((entry?.type || "input") !== "input") return "";
    const altSf = legacyFallbackSubfolder(entry?.subfolder);
    if (!altSf || !entry?.filename) return "";
    const query = new URLSearchParams({
        filename: entry.filename,
        subfolder: altSf,
        type: "input",
    });
    return buildUrl(`${endpoint}?${query}`);
}

export function attachLegacyImageFallback(imgEl, { primaryFallbackUrl, legacyFallbackUrl }) {
    imgEl.addEventListener("error", () => {
        if (!imgEl.dataset.fallback && primaryFallbackUrl) {
            imgEl.dataset.fallback = "1";
            imgEl.src = primaryFallbackUrl;
            return;
        }
        if (imgEl.dataset.fallback !== "2" && legacyFallbackUrl) {
            imgEl.dataset.fallback = "2";
            imgEl.src = legacyFallbackUrl;
        }
    });
}

// A project rename moves every card's media folder. Cards still naming the old folder
// point at nothing, and the next save would write those dead paths back into the renamed
// project's preset, so point them at the new folder first.
export function retargetProjectEntries(entries, kind, from, to, files = null) {
    const roots = [`${CURRENT_INPUT_ROOT}/${kind}`, `${LEGACY_INPUT_ROOT}/${kind}`];
    const stale = new Set(roots.map(root => `${root}/${from}`));
    const target = `${CURRENT_INPUT_ROOT}/${kind}/${to}`;
    let changed = false;
    const out = (entries ?? []).map(entry => {
        const sf = String(entry?.subfolder || "").trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
        if (!stale.has(sf)) return entry;
        changed = true;
        const next = { ...entry, subfolder: target };
        const renamed = files?.[entry.filename];
        if (renamed) next.filename = renamed;
        return next;
    });
    return changed ? out : entries;
}

export function syncSavedEntryPaths(localEntries, savedEntries) {
    if (!Array.isArray(localEntries) || !Array.isArray(savedEntries)) return false;
    if (localEntries.length !== savedEntries.length) return false;
    let changed = false;
    for (let i = 0; i < localEntries.length; i++) {
        const local = localEntries[i];
        const saved = savedEntries[i];
        if (!local || !saved || (local.type || "input") !== (saved.type || "input")) continue;
        const localSf = String(local.subfolder || "");
        const savedSf = String(saved.subfolder || "");
        const localFn = String(local.filename || "");
        const savedFn = String(saved.filename || "");
        if (localSf !== savedSf || localFn !== savedFn) {
            local.subfolder = savedSf;
            local.filename = savedFn;
            changed = true;
        }
    }
    return changed;
}

export async function postRemoveCard({
    fetchJson,
    kind,
    project,
    entry,
    expectedRevision,
    deleteFile = true,
    keepEntries = [],
}) {
    const body = { kind, project, entry, delete_file: deleteFile, keep_entries: keepEntries };
    if (expectedRevision !== undefined) body.expected_revision = expectedRevision;
    return fetchJson("/amiaomiao_h3/lvm/ref_presets/remove_card", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
    });
}

export async function postDeleteUnreferencedMedia({
    fetchJson,
    kind,
    project,
    entry,
    keepEntries = [],
}) {
    return fetchJson("/amiaomiao_h3/lvm/ref_media/delete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind, project, entry, keep_entries: keepEntries }),
    });
}

export function buildCardDeleteConfirm({
    compact = false,
    project,
    onDeleteBoth,
    onRemoveOnly,
    onCancel,
}) {
    const box = el("div", compact ? "hub-card-confirm" : "ahr-clear-confirm hub-row-confirm");
    box.setAttribute("role", "group");
    box.setAttribute("aria-label", `Remove card from “${project}”`);

    const text = el("span", compact ? "hub-card-confirm-title" : "ahr-clear-text",
        compact ? `Delete from “${project}”?` : `Saved in “${project}”:`);

    const acts = el("div", compact ? "hub-card-confirm-acts" : "hub-row-confirm-acts");
    const delBoth = el("button", "ahr-btn hub-btn is-danger-solid");
    delBoth.type = "button";
    delBoth.append(icon("trash"), el("span", "", compact ? "Card + file" : "Delete card and local file"));
    delBoth.title = "Removes the card from the project library index and deletes its file in the local input folder";

    const removeOnly = el("button", "ahr-btn hub-btn");
    removeOnly.type = "button";
    removeOnly.append(el("span", "", compact ? "Panel only" : "Remove from panel only"));
    removeOnly.title = "Only removes the card from this node (unreferenced files are cleaned up when you later click “Save changes”)";

    const cancel = el("button", "ahr-btn hub-btn");
    cancel.type = "button";
    cancel.append(el("span", "", "Cancel"));

    let busy = false;
    const wrapBusy = fn => async event => {
        event.stopPropagation();
        if (busy) return;
        busy = true;
        delBoth.disabled = removeOnly.disabled = cancel.disabled = true;
        try {
            await fn();
        } finally {
            if (box.isConnected) {
                busy = false;
                delBoth.disabled = removeOnly.disabled = cancel.disabled = false;
            }
        }
    };

    delBoth.addEventListener("click", wrapBusy(onDeleteBoth));
    removeOnly.addEventListener("click", event => {
        event.stopPropagation();
        onRemoveOnly();
    });
    cancel.addEventListener("click", event => {
        event.stopPropagation();
        onCancel();
    });
    for (const evt of ["pointerdown", "mousedown", "click"]) {
        box.addEventListener(evt, e => e.stopPropagation());
    }
    box.addEventListener("keydown", event => {
        if (event.key === "Escape") {
            event.stopPropagation();
            onCancel();
        }
    });

    acts.append(delBoth, removeOnly, cancel);
    box.append(text, acts);
    queueMicrotask(() => { if (box.isConnected) cancel.focus({ preventScroll: true }); });
    return box;
}

// Shared status cache across RefHub & RefLoader nodes so switching tabs/panels doesn't spam requests.
let cachedLegacyStatus = undefined;
let inflightLegacyFetch = null;
let autoRechecked = false;

export function invalidateLegacyRefsStatus() {
    cachedLegacyStatus = undefined;
    inflightLegacyFetch = null;
}

export async function getLegacyRefsStatus(fetchJson, force = false) {
    if (!force && cachedLegacyStatus !== undefined) return cachedLegacyStatus;
    if (!force && inflightLegacyFetch) return inflightLegacyFetch;
    inflightLegacyFetch = fetchJson("/amiaomiao_h3/lvm/legacy_refs/status")
        .then(data => {
            cachedLegacyStatus = data;
            return data;
        })
        .catch(() => cachedLegacyStatus)
        .finally(() => { inflightLegacyFetch = null; });
    return inflightLegacyFetch;
}

export function buildLegacyRefsBanner({ fetchJson, toast, onChanged, state }) {
    const status = cachedLegacyStatus;
    if (status === undefined) {
        void getLegacyRefsStatus(fetchJson).then(fresh => {
            if (fresh?.has_legacy && !fresh?.dismissed) onChanged?.();
        });
        return null;
    }
    if (!status || !status.has_legacy || status.dismissed) return null;

    if (status.unmigrated_references > 0 && !autoRechecked) {
        autoRechecked = true;
        setTimeout(() => {
            void getLegacyRefsStatus(fetchJson, true).then(() => onChanged?.());
        }, 1500);
    }

    const banner = el("div", "hub-legacy-banner");
    banner.setAttribute("role", "region");
    banner.setAttribute("aria-label", "Legacy reference backup notice");

    const head = el("div", "hub-legacy-main");
    const ico = el("span", "hub-legacy-ico");
    ico.append(icon(status.unmigrated_references > 0 ? "exclamation-triangle" : "folder-open"));

    const copy = el("div", "hub-legacy-copy");
    const sizeText = status.size_mb >= 0.01 ? `${status.size_mb} MB` : `${Math.max(1, Math.round((status.total_bytes || 0) / 1024))} KB`;
    if (status.unmigrated_references > 0) {
        copy.append(
            el("strong", "", `Legacy backup folder input/h3-lvm-refs/ found (${status.unmigrated_references} index entries still to migrate)`),
            el("p", "", `The legacy folder holds ${status.file_count} files (${sizeText}). One-click cleanup is available once every index entry has been migrated.`)
        );
    } else {
        copy.append(
            el("strong", "", `Legacy references were migrated to the new folder; the old backup is kept by default (${status.file_count} files · ${sizeText})`),
            el("p", "", `All saved project indexes now live in input/amiaomiao-h3-refs/. Once you have checked everything, you can open the legacy folder to inspect it or delete it in one click: ${status.legacy_path || "ComfyUI/input/h3-lvm-refs"}.`)
        );
    }
    head.append(ico, copy);

    const actions = el("div", "hub-legacy-acts");
    const openBtn = el("button", "ahr-btn hub-btn");
    openBtn.type = "button";
    openBtn.append(icon("folder-open"), el("span", "", "Open legacy folder"));
    openBtn.addEventListener("click", async () => {
        openBtn.disabled = true;
        try {
            await fetchJson("/amiaomiao_h3/lvm/legacy_refs/cleanup", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ action: "open" }),
            });
            toast("Legacy backup folder opened");
        } catch (err) {
            toast(`Failed to open: ${err.message}`, true);
        } finally {
            openBtn.disabled = false;
        }
    });
    actions.append(openBtn);

    const dismissBtn = el("button", "ahr-btn hub-btn");
    dismissBtn.type = "button";
    dismissBtn.append(el("span", "", "Keep and hide notice"));
    dismissBtn.addEventListener("click", async () => {
        dismissBtn.disabled = true;
        try {
            await fetchJson("/amiaomiao_h3/lvm/legacy_refs/cleanup", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ action: "dismiss" }),
            });
            invalidateLegacyRefsStatus();
            if (cachedLegacyStatus) cachedLegacyStatus.dismissed = true;
            else cachedLegacyStatus = { ...status, dismissed: true };
            onChanged?.();
            toast("Legacy backup notice hidden (files remain in input/h3-lvm-refs/)");
        } catch (err) {
            toast(`Action failed: ${err.message}`, true);
        } finally {
            dismissBtn.disabled = false;
        }
    });

    if (status.unmigrated_references > 0) {
        const retryBtn = el("button", "ahr-btn hub-btn is-accent");
        retryBtn.type = "button";
        retryBtn.append(icon("refresh"), el("span", "", "Check again"));
        retryBtn.addEventListener("click", async () => {
            retryBtn.disabled = true;
            try {
                await getLegacyRefsStatus(fetchJson, true);
                onChanged?.();
            } finally {
                retryBtn.disabled = false;
            }
        });
        actions.append(retryBtn, dismissBtn);
    } else if (state?.confirmingLegacyDelete) {
        const confirmText = el("span", "hub-legacy-confirm-lbl", "Permanently delete all of input/h3-lvm-refs/? The new project library is not affected");
        const confirmDelBtn = el("button", "ahr-btn hub-btn is-danger-solid");
        confirmDelBtn.type = "button";
        confirmDelBtn.append(icon("trash"), el("span", "", "Delete legacy backup"));
        confirmDelBtn.addEventListener("click", async () => {
            confirmDelBtn.disabled = true;
            try {
                const res = await fetchJson("/amiaomiao_h3/lvm/legacy_refs/cleanup", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ action: "delete", confirm: "DELETE_LEGACY_REFS" }),
                });
                if (state) state.confirmingLegacyDelete = false;
                invalidateLegacyRefsStatus();
                await getLegacyRefsStatus(fetchJson, true);
                onChanged?.();
                toast(res.deleted
                    ? `Legacy backup folder deleted (${res.file_count} files freed · ${res.size_mb ?? sizeText})`
                    : "The legacy backup folder no longer exists");
            } catch (err) {
                toast(`Cleanup failed: ${err.message}`, true);
            } finally {
                confirmDelBtn.disabled = false;
            }
        });
        const cancelDelBtn = el("button", "ahr-btn hub-btn");
        cancelDelBtn.type = "button";
        cancelDelBtn.append(el("span", "", "Cancel"));
        cancelDelBtn.addEventListener("click", () => {
            if (state) state.confirmingLegacyDelete = false;
            onChanged?.();
        });
        actions.append(confirmText, confirmDelBtn, cancelDelBtn);
    } else {
        const delBtn = el("button", "ahr-btn hub-btn is-danger");
        delBtn.type = "button";
        delBtn.append(icon("trash"), el("span", "", "Delete legacy backup"));
        delBtn.addEventListener("click", () => {
            if (state) state.confirmingLegacyDelete = true;
            onChanged?.();
        });
        actions.append(delBtn, dismissBtn);
    }

    banner.append(head, actions);
    return banner;
}
