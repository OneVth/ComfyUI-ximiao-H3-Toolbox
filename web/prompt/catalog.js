const option = (value, label, short, example, misuse) => ({ value, label, short, example, misuse,
    detail: `${short} Example: ${example} Common misuse: ${misuse} Exported value: ${value}.` });
export const VISUAL = [
    option("fully_preserved", "Fully preserved", "Keeps every feature this definition explicitly specifies; new actions do not affect identity preservation.",
        "<Subject 1> defines the character's face, hairstyle and outfit; all of these are kept while the shot adds a turning motion.", "Adding an action does not lower identity preservation; relation values are not numeric weights."),
    option("partially_preserved", "Partially preserved", "The definition is still used, but some specified features are changed or only partly kept.",
        "Keep the face and build of @character sheet, and change the outfit from the definition.", "Adding an action alone does not make it partially preserved."),
    option("attribute_transfer", "Attribute transfer", "Transfers a specific attribute to another identifiable target; the target is required.",
        "Transfer the outfit design of @maid outfit reference to @protagonist definition.", "Not a generic reference level, and not a model weight."),
    option("weak_reference", "Weak reference", "Borrows only the general category, style, composition or mood.",
        "Borrow the crowded feel of @street reference without copying specific buildings.", "Cannot be combined with strict replication of identity or keyframes."),
];
export const AUDIO = [
    option("fully_copy", "Full copy", "The complete source audio is the entire final audio track of the target video.",
        "Keep @full original audio in full, with no added dialogue, ambience or music.", "If you copy one layer and add other sound, check partial copy instead."),
    option("partially_copy", "Partial copy", "Copies part of the time range or some sound layers, or copies and then adds, removes or alters sound.",
        "Keep the ambience layer of @location audio and add character dialogue.", "If you only borrow the voice without copying the signal, choose audio reference."),
    option("reference", "Audio reference", "Does not copy the signal; only references voice, rhythm, music style or sound texture.",
        "<Audio 1> only guides the voice and speaking pace of <Subject 1>; write the new line inside <d> in the detailed description.", "A voice reference is not a copy of the recording and does not inherit the original lines."),
    option("weak_reference", "Weak reference", "Keeps only the general category or mood of the sound.",
        "Reference the calm feel of @rainy night mood and regenerate the ambience.", "If you need an exact beat or a stable voice, reference is usually the right choice."),
];
export const TASKS = [
    option("keyframe completion", "Keyframe completion", "The material serves as a specific first frame, keyframe, last frame or editing anchor.", "Use @opening frame as the first frame of Shot 1.", "An ordinary character source image is not automatically a first frame."),
    option("reference generation", "Reference generation", "Generates by borrowing identity, scene, motion, camera work or art style.", "@character sheet provides identity, @walk reference provides motion.", "The presence of video material alone does not make it video editing."),
    option("video editing", "Video editing", "Directly modifies one existing video.", "Modify the character in @source video while keeping the specified structure.", "Image editing or first/last-frame generation is not video editing."),
    option("video continuation", "Video continuation", "Continues new content from the end of the source video.", "Continue the performance from the ending motion of @previous clip.", "Only borrowing camera work is reference generation."),
    option("audio reuse", "Audio reuse", "Directly reuses all or part of the audio signal.", "Reuse the ambience layer of @location audio.", "If you only reference the voice, choose audio reference."),
    option("audio reference", "Audio reference", "References voice, music style, rhythm or sound continuity.", "<Audio 1> provides the character voice; the target video regenerates the specified lines.", "Does not automatically copy the lines of the reference recording."),
];
export const TYPES = [
    option("Subject", "Reusable object", "Reusable visible content such as characters, scenes, outfits, props, motion and style.", "The identity of <Subject 1> comes from <Picture 1> and the outfit from <Picture 2>; state the role of each source.", "One image can feed several objects, and one object can have several sources."),
    option("Picture", "Frame anchor", "A specific first frame, keyframe, last frame, composition or storyboard plan.", "@opening frame is the first frame of Shot 1.", "An image that only provides character identity does not need its own Picture."),
    option("Video", "Whole-video reference", "A whole editing source, continuation start, or camera/cut/pacing structure.", "@previous clip provides the continuation start for this clip.", "A character or motion extracted from a video can still be a Subject."),
    option("Audio", "Standalone audio reference", "Standalone audio, or a video's original track that was explicitly enabled.", "<Audio 1> is the voice reference for <Subject 1> (S1).", "A video having sound does not create an Audio automatically; the two are numbered separately."),
];
export const PURPOSES = {
    Subject: [["character", "Character identity"], ["environment", "Scene / environment"], ["costume", "Outfit / props"], ["motion", "Motion / pose"], ["style", "Art style"]],
    Picture: [["first frame", "First frame"], ["keyframe", "Keyframe"], ["last frame", "Last frame"], ["edited keyframe", "Edited keyframe"], ["composition anchor", "Composition anchor"], ["storyboard", "Storyboard"]],
    Video: [["editing source", "Whole editing source"], ["continuation source", "Continuation start"], ["camera and pacing reference", "Camera & pacing"]],
    Audio: [["voice", "Voice"], ["ambience", "Ambience"], ["sound effects", "Sound effects"], ["music", "Score (non-diegetic)"], ["audio continuity", "Audio continuity"]],
};
export const LANGUAGES = [["", "Select language"], ["Chinese", "Chinese"], ["English", "English"], ["Japanese", "Japanese"], ["Korean", "Korean"], ["Cantonese", "Cantonese"], ["French", "French"], ["Spanish", "Spanish"], ["German", "German"]];
export const DELIVERY = [["says", "Speaks"], ["sings", "Sings"], ["offscreen", "Off-screen voice"], ["voiceover", "Narration"], ["laughs", "Laughs"], ["gasps", "Gasps"]];
export const HELP = {
    assets: ["Reads the saved reference cards and available previews, and gives each reference the formal number that matches the actual model input.",
        "Activate the 1st slot in the image reference loader node, refresh references, and you can cite <Picture 1>; an alias such as 'character front' only helps searching and never becomes a model tag.", "Image/audio numbers are read from the reference loader slots first; for video or complex wiring where the number cannot be determined, verify it yourself. A reference appearing in the list does not mean it is wired to the model; a video's original audio track must be enabled explicitly, and Video and Audio are numbered separately."],
    definitions: ["A Subject picks references by number, a purpose and a description; picking a reference binds the source, and the type is fixed as reusable object. Standalone references are edited separately.",
        "The appearance of <Subject 1> comes from <Picture 1> and the outfit from <Picture 2>; both references define the same character, each with a clear role.", "The tags here are illustrative only and do not mean a reference is bound; use @ to pick an activated reference. An image used only as a Subject source does not need a separate Picture definition."],
    retention: ["For each defined entry, set the reference relation, what is kept and changed, and the shots it applies to.",
        "Keep the identity and outfit of @protagonist definition, add a walking motion, and choose fully preserved as the relation.", "Adding an action does not automatically mean identity is partially preserved; audio uses its own copy and reference markers."],
    detailed: ["Establish the overall style in one or two sentences, then fill in shots, actions, synced sound and lines in playback order.",
        "First set a cinematic style with side lighting; in Shot 1 @protagonist definition walks to the window, then looks back and speaks.", "Full lines go only in the shot body; the actual Motion Context boundary must be confirmed from frame count and frame rate."],
    shots: ["The body describes visible features, positions, performance, camera and synced sound; the time in a shot heading is a cut, a time point in the body is an event within the shot.",
        "@protagonist definition walks to the window. Insert a 1.250 s time point in the body, then describe the look back.", "Shot 1 always starts at 0. An input precision of 0.001 s does not mean the model executes at millisecond precision, and it does not snap to frames."],
    mc: ["The carry-over zone continues the motion trend at the end of the previous clip; fill in the actual overlap frames and the actual trim frames separately.",
        "If the actual trim is 22 frames at 24 fps, the boundary is about 0.917 s; continue the original shot or cut to the next shot at the boundary.", "Do not write the carry-over as a freeze or a wait. Unknown actual parameters should stay unconfirmed; no lines may be placed in the trimmed zone."],
    summary: ["Choose the actual tasks, then write the target story and the main reference relations without copying full lines.",
        "[reference generation + audio reference] <Subject 1> reads a letter in the indoor scene defined by <Subject 2>, and <Audio 1> provides the character voice.", "This node is edited in Chinese and does not translate automatically; the summary only uses tags that were already defined. Only borrowing a video's camera work is reference generation, not video editing."],
    style: ["Establish the overall art style and lighting in one or two sentences before the shot bodies.",
        "Use the soft cinematic look of @style reference, keeping natural skin and motivated side lighting.", "Do not mix a fixed character or example story into every result."],
    sound: ["Ambient sound describes the audible environment and physical sounds in the scene; full lines stay in the shot body.",
        "Continue the indoor room tone of @ambience reference, with footsteps following the character as they approach.", "A radio inside the scene is diegetic sound, not audience score."],
    music: ["Audience score describes instruments, rhythm, mood, dynamics and the ending; choosing no score keeps the draft.",
        "Reference the slow piano and low strings of @score reference, restrained in mood, with a natural ending.", "A voice reference does not copy the original lines; multiple uses of one Audio go in a single definition."],
    output: ["Before outputting the prompt, check the six fields, formal reference tags, shot timings and speaker mapping.",
        "Confirm that <Subject 1> always refers to the same character and that <Audio 1> has the same use in the definition, the retention analysis and the shots where it actually sounds.", "The check report is no guarantee of model behaviour; native text and hand-written tags still need your own review. The format-marker entry only inserts markers and does not complete cross-shot syntax."],
};

