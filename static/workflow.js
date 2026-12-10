"use strict";

(() => {
  let current = null;
  let navigation = 0;
  let busy = false;
  const tabs = Array.from($("version-tabs").querySelectorAll("[role=tab]"));
  const labels = Object.fromEntries(tabs.map((tab) => [tab.dataset.version, tab.firstChild.textContent.trim()]));
  const formats = { docx: "Word", md: "Markdown", pdf: "PDF", txt: "TXT" };
  const versionEntries = new Map();
  const drafts = new Map();
  let selected = "zh";
  let editorKey = null;
  let exportsKey = null;
  let versionStatus = null;
  let versionRequest = 0;
  let versionTimer;
  const isSource = () => current?.source_view === selected;
  const record = () => current && (drafts.get(selected)?.base || (isSource() ? current : versionEntries.get(selected)));
  const running = () => current && ["queued", "running"].includes(current.state);
  const locked = () => busy || running();
  const endpoint = () => `/api/documents/${current.id}`;
  const editor = createLakeEditor();
  const json = (method, body) => ({ method, body: JSON.stringify(body), headers: { "Content-Type": "application/json" } });

  async function fields(allowUnloaded = false) {
    const displayed = drafts.get(selected)?.values || record();
    const snapshot = allowUnloaded && !editor.canRead() ? {} : await editor.read();
    const body = snapshot.body ?? displayed.body;
    const lake = snapshot.lake ?? (body === displayed.body ? displayed.lake || "" : "");
    return { title: $("doc-title").value, body, lake };
  }

  const dirty = (draft, base) => draft.title !== base.title || draft.body !== base.body || draft.lake !== (base.lake || "");

  function renderVersion() {
    const base = record();
    const key = base ? `${current.id}:${selected}:${base.revision ?? base.version}` : null;
    if (key !== editorKey && base) {
      const values = drafts.get(selected)?.values || base;
      const markdown = values.body !== base.body && !values.lake;
      editor.set({ id: `${current.id}:${selected}`, body: values.body, lake: values.lake,
        editor_html: markdown ? null : base.editor_html }, markdown);
      $("doc-title").value = values.title;
    } else if (!base && current) {
      $("doc-title").value = current.title;
    }
    editorKey = key;
    $("document").classList.toggle("waiting-version", !base);
    $("source-writing-area").hidden = !base;
    $("version-preview").hidden = Boolean(base);
    $("version-panel").setAttribute("aria-labelledby", selected === "original" ? "edit-source" : `version-${selected}`);
    $("edit-source").hidden = current?.source_view !== "original";
    for (const tab of tabs) {
      const view = tab.dataset.version;
      const active = view === selected;
      tab.setAttribute("aria-selected", String(active));
      tab.tabIndex = active || (selected === "original" && view === "zh") ? 0 : -1;
      const mark = tab.querySelector(".source-mark");
      if (mark) mark.hidden = view !== current?.source_view;
    }
    const errorKey = ["zh", "en", "bilingual"].includes(selected) ? "bilingual" : selected;
    const error = versionStatus?.errors?.[errorKey] || versionStatus?.errors?.worker;
    const statuses = {
      pending: "正在准备生成文稿…", queued: "文稿等待生成…", running: "正在生成文稿…",
      failed: "该版本未能生成。", unavailable: "暂时无法生成文稿。", empty: "原稿为空。",
    };
    message("version-message", base || !current ? "" : error || statuses[versionStatus?.state] || "正在读取文稿…");
    $("retry-versions").hidden = Boolean(base) || !["failed", "unavailable"].includes(versionStatus?.state);
    renderExports();
    showControls();
  }

  function rememberVersion(view, result) {
    if (result.body !== undefined && view !== current.source_view) {
      versionEntries.set(view, { ...result, editor_html: result.html });
    }
  }

  async function refreshVersions(ensure = false, retry = false) {
    clearTimeout(versionTimer);
    if (!current) return;
    const requestId = ++versionRequest;
    const url = `${endpoint()}/versions`;
    const view = selected;
    const viewUrl = isSource() || versionEntries.has(view) ? url : `${url}?view=${view}`;
    try {
      let result = ensure ? await api(url, json("POST", { retry })) : await api(viewUrl);
      if (requestId !== versionRequest) return;
      if (!ensure && result.state === "pending") result = await api(url, json("POST", { retry: false }));
      if (requestId !== versionRequest) return;
      if (result.ready.includes(view) && result.body === undefined && viewUrl !== url) result = await api(viewUrl);
      if (requestId !== versionRequest) return;
      rememberVersion(view, result);
      versionStatus = result;
      renderVersion();
      if (["queued", "running"].includes(result.state)) versionTimer = setTimeout(refreshVersions, 2000);
    } catch (error) {
      if (requestId !== versionRequest) return;
      versionStatus = { ...versionStatus, state: "unavailable", errors: { worker: error.message } };
      renderVersion();
    }
  }

  async function switchVersion(view) {
    if (!current || busy || selected === view) return;
    const generation = navigation;
    busy = true;
    showControls();
    try {
      const base = record();
      if (base) {
        const values = await fields(true);
        if (generation !== navigation) return;
        if (dirty(values, base)) drafts.set(selected, { base, values });
        else drafts.delete(selected);
      }
      selected = view;
      renderVersion();
      refreshVersions();
    } catch (error) {
      if (generation === navigation) message("document-message", error.message);
    } finally {
      if (generation === navigation) {
        busy = false;
        showControls();
      }
    }
  }

  for (const tab of tabs) tab.onclick = () => switchVersion(tab.dataset.version);
  $("version-tabs").addEventListener("keydown", (event) => {
    const index = tabs.indexOf(event.target);
    const destinations = {
      ArrowLeft: (index + tabs.length - 1) % tabs.length,
      ArrowRight: (index + 1) % tabs.length,
      Home: 0, End: tabs.length - 1,
    };
    if (index < 0 || !(event.key in destinations)) return;
    event.preventDefault();
    const tab = tabs[destinations[event.key]];
    switchVersion(tab.dataset.version);
    tab.focus();
  });
  $("retry-versions").onclick = () => refreshVersions(true, true);
  $("edit-source").onclick = () => switchVersion("original");

  function libraryItem(doc) {
    const item = node("li");
    const link = node("a", "history-row");
    link.href = `#doc=${doc.id}`;
    link.append(node("strong", "", doc.title), node("span", "meta", doc.kind));
    item.append(link);
    return item;
  }

  function showControls() {
    const disabled = Boolean(locked() || !record());
    $("document-fields").disabled = disabled;
    $("save-document").textContent = current?.saved ? "更新平台文档" : "保存到平台";
    $("doc-title").disabled = disabled;
    $("use-markdown").disabled = disabled;
    $("retry-editor").disabled = disabled;
    editor.lock(disabled);
    const reviewDisabled = disabled || !isSource();
    $("run-review").disabled = reviewDisabled;
    $("keep-all").disabled = reviewDisabled;
    for (const button of $("review-entries").querySelectorAll("button")) button.disabled = reviewDisabled;
    for (const field of $("review-entries").querySelectorAll("input")) field.disabled = reviewDisabled;
  }

  function setCurrent(doc) {
    const opened = current?.id !== doc.id;
    const sourceChanged = opened || current.body !== doc.body;
    const titleChanged = current?.title !== doc.title;
    current = doc;
    if (opened) selected = current.source_view;
    if (sourceChanged || titleChanged) versionEntries.clear();
    if (sourceChanged) {
      versionStatus = null;
      refreshVersions(true);
    }
    const pending = current.review.filter((edit) => edit.status === "pending");
    const applied = current.review.filter((edit) => ["auto", "rule", "accepted"].includes(edit.status));
    const retained = current.review.filter((edit) => edit.status === "kept").length;
    $("review-summary").textContent = current.review.length
      ? `已修正 ${applied.length} 处 · 待确认 ${pending.length} 处 · 已保留 ${retained} 处`
      : current.last_operation === "review" && !Object.keys(current.errors || {}).length
        ? "未发现需要修正的内容。" : "先运行纠错，确认列出的疑似识别错误。";
    $("keep-all").hidden = pending.length < 1;
    $("review-entries").replaceChildren(...pending.map(reviewEntry));
    $("applied-details").hidden = applied.length === 0;
    $("applied-entries").replaceChildren(...applied.slice(0, 500).map((edit) => {
      const item = node("li", "audit-row");
      item.append(node("span", "", `${edit.before} → ${edit.after || "删除"}`), node("span", "meta", edit.reason));
      return item;
    }));
    $("previous-organized").hidden = !current.children.length;
    $("organized-docs").replaceChildren(...current.children.map(libraryItem));
    renderVersion();
  }

  function exportName(view, format) {
    const title = versionStatus?.titles?.[view] || current.title;
    const safeTitle = Array.from(title + " · " + labels[view], (char) =>
      '\\/:*?"<>|'.includes(char) || char.charCodeAt(0) < 32 ? "_" : char
    ).slice(0, 120).join("").replace(/^[ .]+|[ .]+$/g, "");
    return (safeTitle || "文档") + "." + format;
  }

  function renderExports() {
    const body = $("document-exports");
    const key = current ? JSON.stringify([current.id, current.title, versionStatus?.ready, versionStatus?.titles]) : null;
    if (key === exportsKey) return;
    exportsKey = key;
    $("export-heading").textContent = current ? `导出文档： ${current.title}` : "导出文档";
    if (!current) {
      body.replaceChildren();
      return;
    }
    const rows = Object.entries(labels).map(([view, label]) => {
      const row = node("tr");
      const heading = node("th", "", label);
      heading.scope = "row";
      row.append(heading);
      for (const [format, formatLabel] of Object.entries(formats)) {
        const cell = node("td");
        const description = `下载${label} ${formatLabel}`;
        if (view === current.source_view || versionStatus?.ready?.includes(view)) {
          const link = node("a", "button secondary export-download", "下载");
          link.href = endpoint() + "/export/" + format + "?view=" + view;
          link.download = exportName(view, format);
          link.setAttribute("aria-label", description);
          link.onclick = (event) => {
            if (selected !== view || locked()) return;
            event.preventDefault();
            exportVersion(view, format, formatLabel);
          };
          cell.append(link);
        } else {
          const pending = node("button", "button secondary export-download", "下载");
          pending.type = "button";
          pending.disabled = true;
          pending.title = "文稿生成后可下载";
          pending.setAttribute("aria-label", description);
          cell.append(pending);
        }
        row.append(cell);
      }
      return row;
    });
    body.replaceChildren(...rows);
  }

  function exportVersion(view, format, label) {
    action(async (generation) => {
      await saveChanges(false, generation);
      const response = await fetch(endpoint() + "/export/" + format + "?view=" + view);
      if (!response.ok) {
        const error = await response.json().catch(() => ({}));
        throw new Error(error.error || "导出失败。");
      }
      const blob = await response.blob();
      if (generation !== navigation) return;
      const download = node("a");
      download.href = URL.createObjectURL(blob);
      download.download = exportName(view, format);
      document.body.append(download);
      download.click();
      download.remove();
      setTimeout(() => URL.revokeObjectURL(download.href), 10000);
      message("document-message", "已生成 " + label + " 文件。");
    });
  }

  function reviewEntry(edit) {
    const entry = node("li", "review-entry");
    const replacement = node("input");
    replacement.type = "text";
    replacement.value = edit.after;
    replacement.setAttribute("aria-label", `替换「${edit.before}」的文本`);
    const remember = node("input");
    remember.type = "checkbox";
    const rememberLabel = node("label", "meta remember-rule");
    rememberLabel.append(remember, " 保存为固定规则");
    const editRow = node("div", "review-replacement");
    editRow.append(replacement, rememberLabel);
    const accept = node("button", "button secondary", "替换");
    accept.type = "button";
    accept.onclick = () => applyDecision({ decision: "accept", id: edit.id, replacement: replacement.value, remember: remember.checked });
    const keep = node("button", "button secondary", "保留原文");
    keep.type = "button";
    keep.onclick = () => applyDecision({ decision: "keep", id: edit.id });
    const actions = node("div", "document-actions");
    actions.append(accept, keep);
    entry.append(node("strong", "", edit.before), node("div", "meta", edit.reason), editRow, actions);
    return entry;
  }

  async function action(work) {
    if (locked() || !current) return;
    busy = true;
    const generation = navigation;
    showControls();
    message("document-message");
    try {
      await work(generation);
    } catch (error) {
      if (generation === navigation) message("document-message", error.message);
    } finally {
      if (generation === navigation) {
        busy = false;
        showControls();
      }
    }
  }

  async function saveChanges(save, generation = navigation) {
    const base = record();
    const draft = await fields();
    if (generation !== navigation) throw new Error("已离开当前文档。");
    if (!save && !dirty(draft, base)) return;
    const view = selected;
    const source = isSource();
    const path = source ? endpoint() : `${endpoint()}/versions?view=${view}`;
    const revision = source ? { version: base.version } : { revision: base.revision };
    const next = await api(path, json("PUT", { ...draft, ...revision, save }));
    if (generation !== navigation) throw new Error("已离开当前文档。");
    drafts.delete(view);
    if (source) {
      setCurrent(next);
    } else {
      versionRequest++;
      rememberVersion(view, next);
      versionStatus = next;
      current.saved = next.saved;
      renderVersion();
      refreshVersions();
    }
  }

  function applyDecision(options) {
    action(async (generation) => {
      const draft = await fields();
      if (generation !== navigation) return;
      if (dirty(draft, current)) {
        throw new Error("正文有未保存的修改。请保存并重新纠错，再处理此建议。");
      }
      const next = await api(`${endpoint()}/decisions`, json("POST", { ...options, version: current.version }));
      if (generation === navigation) setCurrent(next);
    });
  }

  async function loadDocument(id, generation) {
    if (generation !== navigation) return;
    try {
      const result = await api(`/api/documents/${id}`);
      if (generation !== navigation) return;
      const previous = current?.state;
      setCurrent(result);
      if (running()) {
        const name = result.task?.operation === "review" ? "纠错" : "整理";
        message("document-message", result.state === "queued" ? `${name}等待处理…` : `正在${name}…`);
        setTimeout(() => loadDocument(id, generation), 2000);
      } else {
        const errors = Object.values(result.errors || {});
        message("document-message", errors.length ? errors.join(" ") :
          ["queued", "running"].includes(previous) ? "处理完成。" : "");
      }
    } catch (error) {
      if (generation === navigation) {
        message("document-message", error.message);
        if (running()) setTimeout(() => loadDocument(id, generation), 3500);
      }
    }
  }

  $("save-document").onclick = () => action(async (generation) => {
    await saveChanges(true, generation);
    message("document-message", "已保存到文档库。");
  });
  $("run-review").onclick = () => action(async (generation) => {
    await saveChanges(false, generation);
    const next = await api(`${endpoint()}/process`, json("POST", { operation: "review", version: current.version }));
    if (generation !== navigation) return;
    setCurrent(next);
    message("document-message", "纠错已排队。");
    setTimeout(() => loadDocument(current.id, generation), 1000);
  });
  $("keep-all").onclick = () => applyDecision({ decision: "keep_all" });
  document.querySelectorAll("[data-step]").forEach((button) => {
    button.onclick = () => {
      const panel = $(`step-${button.dataset.step}`);
      panel.focus({ preventScroll: true });
      panel.scrollIntoView({ block: "start", inline: "nearest" });
    };
  });

  async function loadLibrary(generation) {
    message("library-message", "正在读取文档…");
    $("library-list").replaceChildren();
    try {
      const response = await api("/api/documents");
      if (generation !== navigation) return;
      message("library-message", response.documents.length ? "" : "还没有保存到平台的文档。");
      $("library-list").replaceChildren(...response.documents.map(libraryItem));
    } catch (error) {
      if (generation === navigation) message("library-message", error.message);
    }
  }

  function fillDictionary(data) {
    $("custom-words").value = data.words.join("\n");
    $("fixed-rules").value = Object.entries(data.rules).map(([before, after]) => `${before} => ${after}`).join("\n");
  }

  async function dictionary(generation) {
    message("dictionary-message", "正在读取词表…");
    const form = $("dictionary-form");
    form.querySelector("button").disabled = true;
    try {
      const data = await api("/api/dictionary");
      if (generation !== navigation) return;
      fillDictionary(data);
      message("dictionary-message");
      form.querySelector("button").disabled = false;
    } catch (error) {
      if (generation === navigation) message("dictionary-message", error.message);
    }
  }

  $("dictionary-form").onsubmit = async (event) => {
    event.preventDefault();
    const generation = navigation;
    const words = $("custom-words").value.split(/\r?\n/).map((word) => word.trim()).filter(Boolean);
    const entries = [];
    for (const line of $("fixed-rules").value.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const separator = line.indexOf("=>");
      const before = line.slice(0, Math.max(0, separator)).trim();
      if (!before) {
        message("dictionary-message", "每条规则使用「原词 => 替换词」格式。");
        return;
      }
      entries.push([before, line.slice(separator + 2).trim()]);
    }
    try {
      const data = await api("/api/dictionary", json("PUT", { words, rules: Object.fromEntries(entries) }));
      if (generation !== navigation) return;
      fillDictionary(data);
      message("dictionary-message", "词表和固定替换规则已保存。");
    } catch (error) {
      if (generation === navigation) message("dictionary-message", error.message);
    }
  };

  function workflowRoute() {
    const generation = ++navigation;
    const hash = location.hash.slice(1);
    const id = /^doc=([a-f0-9]{32}(?:-\d+)?)$/.exec(hash)?.[1];
    const previous = current;
    current = null;
    busy = false;
    clearTimeout(versionTimer);
    versionRequest++;
    versionStatus = null;
    if (id !== previous?.id) {
      editor.clear();
      $("document-sidebar").scrollTop = 0;
      selected = "zh";
      editorKey = null;
      versionEntries.clear();
      drafts.clear();
      renderVersion();
    }
    if (id) {
      showControls();
      if (id !== previous?.id) {
        $("doc-title").value = "";
        $("review-entries").replaceChildren();
        $("previous-organized").hidden = true;
        $("organized-docs").replaceChildren();
        $("document-exports").replaceChildren();
      }
      message("document-message", "正在读取文档…");
      loadDocument(id, generation);
    } else if (hash === "library") {
      loadLibrary(generation);
    } else if (hash === "dictionary") {
      const returnTo = previous ? `doc=${previous.id}` : "library";
      const back = $("dictionary").querySelector(".card-heading a");
      back.href = `#${returnTo}`;
      back.textContent = previous ? "返回文档" : "返回文档库";
      dictionary(generation);
    }
  }

  window.addEventListener("hashchange", workflowRoute);
  workflowRoute();
})();
