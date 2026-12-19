// H3 Generation Settings: shared duration, reference video, picture controls and output HUD.
// Edits the node's own hidden widgets only — zero backend/widget schema changes.
import { RATIOS, planSize, scaledSize, secondsToLength } from "./refs_state.js";

function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
}

const SVG_NS = "http://www.w3.org/2000/svg";
function exclamationIcon(size = 14) {
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("class", "ahs-info-icon");
    svg.setAttribute("width", String(size));
    svg.setAttribute("height", String(size));
    svg.setAttribute("viewBox", "0 0 16 16");
    svg.setAttribute("fill", "none");
    svg.setAttribute("aria-hidden", "true");
    const circle = document.createElementNS(SVG_NS, "circle");
    circle.setAttribute("cx", "8");
    circle.setAttribute("cy", "8");
    circle.setAttribute("r", "6.75");
    circle.setAttribute("stroke", "currentColor");
    circle.setAttribute("stroke-width", "1.4");
    const stem = document.createElementNS(SVG_NS, "path");
    stem.setAttribute("d", "M8 4.6V8.9");
    stem.setAttribute("stroke", "currentColor");
    stem.setAttribute("stroke-width", "1.5");
    stem.setAttribute("stroke-linecap", "round");
    const dot = document.createElementNS(SVG_NS, "circle");
    dot.setAttribute("cx", "8");
    dot.setAttribute("cy", "11.35");
    dot.setAttribute("r", "0.85");
    dot.setAttribute("fill", "currentColor");
    svg.append(circle, stem, dot);
    return svg;
}

// One glyph per ratio, drawn to scale inside a fixed box so the tiles never resize.
function ratioGlyph(long, short, portrait) {
    const box = el("span", "ahs-glyph");
    const shape = el("i");
    const max = 28;
    let w = max, h = max * short / long;
    if (portrait) [w, h] = [h, w];
    if (h > 20) { w = w * 20 / h; h = 20; }
    shape.style.width = `${w.toFixed(1)}px`;
    shape.style.height = `${h.toFixed(1)}px`;
    box.append(shape);
    return box;
}

const RATIO_HINTS = {
    "1:1": "Square",
    "4:3": "Classic",
    "3:2": "Photo",
    "16:9": "Standard",
    "1.85:1": "Cinema",
    "21:9": "Ultrawide",
    "2.39:1": "Scope",
};

const PAD_DETAIL_TEXT =
    "H3 can only read a reference video at fixed frame counts. When the video length does not fit, it rounds down, so the end of the reference video gets cut off. " +
    "With this option on, the last frame is frozen and repeated to pad the length, so all of the original motion is kept.";
const PAD_DETAIL_NOTE = "Frame grid: 17n + 5 frames · With \"Follow Video 1\" on, the padded tail frames are trimmed automatically after decoding.";

export class SettingsPanel {
    // fields: { get(name), set(name, value) } bound to the node widgets.
    constructor(fields, { singlePass = false } = {}) {
        this.fields = fields;
        this.singlePass = singlePass;
        this.liveReference = { status: "missing", text: "Video 1 not enabled" };
        this.popover = null;
        this.popoverAnchor = null;
        this.onGlobalClose = () => this.hidePopover();
        this.root = el("div", "ahr ahs");
        this.root.classList.toggle("is-single-pass", singlePass);
        this.render();
    }

    value(name) { return this.fields.get(name); }

    set(name, value, rerender = true) {
        this.fields.set(name, value);
        if (rerender) this.render(); else this.updateResult();
    }

    setReference(reference) {
        this.liveReference = reference;
        this.render();
    }

    dispose() {
        this.hidePopover();
    }

