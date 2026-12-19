import { app } from "../../../scripts/app.js";
import { api } from "../../../scripts/api.js";
import { addPanel } from "./dom_panel.js";

const NODE_NAME = "AmiaomiaoH3_H3 Video Compare Slider";
const PANEL_MIN_HEIGHT = 430;

const LABELS = {
    slider_position: "Initial split position",
    before_label: "Left label",
    after_label: "Right label",
    show_labels: "Show labels",
    loop: "Loop",
    muted: "Muted",
    audio_source: "Audio source",
    record_duration: "Record duration (s)",
    fps: "IMAGE frame rate",
};

function element(tag, className, text = "") {
    const item = document.createElement(tag);
    if (className) item.className = className;
    if (text) item.textContent = text;
    return item;
}

function icon(name) {
    const item = element("i", `pi pi-${name}`);
    item.setAttribute("aria-hidden", "true");
    return item;
}

function actionButton(text, title, iconName = "", className = "ahr-btn") {
    const item = element("button", `${className} amiao-h3-vc-button`);
    item.type = "button";
    item.title = title;
    item.setAttribute("aria-label", title);
    if (iconName) item.append(icon(iconName));
    if (text) item.append(element("span", "", text));
    return item;
}

function iconButton(iconName, title) {
    return actionButton("", title, iconName, "ahr-icon-btn");
}

function setButton(button, iconName, text, title) {
    button.replaceChildren(icon(iconName));
    if (text) button.append(element("span", "", text));
    button.title = title;
    button.setAttribute("aria-label", title);
}

