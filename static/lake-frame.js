"use strict";

(() => {
  const root = document.getElementById("lake-root");
  const parentOrigin = new URL(location.href).origin;
  const send = (type, value = {}) => {
    window.parent.postMessage({ channel: "zijing-lake", type, ...value }, parentOrigin);
  };

  try {
    const editor = window.Doc.createOpenEditor(root, {
      darkMode: false,
      input: { autoSpacing: false },
      image: { isCaptureImageURL: () => false },
      envAdapter: { openLink() {} },
    });
    const markdown = new window.TurndownService({
      headingStyle: "atx", bulletListMarker: "-", codeBlockStyle: "fenced",
    });
    if (window.turndownPluginGfm) markdown.use(window.turndownPluginGfm.gfm);
    markdown.remove(["script", "style", "iframe", "object"]);

    // The frame stays on its own page even when a document contains a link.
    root.addEventListener("click", (event) => {
      if (event.target.closest?.("a[href]")) event.preventDefault();
    }, true);

    let baseline = "";
    let revision = null;
    window.addEventListener("message", (event) => {
      const data = event.data;
      if (event.source !== window.parent || event.origin !== parentOrigin || data?.channel !== "zijing-lake") return;
      try {
        if (data.type === "load") {
          editor.setDocument(data.lake ? "text/lake" : "text/html", data.lake || data.html || "<p></p>");
          baseline = editor.getDocument("text/lake");
          if (typeof baseline !== "string") throw new Error("invalid Lake value");
          revision = data.revision;
          send("loaded", { revision });
        } else if (data.type === "lock") {
          root.inert = Boolean(data.locked);
        } else if (data.type === "read" && revision === data.revision) {
          const lake = editor.getDocument("text/lake");
          if (typeof lake !== "string") throw new Error("invalid Lake value");
          if (lake === baseline) {
            send("snapshot", { id: data.id, revision, changed: false });
          } else {
            const markup = editor.getDocument("text/html");
            if (typeof markup !== "string") throw new Error("invalid HTML value");
            send("snapshot", { id: data.id, revision, changed: true, body: markdown.turndown(markup), lake });
          }
        }
      } catch {
        send("error", { id: data.id, revision: data.revision });
      }
    });
    send("ready");
  } catch {
    send("failed");
  }
})();