    // Floating body-mounted popover so ComfyUI's node overflow never clips the detail card.
    showPopover(anchor) {
        this.hidePopover();
        this.popoverAnchor = anchor;
        const pop = el("div", "ahs-popover");
        pop.setAttribute("role", "tooltip");
        const title = el("div", "ahs-popover-title");
        title.append(exclamationIcon(13), el("span", "", "About keeping the reference video ending"));
        const body = el("div", "ahs-popover-body", PAD_DETAIL_TEXT);
        const note = el("div", "ahs-popover-note", PAD_DETAIL_NOTE);
        pop.append(title, body, note);
        document.body.append(pop);
        this.popover = pop;

        const rect = anchor.getBoundingClientRect();
        const margin = 10;
        const popW = Math.min(320, window.innerWidth - margin * 2);
        pop.style.width = `${popW}px`;
        const popH = pop.offsetHeight || 130;

        let left = rect.right - popW;
        if (left < margin) left = margin;
        if (left + popW > window.innerWidth - margin) left = window.innerWidth - popW - margin;

        let top = rect.top - popH - 10;
        let placeBelow = false;
        if (top < margin) {
            top = rect.bottom + 10;
            placeBelow = true;
        }
        pop.style.left = `${Math.round(left)}px`;
        pop.style.top = `${Math.round(top)}px`;
        pop.dataset.placement = placeBelow ? "bottom" : "top";
        const arrowRight = Math.max(14, Math.min(popW - 22, (left + popW) - (rect.left + rect.width / 2) - 6));
        pop.style.setProperty("--ahs-arrow-right", `${Math.round(arrowRight)}px`);

        requestAnimationFrame(() => pop.classList.add("is-visible"));
        window.addEventListener("scroll", this.onGlobalClose, true);
        window.addEventListener("resize", this.onGlobalClose);
        window.addEventListener("pointerdown", this.onGlobalClose);
    }

    hidePopover() {
        if (!this.popover) return;
        this.popover.remove();
        this.popover = null;
        this.popoverAnchor = null;
        window.removeEventListener("scroll", this.onGlobalClose, true);
        window.removeEventListener("resize", this.onGlobalClose);
        window.removeEventListener("pointerdown", this.onGlobalClose);
    }

    unitNumberField(name, unit, { min, max, step, digits = 2, aligned = false, label, disabled = false }) {
        const wrap = el("div", `ahs-input-unit${aligned ? " is-aligned" : ""}${disabled ? " is-disabled" : ""}`);
        const input = el("input", "ahs-unit-input");
        input.type = "number";
        Object.assign(input, { min, max, step });
        input.disabled = disabled;
        input.setAttribute("aria-label", label);
        const formatVal = v => {
            const num = Number(v);
            if (!Number.isFinite(num)) return "";
            if (digits === 0) return String(Math.round(num));
            return num.toFixed(digits);
        };
        input.value = formatVal(this.value(name));
        const commit = () => {
            let value = Number(input.value);
            if (!Number.isFinite(value)) value = Number(this.value(name));
            value = Math.min(max, Math.max(min, value));
            value = digits === 0 ? Math.round(value / step) * step : Number(value.toFixed(digits));
            input.value = formatVal(value);
            this.set(name, value, false);
        };
        input.addEventListener("change", commit);
        input.addEventListener("input", () => {
            const value = Number(input.value);
            if (Number.isFinite(value) && value >= min && value <= max) {
                this.fields.set(name, value);
                this.updateResult();
            }
        });
        wrap.append(input, el("span", "ahs-unit-tag", unit));
        return { wrap, input, formatVal };
    }

    cardHead(title, extra) {
        const head = el("div", "ahs-head");
        const h4 = el("h4");
        h4.append(el("span", "ahs-title-dot"), el("span", "", title));
        head.append(h4);
        if (extra) head.append(extra);
        return head;
    }

    segmented(name, options, label, disabled = false) {
        const group = el("div", "ahs-seg ahs-orient");
        group.setAttribute("role", "radiogroup");
        group.setAttribute("aria-label", label);
        for (const [value, text] of options) {
            const button = el("button", "", text);
            button.type = "button";
            button.setAttribute("role", "radio");
            button.setAttribute("aria-checked", String(this.value(name) === value));
            button.disabled = disabled;
            button.addEventListener("click", () => {
                if (this.value(name) !== value) this.set(name, value);
            });
            group.append(button);
        }
        return group;
    }

