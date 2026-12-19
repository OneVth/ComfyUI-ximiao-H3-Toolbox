import { app } from "../../../scripts/app.js";
import { installManagerPanel } from "./h3lvm_manager_panel.js";
import { installSmartPanel } from "./h3lvm_smart.js";
import { createSourceControls } from "./source_preview.js";
import { createParameterPanel, hideParameterWidgets } from "./parameter_panel.js";
import { MANAGER_V2_SETTINGS_SECTIONS, SMART_V2_SETTINGS_SECTIONS } from "./v2_settings.js";

const MANAGER_V2 = "AmiaomiaoH3_H3 Long Video Manager v2";
const SMART_V2 = "AmiaomiaoH3_H3 Smart Split v2";

const LABELS = {
    video: "Video file (path)",
    custom_path: "Full local path (optional, takes priority)",
    segment_duration: "Clip duration (s)",
    detection_sensitivity: "Shot cut sensitivity",
    motion_context_frames: "Motion Context frames",
    segment_id: "Output clip number",
    scale_percent: "Scale %",
    align_to_h3_grid: "Align to H3 frame count (17n+5)",
    project_name: "📦 Project library",
    save_enabled: "Save to library",
    save_preview_mp4: "Generate MP4 preview",
    save_dtype: "Storage precision",
    playback_speed: "Reference video slow-motion rate",
    playback_speed_custom: "Custom slow-motion rate",
};

const TOOLTIPS = {
    segment_duration: "Clip duration already includes Motion Context; with slow motion it is measured on the slowed timeline.",
    detection_sensitivity: "Only affects shot cut detection; slow motion is applied before detection.",
    motion_context_frames: "Extra leading overlap frames kept for continuation clips, measured on the slowed timeline.",
    segment_id: "Selects the clip sent downstream; the other clips can still be saved to the project library.",
    scale_percent: "Scales frame by frame during streaming decode, without first producing a full-size video.",
    align_to_h3_grid: "When on, clips are cut to the 17n+5 frame counts H3 supports.",
    save_enabled: "Whether to write cut clips to the project library; keep on when running standalone.",
    save_preview_mp4: "Also generates a browser-playable MP4 when saving clips.",
    save_dtype: "int8 saves disk space; fp16 keeps the legacy float storage format.",
    playback_speed: "Slows down by repeating neighboring frames first, then detects shots or cuts; output stays 24fps, and audio is slowed in sync with atempo while keeping pitch.",
    playback_speed_custom: "Only used when the main option is custom; range 0.1–1.0, step 0.1.",
};

const OPTION_LABELS = {
    detection_sensitivity: {
        low: "Low (obvious hard cuts only)",
        medium: "Medium (default)",
        high: "High (cuts into more shots)",
    },
    motion_context_frames: {
        "0": "0 frames (no overlap)",
        "5": "5 frames",
        "22": "22 frames",
        "39": "39 frames",
        "56": "56 frames",
    },
    save_dtype: {
        int8: "int8 (half size, recommended)",
        fp16: "fp16 (legacy format, double size)",
    },
    playback_speed: {
        "1.0x": "1.0x (original speed, default)",
        "0.75x": "0.75x (slowed to 75%)",
        "0.5x": "0.5x (slowed to 50%)",
        custom: "custom (0.1~1.0x)",
    },
};

function prepareWidgets(node) {
    for (const widget of node.widgets ?? []) {
        if (LABELS[widget.name]) widget.label = LABELS[widget.name];
        if (TOOLTIPS[widget.name]) widget.tooltip = TOOLTIPS[widget.name];
        const options = OPTION_LABELS[widget.name];
        if (options && widget.options) {
            widget.options.getOptionLabel = value => options[String(value)] ?? String(value ?? "");
        }
        if (widget.name === "project_name" && widget.options) widget.options.hidden = true;
    }
}

app.registerExtension({
    name: "Amiaomiao.H3.H3.LVM.StreamNodesV2",
    async beforeRegisterNodeDef(nodeType, nodeData) {
        const isManager = nodeData.name === MANAGER_V2;
        const isSmart = nodeData.name === SMART_V2;
        if (!isManager && !isSmart) return;

        const originalCreated = nodeType.prototype.onNodeCreated;
        nodeType.prototype.onNodeCreated = function () {
            const result = originalCreated?.apply(this, arguments);
            prepareWidgets(this);
            const sections = isManager ? MANAGER_V2_SETTINGS_SECTIONS : SMART_V2_SETTINGS_SECTIONS;
            const lifetimeKey = isManager ? "_h3lvmManagerLifetime" : "_h3lvmSmartLifetime";
            const lifetime = this[lifetimeKey] ?? new AbortController();
            this[lifetimeKey] = lifetime;
            hideParameterWidgets(this, sections, ["segment_id"]);
            const source = createSourceControls(this);
            this._h3v2Source = source;
            const settings = createParameterPanel(this, {
                sections,
                labels: LABELS,
                tooltips: TOOLTIPS,
                optionLabels: OPTION_LABELS,
                signal: lifetime.signal,
            });
            this._h3v2Settings = settings;
            const leading = document.createElement("div");
            leading.className = "amiao-h3lvm-v2-leading";
            leading.append(source.element, settings.element);
            const options = {
                leading,
                leadingHeight: 48 + settings.minHeight,
            };
            if (isManager) installManagerPanel(this, options);
            else installSmartPanel(this, options);
            return result;
        };

        const originalConfigure = nodeType.prototype.configure;
        nodeType.prototype.configure = function (info) {
            const result = originalConfigure?.apply(this, arguments);
            this._h3v2Source?.refresh();
            this._h3v2Settings?.refresh();
            this._h3lvmRefreshProjects?.();
            this._h3lvmDeckRefresh?.();
            return result;
        };

        const originalExecuted = nodeType.prototype.onExecuted;
        nodeType.prototype.onExecuted = function (message) {
            const result = originalExecuted?.apply(this, arguments);
            this._h3lvmRefreshProjects?.();
            return result;
        };

        const originalRemoved = nodeType.prototype.onRemoved;
        nodeType.prototype.onRemoved = function () {
            this._h3v2Source?.close();
            this._h3lvmManagerLifetime?.abort();
            this._h3lvmSmartLifetime?.abort();
            return originalRemoved?.apply(this, arguments);
        };

        const originalConnectionsChange = nodeType.prototype.onConnectionsChange;
        nodeType.prototype.onConnectionsChange = function () {
            const result = originalConnectionsChange?.apply(this, arguments);
            this._h3v2Settings?.refresh();
            return result;
        };
    },
});
