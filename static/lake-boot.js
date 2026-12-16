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
  window.KITCHEN_URL = document.currentScript?.dataset.icons;
  const send = (type, details = {}) => {
    window.parent.postMessage({ channel: "zijing-lake", type, ...details }, origin);
  };
  window.lakeBridge = { origin, send, missing: [] };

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

  window.addEventListener("error", (event) => {
    const url = event.target?.src || event.target?.href;
    if (typeof url !== "string") return;
    const path = new URL(url, location.href).pathname;
    if (path.startsWith("/editor/lake-assets/")) window.lakeBridge.missing.push(path.split("/").pop());
    if (path === "/static/lake-frame.js") send("failed", { reason: "bootstrap" });
  }, true);
  send("booting");
})();