    upscaleRow() {
        const row = el("div", "ahs-param-row");
        const label = el("div", "ahs-param-label");
        const strong = el("strong");
        strong.append(el("span", "", "2nd-pass upscale"), el("span", "ahs-pass-tag", "P2"));
        label.append(strong, el("small", "", "2nd-pass 3D upscale factor"));

        const controls = el("div", "ahs-param-controls");
        const chips = el("div", "ahs-chip-group");
        const field = this.unitNumberField("upscale", "×", {
            min: 1, max: 4, step: 0.05, digits: 2, aligned: true, label: "2nd-pass upscale factor",
        });
        this.upInput = field.input;
        this.upButtons = [];
        for (const preset of [1.5, 2.0]) {
            const chip = el("button", "ahs-chip", `${preset.toFixed(1)}×`);
            chip.type = "button";
            chip.dataset.up = String(preset);
            chip.addEventListener("click", () => {
                this.upInput.value = field.formatVal(preset);
                this.set("upscale", preset, false);
            });
            this.upButtons.push(chip);
            chips.append(chip);
        }
        controls.append(chips, field.wrap);
        row.append(label, controls);
        return row;
    }

    render() {
        this.hidePopover();
        this.root.replaceChildren();
        const follow = !!this.value("follow_reference");
        const custom = this.value("ratio") === "自定义";
        const portrait = this.value("orientation") === "竖";
        const refMissing = this.liveReference.status === "missing";

        // 1. Duration (Primary Tier: input + -1s/+1s + right-aligned frame badge on SAME row)
        const duration = el("section", "ahs-section ahs-card");
        duration.append(this.cardHead("Duration"));
        const durRow = el("div", "ahs-line ahs-dur-row");
        const secField = this.unitNumberField("seconds", "s", {
            min: 0.2, max: 150, step: 0.1, digits: 1, label: "Video duration (seconds)", disabled: follow,
        });
        this.secInput = secField.input;
        const stepGroup = el("div", "ahs-step-group");
        stepGroup.setAttribute("role", "group");
        stepGroup.setAttribute("aria-label", "Step by seconds");
        const stepSeconds = delta => {
            const cur = Number(this.value("seconds")) || 0;
            const next = Math.min(150, Math.max(0.2, Number((cur + delta).toFixed(2))));
            this.secInput.value = secField.formatVal(next);
            this.set("seconds", next, false);
        };
        this.btnMinus1s = el("button", "ahs-step-btn", "-1s");
        this.btnMinus1s.type = "button";
        this.btnMinus1s.title = "Minus 1 second";
        this.btnMinus1s.addEventListener("click", () => stepSeconds(-1));
        this.btnPlus1s = el("button", "ahs-step-btn", "+1s");
        this.btnPlus1s.type = "button";
        this.btnPlus1s.title = "Plus 1 second";
        this.btnPlus1s.addEventListener("click", () => stepSeconds(1));
        stepGroup.append(this.btnMinus1s, this.btnPlus1s);

        this.durationBadge = el("span", "ahs-frame-badge");
        durRow.append(secField.wrap, stepGroup, this.durationBadge);
        duration.append(durRow);

        // 2. Reference video (Secondary Recessed Tier with 1px internal divider & "Details (!)" popover)
        const reference = el("section", "ahs-section ahs-card is-secondary");
        const refHead = el("div", "ahs-ref-head");
        const refTitle = el("h4");
        refTitle.append(el("span", "ahs-title-dot is-video"), el("span", "", "Reference video"));
        refHead.append(refTitle);

        const rowFollow = el("div", "ahs-ref-row");
        const followToggle = el("label", "ahr-toggle ahs-toggle ahs-follow");
        const followBox = el("input");
        followBox.type = "checkbox";
        followBox.checked = follow;
        followBox.addEventListener("change", () => this.set("follow_reference", followBox.checked));
        followToggle.append(followBox, el("span", "ahr-switch"), el("span", "", "Length follows Video 1"));
        followToggle.title = "The final clip length follows Video 1. Tail frames padded during generation are trimmed after decoding.";

        const refPill = el("span", `ahs-status-pill is-${this.liveReference.status}`);
        refPill.append(el("span", "ahs-status-dot"), el("span", "", this.referencePillText()));
        refPill.title = this.liveReference.text || "";
        rowFollow.append(followToggle, refPill);

        const rowPad = el("div", "ahs-ref-row");
        const padToggle = el("label", "ahr-toggle ahs-toggle ahs-pad");
        const padBox = el("input");
        padBox.type = "checkbox";
        padBox.checked = !!this.value("pad_reference");
        padBox.disabled = refMissing;
        padBox.addEventListener("change", () => this.set("pad_reference", padBox.checked));
        padToggle.append(padBox, el("span", "ahr-switch"), el("span", "", "Keep reference video ending"));
        padToggle.classList.toggle("is-disabled", padBox.disabled);

        const detailBtn = el("button", "ahs-info-trigger");
        detailBtn.type = "button";
        detailBtn.setAttribute("aria-label", "Details about keeping the reference video ending");
        detailBtn.append(el("span", "", "Details"), exclamationIcon(14));
        detailBtn.addEventListener("pointerenter", () => this.showPopover(detailBtn));
        detailBtn.addEventListener("pointerleave", () => this.hidePopover());
        detailBtn.addEventListener("focus", () => this.showPopover(detailBtn));
        detailBtn.addEventListener("blur", () => this.hidePopover());
        detailBtn.addEventListener("click", event => {
            event.stopPropagation();
            if (this.popover && this.popoverAnchor === detailBtn) this.hidePopover();
            else this.showPopover(detailBtn);
        });
        rowPad.append(padToggle, detailBtn);
        reference.append(refHead, rowFollow, rowPad);

        // 3. 1st-pass pixels + 2nd-pass upscale (Standalone stacked card ABOVE aspect ratio, presets BEFORE right-aligned inputs!)
        const scaleCard = el("section", "ahs-section ahs-card ahs-param-stack");

        // Row 1: 1st-pass pixels (-0.1 / +0.1 + aligned MP input)
        const mpRow = el("div", `ahs-param-row${custom ? " is-dimmed" : ""}`);
        const mpLabel = el("div", "ahs-param-label");
        const mpStrong = el("strong");
        mpStrong.append(el("span", "", this.singlePass ? "Output pixels" : "1st-pass pixels"));
        if (!this.singlePass) mpStrong.append(el("span", "ahs-pass-tag", "P1"));
        mpLabel.append(mpStrong, el("small", "", custom ? "Ignored in custom width/height mode" : "Total pixel area, split by aspect ratio"));

        const mpControls = el("div", "ahs-param-controls");
        const mpChips = el("div", "ahs-chip-group");
        const mpField = this.unitNumberField("megapixels", "MP", {
            min: 0.1, max: 8, step: 0.01, digits: 2, aligned: true, label: "Pixel count (MP)", disabled: custom,
        });
        this.mpInput = mpField.input;
        const stepMp = delta => {
            const cur = Number(this.value("megapixels")) || 0.6;
            const next = Math.min(8, Math.max(0.1, Number((cur + delta).toFixed(2))));
            this.mpInput.value = mpField.formatVal(next);
            this.set("megapixels", next, false);
        };
        this.btnMpMinus = el("button", "ahs-chip", "-0.1");
        this.btnMpMinus.type = "button";
        this.btnMpMinus.title = "Minus 0.1 MP";
        this.btnMpMinus.addEventListener("click", () => stepMp(-0.1));
        this.btnMpPlus = el("button", "ahs-chip", "+0.1");
        this.btnMpPlus.type = "button";
        this.btnMpPlus.title = "Plus 0.1 MP";
        this.btnMpPlus.addEventListener("click", () => stepMp(0.1));
        mpChips.append(this.btnMpMinus, this.btnMpPlus);
        mpControls.append(mpChips, mpField.wrap);
        mpRow.append(mpLabel, mpControls);

        scaleCard.append(mpRow);
        if (!this.singlePass) scaleCard.append(this.upscaleRow());

        // 4. Aspect ratio (BELOW 2nd-pass upscale, pure aspect ratio + orientation + custom W×H drawer)
        const picture = el("section", "ahs-section ahs-card");
        picture.append(this.cardHead(
            "Aspect ratio",
            this.segmented("orientation", [["横", "Landscape"], ["竖", "Portrait"]], "Orientation",
                this.value("ratio") === "1:1" || custom),
        ));
        const tiles = el("div", "ahs-ratios");
        tiles.setAttribute("role", "radiogroup");
        tiles.setAttribute("aria-label", "Aspect ratio");
        for (const [name, long, short] of [...RATIOS, ["自定义", 4, 3]]) {
            const tile = el("button", "ahs-ratio");
            tile.type = "button";
            tile.setAttribute("role", "radio");
            tile.setAttribute("aria-checked", String(this.value("ratio") === name));
            const glyph = ratioGlyph(long, short, portrait && name !== "1:1");
            if (name === "自定义") glyph.classList.add("is-custom");
            const shown = portrait && name.includes(":") && name !== "1:1"
                ? name.split(":").reverse().join(":")
                : (name === "自定义" ? "Custom" : name);
            tile.append(
                glyph,
                el("span", "ahs-ratio-name", shown),
                el("small", "", RATIO_HINTS[name] || (name === "自定义" ? "W × H" : "\u00A0")),
            );
            tile.setAttribute("aria-label", name === "自定义" ? "Custom" : `Ratio ${shown}`);
            tile.dataset.ratio = name;
            tile.addEventListener("click", () => { if (this.value("ratio") !== name) this.set("ratio", name); });
            tiles.append(tile);
        }
        picture.append(tiles);

        if (custom) {
            const customBar = el("div", "ahs-custom-bar");
            const customInputs = el("div", "ahs-line");
            const cw = this.unitNumberField("custom_width", "W", {
                min: 64, max: 8192, step: 32, digits: 0, label: "Custom width",
            });
            const ch = this.unitNumberField("custom_height", "H", {
                min: 64, max: 8192, step: 32, digits: 0, label: "Custom height",
            });
            customInputs.append(cw.wrap, el("span", "ahs-times", "×"), ch.wrap);
            customBar.append(el("span", "ahs-custom-label", "Custom W × H (multiples of 32)"), customInputs);
            picture.append(customBar);
        }

        // 5. Live output HUD
        this.result = el("footer", "ahs-hud");
        this.hudP1 = el("span", "ahs-hud-val");
        this.hudP1Sub = el("span", "ahs-hud-sub");
        this.hudLen = el("span", "ahs-hud-val");
        this.hudLenSub = el("span", "ahs-hud-sub");

        const cell1 = el("div", this.singlePass ? "ahs-hud-cell is-hero" : "ahs-hud-cell");
        cell1.append(el("span", "ahs-hud-label", this.singlePass ? "Output size" : "1st-pass output"), this.hudP1, this.hudP1Sub);
        this.result.append(cell1);
        if (!this.singlePass) {
            this.hudP2 = el("span", "ahs-hud-val");
            this.hudP2Sub = el("span", "ahs-hud-sub");
            const cell2 = el("div", "ahs-hud-cell is-hero");
            cell2.append(el("span", "ahs-hud-label", "2nd-pass output"), this.hudP2, this.hudP2Sub);
            this.result.append(cell2);
        }
        const cell3 = el("div", "ahs-hud-cell");
        cell3.append(el("span", "ahs-hud-label", "Actual length"), this.hudLen, this.hudLenSub);
        this.result.append(cell3);

        this.root.append(duration, reference, scaleCard, picture, this.result);
        this.updateResult();
    }

