"use strict";

// Keep in sync with lake_assets.BROWSER_VERSION; the frame markup and the asset
// URLs are cached as immutable, so both must change together.
const LAKE_ASSET_VERSION = "10";
// The editor frame is sandboxed, which gives it an opaque origin the browser will
// not cache anything for. The parent page fetches these once per load, where the
// HTTP cache does apply, and posts the bytes to the frame. Order is load order.
const LAKE_ASSETS = [
  { name: "antd.css", kind: "css" },
  { name: "lake.css", kind: "css" },
  { name: "lake-frame.css", kind: "css", url: "/static/lake-frame.css" },
  { name: "lake-icons.js", kind: "icons" },
  { name: "react.js", kind: "script" },
  { name: "react-dom.js", kind: "script" },
  { name: "codemirror.js", kind: "script" },
  { name: "lake.js", kind: "script" },
  { name: "turndown.js", kind: "script" },
  { name: "turndown-gfm.js", kind: "script" },
  { name: "paragraphs.js", kind: "script", url: "/static/paragraphs.js" },
  { name: "lake-frame.js", kind: "script", url: "/static/lake-frame.js" },
];
let lakeAssets = null;

function lakeAssetUrl(asset) {
  return asset.url || `/editor/lake-assets/${asset.name}?v=${LAKE_ASSET_VERSION}`;
}

// 沙箱帧无登录态，粘贴图片由父页代为转存服务器并回传本地链接。
async function relayImageUpload(data, send) {
  const reply = (payload) => send("image-upload-result", {id: data.id, ...payload});
  try {
    let result;
    if (data.kind === "file" && data.data) {
      const form = new FormData();
      form.append("file", data.data, data.data.name || "pasted-image");
      result = await api("/api/editor/images", {method: "POST", body: form});
    } else if (data.kind === "base64" || data.kind === "url") {
      result = await api("/api/editor/images", {
        method: "POST", headers: {"Content-Type": "application/json"},
        body: JSON.stringify(data.kind === "base64" ? {base64: data.data} : {url: data.data}),
      });
    } else {
      throw new Error("不支持的图片来源。");
    }
    reply({url: window.directMediaUrl(result.url)});
  } catch (error) {
    reply({error: error.message || "图片上传失败。"});
  }
}

// Only pinned vendor files live here. Application scripts follow their own HTTP validators.
async function openLakeCache() {
  try {
    return await new Promise((resolve, reject) => {
      const request = indexedDB.open("zijing-lake-assets", 1);
      request.onupgradeneeded = () => request.result.createObjectStore("bundles");
      request.onsuccess = () => resolve(request.result);
      request.onerror = request.onblocked = () => reject(new Error("cache unavailable"));
    });
  } catch { return null; }
}

async function cachedVendorAssets(db) {
  if (!db) return null;
  try {
    const bundle = await new Promise((resolve, reject) => {
      const read = db.transaction("bundles").objectStore("bundles").get("vendor");
      read.onsuccess = () => resolve(read.result);
      read.onerror = () => reject(read.error);
    });
    if (bundle?.version === LAKE_ASSET_VERSION && bundle.expires > Date.now() &&
        LAKE_ASSETS.every(asset => asset.url || bundle.files[asset.name] instanceof ArrayBuffer)) {
      return bundle.files;
    }
  } catch { /* Browser storage is optional. */ }
  return null;
}

