import { clone, uid, defaultDocument, parseDocument, addShot, removeShot, moveShot, shotLabels,
    mergeAssets, selectorsFromGraph, directSlot, autoDefineAssets, applyAssetPurpose, ASSET_PURPOSES, mcCandidates, runsFromText, textFromRuns, createHistory, FIELDS } from "./state.js";
import { VISUAL, AUDIO, TASKS, PURPOSES, LANGUAGES, DELIVERY, HELP } from "./catalog.js";

const el = (tag, className, text) => {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text != null) element.textContent = text;
    return element;
};
function button(label, icon, action, title = label) {
    const control = el("button", "h3p-button");
    control.type = "button"; control.title = title; control.setAttribute("aria-label", title);
    if (!label) { control.dataset.tooltip = title; control.removeAttribute("title"); }
    if (icon) { const glyph = el("i", `pi pi-${icon}`); glyph.setAttribute("aria-hidden", "true"); control.append(glyph); }
    if (label) control.append(document.createTextNode(label));
    control.addEventListener("click", action);
    return control;
}
function select(options, value, change, label) {
    const control = el("select", "h3p-select");
    control.setAttribute("aria-label", label);
    for (const item of options) {
        const [id, name] = Array.isArray(item) ? item : [item.value, item.label];
        const option = el("option", "", name); option.value = id; control.append(option);
    }
    if (![...control.options].some(o => o.value === String(value ?? "")) && value) {
        const missing = el("option", "", "Invalid · " + value); missing.value = value; control.append(missing);
    }
    control.value = value ?? "";
    control.addEventListener("change", () => change(control.value));
    return control;
}
function field(parent, name, control, path) {
    const wrapper = el("label", "h3p-field");
    wrapper.append(el("span", "h3p-label", name), control);
    if (path) wrapper.dataset.path = path;
    parent.append(wrapper); return wrapper;
}
function input(value, change, name, type = "text") {
    const control = el("input", "h3p-input");
    control.type = type; control.value = value ?? ""; control.setAttribute("aria-label", name);
    if (type === "number") { control.step = "0.001"; control.min = "0"; }
    control.addEventListener("input", () => change(type === "number" ? (
        control.value === "" ? null : Number(control.value)) : control.value));
    return control;
}
function checkbox(name, value, change) {
    const label = el("label", "h3p-check"), control = el("input");
    control.type = "checkbox"; control.checked = !!value;
    control.addEventListener("change", () => change(control.checked));
    label.append(control, document.createTextNode(name)); return label;
}
const plainText = node => {
    if (node.nodeType === Node.TEXT_NODE) return node.textContent;
    if (node.nodeName === "BR") return "\n";
    const content = [...node.childNodes].map(plainText).join("");
    return node.nodeName === "DIV" || node.nodeName === "P" ? content + "\n" : content;
};
const flatten = (parent, output = []) => {
    for (const child of parent.childNodes) {
        if (child.nodeType === Node.ELEMENT_NODE && child.dataset.h3Run) {
            const run = clone(child.h3Run);
            const text = child.querySelector("[data-run-text]");
            if (text) run.text = plainText(text).replace(/\n$/, "");
            output.push(run);
        } else if (child.nodeType === Node.TEXT_NODE) {
            output.push({ kind: "text", text: child.textContent });
        } else if (child.nodeName === "BR") output.push({ kind: "text", text: "\n" });
        else {
            flatten(child, output);
            if (["DIV", "P"].includes(child.nodeName)) output.push({ kind: "text", text: "\n" });
        }
    }
    return output;
};

