const SPEED_FIELDS = [
    { name: "playback_speed", type: "combo" },
    {
        name: "playback_speed_custom",
        type: "number",
        min: 0.1,
        max: 1,
        step: 0.1,
        enabledWhen: { field: "playback_speed", equals: "custom" },
        disabledNote: "custom only",
    },
];

const OUTPUT_FIELDS = [
    { name: "save_enabled", type: "boolean" },
    {
        name: "save_preview_mp4",
        type: "boolean",
        enabledWhen: { field: "save_enabled", equals: true },
        disabledNote: "Enable saving first",
    },
    {
        name: "save_dtype",
        type: "combo",
        enabledWhen: { field: "save_enabled", equals: true },
        disabledNote: "Enable saving first",
    },
];

const IMAGE_SECTION = {
    id: "image",
    title: "Image processing",
    fields: [
        {
            name: "scale_percent",
            type: "presetNumber",
            presets: [100, 75, 50, 25],
            min: 10,
            max: 100,
            step: 1,
        },
    ],
};

export const MANAGER_V2_SETTINGS_SECTIONS = [
    { id: "source", title: "Video input & slow motion", fields: SPEED_FIELDS },
    {
        id: "segments",
        title: "Splitting rules",
        fields: [
            { name: "segment_duration", type: "number", min: 0.5, max: 120, step: 0.001 },
            { name: "motion_context_frames", type: "combo" },
            { name: "align_to_h3_grid", type: "boolean" },
        ],
    },
    IMAGE_SECTION,
    { id: "output", title: "Output & saving", fields: OUTPUT_FIELDS },
];

export const SMART_V2_SETTINGS_SECTIONS = [
    { id: "source", title: "Video input & slow motion", fields: SPEED_FIELDS },
    {
        id: "segments",
        title: "Shot detection & splitting",
        fields: [
            { name: "detection_sensitivity", type: "combo" },
            { name: "motion_context_frames", type: "combo" },
        ],
    },
    IMAGE_SECTION,
    { id: "output", title: "Output & saving", fields: OUTPUT_FIELDS },
];
