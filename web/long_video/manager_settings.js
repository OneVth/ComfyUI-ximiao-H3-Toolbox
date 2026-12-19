export const MANAGER_SETTINGS_SECTIONS = [
    {
        id: "source",
        title: "Video input & slow motion",
        fields: [
            { name: "fps", type: "integer", min: 1, max: 240, step: 1 },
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
        ],
    },
    {
        id: "segments",
        title: "Splitting rules",
        fields: [
            { name: "segment_duration", type: "number", min: 0.5, max: 120, step: 0.001 },
            { name: "motion_context_frames", type: "combo" },
            { name: "align_to_h3_grid", type: "boolean" },
        ],
    },
    {
        id: "image",
        title: "Frame processing",
        fields: [
            {
                name: "scale_percent",
                type: "presetNumber",
                presets: [100, 75, 50, 25],
                min: 10,
                max: 100,
                step: 1,
            },
            { name: "person_crop", type: "boolean" },
            {
                name: "person_crop_expand_percent",
                type: "integer",
                min: 0,
                max: 100,
                step: 1,
                enabledWhen: { field: "person_crop", equals: true },
                disabledNote: "Enable crop first",
            },
        ],
    },
    {
        id: "output",
        title: "Output & saving",
        fields: [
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
        ],
    },
];