    referencePillText() {
        const live = this.liveReference;
        if (live.status === "ready") return `${live.name || "Video 1"} · ${live.frames} frames`;
        if (live.status === "estimate") return `${live.name || "Video 1"} · ~${live.frames} frames`;
        if (live.status === "loading") return "Reading Video 1…";
        return live.label || (this.value("follow_reference") ? "Waiting for Video 1" : "Video 1 not enabled");
    }

    updateResult() {
        const [w, h] = planSize(
            this.value("ratio"),
            this.value("orientation"),
            this.value("megapixels"),
            this.value("custom_width"),
            this.value("custom_height"),
        );
        const upscale = Number(this.value("upscale")) || 1;
        const follow = !!this.value("follow_reference");
        const custom = this.value("ratio") === "自定义";
        const seconds = Number(this.value("seconds")) || 0;
        const mp = Number(this.value("megapixels")) || 0;

        // Button boundary states
        if (this.btnMinus1s) this.btnMinus1s.disabled = follow || seconds <= 0.2;
        if (this.btnPlus1s) this.btnPlus1s.disabled = follow || seconds >= 150;
        if (this.btnMpMinus) this.btnMpMinus.disabled = custom || mp <= 0.1;
        if (this.btnMpPlus) this.btnMpPlus.disabled = custom || mp >= 8.0;
        for (const btn of this.upButtons || []) {
            btn.setAttribute("aria-pressed", String(Math.abs(Number(btn.dataset.up) - upscale) < 1e-4));
        }

        // Frame readout (no redundant "24fps")
        const live = this.liveReference;
        let hudLenMain;
        let hudLenDetail;
        let badgeText;
        let badgeVideo = false;
        if (follow && live.status === "ready") {
            const frames = secondsToLength(live.frames / 24);
            badgeText = `${live.frames} → ${frames} frames`;
            badgeVideo = true;
            hudLenMain = `${frames} frames`;
            hudLenDetail = `${(frames / 24).toFixed(2)} s (trimmed back to ${live.frames} frames)`;
        } else if (follow && live.status === "estimate") {
            const frames = secondsToLength(live.frames / 24);
            badgeText = `~${live.frames} → ${frames} frames`;
            badgeVideo = true;
            hudLenMain = `~${frames} frames`;
            hudLenDetail = `${(frames / 24).toFixed(2)} s`;
        } else if (follow) {
            badgeText = "Follows Video 1";
            badgeVideo = true;
            hudLenMain = this.referencePillText();
            hudLenDetail = live.label ? "Computed from the decoded frame count at run time" : "";
        } else {
            const frames = secondsToLength(seconds);
            badgeText = `= ${frames} frames`;
            hudLenMain = `${frames} frames`;
            hudLenDetail = `${(frames / 24).toFixed(2)} s · 17n+5`;
        }

        if (this.durationBadge) {
            this.durationBadge.textContent = badgeText;
            this.durationBadge.classList.toggle("is-video", badgeVideo);
        }

        const actualMp = ((w * h) / (1024 * 1024)).toFixed(2);
        this.hudP1.textContent = `${w} × ${h}`;
        this.hudP1Sub.textContent = `Actual ${actualMp} MP · 32-aligned`;
        if (!this.singlePass) {
            const [w2, h2] = scaledSize(w, h, upscale);
            this.hudP2.textContent = `${w2} × ${h2}`;
            this.hudP2Sub.textContent = `${upscale.toFixed(2)}× upscale`;
        }
        this.hudLen.textContent = hudLenMain;
        this.hudLenSub.textContent = hudLenDetail;
    }
}