async function fetchLakeAssets() {
  const startedAt = performance.now();
  const db = await openLakeCache();
  const files = await cachedVendorAssets(db);
  const results = await Promise.allSettled(LAKE_ASSETS.map(async (asset) => {
    if (!asset.url && files) return { ...asset, bytes: files[asset.name] };
    const response = await fetch(lakeAssetUrl(asset), { credentials: "omit" });
    if (!response.ok) throw new Error(String(response.status));
    return { name: asset.name, kind: asset.kind, bytes: await response.arrayBuffer() };
  }));
  const items = [];
  const missing = [];
  results.forEach((result, index) => {
    if (result.status === "fulfilled") items.push(result.value);
    else missing.push(LAKE_ASSETS[index].name);
  });
  if (db) {
    try {
      if (!missing.length && !files) {
        const vendor = items.filter(item => !LAKE_ASSETS.find(asset => asset.name === item.name).url);
        db.transaction("bundles", "readwrite").objectStore("bundles").put({
          version: LAKE_ASSET_VERSION, expires: Date.now() + 86400000,
          files: Object.fromEntries(vendor.map(item => [item.name, item.bytes])),
        }, "vendor");
      }
    } catch { /* Continue with the bytes already in memory if storage is full. */ }
    db.close();
  }
  if (missing.length) throw Object.assign(new Error("编辑器资源获取失败"), { missing });
  const networkBytes = LAKE_ASSETS.reduce((sum, asset) =>
    sum + (performance.getEntriesByName(new URL(lakeAssetUrl(asset), location.href).href).at(-1)?.transferSize || 0), 0);
  const payload = {
    items,
    bytes: items.reduce((sum, item) => sum + item.bytes.byteLength, 0),
    ms: Math.round(performance.now() - startedAt),
    networkKb: Math.round(networkBytes / 1024),
  };
  console.log("[LakePerf][parent] assets-fetched", { vendorCacheHit: Boolean(files), count: items.length, ...payload, items: undefined });
  return payload;
}

function loadLakeAssets() {
  lakeAssets ??= fetchLakeAssets().catch((error) => {
    lakeAssets = null;
    throw error;
  });
  return lakeAssets;
}

