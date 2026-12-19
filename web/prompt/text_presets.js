import { FIELDS } from "./state.js";

export const FIELD_NAMES = ["参考定义", "摘要", "保留分析", "详细描述", "环境声", "背景配乐"];
export function referenceCategory(path, placeholder = "", before = "", after = "") {
    if (placeholder.includes("@主体")) return "subject";
    if (placeholder.includes("@音频")) return "audio";
    if (placeholder.includes("@图片")) return "image";
    if (placeholder.includes("@视频")) return "video";
    if (["overall_soundscape", "non_diegetic_music"].includes(path)) return "audio";
    if (path === "subject_definitions" && (placeholder.includes("@素材")
        || /^<Subject\s+\d+>[^。\n]*$/.test(before.trim()))) return "visual";
    if (path === "retention_analysis") {
        const line = before + placeholder + after;
        if (/选择音频关系|选上方音频关系/.test(line)) return "audio";
        if (/选择可视关系|选上方可视关系/.test(line)) return "visible";
    }
    return "all";
}
export const BUTTON_LABELS = {
    "Subject +": "Add subject", "Multi-source roles": "Combine references",
    "Edit source": "Video to edit", "Continuation source": "Video to continue", "Video structure": "Camera & pacing ref",
    "Audio reuse": "Use original audio", "Visual analysis": "Visual keep & change", "Audio analysis": "Audio copy & reference",
    "Voice binding": "Reference character voice",
    "Shot +": "Add a shot", "Track lyrics": "Sync lyrics to picture", "Physical SFX": "Action sound effects",
    "Sound event": "Time a sound effect", "Attribute transfer": "Apply trait to another subject", "Weak reference": "Loose feel only",
    "Audio reference": "Reference sound traits", "Copy audio": "Use original ambience/SFX", "Reference audio": "Reference ambience/SFX",
    "Copy music": "Use original music", "Reference music": "Reference music style", "Silent throughout": "No ambient sound",
};
export const BUTTON_HELP = {
    "Subject +": "Defines a character, object or scene. Several images or videos can describe the same subject together.",
    "Multi-source roles": "Different features of one subject come from different references, e.g. appearance from image A and motion from video B.",
    "First frame": "Use this image as the picture at the start of a shot.",
    "Keyframe": "Specifies the picture state at a given moment; it can also sit between the start and the end.",
    "Last frame": "Have a shot end on the pose and composition of this image.",
    "Composition / storyboard": "References character placement, shot size or shot order without requiring the whole image to appear as is.",
    "Edit source": "Modifies characters, background or other content in an existing video; states which video is being modified.",
    "Continuation source": "Continues generating from the end of an existing video; states its final character position and motion state.",
    "Video structure": "References how the video moves the camera, when it cuts, and how fast it is paced.",
    "Audio reuse": "Directly uses the full track, a segment, or one sound layer of the original recording.",
    "Audio reference": "References voice, music style or rhythm to generate new sound, without copying the original recording.",
    "Voice binding": "Binds an audio voice to a defined subject. After you pick a subject it keeps its existing S number or gets the next one; the node does not reorder by final dialogue order. Afterwards, check against the order of first actual speech; S numbers need not match Subject numbers.",
    "Character uses original voice": "Assigns the original recording as the character's dialogue or singing; click the usage in the sentence to choose speaking or singing. Choose audio reuse in the summary; choose partially_copy when copying only the vocal layer or a segment, and fully_copy only when the complete recording is the entire final track. Write the exact original lines or lyrics in the detailed description; the node does not transcribe, extract vocals or guarantee accurate lip sync. Re-performing with a different voice is audio reference. The S number keeps an existing binding or gets the next one; review it against the order of first actual speech.",
    "Goal overview": "States in one sentence what the video shows overall. The sentence pattern depends on the selected tasks.",
    "Add reference purpose": "Appends one reference-purpose statement, e.g. image A for appearance and video B for camera work; can be added repeatedly.",
    "Visual analysis": "States in which shots a subject or frame reference appears, and which features are kept or changed.",
    "Audio analysis": "States whether the sound is copied directly or only referenced for voice, rhythm and similar traits.",
    "Shot +": "Adds a new shot sentence after the current highest shot number.",
    "Fill planned shots": "Adds the missing shots up to the shot count in this bar, keeping existing text; each shot gets its own paragraph.",
    "Overall style": "Adds the overall art style, lighting, colour and materials at the very top of the detailed description; only needed once.",
    "Dialogue": "Uses <Subject N> (Sx) to mark the character who actually speaks, with the full line inside <d>[Chinese] ...</d>. Auto numbering is only an editing aid; review it against the order of first actual speech, and an off-screen voice of the same character keeps the same S number.",
    "Off-screen / narration": "The voice comes from off screen or a narrator; characters on screen do not lip-sync to it.",
    "Track lyrics": "Anchors a picture event to an actual lyric line, e.g. turning or cutting when that line is sung.",
    "First-frame ref": "States in the shot body which image the shot starts from and how it moves afterwards.",
    "Keyframe ref": "Specifies in the shot body the reference image for a given moment.",
    "Last-frame ref": "States in the shot body how the motion arrives at the specified ending picture.",
    "Video ref": "States which part of the reference video's motion, camera work or cutting is carried over.",
    "Audio ref": "States when a sound is used and whether it copies the original or references its traits.",
    "Sound event": "Ties a sound effect to a specific moment or action, e.g. a footstep sound when the foot lands.",
    "On-screen text": "Enters text that must actually be shown on a sign, screen or similar surface.",
    "Ambient sound": "Describes the continuous background sound of the scene, e.g. rain, insects or distant traffic.",
    "Physical SFX": "Describes sounds produced by actions, e.g. fabric rustle, impacts or footsteps.",
    "Copy audio": "Directly uses the ambience or sound effects from the reference recording and states the range of use.",
    "Reference audio": "References the sound character of the original audio to generate new sound suited to the current scene.",
    "Silent throughout": "Writes N/A into the ambient sound section; whether music is used is still decided by the background music section.",
    "Background music": "Describes the background music the audience hears, including instruments, rhythm and dynamics.",
    "Copy music": "Directly uses the full score or a specified segment from the reference audio.",
    "Reference music": "References the style, instruments or rhythm of the original score to generate new music.",
    "No music": "Writes N/A into the background music section; does not affect ambience or dialogue.",
    "Generate from keyframes": "Generates the video with the specified first frame, keyframe or last frame as picture targets.",
    "Generate from references": "Generates the video using the characters, scenes or other features defined by the references.",
    "Edit existing video": "Modifies the provided video, e.g. replacing a character or background, and states what is kept.",
    "Continue a video": "Continues with new events that follow the end of the source video.",
    "Use original audio": "Uses the recording itself; can be combined with picture generation, video editing and other tasks.",
    "Reference audio traits": "Only references sound traits to generate new sound; can be combined with picture tasks.",
    "fully_preserved": "Fully keeps the role and features defined by this tag. For example, after defining a character's appearance and outfit, keeping them while adding a turning motion still fits here; it does not mean pixel-identical or a numeric weight.",
    "partially_preserved": "The original definition is still used, but some defined features change or are only partly kept; state what is kept and what changes. Adding an action alone is not partial preservation.",
    "attribute_transfer": "Transfers a specific feature of the reference to another identifiable target. You must state the source, the transferred attribute and the target tag; ordinary referencing should not all use this.",
    "weak_reference": "Only borrows the general style, composition, mood or a similar feel.",
    "fully_copy": "The complete source audio is the entire final track of the target video. If you copy only a segment or one layer, or add, remove or alter sound, use partially_copy.",
    "partially_copy": "Copies only some segments or sound layers, or adds, removes or alters other sound.",
    "reference": "Does not copy the recording; only references sound traits such as voice, rhythm and music style.",
    "Speaker": "Inserts a single speaker marker, e.g. (S1). For ordinary character dialogue, prefer the Dialogue pattern, which fills it in automatically.",
    "Multiple speakers": "Lists the numbers when several people speak at once, e.g. (S1,S2).",
    "Line or lyrics": "Inserts the marker for text that is actually spoken or sung.",
    "Cross-cut continuity": "Inserts the <scenetrans> marker entry. Cross-shot dialogue must be written per the official basic guide together with the surrounding shots and a continuity description; clicking does not generate the full embedded syntax.",
    "End cutoff": "Inserts the <cutoff> marker entry. Used for content cut off when the video ends; complete the context per the official basic guide; it does not mean ending all action or sound early.",
    "Unclear": "Marks speech that cannot be made out.",
    "Format markers": "Inserts format markers for lines, speakers, cross-cuts and so on.",
};
export const TASK_TYPES = [
    ["Generate from keyframes", "keyframe completion"], ["Generate from references", "reference generation"],
    ["Edit existing video", "video editing"], ["Continue a video", "video continuation"],
    ["Use original audio", "audio reuse"], ["Reference audio traits", "audio reference"],
];
export const VISUAL_RELATIONS = [
    ["Fully preserved", "fully_preserved"], ["Partially preserved", "partially_preserved"],
    ["Attribute transfer", "attribute_transfer"], ["Weak reference", "weak_reference"],
];
export const AUDIO_RELATIONS = [
    ["Full copy", "fully_copy"], ["Partial copy", "partially_copy"],
    ["Reference", "reference"], ["Weak reference", "weak_reference"],
];
export function summaryParts(text) {
    const match = text.match(/^\s*\[([^\]]*)\][ \t]*/);
    const tasks = match?.[1].split(/\s*\+\s*/).map(value => value.trim()) || [];
    const known = TASK_TYPES.map(item => item[1]);
    if (!match || !tasks.every(value => known.includes(value) || value === "【任务类型】" || value === ""))
        return { tasks: [], body: text };
    return { tasks: [...new Set(tasks.filter(value => known.includes(value)))], body: text.slice(match[0].length) };
}
export function toggleSummaryTask(text, value) {
    const { tasks, body } = summaryParts(text);
    const next = tasks.includes(value) ? tasks.filter(task => task !== value) : [...tasks, value];
    return (next.length ? `[${next.join(" + ")}] ` : "") + body;
}
export function summaryPreset(text) {
    const { tasks } = summaryParts(text);
    if (tasks.includes("video editing") && !tasks.includes("video continuation")) return PRESETS.summary[1][1];
    if (tasks.includes("video continuation") && !tasks.includes("video editing")) return PRESETS.summary[2][1];
    return PRESETS.summary[0][1];
}
export const PRESETS = {
    subject_definitions: [
        ["Subject +", "<Subject {subject}>是由【@素材，可多个】定义的【对象类型，如角色、物体或场景】，【特征，如外貌服装、形状材质或空间布局】。"],
        ["Multi-source roles", "<Subject {subject}>的【属性，如外貌或服装】来自【@素材】，【另一属性，如动作或画风】来自【@素材】，【需保持一致的特征】。"],
        ["First frame", "【@图片】是[Shot 【镜头编号，如1】]的首帧，画面为【主体位置、姿态与背景】。"],
        ["Keyframe", "【@图片】是[Shot 【镜头编号，如1】]在【时刻，如00:03.000】的关键帧，画面为【此刻的姿态、构图或动作状态】。"],
        ["Last frame", "【@图片】是[Shot 【镜头编号，如1】]的尾帧，画面为【结束时的姿态、位置与构图】。"],
        ["Composition / storyboard", "【@图片】为【镜头范围，如Shot 1或全片】提供【参考内容，如人物站位、景别或分镜顺序】参考，【具体沿用的画面安排】。"],
        ["Edit source", "【@视频】是目标视频的剪辑源，【源内容与待修改部分，如人物、背景或物体】。"],
        ["Continuation source", "【@视频】是续写起点，末尾状态为【人物位置、动作方向与场景状态】。"],
        ["Video structure", "【@视频】提供【运镜、切点或节奏】参考，【沿用范围，如全片切镜或某段镜头运动】。"],
        ["Audio reuse", "【@音频】用于直接复用【完整最终音轨、片段或音层】，【使用范围，如全片、某镜头或指定时间段】。"],
        ["Audio reference", "【@音频】提供【音色、曲风、节奏或声音质感】参考，【需参考的特征，如低沉沙哑、轻快节奏】。"],
        ["Voice binding", "【@音频】是【@主体】(S【自动】)的音色参考，【声音特征，如清亮、低沉或略带沙哑】。"],
        ["Character uses original voice", "【@音频】中的【选择说话或唱歌】原声用于【@主体】(S【自动】)，直接复用【音频范围，如完整录音、指定片段或人声层】，保留原录音的台词或歌词与声音表现。"],
    ],
    summary: [
        ["Summary pattern", "[【任务类型】] 目标视频呈现【主要人物、场景与事件】。"],
        ["Edit summary", "[video editing] 目标视频是【@视频】的剪辑版本，将【修改内容，如替换人物或背景】，并保留【保留内容，如动作、构图与切镜】。"],
        ["Continuation summary", "[video continuation] 从【@视频】的末尾继续，【后续事件，如人物转身走向门口】，最终【结束状态，如停在门前回望】。"],
    ],
    retention_analysis: [
        ["Visual analysis", "【@参考标签】（【选择镜头，可多选】）: 【选择可视关系】 - 【保留或改变的特征，如保留服装、改变动作】。"],
        ["Audio analysis", "【@音频】: 【选择音频关系】 - 【复制范围或参考方式，如仅参考音色、不复用原台词】。"],
    ],
    detailed_description: [
        ["Shot +", "{shot} 【景别与构图，如中景、人物居左；环境与光照】。【动作过程，如抬头、转身再迈步】。【运镜，如固定、推近或跟随】。【声音，如脚步、风声或对白】。"],
        ["Overall style", "整体采用【画风，如写实电影、动漫CG或手绘】，光照为【光线方向与软硬，如侧面柔光】，色彩与材质为【色调与质感，如冷色、哑光金属】。"],
        ["Dialogue", "【@主体】(S【自动】)【动作及语气，如停步后轻声询问】，<d>[Chinese] 【实际说出的台词】</d>"],
        ["Character uses original voice", "【@主体】(S【自动】)按照【@音频】中的原声【选择说话或唱歌】，直接复用【原录音的指定片段或人声层】，口型、呼吸与表演对应录音的发声节奏，<d>[Chinese] 【该段原录音的准确台词或歌词】</d>。【动作与表情】。"],
        ["Off-screen / narration", "【发声源，如低沉男声旁白】(S【编号】)以画外音说，<d>[Chinese] 【实际说出的台词】</d>【画面人物的嘴唇保持闭合】。"],
        ["Track lyrics", "【@音频】播放到<d>[Chinese] 【对应的实际歌词】</d>时，【同步画面事件，如转身或切镜】。"],
        ["First-frame ref", "镜头从【@图片】开始，【后续动作与画面变化】。"],
        ["Keyframe ref", "在【时刻，如00:03.000】，画面对应【@图片】，【到达此状态前后的动作变化】。"],
        ["Last-frame ref", "镜头结束于【@图片】，【如何运动至尾帧的姿态与构图】。"],
        ["Video ref", "依据【@视频】的【片段或结构，如前3秒动作或全片切镜】，【采用方式，如沿用运镜、替换人物】。"],
        ["Audio ref", "在【时刻或事件，如开门时】，【复制或参考】【@音频】的【声音内容，如门响、对白或节奏】。"],
        ["Sound event", "【声音来源，如脚步、车门或远处雷声】在【时刻或动作，如人物落脚时】发出【声音特征，如短促、沉闷或带回响】。"],
        ["On-screen text", "【文字载体，如招牌、屏幕或纸条】上写着\"【需要显示的原始文字】\"。"],
    ],
    overall_soundscape: [
        ["Ambient sound", "全片环境声为【环境底声，如雨声、虫鸣或街道车流】，空间感与强弱变化为【远近、混响及变化，如远处持续、近处渐强】。"],
        ["Physical SFX", "主要物理音效包括【动作对应音效，如脚步、衣料摩擦或金属碰撞】。"],
        ["Copy audio", "直接复用【@音频】的【环境声或音效层，如雨声或脚步】，用于【范围，如全片或Shot 2】。"],
        ["Reference audio", "参考【@音频】的【声音特征，如空旷混响或密集雨点】，生成【目标环境声或音效】。"],
        ["Silent throughout", "N/A"],
    ],
    non_diegetic_music: [
        ["Background music", "观众可听到的背景配乐采用【配器，如钢琴、弦乐或合成器】，速度为【节奏，如缓慢舒展或快速紧张】，动态发展为【变化，如轻柔开始、高潮渐强、结尾淡出】。"],
        ["Copy music", "直接复用【@音频】的【完整配乐或片段，如前5秒】，用于【范围，如全片或某段镜头】。"],
        ["Reference music", "参考【@音频】的【曲风、配器、节奏或动态】，具体为【希望沿用的音乐特征，如钢琴主旋律与渐强弦乐】。"],
        ["No music", "N/A"],
    ],
};
export const SUMMARY_REFERENCE_PRESET = "使用【@参考标签】作为【参考用途，如角色外貌、场景或运镜】。";
export const REFERENCE_PRESET_GROUPS = [
    { title: "Subject definitions", hint: "Define reusable content such as characters, objects and scenes from images or videos.", labels: ["Subject +", "Multi-source roles"] },
    { title: "Image references", hint: "Set first/last frames and keyframes, or reference composition and storyboard.", labels: ["First frame", "Keyframe", "Last frame", "Composition / storyboard"] },
    { title: "Video references", hint: "Set the edit source or continuation start, or reference camera work and cut pacing.", labels: ["Edit source", "Continuation source", "Video structure"] },
    { title: "Audio references", hint: "Reuse a recording, let a character use the original voice, or only reference sound traits and voice.", labels: ["Audio reuse", "Character uses original voice", "Audio reference", "Voice binding"] },
];
export const DETAILED_PRESET_GROUPS = [
    { title: "Shots & picture", hint: "Lay out shot paragraphs; describe composition, action, camera work and overall style.", labels: ["Fill planned shots", "Shot +", "Overall style"] },
    { title: "Dialogue & sound", hint: "Describe what characters say and how, plus sound effects as actions happen.", labels: ["Dialogue", "Character uses original voice", "Off-screen / narration", "Sound event"] },
    { title: "Image & video references", hint: "Set reference frames within a shot, or carry over motion and camera work from a video.", labels: ["First-frame ref", "Keyframe ref", "Last-frame ref", "Video ref"] },
    { title: "Audio references", hint: "Set when a reference sound appears, or sync the picture with lyrics.", labels: ["Audio ref", "Track lyrics"] },
    { title: "Text & format", hint: "Enter on-screen text, or insert markers for dialogue, speakers, cross-cuts and so on.", labels: ["On-screen text"], markers: true },
];
export function plannedShotCount(doc) {
    const configured = Number(doc.ui.shot_count);
    const shots = [...(doc.text_fields?.detailed_description || "").matchAll(/\[Shot\s+(\d+)\]/g)]
        .map(match => Number(match[1]));
    return Math.min(100, Math.max(1, Math.floor(configured || Math.max(1, ...shots))));
}
export function shotScope(numbers) {
    return [...new Set(numbers)].filter(number => Number.isInteger(number) && number > 0)
        .sort((a, b) => a - b).map(number => `[Shot ${number}]`).join(", ");
}
export function completeShotOutline(text, count) {
    const block = number => [
        number === 1 ? "[Shot 1]" : `[Shot ${number}] At 【MM:SS.mmm】,`,
        "【景别与构图，如中景、人物居左；环境与光照】。",
        "【动作过程，如抬头、转身再迈步】。",
        "【运镜，如固定、推近或跟随】。",
        "【声音，如脚步、风声或对白】。",
    ].join("\n");
    let result = text;
    for (let number = 1; number <= count; number++) {
        const headings = [...result.matchAll(/^\[Shot\s+(\d+)\]/gm)];
        if (headings.some(match => Number(match[1]) === number)) continue;
        const next = headings.find(match => Number(match[1]) > number);
        if (next) result = result.slice(0, next.index) + block(number) + "\n\n" + result.slice(next.index);
        else result += (result && !result.endsWith("\n\n") ? (result.endsWith("\n") ? "\n" : "\n\n") : "") + block(number);
    }
    return result;
}
export const MARKERS = [
    ["Speaker", "(S【编号】)"], ["Multiple speakers", "(S【编号】,S【编号】)"],
    ["Line or lyrics", "<d>[Chinese] 【内容】</d>"],
    ["Cross-cut continuity", "<scenetrans>"], ["End cutoff", "<cutoff>"],
    ["Unclear", "[unclear]"], ["On-screen text", "\"【文字】\""],
];