// Chinese editor guidance follows the official reference-format snapshot.
// Examples illustrate syntax and never create or bind actual assets.
export const FIELD_GUIDANCE = {
    native: {
        purpose: "Native input edits the complete six-section text directly. Keep each of the six official field names on its own line, in the fixed order, followed by an ASCII colon; the content still follows each section's rules for definitions, references, shots and sound.",
        example: "subject_definitions:\n【define subjects and standalone references, one per line】\n\nsummary:\n[reference generation] 【goal and reference roles】\n\nretention_analysis:\n【retention or audio relation of the defined tags】\n\ndetailed_description:\n【overall style】\n[Shot 1]\n【composition, action, camera and synced sound】\n\noverall_soundscape:\n【ambient and physical sound; N/A if none】\n\nnon_diegetic_music:\nN/A",
        caution: "In native input, @ only inserts the formal tag of an activated reference; it offers no Subject search and does not generate definitions. Hand-written Subject tags, S numbers, task types and Shot times must be kept consistent by you; every 【placeholder】 must be replaced or deleted.",
        node: "When switching back to compose mode the text is split by field heading; text that cannot be assigned is kept in the detailed description. The structure template does not translate, bind references or fix your own tags; the actual reference wiring still has to be done in the workflow.",
    },
    subject_definitions: {
        purpose: "State line by line what each tag stands for, which references it comes from, and which features the target video should carry over. Subject is reusable visible content; Picture is a specific frame anchor; Video is for whole-clip editing, continuation or timing structure; Audio is for copying or referencing sound.",
        example: "<Subject 1> is one character defined by <Picture 1> and <Picture 2>: the former provides the face and hairstyle, the latter the outfit design.\n<Subject 2> is the indoor environment in <Picture 3>, keeping the spatial relation of the window, desk and entrance.\n<Audio 1> is the voice reference for <Subject 1> (S1); reference its clear articulation and restrained tone without copying the original lines.",
        caution: "One subject can use several images/videos; an image used only as a subject source does not need a separate Picture definition. Audio cannot define a visible subject. The reference numbers in the example only demonstrate the format; use @ to bind actual references.",
        node: "A new subject takes the next Subject number. 'Character uses original voice' reuses the original recording, 'Reference character voice' only borrows the voice; after you pick a subject, both keep its existing S number or assign the next one, and are not reordered by final dialogue order. Write the exact lines or lyrics of the original audio in the detailed description; the node does not transcribe or extract vocals.",
    },
    summary: {
        purpose: "Describe the target video, the main events and the reference roles in one paragraph. Start with the task type in square brackets; combine several actual tasks with + and without repeats; specific lines stay in the detailed description.",
        example: "[reference generation + audio reference] The target video shows <Subject 1> reading a letter in <Subject 2> and then looking toward the entrance, in two shots; <Audio 1> only provides the character voice and the lines are regenerated.\n\nOpening form for video editing: [video editing] The target video is an edited version of <Video 1>, modifying the specified character while keeping the source video's motion and cut structure.",
        caution: "Having a video does not mean video editing, and having audio does not mean audio reuse. Borrowing camera work is reference generation; copying the original audio signal is audio reuse; only referencing the voice is audio reference. Do not create new tags in the summary.",
        node: "The task buttons toggle the summary prefix and can be combined; the goal overview is added only once, while reference purposes can be appended one by one. The buttons do not wire references, edit video or mix audio for you.",
    },
    retention_analysis: {
        purpose: "Analyse each defined tag that needs separate tracking. Visual entries state the shots they apply to and the features kept/changed; audio entries state the copied range or the referenced traits, without speaker S numbers.",
        example: "<Subject 1> (appears in [Shot 1], [Shot 2]): fully_preserved - keep the face, hairstyle and outfit from the definition; add the letter-reading and looking-up actions.\n<Audio 1>: reference - only reference the voice and speaking pace, regenerate the lines in the detailed description, and do not copy the original recording.",
        caution: "Visual relations may only be fully_preserved, partially_preserved, attribute_transfer or weak_reference; audio uses fully_copy, partially_copy, reference or weak_reference. Adding an action does not by itself make it partially preserved. Attribute transfer must name another identifiable target.",
        node: "Click the shot placeholder to select several shots; it expands into individual Shot tags. fully_copy means the complete source audio is the entire final track; if you only copy a segment/layer or add other sound, check partially_copy.",
    },
    detailed_description: {
        purpose: "Establish the overall style in one or two sentences, then describe each shot in playback order: composition, subject position and visible features, action changes, environment lighting, camera work and synced sound; cite references where they actually take effect.",
        example: "The whole piece uses a realistic cinematic style, soft window light on the character, restrained colour and natural materials.\n\n[Shot 1]\nMedium shot, <Subject 1> sits at the desk by the window in <Subject 2>, on the left of the frame. She looks down and unfolds the letter, then raises her eyes toward the entrance on the right; the camera is fixed, and the paper rustle is synced with the unfolding.\n\n[Shot 2] At 00:04.000,\nCut to a close-up of the character, continuing the raised-eyes pose from the previous shot. <Subject 1> (S1), in the voice of <Audio 1>, says softly, <d>[English] Come in.</d> She then closes her mouth and keeps looking toward the entrance.",
        caution: "The Shot 1 heading has no time; a later At MM:SS.mmm is the cut time in the target video, increasing and less than the total duration. S numbers are assigned in order of first actual speech and need not match Subject numbers; the same voice source always keeps the same number.",
        node: "The shot count in the 'Shots & picture' bar is used to fill in missing numbers; it does not assign cut points or guarantee action duration. The video duration at the top controls the output seconds. The overall style is inserted only once, at the top. The <scenetrans>/<cutoff> entries only provide the markers; complete the context per the basic guide; the 4-second cut in this example only demonstrates the format.",
    },
    overall_soundscape: {
        purpose: "Summarise the continuous ambient and physical sounds audible in the scene, stating source, distance, room reverb and dynamics. Sounds synced with a specific action should also be written in that shot.",
        example: "A low-level indoor room tone runs throughout, with distant, soft traffic outside the window. A short paper rustle occurs when the letter is unfolded, synced with the hands; while the character speaks, the ambience stays below the voice.",
        caution: "Do not repeat full lines or lyrics here; they belong only inside <d> in the detailed description. A radio in the scene is scene sound; music that only the audience hears belongs to background music.",
        node: "@ here lists only activated audio. When copying or referencing audio, state the relation and the range of use. 'No ambient sound' only writes N/A into this section; it does not mute dialogue, music or the final output.",
    },
    non_diegetic_music: {
        purpose: "Describe the score that only the audience hears and the characters do not: instrumentation, tempo, mood, dynamic development and ending; write N/A when there is no score.",
        example: "A slow, restrained piano score over sustained low strings. Sparse at the opening, slightly stronger when the character looks up; lower during dialogue, with a natural ending and no vocals.",
        caution: "When using an audio reference, distinguish 'copy the original score' from 'regenerate in a borrowed style'. If the same audio also contains an ambience layer, describe that in the ambient sound section; do not repeat dialogue or full lyrics here.",
        node: "@ here lists only activated audio. 'No music' only writes N/A into this section; ambience and dialogue are still decided by their own sections. A text description does not perform mixing, fades or volume changes.",
    },
};