function createLakeEditor(copyText) {
  let iframe = null;
  let source = null;
  let revision = 0;
  let nextRequest = 0;
  let timeout = null;
  let phase = "empty";
  let loaded = false;
  let locked = false;
  let booted = false;
  let assetsSent = false;
  let assetPayload = null;
  let iframeStartedAt = 0;
  let displayedMarkdown = "";
  let frameStartToken = 0;
  let outlineHeadings = [];
  let outlineFrame = 0;
  let pendingHeading = null;

  function headingOffset() {
    return ($("document").querySelector(".document-topbar")?.offsetHeight || 56) + 32;
  }

  function jumpToHeading(index) {
    if (!$("doc-reader").hidden) {
      const target = $("doc-reader").querySelectorAll("h1,h2,h3,h4,h5,h6")[index];
      if (target) window.scrollTo({ top: Math.ceil(window.scrollY + target.getBoundingClientRect().top - headingOffset()) });
      return;
    }
    if (!source || !iframe) return;
    const heading = outlineHeadings[index];
    if (!heading) {
      pendingHeading = index;
      return;
    }
    pendingHeading = null;
    const top = iframe.getBoundingClientRect().top + window.scrollY + heading.top;
    window.scrollTo({ top: Math.ceil(top - headingOffset()) });
    scheduleOutlineRefresh();
  }
  function jumpToText(text, offset) {
    const reader = $("doc-reader");
    if (!reader.hidden) {
      const occurrence = source?.body.slice(0, offset).split(text).length - 1 || 0;
      const nodes = [];
      const walker = document.createTreeWalker(reader, NodeFilter.SHOW_TEXT);
      let node, flat = "";
      while ((node = walker.nextNode())) { nodes.push({ node, start: flat.length }); flat += node.data; }
      let at = -1, from = 0;
      for (let i = 0; i <= occurrence; i++) {
        at = flat.indexOf(text, from);
        if (at < 0) {
          at = flat.indexOf(text);
          break;
        }
        from = at + text.length;
      }
      if (at < 0) {
        const paragraphIndex = source?.body.slice(0, offset).split(/\n\s*\n/).length - 1 || 0;
        const paragraphs = reader.querySelectorAll("p,h1,h2,h3,h4,h5,h6,blockquote,li");
        const target = paragraphs[Math.min(paragraphIndex, paragraphs.length - 1)];
        if (target) window.scrollTo({ top: Math.max(0, window.scrollY + target.getBoundingClientRect().top - headingOffset()) });
        return;
      }
      const first = nodes.findLast(item => item.start <= at);
      const last = nodes.findLast(item => item.start < at + text.length);
      if (!first || !last) return;
      const range = document.createRange();
      range.setStart(first.node, at - first.start);
      range.setEnd(last.node, at + text.length - last.start);
      window.scrollTo({ top: Math.max(0, window.scrollY + range.getBoundingClientRect().top - headingOffset()) });
    } else if (iframe) {
      const occurrence = source?.body.slice(0, offset).split(text).length - 1 || 0;
      send("jump-text", { text, occurrence, revision });
    }
  }

  const pending = new Map();

  function refreshActiveOutline() {
    outlineFrame = 0;
    const items = $("outline-list").querySelectorAll("[data-outline-index]");
    items.forEach((item) => item.removeAttribute("aria-current"));
    if (!$("doc-reader").hidden) {
      const headings = $("doc-reader").querySelectorAll("h1,h2,h3,h4,h5,h6");
      let active = -1;
      for (const heading of headings) {
        if (heading.getBoundingClientRect().top > headingOffset()) break;
        active++;
      }
      items[active]?.setAttribute("aria-current", "location");
      return;
    }
    if (!iframe || !outlineHeadings.length) return;
    const frameTop = iframe.getBoundingClientRect().top + window.scrollY;
    const marker = window.scrollY + headingOffset();
    let active = -1;
    for (const [index, heading] of outlineHeadings.entries()) {
      if (frameTop + heading.top > marker) break;
      active = index;
    }
    const selected = $("outline-list").querySelector(`[data-outline-index="${active}"]`);
    selected?.setAttribute("aria-current", "location");
  }

  function scheduleOutlineRefresh() {
    if (outlineFrame) return;
    outlineFrame = requestAnimationFrame(refreshActiveOutline);
  }

  function logStartup(stage, details = {}) {
    console.log("[LakePerf][parent] " + stage, {
      elapsedMs: iframeStartedAt ? Math.round(performance.now() - iframeStartedAt) : null,
      ...details,
    });
  }

  window.addEventListener("scroll", scheduleOutlineRefresh, { passive: true });
  window.addEventListener("resize", scheduleOutlineRefresh);

  function displayMarkdown() {
    const field = $("doc-body");
    const measure = paragraphBreaks(field.clientWidth - (source.bilingual ? 24 : 0), getComputedStyle(field).fontFamily);
    let fence = "";
    try {
      if (source.bilingual) {
        const items = source.body.split(/\r?\n/).map((line) => ({
          text: line.replace(/^\s*>\s?/, "").trim(), quoted: /^\s*>/.test(line),
        })).filter((item) => item.text);
        displayedMarkdown = bilingualLayout(items, measure).map(({ run, start, end }) =>
          (run.english ? "> " : "") + run.text.slice(start, end).trim()).join("\n\n");
      } else displayedMarkdown = source.body.split(/(\r?\n(?:[ \t]*\r?\n)+)/).map((block) => {
        const code = Boolean(fence);
        for (const marker of block.matchAll(/^ {0,3}(\x60{3,}|~{3,})/gm)) {
          if (!fence) fence = marker[1];
          else if (marker[1].startsWith(fence)) fence = "";
        }
        if (code || fence || /^(\s*$| {4}|\t| {0,3}(#{1,6} |>|[-*+] |\d+[.)] |\||\x60{3}|~{3}))/m.test(block)
            || /[*_\x60\[\]|]/.test(block)) return block;
        const pieces = [];
        let start = 0;
        for (const end of measure.cuts(block)) {
          pieces.push(block.slice(start, end));
          start = end;
        }
        pieces.push(block.slice(start));
        return pieces.join("\n\n");
      }).join("");
      field.value = displayedMarkdown;
      displayedMarkdown = field.value;
    } finally {
      measure.remove();
    }
  }

  let resizeTimer;
  let editorWidth;
  new ResizeObserver(([entry]) => {
    if (editorWidth === entry.contentRect.width) return;
    editorWidth = entry.contentRect.width;
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      if (source && phase === "fallback" && $("doc-body").value === displayedMarkdown) displayMarkdown();
    }, 200);
  }).observe($("document-editor"));

  function send(type, data = {}) {
    iframe?.contentWindow?.postMessage({ channel: "zijing-lake", type, ...data }, "*");
  }

  function cancelReads() {
    for (const { reject, timer } of pending.values()) {
      clearTimeout(timer);
      reject(new Error("正文编辑器已关闭。"));
    }
    pending.clear();
  }

  function showPreview(visible) {
    const preview = $("doc-loading-preview");
    preview.hidden = !visible;
    preview.textContent = visible ? source.body : "";
    if (visible) message("editor-status", source.body ? "" : "正在打开编辑器…");
  }

  function stop() {
    showPreview(false);
    $("document-editor").classList.remove("lake-layout");
    frameStartToken++;
    clearTimeout(timeout);
    iframe?.remove();
    iframe = null;
    loaded = false;
    cancelReads();
  }

  function fallback(reason, missing = []) {
    stop();
    if (!source) {
      phase = "empty";
      return;
    }
    phase = "fallback";
    $("doc-editor").hidden = true;
    $("doc-body").hidden = false;
    displayMarkdown();
    $("retry-editor").hidden = false;
    const failures = {
      frame: "编辑器页面未启动，请检查反向代理是否阻止嵌入",
      timeout: "等待编辑器资源超时",
      bootstrap: "编辑器启动脚本无法加载",
      assets: "编辑器资源未加载",
      runtime: "Lake 运行时初始化失败",
      content: "Lake 未能载入当前文档",
    };
    const files = Array.isArray(missing)
      ? missing.filter((name) => typeof name === "string" && /^[a-z.-]{1,40}$/.test(name)).slice(0, 8)
      : [];
    const detail = failures[reason] || failures.runtime;
    message("editor-status", reason === "manual" ? "正在使用 Markdown 编辑。" :
      detail + (files.length ? "（" + files.join("、") + "）" : "") + "。可暂用 Markdown 编辑。");
  }

  function deliverAssets() {
    if (phase !== "loading" || !booted || !assetPayload || assetsSent) return;
    assetsSent = true;
    logStartup("send-assets", { count: assetPayload.items.length, bytes: assetPayload.bytes,
      fetchMs: assetPayload.ms, networkKb: assetPayload.networkKb });
    send("assets", { items: assetPayload.items });
  }

  function start() {
    stop();
    const token = ++frameStartToken;
    phase = "loading";
    iframeStartedAt = performance.now();
    booted = false;
    assetsSent = false;
    $("doc-editor").hidden = !source;
    $("doc-body").hidden = true;
    $("retry-editor").hidden = true;
    if (source) {
      showPreview(true);
    }
    timeout = setTimeout(() => fallback(booted ? "timeout" : "frame"), 40000);
    loadLakeAssets().then((payload) => {
      if (token !== frameStartToken) return;
      assetPayload = payload;
      deliverAssets();
    }).catch((error) => {
      if (token === frameStartToken && phase === "loading") fallback("assets", error?.missing);
    });
    const mountFrame = () => {
      if (token !== frameStartToken || phase !== "loading") return;
      iframe = node("iframe", "lake-frame");
      iframe.title = "语雀 Lake 正文编辑器";
      iframe.setAttribute("sandbox", "allow-scripts");
      iframe.src = `/editor/lake?v=${LAKE_ASSET_VERSION}`;
      $("doc-editor").replaceChildren(iframe);
      logStartup("iframe-start");
    };
    mountFrame();
  }

  function loadSource() {
    loaded = false;
    clearTimeout(timeout);
    $("doc-editor").hidden = false;
    message("editor-status", $("doc-loading-preview").hidden || !source.body ? "正在载入正文…" : "");
    logStartup("send-document", { revision, bodyChars: source.body.length, htmlChars: source.html?.length || 0,
      lakeChars: source.lake.length });
    send("load", { revision, html: source.html, lake: source.lake, bilingual: source.bilingual,
      directOrigin: state.limits.direct_origin, directTicket: state.limits.direct_read_ticket });
    send("lock", { locked: true });
    timeout = setTimeout(() => fallback("content"), 12000);
  }

  function set(doc, markdown = false) {
    const next = { id: doc.id, body: doc.body, html: doc.editor_html, lake: doc.lake || "",
      bilingual: doc.id.endsWith(":bilingual") };
    if (source && next.id === source.id && next.body === source.body && next.lake === source.lake && next.html === source.html) return;
    source = next;
    revision++;
    outlineHeadings = [];
    pendingHeading = null;
    $("doc-body").value = doc.body;
    if (markdown && phase !== "fallback") fallback("manual");
    else if (phase === "fallback") displayMarkdown();
    else if (phase === "ready") loadSource();
    else if (phase === "empty") start();
    else if (phase === "loading") {
      showPreview(true);
      $("doc-editor").hidden = false;
    }
  }

  function clear() {
    showPreview(false);
    source = null;
    pendingHeading = null;
    outlineHeadings = [];
    revision++;
    stop();
    phase = "empty";
    $("doc-editor").hidden = true;
    $("doc-body").hidden = true;
    $("doc-body").value = "";
    $("retry-editor").hidden = true;
    message("editor-status");
  }

  function showEditor() {
    if (!source) return;
    $("doc-editor").hidden = phase === "fallback";
    $("doc-body").hidden = phase !== "fallback";
  }

  function sendTitle() {
    send("title", { value: $("doc-title").value, readOnly: locked || !loaded });
  }

  // 页面尺寸与正文字号：父页作用于阅读/降级视图，同时下发给 Lake  iframe。
  let pageStyle = { width: "48rem", fontSize: 16 };
  function applyStyle() {
    const host = $("document-editor");
    host.style.setProperty("--writing-width", pageStyle.width);
    host.style.setProperty("--reader-font-size", pageStyle.fontSize + "px");
    send("style", { width: pageStyle.width, fontSize: pageStyle.fontSize });
  }
  function setStyle(next) {
    pageStyle = { ...pageStyle, ...next };
    applyStyle();
  }

  function lock(value) {
    locked = value;
    $("doc-body").readOnly = value;
    if (phase === "ready") {
      send("lock", { locked: locked || !loaded });
      sendTitle();
    }
  }

  async function read() {
    if (!source) throw new Error("请先打开文档。");
    if (phase === "fallback") {
      const value = $("doc-body").value;
      return { body: value === displayedMarkdown ? source.body : value };
    }
    if (!loaded) throw new Error("语雀 Lake 编辑器正在加载，请稍后再试。");
    const id = ++nextRequest;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error("编辑器暂未返回正文，请重试。"));
      }, 5000);
      pending.set(id, { resolve, reject, timer });
      send("read", { id, revision });
    });
  }

  window.addEventListener("message", (event) => {
    const data = event.data;
    if (!iframe || event.source !== iframe.contentWindow || event.origin !== "null" ||
        data?.channel !== "zijing-lake") return;
    if (data.type === "image-upload") {
      relayImageUpload(data, send);
    } else if (data.type === "jump-position" && source && data.revision === revision && Number.isFinite(data.top)) {
      const top = iframe.getBoundingClientRect().top + window.scrollY + data.top;
      window.scrollTo({ top: Math.max(0, top - headingOffset()) });
    } else if (data.type === "copy-selection" && source && data.revision === revision &&
        typeof data.text === "string" && data.text) {
      copyText(data.text);
    } else if (data.type === "booting" && phase === "loading") {
      booted = true;
      logStartup("iframe-booting");
      deliverAssets();
    } else if (data.type === "ready" && phase === "loading") {
      phase = "ready";
      clearTimeout(timeout);
      logStartup("iframe-ready");
      $("document-editor").classList.add("lake-layout");
      if (source) loadSource();
      sendTitle();
      applyStyle();
    } else if (data.type === "title-input" && loaded && !locked && typeof data.value === "string") {
      $("doc-title").value = data.value;
      $("doc-title").dispatchEvent(new Event("input"));
    } else if (data.type === "failed" || (source && data.type === "error" && data.id === undefined && data.revision === revision)) {
      fallback(data.reason, data.missing);
    } else if (source && data.type === "size" && data.revision === revision &&
        Number.isInteger(data.height) && data.height > 0 && data.height <= 16000000) {
      iframe.style.height = `${data.height}px`;
      scheduleOutlineRefresh();
    } else if (source && data.type === "outline" && data.revision === revision && Array.isArray(data.headings)) {
      outlineHeadings = data.headings.filter((heading) => Number.isInteger(heading.index) &&
        Number.isFinite(heading.top) && heading.top >= 0 && heading.top <= 16000000).slice(0, 300);
      if (pendingHeading !== null) jumpToHeading(pendingHeading);
      scheduleOutlineRefresh();
    } else if (source && data.type === "loaded" && data.revision === revision) {
      clearTimeout(timeout);
      loaded = true;
      showPreview(false);
      logStartup("document-loaded");
      send("lock", { locked });
      sendTitle();
      message("editor-status");
    } else if (data.revision === revision && pending.has(data.id)) {
      const { resolve, reject, timer } = pending.get(data.id);
      clearTimeout(timer);
      pending.delete(data.id);
      if (data.type === "snapshot" && !data.changed) resolve({ body: source.body, title: data.title });
      else if (data.type === "snapshot" && typeof data.body === "string" && typeof data.lake === "string") {
        resolve({ body: data.body, lake: data.lake, title: data.title });
      } else {
        reject(new Error("无法读取语雀编辑器的正文。"));
      }
    }
  });

  $("retry-editor").onclick = () => {
    if (source?.html === null || $("doc-body").value !== displayedMarkdown) {
      message("editor-status", "请先保存 Markdown 改动，再重新加载编辑器。");
      return;
    }
    start();
  };

  const markdownField = $("doc-body");
  function copyMarkdownSelection(event) {
    if (!event.isTrusted || phase !== "fallback") return;
    const text = markdownField.value.slice(markdownField.selectionStart, markdownField.selectionEnd);
    if (text) copyText(text);
  }
  markdownField.addEventListener("pointerup", copyMarkdownSelection);
  markdownField.addEventListener("keyup", (event) => {
    if (event.shiftKey || event.key === "Shift" ||
        ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "a")) copyMarkdownSelection(event);
  });

  function warm() {
    loadLakeAssets().catch(() => {});
  }

  return { set, clear, read, lock, warm, showEditor, syncTitle: sendTitle, setStyle, jumpToHeading, jumpToText, scheduleOutlineRefresh, canRead: () => Boolean(source && (phase === "fallback" || loaded)) };
}