function timeText(value) {
    const total = Math.max(0, Number(value) || 0);
    const minutes = Math.floor(total / 60);
    const seconds = Math.floor(total - minutes * 60);
    return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

function createCompareView(node) {
    const lifetime = new AbortController();
    const signal = lifetime.signal;
    const listen = (target, type, handler, options = {}) => {
        target.addEventListener(type, handler, { ...options, signal });
    };
    const widget = name => node.widgets?.find(item => item.name === name);
    const value = (name, fallback) => widget(name)?.value ?? fallback;
    const writeValue = (name, next) => {
        const target = widget(name);
        if (!target) return;
        target.value = next;
        node.setDirtyCanvas?.(true, true);
    };

    const root = element("div", "ahr amiao-h3-vc-root");
    const header = element("div", "ahr-header amiao-h3-vc-header");
    const title = element("strong", "ahr-title");
    title.append(icon("arrows-h"), element("span", "", "H3 Video Compare Slider"));
    const headerActions = element("div", "ahr-actions");
    const body = element("div", "ahr-body amiao-h3-vc-body");
    const toast = element("div", "ahr-toast");
    toast.setAttribute("role", "status");
    const stageHome = element("div", "amiao-h3-vc-stage-home");
    const stage = element("div", "amiao-h3-vc-stage");
    const before = document.createElement("video");
    const after = document.createElement("video");
    const afterLayer = element("div", "amiao-h3-vc-after-layer");
    const divider = element("div", "amiao-h3-vc-divider");
    const grip = element("div", "amiao-h3-vc-grip");
    grip.append(icon("arrows-h"));
    const beforeTag = element("div", "amiao-h3-vc-tag amiao-h3-vc-before-tag");
    const afterTag = element("div", "amiao-h3-vc-tag amiao-h3-vc-after-tag");
    const placeholder = element("div", "amiao-h3-vc-placeholder", "Run the node, or choose the two videos below");
    grip.tabIndex = 0;
    grip.setAttribute("role", "slider");
    grip.setAttribute("aria-label", "Compare split position");
    grip.setAttribute("aria-valuemin", "0");
    grip.setAttribute("aria-valuemax", "100");
    divider.appendChild(grip);
    afterLayer.appendChild(after);
    stage.append(before, afterLayer, divider, beforeTag, afterTag, placeholder);
    stageHome.appendChild(stage);

    for (const player of [before, after]) {
        player.className = "amiao-h3-vc-video";
        player.preload = "metadata";
        player.playsInline = true;
        player.disablePictureInPicture = true;
    }
    after.muted = true;

    const play = iconButton("play", "Play both videos in sync");
    const restart = iconButton("replay", "Restart both videos");
    const timeline = document.createElement("input");
    timeline.type = "range";
    timeline.min = "0";
    timeline.max = "0";
    timeline.step = "0.01";
    timeline.className = "amiao-h3-vc-range";
    const clock = element("span", "amiao-h3-vc-clock", "00:00 / 00:00");
    const loop = iconButton("sync", "Toggle loop");
    const mute = iconButton("volume-off", "Toggle the current audio source");
    const audioSource = element("div", "ahs-seg amiao-h3-vc-audio");
    audioSource.setAttribute("role", "radiogroup");
    audioSource.setAttribute("aria-label", "Audio source");
    const audioButtons = ["before", "after"].map(role => {
        const button = element("button", "", role === "before" ? "L" : "R");
        button.type = "button";
        button.dataset.role = role;
        button.setAttribute("role", "radio");
        audioSource.append(button);
        return button;
    });
    const fullscreen = iconButton("window-maximize", "Fullscreen compare; scroll to zoom");
    const toolbar = element("div", "amiao-h3-vc-toolbar");
    toolbar.append(play, restart, timeline, clock, loop, mute, audioSource);
    const toolbarHome = element("div", "amiao-h3-vc-toolbar-home");
    toolbarHome.appendChild(toolbar);

    const chooseBefore = actionButton("Choose", "Upload the before video from your computer", "upload");
    const chooseAfter = actionButton("Choose", "Upload the after video from your computer", "upload");
    const beforePicker = document.createElement("input");
    const afterPicker = document.createElement("input");
    for (const picker of [beforePicker, afterPicker]) {
        picker.type = "file";
        picker.accept = ".mp4,.mov,.webm,.mkv,.avi,.m4v,video/*";
        picker.hidden = true;
    }
    const beforeName = element("span", "amiao-h3-vc-source-name", "None selected");
    const afterName = element("span", "amiao-h3-vc-source-name", "None selected");
    const beforeSourceLabel = element("span", "amiao-h3-vc-source-label", "原视频");
    const afterSourceLabel = element("span", "amiao-h3-vc-source-label", "处理后");
    const beforeSource = element("div", "amiao-h3-vc-source is-before");
    const afterSource = element("div", "amiao-h3-vc-source is-after");
    beforeSource.append(icon("video"), beforeSourceLabel, beforeName, chooseBefore);
    afterSource.append(icon("video"), afterSourceLabel, afterName, chooseAfter);
    const fileStatus = element("div", "amiao-h3-vc-file-status");
    const fileRow = element("div", "amiao-h3-vc-file-row");
    fileRow.append(beforeSource, afterSource, beforePicker, afterPicker);

    const record = actionButton("Record", "Record the current split view as MP4", "circle-fill");
    const recordStatus = element("div", "amiao-h3-vc-record-status");
    headerActions.append(record, fullscreen);
    header.append(title, headerActions);

    const settings = element("div", "amiao-h3-vc-settings");
    const settingsGrid = element("div", "amiao-h3-vc-settings-grid");
    const settingField = (labelText, control) => {
        const field = element("label", "amiao-h3-vc-setting");
        field.append(element("span", "", labelText), control);
        return field;
    };
    const beforeLabelInput = document.createElement("input");
    const afterLabelInput = document.createElement("input");
    for (const [input, name] of [[beforeLabelInput, "before_label"], [afterLabelInput, "after_label"]]) {
        input.className = "ahr-name";
        input.type = "text";
        input.name = name;
        input.maxLength = 40;
    }
    const showLabelsInput = document.createElement("input");
    showLabelsInput.type = "checkbox";
    showLabelsInput.name = "show_labels";
    const showLabelsSwitch = element("span", "ahr-switch");
    const recordDurationInput = document.createElement("input");
    recordDurationInput.className = "ahr-number";
    recordDurationInput.type = "number";
    recordDurationInput.name = "record_duration";
    recordDurationInput.min = "0.5";
    recordDurationInput.max = "300";
    recordDurationInput.step = "0.5";
    const fpsInput = document.createElement("input");
    fpsInput.className = "ahr-number";
    fpsInput.type = "number";
    fpsInput.name = "fps";
    fpsInput.min = "1";
    fpsInput.max = "240";
    fpsInput.step = "0.1";
    settingsGrid.append(
        settingField("Left label", beforeLabelInput),
        settingField("Right label", afterLabelInput),
        settingField("Record duration (s)", recordDurationInput),
        settingField("IMAGE frame rate", fpsInput),
    );
    const labelToggle = element("label", "ahr-toggle amiao-h3-vc-label-toggle");
    labelToggle.append(showLabelsInput, showLabelsSwitch, element("span", "", "On-screen labels"));
    settings.append(settingsGrid);
    const sourceSection = element("section", "ahr-section is-video amiao-h3-vc-section");
    const sourceHead = element("div", "ahr-section-head");
    const sourceTitle = element("h3", "ahr-section-title");
    sourceTitle.append(element("span", "ahr-kind-dot"), element("span", "", "Compare sources"));
    sourceHead.append(sourceTitle, element("span", "ahr-count"), labelToggle);
    sourceSection.append(sourceHead, fileRow, fileStatus, recordStatus);
    const settingsSection = element("section", "ahr-section amiao-h3-vc-section");
    const settingsHead = element("div", "ahr-section-head");
    const settingsTitle = element("h3", "ahr-section-title");
    settingsTitle.append(icon("sliders-h"), element("span", "", "Output settings"));
    settingsHead.append(settingsTitle);
    settingsSection.append(settingsHead, settings);
    body.append(stageHome, toolbarHome, sourceSection, settingsSection);
    root.append(header, body, toast);

    let duration = 0;
    let splitPosition = 0.5;
    let syncFrame = 0;
    let splitDragging = false;
    let recorder = null;
    let recordTimer = 0;
    let recordFrame = 0;
    let overlay = null;
    let zoom = 1;
    let zoomOrigin = { x: 50, y: 50 };
    let zoomReadout = null;
    let destroyed = false;
    let toastTimer = 0;
    const temporaryUrls = new Set();

    function showToast(message, error = false) {
        clearTimeout(toastTimer);
        toast.textContent = message;
        toast.classList.toggle("is-error", error);
        toast.classList.add("is-visible");
        toastTimer = setTimeout(() => toast.classList.remove("is-visible"), 2600);
    }

    function mediaUrl(path) {
        return api.apiURL(`/amiaomiao_h3/lvm/video_compare/media?path=${encodeURIComponent(path)}`);
    }

    function sourceLabel(role) {
        const fallback = role === "after" ? "处理后" : "原视频";
        return String(value(`${role}_label`, fallback) || fallback);
    }

    function applyAudioState() {
        const source = value("audio_source", "before") === "after" ? "after" : "before";
        const muted = Boolean(value("muted", true));
        before.muted = muted || source !== "before";
        after.muted = muted || source !== "after";
        const label = sourceLabel(source);
        for (const button of audioButtons) {
            const active = button.dataset.role === source;
            button.setAttribute("aria-checked", String(active));
            button.title = `Play ${sourceLabel(button.dataset.role)} audio`;
        }
        setButton(mute, muted ? "volume-off" : "volume-up", "", muted ? `Unmute ${label} audio` : `Mute ${label} audio`);
        mute.setAttribute("aria-pressed", String(muted));
    }

    function applySettings() {
        const labelsVisible = Boolean(value("show_labels", true));
        beforeTag.textContent = sourceLabel("before");
        afterTag.textContent = sourceLabel("after");
        beforeSourceLabel.textContent = beforeTag.textContent;
        afterSourceLabel.textContent = afterTag.textContent;
        chooseBefore.title = `Choose ${beforeTag.textContent} from your computer`;
        chooseAfter.title = `Choose ${afterTag.textContent} from your computer`;
        beforeTag.hidden = !labelsVisible;
        afterTag.hidden = !labelsVisible;
        const looping = Boolean(value("loop", true));
        loop.setAttribute("aria-pressed", String(looping));
        loop.title = looping ? "Disable loop" : "Enable loop";
        loop.setAttribute("aria-label", loop.title);
        applyAudioState();
        if (document.activeElement !== beforeLabelInput) beforeLabelInput.value = beforeTag.textContent;
        if (document.activeElement !== afterLabelInput) afterLabelInput.value = afterTag.textContent;
        showLabelsInput.checked = labelsVisible;
        if (document.activeElement !== recordDurationInput) recordDurationInput.value = String(value("record_duration", 5));
        if (document.activeElement !== fpsInput) fpsInput.value = String(value("fps", 24));
        setSplit(value("slider_position", 0.5), false);
    }

    function setSplit(raw, save) {
        const position = Math.max(0, Math.min(1, Number(raw) || 0));
        splitPosition = position;
        const percent = position * 100;
        afterLayer.style.clipPath = `inset(0 0 0 ${percent}%)`;
        divider.style.left = `${percent}%`;
        grip.setAttribute("aria-valuenow", String(Math.round(percent)));
        if (save) writeValue("slider_position", Math.round(position * 100) / 100);
    }

    function updateClock() {
        const current = Math.max(0, Math.min(duration || Infinity, Number(before.currentTime) || 0));
        if (document.activeElement !== timeline) timeline.value = String(current);
        clock.textContent = `${timeText(current)} / ${timeText(duration)}`;
    }

    function updateDuration() {
        const lengths = [before.duration, after.duration]
            .map(Number)
            .filter(item => Number.isFinite(item) && item > 0);
        duration = lengths.length ? Math.min(...lengths) : 0;
        timeline.max = String(duration);
        updateClock();
    }

    function seek(raw) {
        const target = Math.max(0, Math.min(duration || Number(raw) || 0, Number(raw) || 0));
        try {
            before.currentTime = target;
            after.currentTime = target;
        } catch {
            return;
        }
        updateClock();
    }

    function pause() {
        before.pause();
        after.pause();
        setButton(play, "play", "", "Play both videos in sync");
        cancelAnimationFrame(syncFrame);
        syncFrame = 0;
    }

    function synchronize() {
        if (before.paused || destroyed) {
            syncFrame = 0;
            return;
        }
        if (duration > 0 && before.currentTime >= duration - 0.03) {
            if (value("loop", true)) {
                seek(0);
            } else {
                seek(duration);
                pause();
                return;
            }
        }
        if (Math.abs(after.currentTime - before.currentTime) > 0.075) {
            try {
                after.currentTime = before.currentTime;
            } catch {
                // The next frame retries after metadata has loaded.
            }
        }
        if (after.playbackRate !== before.playbackRate) {
            after.playbackRate = before.playbackRate;
        }
        updateClock();
        syncFrame = requestAnimationFrame(synchronize);
    }

    async function startPlayback() {
        if (!before.src || !after.src) return false;
        if (duration > 0 && before.currentTime >= duration - 0.03) seek(0);
        applyAudioState();
        try {
            after.currentTime = before.currentTime;
            await Promise.all([before.play(), after.play()]);
            setButton(play, "pause", "", "Pause both videos");
            if (!syncFrame) syncFrame = requestAnimationFrame(synchronize);
            return true;
        } catch (error) {
            pause();
            fileStatus.textContent = `Playback failed: ${error?.message || error}`;
            showToast(fileStatus.textContent, true);
            return false;
        }
    }

    function clearPlayer(player) {
        player.pause();
        player.removeAttribute("src");
        player.load();
    }

    function load(items = [], settings = {}) {
        const beforeInfo = items.find(item => item?.role === "before") || items[0];
        const afterInfo = items.find(item => item?.role === "after") || items[1];
        if (!beforeInfo?.path || !afterInfo?.path) return;
        pause();
        for (const name of [
            "slider_position", "before_label", "after_label", "show_labels",
            "loop", "muted", "audio_source", "record_duration", "fps",
        ]) {
            if (settings[name] !== undefined) writeValue(name, settings[name]);
        }
        duration = 0;
        timeline.max = "0";
        timeline.value = "0";
        before.src = mediaUrl(beforeInfo.path);
        after.src = mediaUrl(afterInfo.path);
        before.load();
        after.load();
        placeholder.hidden = true;
        beforeName.textContent = beforeInfo.name || sourceLabel("before");
        afterName.textContent = afterInfo.name || sourceLabel("after");
        beforeName.title = beforeName.textContent;
        afterName.title = afterName.textContent;
        fileStatus.classList.remove("amiao-h3-vc-error");
        fileStatus.textContent = "";
        applySettings();
    }

    function previewSelected() {
        const beforePath = String(value("before_selected", "") || "");
        const afterPath = String(value("after_selected", "") || "");
        if (beforePath && afterPath) {
            load([
                { role: "before", path: beforePath, name: beforePath.split(/[\\/]/).pop() },
                { role: "after", path: afterPath, name: afterPath.split(/[\\/]/).pop() },
            ]);
        }
    }

    function setZoom(next, x = zoomOrigin.x, y = zoomOrigin.y) {
        zoom = Math.max(1, Math.min(6, Number(next) || 1));
        zoomOrigin = {
            x: Math.max(0, Math.min(100, Number(x) || 0)),
            y: Math.max(0, Math.min(100, Number(y) || 0)),
        };
        for (const player of [before, after]) {
            player.style.transform = `scale(${zoom})`;
            player.style.transformOrigin = `${zoomOrigin.x}% ${zoomOrigin.y}%`;
        }
        if (zoomReadout) zoomReadout.textContent = `${Math.round(zoom * 100)}%`;
    }

    function closeFullscreen(exitNative = true) {
        if (!overlay) return;
        const current = overlay;
        overlay = null;
        if (exitNative && document.fullscreenElement === current) {
            document.exitFullscreen?.().catch(() => {});
        }
        stageHome.appendChild(stage);
        toolbarHome.appendChild(toolbar);
        stage.classList.remove("amiao-h3-vc-stage-fullscreen");
        current.remove();
        setButton(fullscreen, "window-maximize", "", "Fullscreen compare; scroll to zoom");
        zoomReadout = null;
        setZoom(1, 50, 50);
    }

    function openFullscreen() {
        if (overlay) return;
        overlay = element("div", "ahr amiao-h3-vc-overlay");
        const header = element("div", "amiao-h3-vc-overlay-header");
        const title = element("strong", "ahr-title");
        title.append(icon("arrows-h"), element("span", "", "H3 Video Compare Slider"));
        const tools = element("div", "ahr-actions amiao-h3-vc-overlay-tools");
        zoomReadout = element("span", "amiao-h3-vc-zoom", "100%");
        const reset = iconButton("refresh", "Reset zoom to 100%");
        const close = iconButton("times", "Back to the ComfyUI node");
        tools.append(zoomReadout, reset, close);
        header.append(title, tools);
        overlay.append(header, stage, toolbar);
        stage.classList.add("amiao-h3-vc-stage-fullscreen");
        document.body.appendChild(overlay);
        setButton(fullscreen, "window-minimize", "", "Exit fullscreen");
        listen(reset, "click", () => setZoom(1, 50, 50));
        listen(close, "click", () => closeFullscreen());
        overlay.requestFullscreen?.().catch(() => {});
    }

    function drawContained(context, player, width, height) {
        if (!player.videoWidth || !player.videoHeight) return;
        const scale = Math.min(width / player.videoWidth, height / player.videoHeight);
        const drawWidth = player.videoWidth * scale;
        const drawHeight = player.videoHeight * scale;
        context.drawImage(
            player,
            (width - drawWidth) / 2,
            (height - drawHeight) / 2,
            drawWidth,
            drawHeight,
        );
    }

    function paintRecording(context, width, height) {
        context.fillStyle = "#050505";
        context.fillRect(0, 0, width, height);
        drawContained(context, before, width, height);
        const position = splitPosition;
        context.save();
        context.beginPath();
        context.rect(width * position, 0, width * (1 - position), height);
        context.clip();
        drawContained(context, after, width, height);
        context.restore();
        context.strokeStyle = "#ffffff";
        context.lineWidth = Math.max(2, width / 700);
        context.beginPath();
        context.moveTo(width * position, 0);
        context.lineTo(width * position, height);
        context.stroke();
        if (value("show_labels", true)) {
            context.font = "700 22px Arial, sans-serif";
            const left = beforeTag.textContent;
            const right = afterTag.textContent;
            context.fillStyle = "rgba(0,0,0,.7)";
            context.fillRect(12, 12, context.measureText(left).width + 20, 34);
            context.fillRect(width - context.measureText(right).width - 32, 12, context.measureText(right).width + 20, 34);
            context.fillStyle = "#ffffff";
            context.fillText(left, 22, 37);
            context.fillText(right, width - context.measureText(right).width - 22, 37);
        }
    }

    function stopCapture(stream) {
        for (const track of stream?.getTracks?.() || []) track.stop();
    }

    function stopRecording() {
        const active = recorder;
        if (!active) return;
        clearTimeout(recordTimer);
        cancelAnimationFrame(recordFrame);
        if (active.state !== "inactive") {
            try {
                active.stop();
            } catch {
                if (recorder === active) recorder = null;
            }
        }
        stopCapture(active.stream);
        pause();
        record.disabled = false;
        setButton(record, "circle-fill", "Record", "Record the current split view as MP4");
        record.classList.remove("amiao-h3-vc-record");
        recordStatus.textContent = "Finalizing the recording…";
    }

    function startRecording() {
        if (recorder || !before.src || !after.src) return;
        if (before.readyState < 2 || after.readyState < 2
                || !before.videoWidth || !after.videoWidth) {
            recordStatus.textContent = "The videos have not finished loading; wait a moment before recording.";
            showToast(recordStatus.textContent, true);
            return;
        }
        const canvas = document.createElement("canvas");
        const sourceWidth = before.videoWidth;
        const sourceHeight = before.videoHeight;
        const scale = Math.min(1, 1920 / Math.max(sourceWidth, sourceHeight));
        canvas.width = Math.max(2, Math.round(sourceWidth * scale / 2) * 2);
        canvas.height = Math.max(2, Math.round(sourceHeight * scale / 2) * 2);
        const context = canvas.getContext("2d");
        if (!context || typeof canvas.captureStream !== "function" || typeof MediaRecorder === "undefined") {
            recordStatus.textContent = "This browser does not support recording; use the latest Chrome or Edge.";
            return;
        }
        const stream = canvas.captureStream(30);
        const mimeType = ["video/webm;codecs=vp9", "video/webm;codecs=vp8", "video/webm"]
            .find(type => MediaRecorder.isTypeSupported(type));
        if (!mimeType) {
            stopCapture(stream);
            recordStatus.textContent = "This browser does not support recording; use the latest Chrome or Edge.";
            return;
        }
        const chunks = [];
        let failed = false;
        let failureMessage = "";
        try {
            recorder = new MediaRecorder(stream, {
                mimeType,
                videoBitsPerSecond: 8_000_000,
            });
        } catch (error) {
            stopCapture(stream);
            recordStatus.textContent = `Cannot start recording: ${error?.message || error}`;
            return;
        }
        const active = recorder;
        active.ondataavailable = event => {
            if (event.data.size) chunks.push(event.data);
        };
        active.onerror = event => {
            failed = true;
            failureMessage = event.error?.message || "Browser recording failed.";
            stopRecording();
        };
        active.onstop = async () => {
            stopCapture(active.stream);
            if (recorder === active) recorder = null;
            clearTimeout(recordTimer);
            cancelAnimationFrame(recordFrame);
            record.disabled = false;
            setButton(record, "circle-fill", "Record", "Record the current split view as MP4");
            record.classList.remove("amiao-h3-vc-record");
            if (destroyed || failed) {
                chunks.length = 0;
                if (failed && !destroyed) recordStatus.textContent = `Recording failed: ${failureMessage}`;
                return;
            }
            const blob = new Blob(chunks, { type: mimeType });
            chunks.length = 0;
            recordStatus.textContent = "Saving MP4 to ComfyUI output…";
            try {
                const form = new FormData();
                form.append("file", blob, "h3-video-compare.webm");
                const response = await api.fetchApi("/amiaomiao_h3/lvm/video_compare/recording", {
                    method: "POST",
                    body: form,
                    signal,
                });
                const data = await response.json();
                if (!response.ok || !data.ok) throw new Error(data.error || "Save failed");
                const link = element("a", "amiao-h3-vc-download", `Download MP4 (${data.name})`);
                link.href = mediaUrl(data.path);
                link.download = data.name;
                recordStatus.replaceChildren(link);
            } catch (error) {
                if (destroyed) return;
                const url = URL.createObjectURL(blob);
                temporaryUrls.add(url);
                const link = element("a", "amiao-h3-vc-download amiao-h3-vc-error", "MP4 save failed; download the temporary WebM");
                link.href = url;
                link.download = "h3-video-compare.webm";
                recordStatus.replaceChildren(link);
                console.error("[H3 Video Compare] recording save failed:", error);
            }
        };
        try {
            active.start(1000);
        } catch (error) {
            recorder = null;
            stopCapture(stream);
            recordStatus.textContent = `Cannot start recording: ${error?.message || error}`;
            return;
        }
        record.disabled = false;
        setButton(record, "stop-circle", "Stop", "Stop recording");
        record.classList.add("amiao-h3-vc-record");
        recordStatus.textContent = "Recording; you can drag the divider";
        void startPlayback().then(playing => {
            if (!playing && recorder === active) {
                failed = true;
                failureMessage = "Video playback failed; recording stopped.";
                stopRecording();
            }
        });
        const started = performance.now();
        const durationMs = Math.max(500, Number(value("record_duration", 5)) * 1000);
        const paint = () => {
            paintRecording(context, canvas.width, canvas.height);
            if (recorder === active && performance.now() - started < durationMs) {
                recordFrame = requestAnimationFrame(paint);
            }
        };
        paint();
        recordTimer = setTimeout(stopRecording, durationMs);
    }

    async function upload(file, role) {
        if (!file) return;
        fileStatus.classList.remove("amiao-h3-vc-error");
        fileStatus.textContent = `Uploading ${file.name}…`;
        const form = new FormData();
        form.append("video", file, file.name);
        try {
            const response = await api.fetchApi("/amiaomiao_h3/lvm/video_compare/upload", {
                method: "POST",
                body: form,
                    signal,
            });
            const data = await response.json();
            if (!response.ok || !data.ok || !data.path) {
                throw new Error(data.error || `HTTP ${response.status}`);
            }
            writeValue(role === "before" ? "before_selected" : "after_selected", data.path);
            previewSelected();
        } catch (error) {
            if (destroyed) return;
            fileStatus.classList.add("amiao-h3-vc-error");
            fileStatus.textContent = `Upload failed: ${error?.message || error}`;
            showToast(fileStatus.textContent, true);
        }
    }

    listen(stage, "pointerdown", event => {
        splitDragging = true;
        stage.setPointerCapture?.(event.pointerId);
        const rect = stage.getBoundingClientRect();
        if (rect.width) setSplit((event.clientX - rect.left) / rect.width, true);
    });
    listen(stage, "pointermove", event => {
        if (!splitDragging) return;
        const rect = stage.getBoundingClientRect();
        if (rect.width) setSplit((event.clientX - rect.left) / rect.width, true);
    });
    listen(stage, "pointerup", event => {
        splitDragging = false;
        stage.releasePointerCapture?.(event.pointerId);
    });
    listen(stage, "pointercancel", () => { splitDragging = false; });
    listen(stage, "wheel", event => {
        if (!overlay) return;
        event.preventDefault();
        const rect = stage.getBoundingClientRect();
        const x = rect.width ? (event.clientX - rect.left) / rect.width * 100 : 50;
        const y = rect.height ? (event.clientY - rect.top) / rect.height * 100 : 50;
        setZoom(zoom * (event.deltaY < 0 ? 1.12 : 1 / 1.12), x, y);
    }, { passive: false });
    listen(grip, "keydown", event => {
        let next = splitPosition;
        if (event.key === "ArrowLeft") next -= 0.01;
        else if (event.key === "ArrowRight") next += 0.01;
        else if (event.key === "Home") next = 0;
        else if (event.key === "End") next = 1;
        else return;
        event.preventDefault();
        setSplit(next, true);
    });
    listen(timeline, "input", () => seek(timeline.value));
    listen(play, "click", () => before.paused ? startPlayback() : pause());
    listen(restart, "click", () => {
        const resume = !before.paused;
        seek(0);
        if (resume) void startPlayback();
    });
    listen(mute, "click", () => {
        const next = !Boolean(value("muted", true));
        writeValue("muted", next);
        applySettings();
    });
    for (const button of audioButtons) {
        listen(button, "click", () => {
            writeValue("audio_source", button.dataset.role);
            applyAudioState();
        });
    }
    listen(loop, "click", () => {
        writeValue("loop", !Boolean(value("loop", true)));
        applySettings();
    });
    listen(beforeLabelInput, "input", () => {
        writeValue("before_label", beforeLabelInput.value);
        applySettings();
    });
    listen(afterLabelInput, "input", () => {
        writeValue("after_label", afterLabelInput.value);
        applySettings();
    });
    listen(showLabelsInput, "change", () => {
        writeValue("show_labels", showLabelsInput.checked);
        applySettings();
    });
    listen(recordDurationInput, "change", () => {
        writeValue("record_duration", Number(recordDurationInput.value));
    });
    listen(fpsInput, "change", () => {
        writeValue("fps", Number(fpsInput.value));
    });
    listen(record, "click", () => recorder ? stopRecording() : startRecording());
    listen(fullscreen, "click", () => overlay ? closeFullscreen() : openFullscreen());
    listen(chooseBefore, "click", () => beforePicker.click());
    listen(chooseAfter, "click", () => afterPicker.click());
    listen(beforePicker, "change", () => upload(beforePicker.files?.[0], "before"));
    listen(afterPicker, "change", () => upload(afterPicker.files?.[0], "after"));
    listen(before, "loadedmetadata", updateDuration);
    listen(after, "loadedmetadata", updateDuration);
    listen(before, "ended", () => {
        if (value("loop", true)) {
            seek(0);
            void startPlayback();
        } else {
            pause();
        }
    });
    listen(document, "fullscreenchange", () => {
        if (overlay && document.fullscreenElement !== overlay) closeFullscreen(false);
    });
    for (const player of [before, after]) {
        listen(player, "error", () => {
            placeholder.textContent = "Failed to read the video; check the file format or the ComfyUI console";
            placeholder.hidden = false;
        });
    }

    applySettings();
    return {
        root,
        applySettings,
        previewSelected,
        load,
        destroy() {
            destroyed = true;
            clearTimeout(toastTimer);
            closeFullscreen();
            if (recorder) stopRecording();
            pause();
            clearPlayer(before);
            clearPlayer(after);
            for (const url of temporaryUrls) URL.revokeObjectURL(url);
            temporaryUrls.clear();
            lifetime.abort();
        },
    };
}

try {
    for (const [id, path] of [
        ["amiaomiao-h3-refs-style", "../refs/refs.css?v=20261207c"],
        ["amiaomiao-h3-videocompare-styles", "./video_compare.css"],
    ]) {
        if (document.getElementById(id)) continue;
        const link = document.createElement("link");
        link.id = id;
        link.rel = "stylesheet";
        link.href = new URL(path, import.meta.url).href;
        document.head.appendChild(link);
    }
} catch (error) {
    console.warn("[H3 Video Compare] CSS injection failed:", error);
}

app.registerExtension({
    name: "Amiaomiao.H3.H3.LongVideoManager.VideoCompare",
    async beforeRegisterNodeDef(nodeType, nodeData) {
        if (nodeData.name !== NODE_NAME) return;
        const originalCreate = nodeType.prototype.onNodeCreated;
        const originalConfigure = nodeType.prototype.onConfigure;
        const originalExecuted = nodeType.prototype.onExecuted;
        const originalRemoved = nodeType.prototype.onRemoved;

        nodeType.prototype.onNodeCreated = function () {
            const result = originalCreate?.apply(this, arguments);
            this.serialize_widgets = true;
            this.size = [
                Math.max(620, this.size?.[0] || 0),
                Math.max(620, this.size?.[1] || 0),
            ];
            const view = createCompareView(this);
            this._h3VideoCompare = view;
            addPanel(this, "h3_video_compare_panel", view.root, PANEL_MIN_HEIGHT);
            for (const item of this.widgets || []) {
                if (LABELS[item.name]) {
                    item.label = LABELS[item.name];
                    item.options = item.options || {};
                    item.options.hidden = true;
                    item.serialize = true;
                }
                if (item.name === "before_selected" || item.name === "after_selected") {
                    item.options = item.options || {};
                    item.options.hidden = true;
                    item.serialize = true;
                    continue;
                }
                const callback = item.callback;
                item.callback = function () {
                    const callbackResult = callback?.apply(this, arguments);
                    view.applySettings();
                    return callbackResult;
                };
            }
            return result;
        };

        nodeType.prototype.onConfigure = function () {
            const result = originalConfigure?.apply(this, arguments);
            this._h3VideoCompare?.applySettings();
            this._h3VideoCompare?.previewSelected();
            return result;
        };

        nodeType.prototype.onExecuted = function (message) {
            const result = originalExecuted?.apply(this, arguments);
            const output = message?.output || message?.ui || message || {};
            this._h3VideoCompare?.load(
                output.h3_video_compare || [],
                output.h3_video_compare_settings || {},
            );
            return result;
        };

        nodeType.prototype.onRemoved = function () {
            this._h3VideoCompare?.destroy();
            this._h3VideoCompare = null;
            return originalRemoved?.apply(this, arguments);
        };
    },
});
