"use strict";

(() => {
  const root = document.getElementById("lake-root");
  const { origin: parentOrigin, send, missing } = window.lakeBridge;
  const runtime = window.Doc;
  if (typeof runtime?.createOpenEditor !== "function" || typeof window.TurndownService !== "function") {
    send("failed", { reason: "assets", missing });
    return;
  }

  try {
    const toolbar = runtime.toolbarItems || {};
    const items = ["undo", "redo", "style", "bold", "italic", "strikethrough",
      "underline", "unorderedList", "orderedList", "taskList", "link", "quote"]
      .map((name) => toolbar[name]).filter(Boolean);
    const options = {
      darkMode: false,
      input: { autoSpacing: false },
      image: { isCaptureImageURL: () => false },
      envAdapter: { openLink() {} },
    };
    if (items.length) options.toolbar = { agentConfig: { default: { items } } };
    const editor = runtime.createOpenEditor(root, options);
    const markdown = new window.TurndownService({
      headingStyle: "atx", bulletListMarker: "-", codeBlockStyle: "fenced",
    });
    if (window.turndownPluginGfm) markdown.use(window.turndownPluginGfm.gfm);
    markdown.remove(["script", "style", "iframe", "object"]);

    root.addEventListener("click", (event) => {
      if (event.target.closest?.("a[href]")) event.preventDefault();
    }, true);

    async function getLake() {
      const result = await editor.getDocument("text/lake");
      if (typeof result !== "string") throw new Error("Lake serialization failed");
      return result;
    }

    let baseline = "";
    let revision = null;
    let loading = Promise.resolve();
    let measuredRevision = null;
    let measuredHeight = 0;

    function reportHeight() {
      const height = Math.ceil(root.getBoundingClientRect().height);
      if (revision === null || !height || (revision === measuredRevision && height === measuredHeight)) return;
      measuredRevision = revision;
      measuredHeight = height;
      send("size", { revision, height });
    }

    new ResizeObserver(reportHeight).observe(root);
    window.addEventListener("message", async (event) => {
      const data = event.data;
      if (event.source !== window.parent || event.origin !== parentOrigin || data?.channel !== "zijing-lake") return;
      try {
        if (data.type === "load") {
          loading = loading.catch(() => {}).then(async () => {
            await editor.setDocument("text/lake", data.lake || data.html || "<p></p>");
            baseline = await getLake();
            revision = data.revision;
            reportHeight();
            send("loaded", { revision });
          });
          await loading;
        } else if (data.type === "lock") {
          root.inert = Boolean(data.locked);
        } else if (data.type === "read") {
          await loading;
          if (revision !== data.revision) return;
          const lake = await getLake();
          if (lake === baseline) {
            send("snapshot", { id: data.id, revision, changed: false });
          } else {
            let markup;
            try {
              markup = await editor.getDocument("text/html");
            } catch {
              markup = lake;
            }
            send("snapshot", { id: data.id, revision, changed: true,
              body: markdown.turndown(typeof markup === "string" && markup ? markup : lake), lake });
          }
        }
      } catch (error) {
        console.warn("Lake document operation failed", data.type, error?.name);
        send("error", { id: data.id, revision: data.revision, reason: "content" });
      }
    });
    send("ready");
  } catch (error) {
    console.warn("Lake editor initialization failed", error?.name, error?.message);
    send("failed", { reason: "runtime", missing });
  }
})();
