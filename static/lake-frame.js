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
  const { origin: parentOrigin, send, missing, stats } = window.lakeBridge;
  const runtime = window.Doc;

  // Keep horizontal mouse gestures inside the editor from navigating browser history.
  window.addEventListener("wheel", event => {
    if (Math.abs(event.deltaX) > Math.abs(event.deltaY)) event.preventDefault();
  }, { capture: true, passive: false });
  for (const type of ["pointerdown", "mousedown", "auxclick"]) {
    window.addEventListener(type, event => {
      if (event.button === 3 || event.button === 4) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    }, true);
  }
  lakePerf("library-scripts-executed", {
    assetCount: stats.count,
    totalAssetKb: Math.round(stats.bytes / 1024),
    receivedAtMs: stats.receivedMs,
    injectedMs: stats.injectedMs,
    assets: stats.items,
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
    // 粘贴的图片（文件/base64/外链）经父页转存服务器，替换为本地链接。
    const imageUploads = new Map();
    const options = {
      darkMode: false,
      input: { autoSpacing: false },
      image: {
        isCaptureImageURL: (url) => !String(url).includes("/editor/images/"),
        createUploadPromise: ({type, data}) => new Promise((resolve, reject) => {
          const id = Math.random().toString(36).slice(2) + Date.now().toString(36);
          imageUploads.set(id, {resolve, reject});
          // 注意 send 会展平 payload，来源类型用 kind 避免覆盖消息 type。
          send("image-upload", {id, kind: type, data});
        }),
      },
      envAdapter: { openLink() {} },
    };
    if (items.length) options.toolbar = { agentConfig: { default: { items } } };
    lakePerf("createOpenEditor-start");
    const createEditorStartedAt = performance.now();
    const editor = runtime.createOpenEditor(root, options);
    lakePerf("createOpenEditor-done", { durationMs: Math.round(performance.now() - createEditorStartedAt) });
    // 标题复刻语雀：置于工具栏下方、正文上方。挂在 body 上，避免被 Lake 重渲染移除。
    const titleInput = document.createElement("input");
    titleInput.type = "text";
    titleInput.className = "lake-title";
    titleInput.maxLength = 160;
    titleInput.placeholder = "未命名文档";
    titleInput.setAttribute("aria-label", "文档标题");
    titleInput.readOnly = true;
    titleInput.addEventListener("input", () => send("title-input", { value: titleInput.value }));
    document.body.append(titleInput);
    const markdown = new window.TurndownService({
      headingStyle: "atx", bulletListMarker: "-", codeBlockStyle: "fenced",
    });
    if (window.turndownPluginGfm) markdown.use(window.turndownPluginGfm.gfm);
    markdown.remove(["script", "style", "iframe", "object"]);

    root.addEventListener("click", (event) => {
      if (event.target.closest?.("a[href]")) event.preventDefault();
    }, true);

    // 只为本次粘贴新插入的表格计算列宽与整体宽度，既有表格保持原样。
    function textColumnShares(table, measureWidth) {
      const cells = Array.from(table.rows, row => Array.from(row.cells));
      const columnCount = Math.max(0, ...cells.map(row => row.length));
      if (!columnCount) return [];
      const canvas = document.createElement("canvas");
      const context = canvas.getContext("2d");
      const font = getComputedStyle(table);
      if (context) context.font = font.font;
      const widths = Array(columnCount).fill(48);
      for (const row of cells) row.forEach((cell, index) => {
        const style = getComputedStyle(cell);
        if (context) context.font = style.font;
        const textWidth = context ? context.measureText(cell.innerText || cell.textContent || "").width : cell.scrollWidth;
        widths[index] = Math.max(widths[index], Math.min(measureWidth, textWidth + 24));
      });
      const total = widths.reduce((sum, width) => sum + width, 0);
      // 单列最多占表格 80%；超出的份额按其他列的文本宽度比例分摊。
      const shares = widths.map(width => width / total);
      let free = shares.map((_, index) => index);
      let remaining = 1;
      while (free.length) {
        const weight = free.reduce((sum, index) => sum + widths[index], 0);
        const tooWide = free.filter(index => widths[index] / weight * remaining > 0.8);
        if (!tooWide.length) break;
        for (const index of tooWide) {
          shares[index] = 0.8;
          remaining -= 0.8;
        }
        free = free.filter(index => !tooWide.includes(index));
      }
      const weight = free.reduce((sum, index) => sum + widths[index], 0);
      for (const index of free) shares[index] = weight ? widths[index] / weight * remaining : 0;
      return {shares, naturalWidth: total + Math.max(0, columnCount - 1)};
    }

    const normalizedTableSizes = new Map();
    function applyColumnShares(table, shares, tableWidth) {
      const firstRow = table.rows[0];
      for (const cell of table.querySelectorAll("td,th")) cell.removeAttribute("width");
      if (firstRow) Array.from(firstRow.cells).forEach((cell, index) => {
        const columnWidth = Math.round(tableWidth * (shares[index] || 0));
        cell.setAttribute("width", String(columnWidth));
        cell.style.width = `${columnWidth}px`;
      });
      if (table.id) normalizedTableSizes.set(table.id, {width: tableWidth,
        cells: Array.from(firstRow?.cells || [], cell => cell.getAttribute("width"))});
    }

    function fitPastedTable(table) {
      const engine = root.querySelector(".ne-engine") || root;
      const available = engine.clientWidth;
      if (!available || !table.isConnected) return;
      const measured = textColumnShares(table, available);
      if (!measured?.shares.length) return;
      const percent = measured.naturalWidth <= available * 0.8 ? 80
        : measured.naturalWidth <= available * 0.9 ? 90 : 100;
      const tableWidth = Math.round(available * percent / 100);
      applyColumnShares(table, measured.shares, tableWidth);
      table.style.width = `${Math.round(available * percent / 100)}px`;
      table.style.minWidth = "0";
      table.style.removeProperty("table-layout");
    }

    let resizeTableTimer = null;
    let tableWidthAtPointerDown = null;
    function rememberTableWidth(event) {
      const table = event.composedPath().find(node => node instanceof HTMLTableElement);
      tableWidthAtPointerDown = table ? {table, width: table.clientWidth} : null;
    }
    function recalculateDraggedTable(event) {
      const active = tableWidthAtPointerDown;
      tableWidthAtPointerDown = null;
      if (!active || !active.table.isConnected || Math.abs(active.table.clientWidth - active.width) < 2) return;
      const table = active.table;
      clearTimeout(resizeTableTimer);
      resizeTableTimer = setTimeout(() => {
        const tableWidth = table.clientWidth;
        const measured = textColumnShares(table, tableWidth);
        if (tableWidth > 0 && measured?.shares.length) applyColumnShares(table, measured.shares, tableWidth);
      }, 80);
    }
    root.addEventListener("pointerdown", rememberTableWidth, true);
    root.addEventListener("pointerup", recalculateDraggedTable, true);
    root.addEventListener("mousedown", rememberTableWidth, true);
    root.addEventListener("mouseup", recalculateDraggedTable, true);

    let pastedTables = null;
    let pasteObserver = null;
    let pasteTimer = null;
    root.addEventListener("paste", () => {
      const engine = root.querySelector(".ne-engine") || root;
      const signature = table => `${table.innerText}|${table.rows.length}|${table.querySelectorAll("td,th").length}`;
      pastedTables = new Map(Array.from(engine.querySelectorAll("table"), table => [table, signature(table)]));
      pasteObserver?.disconnect();
      clearTimeout(pasteTimer);
      pasteObserver = new MutationObserver(() => {
        clearTimeout(pasteTimer);
        pasteTimer = setTimeout(() => {
          pasteObserver.disconnect();
          for (const table of engine.querySelectorAll("table")) {
            if (!pastedTables.has(table) || pastedTables.get(table) !== signature(table)) fitPastedTable(table);
          }
          pastedTables = null;
        }, 180);
      });
      pasteObserver.observe(engine, {childList: true, subtree: true, characterData: true});
      // Some browsers do not emit a useful mutation for a failed/plain-text paste.
      pasteTimer = setTimeout(() => {
        pasteObserver?.disconnect();
        pastedTables = null;
      }, 1800);
    }, true);

    async function getLake() {
      const result = await editor.getDocument("text/lake");
      if (typeof result !== "string") throw new Error("Lake serialization failed");
      if (!normalizedTableSizes.size) return result;
      const parsed = new DOMParser().parseFromString(result, "text/html");
      for (const [id, size] of normalizedTableSizes) {
        const table = Array.from(parsed.querySelectorAll("table")).find(item => item.id === id);
        if (!table) continue;
        table.style.width = `${size.width}px`;
        const row = table.rows[0];
        if (!row) continue;
        for (const cell of table.querySelectorAll("td,th")) cell.removeAttribute("width");
        Array.from(row.cells).forEach((cell, index) => {
          const width = size.cells[index];
          if (width) cell.setAttribute("width", width);
        });
      }
      return parsed.body.innerHTML;
    }

    let baseline = "";
    let revision = null;
    let loading = Promise.resolve();
    let measuredRevision = null;
    let measuredHeight = 0;
    let originalMarkup = "";
    let directOrigin = "";
    let directTicket = "";
    const imagePath = /\/editor\/images\/[a-f0-9]{32}/g;
    function directImages(markup) {
      if (!directOrigin || !directTicket) return markup;
      return markup.replace(imagePath, (path, offset) => {
        // Existing absolute direct links have already been rewritten.
        if (offset >= directOrigin.length && markup.slice(offset - directOrigin.length, offset) === directOrigin) return path;
        return `${directOrigin}${path}?ticket=${encodeURIComponent(directTicket)}`;
      });
    }
    function canonicalImages(markup) {
      if (!directOrigin) return markup;
      return markup.replaceAll(`${directOrigin}/editor/images/`, "/editor/images/")
        .replace(/(\/editor\/images\/[a-f0-9]{32})\?ticket=[A-Za-z0-9._%-]+/g, "$1");
    }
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

    function formatParagraphs(markup) {
      layoutWidth = writingWidth();
      const area = root.querySelector(".ne-engine") || root;
      return directImages(layoutDocumentMarkup(markup, layoutWidth, getComputedStyle(area).fontFamily, bilingual));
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
            directOrigin = data.directOrigin || "";
            directTicket = data.directTicket || "";
            normalizedTableSizes.clear();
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
          titleInput.readOnly = readOnly;
          for (const toolbar of root.querySelectorAll(".ne-ui")) toolbar.inert = readOnly;
        } else if (data.type === "title") {
          if (typeof data.value === "string" && titleInput.value !== data.value) titleInput.value = data.value;
          if (typeof data.readOnly === "boolean") titleInput.readOnly = data.readOnly;
        } else if (data.type === "style") {
          // 页面尺寸与正文字号由父页下发，作用于 :root 变量；宽度变化后重测高度。
          if (typeof data.width === "string") document.documentElement.style.setProperty("--writing-width", data.width);
          if (Number.isFinite(data.fontSize)) document.documentElement.style.setProperty("--editor-font-size", data.fontSize + "px");
          reportHeight();
        } else if (data.type === "jump-text") {
          if (revision !== data.revision || typeof data.text !== "string" || !data.text) return;
          const engine = root.querySelector(".ne-engine") || root;
          const walker = document.createTreeWalker(engine, NodeFilter.SHOW_TEXT);
          const nodes = [];
          let flat = "", textNode;
          while ((textNode = walker.nextNode())) {
            nodes.push({ node: textNode, start: flat.length });
            flat += textNode.data;
          }
          let at = -1, from = 0;
          for (let i = 0; i <= data.occurrence; i++) {
            at = flat.indexOf(data.text, from);
            if (at < 0) {
              at = flat.indexOf(data.text);
              break;
            }
            from = at + data.text.length;
          }
          if (at < 0) return;
          const first = nodes.findLast(item => item.start <= at);
          const last = nodes.findLast(item => item.start < at + data.text.length);
          if (!first || !last) return;
          const range = document.createRange();
          range.setStart(first.node, at - first.start);
          range.setEnd(last.node, at + data.text.length - last.start);
          const rect = range.getBoundingClientRect();
          window.parent.postMessage({ channel: "zijing-lake", type: "jump-position", revision,
            top: rect.top + window.scrollY }, parentOrigin);
          setTimeout(() => {
            const current = range.getBoundingClientRect();
            const marker = document.createElement("div");
            marker.className = "review-jump-highlight";
            Object.assign(marker.style, { left: current.left + "px", top: current.top + "px",
              width: current.width + "px", height: current.height + "px" });
            document.body.append(marker);
            setTimeout(() => marker.remove(), 1250);
          }, 180);
        } else if (data.type === "read") {
          await loading;
          if (revision !== data.revision) return;
          const lake = await getLake();
          if (lake === baseline) {
            send("snapshot", { id: data.id, revision, changed: false, title: titleInput.value });
          } else {
            let markup;
            try {
              markup = await editor.getDocument("text/html");
            } catch {
              markup = lake;
            }
            send("snapshot", { id: data.id, revision, changed: true, title: titleInput.value,
              body: canonicalImages(markdown.turndown(typeof markup === "string" && markup ? markup : lake)),
              lake: canonicalImages(lake) });
          }
        } else if (data.type === "image-upload-result") {
          const pending = imageUploads.get(data.id);
          if (pending) {
            imageUploads.delete(data.id);
            if (data.url) pending.resolve({url: data.url});
            else pending.reject(new Error(data.error || "图片上传失败。"));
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
