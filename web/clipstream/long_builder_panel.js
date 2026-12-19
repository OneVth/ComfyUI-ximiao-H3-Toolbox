// Long Builder panel: choose the shots by card instead of typing ids, get one film back.
//
// The node needs a project name, the list of switched-off cards and the card order, so
// this panel is a view over the same widgets the Clip Bin Picker uses:
// - a project dropdown fed by /amiaomiao_h3/clip_bin/projects (bins with archived video only)
// - a card deck whose order is the order of the film: the button on a card leaves a take
//   out of the film, dragging a card moves it along the timeline
// - the resolution and duration measured from the archived video, not from the latent
// - a summary line that says exactly what will be joined, and why anything is skipped
// - a node that keeps the size you gave it: zoom changes the cards, and a refresh never
//   moves the node - only the fit button and the zoom buttons change its height
// - the finished film on the node, which can be put away while the cards are arranged
import { addPanel } from "./dom_panel.js";
import { moveCard, projectCardState, pruneMissingExclusions, resolveDeckOrder, shotNumber } from "./long_builder_order.js";
import { createProjectMenu } from "./project_menu.js";
import {
    DECK_PAD_V,
    ZOOM_STEPS,
    cardMinFor,
    planFitHeight,
    planZoomHeight,
    stepIndex,
    thumbHeightFor,
    zoomPercent,
} from "./long_builder_fit.js";
import {
    PLAYBACK_SPEED_OPTIONS,
    normalizeCustomSpeed,
    restoredDuration,
    sourcePlaybackSpeed,
    speedDescription,
    speedOptionLabel,
} from "./long_builder_speed.js";
import { app } from "../../../scripts/app.js";
import { api } from "../../../scripts/api.js";

function useStylesheet(file, styleId) {
    if (document.getElementById(styleId)) return;
    const link = document.createElement("link");
    link.id = styleId;
    link.rel = "stylesheet";
    link.type = "text/css";
    link.href = new URL(file, import.meta.url).href;
    document.head.appendChild(link);
}

// Card look is shared with the Clip Bin deck; the panel chrome is its own.
useStylesheet("./clip_bin_picker.css", "amiaomiao-amiao-minimax-clip-bin-styles");
useStylesheet("./long_builder.css", "amiaomiao-amiao-minimax-long-builder-styles");

app.registerExtension({
    name: "Amiaomiao.H3.MiniMaxH3.ClipLongBuilder",

    async beforeRegisterNodeDef(nodeType, nodeData) {
        if (nodeData.name !== "AmiaomiaoH3_MiniMaxClipBinLongBuilder") {
            return;
        }
        nodeType.prototype.min_size = [340, 240];

        const onNodeCreated = nodeType.prototype.onNodeCreated;
        nodeType.prototype.onNodeCreated = function () {
            const r = onNodeCreated ? onNodeCreated.apply(this, arguments) : undefined;
            if (this.size[0] < 340 || this.size[1] < 240) {
                this.setSize([Math.max(this.size[0], 340), Math.max(this.size[1], 380)]);
            }
            setupLongBuilderPanel(this);
            return r;
        };

        const onConfigure = nodeType.prototype.onConfigure;
        nodeType.prototype.onConfigure = function () {
            const r = onConfigure ? onConfigure.apply(this, arguments) : undefined;
            this._h3LongRefresh?.();
            return r;
        };

        const onExecuted = nodeType.prototype.onExecuted;
        nodeType.prototype.onExecuted = function (message) {
            const r = onExecuted ? onExecuted.apply(this, arguments) : undefined;
            this._h3LongResult?.(message);
            this._h3LongRefresh?.();
            return r;
        };

        // ComfyUI shows the joined video as a DOM widget of its own. Catch it at the
        // moment it is created so the panel can hide it again when the user had it away -
        // a hidden widget is left out of the node layout, which is what makes the node
        // compact instead of leaving a blank strip behind.
        const addDOMWidget = nodeType.prototype.addDOMWidget;
        nodeType.prototype.addDOMWidget = function (name, type, element, options) {
            const widget = addDOMWidget ? addDOMWidget.apply(this, arguments) : undefined;
            if (type === "video" && widget) this._h3FilmShown?.();
            return widget;
        };
    }
});

// The card shows the archived video as it will be joined: measured pixels and seconds.
function videoSpec(card) {
    const width = Number(card.video_width) || 0;
    const height = Number(card.video_height) || 0;
    const seconds = Number(card.video_duration_seconds) || 0;
    const size = width && height ? `${width}×${height}` : "—";
    const duration = seconds > 0 ? `${seconds.toFixed(2)}s` : "—";
    return `${size} · ${duration}`;
}

// Cards are laid out in a grid, so the drop side is decided along the row the pointer
// is over: left half inserts before the card, right half after it.
function dropBefore(event, element) {
    const rect = element.getBoundingClientRect();
    return event.clientX < rect.left + rect.width / 2;
}
function parseExcluded(text) {
    return String(text || "").split(/[,\n;]+/).map(part => part.trim()).filter(Boolean);
}

// The panel's own floor, used both when the DOM widget is created and when the node is
// sized: below this the deck overflows the node instead of getting smaller. One number for
// both places, so the sizing maths cannot drift away from the widget.
const PANEL_MIN_HEIGHT = 680;

