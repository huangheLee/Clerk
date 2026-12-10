"use strict";

(() => {
  let current = null;
  let navigation = 0;
  let busy = false;
  const tabs = Array.from($("version-tabs").querySelectorAll("[role=tab]"));
  let selected = "zh";
  let showOriginal = false;
  let versionStatus = null;
  let versionRequest = 0;
  let versionTimer;
  const translatedSource = () => versionStatus?.native === false && versionStatus.state !== "empty";
  const previewing = () => selected !== "zh" || (!showOriginal && translatedSource());
  const running = () => current && ["queued", "running"].includes(current.state);
  const locked = () => busy || running();
  const endpoint = () => `/api/documents/${current.id}`;
  const editor = createLakeEditor();
  const fields = async () => ({ title: $("doc-title").value, ...await editor.read() });
  const dirty = (draft) => current && (draft.title !== current.title || draft.body !== current.body ||
    (draft.lake !== undefined && draft.lake !== (current.lake || "")));
  const json = (method, body) => ({ method, body: JSON.stringify(body), headers: { "Content-Type": "application/json" } });

  function renderVersion() {
    const preview = Boolean(previewing());
    $("document").classList.toggle("showing-version", preview);
    $("source-writing-area").hidden = preview;
    $("version-preview").hidden = !preview;
    $("version-panel").setAttribute("aria-labelledby", `version-${selected}`);
    $("edit-source").hidden = selected !== "zh" || !translatedSource();
    $("edit-source").textContent = showOriginal ? "查看中文译稿" : "编辑原稿";
    for (const tab of tabs) {
      const active = tab.dataset.version === selected;
      tab.setAttribute("aria-selected", String(active));
      tab.tabIndex = active ? 0 : -1;
    }
    const article = $("version-body");
    const html = versionStatus?.view === selected ? versionStatus.html : "";
    if (article.dataset.view !== selected || article.innerHTML !== (html || "")) {
      article.innerHTML = html || "";
      article.dataset.view = selected;
      $("version-preview").scrollTop = 0;
    }
    article.lang = selected === "en" ? "en" : "zh-CN";
    const key = ["zh", "en", "bilingual"].includes(selected) ? "bilingual" : selected;
    const error = versionStatus?.errors?.[key] || versionStatus?.errors?.worker;
    const statuses = {
      pending: "正在准备生成文稿…", queued: "文稿等待生成…", running: "正在生成文稿…",
      failed: "该版本未能生成。", unavailable: "暂时无法生成文稿。", empty: "原稿为空。",
    };
    message("version-message", html || !preview ? "" : error || statuses[versionStatus?.state] || "正在读取文稿…");
    $("retry-versions").hidden = Boolean(html) || !["failed", "unavailable"].includes(versionStatus?.state);
    showControls();
  }

  async function refreshVersions(ensure = false, retry = false) {
    clearTimeout(versionTimer);
    if (!current) return;
    const requestId = ++versionRequest;
    const url = `${endpoint()}/versions`;
    const view = selected;
    try {
      let result = ensure ? await api(url, json("POST", { retry })) : await api(`${url}?view=${view}`);
      if (requestId !== versionRequest) return;
      if (!ensure && result.state === "pending") {
        result = await api(url, json("POST", { retry: false }));
      }
      if (requestId !== versionRequest) return;
      if (result.ready.includes(view) && !result.html && (view !== "zh" || !result.native)) {
        result = await api(`${url}?view=${view}`);
      }
      if (requestId !== versionRequest) return;
      versionStatus = { ...result, view };
      renderVersion();
      if (["queued", "running"].includes(result.state)) {
        versionTimer = setTimeout(refreshVersions, 2000);
      }
    } catch (error) {
      if (requestId !== versionRequest) return;
      versionStatus = { ...versionStatus, state: "unavailable", errors: { worker: error.message } };
      renderVersion();
    }
  }

  function switchVersion(tab) {
    if (selected === tab.dataset.version) return;
    selected = tab.dataset.version;
    showOriginal = false;
    renderVersion();
    refreshVersions();
  }

  for (const tab of tabs) tab.onclick = () => switchVersion(tab);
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
    switchVersion(tab);
    tab.focus();
  });
  $("retry-versions").onclick = () => refreshVersions(true, true);
  $("edit-source").onclick = () => {
    showOriginal = !showOriginal;
    renderVersion();
    if (showOriginal) $("doc-title").focus();
  };

  function chooseStep(step) {
    document.querySelectorAll("[data-step]").forEach((button) => {
      button.setAttribute("aria-pressed", String(button.dataset.step === step));
      $(`step-${button.dataset.step}`).hidden = button.dataset.step !== step;
    });
  }

  const sidebarToggle = $("document-sidebar-toggle");

  function showSidebar(open) {
    $("document").classList.toggle("sidebar-open", open);
    sidebarToggle.setAttribute("aria-expanded", String(open));
    sidebarToggle.textContent = open ? "收起操作" : "文档操作";
  }

  sidebarToggle.onclick = () => showSidebar(sidebarToggle.getAttribute("aria-expanded") !== "true");
  window.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && sidebarToggle.getAttribute("aria-expanded") === "true") {
      showSidebar(false);
      if (sidebarToggle.offsetWidth) sidebarToggle.focus();
    }
  });

  function libraryItem(doc) {
    const item = node("li");
    const link = node("a", "history-row");
    link.href = `#doc=${doc.id}`;
    link.append(node("strong", "", doc.title), node("span", "meta", doc.kind));
    item.append(link);
    return item;
  }

  function showControls() {
    const sourceDisabled = Boolean(locked() || !current);
    const disabled = sourceDisabled || Boolean(previewing());
    $("document-fields").disabled = disabled;
    $("doc-title").disabled = sourceDisabled;
    $("doc-title").readOnly = Boolean(previewing());
    $("use-markdown").disabled = disabled;
    $("retry-editor").disabled = disabled;
    editor.lock(sourceDisabled);
    $("organize-options").disabled = disabled;
    $("run-review").disabled = disabled;
    $("keep-all").disabled = disabled;
    for (const button of $("review-entries").querySelectorAll("button")) button.disabled = disabled;
    for (const field of $("review-entries").querySelectorAll("input")) field.disabled = disabled;
  }

  function setCurrent(doc) {
    const sourceChanged = current?.id !== doc.id || current.body !== doc.body;
    current = doc;
    $("doc-title").value = current.title;
    if (sourceChanged) {
      versionStatus = null;
      renderVersion();
      refreshVersions(true);
    }
    editor.set(doc);
    const isTranscript = current.kind === "转录";
    const prefix = isTranscript ? "task" : "doc";
    $("back-transcription").href = current.origin ? `#${prefix}=${current.origin}` : "#workspace";
    $("back-transcription").textContent = isTranscript ? "转录" : "返回原文";
    $("save-document").textContent = current.saved ? "更新平台文档" : "保存到平台";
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
    $("organized-docs").replaceChildren(...current.children.map(libraryItem));
    $("document-exports").replaceChildren(...Object.entries({ docx: "Word", md: "Markdown", pdf: "PDF", txt: "TXT" })
      .map(([format, label]) => {
        const link = node("a", "button secondary", label);
        link.href = `${endpoint()}/export/${format}`;
        link.download = "";
        link.onclick = (event) => {
          event.preventDefault();
          const path = new URL(link.href);
          const view = previewing() ? selected : "";
          if (view) path.searchParams.set("view", view);
          action(async (generation) => {
            if (!view) await saveChanges(false, generation);
            const response = await fetch(path);
            if (!response.ok) {
              const error = await response.json().catch(() => ({}));
              throw new Error(error.error || "导出失败。");
            }
            const blob = await response.blob();
            if (generation !== navigation) return;
            const download = node("a");
            download.href = URL.createObjectURL(blob);
            const versionName = view ? tabs.find((tab) => tab.dataset.version === view).textContent : "";
            download.download = `${current.title}${versionName ? " · " + versionName : ""}.${format}`;
            document.body.append(download);
            download.click();
            download.remove();
            setTimeout(() => URL.revokeObjectURL(download.href), 10000);
            message("document-message", `已生成 ${label} 文件。`);
          });
        };
        return link;
      }));
    showControls();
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
    const draft = await fields();
    if (generation !== navigation) throw new Error("已离开当前文档。");
    if (!save && !dirty(draft)) return;
    const next = await api(endpoint(), json("PUT", { ...draft, version: current.version, save }));
    if (generation !== navigation) throw new Error("已离开当前文档。");
    setCurrent(next);
  }

  function applyDecision(options) {
    action(async (generation) => {
      const draft = await fields();
      if (generation !== navigation) return;
      if (dirty(draft)) {
        throw new Error("正文有未保存的修改。请保存并重新纠错，再处理此建议。");
      }
      const next = await api(`${endpoint()}/decisions`, json("POST", { ...options, version: current.version }));
      if (generation === navigation) setCurrent(next);
    });
  }

  function processDocument(operation) {
    action(async (generation) => {
      await saveChanges(false, generation);
      const options = { operation, version: current.version };
      if (operation === "organize") {
        options.modes = Array.from(document.querySelectorAll('input[name="direction"]:checked'), (input) => input.value);
        options.topics = $("split-topics").checked;
        options.language = $("organize-language").value;
      }
      const next = await api(`${endpoint()}/process`, json("POST", options));
      if (generation !== navigation) return;
      setCurrent(next);
      message("document-message", operation === "review" ? "纠错已排队。" : "整理已排队。");
      setTimeout(() => loadDocument(current.id, generation), 1000);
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
  $("run-review").onclick = () => processDocument("review");
  $("run-organize").onclick = () => processDocument("organize");
  $("keep-all").onclick = () => applyDecision({ decision: "keep_all" });
  document.querySelectorAll("[data-step]").forEach((button) => {
    button.onclick = () => chooseStep(button.dataset.step);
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
      showSidebar(false);
      selected = "zh";
      showOriginal = false;
      renderVersion();
    }
    if (id) {
      showControls();
      if (id !== previous?.id) {
        chooseStep("review");
        $("doc-title").value = "";
        $("review-entries").replaceChildren();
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
