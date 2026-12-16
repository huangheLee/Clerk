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
    let originalMarkup = "";
    let layoutWidth = 0;
    let resizeTimer;

    function writingWidth() {
      return root.querySelector(".ne-engine")?.clientWidth || Math.min(768, window.innerWidth * 0.88);
    }

    function formatParagraphs(markup) {
      const area = root.querySelector(".ne-engine");
      layoutWidth = writingWidth();
      const measure = paragraphBreaks(layoutWidth, getComputedStyle(area || root).fontFamily);
      const template = document.createElement("template");
      template.innerHTML = markup;
      let changed = false;
      try {
        for (const paragraph of template.content.querySelectorAll("p, ne-p")) {
          if (paragraph.closest("pre, table, li, ne-table, ne-li") || paragraph.querySelector("img, ne-card")) continue;
          const walker = document.createTreeWalker(paragraph, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
          const nodes = [];
          let text = "";
          while (walker.nextNode()) {
            const node = walker.currentNode;
            if (node.nodeType !== Node.TEXT_NODE && node.localName !== "br") continue;
            nodes.push({ node, start: text.length });
            text += node.localName === "br" ? "\n" : node.data;
          }
          // Split from the end so earlier text offsets stay valid across inline formatting.
          for (const cut of measure.cuts(text).reverse()) {
            changed = true;
            while (nodes.at(-1).start >= cut) nodes.pop();
            const { node, start } = nodes.at(-1);
            const range = paragraph.ownerDocument.createRange();
            range.selectNodeContents(paragraph);
            if (node.localName === "br") range.setStartAfter(node);
            else range.setStart(node, cut - start);
            const next = paragraph.cloneNode(false);
            next.removeAttribute("id");
            next.removeAttribute("data-id");
            next.append(range.extractContents());
            paragraph.after(next);
          }
        }
        return changed ? template.innerHTML : markup;
      } finally {
        measure.remove();
      }
    }

    function reportHeight() {
      const height = Math.ceil(root.getBoundingClientRect().height);
      if (revision === null || !height || (revision === measuredRevision && height === measuredHeight)) return;
      measuredRevision = revision;
      measuredHeight = height;
      send("size", { revision, height });
    }

    new ResizeObserver(reportHeight).observe(root);
    window.addEventListener("resize", () => {
      clearTimeout(resizeTimer);
      if (!originalMarkup || layoutWidth === writingWidth()) return;
      resizeTimer = setTimeout(() => {
        loading = loading.then(async () => {
          if (layoutWidth === writingWidth() || await getLake() !== baseline) return;
          await editor.setDocument("text/lake", formatParagraphs(originalMarkup));
          baseline = await getLake();
          reportHeight();
        }).catch(() => send("error", { revision, reason: "content" }));
      }, 200);
    });
    window.addEventListener("message", async (event) => {
      const data = event.data;
      if (event.source !== window.parent || event.origin !== parentOrigin || data?.channel !== "zijing-lake") return;
      try {
        if (data.type === "load") {
          loading = loading.catch(() => {}).then(async () => {
            originalMarkup = data.lake || data.html || "<p></p>";
            await editor.setDocument("text/lake", formatParagraphs(originalMarkup));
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