// A shared, independent Lake frame for read-only workflow prompt and template previews.
function createLakeReadonlyPreview() {
  const host = document.createElement("div");
  host.className = "lake-readonly-preview";
  const fallback = document.createElement("div");
  fallback.className = "lake-readonly-fallback";
  const frame = document.createElement("iframe");
  frame.className = "lake-frame";
  frame.title = "语雀格式只读预览";
  frame.setAttribute("sandbox", "allow-scripts");
  frame.src = `/editor/lake?v=${LAKE_ASSET_VERSION}`;
  host.append(fallback, frame);
  let payload = null;
  let ready = false;
  let revision = 0;
  let currentMarkup = "";
  let failed = false;
  const send = (type, data = {}) => frame.contentWindow?.postMessage({channel: "zijing-lake", type, ...data}, "*");
  const load = () => {
    if (!ready || !currentMarkup || failed) return;
    revision += 1;
    send("lock", {locked: true});
    send("load", {revision, html: currentMarkup, lake: "", bilingual: false,
      directOrigin: state.limits.direct_origin, directTicket: state.limits.direct_read_ticket});
  };
  window.addEventListener("message", event => {
    const data = event.data;
    if (event.source !== frame.contentWindow || event.origin !== "null" || data?.channel !== "zijing-lake") return;
    if (data.type === "image-upload") {
      relayImageUpload(data, send);
    } else if (data.type === "booting") {
      (payload ? Promise.resolve(payload) : loadLakeAssets()).then(assets => {
        payload = assets;
        send("assets", {items: assets.items});
      }).catch(() => { failed = true; frame.hidden = true; });
    } else if (data.type === "ready") {
      ready = true;
      send("lock", {locked: true});
      load();
    } else if (data.type === "size" && data.revision === revision && Number.isInteger(data.height) && data.height > 0) {
      frame.style.height = `${Math.min(data.height, 16000000)}px`;
    } else if (data.type === "loaded" && data.revision === revision) {
      fallback.hidden = true;
      frame.hidden = false;
    } else if (data.type === "failed" || (data.type === "error" && data.revision === revision)) {
      failed = true;
      frame.hidden = true;
    }
  });
  frame.hidden = true;
  return {
    show(container, markup) {
      currentMarkup = markup || "<p></p>";
      fallback.innerHTML = currentMarkup;
      fallback.hidden = false;
      frame.hidden = true;
      container.replaceChildren(host);
      load();
    },
  };
}
