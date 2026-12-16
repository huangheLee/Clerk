"use strict";

const lakeFrameStartedAt = performance.now();
function lakePerf(stage, details = {}) {
  console.log("[LakePerf][iframe] " + stage, {
    elapsedMs: Math.round(performance.now() - lakeFrameStartedAt),
    ...details,
  });
}

(() => {
  const root = document.getElementById("lake-root");
  const { origin: parentOrigin, send, missing } = window.lakeBridge;
  const runtime = window.Doc;
  const assetEntries = performance.getEntriesByType("resource")
    .filter((entry) => entry.name.includes("/editor/lake-assets/"));
  for (const entry of assetEntries) {
    console.log("[LakePerf][iframe] asset", new URL(entry.name).pathname.split("/").pop(), {
      initiatorType: entry.initiatorType,
      startMs: Math.round(entry.startTime),
      requestStartMs: Math.round(entry.requestStart),
      responseStartMs: Math.round(entry.responseStart),
      responseEndMs: Math.round(entry.responseEnd),
      durationMs: Math.round(entry.duration),
      transferBytes: entry.transferSize,
      decodedBytes: entry.decodedBodySize,
    });
  }
  lakePerf("library-scripts-executed", {
    assetCount: assetEntries.length,
    latestAssetEndMs: Math.round(Math.max(0, ...assetEntries.map((entry) => entry.responseEnd))),
    totalAssetTransferKb: Math.round(assetEntries.reduce((sum, entry) => sum + (entry.transferSize || 0), 0) / 1024),
    assets: assetEntries.map((entry) => ({
      name: new URL(entry.name).pathname.split("/").pop(),
      startMs: Math.round(entry.startTime),
      durationMs: Math.round(entry.duration),
      responseEndMs: Math.round(entry.responseEnd),
      transferBytes: entry.transferSize,
      decodedBytes: entry.decodedBodySize,
    })),
  });
  if (typeof runtime?.createOpenEditor !== "function" || typeof window.TurndownService !== "function") {
    send("failed", { reason: "assets", missing });
    return;
  }

  try {
    // Keep native selection, scrolling and copy available while editing is locked.
    let readOnly = true;
    const editingHosts = new Map();
    function syncEditingHosts() {
      if (readOnly) {
        for (const host of root.querySelectorAll('[contenteditable]:not([contenteditable="false"])')) {
          editingHosts.set(host, host.getAttribute("contenteditable"));
          host.contentEditable = "false";
        }
      } else {
        for (const [host, value] of editingHosts) host.setAttribute("contenteditable", value);
        editingHosts.clear();
      }
    }
    function copySelectedText(event) {
      if (!event.isTrusted || revision === null) return;
      if (event.type === "keyup" && !event.shiftKey && event.key !== "Shift" &&
          !((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "a")) return;
      const selection = window.getSelection();
      const engine = root.querySelector(".ne-engine");
      if (!selection || selection.isCollapsed || !engine?.contains(selection.anchorNode) ||
          !engine.contains(selection.focusNode)) return;
      const text = selection.toString();
      if (!text) return;
      try {
        if (document.execCommand("copy")) return;
      } catch { /* Some browsers require the parent page to write the clipboard. */ }
      send("copy-selection", { revision, text });
    }
    window.addEventListener("pointerup", copySelectedText, true);
    window.addEventListener("keyup", copySelectedText, true);

    function guardReadOnly(event) {
      if (!readOnly) return;
      event.stopImmediatePropagation();
      if (["beforeinput", "paste", "cut", "drop", "click"].includes(event.type) ||
          (event.type === "keydown" && (event.ctrlKey || event.metaKey) &&
           ["z", "y", "b", "i", "u"].includes(event.key.toLowerCase()))) event.preventDefault();
    }
    for (const type of ["beforeinput", "keydown", "keyup", "paste", "cut", "drop", "copy",
      "pointerdown", "pointerup", "mousedown", "mouseup", "dblclick", "click", "contextmenu"]) {
      window.addEventListener(type, guardReadOnly, true);
    }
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
    lakePerf("createOpenEditor-start");
    const createEditorStartedAt = performance.now();
    const editor = runtime.createOpenEditor(root, options);
    lakePerf("createOpenEditor-done", { durationMs: Math.round(performance.now() - createEditorStartedAt) });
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
    let bilingual = false;
    let layoutWidth = 0;
    let resizeTimer;

    function reportOutline() {
      if (revision === null) return;
      const bounds = root.getBoundingClientRect();
      const headings = Array.from(root.querySelectorAll(
        "h1,h2,h3,h4,h5,h6,ne-h1,ne-h2,ne-h3,ne-h4,ne-h5,ne-h6,[role=heading]"
      )).map((heading, index) => {
        const text = (heading.innerText || heading.textContent || "").trim();
        const match = heading.tagName.match(/(?:NE-)?H([1-6])/i);
        const level = Number(heading.getAttribute("aria-level") || heading.dataset.level || match?.[1] || 1);
        return { index, text: text.slice(0, 500), level: Math.min(6, Math.max(1, level)),
          top: Math.max(0, Math.round(heading.getBoundingClientRect().top - bounds.top)) };
      }).filter((heading) => heading.text).slice(0, 300);
      send("outline", { revision, headings });
    }

    function writingWidth() {
      return root.querySelector(".ne-engine")?.clientWidth || Math.min(768, window.innerWidth * 0.88);
    }

    function formatBilingual(content, measure) {
      let items = [];
      const output = document.createDocumentFragment();
      function flush() {
        for (const { run, start, end } of bilingualLayout(items, measure)) {
          const line = document.createElement("p");
          for (const part of run.parts) {
            if (part.start >= end || part.start + part.text.length <= start) continue;
            const copy = part.node.cloneNode(true);
            const walker = document.createTreeWalker(copy, NodeFilter.SHOW_TEXT);
            let offset = part.start;
            while (walker.nextNode()) {
              const node = walker.currentNode;
              const length = node.length;
              node.data = node.data.slice(Math.max(0, start - offset), Math.max(0, end - offset));
              offset += length;
            }
            for (const inline of copy.querySelectorAll("[id], [data-lake-id]")) {
              inline.removeAttribute("id");
              inline.removeAttribute("data-lake-id");
            }
            if (line.hasChildNodes() && run.english) line.append(" ");
            line.append(...copy.childNodes);
          }
          if (run.english) {
            const quote = document.createElement("blockquote");
            quote.append(line);
            output.append(quote);
          } else output.append(line);
        }
        items = [];
      }
      for (const block of Array.from(content.children)) {
        const quoted = block.matches("blockquote, ne-quote");
        const paragraphs = quoted ? Array.from(block.children) : [block];
        if (!paragraphs.length || block.querySelector("img, ne-card") ||
            paragraphs.some((paragraph) => !paragraph.matches("p, ne-p"))) {
          flush();
          output.append(block);
          continue;
        }
        for (const paragraph of paragraphs) {
          // Older drafts can put both languages in a single paragraph with soft breaks.
          for (const br of paragraph.querySelectorAll("br")) {
            const range = paragraph.ownerDocument.createRange();
            range.selectNodeContents(paragraph);
            range.setEndBefore(br);
            const line = range.extractContents();
            if (line.textContent.trim()) items.push({ node: line, text: line.textContent, quoted });
            br.remove();
          }
          if (paragraph.textContent.trim()) items.push({ node: paragraph, text: paragraph.textContent, quoted });
        }
      }
      flush();
      content.replaceChildren(output);
    }

    function formatParagraphs(markup) {
      const area = root.querySelector(".ne-engine");
      layoutWidth = writingWidth();
      const measure = paragraphBreaks(layoutWidth - (bilingual ? 48 : 0), getComputedStyle(area || root).fontFamily);
      const template = document.createElement("template");
      template.innerHTML = markup;
      let changed = false;
      try {
        if (bilingual) {
          formatBilingual(template.content, measure);
          return template.innerHTML;
        }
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
          reportOutline();
          reportHeight();
        }).catch(() => send("error", { revision, reason: "content" }));
      }, 200);
    });
    let outlineTimer;
    new MutationObserver(() => {
      clearTimeout(outlineTimer);
      outlineTimer = setTimeout(reportOutline, 120);
    }).observe(root, { childList: true, subtree: true, characterData: true });
    window.addEventListener("message", async (event) => {
      const data = event.data;
      if (event.source !== window.parent || event.origin !== parentOrigin || data?.channel !== "zijing-lake") return;
      try {
        if (data.type === "load") {
          loading = loading.catch(() => {}).then(async () => {
            const loadStartedAt = performance.now();
            originalMarkup = data.lake || data.html || "<p></p>";
            bilingual = data.bilingual;
            lakePerf("document-load-start", { markupChars: originalMarkup.length, bilingual });
            const formatStartedAt = performance.now();
            const formattedMarkup = formatParagraphs(originalMarkup);
            lakePerf("formatParagraphs-done", { durationMs: Math.round(performance.now() - formatStartedAt),
              formattedChars: formattedMarkup.length });
            const setStartedAt = performance.now();
            await editor.setDocument("text/lake", formattedMarkup);
            lakePerf("setDocument-done", { durationMs: Math.round(performance.now() - setStartedAt) });
            const serializeStartedAt = performance.now();
            baseline = await getLake();
            lakePerf("getLake-done", { durationMs: Math.round(performance.now() - serializeStartedAt),
              serializedChars: baseline.length });
            revision = data.revision;
            reportOutline();
            reportHeight();
            send("loaded", { revision });
            lakePerf("document-load-done", { durationMs: Math.round(performance.now() - loadStartedAt) });
          });
          await loading;
        } else if (data.type === "lock") {
          readOnly = Boolean(data.locked);
          syncEditingHosts();
          root.classList.toggle("reading", readOnly);
          for (const toolbar of root.querySelectorAll(".ne-ui")) toolbar.inert = readOnly;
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
    lakePerf("ready-sent");
  } catch (error) {
    console.warn("Lake editor initialization failed", error?.name, error?.message);
    send("failed", { reason: "runtime", missing });
  }
})();