export function nextNumber(text, kind) {
    const numbers = [...text.matchAll(new RegExp(`<${kind}\\s+(\\d+)>`, "g"))].map(match => Number(match[1]));
    return Math.max(0, ...numbers) + 1;
}
export function speakerNumber(fields, subject) {
    const text = Object.values(fields).join("\n");
    const escaped = subject.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const bound = text.match(new RegExp(escaped + "\\s*\\(S(\\d+)\\)"));
    if (bound) return Number(bound[1]);
    return Math.max(0, ...[...text.matchAll(/\bS(\d+)\b/g)].map(match => Number(match[1]))) + 1;
}
export function expandPreset(template, fields) {
    const subject = nextNumber(fields.subject_definitions, "Subject");
    const shots = [...fields.detailed_description.matchAll(/\[Shot\s+(\d+)\]/g)].map(match => Number(match[1]));
    const shot = Math.max(0, ...shots) + 1;
    return template.replaceAll("{subject}", subject).replaceAll("{shot}",
        shot === 1 ? "[Shot 1]" : `[Shot ${shot}] At 【MM:SS.mmm】,`);
}
export function joinFields(fields) {
    return FIELDS.map(key => `${key}:\n${fields[key] ?? ""}`).join("\n\n");
}
export function splitNative(text) {
    const aliases = Object.fromEntries(FIELDS.flatMap((key, index) => [[key, key], [FIELD_NAMES[index], key]]));
    aliases["主体定义"] = "subject_definitions";
    aliases["整体音效"] = "overall_soundscape";
    aliases["背景音乐"] = "non_diegetic_music";
    text = text.replace(/^\s*```(?:text|markdown|md|plaintext)?[ \t]*\r?\n([\s\S]*?)\r?\n```[ \t]*$/, "$1");
    const pattern = new RegExp(`^[ \\t]*(?:#{1,6}[ \\t]+)?(?:\\d+[.)、][ \\t]*)?(?:\\*\\*)?(${Object.keys(aliases).join("|")})(?:\\*\\*)?[ \\t]*(?:[：:][ \\t]*(?:\\*\\*)?[ \\t]*|\\r?$)`, "gmi");
    const matches = [...text.matchAll(pattern)];
    if (!matches.length) return null;
    const fields = Object.fromEntries(FIELDS.map(key => [key, ""]));
    const prefix = text.slice(0, matches[0].index);
    if (prefix.trim()) fields.detailed_description = prefix;
    matches.forEach((match, index) => {
        const start = match.index + match[0].length;
        let body = text.slice(start, matches[index + 1]?.index ?? text.length);
        body = body.replace(/^\r?\n/, "");
        if (index < matches.length - 1) body = body.replace(/\r?\n\r?\n$/, "");
        const key = aliases[match[1].toLowerCase()];
        fields[key] += (fields[key] && body ? "\n\n" : "") + body;
    });
    return fields;
}
