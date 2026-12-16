"use strict";

(() => {
  try {
    if (PerformanceObserver.supportedEntryTypes?.includes("longtask")) {
      const observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          if (entry.duration < 40) continue;
          console.log("[LakePerf][iframe] long-task", {
            startMs: Math.round(entry.startTime), durationMs: Math.round(entry.duration),
            attribution: entry.attribution?.map((item) => ({ name: item.name, containerType: item.containerType })) || [],
          });
        }
      });
      observer.observe({ type: "longtask", buffered: true });
    }
  } catch { /* Long task timing is optional. */ }

  const origin = new URL(location.href).origin;
  const send = (type, details = {}) => {
    window.parent.postMessage({ channel: "zijing-lake", type, ...details }, origin);
  };
  const stats = { count: 0, bytes: 0, receivedMs: null, injectedMs: null, items: [] };
  const missing = [];
  window.lakeBridge = { origin, send, missing, stats };

  function memoryStorage() {
    const data = new Map();
    return {
      get length() { return data.size; },
      key(index) { return [...data.keys()][index] ?? null; },
      getItem(key) { return data.get(String(key)) ?? null; },
      setItem(key, value) { data.set(String(key), String(value)); },
      removeItem(key) { data.delete(String(key)); },
      clear() { data.clear(); },
    };
  }

  // The opaque iframe only needs temporary storage for the editor's UI preferences.
  for (const name of ["localStorage", "sessionStorage"]) {
    try {
      window[name].getItem("lake");
    } catch {
      Object.defineProperty(window, name, { value: memoryStorage(), configurable: true });
    }
  }
  try {
    void document.cookie;
  } catch {
    Object.defineProperty(document, "cookie", { get: () => "", set() {} });
  }

  // This document is sandboxed, so its origin is opaque and the browser refuses to
  // reuse the HTTP cache for anything it requests. The parent page fetches the editor
  // assets where caching does work and hands the bytes over, and they are injected
  // here as blob: URLs; only this bootstrap file is ever requested by the frame.
  const decoder = new TextDecoder();

  function reportFailure(name) {
    if (!missing.includes(name)) missing.push(name);
    // Only the first failure is reported; the parent falls back to Markdown editing.
    if (missing.length === 1) {
      send("failed", { reason: name === "lake-frame.js" || name === "paragraphs.js" ? "bootstrap" : "assets",
        missing });
    }
  }

  function scriptSource(bytes) {
    return URL.createObjectURL(new Blob([bytes], { type: "application/javascript" }));
  }

  function inject(items) {
    const startedAt = performance.now();
    for (const item of items) {
      const bytes = item.bytes.byteLength;
      stats.bytes += bytes;
      stats.items.push({ name: item.name, kind: item.kind, kb: Math.round(bytes / 1024),
        atMs: Math.round(performance.now() - startedAt) });
      if (item.kind === "css") {
        const style = document.createElement("style");
        style.dataset.asset = item.name;
        style.textContent = decoder.decode(item.bytes);
        document.head.append(style);
      } else if (item.kind === "icons") {
        // Lake loads the toolbar icons from this URL while creating the editor.
        window.KITCHEN_URL = scriptSource(item.bytes);
      } else {
        const script = document.createElement("script");
        script.dataset.asset = item.name;
        // async=false keeps the injected files executing in manifest order.
        script.async = false;
        script.src = scriptSource(item.bytes);
        script.addEventListener("error", () => reportFailure(item.name));
        document.head.append(script);
      }
      console.log("[LakePerf][iframe] asset-injected", item.name, {
        kind: item.kind, kb: Math.round(bytes / 1024), atMs: Math.round(performance.now() - startedAt),
      });
    }
    stats.count = items.length;
    stats.injectedMs = Math.round(performance.now() - startedAt);
    console.log("[LakePerf][iframe] assets-injected", {
      count: stats.count, totalKb: Math.round(stats.bytes / 1024), durationMs: stats.injectedMs,
    });
  }

  function payload(data) {
    if (!Array.isArray(data?.items) || !data.items.length || data.items.length > 32) return null;
    const items = [];
    for (const item of data.items) {
      if (typeof item?.name !== "string" || !/^[a-z.-]{1,40}$/.test(item.name)) return null;
      if (!["css", "script", "icons"].includes(item.kind)) return null;
      if (!(item.bytes instanceof ArrayBuffer) || !item.bytes.byteLength) return null;
      items.push({ name: item.name, kind: item.kind, bytes: item.bytes });
    }
    return items;
  }

  window.addEventListener("message", (event) => {
    const data = event.data;
    if (event.source !== window.parent || event.origin !== origin || data?.channel !== "zijing-lake") return;
    if (data.type !== "assets" || stats.count) return;
    stats.receivedMs = Math.round(performance.now());
    const items = payload(data);
    if (!items) {
      send("failed", { reason: "assets", missing });
      return;
    }
    try {
      inject(items);
    } catch {
      send("failed", { reason: "assets", missing });
    }
  });

  send("booting");
})();
