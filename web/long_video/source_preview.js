import { api } from "../../../scripts/api.js";

try {
    if (!document.getElementById("amiaomiao-amiao-h3video-source-preview-styles")) {
        const link = document.createElement("link");
        link.id = "amiaomiao-amiao-h3video-source-preview-styles";
        link.rel = "stylesheet";
        link.href = new URL("./source_preview.css", import.meta.url).href;
        document.head.appendChild(link);
    }
} catch (error) {
    console.warn("[H3 v2] preview CSS injection failed:", error);
}

function setWidget(widget, value) {
    if (!widget) return;
    widget.value = value;
    widget.callback?.(value);
}

export function createSourceControls(node) {
    const element = document.createElement("div");
    element.className = "amiao-h3video-node-panel amiao-h3video-source-controls";
    const browse = document.createElement("button");
    browse.type = "button";
    browse.className = "amiao-h3video-open";
    browse.textContent = "📁 Choose video…";
    browse.title = "Opens the Windows file dialog; pick from any disk location. Only the path is returned, nothing is uploaded";
    const preview = document.createElement("button");
    preview.type = "button";
    preview.className = "amiao-h3video-preview-open";
    preview.textContent = "▶ Source preview";
    const selection = document.createElement("span");
    selection.className = "amiao-h3video-selection";
    element.append(browse, preview, selection);

    let dialog = null;
    let generation = 0;
    const widgetFor = name => node.widgets?.find(item => item.name === name);

    function refresh() {
        const explicit = String(widgetFor("custom_path")?.value || "").trim();
        const relative = String(widgetFor("video")?.value || "").trim();
        selection.textContent = explicit ? `Full path: ${explicit}` : relative ? `input/${relative}` : "No video selected";
        selection.title = selection.textContent;
    }

    function closePreview() {
        generation++;
        dialog?.close();
        dialog = null;
    }

    browse.addEventListener("click", async () => {
        browse.disabled = true;
        selection.textContent = "Choose a video in the file dialog on the computer running ComfyUI…";
        try {
            const response = await api.fetchApi("/amiaomiao_h3/lvm/system_video_picker", { method: "POST" });
            const data = await response.json().catch(() => ({}));
            if (!response.ok) throw new Error(data.error || `Failed to open file dialog (HTTP ${response.status})`);
            if (data.cancelled) {
                refresh();
                return;
            }
            closePreview();
            setWidget(widgetFor("custom_path"), data.path);
            refresh();
            node.setDirtyCanvas?.(true, true);
        } catch (error) {
            selection.textContent = `Selection failed: ${error.message}`;
            selection.title = selection.textContent;
        } finally {
            browse.disabled = false;
        }
    });

    preview.addEventListener("click", async () => {
        closePreview();
        const ticket = ++generation;
        preview.disabled = true;
        try {
            const response = await api.fetchApi("/amiaomiao_h3/lvm/source_preview", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    video: widgetFor("video")?.value || "",
                    custom_path: widgetFor("custom_path")?.value || "",
                }),
            });
            const data = await response.json().catch(() => ({}));
            if (!response.ok) throw new Error(data.error || `Failed to load preview (HTTP ${response.status})`);
            if (ticket !== generation) return;

            const modal = document.createElement("dialog");
            modal.className = "amiao-h3video-browser amiao-h3video-source-preview";
            modal.innerHTML = `
                <div class="amiao-h3video-head">
                    <div><strong>Source preview</strong><span>Plays directly when possible; otherwise only an H.264 preview is generated and the source file is untouched</span></div>
                    <div class="amiao-h3video-preview-actions">
                        <button type="button" data-action="compatible" title="If the picture is black or will not play, generate a browser-compatible preview">🔄 Compatible preview</button>
                        <button type="button" data-action="close" title="Close">✕</button>
                    </div>
                </div>
                <video controls preload="metadata" playsinline></video>
                <div class="amiao-h3video-preview-caption"></div>`;
            const video = modal.querySelector("video");
            const caption = modal.querySelector(".amiao-h3video-preview-caption");
            const compatible = modal.querySelector("[data-action=compatible]");
            const baseCaption = `${data.name || "Source video"} · ${data.width || "?"}×${data.height || "?"}`;
            caption.textContent = baseCaption;
            caption.title = selection.textContent;
            let proxyState = "idle";

            async function useCompatiblePreview() {
                if (proxyState === "loading" || proxyState === "ready") return;
                proxyState = "loading";
                compatible.disabled = true;
                caption.textContent = `${baseCaption} · Generating compatible preview…`;
                try {
                    const response = await api.fetchApi(data.proxy_url, {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: "{}",
                    });
                    const proxy = await response.json().catch(() => ({}));
                    if (!response.ok) throw new Error(proxy.error || `Failed to generate compatible preview (HTTP ${response.status})`);
                    if (ticket !== generation || dialog !== modal) return;
                    proxyState = "ready";
                    video.src = proxy.url;
                    video.load();
                    caption.textContent = `${baseCaption} · H.264 compatible preview`;
                } catch (error) {
                    if (ticket !== generation || dialog !== modal) return;
                    proxyState = "failed";
                    caption.textContent = `${baseCaption} · compatible preview failed`;
                    selection.textContent = `Preview failed: ${error.message}`;
                    selection.title = selection.textContent;
                } finally {
                    compatible.disabled = proxyState === "ready" || proxyState === "loading";
                }
            }

            compatible.addEventListener("click", useCompatiblePreview);
            video.addEventListener("error", () => {
                if (dialog !== modal) return;
                if (proxyState === "idle") {
                    useCompatiblePreview();
                } else if (proxyState === "ready") {
                    caption.textContent = `${baseCaption} · Compatible preview cannot be played either`;
                }
            });
            modal.querySelector("[data-action=close]").addEventListener("click", () => modal.close());
            modal.addEventListener("close", () => {
                video.pause();
                video.removeAttribute("src");
                video.load();
                modal.remove();
                if (dialog === modal) dialog = null;
            }, { once: true });
            dialog = modal;
            document.body.appendChild(modal);
            modal.showModal();
            if (data.proxy_recommended) {
                useCompatiblePreview();
            } else {
                video.src = data.url;
            }
        } catch (error) {
            if (ticket === generation) {
                selection.textContent = `Preview failed: ${error.message}`;
                selection.title = selection.textContent;
            }
        } finally {
            preview.disabled = false;
        }
    });

    refresh();
    return {
        element,
        refresh,
        close() {
            closePreview();
        },
    };
}