const JOIN_OPTION_LABELS = {
    "auto（参数一致无损直拷，否则重编码）": "auto",
    "copy（只允许无损直拷，参数不一致报错）": "copy · lossless",
    "reencode（统一重编码）": "reencode",
};

function createSection(index, title, className) {
    const section = document.createElement("section");
    section.className = `amiao-h3-lb-section ${className}`;
    const heading = document.createElement("div");
    heading.className = "amiao-h3-lb-section-heading";
    const number = document.createElement("span");
    number.className = "amiao-h3-lb-section-index";
    number.textContent = index;
    const text = document.createElement("span");
    text.className = "amiao-h3-lb-section-title";
    text.textContent = title;
    const actions = document.createElement("div");
    actions.className = "amiao-h3-lb-section-actions";
    heading.append(number, text, actions);
    const body = document.createElement("div");
    body.className = "amiao-h3-lb-section-body";
    section.append(heading, body);
    return { section, heading, body, actions };
}

function setupLongBuilderPanel(node) {
    const projectWidget = node.widgets?.find(w => w.name === "project_name");
    const excludeWidget = node.widgets?.find(w => w.name === "exclude_clips");
    const orderWidget = node.widgets?.find(w => w.name === "clip_order");
    const kindWidget = node.widgets?.find(w => w.name === "asset_kind");
    const assetKind = () => kindWidget?.value || "dual";
    const variantWidget = node.widgets?.find(w => w.name === "variant_policy");
    const joinWidget = node.widgets?.find(w => w.name === "join_mode");
    const fpsWidget = node.widgets?.find(w => w.name === "fps");
    const outputNameWidget = node.widgets?.find(w => w.name === "output_name");
    const speedWidget = node.widgets?.find(w => w.name === "playback_speed");
    const speedCustomWidget = node.widgets?.find(w => w.name === "playback_speed_custom");

    for (const widget of [
        projectWidget, excludeWidget, orderWidget, kindWidget, variantWidget, joinWidget,
        fpsWidget, outputNameWidget, speedWidget, speedCustomWidget,
    ]) {
        if (widget?.options) widget.options.hidden = true;
    }

    const container = document.createElement("div");
    container.className = "amiao-minimax-clip-bin-container amiao-h3-lb-container";

    const library = createSection("02", "Project & cards", "amiao-h3-lb-library");
    const refreshBtn = document.createElement("button");
    refreshBtn.className = "amiao-minimax-clip-bin-refresh-btn";
    refreshBtn.textContent = "🔄 Refresh";
    const cardToolbar = document.createElement("div");
    cardToolbar.className = "amiao-h3-lb-card-toolbar";
    const cardToolLabel = document.createElement("span");
    cardToolLabel.className = "amiao-h3-lb-tool-label";
    cardToolLabel.textContent = "Card display";
    const actionsWrap = document.createElement("div");
    actionsWrap.className = "amiao-minimax-clip-bin-actions";
    const zoomOutBtn = document.createElement("button");
    zoomOutBtn.className = "amiao-minimax-clip-bin-refresh-btn";
    zoomOutBtn.textContent = "−";
    zoomOutBtn.title = "Shrink cards (100%-400%; node width unchanged)";
    const zoomLabel = document.createElement("span");
    zoomLabel.className = "amiao-minimax-clip-bin-zoom-label";
    zoomLabel.textContent = "100%";
    const zoomInBtn = document.createElement("button");
    zoomInBtn.className = "amiao-minimax-clip-bin-refresh-btn";
    zoomInBtn.textContent = "+";
    zoomInBtn.title = "Enlarge cards (100%-400%; node width unchanged)";
    const fitBtn = document.createElement("button");
    fitBtn.className = "amiao-minimax-clip-bin-refresh-btn";
    fitBtn.textContent = "⤢ Fit";
    fitBtn.title = "Show two rows of cards at the current width (scroll for the rest)";
    actionsWrap.appendChild(zoomOutBtn);
    actionsWrap.appendChild(zoomLabel);
    actionsWrap.appendChild(zoomInBtn);
    actionsWrap.appendChild(fitBtn);
    actionsWrap.appendChild(refreshBtn);
    cardToolbar.append(cardToolLabel, actionsWrap);
    library.body.appendChild(cardToolbar);

    const summary = document.createElement("div");
    summary.className = "amiao-h3-lb-summary";
    library.body.appendChild(summary);

    // The deck order is the film order, so the panel says which rule it is using and
    // keeps the way back to shot-number order next to the cards it affects.
    const orderBar = document.createElement("div");
    orderBar.className = "amiao-h3-lb-order-bar";
    const orderHint = document.createElement("span");
    orderHint.className = "amiao-h3-lb-order-hint";
    const orderReset = document.createElement("button");
    orderReset.className = "amiao-h3-lb-order-reset";
    orderReset.type = "button";
    orderReset.textContent = "↺ By shot number";
    orderReset.title = "Clear the manual order and join by shot number again";
    orderReset.hidden = true;
    orderBar.appendChild(orderHint);
    orderBar.appendChild(orderReset);
    library.body.appendChild(orderBar);

    const deck = document.createElement("div");
    deck.className = "amiao-minimax-clip-bin-deck amiao-h3-lb-deck";
    library.body.appendChild(deck);

    const settings = createSection("01", "Join & speed", "amiao-h3-lb-settings");
    const settingsGrid = document.createElement("div");
    settingsGrid.className = "amiao-h3-lb-settings-grid";
    settings.body.appendChild(settingsGrid);
    const speedNote = document.createElement("div");
    speedNote.className = "amiao-h3-lb-speed-note";
    settings.body.appendChild(speedNote);

    const preview = createSection("03", "Final clip preview", "amiao-h3-lb-preview");
    const footerText = document.createElement("span");
    footerText.className = "amiao-h3-lb-footer-text";
    footerText.textContent = "After a run the final clip location appears here; you can preview it on the node.";
    const filmToggle = document.createElement("button");
    filmToggle.className = "amiao-h3-lb-film-toggle";
    filmToggle.type = "button";
    filmToggle.disabled = true;
    filmToggle.textContent = "▶ Show final clip";
    preview.actions.appendChild(filmToggle);
    preview.body.appendChild(footerText);

    container.append(settings.section, library.section, preview.section);

    const { signal } = addPanel(node, "h3_long_builder", container, PANEL_MIN_HEIGHT);
    const projectMenu = createProjectMenu({ node, widget: projectWidget, signal, mode: "builder", assetKind });
    library.body.insertBefore(projectMenu.element, library.body.firstChild);
    const settingRecords = [];

    function updateWidget(widget, value) {
        widget.value = value;
        widget.callback?.(value);
        node.setDirtyCanvas?.(true, true);
        refreshSettings();
    }

    function addSetting(widget, labelText, kind, config = {}) {
        if (!widget) return;
        const field = document.createElement("label");
        field.className = "amiao-h3-lb-field";
        field.dataset.field = widget.name;
        const label = document.createElement("span");
        label.className = "amiao-h3-lb-field-label";
        const labelTextElement = document.createElement("span");
        labelTextElement.textContent = labelText;
        const note = document.createElement("span");
        note.className = "amiao-h3-lb-field-note";
        label.append(labelTextElement, note);
        let control;
        if (kind === "combo") {
            control = document.createElement("select");
            const configured = typeof widget.options?.values === "function"
                ? widget.options.values() : widget.options?.values;
            const values = config.values || (Array.isArray(configured) ? configured : []);
            for (const value of values) {
                const option = document.createElement("option");
                option.value = String(value);
                option.textContent = config.labels?.[value]
                    ?? widget.options?.getOptionLabel?.(value) ?? String(value);
                control.appendChild(option);
            }
        } else {
            control = document.createElement("input");
            control.type = kind === "number" ? "number" : "text";
            if (kind === "number") {
                control.min = String(config.min ?? widget.options?.min ?? "");
                control.max = String(config.max ?? widget.options?.max ?? "");
                control.step = String(config.step ?? widget.options?.step ?? "any");
            } else {
                control.placeholder = config.placeholder || "";
            }
        }
        control.className = "amiao-h3-lb-field-control";
        control.addEventListener("change", () => {
            let value = control.value;
            if (kind === "number") {
                if (config.normalize) {
                    value = config.normalize(control.value, widget.value);
                } else {
                    value = Number(control.value);
                    if (!Number.isFinite(value)) value = Number(widget.value) || config.fallback || 0;
                    const step = Number(config.step) || 0;
                    if (step > 0) value = Math.round(value / step) * step;
                    if (Number.isFinite(Number(config.min))) value = Math.max(Number(config.min), value);
                    if (Number.isFinite(Number(config.max))) value = Math.min(Number(config.max), value);
                    value = Number(value.toFixed(6));
                }
            }
            updateWidget(widget, value);
        }, { signal });
        control.addEventListener("keydown", event => {
            if (event.key === "Enter") control.blur();
        }, { signal });
        field.append(label, control);
        settingsGrid.appendChild(field);
        settingRecords.push({ field, widget, control, note, config });
    }

    function refreshSettings() {
        for (const record of settingRecords) {
            const { field, widget, control, note, config } = record;
            const enabled = config.enabled ? Boolean(config.enabled()) : true;
            control.disabled = !enabled;
            field.classList.toggle("is-disabled", !enabled);
            note.textContent = config.note?.() || "";
            if (document.activeElement !== control) control.value = String(widget.value ?? "");
        }
        const sourceSpeed = sourcePlaybackSpeed(speedWidget?.value, speedCustomWidget?.value);
        const copyConflict = sourceSpeed < 1 && String(joinWidget?.value || "").startsWith("copy");
        speedNote.textContent = speedDescription(speedWidget?.value, speedCustomWidget?.value, fpsWidget?.value)
            + (copyConflict ? " Speed cannot be restored in copy mode; use auto / reencode instead." : "");
        speedNote.classList.toggle("is-warning", copyConflict);
    }

    addSetting(kindWidget, "Card type", "combo", { values: ["dual", "single"], labels: { dual: "Dual (two-pass) cards", single: "Standard cards" } });
    addSetting(variantWidget, "Video variant", "combo");
    addSetting(joinWidget, "Join mode", "combo", { labels: JOIN_OPTION_LABELS });
    addSetting(fpsWidget, "Base frame rate", "number", {
        min: 1, max: 240, step: 0.001,
        enabled: () => !String(joinWidget?.value || "").startsWith("copy"),
        note: () => String(joinWidget?.value || "").startsWith("copy") ? "unused by copy" : "",
    });
    addSetting(outputNameWidget, "Output filename", "text", { placeholder: "Leave empty to auto-name" });
    addSetting(speedWidget, "Clip slow-motion factor", "combo", {
        values: PLAYBACK_SPEED_OPTIONS,
        labels: Object.fromEntries(PLAYBACK_SPEED_OPTIONS.map(value => [value, speedOptionLabel(value)])),
    });
    addSetting(speedCustomWidget, "Custom slow-motion factor", "number", {
        min: 0.1, max: 1, step: 0.1,
        normalize: normalizeCustomSpeed,
        enabled: () => speedWidget?.value === "custom",
        note: () => speedWidget?.value === "custom" ? "" : "custom only",
    });
    refreshSettings();
    const previewCleanups = new Set();
    const releasePreviews = () => {
        for (const cleanup of previewCleanups) cleanup();
        previewCleanups.clear();
    };
    signal.addEventListener("abort", releasePreviews, { once: true });

    // --- Card size, and the area that shows it ------------------------------------
    // The same zoom steps and the same card base as the Clip Bin picker, so a card is
    // the same size in both panels. The choice is remembered in this browser: nobody
    // wants to set it again after a page reload.
    const ZOOM_STORE_KEY = "amiaomiao.h3.clipstream.longBuilder.cardZoom";
    let cardCount = 0;
    let autoFit = true; // one fit for a node that has never been sized, then never again
    let zoomIdx = readStoredZoom();

    function readStoredZoom() {
        try {
            return stepIndex(window.localStorage.getItem(ZOOM_STORE_KEY), 0);
        } catch (e) {
            return 0;
        }
    }

    function storeZoom() {
        try {
            window.localStorage.setItem(ZOOM_STORE_KEY, String(zoomIdx));
        } catch (e) {
            // Private mode: the zoom simply is not remembered.
        }
    }

    function applyCardZoom() {
        container.style.setProperty("--card-min", cardMinFor(zoomIdx) + "px");
        container.style.setProperty("--thumb-h", thumbHeightFor(zoomIdx) + "px");
        zoomLabel.textContent = zoomPercent(zoomIdx) + "%";
        zoomOutBtn.disabled = zoomIdx <= 0;
        zoomInBtn.disabled = zoomIdx >= ZOOM_STEPS.length - 1;
        storeZoom();
    }

    // The deck is the only part of the panel that grows, so measure what the panel keeps
    // for itself and ask for the deck the current zoom needs. The width is never part of
    // this: it is the size the user gave the node, and a deck that does not fit scrolls.
    function deckGeometry() {
        const sample = deck.querySelector(".amiao-h3-lb-card");
        return {
            deckWidth: deck.clientWidth,
            deckHeight: deck.offsetHeight,
            chromeHeight: Math.max(0, container.offsetHeight - deck.offsetHeight),
            rowHeight: sample?.offsetHeight || 0,
        };
    }

    // The node has a floor of its own: the panel widget is never shorter than
    // PANEL_MIN_HEIGHT, so sizing the node below that does not shrink the deck - the deck
    // overflows the node, the next measurement still sees a tall deck, and the node drifts
    // smaller on every reload. The floor is part of the maths instead.
    function nodeChromeHeight() {
        return Math.max(0, (node.size?.[1] || 0) - (container.offsetHeight || 0));
    }

    function heightFloor() {
        const minSize = node.min_size?.[1] || 240;
        // Before the panel has been laid out there is nothing to measure; asking for
        // "node height + PANEL_MIN_HEIGHT" then would grow the node for no reason.
        if (!(container.offsetHeight > 0)) return minSize;
        return Math.max(minSize, nodeChromeHeight() + PANEL_MIN_HEIGHT);
    }

    function applyHeight(height) {
        const wanted = Math.max(heightFloor(), Math.round(Number(height)) || 0);
        if (Math.abs(wanted - node.size[1]) > 2) {
            node.setSize([node.size[0], wanted]);
        }
    }

    // The fit button: the width stays as it is, the deck becomes tall enough for the rows
    // this width produces at the current card size.
    function fitPanel() {
        const before = deckGeometry();
        const wanted = planFitHeight({
            count: cardCount,
            deckWidth: before.deckWidth,
            zoomIdx,
            rowHeight: before.rowHeight,
            chromeHeight: before.chromeHeight,
            padV: DECK_PAD_V,
            viewHeight: Math.floor(window.innerHeight * 0.9),
        });
        if (wanted <= 0) return;
        sizeDeckTo(wanted);
    }

    // + and -: the same rows, bigger or smaller cards. The row count is read before the
    // CSS changes and the new card height after, so the deck grows by exactly the
    // difference in row height - which is what zooming should feel like.
    function zoomFit(before) {
        if (!before.rowHeight) return;
        const after = deckGeometry();
        if (!after.rowHeight) return;
        const wanted = planZoomHeight({
            deckHeight: before.deckHeight,
            rowHeightBefore: before.rowHeight,
            rowHeightAfter: after.rowHeight,
            chromeHeight: after.chromeHeight,
            padV: DECK_PAD_V,
            viewHeight: Math.floor(window.innerHeight * 0.9),
        });
        if (wanted <= 0) return;
        sizeDeckTo(wanted);
    }

    // Ask for a deck this tall, then look at what the layout actually gave us. litegraph
    // splits the node's free space between every growable widget, so with the film preview
    // on the node the deck only gets half of what is asked for and each pass closes half of
    // what is left - a few passes, and it stops as soon as it is within 8px. A deck that did
    // not move at all means the node is sitting on its floor: stop instead of pushing.
    function sizeDeckTo(wantedDeck, rounds = 4) {
        const before = deckGeometry();
        applyHeight(node.size[1] + (wantedDeck - before.deckHeight));
        if (rounds <= 0) return;
        requestAnimationFrame(() => {
            if (signal.aborted) return;
            const now = deckGeometry();
            if (Math.abs(wantedDeck - now.deckHeight) <= 8) return;
            if (Math.abs(now.deckHeight - before.deckHeight) <= 2) return;
            sizeDeckTo(wantedDeck, rounds - 1);
        });
    }

    // The cards have to be laid out before their height means anything.
    function scheduleFit(work) {
        const run = work || fitPanel;
        requestAnimationFrame(() => {
            if (!signal.aborted) run();
        });
    }

    // A node that has never been sized gets one fit, so it does not open as a small box
    // with two cards in it. After that the panel never touches the height on its own:
    // pressing refresh must not move a node the user just placed.
    function fitOnce() {
        if (!autoFit) return;
        autoFit = false;
        scheduleFit();
    }

    // --- The finished film, and putting it away ----------------------------------
    // The film is the tallest thing on the node, and it is in the way while the cards are
    // being arranged. So the panel can put ComfyUI's preview away and give the room back.
    // The choice is remembered in this browser, like the card size.
    const FILM_STORE_KEY = "amiaomiao.h3.clipstream.longBuilder.filmPreview";
    let filmHidden = readStoredFilmHidden();
    let filmHeight = 0; // what the preview took, so collapsing gives the same room back
    let heightWithFilm = 0; // the node height the preview fitted into, for expanding back

    function readStoredFilmHidden() {
        try {
            return window.localStorage.getItem(FILM_STORE_KEY) === "hidden";
        } catch (e) {
            return false;
        }
    }

    function storeFilmHidden() {
        try {
            window.localStorage.setItem(FILM_STORE_KEY, filmHidden ? "hidden" : "shown");
        } catch (e) {
            // Private mode: the choice simply is not remembered.
        }
    }

    // The preview widget is ComfyUI's own, and only exists once there is an output.
    function filmWidget() {
        return (node.widgets || []).find(widget => widget.type === "video") || null;
    }

    function filmHeightOf(widget) {
        const height = widget?.computedHeight || widget?.element?.offsetHeight || 0;
        return Math.max(0, Math.round(Number(height)) || 0);
    }

    function updateFilmToggle() {
        const has = Boolean(filmWidget());
        filmToggle.disabled = !has;
        filmToggle.textContent = filmHidden ? "▶ Show final clip" : "▼ Hide final clip";
        filmToggle.title = !has
            ? "After a run you can show/hide the final clip preview here"
            : (filmHidden ? "Show the joined video preview" : "Hide the video preview to make the node smaller");
    }

    function setFilmShown(shown, options) {
        const resize = (options || {}).resize !== false;
        const widget = filmWidget();
        filmHidden = !shown;
        storeFilmHidden();
        if (widget) {
            widget.hidden = !shown;
            if (widget.element) widget.element.style.display = shown ? "" : "none";
        }
        updateFilmToggle();
        node.setDirtyCanvas?.(true, true);
        // Remember where the preview fitted, even when this call must not resize anything
        // (a page reload re-applies the saved choice): expanding goes back to this height.
        if (!shown) heightWithFilm = node.size[1];
        if (!widget || !resize) return;
        if (shown) {
            // Go back to the exact height the preview fitted into. Never add: litegraph
            // splits the node's free space between every growable widget (distributeSpace,
            // called from LGraphNode._arrangeWidgets), so the preview takes its share of the
            // room by itself - adding its height on top is what made the node longer on
            // every expand, and the share grows with the node, so it never settled.
            // Never shrink on expand either: if the node was made bigger while the preview
            // was away, that choice stays - restoring is a floor, not an override.
            if (heightWithFilm) applyHeight(Math.max(heightWithFilm, node.size[1]));
        } else {
            filmHeight = filmHeightOf(widget) || filmHeight;
            if (filmHeight) applyHeight(node.size[1] - filmHeight);
        }
    }

    // Called when ComfyUI adds the preview widget: re-apply the user's choice to the new
    // widget, without touching the node size.
    node._h3FilmShown = () => setFilmShown(!filmHidden, { resize: false });
    if (filmHidden) node._h3FilmShown();

    filmToggle.onclick = (e) => {
        e.stopPropagation();
        setFilmShown(filmHidden);
    };

    const currentProject = () => (projectWidget?.value || "Default_Project");
    const excluded = () => new Set(parseExcluded(excludeWidget?.value));
    const orderText = () => String(orderWidget?.value || "");

    function pruneReferences(cards) {
        for (const widget of [excludeWidget, orderWidget]) {
            if (!widget) continue;
            const original = String(widget.value || "");
            const cleaned = pruneMissingExclusions(original, cards);
            if (cleaned === original) continue;
            widget.value = cleaned;
            widget.callback?.(cleaned);
            node.setDirtyCanvas?.(true, true);
        }
    }

    function setExcluded(clipId, off) {
        const list = parseExcluded(excludeWidget?.value);
        const at = list.indexOf(clipId);
        if (off && at < 0) list.push(clipId);
        if (!off && at >= 0) list.splice(at, 1);
        if (!excludeWidget) return;
        excludeWidget.value = list.join(",");
        excludeWidget.callback?.(excludeWidget.value);
        node.setDirtyCanvas?.(true, true);
    }

    // One click puts every switched-off card back. The order widget is left alone, so a
    // hand-dragged film keeps its shape and only the exclusions disappear.
    function restoreAll() {
        if (!excludeWidget) return;
        excludeWidget.value = "";
        excludeWidget.callback?.("");
        node.setDirtyCanvas?.(true, true);
        loadCards();
    }

    // The whole point of the drag: the card order becomes the node input.
    function setOrder(ids) {
        if (!orderWidget) return;
        orderWidget.value = ids.join(",");
        orderWidget.callback?.(orderWidget.value);
        node.setDirtyCanvas?.(true, true);
    }

    let lastDescription = null;
    function describe(joined, cards, offSet) {
        lastDescription = { joined, cards, offSet };
        const names = joined.map(card => card.shot_tag || card.clip_id);
        const shown = names.length <= 8 ? names.join(" → ") : names.slice(0, 8).join(" → ") + " …";
        const lines = [];
        // The durations are measured, so the total is the real length of the film.
        const timed = joined.length > 0
            && joined.every(card => Number(card.video_duration_seconds) > 0);
        const total = joined.reduce((sum, card) => sum + Number(card.video_duration_seconds || 0), 0);
        const sourceSpeed = sourcePlaybackSpeed(speedWidget?.value, speedCustomWidget?.value);
        const restoredTotal = restoredDuration(total, speedWidget?.value, speedCustomWidget?.value);
        const durationText = timed
            ? sourceSpeed < 1
                ? ` · slow-mo ${total.toFixed(1)} s → final ${restoredTotal.toFixed(1)} s`
                : ` · about ${total.toFixed(1)} s`
            : "";
        lines.push(joined.length
            ? `Will join ${joined.length} clips${durationText}: ${shown}`
            : "No clips to join: all cards are excluded, or none has an archived video");
        const usable = cards.filter(card => card.has_video);
        const offCount = usable.length - joined.length;
        const noVideo = cards.filter(card => !card.has_video);
        if (noVideo.length) {
            lines.push(`⚠ ${noVideo.length} clips have no archived video and will be skipped: ${noVideo.map(card => card.shot_tag || card.clip_id).slice(0, 6).join(", ")}`);
        }
        const numbers = usable.map(card => shotNumber(card.shot_tag)).filter(n => n !== null);
        if (numbers.length > 1) {
            const present = new Set(numbers);
            const holes = [];
            for (let n = Math.min(...numbers); n <= Math.max(...numbers); n++) {
                if (!present.has(n)) holes.push("Shot " + n);
            }
            if (holes.length) lines.push("⚠ The library has no card for " + holes.join(", ") + "");
        }
        summary.innerHTML = lines.map(line => `<div>${line}</div>`).join("");
        // Saying "you can add them back" is not a way to do it: the row carries the button.
        if (offCount) {
            const row = document.createElement("div");
            row.className = "amiao-h3-lb-restore-row";
            const note = document.createElement("span");
            note.textContent = `${offCount} clips excluded; shown at the end of the card wall`;
            row.appendChild(note);
            const restore = document.createElement("button");
            restore.type = "button";
            restore.className = "amiao-h3-lb-restore-all";
            restore.textContent = "↺ Restore all";
            restore.title = "Clear the exclusion list; every card with an archived video goes back into the final clip";
            restore.onclick = (e) => {
                e.stopPropagation();
                restoreAll();
            };
            row.appendChild(restore);
            summary.appendChild(row);
        }
    }

    function showOrderMode(isManual) {
        orderHint.textContent = isManual
            ? "Order: manual (drag cards to keep adjusting)"
            : "Order: by shot number (drag a card elsewhere to sort manually)";
        orderHint.classList.toggle("amiao-h3-lb-order-manual", isManual);
        orderReset.hidden = !isManual;
    }
    let stateProject = JSON.stringify([currentProject(), assetKind()]);
    let requestId = 0;
    async function loadCards() {
        const projectNow = JSON.stringify([currentProject(), assetKind()]);
        const state = projectCardState(stateProject, projectNow, orderWidget?.value, excludeWidget?.value);
        if (stateProject !== projectNow) {
            stateProject = projectNow;
            if (orderWidget) orderWidget.value = state.order;
            if (excludeWidget) excludeWidget.value = state.exclusions;
            node.setDirtyCanvas?.(true, true);
        }
        refreshSettings();
        const currentRequest = ++requestId;
        await projectMenu.refresh();
        if (signal.aborted || currentRequest !== requestId) return;
        const project = currentProject();
        const kind = assetKind();
        // Ask for the variant this node would join, so the numbers on a card are the
        // numbers that end up in the film. probe=1 is what makes the backend measure
        // the file; the Pickers send neither parameter and pay no ffprobe cost.
        const policy = encodeURIComponent(variantWidget?.value || "");
        const listUrl = "/amiaomiao_h3/clip_bin/list?project=" + encodeURIComponent(project)
            + "&variant_policy=" + policy + "&probe=1&asset_kind=" + kind;
        try {
            const res = await api.fetchApi(listUrl, { cache: "no-store" });
            if (signal.aborted || currentRequest !== requestId) return;
            releasePreviews();
            deck.innerHTML = "";
            if (!res.ok) {
                summary.innerHTML = "<div>Not connected to the backend; refresh the ComfyUI page and try again.</div>";
                return;
            }
            const data = await res.json();
            if (signal.aborted || currentRequest !== requestId || project !== currentProject() || kind !== assetKind()) return;
            const cards = data.clips || [];
            pruneReferences(cards);
            cardCount = cards.length;
            const offSet = excluded();
            const ordered = resolveDeckOrder(cards, orderText(), offSet);
            const joinIds = ordered.joinIds;
            // deck is already in film order: the joining cards first, the rest after.
            const joinedCards = ordered.deck.filter(c => joinIds.includes(String(c.clip_id)));
            describe(joinedCards, cards, offSet);
            showOrderMode(orderText().trim() !== "");

            if (!cards.length) {
                const empty = document.createElement("div");
                empty.className = "amiao-h3-lb-empty";
                empty.textContent = "This project has no cards yet. Generate and archive a few videos with the Saver first.";
                deck.appendChild(empty);
                return;
            }

            // One drag at a time. The card itself is not clickable any more, so a drop can
            // never double as a switch; only the button on the card changes the film.
            let dragId = null;
            const clearMarkers = () => {
                for (const el of deck.querySelectorAll(".amiao-h3-lb-drop-before, .amiao-h3-lb-drop-after")) {
                    el.classList.remove("amiao-h3-lb-drop-before", "amiao-h3-lb-drop-after");
                }
            };
            const commitOrder = next => {
                clearMarkers();
                setOrder(next);
                loadCards();
            };
            deck.addEventListener("dragover", event => {
                if (dragId) event.preventDefault();
            });
            deck.addEventListener("drop", event => {
                // Empty space past the last card: move it to the end of the film.
                if (!dragId) return;
                event.preventDefault();
                commitOrder(joinIds.filter(id => id !== dragId).concat([dragId]));
            });
            ordered.deck.forEach(card => {
                const off = offSet.has(card.clip_id);
                const joinable = Boolean(card.has_video) && !off;
                const item = document.createElement("div");
                item.className = "amiao-minimax-clip-card amiao-h3-lb-card";
                if (off) item.classList.add("amiao-h3-lb-off");
                if (!card.has_video) item.classList.add("amiao-h3-lb-no-video");

                const thumbWrap = document.createElement("div");
                thumbWrap.className = "amiao-minimax-clip-thumb-wrap";
                const placeholder = '<div class="amiao-minimax-clip-thumb-placeholder">🎬</div>';
                if (card.thumbnail_url) {
                    const img = document.createElement("img");
                    img.className = "amiao-minimax-clip-thumb";
                    img.src = card.thumbnail_url;
                    img.loading = "lazy";
                    img.onerror = () => { thumbWrap.innerHTML = placeholder; };
                    thumbWrap.appendChild(img);
                } else {
                    thumbWrap.innerHTML = placeholder;
                }

                if (!card.has_video) {
                    const badge = document.createElement("div");
                    badge.className = "amiao-minimax-clip-video-badge amiao-h3-lb-badge-off";
                    badge.textContent = "No archived video";
                    thumbWrap.appendChild(badge);
                } else if (off) {
                    const badge = document.createElement("div");
                    badge.className = "amiao-minimax-clip-active-badge amiao-h3-lb-badge-off";
                    badge.textContent = "Excluded";
                    thumbWrap.appendChild(badge);
                } else {
                    // Where this segment sits in the film, so a dragged deck can be read.
                    const place = document.createElement("div");
                    const position = joinIds.indexOf(String(card.clip_id));
                    place.className = "amiao-minimax-clip-active-badge amiao-h3-lb-place";
                    place.textContent = "#" + (position + 1);
                    place.title = "Position in the final clip";
                    thumbWrap.appendChild(place);
                }

                if (card.has_video && card.video_url) {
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
                    item.addEventListener("mouseenter", () => {
                        if (signal.aborted) return;
                        stopHover();
                        hoverTimer = setTimeout(() => {
                            if (signal.aborted || !item.isConnected || hoverVideo) return;
                            hoverVideo = document.createElement("video");
                            hoverVideo.className = "amiao-minimax-clip-hover-video";
                            hoverVideo.src = card.video_url;
                            hoverVideo.muted = true;
                            hoverVideo.loop = true;
                            hoverVideo.playsInline = true;
                            thumbWrap.appendChild(hoverVideo);
                            hoverVideo.play().catch(() => {});
                            hoverVideo.style.opacity = "1";
                        }, 220);
                    });
                    item.addEventListener("mouseleave", stopHover);
                }
                item.appendChild(thumbWrap);

                const body = document.createElement("div");
                body.className = "amiao-minimax-clip-body";
                const shotName = document.createElement("div");
                shotName.className = "amiao-minimax-clip-shot-name";
                shotName.textContent = card.shot_tag || "Shot";
                shotName.title = (card.shot_tag || "") + " (" + card.clip_id + ")";
                body.appendChild(shotName);
                const metrics = document.createElement("div");
                metrics.className = "amiao-minimax-clip-metrics";
                metrics.textContent = videoSpec(card);
                metrics.title = card.has_video
                    ? (card.video_file || "") + " · " + (card.video_frames || "?") + " frames · "
                        + (card.video_fps || "?") + " fps (measured from the archived video)"
                    : "No archived video; resolution and duration are unavailable";
                body.appendChild(metrics);
                // The switch is a labelled button on the card, not a click anywhere on it.
                // Aiming at the metrics line used to take a segment out of the film, and a
                // drag could land as a click; a button also gives the hit area real size,
                // which matters on a 9:16 card.
                if (card.has_video) {
                    const toggle = document.createElement("button");
                    toggle.type = "button";
                    toggle.className = "amiao-h3-lb-join-toggle" + (off ? " amiao-h3-lb-join-off" : "");
                    toggle.textContent = off ? "↺ Add to final" : "⊘ Remove from final";
                    toggle.title = off
                        ? "Join again: returns to its place in a manual order, otherwise goes to the end of the final clip"
                        : "Leave this clip out of the final clip: the card moves to the end of the card wall and can be added back any time";
                    toggle.onclick = (e) => {
                        e.stopPropagation();
                        setExcluded(card.clip_id, !off);
                        loadCards();
                    };
                    body.appendChild(toggle);
                }
                item.appendChild(body);
                if (joinable) {
                    item.draggable = true;
                    item.addEventListener("dragstart", event => {
                        dragId = String(card.clip_id);
                        item.classList.add("amiao-h3-lb-dragging");
                        if (event.dataTransfer) {
                            event.dataTransfer.effectAllowed = "move";
                            try {
                                event.dataTransfer.setData("text/plain", dragId);
                            } catch (e) {
                                // Some browsers refuse to build the drag payload here.
                            }
                        }
                    });
                    item.addEventListener("dragend", () => {
                        dragId = null;
                        item.classList.remove("amiao-h3-lb-dragging");
                        clearMarkers();
                    });
                    item.addEventListener("dragover", event => {
                        if (!dragId || dragId === String(card.clip_id)) return;
                        event.preventDefault();
                        if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
                        clearMarkers();
                        const before = dropBefore(event, item);
                        item.classList.add(before ? "amiao-h3-lb-drop-before" : "amiao-h3-lb-drop-after");
                    });
                    item.addEventListener("drop", event => {
                        if (!dragId || dragId === String(card.clip_id)) return;
                        event.preventDefault();
                        event.stopPropagation();
                        const next = moveCard(joinIds, dragId, String(card.clip_id),
                            dropBefore(event, item));
                        commitOrder(next);
                    });
                }

                deck.appendChild(item);
            });
            fitOnce();
        } catch (e) {
            console.warn("[Long Builder] Error loading clips:", e);
        }
    }

    refreshBtn.onclick = (e) => {
        e.stopPropagation();
        loadCards();
    };
    zoomInBtn.onclick = (e) => {
        e.stopPropagation();
        if (zoomIdx >= ZOOM_STEPS.length - 1) return;
        const before = deckGeometry();
        zoomIdx = stepIndex(zoomIdx, 1);
        applyCardZoom();
        scheduleFit(() => zoomFit(before));
    };
    zoomOutBtn.onclick = (e) => {
        e.stopPropagation();
        if (zoomIdx <= 0) return;
        const before = deckGeometry();
        zoomIdx = stepIndex(zoomIdx, -1);
        applyCardZoom();
        scheduleFit(() => zoomFit(before));
    };
    fitBtn.onclick = (e) => {
        e.stopPropagation();
        scheduleFit();
    };
    orderReset.onclick = (e) => {
        e.stopPropagation();
        if (orderWidget) {
            orderWidget.value = "";
            orderWidget.callback?.("");
            node.setDirtyCanvas?.(true, true);
        }
        loadCards();
    };

    for (const widget of [projectWidget, variantWidget, kindWidget]) {
        if (!widget) continue;
        const original = widget.callback;
        // The variant policy decides which file a card reports, so the numbers on the
        // cards have to be re-read when it changes.
        widget.callback = function (v) {
            const r = original ? original.apply(this, arguments) : undefined;
            loadCards();
            return r;
        };
    }

    for (const widget of [joinWidget, fpsWidget, outputNameWidget]) {
        if (!widget) continue;
        const original = widget.callback;
        widget.callback = function (v) {
            const r = original ? original.apply(this, arguments) : undefined;
            refreshSettings();
            return r;
        };
    }

    for (const widget of [speedWidget, speedCustomWidget]) {
        if (!widget) continue;
        const original = widget.callback;
        widget.callback = function (v) {
            const r = original ? original.apply(this, arguments) : undefined;
            refreshSettings();
            if (lastDescription) {
                describe(lastDescription.joined, lastDescription.cards, lastDescription.offSet);
            }
            return r;
        };
    }

    const onChanged = event => {
        if (event.detail?.project === currentProject()) loadCards();
    };
    api.addEventListener("amiaomiao_h3/clip_bin/changed", onChanged);

    node._h3LongRefresh = loadCards;
    node._h3LongResult = message => {
        const first = message?.output?.images?.[0];
        if (!first) return;
        const where = first.subfolder ? `${first.subfolder}/${first.filename}` : first.filename;
        footerText.textContent = `Last output: ${where}`;
        // The preview widget appears a moment after the run finishes; the switch follows it.
        requestAnimationFrame(() => {
            if (!signal.aborted) updateFilmToggle();
        });
    };
    signal.addEventListener("abort", () => {
        api.removeEventListener("amiaomiao_h3/clip_bin/changed", onChanged);
        delete node._h3LongRefresh;
        delete node._h3LongResult;
        delete node._h3FilmShown;
    }, { once: true });
    applyCardZoom();
    updateFilmToggle();
    loadCards();
}