export class ComposerPanel {
    constructor({ node, api, graph, value, onChange }) {
        this.node = node; this.api = api; this.graph = graph; this.onChange = onChange;
        this.root = el("div", "h3p-root");
        this.root.setAttribute("aria-label", "H3 Prompt Composer");
        this.lifetime = new AbortController(); this.version = 0; this.disposed = false;
        for (const name of ["pointerdown", "mousedown", "click", "dblclick", "wheel", "keydown"]) {
            this.root.addEventListener(name, event => event.stopPropagation());
        }
        this.root.addEventListener("keydown", event => {
            if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "z" && !event.isComposing) {
                event.preventDefault(); event.shiftKey ? this.redo() : this.undo();
            }
        });
        const hintTarget = event => event.target.closest?.("button[data-tooltip]");
        this.root.addEventListener("pointerover", event => {
            const target = hintTarget(event); if (target) this.showHint(target);
        });
        this.root.addEventListener("pointerout", event => {
            if (this.hintControl && !this.hintControl.contains(event.relatedTarget)) this.hideHint();
        });
        this.root.addEventListener("focusin", event => {
            const target = hintTarget(event); if (target) this.showHint(target);
        });
        for (const name of ["focusout", "pointerdown", "keydown", "scroll"]) {
            this.root.addEventListener(name, () => this.hideHint(), true);
        }
        this.load(value || JSON.stringify(defaultDocument()));
    }
    showHint(control) {
        if (this.hintControl === control) return;
        this.hideHint(); this.hintControl = control;
        this.hintTimer = setTimeout(() => {
            if (!control.isConnected || this.disposed || !control.dataset.tooltip) return;
            const hint = el("div", "h3p-tooltip", control.dataset.tooltip);
            hint.id = uid("h3-hint"); hint.setAttribute("role", "tooltip");
            document.body.append(hint); this.hint = hint;
            control.setAttribute("aria-describedby", hint.id);
            const anchor = control.getBoundingClientRect(), bounds = hint.getBoundingClientRect();
            hint.style.left = Math.max(8, Math.min(anchor.left + (anchor.width - bounds.width) / 2,
                window.innerWidth - bounds.width - 8)) + "px";
            hint.style.top = (anchor.top > bounds.height + 12 ? anchor.top - bounds.height - 6 : anchor.bottom + 6) + "px";
        }, 350);
    }
    hideHint() {
        clearTimeout(this.hintTimer);
        this.hintControl?.removeAttribute("aria-describedby");
        this.hintControl = null; this.hint?.remove(); this.hint = null;
    }
    reveal(element) {
        element.getAnimations().forEach(animation => animation.cancel());
        if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
        element.animate([
            { opacity: 0.65, clipPath: "inset(0 0 8px 0)", transform: "translateY(-3px)" },
            { opacity: 1, clipPath: "inset(0)", transform: "translateY(0)" },
        ], { duration: 180, easing: "cubic-bezier(0.16, 1, 0.3, 1)" });
    }
    load(raw) {
        try {
            this.doc = parseDocument(raw); this.history = createHistory(this.doc);
            this.lastCompiled = null; this.version++; this.render(); this.scheduleCompile();
        } catch (error) {
            this.root.replaceChildren(el("p", "h3p-error", "Failed to read the draft; the original text is kept: " + error.message));
        }
    }
    commit(key) {
        this.version++; this.history.record(this.doc, key);
        this.onChange(JSON.stringify(this.doc)); this.refreshLabels(); this.scheduleCompile();
    }
    structural(action) { action(); this.commit(); this.render(); }
    undo() { const doc = this.history.undo(this.doc); if (doc) { this.doc = doc; this.persistHistory(); } }
    redo() { const doc = this.history.redo(this.doc); if (doc) { this.doc = doc; this.persistHistory(); } }
    persistHistory() {
        this.version++; this.onChange(JSON.stringify(this.doc)); this.render(); this.scheduleCompile();
    }
    scheduleCompile() {
        clearTimeout(this.compileTimer);
        this.setStatus("Composing…");
        this.compileTimer = setTimeout(() => this.compileNow(), 300);
    }
    setStatus(text, error = false) {
        if (this.status) { this.status.textContent = text; this.status.classList.toggle("h3p-error", error); }
    }
    async post(path, body) {
        const response = await this.api.fetchApi("/amiaomiao_h3/prompt/" + path, {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body), signal: this.lifetime.signal,
        });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || `Request failed ${response.status}`);
        return result;
    }
    async compileNow() {
        clearTimeout(this.compileTimer);
        const version = this.version;
        try {
            const result = await this.post("compile", { document: this.doc });
            if (version !== this.version || this.disposed) return null;
            this.lastCompiled = result; this.compiledVersion = version; this.renderResults();
            return result;
        } catch (error) {
            if (!this.disposed && version === this.version) this.setStatus(error.message, true);
            return null;
        }
    }
    section(title, key, parent, open = true) {
        const section = el("section", "h3p-section"), heading = el("div", "h3p-section-heading");
        section.dataset.sectionKey = key;
        heading.append(el("h3", "", title));
        const help = HELP[key];
        const body = el("div", "h3p-section-body");
        let details;
        if (help) {
            details = el("details", "h3p-help");
            details.open = this.helpOpen?.get(key) ?? false;
            details.id = `h3p-help-${this.node.id}-${key}`;
            const summary = el("summary", "", "Help");
            summary.hidden = true;
            details.append(summary);
            const toggle = button("Help", "info-circle", () => {
                details.open = !details.open;
                this.helpOpen ??= new Map();
                this.helpOpen.set(key, details.open);
                update();
            });
            toggle.classList.add("h3p-help-toggle");
            toggle.setAttribute("aria-controls", details.id);
            const update = () => {
                toggle.setAttribute("aria-expanded", String(details.open));
                toggle.classList.toggle("h3p-active", details.open);
            };
            update();
            for (const [index, text] of help.entries()) {
                const row = el("div", index === 2 ? "h3p-guidance-caution" : "h3p-help-row");
                row.append(el("strong", "", ["Rules", "Example", "Important"][index]), el("p", "", text));
                details.append(row);
            }
            heading.append(toggle);
        }
        section.append(heading);
        if (details) section.append(details);
        section.append(body); parent.append(section);
        if (!open) body.hidden = true;
        return { section, heading, body };
    }
    optionField(parent, name, options, value, change) {
        const wrapper = el("div", "h3p-option-field");
        const description = el("div", "h3p-option-description");
        const details = el("details", "h3p-option-help");
        details.append(el("summary", "", "Details"));
        const full = el("p"); details.append(full);
        const update = current => {
            const item = options.find(o => o.value === current);
            description.textContent = item?.short || ""; full.textContent = item?.detail || "";
        };
        field(wrapper, name, select(options, value, selected => { update(selected); change(selected); }, name));
        update(value); wrapper.append(description, details); parent.append(wrapper);
        return wrapper;
    }
    shortText(parent, name, value, change, path) {
        return field(parent, name, input(value, v => { change(v); this.commit(path || name); }, name), path);
    }
    seconds(parent, name, milliseconds, change, path, disabled = false) {
        const control = input(milliseconds == null ? null : milliseconds / 1000,
            seconds => { change(seconds == null ? null : Math.round(seconds * 1000)); this.commit(path || name); }, name, "number");
        control.disabled = disabled; control.placeholder = "To fill in";
        return field(parent, name, control, path);
    }
    textEditor(parent, label, value, change, path) {
        const wrapper = el("div", "h3p-field"); wrapper.dataset.path = path || label;
        wrapper.append(el("span", "h3p-label", label));
        this.richEditor(wrapper, runsFromText(value || ""), runs => change(textFromRuns(runs)), path || label, false);
        parent.append(wrapper); return wrapper;
    }
    speakers() {
        return [["", "Select speaker"], ...this.doc.definitions.filter(d => d.kind === "Subject").map(d => [d.id, d.name || "Unnamed object"]),
            ["narrator", "Standalone narrator"]];
    }
    runElement(run, editor, save) {
        if (run.kind === "text") return document.createTextNode(run.text);
        const chip = el("span", "h3p-inline"); chip.contentEditable = "false";
        chip.dataset.h3Run = "true"; chip.h3Run = clone(run);
        if (run.kind === "ref") {
            chip.classList.add("h3p-reference"); chip.dataset.refTarget = run.target || "ref"; chip.dataset.refId = run.id;
            this.fillReference(chip);
            chip.addEventListener("click", () => {
                const asset = this.doc.assets.find(a => a.id === run.id);
                if (asset) this.previewAsset(asset);
            });
            return chip;
        }
        if (run.kind === "event") {
            chip.classList.add("h3p-event");
            const time = input(run.start_ms == null ? null : run.start_ms / 1000, seconds => {
                chip.h3Run.start_ms = seconds == null ? null : Math.round(seconds * 1000); save();
            }, "Time point within shot (s)", "number");
            time.title = "Time within this clip (s); does not snap to frames"; chip.append(time, document.createTextNode("s "));
        } else if (run.kind === "dialogue") {
            chip.classList.add("h3p-dialogue");
            const row = el("span", "h3p-inline-controls");
            const badge = el("span", "h3p-speaker-badge", "S?");
            badge.dataset.speakerId = run.speaker || ""; row.append(badge);
            row.append(select(this.speakers(), run.speaker, value => {
                chip.h3Run.speaker = value; badge.dataset.speakerId = value;
                narrator.hidden = value !== "narrator"; save();
            }, "Speaker"));
            row.append(select(LANGUAGES, run.language, value => {
                chip.h3Run.language = value; this.lastLanguage = value; save();
            }, "Line language"));
            const settings = el("details", "h3p-dialogue-settings"), toggle = el("summary", "", "Voice settings");
            const settingsBody = el("span", "h3p-dialogue-options"); settings.append(toggle, settingsBody);
            const time = input(run.start_ms == null ? null : run.start_ms / 1000, seconds => {
                chip.h3Run.start_ms = seconds == null ? null : Math.round(seconds * 1000); save();
            }, "Speech start time (s)", "number");
            field(settingsBody, "Start time in this clip (s)", time);
            field(settingsBody, "Delivery", select(DELIVERY, run.delivery || "says", v => { chip.h3Run.delivery = v; save(); }, "Delivery"));
            field(settingsBody, "Tone", input(run.mood, v => { chip.h3Run.mood = v; save(); }, "Tone"));
            field(settingsBody, "Emphasis", input(run.emphasis, v => { chip.h3Run.emphasis = v; save(); }, "Emphasis"));
            const narrator = field(settingsBody, "Narrator voice description", input(run.voice_description, v => {
                chip.h3Run.voice_description = v; save();
            }, "Narrator voice description"));
            narrator.hidden = run.speaker !== "narrator"; row.append(settings); chip.append(row);
        }
        const content = el("span", "h3p-inline-text", run.text || "");
        content.contentEditable = "true"; content.dataset.runText = "true";
        content.setAttribute("role", "textbox");
        content.setAttribute("aria-label", run.kind === "dialogue" ? "Inline line" : "Time point content");
        content.addEventListener("keydown", event => {
            if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
                event.preventDefault(); event.stopPropagation();
                const tail = document.createTextNode(" "); chip.after(tail);
                const range = document.createRange(); range.setStart(tail, 1); range.collapse(true);
                const selection = window.getSelection(); selection.removeAllRanges(); selection.addRange(range);
                editor.focus(); save();
            }
        });
        chip.append(content); return chip;
    }
    fillReference(chip) {
        const identity = chip.dataset.refId, isDefinition = chip.dataset.refTarget === "def";
        const item = (isDefinition ? this.doc.definitions : this.doc.assets).find(a => a.id === identity);
        chip.replaceChildren();
        if (item?.thumbnail_url) {
            const image = el("img"); image.src = item.thumbnail_url; image.alt = ""; image.loading = "lazy"; chip.append(image);
        }
        chip.append(document.createTextNode("@" + (item?.alias || item?.label || item?.name || "Invalid reference")));
        chip.classList.toggle("h3p-invalid", !item || !!item.missing || !!item.skip);
        chip.title = item?.source || (isDefinition ? "Defined object" : "Source no longer valid");
    }
    richEditor(parent, runs, change, path, dialogue = true, carry = false) {
        const editor = el("div", "h3p-editor"); editor.contentEditable = "true";
        editor.setAttribute("role", "textbox"); editor.setAttribute("aria-multiline", "true");
        editor.setAttribute("aria-label", path); editor.dataset.path = path;
        const save = () => { change(flatten(editor)); this.commit(path); };
        for (const run of runs || []) editor.append(this.runElement(run, editor, save));
        let lastRange = null;
        const remember = () => {
            const selection = window.getSelection();
            if (selection.rangeCount && editor.contains(selection.anchorNode)) lastRange = selection.getRangeAt(0).cloneRange();
        };
        for (const event of ["keyup", "pointerup", "focusout"]) editor.addEventListener(event, remember);
        editor.addEventListener("input", event => {
            remember(); save(); if (!event.isComposing) this.suggest(editor, save);
        });
        editor.addEventListener("compositionend", () => { remember(); save(); this.suggest(editor, save); });
        editor.addEventListener("paste", event => {
            event.preventDefault();
            const selection = window.getSelection();
            if (!selection.rangeCount) return;
            const range = selection.getRangeAt(0); range.deleteContents();
            const node = document.createTextNode(event.clipboardData.getData("text/plain"));
            range.insertNode(node); range.setStartAfter(node); range.collapse(true);
            selection.removeAllRanges(); selection.addRange(range); save();
        });
        const insert = run => {
            editor.focus();
            const range = lastRange && editor.contains(lastRange.startContainer) ? lastRange.cloneRange() : document.createRange();
            if (!lastRange || !editor.contains(range.startContainer)) { range.selectNodeContents(editor); range.collapse(false); }
            range.deleteContents();
            const node = this.runElement(run, editor, save); range.insertNode(node);
            const tail = document.createTextNode(" "); node.after(tail);
            range.setStart(tail, 1); range.collapse(true);
            const selection = window.getSelection(); selection.removeAllRanges(); selection.addRange(range);
            lastRange = range.cloneRange(); save();
            node.querySelector?.("[data-run-text]")?.focus();
        };
        const tools = el("div", "h3p-editor-tools");
        if (dialogue) {
            const speech = button("Insert line", "comment", () => insert({
                kind: "dialogue", id: uid("line"), speaker: "", language: this.lastLanguage || "",
                text: "", start_ms: null, delivery: "says", mood: "", emphasis: "",
            }));
            speech.disabled = carry; speech.title = carry ? "No lines can be placed in the trimmed carry-over zone" : "Insert a line at the last cursor position";
            tools.append(speech, button("Insert time point", "clock", () => insert({ kind: "event", start_ms: null, text: "" })));
        }
        tools.append(button("Cite reference or definition", "at", () => this.openReferenceMenu(editor, item => insert({
            kind: "ref", target: item.target, id: item.id,
        }))));
        parent.append(editor, tools); return editor;
    }
    suggest(editor, save) {
        const selection = window.getSelection(), anchor = selection.anchorNode;
        if (!anchor || anchor.nodeType !== Node.TEXT_NODE || !editor.contains(anchor) || anchor.parentElement.closest("[data-run-text]")) return;
        const before = anchor.textContent.slice(0, selection.anchorOffset), match = before.match(/@([^@\n{}]{0,30})$/u);
        if (!match) { this.closeReferenceMenu(); return; }
        const start = selection.anchorOffset - match[0].length, end = selection.anchorOffset;
        this.openReferenceMenu(editor, item => {
            const range = document.createRange(); range.setStart(anchor, start); range.setEnd(anchor, end); range.deleteContents();
            const node = this.runElement({ kind: "ref", target: item.target, id: item.id }, editor, save);
            range.insertNode(node); range.setStartAfter(node); range.collapse(true);
            selection.removeAllRanges(); selection.addRange(range); editor.focus(); save();
        }, match[1]);
    }
    closeReferenceMenu() { this.referenceMenu?.remove(); this.referenceMenu = null; }
    openReferenceMenu(editor, insert, query = "", assetsOnly = false) {
        this.closeReferenceMenu();
        const popup = el("div", "h3p-root h3p-reference-menu");
        popup.setAttribute("role", "dialog"); popup.setAttribute("aria-label", "Choose reference");
        const search = input(query, value => list(value), "Search references or definitions");
        const results = el("div", "h3p-reference-results");
        popup.append(search, results, button("Close", "times", () => this.closeReferenceMenu()));
        const activeAssets = this.doc.assets.filter(asset => !asset.skip && !asset.missing);
        const activeIds = new Set(activeAssets.map(asset => asset.id));
        const items = [
            ...(assetsOnly ? [] : this.doc.definitions.filter(definition =>
                definition.sources.every(source => activeIds.has(source.asset_id)))
                .map(d => ({ ...d, target: "def", label: d.name, source: "Defined object" }))),
            ...activeAssets.map(a => ({ ...a, target: "ref", label: a.alias || a.label })),
        ];
        const list = filter => {
            results.replaceChildren();
            const visible = items.filter(item => `${item.label} ${item.source}`.toLowerCase().includes(filter.toLowerCase()));
            for (const item of visible) {
                const control = button("", null, () => { this.closeReferenceMenu(); insert(item); }, "Cite " + item.label);
                control.classList.add("h3p-reference-choice");
                if (item.thumbnail_url) {
                    const image = el("img"); image.src = item.thumbnail_url; image.alt = item.label; image.loading = "lazy"; control.append(image);
                }
                const text = el("span"); text.append(el("strong", "", "@" + (item.label || "Unnamed")),
                    el("small", "", (item.target === "def" ? "Definition" : { image: "Image", audio: "Audio", video: "Video" }[item.kind]) + " · " + item.source));
                control.append(text); control.disabled = !!item.missing || !!item.skip; results.append(control);
            }
            if (!visible.length) results.append(el("p", "h3p-note", "No matching references."));
        };
        list(query);
        popup.addEventListener("pointerdown", event => { if (event.target.closest(".h3p-reference-choice")) event.preventDefault(); });
        document.body.append(popup); this.referenceMenu = popup;
        const rect = editor.getBoundingClientRect();
        popup.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - 340))}px`;
        popup.style.top = `${Math.max(8, Math.min(rect.bottom, window.innerHeight - 340))}px`;
        popup.addEventListener("keydown", event => { if (event.key === "Escape") this.closeReferenceMenu(); event.stopPropagation(); });
    }
    refreshLabels() {
        for (const chip of this.root.querySelectorAll("[data-ref-id]")) this.fillReference(chip);
    }
    async refreshAssets() {
        this.refreshButton.disabled = true; this.setStatus("Reading reference records…");
        try {
            const { selectors, errors } = selectorsFromGraph(this.graph?._nodes || []);
            for (const selector of selectors) selector.previously_loaded = this.doc.assets.some(asset =>
                asset.node_id === selector.node_id && asset.kind === "video");
            const response = await this.post("assets", { selectors });
            for (const asset of response.assets) {
                if (asset.slot == null && this.graph) asset.slot = directSlot(asset, this.graph);
            }
            const merged = mergeAssets(this.doc.assets, response.assets);
            this.doc.assets = merged.assets;
            if (!this.doc.text_fields) autoDefineAssets(this.doc);
            this.assetNotice = `Added ${merged.added}, updated ${merged.updated}, invalid or skipped ${merged.missing}`;
            const describe = row => `${selectors.find(item => item.node_id === row.node_id)?.node_title || `Node ${row.node_id}`}: ${row.message}`;
            const notices = (response.notices || []).map(describe);
            if (notices.length) this.assetNotice += "; " + notices.join("; ");
            this.assetErrors = [...errors, ...response.errors.map(describe)];
            this.structural(() => {});
        } catch (error) { this.setStatus(error.message, true); }
        finally { if (this.refreshButton) this.refreshButton.disabled = false; }
    }
    closePreview() {
        const dialog = this.previewDialog;
        if (!dialog) return;
        this.previewDialog = null;
        dialog.querySelectorAll("audio,video").forEach(media => media.pause());
        if (dialog.open) dialog.close();
        dialog.remove();
    }
    previewAsset(asset) {
        this.closePreview();
        const dialog = el("dialog", "h3p-root h3p-media-dialog");
        dialog.setAttribute("aria-label", "Reference preview");
        dialog.append(el("h3", "h3p-media-title", asset.alias || asset.label || "Reference preview"));
        const stage = el("div", "h3p-media-stage");
        const url = asset.preview_url || asset.thumbnail_url;
        if (url) {
            const tag = asset.kind === "audio" ? "audio" : asset.kind === "video" && asset.preview_url ? "video" : "img";
            dialog.dataset.media = tag;
            const media = el(tag); media.src = url; media.alt = asset.label;
            if (tag !== "img") {
                media.controls = true; media.preload = "metadata";
                if (asset.kind === "audio") {
                    media.addEventListener("loadedmetadata", () => { media.currentTime = Number(asset.start) || 0; });
                    media.addEventListener("timeupdate", () => {
                        if (asset.duration > 0 && media.currentTime >= Number(asset.start || 0) + Number(asset.duration)) {
                            media.pause(); media.currentTime = Number(asset.start) || 0;
                        }
                    });
                }
            }
            stage.append(media);
        } else {
            dialog.dataset.media = "empty";
            stage.append(el("p", "", "This archive has no playable file or preview."));
        }
        const close = () => this.closePreview();
        const footer = el("div", "h3p-media-footer");
        footer.append(button("Close", "times", close));
        dialog.append(stage, footer);
        dialog.addEventListener("cancel", event => { event.preventDefault(); close(); });
        dialog.addEventListener("close", () => { if (this.previewDialog === dialog) close(); });
        document.body.append(dialog); this.previewDialog = dialog; dialog.showModal();
    }
    renderAssets(parent) {
        const { heading, body } = this.section("References", "assets", parent);
        heading.classList.add("h3p-assets-heading");
        const disclosure = (name, target, collapsed, change, primary = false) => {
            const control = button("", null, () => {
                collapsed = !collapsed; change(collapsed); update();
                if (!collapsed) this.reveal(target);
                else target.getAnimations().forEach(animation => animation.cancel());
                this.commit("ui.assets");
            });
            control.classList.add(primary ? "h3p-section-toggle" : "h3p-group-toggle");
            const icon = el("i", "pi"); icon.setAttribute("aria-hidden", "true"); control.append(icon);
            const label = primary ? el("span") : null;
            if (label) control.append(label);
            const update = () => {
                target.hidden = collapsed;
                icon.className = "pi pi-" + (primary ? "chevron-right" : "angle-right");
                if (label) label.textContent = collapsed ? "Expand" : "Collapse";
                const description = (collapsed ? "Expand " : "Collapse ") + name;
                if (!primary) control.dataset.tooltip = description;
                control.setAttribute("aria-label", description);
                control.setAttribute("aria-expanded", String(!collapsed));
            };
            update(); return control;
        };
        heading.append(disclosure("references", body, !!this.doc.ui.assets_collapsed,
            value => { this.doc.ui.assets_collapsed = value; }, true));
        this.refreshButton = button("Refresh references", "refresh", () => this.refreshAssets()); heading.append(this.refreshButton);
        if (this.assetNotice) body.append(el("p", "h3p-note", this.assetNotice));
        if (this.assetErrors?.length) body.append(el("p", "h3p-warning", this.assetErrors.join("\n")));
        const activeAssets = this.doc.assets.filter(asset => !asset.skip && !asset.missing);
        if (!activeAssets.length) body.append(el("p", "h3p-note", "No activated references yet."));
        for (const [kind, label] of [["image", "Images"], ["audio", "Audio"], ["video", "Video"]]) {
            const assets = activeAssets.filter(asset => asset.kind === kind);
            if (!assets.length) continue;
            const group = el("section", "h3p-asset-group"); group.dataset.assetKind = kind;
            const title = el("div", "h3p-asset-group-heading"), grid = el("div", "h3p-asset-grid");
            const kindIcon = el("i", "pi pi-" + { image: "image", audio: "volume-up", video: "video" }[kind]);
            kindIcon.setAttribute("aria-hidden", "true");
            title.append(disclosure(label, grid, !!this.doc.ui.asset_groups_collapsed[kind],
                value => { this.doc.ui.asset_groups_collapsed[kind] = value; }),
                kindIcon, el("h4", "", label), el("span", "h3p-note", String(assets.length)));
            group.append(title, grid); body.append(group);
            for (const asset of assets) this.renderAssetCard(asset, grid);
        }
    }
    renderAssetCard(asset, parent) {
            const row = el("article", "h3p-asset-card");
            row.classList.toggle("h3p-invalid", !!asset.missing || !!asset.skip); row.dataset.assetId = asset.id;
            const preview = button("", asset.kind === "audio" ? "volume-up" : "play",
                () => this.previewAsset(asset), "Preview " + asset.label);
            preview.classList.add("h3p-asset-preview");
            if (asset.thumbnail_url) {
                const image = el("img"); image.src = asset.thumbnail_url; image.alt = asset.label; image.loading = "lazy"; preview.prepend(image);
            }
            const name = el("div", "h3p-asset-name");
            const labelTag = asset.slot ? "<" + ({ image: "Picture", audio: "Audio", video: "Video" }[asset.kind]) + " " + asset.slot + ">" : "Unassigned";
            name.append(el("strong", "", asset.label), el("small", "", labelTag + " · " + asset.source + (asset.missing ? " · invalid" : asset.skip ? " · skipped" : "")));
            name.title = asset.label + "\n" + labelTag + "\n" + asset.source;
            row.append(preview, name);
            const fields = el("div", "h3p-asset-fields"); row.append(fields);
            field(fields, "Alias", input(asset.alias, v => { asset.alias = v; this.commit("asset." + asset.id); }, "Display alias"));
            if (asset.mapping_changed) row.append(el("span", "h3p-warning", "The wired number changed; please reconfirm the formal number."));
            const purposes = ASSET_PURPOSES[asset.kind] || [];
            const currentPurpose = this.doc.definitions.find(d =>
                d.sources.some(s => s.asset_id === asset.id) && d.kind !== "Subject"
            )?.purpose || (asset.kind === "image" ? "first frame" : asset.kind === "video" ? "camera and pacing reference" : "voice");
            const purposeKey = purposes.find(p => p[1] && currentPurpose.includes(p[0].split(":")[1]))?.[0] || purposes[0]?.[0];
            field(fields, "Purpose", select(
                purposes.map(p => [p[0], p[1]]),
                purposeKey,
                value => this.structural(() => {
                    this.doc.definitions = this.doc.definitions.filter(d =>
                        !(d.sources.some(s => s.asset_id === asset.id) && d.kind !== "Subject")
                    );
                    applyAssetPurpose(this.doc, asset.id, value);
                }),
                "Reference purpose"
            ));
            const slot = input(asset.slot, v => {
                asset.slot = v; asset.mapping_changed = false; this.commit("slot." + asset.id);
            }, "Formal input number", "number");
            slot.step = "1"; slot.min = "1"; slot.max = "99"; slot.placeholder = "Unconfirmed";
            field(fields, { image: "Picture", audio: "Audio", video: "Video" }[asset.kind] + " No.", slot);
            if (asset.kind === "video") {
                row.append(checkbox("Use original audio", asset.audio_enabled, v => {
                    this.structural(() => { asset.audio_enabled = v; });
                }));
                if (asset.audio_enabled) {
                    const audioSlot = input(asset.audio_slot, v => { asset.audio_slot = v; this.commit("audio-slot." + asset.id); }, "Original-track Audio No.", "number");
                    audioSlot.min = "1"; audioSlot.step = "1"; field(row, "Original-track Audio No.", audioSlot);
                }
            }
            parent.append(row);
    }
    renderDefinitions(parent) {
        const { body } = this.section("Subject definitions", "definitions", parent);
        let subjectNumber = 0;
        for (const definition of this.doc.definitions.filter(item => item.kind === "Subject")) {
            const number = ++subjectNumber, entry = el("div", "h3p-definition");
            entry.dataset.definitionId = definition.id;
            const title = el("div", "h3p-entry-heading");
            title.append(el("strong", "", `Subject ${number}`), button("", "trash", () => this.structural(() => {
                this.doc.definitions = this.doc.definitions.filter(item => item.id !== definition.id);
            }), "Delete definition (undoable)"));
            entry.append(title);
            const sources = definition.sources.length ? definition.sources : [{ asset_id: "", role: "" }];
            for (const [index, source] of sources.entries()) {
                const row = el("div", "h3p-row");
                const choices = this.doc.assets.filter(asset =>
                    !asset.skip && !asset.missing && ["image", "video"].includes(asset.kind));
                field(row, index ? `Choose reference ${index + 1}` : "Choose reference", select(
                    [["", "Choose reference"], ...choices.map(asset => [asset.id, `@${asset.alias || asset.label}${asset.skip || asset.missing ? " (invalid)" : ""}`])],
                    choices.some(asset => asset.id === source.asset_id) ? source.asset_id : "", value => this.structural(() => {
                        if (!definition.sources.length) definition.sources.push(source);
                        source.asset_id = value;
                        if (!definition.name) {
                            const asset = this.doc.assets.find(item => item.id === value);
                            definition.name = asset?.alias || asset?.label || "";
                        }
                    }), `Subject ${number} reference ${index + 1}`));
                if (index) row.append(button("", "times", () => this.structural(() => definition.sources.splice(index, 1)), "Remove this reference"));
                else row.append(button("", "plus", () => this.structural(() => {
                    if (!definition.sources.length) definition.sources.push(sources[0]);
                    definition.sources.push({ asset_id: "", role: "" });
                }), "Add reference"));
                entry.append(row);
                if (source.asset_id && !choices.some(asset => asset.id === source.asset_id)) {
                    entry.append(el("p", "h3p-warning", "The bound reference is not activated or no longer valid; please choose again."));
                }
                if (source.role) this.textEditor(entry, "Reference role", source.role, value => {
                    source.role = value;
                }, `definitions.${definition.id}.sources.${index}`);
            }
            const grid = el("div", "h3p-grid");
            const type = input("Reusable object", () => {}, "Definition type"); type.readOnly = true;
            field(grid, "Definition type", type);
            field(grid, "Purpose", select(PURPOSES.Subject, definition.purpose, value => {
                definition.purpose = value; this.commit("definitions." + definition.id + ".purpose");
            }, "Definition purpose"));
            entry.append(grid);
            this.textEditor(entry, "Description", definition.description, value => {
                definition.description = value;
            }, "definitions." + definition.id);
            body.append(entry);
        }
        body.append(button("Add Subject", "plus", () => this.structural(() => this.doc.definitions.push({
            id: uid("definition"), name: "", kind: "Subject", purpose: "character", description: "",
            sources: [], relation: "fully_preserved", keep: "", change: "", scope: [],
        }))));
        const independent = el("details", "h3p-independent-definitions");
        independent.open = this.independentOpen ?? this.doc.definitions.some(item => item.kind !== "Subject");
        independent.addEventListener("toggle", () => { if (independent.isConnected) this.independentOpen = independent.open; });
        independent.append(el("summary", "", "Standalone references · Picture / Video / Audio"));
        const independentBody = el("div", "h3p-section-body"); independent.append(independentBody); body.append(independent);
        for (const definition of this.doc.definitions.filter(item => item.kind !== "Subject")) {
            const entry = el("div", "h3p-definition"), title = el("div", "h3p-entry-heading");
            entry.dataset.independentId = definition.id;
            title.append(el("strong", "", definition.name || "Unnamed definition"),
                button("", "trash", () => this.structural(() => {
                    this.doc.definitions = this.doc.definitions.filter(d => d.id !== definition.id);
                }), "Delete definition (undoable)"));
            entry.append(title);
            const source = definition.sources[0];
            const activeAssets = this.doc.assets.filter(asset => !asset.skip && !asset.missing);
            const asset = activeAssets.find(item => item.id === source?.asset_id);
            field(entry, "Choose reference", select([["", "Choose reference"], ...activeAssets.map(item => [item.id, `@${item.alias || item.label}`])],
                asset?.id || "", value => this.structural(() => {
                    const selected = activeAssets.find(item => item.id === value);
                    definition.sources = value ? [{ asset_id: value, role: source?.role || "" }] : [];
                    if (!selected) return;
                    definition.name = selected.alias || selected.label;
                    const kinds = selected.kind === "image" ? ["Picture"] : selected.kind === "audio" ? ["Audio"]
                        : ["Video", ...(selected.audio_enabled ? ["Audio"] : [])];
                    if (!kinds.includes(definition.kind)) {
                        definition.kind = kinds[0];
                        definition.relation = definition.kind === "Audio" ? "reference" : "fully_preserved";
                        definition.purpose = PURPOSES[definition.kind][0][0];
                    }
                }), "Standalone reference"));
            if (source?.asset_id && !asset) entry.append(el("p", "h3p-warning", "The bound reference is not activated or no longer valid; please choose again."));
            if (definition.sources.length > 1) entry.append(el("p", "h3p-warning", "A standalone reference must be bound to exactly one reference; please choose again."));
            const kinds = !asset ? [] : asset.kind === "image" ? ["Picture"] : asset.kind === "audio" ? ["Audio"]
                : ["Video", ...(asset.audio_enabled ? ["Audio"] : [])];
            const ways = kinds.flatMap(kind => PURPOSES[kind].map(([purpose, label]) => [`${kind}:${purpose}`, label]));
            const way = select(ways.length ? ways : [["", "Choose a reference first"]], asset ? `${definition.kind}:${definition.purpose}` : "",
                value => this.structural(() => {
                    const [kind, purpose] = value.split(":");
                    if (definition.kind !== kind) definition.relation = kind === "Audio" ? "reference" : "fully_preserved";
                    definition.kind = kind; definition.purpose = purpose;
                }), "Reference mode");
            way.disabled = !asset; field(entry, "Reference mode", way);
            this.textEditor(entry, "Definition", definition.description, value => {
                definition.description = value;
            }, "definitions." + definition.id);
            if (source?.role) {
                this.textEditor(entry, "Reference role", source.role, value => { source.role = value; }, `definitions.${definition.id}.sources.0`);
            }
            if (definition.kind === "Audio" && definition.purpose === "voice") {
                field(entry, "Bind speaker", select(this.speakers(), definition.speaker, value => {
                    definition.speaker = value; this.commit();
                }, "Speaker bound to voice"));
            }
            if (definition.kind === "Picture") this.seconds(entry, "Anchor time (s, optional)", definition.anchor_ms, v => { definition.anchor_ms = v; }, "definitions." + definition.id + ".anchor_ms");
            independentBody.append(entry);
        }
        independentBody.append(button("Add standalone reference", "plus", () => this.structural(() => {
            this.independentOpen = true;
            this.doc.definitions.push({
                id: uid("definition"), name: "", kind: "Picture", purpose: "first frame", description: "",
                sources: [], relation: "fully_preserved", keep: "", change: "", scope: [],
            });
        })));
    }
    renderRetention(parent) {
        const { body } = this.section("Retention analysis", "retention", parent);
        if (!this.doc.definitions.length) body.append(el("p", "h3p-note", "No definitions yet."));
        for (const definition of this.doc.definitions) {
            const entry = el("div", "h3p-definition");
            entry.append(el("h4", "", definition.name || "Unnamed definition"));
            this.optionField(entry, "Reference relation", definition.kind === "Audio" ? AUDIO : VISUAL, definition.relation,
                value => this.structural(() => { definition.relation = value; }));
            this.textEditor(entry, "Keep", definition.keep, v => { definition.keep = v; }, "definitions." + definition.id + ".keep");
            this.textEditor(entry, "Change", definition.change, v => { definition.change = v; }, "definitions." + definition.id + ".change");
            if (definition.relation === "attribute_transfer") this.textEditor(entry, "Transfer target", definition.transfer_target,
                v => { definition.transfer_target = v; }, "definitions." + definition.id + ".transfer_target");
            const scope = el("div", "h3p-scope");
            scope.append(checkbox("Applies to whole clip", !definition.scope?.length, v => this.structural(() => {
                definition.scope = v ? [] : [this.doc.shots[0].id];
            })));
            if (definition.scope?.length) {
                for (const shot of shotLabels(this.doc)) scope.append(checkbox(shot.label, definition.scope.includes(shot.id), checked => {
                    this.structural(() => {
                        definition.scope = checked ? [...definition.scope, shot.id] : definition.scope.filter(id => id !== shot.id);
                    });
                }));
                if (definition.scope.some(id => !shotLabels(this.doc).some(shot => shot.id === id))) scope.append(el("span", "h3p-error", "Includes a deleted shot; please set again."));
            }
            entry.append(scope); body.append(entry);
        }
    }
    renderMC(parent) {
        const { body, section } = this.section("Motion Context continuation", "mc", parent);
        section.classList.add("h3p-subsection");
        body.append(checkbox("Use Motion Context for this clip", this.doc.mc.enabled, value => this.structural(() => { this.doc.mc.enabled = value; })));
        if (!this.doc.mc.enabled) return;
        const mc = this.doc.mc, grid = el("div", "h3p-grid");
        const candidates = mcCandidates(this.graph?._nodes || []);
        if (candidates.length) {
            field(body, "Workflow continuation node", select([["", "Choose node to check"], ...candidates.map(c => [c.id, `${c.label} · node ${c.id}`])],
                mc.node_id, id => this.structural(() => { mc.node_id = id; mc.source = "manual"; }), "Workflow continuation node"));
            const selected = candidates.find(c => c.id === mc.node_id);
            if (selected) body.append(el("p", "h3p-note",
                `This node requests ${selected.requested ?? "unknown"} context frames; ${selected.hasContext ? "a context source is connected" : "no context source is connected"}. The requested value is not the actual executed value; the boundaries below still need wiring or manual confirmation.`));
        }
        body.append(grid);
        for (const [key, name] of [["overlap_frames", "Actual overlap frames"], ["trim_frames", "Actual trim frames"], ["fps", "Actual frame rate"]]) {
            const control = input(mc[key], value => { mc[key] = value; mc.source = "manual"; this.commit("mc." + key); this.updateMCStatus(); }, name, "number");
            control.step = "1"; control.placeholder = "Unconfirmed"; field(grid, name, control, "mc." + key);
        }
        this.mcStatus = el("p", "h3p-note"); body.append(this.mcStatus); this.updateMCStatus();
        field(body, "After overlap ends", select([["continue", "Continue Shot 1"], ["cut", "Cut to Shot 2"]], mc.mode,
            value => this.structural(() => { mc.mode = value; }), "After overlap ends"));
        const carry = el("div", "h3p-field"); carry.dataset.path = "mc.carry";
        carry.append(el("span", "h3p-label", "Shot 1 · Carry-over zone (no lines in trimmed zone)"));
        this.richEditor(carry, mc.carry, runs => { mc.carry = runs; }, "mc.carry", true, true); body.append(carry);
        body.append(button("Insert carry-over description", "plus", () => this.structural(() => {
            mc.carry.push({ kind: "text", text: "Continue the preceding clip's ending motion, gaze and camera trajectory naturally through the overlap, without freezing or introducing new dialogue." });
        })));
    }
    updateMCStatus() {
        if (!this.mcStatus) return;
        const mc = this.doc.mc, seconds = frames => frames == null || !mc.fps ? "unconfirmed" : `${(frames / mc.fps).toFixed(3)} s`;
        this.mcStatus.textContent = `Overlap: ${seconds(mc.overlap_frames)}; actual trim: ${seconds(mc.trim_frames)}. Boundaries are computed as frames ÷ frame rate; the rounded display value is not used for checks.`;
    }
    renderShots(parent) {
        const { body, section } = this.section("Shots", "shots", parent);
        section.classList.add("h3p-subsection");
        const cut = this.doc.mc.enabled && this.doc.mc.mode === "cut";
        for (const [index, shot] of this.doc.shots.entries()) {
            const wrapper = el("section", "h3p-shot"); wrapper.dataset.path = "shots." + shot.id;
            const title = el("div", "h3p-entry-heading"), label = `Shot ${index + (cut ? 2 : 1)}`;
            title.append(el("h4", "", label + (index === 0 && this.doc.mc.enabled ? " · kept zone" : "")));
            const tools = el("div", "h3p-row");
            const collapse = button("", shot.collapsed ? "chevron-down" : "chevron-up", () => {
                this.structural(() => { shot.collapsed = !shot.collapsed; });
            }, shot.collapsed ? "Expand shot" : "Collapse shot");
            tools.append(collapse);
            if (index > 0) {
                const up = button("", "arrow-up", () => this.structural(() => moveShot(this.doc, shot.id, -1)), "Move shot up");
                up.disabled = index === 1;
                const down = button("", "arrow-down", () => this.structural(() => moveShot(this.doc, shot.id, 1)), "Move shot down");
                down.disabled = index === this.doc.shots.length - 1;
                tools.append(up, down, button("", "trash", () => this.structural(() => removeShot(this.doc, shot.id)), "Delete shot (undoable)"));
            }
            title.append(tools); wrapper.append(title);
            if (index === 0) wrapper.append(el("p", "h3p-note", cut
                ? "Cuts in at the actual trim boundary; the time is derived from frame count and frame rate, and the kept-zone text is not lost when switching MC mode."
                : "Starts at 0 s; you can insert separate action or speech time points in the body."));
            else this.seconds(wrapper, "Cut start time (s)", shot.start_ms, v => { shot.start_ms = v; }, "shots." + shot.id + ".start_ms");
            if (!shot.collapsed) this.richEditor(wrapper, shot.runs, runs => { shot.runs = runs; }, "shots." + shot.id);
            body.append(wrapper);
        }
        body.append(button("Add Shot", "plus", () => this.structural(() => addShot(this.doc))));
    }
    render() {
        const scrollTop = this.body?.scrollTop ?? 0;
        this.helpOpen ??= new Map();
        for (const section of this.root.querySelectorAll("[data-section-key]")) {
            const help = section.querySelector(".h3p-help");
            if (help) this.helpOpen.set(section.dataset.sectionKey, help.open);
        }
        this.rememberOutputState(); this.hideHint(); this.closeReferenceMenu();
        if (!this.topbar || !this.root.contains(this.topbar)) {
            this.root.replaceChildren();
            this.topbar = el("div", "h3p-topbar"); this.modes = el("div", "h3p-modes");
            this.modeButtons = new Map();
            for (const [mode, label] of [["compose", "Compose mode"], ["native", "Native input mode"]]) {
                const control = button(label, mode === "compose" ? "sliders-h" : "align-left", () => {
                    if (this.doc.mode !== mode) this.structural(() => { this.doc.mode = mode; });
                });
                this.modeButtons.set(mode, control); this.modes.append(control);
            }
            const history = el("div", "h3p-row");
            history.append(button("", "undo", () => this.undo(), "Undo"), button("", "refresh", () => this.redo(), "Redo"));
            this.topbar.append(this.modes, history); this.root.append(this.topbar);
            this.status = el("div", "h3p-status"); this.status.setAttribute("role", "status"); this.root.append(this.status);
            this.body = el("div", "h3p-body"); this.root.append(this.body);
        }
        this.modes.dataset.mode = this.doc.mode;
        for (const [mode, control] of this.modeButtons) {
            control.classList.toggle("h3p-active", this.doc.mode === mode); control.setAttribute("aria-pressed", String(this.doc.mode === mode));
        }
        const body = this.body; body.replaceChildren();
        this.renderAssets(body);
        if (this.doc.mode === "native") {
            const native = el("textarea", "h3p-native"); native.setAttribute("aria-label", "Native prompt");
            native.value = this.doc.native_text; native.spellcheck = false;
            native.addEventListener("input", () => { this.doc.native_text = native.value; this.commit("native_text"); });
            field(body, "Native prompt", native, "native_text");
        } else {
            this.renderDefinitions(body);
            const { body: settings } = this.section("Summary", "summary", body);
            const taskArea = el("div", "h3p-tasks"); settings.append(taskArea);
            for (const task of TASKS) {
                const row = el("div", "h3p-task");
                row.append(checkbox(task.label, this.doc.tasks.includes(task.value), checked => {
                    this.doc.tasks = checked ? [...this.doc.tasks, task.value] : this.doc.tasks.filter(t => t !== task.value); this.commit();
                }));
                const details = el("details", "h3p-option-help");
                details.append(el("summary", "", "Info"), el("p", "", task.detail)); row.append(el("small", "", task.short), details); taskArea.append(row);
            }
            this.seconds(settings, "Total clip duration (s)", this.doc.duration_ms, v => { this.doc.duration_ms = v; }, "duration_ms");
            this.textEditor(settings, "Summary", this.doc.summary, v => { this.doc.summary = v; }, "summary");
            this.renderRetention(body);
            const { body: detailed } = this.section("Detailed description", "detailed", body);
            this.textEditor(detailed, "Overall style & lighting", this.doc.style, v => { this.doc.style = v; }, "style");
            this.renderMC(detailed); this.renderShots(detailed);
            const { body: sound } = this.section("Ambient sound", "sound", body);
            this.textEditor(sound, "Ambient & physical sound", this.doc.soundscape, v => { this.doc.soundscape = v; }, "soundscape");
            const { body: music } = this.section("Audience score", "music", body);
            music.append(checkbox("Has audience score", this.doc.music.enabled, value => this.structural(() => { this.doc.music.enabled = value; })));
            if (this.doc.music.enabled) this.textEditor(music, "Score requirements", this.doc.music.text, v => { this.doc.music.text = v; }, "music.text");
        }
        const { body: output, heading } = this.section("Output & checks", "output", body);
        heading.append(button("Copy output", "copy", async () => {
            const result = await this.compileNow(); if (result) await this.copy(result.prompt);
        }));
        if (this.doc.mode === "compose") output.append(button("Fill native mode from composed result", "arrow-right", () => this.prepareNative(output)));
        this.issuesArea = el("div", "h3p-issues"); output.append(this.issuesArea);
        this.previewArea = el("div", "h3p-preview-area"); output.append(this.previewArea);
        output.insertBefore(el("p", "", "Click the buttons below to switch between the six output sections:"), this.issuesArea.nextSibling);
        this.renderResults();
        body.scrollTop = scrollTop;
        if (this.renderedMode && this.renderedMode !== this.doc.mode) this.reveal(body);
        this.renderedMode = this.doc.mode;
    }
    async prepareNative(parent) {
        const result = await this.compileNow(); if (!result) return;
        parent.querySelector(".h3p-native-replace")?.remove();
        const replacement = el("div", "h3p-native-replace");
        const preview = el("pre", "h3p-output-text", result.prompt);
        replacement.append(el("p", "", this.doc.native_text ? "A native draft already exists. Confirm to replace it with the following:" : "Confirm filling in the composed result below:"),
            preview, button("Confirm & switch", "check", () => this.structural(() => {
                this.doc.native_text = result.prompt; this.doc.mode = "native";
            })), button("Cancel", "times", () => replacement.remove()));
        parent.prepend(replacement);
    }
    rememberOutputState() {
        this.outputOpen ??= new Map();
        for (const details of this.previewArea?.querySelectorAll("[data-output-field]") ?? []) {
            this.outputOpen.set(details.dataset.outputField, details.open);
        }
    }
    renderResults() {
        if (!this.previewArea || !this.issuesArea) return;
        const scrollTop = this.body?.scrollTop ?? 0;
        this.rememberOutputState();
        const editingOverride = this.previewArea.contains(document.activeElement)
            && document.activeElement.classList.contains("h3p-override");
        this.issuesArea.replaceChildren();
        if (!this.lastCompiled) { this.setStatus("Composing…"); return; }
        const result = this.lastCompiled;
        const errors = result.issues.filter(row => row.level === "error").length;
        const warnings = result.issues.length - errors;
        this.setStatus(`${errors} errors, ${warnings} notices · ${result.translation}`, errors > 0);
        for (const row of result.issues) {
            const control = button(row.message, row.level === "error" ? "exclamation-circle" : "info-circle", () => {
                const candidates = [...this.root.querySelectorAll("[data-path]")];
                const target = candidates.filter(e => row.path.startsWith(e.dataset.path))
                    .sort((a, b) => b.dataset.path.length - a.dataset.path.length)[0];
                target?.scrollIntoView({ block: "center", behavior: "smooth" });
                target?.querySelector("input,[contenteditable=true],textarea")?.focus();
            }, row.path + ": " + row.message);
            control.classList.add(row.level === "error" ? "h3p-error" : "h3p-warning"); this.issuesArea.append(control);
        }
        for (const badge of this.root.querySelectorAll("[data-speaker-id]")) badge.textContent = result.speaker_map[badge.dataset.speakerId] || "S?";
        if (editingOverride) return;
        this.previewArea.replaceChildren();
        if (this.doc.mode === "native") {
            this.previewArea.append(el("pre", "h3p-output-text", result.prompt));
            if (this.body) this.body.scrollTop = scrollTop;
            return;
        }
        const names = ["Definitions", "Summary", "Retention", "Shots", "Ambient sound", "Audience score"];
        const outputTabs = el("div", "h3p-output-tabs");
        const outputBodies = el("div", "h3p-output-bodies");
        const outputViews = [];
        for (const [index, key] of FIELDS.entries()) {
            const tab = el("button", "h3p-output-tab", names[index]);
            tab.dataset.outputField = key;
            tab.type = "button";
            const body = el("div", "h3p-output-body");
            body.dataset.outputField = key;
            const override = this.doc.overrides[key];
            const controls = el("div", "h3p-row");
            controls.append(checkbox("Edit manually and lock this section", override?.locked, locked => this.structural(() => {
                this.doc.overrides[key] = { text: override?.text ?? result.fields[key], locked };
            })));
            body.append(el("small", "h3p-official-field", key), controls);
            if (override?.locked) {
                const textarea = el("textarea", "h3p-override"); textarea.value = override.text;
                textarea.setAttribute("aria-label", names[index] + " locked text");
                textarea.addEventListener("input", () => { override.text = textarea.value; this.commit("override." + key); });
                body.append(textarea);
            } else body.append(el("pre", "h3p-output-text", result.fields[key]));
            outputTabs.append(tab); outputBodies.append(body); outputViews.push({ tab, body, key });
        }
        const activeField = this.outputActiveField ?? "detailed_description";
        for (const { tab, body, key } of outputViews) {
            const isActive = key === activeField;
            tab.classList.toggle("h3p-active", isActive);
            body.hidden = !isActive;
            tab.addEventListener("click", () => {
                this.outputActiveField = key;
                for (const v of outputViews) {
                    v.tab.classList.toggle("h3p-active", v.key === key);
                    v.body.hidden = v.key !== key;
                }
            });
        }
        this.previewArea.append(outputTabs, outputBodies);
        if (this.body) this.body.scrollTop = scrollTop;
    }
    async copy(text) {
        try { await navigator.clipboard.writeText(text); this.setStatus("Copied"); }
        catch { this.setStatus("Copy failed; select the text in the output area and copy it manually.", true); }
    }
    dispose() {
        this.disposed = true; clearTimeout(this.compileTimer); this.lifetime.abort();
        this.hideHint(); this.closeReferenceMenu(); this.closePreview(); this.root.remove();
    }
}
