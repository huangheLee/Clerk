"use strict";

(() => {
  let current = null;
  let navigation = 0;
  let busy = false;
  const tabs = Array.from($("version-tabs").querySelectorAll("[role=tab]"));
  const labels = Object.fromEntries(tabs.map((tab) => [tab.dataset.version, tab.firstChild.textContent.trim()]));
  const versionEntries = new Map();
  const drafts = new Map();
  const parkedDrafts = new Map();
  const editOnOpen = new Set();
  let selected = "zh";
  let copyToastTimer;
  let editorKey = null;
  let versionStatus = null;
  let versionRequest = 0;
  let versionTimer;
  const isSource = () => current?.source_view === selected;
  const record = () => current && (drafts.get(selected)?.base || (isSource() ? current : versionEntries.get(selected)));
  const running = () => current && ["queued", "running"].includes(current.state);
  const locked = () => busy || running();
  const endpoint = () => `/api/documents/${current.id}`;
  const editor = createLakeEditor(copyText);
  const workflowReadonlyPreview = createLakeReadonlyPreview();
  let readingTrack = null;
  let readingRequest = 0;
  let readingTimer = null;
  let readingRendered = "";
  let readingMarked = -1;
  const readingPlayer = $("reading-player");
  const readingSeek = $("reading-seek");
  const readingPlay = $("reading-play");
  let readingSeeking = false;

  function syncReadingPlayer() {
    const duration = Number.isFinite(readingPlayer.duration) ? readingPlayer.duration : 0;
    const current = Number.isFinite(readingPlayer.currentTime) ? readingPlayer.currentTime : 0;
    if (!readingSeeking) readingSeek.value = String(Math.min(current, duration || current));
    if (duration > 0) readingSeek.max = String(duration);
    $("reading-current-time").textContent = formatDuration(current);
    $("reading-total-time").textContent = formatDuration(duration);
    const playing = !readingPlayer.paused && !readingPlayer.ended;
    const label = playing ? "暂停" : "播放";
    readingPlay.setAttribute("aria-label", label);
    readingPlay.title = label;
    readingPlay.innerHTML = playing
      ? '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M6 5h4v14H6zM14 5h4v14h-4z"/></svg>'
      : '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg>';
  }

  function readingSegmentAt(time) {
    const segments = readingTrack?.segments || [];
    let left = 0, right = segments.length - 1;
    while (left <= right) {
      const middle = (left + right) >> 1;
      if (time < segments[middle].start) right = middle - 1;
      else if (time >= segments[middle].end) left = middle + 1;
      else return middle;
    }
    return -1;
  }

  function clearReadingMarks() {
    for (const mark of $("doc-reader").querySelectorAll(".reading-highlight")) {
      mark.replaceWith(...mark.childNodes);
    }
    $("doc-reader").normalize();
  }

  function markReading() {
    const alignment = readingTrack?.alignment;
    const index = readingSegmentAt(readingPlayer.currentTime);
    if (index === readingMarked) return;
    readingMarked = index;
    clearReadingMarks();
    if (index < 0 || !alignment || $("doc-reader").hidden) return;
    const selectedUnits = [alignment.links?.[index], alignment.dual_links?.[index]]
      .filter(value => Number.isInteger(value));
    const reader = $("doc-reader");
    const textNodes = [];
    const walker = document.createTreeWalker(reader, NodeFilter.SHOW_TEXT);
    let item, flat = "";
    while ((item = walker.nextNode())) {
      textNodes.push({node: item, start: flat.length, end: flat.length + item.data.length});
      flat += item.data;
    }
    let compact = "", positions = [];
    for (let at = 0; at < flat.length; at++) {
      const char = /\s/.test(flat[at]) ? " " : flat[at];
      if (char === " " && compact.endsWith(" ")) continue;
      compact += char;
      positions.push(at);
    }
    let cursor = 0;
    const ranges = [];
    for (const [unitIndex, unit] of (alignment.units || []).entries()) {
      const quote = unit.text.replace(/\s+/g, " ").trim();
      let at = compact.indexOf(quote, cursor);
      if (at < 0) at = compact.indexOf(quote);
      if (at < 0) continue;
      cursor = at + quote.length;
      if (selectedUnits.includes(unitIndex)) ranges.push([positions[at], positions[at + quote.length - 1] + 1]);
    }
    for (const [start, end] of ranges.reverse()) {
      for (const entry of [...textNodes].reverse()) {
        const from = Math.max(start, entry.start), to = Math.min(end, entry.end);
        if (from >= to) continue;
        const range = document.createRange();
        range.setStart(entry.node, from - entry.start);
        range.setEnd(entry.node, to - entry.start);
        const mark = document.createElement("span");
        mark.className = "reading-highlight";
        range.surroundContents(mark);
      }
    }
    reader.querySelector(".reading-highlight")?.scrollIntoView({block: "nearest"});
  }

  function renderReading() {
    const base = record();
    const controls = $("reading-controls");
    controls.hidden = !current || !base;
    if (!current || !base) return;
    const track = readingTrack;
    $("reading-name").textContent = track?.name || "";
    $("reading-remove").hidden = !track;
    $("reading-card").hidden = !track;
    $("reading-add").hidden = Boolean(track);
    $("reading-retry").hidden = track?.state !== "failed";
    $("reading-player-row").hidden = !track;
    readingPlayer.hidden = !track;
    if (track && readingPlayer.dataset.generation !== track.generation) {
      readingPlayer.pause();
      readingPlayer.src = window.directMediaUrl(track.file);
      readingPlayer.dataset.generation = track.generation;
    }
    if (!track) {
      readingPlayer.pause();
      readingPlayer.removeAttribute("src");
      delete readingPlayer.dataset.generation;
      readingPlayer.load();
      readingSeeking = false;
      readingSeek.value = "0";
      readingSeek.max = "0";
      syncReadingPlayer();
    }
    const stateText = {queued: "正在排队生成领读关联…", running: "正在识别与匹配朗读句子…",
      failed: track?.error || "领读关联失败。", ready: "音频与文档已关联。"};
    if (track?.state === "running" && track.progress?.total)
      stateText.running = `正在识别与匹配朗读句子… ${track.progress.done}/${track.progress.total} 段`;
    const linked = track?.alignment?.links?.filter((value, index) => Number.isInteger(value) ||
      Number.isInteger(track.alignment.dual_links?.[index])).length;
    $("reading-status").textContent = track?.state === "ready" && linked !== undefined
      ? `已匹配 ${linked}/${track.segments.length} 句；未匹配或不准确的句子可手工校对。`
      : track ? stateText[track.state] || "" : "可添加朗读音频，播放时高亮对应正文。";
    const progress = $("reading-progress");
    const total = Number(track?.progress?.total);
    const done = Number(track?.progress?.done);
    progress.hidden = track?.state !== "running" || !Number.isFinite(total) || total <= 0;
    if (!progress.hidden) {
      const percent = Number.isFinite(done) ? Math.round(Math.min(100, Math.max(0, done / total * 100))) : 0;
      progress.setAttribute("aria-valuenow", String(percent));
      $("reading-progress-fill").style.width = `${percent}%`;
    }
    $("reading-review").hidden = !track?.alignment || track.state !== "ready";
    const showReader = !current.editing && track?.state === "ready" && track.alignment;
    const reader = $("doc-reader");
    reader.hidden = !showReader;
    if (showReader) {
      const key = `${current.id}:${selected}:${base.revision ?? base.version}:${track.generation}:${track.alignment.fingerprint}`;
      if (readingRendered !== key) {
        reader.innerHTML = base.editor_html || base.html || "";
        readingRendered = key;
        readingMarked = -1;
      }
      $("doc-editor").hidden = true;
      $("doc-body").hidden = true;
      markReading();
    } else {
      const wasReading = Boolean(readingRendered);
      readingRendered = "";
      readingMarked = -1;
      clearReadingMarks();
      if (wasReading) editor.showEditor();
    }
  }

  async function loadReadingTrack() {
    clearTimeout(readingTimer);
    if (!current) return;
    const request = ++readingRequest;
    const id = current.id, view = selected;
    try {
      const result = await api(`/api/documents/${id}/reading-audio?view=${encodeURIComponent(view)}`);
      if (request !== readingRequest || current?.id !== id || selected !== view) return;
      readingTrack = result.track;
      renderReading();
      if (["queued", "running"].includes(readingTrack?.state)) readingTimer = setTimeout(loadReadingTrack, 2000);
    } catch (error) {
      if (request === readingRequest) $("reading-status").textContent = error.message;
    }
  }

  readingPlayer.addEventListener("timeupdate", () => { syncReadingPlayer(); markReading(); });
  readingPlayer.addEventListener("loadedmetadata", syncReadingPlayer);
  readingPlayer.addEventListener("durationchange", syncReadingPlayer);
  readingPlayer.addEventListener("play", syncReadingPlayer);
  readingPlayer.addEventListener("pause", syncReadingPlayer);
  readingPlayer.addEventListener("ended", syncReadingPlayer);
  readingPlayer.addEventListener("seeked", () => { readingMarked = -1; markReading(); });
  readingPlayer.addEventListener("ended", () => { readingMarked = -1; clearReadingMarks(); });
  readingPlay.onclick = () => {
    if (readingPlayer.paused) readingPlayer.play().catch(() => {});
    else readingPlayer.pause();
  };
  readingSeek.addEventListener("input", () => {
    readingSeeking = true;
    $("reading-current-time").textContent = formatDuration(Number(readingSeek.value));
  });
  readingSeek.addEventListener("change", () => {
    readingPlayer.currentTime = Number(readingSeek.value);
    readingSeeking = false;
  });

  async function attachReading(jobId, index, generation) {
    await saveChanges(false, generation);
    if (generation !== navigation || !current) throw new Error("已离开当前文档。");
    const result = await api(`${endpoint()}/reading-audio`, json("POST", {
      job_id: jobId, index, version: current.version,
    }));
    if (generation !== navigation) return;
    readingTrack = result.track;
    renderReading();
    loadReadingTrack();
  }

  $("reading-upload").onchange = async (event) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file || !current) return;
    action(async (generation) => {
      let draftId = null;
      try {
        $("reading-status").textContent = "正在上传领读音频…";
        const definition = {items: [{kind: "file", name: file.name, size: file.size, start: 0, end: null}],
          groups: [{indices: [0], name: "", merge_media: false}]};
        const draft = await api("/api/jobs", json("POST", definition));
        draftId = draft.id;
        const chunk = state.limits.upload_chunk;
        for (let offset = 0; offset < file.size; offset += chunk) {
          await uploadPiece(`/api/jobs/${draftId}/files/0`, file, offset, offset, file.size, "reading-status", chunk);
          $("reading-status").textContent = `正在上传领读音频… ${Math.min(100, Math.round((offset + chunk) / file.size * 100))}%`;
        }
        await attachReading(draftId, 0, generation);
      } finally {
        if (draftId) api(`/api/jobs/${draftId}`, {method: "DELETE"}).catch(() => {});
      }
    });
  };

  const sourceDialog = $("reading-source-dialog");
  const sourceTabs = Array.from(sourceDialog.querySelectorAll('[role="tab"]'));
  let libraryRequest = 0;
  function selectSource(tab) {
    ++libraryRequest;
    for (const item of sourceTabs) {
      const selected = item === tab;
      item.setAttribute("aria-selected", String(selected));
      item.tabIndex = selected ? 0 : -1;
      $(item.getAttribute("aria-controls")).hidden = !selected;
    }
    if (tab.id === "reading-library-tab") loadLibrary(libraryRequest);
  }
  sourceTabs.forEach((tab, index) => {
    tab.onclick = () => selectSource(tab);
    tab.onkeydown = event => {
      const next = {ArrowLeft: 1 - index, ArrowRight: 1 - index, Home: 0, End: 1}[event.key];
      if (next === undefined) return;
      event.preventDefault();
      selectSource(sourceTabs[next]);
      sourceTabs[next].focus();
    };
  });
  $("reading-add").onclick = () => {
    selectSource(sourceTabs[0]);
    sourceDialog.showModal();
    sourceTabs[0].focus();
  };
  $("reading-upload-choice").onclick = () => {
    sourceDialog.close();
    $("reading-upload").click();
  };
  async function loadLibrary(request) {
    if (!current) return;
    $("reading-library-list").replaceChildren();
    $("reading-library-status").textContent = "正在读取文件中心…";

    try {
      const response = await api("/api/files?group=" + encodeURIComponent(current.group_id || ""));
      if (request !== libraryRequest || !sourceDialog.open) return;
      const files = response.files.filter(file => file.type === "audio" && file.job_id);
      $("reading-library-status").textContent = files.length ? "" : "当前分组没有音频文件。";
      $("reading-library-list").replaceChildren(...files.map(file => {
        const button = node("button", "button secondary", file.name);
        button.type = "button";
        button.onclick = () => action(async (generation) => {
          const index = Number(file.url.match(/\/files\/(\d+)$/)?.[1]);
          if (!Number.isInteger(index)) throw new Error("文件来源无效。");
          await attachReading(file.job_id, index, generation);
          sourceDialog.close();
        });
        return button;
      }));
    } catch (error) {
      if (request === libraryRequest) $("reading-library-status").textContent = error.message;
    }
  }
  $("reading-remove").onclick = () => action(async (generation) => {
    await api(`${endpoint()}/reading-audio`, json("DELETE", {version: current.version}));
    if (generation !== navigation) return;
    readingTrack = null;
    renderReading();
  });
  $("reading-retry").onclick = () => action(async (generation) => {
    const result = await api(`${endpoint()}/reading-audio/retry`, {method: "POST"});
    if (generation !== navigation) return;
    readingTrack = result.track;
    renderReading();
    loadReadingTrack();
  });

  function populateReadingReview() {
    const alignment = readingTrack?.alignment;
    if (!alignment) return;
    const segment = $("reading-segment");
    segment.replaceChildren(...readingTrack.segments.map((item, index) =>
      new Option(`${Math.floor(item.start / 60)}:${String(Math.floor(item.start % 60)).padStart(2, "0")} ${item.text.slice(0, 75)}`,
        String(index))));
    const unit = $("reading-unit");
    unit.replaceChildren(...alignment.units.map((item, index) => new Option(item.text.slice(0, 100), String(index))));
    const index = Math.max(0, readingSegmentAt(readingPlayer.currentTime));
    segment.value = String(index);
    unit.value = String(alignment.links[index] ?? 0);
  }
  $("reading-review-toggle").onclick = () => {
    const fields = $("reading-review-fields");
    fields.hidden = !fields.hidden;
    if (!fields.hidden) populateReadingReview();
  };
  $("reading-segment").onchange = () => {
    const index = Number($("reading-segment").value);
    const segment = readingTrack?.segments?.[index];
    if (segment) readingPlayer.currentTime = segment.start;
    $("reading-unit").value = String(readingTrack?.alignment?.links?.[index] ?? 0);
  };
  $("reading-link-save").onclick = () => action(async (generation) => {
    const result = await api(`${endpoint()}/reading-audio/link`, json("PUT", {
      view: selected, segment: Number($("reading-segment").value), unit: Number($("reading-unit").value),
    }));
    if (generation !== navigation) return;
    readingTrack.alignment = result.alignment;
    readingMarked = -1;
    markReading();
    $("reading-status").textContent = "对应关系已保存。";
  });
  const mobileDocumentLayout = window.matchMedia("(max-width: 780px)");
  function placeDocumentTopMain() {
    const main = $("document-top-main");
    if (mobileDocumentLayout.matches) $("document-title-row").append(main);
    else $("document-topbar").insertBefore(main, $("document-fields"));
  }
  placeDocumentTopMain();
  mobileDocumentLayout.addEventListener("change", () => {
    placeDocumentTopMain();
    renderTopInfo();
  });
  const json = (method, body) => ({ method, body: JSON.stringify(body), headers: { "Content-Type": "application/json" } });

  function renderOutline(body = "", html = "") {
    const headings = [];
    const reader = $("doc-reader");
    const lines = reader.hidden ? String(body).split(/\r?\n/) : [];
    for (let index = 0; index < lines.length; index++) {
      const atx = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/.exec(lines[index]);
      if (atx) {
        headings.push({ level: atx[1].length, title: atx[2] });
        continue;
      }
      if (lines[index].trim() && index + 1 < lines.length) {
        const setext = /^\s{0,3}(=+|-+)\s*$/.exec(lines[index + 1]);
        if (setext) headings.push({ level: setext[1][0] === "=" ? 1 : 2, title: lines[index].trim() });
      }
    }
    if (!headings.length && (!reader.hidden || html)) {
      const parsed = reader.hidden ? new DOMParser().parseFromString(html, "text/html") : reader;
      for (const heading of parsed.querySelectorAll("h1,h2,h3,h4,h5,h6")) {
        headings.push({ level: Number(heading.tagName.slice(1)), title: heading.textContent.trim() });
      }
    }
    const items = headings.filter((heading) => heading.title).map((heading, index) => {
      const item = node("li", "outline-item");
      const button = node("button", "outline-jump", heading.title.replace(/[*_`]/g, ""));
      button.type = "button";
      button.onclick = () => editor.jumpToHeading(index);
      item.append(button);
      item.dataset.outlineIndex = String(index);
      item.style.setProperty("--outline-depth", heading.level - 1);
      return item;
    });
    if (!items.length) items.push(node("li", "outline-empty", "当前文档没有标题"));
    $("outline-list").replaceChildren(...items);
  }

  function copyReaderSelection() {
    const selection = window.getSelection();
    const reader = $("doc-reader");
    if (!reader.hidden && selection && !selection.isCollapsed &&
        reader.contains(selection.anchorNode) && reader.contains(selection.focusNode)) copyText(selection.toString());
  }
  document.addEventListener("pointerup", copyReaderSelection);
  document.addEventListener("keyup", event => {
    if (event.shiftKey || event.key === "Shift" ||
        ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "a")) copyReaderSelection();
  });

  function showCopyToast(text) {
    const toast = $("copy-toast");
    toast.textContent = text;
    toast.hidden = false;
    clearTimeout(copyToastTimer);
    copyToastTimer = setTimeout(() => { toast.hidden = true; }, 2000);
  }

  async function fields(allowUnloaded = false) {
    const displayed = drafts.get(selected)?.values || record();
    const snapshot = !current.editing || (allowUnloaded && !editor.canRead()) ? {} : await editor.read();
    const body = snapshot.body ?? displayed.body;
    const lake = snapshot.lake ?? (body === displayed.body ? displayed.lake || "" : "");
    return { title: snapshot.title ?? $("doc-title").value, body, lake };
  }

  async function copyText(text) {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch {
      // Fall back for browsers or pages without clipboard permission.
    }
    const active = document.activeElement;
    const field = node("textarea", "sr-only");
    field.value = text;
    field.setAttribute("readonly", "");
    document.body.append(field);
    field.select();
    let copied = false;
    try { copied = document.execCommand("copy"); }
    catch { copied = false; }
    field.remove();
    active?.focus({ preventScroll: true });
    return copied;
  }

  const dirty = (draft, base) => draft.title !== base.title || draft.body !== base.body || draft.lake !== (base.lake || "");

  function renderVersion() {
    const base = record();
    const values = drafts.get(selected)?.values || base;
    const reading = Boolean(base && !current.editing);
    $("source-writing-area").hidden = !base;
    const key = base ? `${current.id}:${selected}:${base.revision ?? base.version}:${reading}` : null;
    if (key !== editorKey && base) {
      const markdown = values.body !== base.body && !values.lake;
      editor.set({ id: `${current.id}:${selected}`, body: values.body, lake: values.lake,
        editor_html: markdown ? null : base.editor_html }, markdown);
      $("doc-title").value = values.title;
    } else if (!base && current) {
      $("doc-title").value = current.title;
    }
    editor.syncTitle();
    editorKey = key;
    $("document").classList.toggle("waiting-version", !base);
    $("source-writing-area").hidden = !base;
    $("version-preview").hidden = Boolean(base);
    $("version-panel").setAttribute("aria-labelledby", selected === "original" ? "edit-source" : `version-${selected}`);
    $("edit-source").hidden = current?.source_view !== "original";
    const generating = ["pending", "queued", "running"].includes(versionStatus?.state);
    const readyViews = versionStatus?.ready || [];
    for (const tab of tabs) {
      const view = tab.dataset.version;
      const active = view === selected;
      tab.setAttribute("aria-selected", String(active));
      tab.tabIndex = active || (selected === "original" && view === "zh") ? 0 : -1;
      tab.classList.toggle("version-waiting", generating && !readyViews.includes(view));
      const mark = tab.querySelector(".source-mark");
      if (mark) mark.hidden = view !== current?.source_view;
    }
    const percent = Math.round(readyViews.length / tabs.length * 100);
    $("version-progress").hidden = !generating || Boolean(base);
    $("version-progress-fill").style.width = `${percent}%`;
    $("version-progress-track").setAttribute("aria-valuenow", String(percent));
    $("version-progress-text").textContent = `已完成 ${readyViews.length}/${tabs.length}`;
    const errorKey = ["zh", "en", "bilingual"].includes(selected) ? "bilingual" : selected;
    const error = versionStatus?.errors?.[errorKey] || versionStatus?.errors?.worker;
    const statuses = {
      pending: "正在准备生成文稿…", queued: "文稿等待生成…", running: "正在生成文稿…",
      failed: "该版本未能生成。", unavailable: "暂时无法生成文稿。", empty: "原稿为空。",
    };
    message("version-message", base || !current ? "" : error || statuses[versionStatus?.state] || "正在读取文稿…");
    $("retry-versions").hidden = Boolean(base) || !["failed", "unavailable"].includes(versionStatus?.state);
    renderReading();
    renderOutline(values?.body || "", values?.editor_html || values?.html || "");
    editor.scheduleOutlineRefresh();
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
      if (result.body !== undefined) loadReadingTrack();
      if (["queued", "running"].includes(result.state)) versionTimer = setTimeout(refreshVersions, 2000);
    } catch (error) {
      if (requestId !== versionRequest) return;
      versionStatus = { ...versionStatus, state: "unavailable", errors: { worker: error.message } };
      renderVersion();
    }
  }

  async function rememberDraft(generation) {
    const base = record();
    if (!base) return true;
    const values = await fields(true);
    if (generation !== navigation) return false;
    if (dirty(values, base)) drafts.set(selected, { base, values });
    else drafts.delete(selected);
    return true;
  }

  async function openInPlace(event) {
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    const destination = event.currentTarget.hash;
    event.preventDefault();
    if (destination === location.hash) {
      showDirectory(false);
      return;
    }
    if (!current) {
      location.hash = destination;
      return;
    }
    if (busy) return;
    const generation = navigation;
    busy = true;
    showControls();
    try {
      if (await rememberDraft(generation)) location.hash = destination;
    } catch (error) {
      if (generation === navigation) message("document-message", error.message);
    } finally {
      if (generation === navigation) {
        busy = false;
        showControls();
      }
    }
  }

  async function switchVersion(view) {
    if (!current || busy || selected === view) return;
    const generation = navigation;
    busy = true;
    showControls();
    try {
      if (!await rememberDraft(generation)) return;
      selected = view;
      window.scrollTo(0, 0);
      renderVersion();
      refreshVersions();
      loadReadingTrack();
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

  function documentLink(doc, className) {
    const link = node("a", className);
    link.href = "#doc=" + doc.id;
    link.target = "_self";
    link.onclick = openInPlace;
    return link;
  }

  const editTime = new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "short" });
  const mobileEditTime = new Intl.DateTimeFormat("zh-CN", { dateStyle: "short", timeStyle: "short" });

  function libraryItem(doc, showEdit = false) {
    const item = node("li");
    const link = documentLink(doc, "history-row");
    if (showEdit) {
      const title = node("span", "library-document-title");
      const updated = new Date(doc.updated * 1000);
      const time = node("time", "meta", editTime.format(updated));
      time.dateTime = updated.toISOString();
      title.append(node("strong", "", doc.title), node("span", "meta", doc.kind + " · "), time);
      link.append(title, node("span", "button secondary", "编辑"));
    } else {
      link.append(node("strong", "", doc.title), node("span", "meta", doc.kind));
    }
    item.append(link);
    return item;
  }

  const directory = $("document-directory");
  const directoryToggle = $("directory-toggle");
  const directoryDocs = new Map();
  const reviewTabs = [$("pending-tab"), $("noun-tab"), $("accepted-tab"), $("ignored-tab")];
  let reviewGroups = [];
  const reviewGroupSelection = new Set();
  function selectReviewTab(active) {
    for (const tab of reviewTabs) {
      tab.setAttribute("aria-selected", String(tab === active));
      tab.tabIndex = tab === active ? 0 : -1;
      $(tab.getAttribute("aria-controls")).hidden = tab !== active;
    }
  }
  for (const tab of reviewTabs) {
    tab.onclick = () => selectReviewTab(tab);
    tab.onkeydown = event => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
      event.preventDefault();
      const index = reviewTabs.indexOf(tab);
      const next = event.key === "Home" ? reviewTabs[0] : event.key === "End" ? reviewTabs.at(-1)
        : reviewTabs[(index + (event.key === "ArrowRight" ? 1 : -1) + reviewTabs.length) % reviewTabs.length];
      selectReviewTab(next);
      next.focus();
    };
  }
  const collapsed = new Set();
  const directoryDialog = $("directory-dialog");
  const directoryForm = $("directory-form");
  const addActions = $("directory-add-actions");
  const addButton = $("directory-add");
  const addMenu = $("directory-add-menu");
  const moreMenu = $("directory-more-menu");
  const actionDialog = $("document-action-dialog");
  let menuTrigger = null;
  let menuDocument = null;
  let creationParent = null;
  const dropzone = $("directory-dropzone");
  const newTitle = $("directory-new-title");
  let merging = false;
  const fileInput = $("directory-file");
  const mergeOrder = [];
  let manualOrder = false;
  let orderBasis = "";
  let customTitle = false;
  let directoryReady = false;
  let directoryLoading = false;
  let directoryError = "";
  let treeKey = "";

  const layout = $("document");
  const resizer = $("directory-resizer");
  const sidebarResizer = $("sidebar-resizer");
  const directorySlot = $("editor-directory-slot");
  const widthKey = "zijing-directory-width";
  const sidebarWidthKey = "zijing-sidebar-width";
  const minWidth = Number(resizer.getAttribute("aria-valuemin"));
  const sidebarMinWidth = Number(sidebarResizer.getAttribute("aria-valuemin"));
  let preferredWidth;
  let preferredSidebarWidth;
  let resizeStart = null;
  let sidebarResizeStart = null;
  try {
    preferredWidth = Number(localStorage.getItem(widthKey)) || undefined;
    preferredSidebarWidth = Number(localStorage.getItem(sidebarWidthKey)) || undefined;
  } catch { /* Storage may be disabled. */ }

  function applyDirectoryWidth(requested = preferredWidth) {
    if (!resizer.offsetWidth) return;
    const maxWidth = Math.min(480, Math.floor(layout.clientWidth * 0.32));
    const width = Math.round(Math.max(minWidth, Math.min(requested ?? directorySlot.offsetWidth, maxWidth)));
    if (requested !== undefined) layout.style.setProperty("--preferred-directory-width", width + "px");
    resizer.setAttribute("aria-valuemax", maxWidth);
    resizer.setAttribute("aria-valuenow", width);
    resizer.setAttribute("aria-valuetext", width + " 像素");
  }

  function rememberWidth() {
    preferredWidth = directorySlot.offsetWidth;
    try {
      localStorage.setItem(widthKey, String(preferredWidth));
    } catch { /* Keep the width for this page. */ }
  }

  function applySidebarWidth(requested = preferredSidebarWidth) {
    if (!sidebarResizer.offsetWidth) return;
    const maxWidth = Math.max(sidebarMinWidth, Math.min(480,
      Math.floor(layout.clientWidth * 0.35), layout.clientWidth - directorySlot.offsetWidth - 360));
    const width = Math.round(Math.max(sidebarMinWidth, Math.min(requested ?? $("document-sidebar").offsetWidth, maxWidth)));
    if (requested !== undefined) layout.style.setProperty("--preferred-actions-width", width + "px");
    sidebarResizer.setAttribute("aria-valuemax", maxWidth);
    sidebarResizer.setAttribute("aria-valuenow", width);
    sidebarResizer.setAttribute("aria-valuetext", width + " 像素");
  }

  function rememberSidebarWidth() {
    preferredSidebarWidth = $("document-sidebar").offsetWidth;
    try { localStorage.setItem(sidebarWidthKey, String(preferredSidebarWidth)); }
    catch { /* Keep the width for this page. */ }
  }

  new ResizeObserver(() => {
    if (!resizeStart) applyDirectoryWidth();
  }).observe(resizer);
  new ResizeObserver(() => {
    if (!sidebarResizeStart) applySidebarWidth();
  }).observe(sidebarResizer);
  window.addEventListener("resize", () => {
    applyDirectoryWidth();
    applySidebarWidth();
  });

  function positionGrip(event) {
    const top = event.clientY - resizer.getBoundingClientRect().top;
    resizer.style.setProperty("--grip-y", top + "px");
  }

  resizer.onpointerenter = positionGrip;
  resizer.onpointerdown = (event) => {
    if (event.button !== 0 || resizeStart) return;
    event.preventDefault();
    resizer.setPointerCapture(event.pointerId);
    resizeStart = { x: event.clientX, width: directorySlot.offsetWidth };
    resizer.classList.add("resizing");
    positionGrip(event);
  };
  resizer.onpointermove = (event) => {
    positionGrip(event);
    if (resizeStart && resizer.hasPointerCapture(event.pointerId)) {
      applyDirectoryWidth(resizeStart.width + event.clientX - resizeStart.x);
    }
  };
  resizer.onlostpointercapture = () => {
    resizer.classList.remove("resizing");
    if (resizeStart && directorySlot.offsetWidth !== resizeStart.width && resizer.offsetWidth) rememberWidth();
    resizeStart = null;
  };
  resizer.onkeydown = (event) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    applyDirectoryWidth(directorySlot.offsetWidth + (event.key === "ArrowRight" ? 10 : -10));
    rememberWidth();
  };

  function positionSidebarGrip(event) {
    const top = event.clientY - sidebarResizer.getBoundingClientRect().top;
    sidebarResizer.style.setProperty("--grip-y", top + "px");
  }

  sidebarResizer.onpointerenter = positionSidebarGrip;
  sidebarResizer.onpointerdown = (event) => {
    if (event.button !== 0 || sidebarResizeStart) return;
    event.preventDefault();
    sidebarResizer.setPointerCapture(event.pointerId);
    sidebarResizeStart = { x: event.clientX, width: $("document-sidebar").offsetWidth };
    sidebarResizer.classList.add("resizing");
    positionSidebarGrip(event);
  };
  sidebarResizer.onpointermove = (event) => {
    positionSidebarGrip(event);
    if (sidebarResizeStart && sidebarResizer.hasPointerCapture(event.pointerId)) {
      applySidebarWidth(sidebarResizeStart.width + sidebarResizeStart.x - event.clientX);
    }
  };
  sidebarResizer.onlostpointercapture = () => {
    sidebarResizer.classList.remove("resizing");
    if (sidebarResizeStart && $("document-sidebar").offsetWidth !== sidebarResizeStart.width && sidebarResizer.offsetWidth) {
      rememberSidebarWidth();
    }
    sidebarResizeStart = null;
  };
  sidebarResizer.onkeydown = (event) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    applySidebarWidth($("document-sidebar").offsetWidth + (event.key === "ArrowLeft" ? 10 : -10));
    rememberSidebarWidth();
  };

  function showDirectory(open) {
    $("document").classList.toggle("directory-open", open);
    directoryToggle.setAttribute("aria-expanded", String(open));
    const mobile = window.matchMedia("(max-width: 780px)").matches;
    document.body.classList.toggle("mobile-directory-open", open && mobile);
    // 汉堡按钮动画：两条横线 ↔ 叉号（SMIL beginElement）。
    for (const line of ["top", "bottom"]) {
      document.getElementById(`globalnav-anim-menutrigger-bread-${line}-${open ? "open" : "close"}`)?.beginElement?.();
    }
    if (open && mobile) $("directory-close").focus();
  }

  directoryToggle.onclick = () => showDirectory(directoryToggle.getAttribute("aria-expanded") !== "true");
  $("directory-close").onclick = () => {
    showDirectory(false);
    directoryToggle.focus();
  };
  directory.addEventListener("click", (event) => {
    const link = event.target.closest('a[href^="#"]');
    if (link && link.hash === location.hash) showDirectory(false);
  });
  $("document").addEventListener("keydown", (event) => {
    if (event.key === "Escape" && directoryToggle.getAttribute("aria-expanded") === "true") {
      showDirectory(false);
      directoryToggle.focus();
    }
  });

  function sortLibrary() {
    return [...directoryDocs.values()].sort((a, b) => b.updated - a.updated);
  }

  function matchesTitle(doc, query) {
    return doc.title.toLocaleLowerCase().includes(query);
  }

  let dragging = null;
  let dropRow = null;    // 视觉锚点行：落点阴影（横线/圈）画在这一行上。
  let dropIntent = null; // 实际落点 {id, placement}；「after」外提层级时与锚点行不同。
  let moving = false;
  // 触屏长按进入拖动后才拦截页面滚动，之前的上下滑动保持正常。
  let touchDragActive = false;
  let dragGhost = null, dragGhostOffset = {x: 0, y: 0};
  document.addEventListener("touchmove", (event) => {
    if (touchDragActive) event.preventDefault();
  }, { passive: false });

  // 与 .directory-list .directory-list 的 margin-inline-start 保持一致，作为每级缩进步长。
  const TREE_INDENT = 18;

  function ancestorRow(row, depth) {
    let li = row.closest("li");
    while (li) {
      const candidate = li.querySelector(":scope > .directory-row");
      if (candidate && Number(candidate.dataset.depth) <= depth) return candidate;
      li = li.parentElement?.closest("li");
    }
    return null;
  }

  // 「after」实际落在目标整棵子树之后：指示线画在子树最后一个可见行的下方。
  function lastVisibleRow(row) {
    let li = row.parentElement;
    let last = row;
    for (;;) {
      const list = li.querySelector(":scope > .directory-list");
      if (!list || list.hidden || !list.lastElementChild) return last;
      li = list.lastElementChild;
      last = li.querySelector(":scope > .directory-row");
    }
  }

  function clearDrop() {
    if (dropRow) {
      delete dropRow.dataset.drop;
      dropRow.style.removeProperty("--drop-shift");
    }
    dropRow = null;
    dropIntent = null;
  }

  function rowAtPoint(x, y) {
    const bounds = directory.getBoundingClientRect();
    if (x < bounds.left || x > bounds.right || y < bounds.top || y > bounds.bottom) return null;
    // 向左移动到缩进空白区时，仍以同一高度的文档为锚点，才能逐级外提。
    return document.elementFromPoint(bounds.right - 24, y)?.closest(".directory-row");
  }

  function previewDrop(row, x, y) {
    clearDrop();
    if (!row?.dataset.id || dragging.contains(row)) return;
    const bounds = row.getBoundingClientRect();
    const depth = Number(row.dataset.depth || 0);
    const ratio = (y - bounds.top) / bounds.height;
    let target = row;
    let placement;
    if (ratio < 0.3) placement = "before";
    else if (ratio > 0.7) placement = "after";
    else placement = "inside";
    if (placement !== "inside") {
      // 顶部/底部为同级排序；左右移动调整落点层级：光标在标题上为本级，
      // 移到行首缩进区提升为父级同级，继续左移逐级提升，指示线缩进随之对齐。
      const lift = Math.max(0, 1 - Math.floor((x - bounds.left) / TREE_INDENT));
      const dropDepth = Math.max(0, depth - lift);
      if (dropDepth < depth) target = ancestorRow(row, dropDepth) || row;
    }
    const anchor = placement === "after" ? lastVisibleRow(target) : target;
    anchor.dataset.drop = placement;
    if (placement !== "inside") {
      // 横线对齐实际同级目标的标题，而不是展开图标；跨子树时也以目标标题为准。
      const titleLeft = target.querySelector(".directory-name").getBoundingClientRect().left;
      const shift = titleLeft - anchor.getBoundingClientRect().left;
      anchor.style.setProperty("--drop-shift", shift + "px");
    }
    dropRow = anchor;
    dropIntent = { id: target.dataset.id, placement };
  }

  function endDrag() {
    dragging?.classList.remove("dragging");
    dragging = null;
    clearDrop();
    dragGhost?.remove();
    dragGhost = null;
  }

  async function commitDrop() {
    if (!dragging || !dropIntent) return endDrag();
    const source = dragging.firstElementChild.dataset.id;
    const { id: target, placement } = dropIntent;
    endDrag();
    moving = true;
    try {
      const result = await api("/api/documents/move", json("POST", { source, target, placement }));
      if (placement === "inside") collapsed.delete(target);
      replaceDirectory(result.documents);
    } catch (error) {
      message("directory-message", error.message);
    } finally {
      moving = false;
    }
  }

  function enableDrag(item, row, link, id) {
    row.dataset.id = id;
    link.title = "长按拖动：放到文档中部成为子文档，放到顶部/底部调整同级顺序，向左移动可提升层级";
    link.ondragstart = (event) => {
      if (moving || directoryLoading) return event.preventDefault();
      dragging = item;
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("text/plain", id);
      item.classList.add("dragging");
    };
    link.ondragend = endDrag;
    // 触屏使用 touch 事件：浏览器即使取消 pointer 事件，长按后的移动仍能持续跟踪。
    let pressTimer = null, pressX = 0, pressY = 0, activated = false, touchId = null;
    const cancelPress = () => { clearTimeout(pressTimer); pressTimer = null; };
    link.oncontextmenu = (event) => event.preventDefault();
    function beginPress(x, y, capture) {
      if (moving || directoryLoading || dragging) return;
      pressX = x;
      pressY = y;
      activated = false;
      cancelPress();
      pressTimer = setTimeout(() => {
        pressTimer = null;
        if (moving || directoryLoading || dragging) return;
        capture?.();
        activated = true;
        dragging = item;
        touchDragActive = true;
        item.classList.add("dragging");
        // 悬浮副本跟随手指并带阴影，让「正在移动」一目了然。
        const rect = row.getBoundingClientRect();
        dragGhost = row.cloneNode(true);
        dragGhost.classList.add("drag-ghost");
        dragGhost.setAttribute("aria-hidden", "true");
        dragGhost.style.width = rect.width + "px";
        dragGhostOffset = {x: pressX - rect.left, y: pressY - rect.top};
        dragGhost.style.left = rect.left + "px";
        dragGhost.style.top = rect.top + "px";
        document.body.append(dragGhost);
        navigator.vibrate?.(30);
      }, 550);
    }
    function movePress(x, y) {
      if (pressTimer && Math.hypot(x - pressX, y - pressY) > 16) cancelPress();
      if (!activated) return;
      if (dragGhost) {
        dragGhost.style.left = (x - dragGhostOffset.x) + "px";
        dragGhost.style.top = (y - dragGhostOffset.y) + "px";
      }
      previewDrop(rowAtPoint(x, y), x, y);
    }
    function finishPress() {
      cancelPress();
      if (!activated) return;
      activated = false;
      touchDragActive = false;
      // 长按进入过拖动就吞掉本次点击，避免松手时误跳转文档；限时清理防止吞掉后续点击。
      const suppress = (click) => { click.preventDefault(); click.stopPropagation(); };
      link.addEventListener("click", suppress, { once: true });
      setTimeout(() => link.removeEventListener("click", suppress), 500);
      commitDrop();
    }
    function abortPress() {
      const wasActive = activated;
      cancelPress();
      activated = false;
      if (wasActive) {
        touchDragActive = false;
        endDrag();
      }
    }
    const mouseDraggable = link.draggable;
    link.ontouchstart = (event) => {
      if (event.touches.length !== 1) return abortPress();
      link.draggable = false;
      touchId = event.touches[0].identifier;
      beginPress(event.touches[0].clientX, event.touches[0].clientY);
    };
    link.addEventListener("touchmove", (event) => {
      const touch = [...event.touches].find((entry) => entry.identifier === touchId);
      if (!touch) return;
      if (activated) event.preventDefault();
      movePress(touch.clientX, touch.clientY);
    }, { passive: false });
    link.ontouchend = (event) => {
      if (![...event.changedTouches].some((entry) => entry.identifier === touchId)) return;
      touchId = null;
      link.draggable = mouseDraggable;
      finishPress();
    };
    link.ontouchcancel = () => { touchId = null; link.draggable = mouseDraggable; abortPress(); };
    link.onpointerdown = (event) => {
      if (event.pointerType !== "pen") return;
      beginPress(event.clientX, event.clientY, () => link.setPointerCapture(event.pointerId));
    };
    link.onpointermove = (event) => { if (event.pointerType === "pen") movePress(event.clientX, event.clientY); };
    link.onpointerup = (event) => { if (event.pointerType === "pen") finishPress(); };
    link.onpointercancel = (event) => { if (event.pointerType === "pen") abortPress(); };
  }

  directory.ondragover = (event) => {
    if (!dragging) return;
    event.preventDefault();
    previewDrop(rowAtPoint(event.clientX, event.clientY), event.clientX, event.clientY);
    event.dataTransfer.dropEffect = dropRow ? "move" : "none";
  };
  directory.ondrop = (event) => {
    if (!dragging) return;
    event.preventDefault();
    previewDrop(rowAtPoint(event.clientX, event.clientY), event.clientX, event.clientY);
    commitDrop();
  };

  function renderDirectory() {
    const docs = sortLibrary().sort((a, b) => a.position - b.position);
    if (current && !directoryDocs.has(current.id)) docs.unshift(current);
    const query = $("directory-search").value.trim().toLocaleLowerCase();
    const key = JSON.stringify([directoryReady, current?.id, query, docs.map(({ id, title, kind, parent, version }) => [id, title, kind, parent, version])]);
    if (key === treeKey) return;
    treeKey = key;
    const entries = new Map(docs.map((doc) => [doc.id, { doc, children: [] }]));
    const roots = [];
    const ancestors = new Set();
    const parent = (doc) => doc && entries.get(doc.parent === undefined && doc.kind !== "转录" ? doc.origin : doc.parent);
    for (let entry = parent(directoryDocs.get(current?.id) || current); entry && !ancestors.has(entry.doc.id); entry = parent(entry.doc)) {
      ancestors.add(entry.doc.id);
    }
    for (const entry of entries.values()) {
      const folder = parent(entry.doc);
      if (folder) folder.children.push(entry);
      else roots.push(entry);
    }

    function branch({ doc, children }, depth = 0) {
      const visibleChildren = children.map((child) => branch(child, depth + 1)).filter(Boolean);
      if (query && !matchesTitle(doc, query) && !visibleChildren.length) return null;
      const item = node("li");
      const row = node("div", "directory-row");
      row.dataset.depth = depth;
      const link = documentLink(doc, "directory-link");
      const title = node("span", "directory-name", doc.title);
      link.title = doc.title;
      link.append(title);
      const canDrag = directoryDocs.has(doc.id);
      // 触屏禁用原生拖拽，避免与长按手势冲突；桌面保留鼠标直接拖动。
      link.draggable = canDrag && window.matchMedia("(pointer: fine)").matches;
      if (canDrag) enableDrag(item, row, link, doc.id);
      if (doc.id === current?.id) link.setAttribute("aria-current", "page");
      if (visibleChildren.length) {
        const toggle = node("button", "directory-branch");
        toggle.type = "button";
        toggle.setAttribute("aria-label", doc.title + " 的子文档");
        const collapseIcon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
        collapseIcon.classList.add("directory-branch-icon");
        collapseIcon.setAttribute("width", "1em");
        collapseIcon.setAttribute("height", "1em");
        collapseIcon.setAttribute("viewBox", "0 0 256 256");
        collapseIcon.setAttribute("aria-hidden", "true");
        collapseIcon.setAttribute("data-name", "MiniDropdown");
        const collapsePath = document.createElementNS("http://www.w3.org/2000/svg", "path");
        collapsePath.setAttribute("d", "M180.58 108.184c3.84 3.839 3.905 10.023.196 13.941l-.195.2-38.184 38.185c-7.73 7.729-20.21 7.81-28.039.241l-.245-.241-38.184-38.184c-3.905-3.905-3.905-10.237 0-14.142 3.839-3.84 10.023-3.904 13.941-.195l.201.195 38.184 38.184 38.184-38.184c3.905-3.905 10.236-3.905 14.142 0Z");
        collapsePath.setAttribute("fill", "currentColor");
        collapsePath.setAttribute("fill-rule", "nonzero");
        collapseIcon.append(collapsePath);
        toggle.append(collapseIcon);
        const list = node("ul", "directory-list");
        list.id = "directory-children-" + doc.id;
        toggle.setAttribute("aria-controls", list.id);
        const open = Boolean(query) || ancestors.has(doc.id) || !collapsed.has(doc.id);
        list.hidden = !open;
        toggle.setAttribute("aria-expanded", String(open));
        toggle.onclick = () => {
          list.hidden = !list.hidden;
          toggle.setAttribute("aria-expanded", String(!list.hidden));
          if (!query) {
            if (list.hidden) collapsed.add(doc.id);
            else collapsed.delete(doc.id);
          }
        };
        list.append(...visibleChildren);
        row.append(toggle, link);
        item.append(row, list);
      } else {
        row.append(link);
        item.append(row);
      }
      const controls = node("div", "directory-row-actions");
      for (const [menu, symbol, label] of [[moreMenu, "⋮", "更多操作"], [addMenu, "＋", "添加子文档"]]) {
        const button = node("button", "directory-action", symbol);
        button.type = "button";
        button.title = label;
        button.setAttribute("aria-label", label + " " + doc.title);
        button.setAttribute("aria-expanded", "false");
        button.setAttribute("aria-controls", menu.id);
        button.onclick = () => {
          if (menuTrigger === button) closeMenus();
          else openMenu(menu, button, doc);
        };
        controls.append(button);
      }
      row.append(controls);
      return item;
    }

    const branches = roots.map((entry) => branch(entry)).filter(Boolean);
    if (menuDocument) closeMenus();
    $("directory-list").replaceChildren(...branches);
    if (directoryReady) message("directory-message", branches.length ? "" : query ? "没有匹配的文档" : "暂无文档");
  }

  $("directory-search").addEventListener("input", renderDirectory);
  $("directory-search").addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || !event.currentTarget.value) return;
    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.value = "";
    renderDirectory();
  });

  function updateDirectory(doc) {
    if (doc.saved) {
      const { id, title, kind, origin, updated } = doc;
      directoryDocs.set(id, { position: -1, ...directoryDocs.get(id), id, title, kind, origin, updated, version: doc.version,
        creation_order: directoryDocs.get(id)?.creation_order ?? Number.MAX_SAFE_INTEGER });
    }
    renderDirectory();
  }

  function renderLibrary() {
    if (!$("document-center").hidden) loadFileCenter();
    if (!$("library").hidden) {
      ensureWorkbench();
      renderWorkbench();
    }
  }

  // 工作台：最近编辑 + 自定义超链接表格；组件可拖拽排序，布局保存在服务端。
  let workbenchWidgets = null;
  let workbenchLoading = false;
  let workbenchGroupId = null;
  let workbenchGroups = [];
  let workbenchLoad = 0;
  let workbenchSavePending = Promise.resolve(true);
  let workbenchDraft = null;
  let workbenchDeleting = null;
  const workbenchDialog = $("workbench-table-dialog");
  const workbenchDeleteDialog = $("workbench-delete-dialog");

  function renderWorkbenchGroupTabs() {
    const host = $("workbench-group-tabs");
    const scrollLeft = host.scrollLeft;
    const selected = window.getSharedGroupId() || workbenchGroupId;
    const existing = new Map([...host.children].map(tab => [tab.dataset.group, tab]));
    const tabs = workbenchGroups.map(group => {
      const tab = existing.get(group.id) || node("button", "dictionary-group-tab");
      tab.type = "button";
      tab.role = "tab";
      tab.dataset.group = group.id;
      tab.textContent = group.name;
      tab.setAttribute("aria-selected", String(group.id === selected));
      tab.onclick = () => {
        if (group.id === workbenchGroupId && !workbenchLoading) return;
        window.setSharedGroupId(group.id);
        renderWorkbenchGroupTabs();
        ensureWorkbench(true);
      };
      return tab;
    });
    host.replaceChildren(...tabs);
    host.scrollLeft = scrollLeft;
  }

  async function ensureWorkbench(refresh = false) {
    if (!refresh && (workbenchLoading || (workbenchWidgets && workbenchGroupId === window.getSharedGroupId()))) return;
    const load = ++workbenchLoad;
    const requestedGroup = window.getSharedGroupId();
    workbenchLoading = true;
    const wrap = $("workbench");
    wrap.inert = true;
    $("workbench-tools").inert = true;
    try {
      if (!await workbenchSavePending) throw new Error("当前画布保存失败，请先重试保存再切换分组。");
      if (load !== workbenchLoad) return;
      if (workbenchEditing && workbenchWidgets && !await saveWorkbench({ trimTop: false }))
        throw new Error("当前画布保存失败，请重试后再切换分组。");
      if (load !== workbenchLoad) return;
      await ensureTaskGroups();
      const groups = (await api("/api/task-groups")).task_groups;
      if (load !== workbenchLoad) return;
      workbenchGroups = groups.filter(group => !group.menus || group.menus.includes("workbench"));
      const group = workbenchGroups.find(group => group.id === requestedGroup) || workbenchGroups[0];
      if (!group) { renderWorkbenchGroupTabs(); return; }
      const data = await api(`/api/workbench?group=${encodeURIComponent(group.id)}`);
      if (load !== workbenchLoad || $("library").hidden) return;
      workbenchGroupId = group.id;
      window.setSharedGroupId(group.id);
      workbenchWidgets = data.widgets;
      workbenchEditing = false;
      wrap.classList.remove("editing");
      wrap.style.marginTop = "0px";
      wrap.scrollLeft = 0;
      $("workbench-edit").textContent = "编辑";
      clearWorkbenchSelection();
      message("workbench-message");
      renderWorkbenchGroupTabs();
      renderWorkbench();
    } catch (error) {
      if (load === workbenchLoad) {
        if (workbenchGroupId) window.setSharedGroupId(workbenchGroupId);
        renderWorkbenchGroupTabs();
        message("workbench-message", error.message);
      }
    } finally {
      if (load === workbenchLoad) {
        workbenchLoading = false;
        wrap.inert = false;
        $("workbench-tools").inert = false;
      }
    }
  }

  async function saveWorkbench({ trimTop = true } = {}) {
    if (!workbenchWidgets || !workbenchGroupId) return false;
    // 仅裁剪顶部空白并保留 2 格（20px）；左侧留白、横坐标及横向滚动位置保持原样。
    const wrap = $("workbench");
    const scrollLeft = wrap.scrollLeft;
    const pageScrollX = window.scrollX;
    const oldMargin = parseFloat(wrap.style.marginTop) || 0;
    let shift = 0;
    if (trimTop && workbenchWidgets?.length) {
      const minY = Math.min(...workbenchWidgets.map(w => w.y || 0));
      shift = 20 - minY;
      if (shift) for (const w of workbenchWidgets) w.y = (w.y || 0) + shift;
    }
    if (trimTop) wrap.style.marginTop = "0px";
    const groupId = workbenchGroupId;
    const body = JSON.stringify({ widgets: workbenchWidgets });
    const previous = workbenchSavePending;
    const save = (async () => {
      await previous;
      try {
        const result = await api(`/api/workbench?group=${encodeURIComponent(groupId)}`, {
          method: "PUT", headers: { "Content-Type": "application/json" }, body,
        });
        if (groupId !== workbenchGroupId || workbenchSavePending !== save) return true;
        workbenchWidgets = result.widgets;
      } catch (error) {
        message("workbench-message", error.message);
        return false;
      }
      renderWorkbench();
      wrap.scrollLeft = scrollLeft;
      if (trimTop && oldMargin < 0) window.scrollTo(pageScrollX, 0);
      else if (shift) window.scrollBy(0, shift);
      return true;
    })();
    workbenchSavePending = save;
    return save;
  }

  function workbenchLink(cell) {
    if (!cell.url) return document.createTextNode(cell.text);
    const anchor = node("a", "workbench-link", cell.text || cell.url);
    anchor.href = cell.url;
    if (!cell.url.startsWith("#")) {
      anchor.target = "_blank";
      anchor.rel = "noopener";
    }
    return anchor;
  }

  function workbenchId() {
    return (crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(16).slice(2) + Date.now().toString(16)).replace(/-/g, "");
  }

  function findWorkbenchWidget(id) {
    for (let index = 0; index < workbenchWidgets.length; index++) {
      const widget = workbenchWidgets[index];
      if (widget.id === id) return { widget, parent: workbenchWidgets, index };
      if (widget.type === "zone") {
        const childIndex = widget.children.findIndex((child) => child.id === id);
        if (childIndex >= 0) return { widget: widget.children[childIndex], parent: widget.children, index: childIndex };
      }
    }
    return null;
  }

  function removeWorkbenchWidget(id) {
    const found = findWorkbenchWidget(id);
    return found ? found.parent.splice(found.index, 1)[0] : null;
  }

  // 复制卡片/区块：原样深拷贝（区块含全部子卡片），分配新 id。
  function cloneWorkbenchWidget(widget) {
    const clone = JSON.parse(JSON.stringify(widget));
    clone.id = workbenchId();
    if (clone.children) clone.children = clone.children.map(cloneWorkbenchWidget);
    return clone;
  }
  function duplicateWorkbenchWidget(widget) {
    const found = findWorkbenchWidget(widget.id);
    if (!found) return;
    const clone = cloneWorkbenchWidget(widget);
    const added = 1 + (clone.children?.length || 0);
    if (countWorkbenchWidgets() + added > 30) {
      message("workbench-message", "工作台组件最多 30 个（含区块内卡片）。");
      return;
    }
    if (found.parent === workbenchWidgets) {
      clone.x = (widget.x || 0) + 20;
      clone.y = (widget.y || 0) + 20;
      workbenchWidgets.push(clone);
    } else {
      if (found.parent.length >= 10) { message("workbench-message", "区块内最多 10 个卡片。"); return; }
      delete clone.x;
      delete clone.y;
      found.parent.splice(found.index + 1, 0, clone);
    }
    enterWorkbenchEdit();
    saveWorkbench();
  }

  function countWorkbenchWidgets() {
    return workbenchWidgets.reduce((sum, widget) => sum + 1 + (widget.type === "zone" ? widget.children.length : 0), 0);
  }

  function clearWorkbenchDropHints() {
    for (const el of $("workbench").querySelectorAll(".drop-target, .drop-before, .drop-after")) {
      el.classList.remove("drop-target", "drop-before", "drop-after");
    }
  }

  // 画布组件互不重叠：移动/缩放/摆放都做矩形碰撞检测，边缘相接允许。
  function workbenchRects(exceptId) {
    const rects = [];
    for (const card of $("workbench").children) {
      if (card.dataset.widget === exceptId) continue;
      rects.push({ x: card.offsetLeft, y: card.offsetTop, w: card.offsetWidth, h: card.offsetHeight });
    }
    return rects;
  }

  function workbenchFits(rect, rects) {
    return !rects.some((other) => rect.x < other.x + other.w && other.x < rect.x + rect.w
      && rect.y < other.y + other.h && other.y < rect.y + rect.h);
  }

  function findFreeSpot(w, h, rects) {
    const wrap = $("workbench");
    const maxX = Math.max(0, (wrap.clientWidth || w) - w);
    const maxY = rects.reduce((max, rect) => Math.max(max, rect.y + rect.h), 0) + 200;
    for (let y = 0; y <= maxY; y += 10) {
      for (let x = 0; x <= maxX; x += 10) {
        if (workbenchFits({ x, y, w, h }, rects)) return { x, y };
      }
    }
    return { x: 0, y: maxY + 10 };
  }

  // 边/角缩放：edges 含 n/s/e/w 对应拖动哪条边；左/上边移动时保持对边不动。
  function attachWorkbenchResize(card, widget, handle, edges) {
    handle.onpointerdown = (event) => {
      if (event.button !== 0 || !workbenchEditing) return;
      event.preventDefault();
      event.stopPropagation();
      const startX = event.clientX, startY = event.clientY;
      const origin = { x: card.offsetLeft, y: card.offsetTop, w: card.offsetWidth, h: card.offsetHeight };
      const minW = widget.type === "zone" ? 240 : 160;
      const minH = widget.type === "zone" ? 120 : 80;
      const others = workbenchRects(widget.id);
      let current = { ...origin }, moved = false;
      handle.setPointerCapture(event.pointerId);
      const move = (moveEvent) => {
        const dx = Math.round((moveEvent.clientX - startX) / 10) * 10;
        const dy = Math.round((moveEvent.clientY - startY) / 10) * 10;
        const next = { ...current };
        if (edges.includes("e")) next.w = Math.max(minW, origin.w + dx);
        if (edges.includes("s")) next.h = Math.max(minH, origin.h + dy);
        if (edges.includes("w")) {
          next.w = Math.max(minW, origin.w - dx);
          next.x = Math.max(0, origin.x + origin.w - next.w);
          next.w = origin.x + origin.w - next.x;
        }
        if (edges.includes("n")) {
          next.h = Math.max(minH, origin.h - dy);
          next.y = Math.max(0, origin.y + origin.h - next.h);
          next.h = origin.y + origin.h - next.y;
        }
        const candidates = [next];
        // 右下角双向受阻时退化为单轴缩放。
        if (edges === "se") {
          candidates.push({ ...current, w: next.w }, { ...current, h: next.h });
        }
        const fit = candidates.find((candidate) => workbenchFits(candidate, others));
        if (!fit) return;
        moved = true;
        current = fit;
        widget.x = fit.x;
        widget.y = fit.y;
        widget.w = fit.w;
        widget.h = fit.h;
        card.style.left = fit.x + "px";
        card.style.top = fit.y + "px";
        card.style.width = fit.w + "px";
        card.style.height = fit.h + "px";
        sizeWorkbench();
      };
      const finish = () => {
        handle.removeEventListener("pointermove", move);
        handle.removeEventListener("pointerup", finish);
        handle.removeEventListener("pointercancel", finish);
        if (moved) saveWorkbench();
      };
      handle.addEventListener("pointermove", move);
      handle.addEventListener("pointerup", finish);
      handle.addEventListener("pointercancel", finish);
    };
  }

  // 卡片内容按样式渲染：表格 / 横向步骤 / 纵向时间线 / 超链接卡片。
  function renderTableContent(widget) {
    const style = widget.style || "grid";
    const items = widget.items || [];
    const itemNode = (item, tag) => {
      const el = node(tag, "", item.text || "");
      if (item.url) {
        const a = node("a", "workbench-link", item.text || item.url);
        a.href = item.url;
        if (!item.url.startsWith("#")) { a.target = "_blank"; a.rel = "noopener"; }
        return a;
      }
      return el;
    };
    if (style === "steps") {
      const ol = node("ol", "workbench-steps");
      items.forEach((item, index) => {
        const li = node("li", "workbench-step");
        li.append(node("span", "workbench-step-num", String(index + 1)), node("span", "workbench-step-text", ""));
        li.lastChild.append(itemNode(item, "span"));
        ol.append(li);
      });
      return ol;
    }
    if (style === "timeline") {
      const ul = node("ul", "workbench-timeline");
      items.forEach(item => {
        const li = node("li", "workbench-timeline-item");
        li.append(node("span", "workbench-timeline-dot"), node("span", "workbench-timeline-text", ""));
        li.lastChild.append(itemNode(item, "span"));
        ul.append(li);
      });
      return ul;
    }
    if (style === "links") {
      const grid = node("div", "workbench-links");
      items.forEach(item => {
        const card = node(item.url ? "a" : "div", "workbench-link-card");
        if (item.url) {
          card.href = item.url;
          if (!item.url.startsWith("#")) { card.target = "_blank"; card.rel = "noopener"; }
        }
        if (item.icon) card.append(node("span", "workbench-link-icon", item.icon));
        card.append(node("span", "workbench-link-text", item.text || item.url || ""));
        grid.append(card);
      });
      return grid;
    }
    const table = node("table", "workbench-table");
    const tbody = node("tbody");
    (widget.rows || []).forEach((row, rowIndex) => {
      const rowColor = widget.row_colors?.[rowIndex];
      const tr = node("tr", rowColor ? `wb-c-${rowColor}` : "");
      for (const cell of row) {
        const td = node("td");
        td.append(workbenchLink(cell));
        tr.append(td);
      }
      tbody.append(tr);
    });
    table.append(tbody);
    return table;
  }

  function workbenchWidgetCard(widget, inZone = false, stepNumber = null) {
    const isText = widget.type === "text";
    const isSpacer = widget.type === "spacer";
    const card = node("section", "workbench-widget" + (widget.type === "zone" ? " workbench-zone" : "")
      + (inZone ? " workbench-child" : "") + (isText ? " workbench-text-widget" : "") + (isSpacer ? " workbench-spacer" : "")
      + (stepNumber != null ? " workbench-step-card" : "") + (widget.color ? ` wb-c-${widget.color}` : ""));
    card.dataset.widget = widget.id;
    // 文本/占位条：无头部；悬浮显边框，拖动移动（文本单击编辑）。
    const head = (isText || isSpacer) ? null : node("div", "workbench-head");
    if (isText || isSpacer) {
      const remove = node("button", "text-button workbench-plain-delete", "删除");
      remove.type = "button";
      remove.onclick = () => {
        workbenchDeleting = widget.id;
        $("workbench-delete-message").textContent = isText ? "删除文本组件？" : "删除占位组件？";
        workbenchDeleteDialog.showModal();
      };
      card.append(remove);
    }
    if (stepNumber != null && !head) card.prepend(node("span", "workbench-step-num", String(stepNumber)));
    if (head) {
      head.title = inZone ? "进入编辑模式后拖动：区块内排序或移出" : "进入编辑模式后拖动组件";
      // 横向步骤：圆圈序号直接放在卡片标题左侧，不再外包一层。
      if (stepNumber != null) head.append(node("span", "workbench-step-num", String(stepNumber)));
      if (!(widget.type !== "recent" && widget.title_hidden)) {
        const h2 = node("h2", "", widget.type === "recent" ? "最近编辑" : widget.title);
        h2.style.flex = "1";
        h2.style.textAlign = widget.title_align || "left";
        head.append(h2);
      }
      if (widget.type !== "recent") {
        const actions = node("div", "workbench-actions");
        const edit = node("button", "text-button", "编辑");
        edit.type = "button";
        edit.onclick = () => openWorkbenchEditor(widget);
        const copy = node("button", "text-button", "复制");
        copy.type = "button";
        copy.onclick = () => duplicateWorkbenchWidget(widget);
        const remove = node("button", "text-button", "删除");
        remove.type = "button";
        remove.onclick = () => {
          workbenchDeleting = widget.id;
          $("workbench-delete-message").textContent = widget.type === "zone"
            ? `删除区块「${widget.title}」？区块内的卡片将移回画布。`
            : `删除「${widget.title}」？`;
          workbenchDeleteDialog.showModal();
        };
        actions.append(edit, copy, remove);
        head.append(actions);
      }
      card.append(head);
    }
    let body;
    if (widget.type === "recent") {
      body = node("div", "workbench-body");
      const docs = sortLibrary().slice(0, 8);
      if (!docs.length) body.append(node("p", "meta", "还没有保存到平台的文档。"));
      else {
        const list = node("ul", "history-list workbench-recent");
        list.append(...docs.map((doc) => libraryItem(doc)));
        body.append(list);
      }
    } else if (widget.type === "zone") {
      body = node("div", "workbench-body workbench-zone-body");
      const childSteps = widget.style === "steps" && widget.children.length > 0;
      const childRow = widget.style === "row" && widget.children.length > 0;
      if (childSteps) card.classList.add("workbench-zone-steps");
      if (childRow) card.classList.add("workbench-zone-row");
      const hasContent = widget.style && widget.style !== "grid"
        ? widget.items?.length
        : widget.rows?.some(row => row.some(cell => cell.text || cell.url));
      if (hasContent && !childSteps && !childRow) body.append(renderTableContent(widget));
      if (childSteps) {
        // 横向步骤：卡片直接横向排列，序号在卡片标题左侧，无额外外层包裹。
        const steps = node("div", "workbench-steps workbench-card-steps");
        widget.children.forEach((child, index) => steps.append(workbenchWidgetCard(child, true, index + 1)));
        body.append(steps);
      } else if (childRow) {
        // 横向排布：卡片横向排列，无序号，各卡片宽度自适应内容（不统一宽度）。
        const row = node("div", "workbench-card-row");
        widget.children.forEach((child) => row.append(workbenchWidgetCard(child, true)));
        body.append(row);
      } else {
        body.append(...widget.children.map((child) => workbenchWidgetCard(child, true)));
      }
      if (!widget.children.length && !hasContent) body.append(node("p", "meta workbench-zone-hint", "把卡片拖到这里归组"));
    } else if (widget.type === "text") {
      body = node("div", "workbench-body");
      body.append(node("div", "workbench-text", widget.text || ""));
    } else if (isSpacer) {
      body = node("div", "workbench-body");
    } else {
      body = node("div", "workbench-body");
      body.append(renderTableContent(widget));
    }
    card.append(body);
    // 四条边与右下角手柄均可拖拽调整宽高（10px 吸附，不与其他组件重叠）；文本组件自适应大小，无缩放手柄。
    if (!inZone && !isText) {
      for (const edge of ["n", "s", "e", "w"]) {
        const strip = node("div", `workbench-edge workbench-edge-${edge}`);
        strip.title = "拖动边框调整大小";
        attachWorkbenchResize(card, widget, strip, edge);
        card.append(strip);
      }
      const grip = node("div", "workbench-resize");
      grip.title = "拖动调整大小";
      attachWorkbenchResize(card, widget, grip, "se");
      card.append(grip);
    }
    // 自由拖拽：画布卡片按 10px 吸附移动；非区块卡片可拖入区块归组，区块内卡片可排序或拖出画布。
    // 文本组件以整卡为拖拽手柄，未移动即视为单击 → 打开编辑。
    const dragHandle = (isText || isSpacer) ? card : head;
    const onTap = isText ? () => openWorkbenchTextEditor(widget) : null;
    if (onTap) dragHandle.onclick = () => { if (!workbenchEditing) onTap(); };
    dragHandle.onpointerdown = (event) => {
      if (event.button !== 0 || event.target.closest("button, a, input, select")) return;
      if (!workbenchEditing) return;
      if (workbenchEditing && !inZone) {
        if (event.shiftKey) { event.preventDefault(); toggleWorkbenchSelect(widget.id); return; }
        if (workbenchSelection.size > 1 && workbenchSelection.has(widget.id)) {
          event.preventDefault();
          startWorkbenchGroupDrag(event, dragHandle);
          return;
        }
        selectOnlyWorkbench(widget.id);
      }
      event.preventDefault();
      const cardRect = card.getBoundingClientRect();
      const grabX = event.clientX - cardRect.left, grabY = event.clientY - cardRect.top;
      const startX = event.clientX, startY = event.clientY;
      const startPageX = event.pageX, startPageY = event.pageY;
      const originX = widget.x || 0;
      let originY = widget.y || 0;
      const others = inZone ? [] : workbenchRects(widget.id);
      let moved = false, hoverZone = null, hoverChild = null, hoverBefore = false;
      let lastPageX = event.pageX, lastPageY = event.pageY, lastClientY = event.clientY;
      const placeTopLevel = () => {
        widget.x = Math.max(0, Math.round((originX + (lastPageX - startPageX)) / 10) * 10);
        let y = Math.round((originY + (lastPageY - startPageY)) / 10) * 10;
        // 向上拖出顶部：整体下移并向上扩展画布（与向下扩展对称）。
        if (y < 0) {
          const shift = Math.ceil(-y / 10) * 10;
          for (const w of workbenchWidgets) w.y = (w.y || 0) + shift;
          for (const c of $("workbench").children) if (c.dataset.widget) c.style.top = ((parseFloat(c.style.top) || 0) + shift) + "px";
          originY += shift;
          others.forEach(o => { o.y += shift; });
          const wrap = $("workbench");
          wrap.style.marginTop = ((parseFloat(wrap.style.marginTop) || 0) - shift) + "px";
          window.scrollBy(0, -shift);
          lastPageY -= shift;
          y += shift;
        }
        widget.y = y;
        card.style.left = widget.x + "px";
        card.style.top = widget.y + "px";
        sizeWorkbench();
        const fits = workbenchFits({ x: widget.x, y: widget.y, w: card.offsetWidth, h: card.offsetHeight }, others);
        card.classList.toggle("invalid-drop", !fits && !hoverZone);
      };
      // 拖到屏幕顶/底边缘时自动滚动画面，扩展可放置空间。
      const edgeScroll = setInterval(() => {
        if (!moved || inZone) return;
        const margin = 64, speed = 22;
        let dy = 0;
        if (lastClientY < margin) dy = -speed;
        else if (lastClientY > window.innerHeight - margin) dy = speed;
        if (dy) { window.scrollBy(0, dy); lastPageY += dy; placeTopLevel(); }
      }, 30);
      dragHandle.setPointerCapture(event.pointerId);
      const move = (moveEvent) => {
        if (!workbenchEditing) return;
        const dx = moveEvent.clientX - startX, dy = moveEvent.clientY - startY;
        lastPageX = moveEvent.pageX; lastPageY = moveEvent.pageY; lastClientY = moveEvent.clientY;
        if (!moved && Math.abs(dx) < 3 && Math.abs(dy) < 3) return;
        if (!moved) {
          moved = true;
          card.classList.add("dragging");
          card.style.pointerEvents = "none";
        }
        if (inZone) {
          card.style.transform = `translate(${dx}px, ${dy}px)`;
        } else {
          placeTopLevel();
        }
        clearWorkbenchDropHints();
        hoverZone = null;
        hoverChild = null;
        if (widget.type !== "zone") {
          const under = document.elementFromPoint(moveEvent.clientX, moveEvent.clientY);
          const zoneEl = under && under.closest(".workbench-zone");
          if (zoneEl && zoneEl !== card) {
            hoverZone = zoneEl.dataset.widget;
            zoneEl.classList.add("drop-target");
            const childEl = under.closest(".workbench-child")
              || under.closest(".workbench-step-card")?.querySelector(".workbench-child");
            if (childEl && childEl !== card && zoneEl.contains(childEl)) {
              hoverChild = childEl.dataset.widget;
              const rect = childEl.getBoundingClientRect();
              hoverBefore = (zoneEl.classList.contains("workbench-zone-steps") || zoneEl.classList.contains("workbench-zone-row"))
                ? moveEvent.clientX < rect.left + rect.width / 2
                : moveEvent.clientY < rect.top + rect.height / 2;
              (childEl.closest(".workbench-step-card") || childEl).classList.add(hoverBefore ? "drop-before" : "drop-after");
            }
          }
        }
        if (!inZone) {
          const fits = workbenchFits({ x: widget.x, y: widget.y, w: card.offsetWidth, h: card.offsetHeight }, others);
          card.classList.toggle("invalid-drop", !fits && !hoverZone);
        }
      };
      const finish = (upEvent) => {
        clearInterval(edgeScroll);
        dragHandle.removeEventListener("pointermove", move);
        dragHandle.removeEventListener("pointerup", finish);
        dragHandle.removeEventListener("pointercancel", finish);
        card.classList.remove("dragging", "invalid-drop");
        card.style.pointerEvents = "";
        card.style.transform = "";
        clearWorkbenchDropHints();
        if (!moved) { if (onTap && upEvent.type === "pointerup") onTap(); return; }
        if (upEvent.type === "pointercancel") {
          widget.x = originX;
          widget.y = originY;
          renderWorkbench();
          return;
        }
        if (hoverZone) {
          const zone = findWorkbenchWidget(hoverZone)?.widget;
          if (zone && (zone.children.some((child) => child.id === widget.id) || zone.children.length < 10)) {
            const movedWidget = removeWorkbenchWidget(widget.id);
            delete movedWidget.x;
            delete movedWidget.y;
            let index = zone.children.length;
            if (hoverChild) {
              const childIndex = zone.children.findIndex((child) => child.id === hoverChild);
              if (childIndex >= 0) index = hoverBefore ? childIndex : childIndex + 1;
            }
            zone.children.splice(index, 0, movedWidget);
            saveWorkbench();
          } else {
            message("workbench-message", "区块内最多 10 个卡片。");
            renderWorkbench();
          }
          return;
        }
        if (inZone) {
          const wrap = $("workbench");
          const rect = wrap.getBoundingClientRect();
          const w = widget.w || 320, h = card.offsetHeight;
          const x = Math.max(0, Math.round((upEvent.clientX - rect.left + wrap.scrollLeft - grabX) / 10) * 10);
          const y = Math.max(0, Math.round((upEvent.clientY - rect.top - grabY) / 10) * 10);
          // 拖出区块落到重叠处 → 回弹（留在区块）。
          const others = workbenchRects(null);
          const spot = workbenchFits({ x, y, w, h }, others) ? { x, y } : findFreeSpot(w, h, others);
          const movedWidget = removeWorkbenchWidget(widget.id);
          movedWidget.x = spot.x;
          movedWidget.y = spot.y;
          workbenchWidgets.push(movedWidget);
          saveWorkbench();
          return;
        }
        // 画布顶层：仅不重叠时放置成功，重叠则回弹原位。
        if (!workbenchFits({ x: widget.x, y: widget.y, w: card.offsetWidth, h: card.offsetHeight }, others)) {
          widget.x = originX;
          widget.y = originY;
          renderWorkbench();
          return;
        }
        saveWorkbench();
      };
      dragHandle.addEventListener("pointermove", move);
      dragHandle.addEventListener("pointerup", finish);
      dragHandle.addEventListener("pointercancel", finish);
    };
    return card;
  }

  function sizeWorkbench() {
    const wrap = $("workbench");
    let bottom = 0;
    for (const card of wrap.children) bottom = Math.max(bottom, card.offsetTop + card.offsetHeight);
    wrap.style.height = bottom + 10 + "px";
  }

  // 按坐标与尺寸摆放；无坐标（旧布局/新建）或历史重叠的组件自动找空位，随后持久化。
  function layoutWorkbench() {
    const wrap = $("workbench");
    // 手机阅读模式按 CSS 纵向显示，测得的卡片尺寸不能用于改写画布坐标。
    if (!workbenchEditing && window.matchMedia("(max-width: 780px)").matches) return;
    // 页面隐藏时测量全为 0，摆放会失真；等切回工作台再布局。
    if (!wrap.clientWidth) return;
    const cards = [...wrap.children];
    const rects = [];
    let changed = false;
    workbenchWidgets.forEach((widget, index) => {
      const card = cards[index];
      if (Number.isFinite(widget.w)) card.style.width = widget.w + "px";
      if (Number.isFinite(widget.h)) card.style.height = widget.h + "px";
      let free = Number.isFinite(widget.x) && Number.isFinite(widget.y);
      if (free && !workbenchFits({ x: widget.x, y: widget.y, w: card.offsetWidth, h: card.offsetHeight }, rects)) {
        free = false;
      }
      if (!free) {
        const spot = findFreeSpot(card.offsetWidth, card.offsetHeight, rects);
        widget.x = spot.x;
        widget.y = spot.y;
        changed = true;
      }
      card.style.left = widget.x + "px";
      card.style.top = widget.y + "px";
      rects.push({ x: widget.x, y: widget.y, w: card.offsetWidth, h: card.offsetHeight });
    });
    sizeWorkbench();
    if (changed) saveWorkbench();
  }

  function renderWorkbench() {
    if (!workbenchWidgets) return;
    // 注意不能直接 .map(workbenchWidgetCard)：map 的 index 会被当成 inZone。
    $("workbench").replaceChildren(...workbenchWidgets.map((widget) => workbenchWidgetCard(widget)));
    layoutWorkbench();
    updateWorkbenchSelection();
  }

  function openWorkbenchEditor(widget, kind) {
    const type = widget?.type || kind || "table";
    const isZone = type === "zone";
    workbenchDraft = widget
      ? { id: widget.id, type, title: widget.title, color: widget.color || "", style: widget.style || "grid",
          titleAlign: widget.title_align || "left", titleHidden: widget.title_hidden === true,
          rows: (widget.rows || []).map((row) => row.map((cell) => ({ ...cell }))),
          rowColors: (widget.rows || []).map((_, index) => widget.row_colors?.[index] || ""),
          items: (widget.items || []).map((item) => ({ ...item })),
          children: widget.children || [] }
      : { id: workbenchId(), type, title: "", color: "", style: "grid", titleAlign: "left", titleHidden: false,
          rows: isZone ? [] : [[{ text: "", url: "" }], [{ text: "", url: "" }]],
          rowColors: isZone ? [] : ["", ""], items: [], children: [] };
    $("workbench-table-title").textContent = isZone ? "编辑区块" : "编辑卡片";
    $("workbench-name").value = workbenchDraft.title;
    $("workbench-color").value = workbenchDraft.color;
    $("workbench-style").value = workbenchDraft.style;
    $("workbench-title-align").value = workbenchDraft.titleAlign;
    $("workbench-title-hidden").checked = workbenchDraft.titleHidden;
    message("workbench-error");
    renderWorkbenchEditor();
    workbenchDialog.showModal();
  }
  // 切换样式时保留内容：表格单元格 ↔ 条目列表 互相转换。
  $("workbench-style").onchange = () => {
    const next = $("workbench-style").value;
    const prev = workbenchDraft.style;
    if (next === prev) return;
    if (next === "grid") {
      if (prev !== "grid" && workbenchDraft.items.length) {
        workbenchDraft.rows = workbenchDraft.items.map(it => [{ text: it.text || "", url: it.url || "" }]);
        workbenchDraft.rowColors = workbenchDraft.items.map(() => "");
      }
    } else if (prev === "grid") {
      const flat = workbenchDraft.rows.flat().filter(c => c.text || c.url);
      workbenchDraft.items = (flat.length ? flat : [{ text: "", url: "" }]).map(c => ({ text: c.text || "", url: c.url || "", icon: "" }));
    }
    workbenchDraft.style = next;
    if (next !== "grid" && !workbenchDraft.items.length) workbenchDraft.items = [{ text: "", url: "", icon: "" }];
    renderWorkbenchEditor();
  };
  $("workbench-add-item").onclick = () => {
    if (workbenchDraft.items.length >= 50) return;
    workbenchDraft.items.push({ text: "", url: "", icon: "" });
    renderWorkbenchEditor();
  };
  function renderWorkbenchItems() {
    const wrap = $("workbench-items");
    wrap.replaceChildren();
    const links = workbenchDraft.style === "links";
    workbenchDraft.items.forEach((item, index) => {
      const row = node("div", "workbench-item-row" + (links ? " with-icon" : ""));
      if (links) {
        const icon = node("input", "workbench-item-icon");
        icon.type = "text"; icon.placeholder = "图标"; icon.maxLength = 4; icon.value = item.icon || "";
        icon.oninput = () => { item.icon = icon.value; };
        row.append(icon);
      }
      const text = node("input");
      text.type = "text"; text.placeholder = "文本"; text.maxLength = 120; text.value = item.text || "";
      text.oninput = () => { item.text = text.value; };
      const url = node("input");
      url.type = "text"; url.placeholder = "链接 https://… 或 #doc=…（可选）"; url.maxLength = 2000; url.value = item.url || "";
      url.oninput = () => { item.url = url.value; };
      const del = node("button", "text-button", "删除");
      del.type = "button"; del.disabled = workbenchDraft.items.length <= 1;
      del.onclick = () => { workbenchDraft.items.splice(index, 1); renderWorkbenchEditor(); };
      row.append(text, url, del);
      wrap.append(row);
    });
  }

  const WORKBENCH_COLOR_OPTIONS = [["", "底色"], ["gray", "灰"], ["red", "红"], ["orange", "橙"],
    ["yellow", "黄"], ["green", "绿"], ["blue", "蓝"], ["purple", "紫"]];

  function renderWorkbenchEditor() {
    const isGrid = workbenchDraft.style === "grid";
    $("workbench-cells").hidden = !isGrid;
    $("workbench-items").hidden = isGrid;
    $("workbench-add-row").hidden = !isGrid;
    $("workbench-add-col").hidden = !isGrid;
    $("workbench-add-item").hidden = isGrid;
    $("workbench-editor-hint").textContent = isGrid ? "单元格可填名称与超链接（http(s) 或 # 页内地址）"
      : workbenchDraft.style === "links" ? "每项可填图标（emoji）、文本与链接"
      : workbenchDraft.style === "row" ? "卡片横向排布，无序号，各卡片宽度自适应内容"
      : workbenchDraft.style === "steps" ? "卡片横向排列，序号显示在卡片标题左侧"
      : "每项填文本与可选链接，按顺序呈现";
    if (!isGrid) { renderWorkbenchItems(); return; }
    const wrap = $("workbench-cells");
    wrap.replaceChildren();
    const cols = workbenchDraft.rows[0]?.length || 1;
    $("workbench-add-row").disabled = workbenchDraft.rows.length >= 50;
    $("workbench-add-col").disabled = cols >= 8 || !workbenchDraft.rows.length;
    const head = node("div", "workbench-editor-row");
    head.append(node("span", "workbench-editor-corner"));
    for (let col = 0; col < cols; col += 1) {
      const cellHead = node("div", "workbench-editor-colhead");
      const del = node("button", "text-button", "删除列");
      del.type = "button";
      del.disabled = cols <= 1;
      del.onclick = () => {
        for (const row of workbenchDraft.rows) row.splice(col, 1);
        renderWorkbenchEditor();
      };
      cellHead.append(node("span", "meta", `第 ${col + 1} 列`), del);
      head.append(cellHead);
    }
    wrap.append(head);
    workbenchDraft.rows.forEach((row, rowIndex) => {
      const line = node("div", "workbench-editor-row");
      const delRow = node("button", "text-button", "删除行");
      delRow.type = "button";
      delRow.disabled = workbenchDraft.rows.length <= 1;
      delRow.onclick = () => {
        workbenchDraft.rows.splice(rowIndex, 1);
        workbenchDraft.rowColors.splice(rowIndex, 1);
        renderWorkbenchEditor();
      };
      line.append(delRow);
      for (const cell of row) {
        const box = node("div", "workbench-editor-cell");
        const text = node("input");
        text.type = "text";
        text.placeholder = "名称";
        text.maxLength = 60;
        text.value = cell.text;
        text.oninput = () => { cell.text = text.value; };
        const url = node("input");
        url.type = "text";
        url.placeholder = "链接 https://… 或 #doc=…";
        url.maxLength = 2000;
        url.value = cell.url;
        url.oninput = () => { cell.url = url.value; };
        box.append(text, url);
        line.append(box);
      }
      const rowColor = node("select", "workbench-row-color");
      for (const [value, label] of WORKBENCH_COLOR_OPTIONS) rowColor.add(new Option(label, value));
      rowColor.value = workbenchDraft.rowColors[rowIndex];
      rowColor.title = "本行底色";
      rowColor.onchange = () => { workbenchDraft.rowColors[rowIndex] = rowColor.value; };
      line.append(rowColor);
      wrap.append(line);
    });
  }

  // 从其他页面切回工作台时按真实尺寸重新布局（app.js 的 route 先更新 hidden，再轮到本监听）。
  window.addEventListener("hashchange", () => {
    if (!$("library").hidden) renderWorkbench();
  });

  const workbenchAddMenu = $("workbench-add-menu");
  $("workbench-add").onclick = (event) => {
    event.stopPropagation();
    workbenchAddMenu.hidden = !workbenchAddMenu.hidden;
    $("workbench-add").setAttribute("aria-expanded", String(!workbenchAddMenu.hidden));
  };
  document.addEventListener("click", (event) => {
    if (event.target.closest(".workbench-add-wrap")) return;
    workbenchAddMenu.hidden = true;
    $("workbench-add").setAttribute("aria-expanded", "false");
  });
  $("workbench-add-table").onclick = () => { workbenchAddMenu.hidden = true; openWorkbenchEditor(null); };
  $("workbench-add-zone").onclick = () => { workbenchAddMenu.hidden = true; openWorkbenchEditor(null, "zone"); };
  $("workbench-add-text").onclick = () => { workbenchAddMenu.hidden = true; openWorkbenchTextEditor(null); };
  $("workbench-add-spacer").onclick = async () => {
    workbenchAddMenu.hidden = true;
    if (!workbenchWidgets) return;
    if (countWorkbenchWidgets() >= 30) { message("workbench-message", "工作台组件最多 30 个（含区块内卡片）。"); return; }
    workbenchWidgets.push({ id: workbenchId(), type: "spacer", w: 320, h: 40 });
    enterWorkbenchEdit();
    await saveWorkbench();
  };

  // 编辑模式：默认锁定不可拖动；点「编辑」解锁，「保存」后重新锁定。
  let workbenchEditing = false;
  function enterWorkbenchEdit() {
    workbenchEditing = true;
    $("workbench").classList.add("editing");
    renderWorkbench();
    $("workbench-edit").textContent = "保存";
  }
  $("workbench-edit").onclick = async () => {
    if (workbenchEditing) {
      workbenchEditing = false;
      $("workbench").classList.remove("editing");
      $("workbench-edit").textContent = "编辑";
      clearWorkbenchSelection();
      if (!await saveWorkbench()) enterWorkbenchEdit();
    } else {
      enterWorkbenchEdit();
    }
  };

  // 多选与群拖（仅编辑模式，顶层卡片/区块）。
  const workbenchSelection = new Set();
  const wbOverlap = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
  function updateWorkbenchSelection() {
    for (const card of $("workbench").children) {
      if (card.dataset.widget) card.classList.toggle("selected", workbenchSelection.has(card.dataset.widget));
    }
  }
  function selectOnlyWorkbench(id) { workbenchSelection.clear(); if (id) workbenchSelection.add(id); updateWorkbenchSelection(); }
  function toggleWorkbenchSelect(id) { workbenchSelection.has(id) ? workbenchSelection.delete(id) : workbenchSelection.add(id); updateWorkbenchSelection(); }
  function clearWorkbenchSelection() { workbenchSelection.clear(); updateWorkbenchSelection(); }

  // 框选：编辑态在画布空白处拖动拉框，选中相交的顶层组件（Shift 追加）。
  $("workbench").addEventListener("pointerdown", (event) => {
    if (!workbenchEditing || event.button !== 0 || event.target.closest(".workbench-widget")) return;
    event.preventDefault();
    const wrap = $("workbench");
    const rect = wrap.getBoundingClientRect();
    const startX = event.clientX, startY = event.clientY;
    const base = event.shiftKey ? new Set(workbenchSelection) : new Set();
    const box = node("div", "workbench-marquee");
    wrap.append(box);
    wrap.setPointerCapture(event.pointerId);
    const move = (e) => {
      const x = Math.min(startX, e.clientX) - rect.left + wrap.scrollLeft;
      const y = Math.min(startY, e.clientY) - rect.top;
      const w = Math.abs(e.clientX - startX), h = Math.abs(e.clientY - startY);
      Object.assign(box.style, { left: x + "px", top: y + "px", width: w + "px", height: h + "px" });
      const sel = { x, y, w, h };
      workbenchSelection.clear();
      for (const id of base) workbenchSelection.add(id);
      for (const card of wrap.children) {
        if (!card.dataset.widget) continue;
        if (wbOverlap(sel, { x: card.offsetLeft, y: card.offsetTop, w: card.offsetWidth, h: card.offsetHeight })) {
          workbenchSelection.add(card.dataset.widget);
        }
      }
      updateWorkbenchSelection();
    };
    const up = () => {
      wrap.removeEventListener("pointermove", move);
      wrap.removeEventListener("pointerup", up);
      wrap.removeEventListener("pointercancel", up);
      box.remove();
    };
    wrap.addEventListener("pointermove", move);
    wrap.addEventListener("pointerup", up);
    wrap.addEventListener("pointercancel", up);
  });

  // 群拖：选中多个组件后拖动其一，整体平移；重叠禁放，松手回弹。
  function startWorkbenchGroupDrag(event, handle) {
    const ids = new Set(workbenchSelection);
    const members = [...$("workbench").children]
      .filter(c => c.dataset.widget && ids.has(c.dataset.widget))
      .map(card => ({ card, widget: workbenchWidgets.find(w => w.id === card.dataset.widget) }))
      .filter(m => m.widget);
    if (members.length < 2) return;
    members.forEach(m => { m.ox = m.widget.x || 0; m.oy = m.widget.y || 0; });
    const others = [...$("workbench").children]
      .filter(c => c.dataset.widget && !ids.has(c.dataset.widget))
      .map(c => ({ x: c.offsetLeft, y: c.offsetTop, w: c.offsetWidth, h: c.offsetHeight }));
    const startPageX = event.pageX, startPageY = event.pageY;
    let lastPageX = event.pageX, lastPageY = event.pageY, lastClientY = event.clientY, moved = false, invalid = false;
    const place = () => {
      const dx = Math.round((lastPageX - startPageX) / 10) * 10;
      let dy = Math.round((lastPageY - startPageY) / 10) * 10;
      const minY = Math.min(...members.map(m => m.oy + dy));
      if (minY < 0) {
        const shift = Math.ceil(-minY / 10) * 10;
        for (const w of workbenchWidgets) w.y = (w.y || 0) + shift;
        for (const c of $("workbench").children) if (c.dataset.widget) c.style.top = ((parseFloat(c.style.top) || 0) + shift) + "px";
        members.forEach(m => { m.oy += shift; });
        others.forEach(o => { o.y += shift; });
        const wrap = $("workbench");
        wrap.style.marginTop = ((parseFloat(wrap.style.marginTop) || 0) - shift) + "px";
        window.scrollBy(0, -shift);
        lastPageY -= shift;
        dy += shift;
      }
      const rects = members.map(m => ({ x: Math.max(0, m.ox + dx), y: m.oy + dy, w: m.card.offsetWidth, h: m.card.offsetHeight }));
      invalid = rects.some(r => others.some(o => wbOverlap(r, o)))
        || rects.some((r, i) => rects.some((r2, j) => i < j && wbOverlap(r, r2)));
      members.forEach((m, i) => {
        m.widget.x = rects[i].x; m.widget.y = rects[i].y;
        m.card.style.left = rects[i].x + "px"; m.card.style.top = rects[i].y + "px";
        m.card.classList.toggle("invalid-drop", invalid);
      });
      sizeWorkbench();
    };
    const edgeScroll = setInterval(() => {
      if (!moved) return;
      const margin = 64, speed = 22;
      let dy = 0;
      if (lastClientY < margin) dy = -speed; else if (lastClientY > window.innerHeight - margin) dy = speed;
      if (dy) { window.scrollBy(0, dy); lastPageY += dy; place(); }
    }, 30);
    handle.setPointerCapture(event.pointerId);
    const move = (e) => {
      lastPageX = e.pageX; lastPageY = e.pageY; lastClientY = e.clientY;
      if (!moved && Math.abs(e.clientX - (startPageX - window.scrollX)) < 3 && Math.abs(e.pageY - startPageY) < 3) return;
      if (!moved) { moved = true; members.forEach(m => { m.card.classList.add("dragging"); m.card.style.pointerEvents = "none"; }); }
      place();
    };
    const finish = () => {
      clearInterval(edgeScroll);
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", finish);
      handle.removeEventListener("pointercancel", finish);
      members.forEach(m => { m.card.classList.remove("dragging", "invalid-drop"); m.card.style.pointerEvents = ""; });
      if (!moved) return;
      if (invalid) {
        members.forEach(m => { m.widget.x = m.ox; m.widget.y = m.oy; });
        renderWorkbench();
        return;
      }
      saveWorkbench();
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", finish);
    handle.addEventListener("pointercancel", finish);
  }
  // 居中：按全部顶层组件的外边界整体平移，左右留白相等，保留纵向位置和内部间距。
  $("workbench-center").onclick = async () => {
    const wrap = $("workbench");
    if (!workbenchWidgets?.length || !wrap.clientWidth) return;
    const cards = [...wrap.children];
    const positions = workbenchWidgets.map((widget, index) => ({
      widget, card: cards[index], x: widget.x ?? cards[index].offsetLeft,
      w: cards[index].offsetWidth,
    }));
    const left = Math.min(...positions.map(p => p.x));
    const right = Math.max(...positions.map(p => p.x + p.w));
    // 内容超出视口时只去掉外侧空白，通过横向滚动查看，不压缩卡片。
    const padding = Math.max(0, Math.round((wrap.clientWidth - (right - left)) / 2));
    const shift = padding - left;
    for (const { widget, card, x } of positions) {
      widget.x = x + shift;
      card.style.left = widget.x + "px";
    }
    wrap.scrollLeft = 0;
    await saveWorkbench({ trimTop: false });
  };
  // 对齐：先校正同行顶边，再对齐左边、右边、宽度；每轴累计移动最多 10 格，宽度变化最多 5 格。
  $("workbench-tidy").onclick = async () => {
    if (!workbenchWidgets || !$("workbench").clientWidth) return;
    const cards = [...$("workbench").children];
    const items = workbenchWidgets.map((widget, index) => ({
      widget, card: cards[index],
      ox: widget.x ?? cards[index].offsetLeft, oy: widget.y ?? cards[index].offsetTop,
      x: widget.x ?? cards[index].offsetLeft, y: widget.y ?? cards[index].offsetTop,
      ow: cards[index].offsetWidth, w: cards[index].offsetWidth, h: cards[index].offsetHeight,
    }));
    items.sort((a, b) => a.y - b.y || a.x - b.x);
    const valid = (item, rect) => rect.x >= 0 && Math.abs(rect.x - item.ox) <= 100
      && Math.abs(rect.y - item.oy) <= 100
      && Math.abs(rect.w - item.ow) <= 50
      && workbenchFits(rect, items.filter(other => other !== item));
    const place = (item, rect) => {
      Object.assign(item, rect);
      Object.assign(item.card.style, { left: item.x + "px", top: item.y + "px", width: item.w + "px" });
    };
    // 文本标签和占位条不作为卡片/区块的对齐基准。
    const alignable = items.filter(item => !["text", "spacer"].includes(item.widget.type));
    const rows = [];
    for (const item of [...alignable].sort((a, b) => a.x - b.x || a.y - b.y)) {
      const row = rows.filter(group => Math.abs(group[0].oy - item.oy) <= 100
        && group.every(p => p.x + p.w <= item.x || item.x + item.w <= p.x)
        && group[0].y < item.y + item.h && item.y < group[0].y + group[0].h)
        .sort((a, b) => Math.abs(a[0].oy - item.oy) - Math.abs(b[0].oy - item.oy))[0];
      if (row) row.push(item);
      else rows.push([item]);
    }
    // 先保持同行顶边一致，再执行列的左、右、宽度对齐。
    for (const [anchor, ...members] of rows) {
      for (const item of members) {
        if (item.y === anchor.y) continue;
        const rect = { x: item.x, y: anchor.y, w: item.w, h: item.h };
        if (valid(item, rect)) place(item, rect);
      }
    }
    // 以最上方组件为列基准，不对画布边缘归零；只对齐纵向不相交的组件。
    const columns = [];
    for (const item of [...alignable].sort((a, b) => a.y - b.y || a.x - b.x)) {
      const column = columns.filter(group => Math.abs(group[0].ox - item.ox) <= 100
        && group.every(p => p.y + p.h <= item.y || item.y + item.h <= p.y))
        .sort((a, b) => Math.abs(a[0].ox - item.ox) - Math.abs(b[0].ox - item.ox))[0];
      if (column) column.push(item);
      else columns.push([item]);
    }
    // 1. 左对齐：只移动，保留原宽度和高度。
    for (const [anchor, ...members] of columns) {
      for (const item of members) {
        const rect = { x: anchor.x, y: item.y, w: item.w, h: item.h };
        if (valid(item, rect)) place(item, rect);
      }
    }
    // 2. 右对齐：仍只移动，以上一步的同列基准为准。
    for (const [anchor, ...members] of columns) {
      for (const item of members) {
        // 宽差超过 5 格时无法统一宽度，保留已完成的左对齐。
        if (item.x === anchor.x && Math.abs(anchor.w - item.ow) > 50) continue;
        const rect = { x: anchor.x + anchor.w - item.w, y: item.y, w: item.w, h: item.h };
        if (valid(item, rect)) place(item, rect);
      }
    }
    // 3. 宽度对齐：试排版后检查内容，出现滚动溢出或裁切就恢复。
    for (const [anchor, ...members] of columns) {
      for (const item of members) {
        if (anchor.w === item.w || Math.abs(anchor.w - item.ow) > 50) continue;
        const oldWidth = item.card.style.width;
        item.card.style.width = anchor.w + "px";
        const rect = { x: anchor.x, y: item.y, w: item.card.offsetWidth, h: item.card.offsetHeight };
        const content = [item.card, ...item.card.querySelectorAll(".workbench-head, .workbench-body, .workbench-body *, .workbench-head *")];
        const readable = content.every(el =>
          (!el.clientWidth || el.scrollWidth <= el.clientWidth + 1)
          && (!el.clientHeight || el.scrollHeight <= el.clientHeight + 1));
        if (rect.h === item.h && valid(item, rect) && readable) place(item, rect);
        else item.card.style.width = oldWidth;
      }
    }
    for (const item of items) {
      Object.assign(item.widget, { x: item.x, y: item.y, w: item.w });
    }
    sizeWorkbench();
    // 对齐保留画布边缘留白；仅显式保存时裁剪顶部。
    await saveWorkbench({ trimTop: false });
  };
  // 调整：规范化间距（上下 1 格 10px、左右 2 格 20px），并把尺寸相近（差 ≤10 格 100px）的
  // 左右组件对齐高度、上下组件对齐宽度；向小的一方调整会裁切内容时改向大的一方调整。
  $("workbench-adjust").onclick = async () => {
    const wrap = $("workbench");
    if (!workbenchWidgets?.length || !wrap.clientWidth) return;
    const cards = [...wrap.children];
    const items = workbenchWidgets.map((widget, index) => ({
      widget, card: cards[index],
      x: widget.x ?? cards[index].offsetLeft, y: widget.y ?? cards[index].offsetTop,
      w: cards[index].offsetWidth, h: cards[index].offsetHeight,
    })).filter(it => !["text", "spacer"].includes(it.widget.type));
    if (!items.length) return;
    const HGAP = 20, VGAP = 10, TOL = 100;
    const readable = card => {
      const els = [card, ...card.querySelectorAll(".workbench-head, .workbench-body, .workbench-body *, .workbench-head *")];
      return els.every(el => (!el.clientWidth || el.scrollWidth <= el.clientWidth + 1)
        && (!el.clientHeight || el.scrollHeight <= el.clientHeight + 1));
    };
    // 试把整组设为某尺寸，检查内容是否仍完整显示（不溢出/裁切），随后还原。
    const fitsSize = (group, dim, target) => {
      const saved = group.map(it => it.card.style[dim]);
      group.forEach(it => { it.card.style[dim] = target + "px"; });
      const ok = group.every(it => readable(it.card));
      group.forEach((it, i) => { it.card.style[dim] = saved[i]; });
      return ok;
    };
    // 按某轴的重叠关系聚类成行（纵向重叠）或列（横向重叠）。
    const cluster = (axis, size) => {
      const groups = [];
      for (const it of [...items].sort((a, b) => a[axis] - b[axis])) {
        const lo = it[axis], hi = it[axis] + it[size];
        const g = groups.find(gr => gr.lo < hi && lo < gr.hi);
        if (g) { g.items.push(it); g.lo = Math.min(g.lo, lo); g.hi = Math.max(g.hi, hi); }
        else groups.push({ items: [it], lo, hi });
      }
      return groups.sort((a, b) => a.lo - b.lo);
    };
    const rows = cluster("y", "h");
    const cols = cluster("x", "w");
    // 行内对齐高度（相近才统一）。
    for (const row of rows) {
      const hs = row.items.map(it => it.h);
      const min = Math.min(...hs), max = Math.max(...hs);
      if (row.items.length > 1 && max - min <= TOL) {
        const target = fitsSize(row.items, "height", min) ? min : max;
        row.items.forEach(it => { it.h = target; });
      }
      row.height = Math.max(...row.items.map(it => it.h));
    }
    // 列内对齐宽度（相近才统一）。
    for (const col of cols) {
      const ws = col.items.map(it => it.w);
      const min = Math.min(...ws), max = Math.max(...ws);
      if (col.items.length > 1 && max - min <= TOL) {
        const target = fitsSize(col.items, "width", min) ? min : max;
        col.items.forEach(it => { it.w = target; });
      }
      col.width = Math.max(...col.items.map(it => it.w));
    }
    // 行内从左到右排布（左右间隔 2 格），行与行之间纵向堆叠（上下间隔 1 格）。
    let cursorY = Math.min(...items.map(it => it.y));
    for (const row of [...rows].sort((a, b) => a.lo - b.lo)) {
      const members = [...row.items].sort((a, b) => a.x - b.x);
      let cursorX = Math.min(...members.map(it => it.x));
      for (const it of members) {
        it.x = cursorX; it.y = cursorY;
        cursorX += it.w + HGAP;
      }
      cursorY += row.height + VGAP;
    }
    for (const it of items) {
      Object.assign(it.widget, { x: it.x, y: it.y, w: it.w, h: it.h });
      Object.assign(it.card.style, { left: it.x + "px", top: it.y + "px", width: it.w + "px", height: it.h + "px" });
    }
    sizeWorkbench();
    await saveWorkbench({ trimTop: false });
  };
  $("workbench-add-row").onclick = () => {
    const cols = workbenchDraft.rows[0]?.length || 1;
    workbenchDraft.rows.push(Array.from({ length: cols }, () => ({ text: "", url: "" })));
    workbenchDraft.rowColors.push("");
    renderWorkbenchEditor();
  };
  $("workbench-add-col").onclick = () => {
    for (const row of workbenchDraft.rows) row.push({ text: "", url: "" });
    renderWorkbenchEditor();
  };
  $("workbench-cancel").onclick = () => workbenchDialog.close();
  $("workbench-table-form").onsubmit = async (event) => {
    event.preventDefault();
    if (!workbenchWidgets) {
      message("workbench-error", "工作台尚未加载完成，请稍候重试。");
      return;
    }
    const title = $("workbench-name").value.trim();
    if (!title) {
      message("workbench-error", "请填写卡片标题。");
      return;
    }
    const style = workbenchDraft.style;
    const isZone = workbenchDraft.type === "zone";
    const widget = { id: workbenchDraft.id, type: workbenchDraft.type, title, style,
      title_align: $("workbench-title-align").value, title_hidden: $("workbench-title-hidden").checked };
    if (isZone) widget.children = workbenchDraft.children || [];
    const validUrl = (url) => !url || /^(https?:\/\/|#)/.test(url);
    if (style === "grid") {
      for (const row of workbenchDraft.rows) {
        for (const cell of row) {
          cell.text = cell.text.trim();
          cell.url = cell.url.trim();
          if (!validUrl(cell.url)) {
            message("workbench-error", "超链接仅支持 http(s) 链接或 # 开头的页内地址。");
            return;
          }
        }
      }
      // 区块表格内容可选：空表格不写入 rows。
      if (!isZone || workbenchDraft.rows.length) {
        widget.rows = workbenchDraft.rows;
        widget.row_colors = workbenchDraft.rowColors;
      }
    } else {
      for (const item of workbenchDraft.items) {
        item.text = item.text.trim();
        item.url = item.url.trim();
        item.icon = (item.icon || "").trim();
        if (!validUrl(item.url)) {
          message("workbench-error", "超链接仅支持 http(s) 链接或 # 开头的页内地址。");
          return;
        }
      }
      widget.items = workbenchDraft.items;
    }
    const color = $("workbench-color").value;
    if (color) widget.color = color;
    const found = findWorkbenchWidget(widget.id);
    if (found) {
      if (Number.isFinite(found.widget.x)) { widget.x = found.widget.x; widget.y = found.widget.y; }
      if (Number.isFinite(found.widget.w)) { widget.w = found.widget.w; widget.h = found.widget.h; }
      found.parent[found.index] = widget;
    } else {
      if (countWorkbenchWidgets() >= 30) {
        message("workbench-error", "工作台组件最多 30 个（含区块内卡片）。");
        return;
      }
      workbenchWidgets.push(widget);
    }
    workbenchDialog.close();
    await saveWorkbench();
  };

  // 区块：标题 + 底色的容器，卡片拖入归组、拖出回画布。
  let workbenchZoneDraft = null;
  const workbenchZoneDialog = $("workbench-zone-dialog");

  function openWorkbenchZoneEditor(widget) {
    workbenchZoneDraft = widget
      ? { id: widget.id, title: widget.title, color: widget.color || "", children: widget.children }
      : { id: workbenchId(), title: "", color: "", children: [] };
    $("workbench-zone-name").value = workbenchZoneDraft.title;
    $("workbench-zone-color").value = workbenchZoneDraft.color;
    message("workbench-zone-error");
    workbenchZoneDialog.showModal();
  }

  $("workbench-zone-cancel").onclick = () => workbenchZoneDialog.close();
  $("workbench-zone-form").onsubmit = async (event) => {
    event.preventDefault();
    if (!workbenchWidgets) {
      message("workbench-zone-error", "工作台尚未加载完成，请稍候重试。");
      return;
    }
    const title = $("workbench-zone-name").value.trim();
    if (!title) {
      message("workbench-zone-error", "请填写区块标题。");
      return;
    }
    const widget = { id: workbenchZoneDraft.id, type: "zone", title, children: workbenchZoneDraft.children };
    const color = $("workbench-zone-color").value;
    if (color) widget.color = color;
    const found = findWorkbenchWidget(widget.id);
    if (found) {
      if (Number.isFinite(found.widget.x)) { widget.x = found.widget.x; widget.y = found.widget.y; }
      found.parent[found.index] = widget;
    } else {
      if (countWorkbenchWidgets() >= 30) {
        message("workbench-zone-error", "工作台组件最多 30 个（含区块内卡片）。");
        return;
      }
      workbenchWidgets.push(widget);
    }
    workbenchZoneDialog.close();
    await saveWorkbench();
  };

  // 文本组件：自由文本备注卡片。
  let workbenchTextDraft = null;
  const workbenchTextDialog = $("workbench-text-dialog");
  function openWorkbenchTextEditor(widget) {
    workbenchTextDraft = widget ? { id: widget.id, text: widget.text || "" } : { id: workbenchId(), text: "" };
    $("workbench-text-body").value = workbenchTextDraft.text;
    message("workbench-text-error");
    workbenchTextDialog.showModal();
  }
  $("workbench-text-cancel").onclick = () => workbenchTextDialog.close();
  $("workbench-text-form").onsubmit = async (event) => {
    event.preventDefault();
    if (!workbenchWidgets) {
      message("workbench-text-error", "工作台尚未加载完成，请稍候重试。");
      return;
    }
    const widget = { id: workbenchTextDraft.id, type: "text", text: $("workbench-text-body").value };
    const found = findWorkbenchWidget(widget.id);
    if (found) {
      if (Number.isFinite(found.widget.x)) { widget.x = found.widget.x; widget.y = found.widget.y; }
      if (Number.isFinite(found.widget.w)) { widget.w = found.widget.w; widget.h = found.widget.h; }
      found.parent[found.index] = widget;
    } else {
      if (countWorkbenchWidgets() >= 30) {
        message("workbench-text-error", "工作台组件最多 30 个（含区块内卡片）。");
        return;
      }
      workbenchWidgets.push(widget);
    }
    workbenchTextDialog.close();
    await saveWorkbench();
  };

  $("workbench-delete-cancel").onclick = () => workbenchDeleteDialog.close();
  $("workbench-delete-confirm").onclick = async () => {
    const found = findWorkbenchWidget(workbenchDeleting);
    if (found) {
      // 删除区块不删内容：其中的卡片移回画布自动摆放。
      if (found.widget.type === "zone") {
        for (const child of found.widget.children) {
          delete child.x;
          delete child.y;
          workbenchWidgets.push(child);
        }
      }
      found.parent.splice(found.index, 1);
    }
    workbenchDeleteDialog.close();
    await saveWorkbench();
  };

  function replaceDirectory(docs) {
    directoryDocs.clear();
    for (const doc of docs) directoryDocs.set(doc.id, doc);
    directoryReady = true;
    treeKey = "";
    if (current) updateDirectory(current);
    else renderDirectory();
    renderLibrary();
  }

  async function loadDirectory(refresh = false) {
    if (directoryLoading || (directoryReady && !refresh)) return;
    directoryLoading = true;
    directoryError = "";
    if (!directoryReady) {
      message("directory-message", "正在读取目录…");
      message("library-message", "正在读取文档…");
    }
    try {
      const response = await api("/api/documents");
      replaceDirectory(response.documents);
    } catch (error) {
      directoryError = error.message;
      message("directory-message", error.message);
      message("library-message", error.message);
    } finally {
      directoryLoading = false;
      if (directoryDialog.open && merging) renderMergeSources();
    }
  }

  function segmentNumbers(title) {
    const digits = "零一二三四五六七八九";
    const normalized = title.normalize("NFKC")
      .replace(/([上中下])(?=[篇集段部半]?[)\]】\s_-]*$)/g, (part) => "上中下".indexOf(part) + 1)
      .replace(/[零一二三四五六七八九十]+(?=[段节集部分讲篇课]|[)\]】\s_-]*$)/g, (part) => {
        const [tens, units] = part.split("十");
        if (units === undefined) return Array.from(part, (char) => digits.indexOf(char)).join("");
        return (tens ? digits.indexOf(tens) : 1) * 10 + (units ? digits.indexOf(units) : 0);
      });
    return normalized.match(/\d+/g) || [];
  }

  const numericOrder = new Intl.Collator("zh", { numeric: true });
  function recommendOrder() {
    manualOrder = false;
    const numbers = new Map(mergeOrder.map((doc) => [doc.id, segmentNumbers(doc.title).join("/")]));
    const numbered = ![...numbers.values()].includes("") && new Set(numbers.values()).size > 1;
    const first = mergeOrder[0];
    const sameJob = first?.origin && mergeOrder.every((doc) => doc.kind === "转录" && doc.origin === first.origin);
    orderBasis = numbered ? "标题编号或时间" : sameJob ? "转录任务顺序" : "文档创建顺序";
    mergeOrder.sort((a, b) => {
      if (numbered) {
        const comparison = numericOrder.compare(numbers.get(a.id), numbers.get(b.id));
        if (comparison) return comparison;
      }
      if (sameJob) return numericOrder.compare(a.id, b.id);
      return a.creation_order - b.creation_order;
    });
  }

  function updateMergeSelection() {
    if (!manualOrder || mergeOrder.length < 2) recommendOrder();
    if (!customTitle && merging) {
      const first = mergeOrder[0]?.title || "";
      let prefix = first;
      for (const doc of mergeOrder) {
        while (prefix && !doc.title.startsWith(prefix)) prefix = prefix.slice(0, -1);
      }
      const course = prefix.replace(/[\s._（(【\-第0-9]+$/u, "");
      $("directory-new-title").value = mergeOrder.length < 2 ? "" : (course || "课程").slice(0, 150) + "（合并稿）";
    }
    renderMergeOrder();
  }

  newTitle.oninput = () => { customTitle = Boolean(newTitle.value.trim()); };
  $("restore-merge-order").onclick = () => {
    recommendOrder();
    renderMergeOrder();
  };

  function renderMergeSources() {
    const query = $("directory-source-search").value.trim().toLocaleLowerCase();
    const docs = sortLibrary().filter((doc) => matchesTitle(doc, query));
    const selectedIds = new Set(mergeOrder.map((doc) => doc.id));
    $("directory-source-list").replaceChildren(...docs.map((doc) => {
      const item = node("li");
      const label = node("label", "directory-source-option");
      const checkbox = node("input");
      checkbox.type = "checkbox";
      checkbox.checked = selectedIds.has(doc.id);
      checkbox.dataset.sourceId = doc.id;
      checkbox.onchange = () => {
        if (checkbox.checked) mergeOrder.push(doc);
        else mergeOrder.splice(mergeOrder.findIndex((source) => source.id === doc.id), 1);
        updateMergeSelection();
      };
      label.append(checkbox, node("span", "directory-source-name", doc.title), node("span", "directory-source-kind", doc.kind));
      item.append(label);
      return item;
    }));
    const empty = directoryLoading ? "正在读取文档…" : directoryError || (query ? "没有匹配的文档" : "暂无已保存的文档");
    message("directory-source-message", docs.length ? "" : empty);
  }

  function renderMergeOrder(focusIndex, focusAction) {
    const list = $("directory-merge-order");
    list.replaceChildren(...mergeOrder.map((doc, index) => {
      const item = node("li");
      const row = node("div", "directory-order-row");
      row.append(node("span", "directory-source-name", doc.title));
      for (const [action, symbol, offset] of [["上移", "↑", -1], ["下移", "↓", 1], ["移除", "×", 0]]) {
        const destination = index + offset;
        const button = node("button", "directory-action", symbol);
        button.type = "button";
        button.title = action;
        button.setAttribute("aria-label", `${action} ${doc.title}`);
        button.disabled = destination < 0 || destination >= mergeOrder.length;
        button.dataset.action = action;
        button.onclick = () => {
          mergeOrder.splice(index, 1);
          if (offset) {
            manualOrder = true;
            mergeOrder.splice(destination, 0, doc);
            renderMergeOrder(destination, action);
          } else {
            const source = $("directory-source-list").querySelector(`[data-source-id="${doc.id}"]`);
            if (source) source.checked = false;
            updateMergeSelection();
            (source || $("directory-source-search")).focus();
          }
        };
        row.append(button);
      }
      item.append(row);
      return item;
    }));
    $("restore-merge-order").hidden = !manualOrder;
    const basis = manualOrder ? "手动排序" : "按" + orderBasis + "推荐";
    $("directory-order-message").textContent = mergeOrder.length < 2
      ? "请至少选择两篇文章。" : "已选 " + mergeOrder.length + " 篇，" + basis + "。将按下列顺序合并原稿正文。";
    $("directory-submit").disabled = merging && mergeOrder.length < 2;
    if (focusIndex !== undefined) {
      const row = list.children[focusIndex];
      (row.querySelector(`[data-action="${focusAction}"]:enabled`) || row.querySelector("button:enabled"))?.focus();
    }
  }

  let menuCloseTimer;
  function closeMenus() {
    clearTimeout(menuCloseTimer);
    menuTrigger?.setAttribute("aria-expanded", "false");
    menuTrigger = null;
    menuDocument = null;
    addMenu.hidden = moreMenu.hidden = true;
  }

  function openMenu(menu, trigger, doc = null) {
    closeMenus();
    menuTrigger = trigger;
    menuDocument = doc;
    trigger.setAttribute("aria-expanded", "true");
    menu.hidden = false;
    const rect = trigger.getBoundingClientRect();
    // 菜单选项 icon 与触发按钮图标左对齐：按按钮字形左缘减去 icon 在菜单内的偏移定位。
    const icon = menu.querySelector("svg");
    const iconOffset = icon ? icon.getBoundingClientRect().left - menu.getBoundingClientRect().left : 0;
    const range = document.createRange();
    range.selectNodeContents(trigger);
    const left = range.getBoundingClientRect().left - iconOffset;
    menu.style.left = Math.min(Math.max(4, left), innerWidth - menu.offsetWidth - 4) + "px";
    const above = rect.bottom + menu.offsetHeight > innerHeight && rect.top >= menu.offsetHeight;
    menu.style.top = (above ? rect.top - menu.offsetHeight : rect.bottom) + "px";
  }

  addButton.onpointerenter = (event) => {
    if (event.pointerType === "mouse" && !addButton.disabled) openMenu(addMenu, addButton);
  };
  addActions.onpointerleave = (event) => {
    if (menuTrigger === addButton && event.pointerType === "mouse" && !addMenu.contains(document.activeElement)) {
      menuCloseTimer = setTimeout(closeMenus, 180);
    }
  };
  addMenu.onpointerenter = () => clearTimeout(menuCloseTimer);
  addButton.onclick = (event) => {
    if (event.pointerType !== "mouse" && menuTrigger === addButton) closeMenus();
    else openMenu(addMenu, addButton);
  };
  // 菜单已移出侧栏导航，键盘事件挂到共同祖先 #document 才能同时覆盖触发按钮与菜单项。
  $("document").addEventListener("keydown", (event) => {
    if (event.key === "Escape" && menuTrigger) {
      event.stopPropagation();
      const trigger = menuTrigger;
      closeMenus();
      trigger.focus();
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      if (event.target === addButton) openMenu(addMenu, addButton);
      if (!menuTrigger) return;
      event.preventDefault();
      const menu = addMenu.hidden ? moreMenu : addMenu;
      const next = event.key === "ArrowDown";
      const sibling = next ? event.target.nextElementSibling : event.target.previousElementSibling;
      const fallback = next ? menu.firstElementChild : menu.lastElementChild;
      (event.target === menuTrigger ? fallback : sibling || fallback).focus();
    }
  });
  for (const type of ["pointerdown", "focusin"]) {
    document.addEventListener(type, (event) => {
      if (menuTrigger && !menuTrigger.contains(event.target) && !event.target.closest(".directory-menu")) closeMenus();
    });
  }
  window.addEventListener("scroll", closeMenus, true);
  window.addEventListener("resize", closeMenus);
  // 点击落在同源 iframe（如线下活动）内部时，父页面收不到 pointerdown/focusin，需在 iframe 文档内补挂关闭监听。
  function bindFrameMenuDismiss(frame) {
    const bind = () => {
      try {
        const doc = frame.contentDocument;
        if (!doc) return;
        for (const type of ["pointerdown", "focusin"]) doc.addEventListener(type, () => closeMenus());
      } catch (error) { /* 跨域/沙箱 iframe 无法绑定 */ }
    };
    frame.addEventListener("load", bind);
    bind();
  }
  const activitiesFrame = $("activities-frame");
  if (activitiesFrame) bindFrameMenuDismiss(activitiesFrame);
  // 点击「线下活动」菜单回到列表页：iframe 可能停在详情/编辑页，重置其内部 hash 到列表。
  $("activities-link")?.addEventListener("click", () => {
    try {
      const win = activitiesFrame?.contentWindow;
      const hash = win?.location.hash.slice(1) || "";
      if (hash && !hash.startsWith("category=")) win.location.hash = "";
    } catch { /* 跨域时忽略 */ }
  });
  // 焦点移入任意 iframe（含沙箱编辑器）时父窗口 blur，兜底关闭悬浮菜单。
  window.addEventListener("blur", () => closeMenus());

  async function copyDocumentLink(doc) {
    const url = new URL(location.href);
    url.hash = "doc=" + doc.id;
    try {
      await navigator.clipboard.writeText(url.href);
    } catch {
      const field = node("textarea", "sr-only");
      field.value = url.href;
      document.body.append(field);
      field.select();
      let copied = false;
      try {
        copied = document.execCommand("copy");
      } catch {
        // Some browsers deny both clipboard APIs on HTTP pages.
      } finally {
        field.remove();
      }
      if (!copied) {
        prompt("复制文档链接", url.href);
        return;
      }
    }
    message("directory-message", "链接已复制");
    setTimeout(() => {
      if ($("directory-message").textContent === "链接已复制") message("directory-message");
    }, 1800);
  }

  function updateDocumentTitle(doc, title, version) {
    const draft = current?.id === doc.id ? drafts : parkedDrafts.get(doc.id);
    for (const { base, values } of draft?.values() || []) {
      if (base.id === doc.id && base.version === doc.version) {
        Object.assign(base, { title, version });
        values.title = title;
      }
    }
    if (current?.id === doc.id) {
      Object.assign(current, { title, version });
      if (isSource()) {
        $("doc-title").value = title;
        editor.syncTitle();
        editorKey = current.id + ":" + selected + ":" + version;
      }
    }
  }

  async function downloadDocument(url, filename, generation = navigation) {
    const response = await fetch(window.directMediaUrl(url));
    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      throw new Error(error.error || "导出失败。");
    }
    const blob = await response.blob();
    if (generation !== navigation) return;
    const link = node("a");
    link.href = URL.createObjectURL(blob);
    link.download = filename;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(link.href), 10000);
  }

  const actionSubmit = $("document-action-submit");
  $("document-action-cancel").onclick = () => actionDialog.close();
  actionDialog.oncancel = (event) => {
    if (actionSubmit.disabled) event.preventDefault();
  };
  moreMenu.onclick = (event) => {
    const option = event.target.closest("button");
    if (!option || !menuDocument || busy || actionSubmit.disabled) return;
    const doc = menuDocument;
    const operation = option.dataset.action;
    closeMenus();
    if (operation === "copy") return copyDocumentLink(doc);
    openDocumentOperation(doc, operation, option.textContent.trim());
  };

  // 重命名/导出/删除共用的确认对话框，目录「更多」菜单与文档设置面板均调用。
  function openDocumentOperation(doc, operation, label) {
    if (busy || actionSubmit.disabled) return;
    const deleting = operation === "delete";
    const renaming = operation === "rename";
    const rename = $("document-rename");
    rename.hidden = rename.disabled = !renaming;
    rename.value = doc.title;
    $("directory-export-format").hidden = operation !== "export";
    $("document-action-title").textContent = label;
    $("document-action-info").textContent = deleting
      ? "确定删除「" + doc.title + "」及其所有版本吗？此操作无法撤销，子文档将上移一级。"
      : renaming ? "文档标题" : "导出「" + doc.title + "」已保存的原稿";
    actionSubmit.textContent = renaming ? "保存" : label;
    actionSubmit.classList.toggle("danger", deleting);
    message("document-action-error");
    actionDialog.showModal();
    if (renaming) rename.select();
    $("document-action-form").onsubmit = async (submit) => {
      submit.preventDefault();
      if (actionSubmit.disabled) return;
      const title = rename.value.trim();
      if (renaming && !title) return message("document-action-error", "请输入文档标题。");
      actionSubmit.disabled = $("document-action-cancel").disabled = true;
      try {
        if (operation === "export") {
          const format = $("directory-export-format").value;
          await downloadDocument("/api/documents/" + doc.id + "/export/" + format, exportName(null, format, doc.title));
        } else {
          const result = await api("/api/documents/" + doc.id + "/" + operation,
            json("POST", { title, version: doc.version }));
          if (renaming) {
            updateDocumentTitle(doc, title, result.version);
          } else {
            parkedDrafts.delete(doc.id);
            if (current?.id === doc.id) {
              drafts.clear();
              current = null;
              editor.clear();
              location.hash = "documents";
            }
          }
          if (current?.children.some((child) => child.id === doc.id)) {
            if (deleting) current.children = current.children.filter((child) => child.id !== doc.id);
            else current.children.find((child) => child.id === doc.id).title = title;
            setCurrent(current);
          }
          replaceDirectory(result.documents);
        }
        actionDialog.close();
      } catch (error) {
        message("document-action-error", error.message);
      } finally {
        actionSubmit.disabled = $("document-action-cancel").disabled = false;
      }
    };
  };

  function updateUploadTitle() {
    const file = fileInput.files[0];
    message("directory-form-error");
    $("directory-file-name").textContent = file?.name || "拖拽文件到这里，或点击选择";
    if (!customTitle) newTitle.value = file ? file.name.replace(/\.[^.]+$/, "").trim().slice(0, 150) : "";
  }
  fileInput.onchange = updateUploadTitle;
  dropzone.ondragover = (event) => {
    event.preventDefault();
    dropzone.classList.add("dragging");
  };
  dropzone.ondragleave = (event) => {
    if (!dropzone.contains(event.relatedTarget)) dropzone.classList.remove("dragging");
  };
  dropzone.ondrop = (event) => {
    event.preventDefault();
    dropzone.classList.remove("dragging");
    if (fileInput.matches(":disabled")) return;
    if (event.dataTransfer.files.length !== 1) {
      message("directory-form-error", "一次请选择一个文件。");
      return;
    }
    fileInput.files = event.dataTransfer.files;
    updateUploadTitle();
  };

  function openDirectoryDialog(mode, parentId = null) {
    creationParent = parentId;
    closeMenus();
    if (busy || addButton.disabled) return;
    merging = mode === "merge";
    directoryForm.reset();
    mergeOrder.length = 0;
    manualOrder = false;
    customTitle = false;
    $("directory-dialog-title").textContent = merging ? "合并文章" : "导入文档";
    $("directory-upload-fields").hidden = merging;
    fileInput.disabled = merging;
    fileInput.required = !merging;
    newTitle.required = merging;
    $("directory-merge-fields").hidden = !merging;
    $("directory-title-label").textContent = merging ? "合并后的文档标题" : "文档标题（选填）";
    newTitle.placeholder = merging ? "输入标题" : "默认使用文件名";
    $("directory-submit").textContent = merging ? "合并并创建" : "导入";
    message("directory-form-error");
    if (merging) {
      loadDirectory(!directoryReady || Boolean(directoryError));
      renderMergeSources();
    } else {
      updateUploadTitle();
    }
    updateMergeSelection();
    directoryDialog.showModal();
  }

  addMenu.onclick = async (event) => {
    const button = event.target.closest("button");
    if (!button) return;
    const parent = menuDocument;
    closeMenus();
    if (parent && !directoryDocs.has(parent.id)) {
      if (!record() || locked()) return message("directory-message", "请等待文稿加载完成后再添加子文档。");
      if (!confirm("添加子文档前需要先将当前文档保存到文档库，是否保存？")) return;
      await action((generation) => saveChanges(true, generation));
      if (!directoryDocs.has(parent.id)) return;
    }
    creationParent = parent?.id || null;
    if (button.id === "directory-blank") {
      createDocument(json("POST", { title: "未命名文档", parent_id: creationParent }), "blank");
    } else {
      openDirectoryDialog(button.id === "directory-merge" ? "merge" : "import", creationParent);
    }
  };
  $("directory-source-search").addEventListener("input", renderMergeSources);
  $("directory-cancel").onclick = () => directoryDialog.close();
  directoryDialog.addEventListener("cancel", (event) => {
    if ($("directory-form-fields").disabled) event.preventDefault();
  });

  directoryForm.onsubmit = (event) => {
    event.preventDefault();
    const title = newTitle.value.trim();
    if (merging) {
      if (mergeOrder.length < 2) return;
      if (!title) {
        message("directory-form-error", "请输入文档标题。");
        newTitle.focus();
        return;
      }
      const source_ids = mergeOrder.map((doc) => doc.id);
      createDocument(json("POST", { title, source_ids, parent_id: creationParent }), "merge");
      return;
    }
    const file = fileInput.files[0];
    if (!file || file.size > 8 * 1024 * 1024 || !file.size) {
      message("directory-form-error", "请选择非空且不超过 8 MB 的文件。");
      return;
    }
    const body = new FormData();
    body.append("file", file);
    if (creationParent) body.append("parent_id", creationParent);
    body.append("title", title);
    createDocument({ method: "POST", body }, "import");
  };

  async function createDocument(options, mode) {
    if (busy || addButton.disabled) return;
    const generation = navigation;
    const status = mode === "blank" ? "directory-message" : "directory-form-error";
    message(status);
    addButton.disabled = true;
    busy = true;
    showControls();
    $("directory-form-fields").disabled = true;
    if (mode === "import") $("directory-submit").textContent = "正在导入…";
    try {
      if (current && !await rememberDraft(generation)) return;
      const doc = await api("/api/documents", options);
      if (doc.parent) {
        collapsed.delete(doc.parent);
        directoryDocs.set(doc.id, { parent: doc.parent, position: directoryDocs.size });
      }
      updateDirectory(doc);
      renderLibrary();
      if (generation === navigation) {
        $("directory-search").value = "";
        if (directoryDialog.open) directoryDialog.close();
        editOnOpen.add(doc.id);
        location.hash = "doc=" + doc.id;
      }
    } catch (error) {
      if (generation === navigation) message(status, error.message);
    } finally {
      addButton.disabled = false;
      if (generation === navigation) {
        busy = false;
        showControls();
      }
      $("directory-form-fields").disabled = false;
      if (mode === "import") $("directory-submit").textContent = "导入";
    }
  }

  function renderTopInfo() {
    $("document-top-info").hidden = !current;
    const title = current ? $("doc-title").value || current.title : "";
    $("document-top-title").textContent = title;
    $("document-top-title").title = title;
    const time = $("document-top-saved");
    const updated = current?.updated ? new Date(current.updated * 1000) : null;
    time.textContent = updated ? `最近保存：${(mobileDocumentLayout.matches ? mobileEditTime : editTime).format(updated)}` : "";
    if (updated) time.dateTime = updated.toISOString();
    else time.removeAttribute("datetime");
  }

  $("doc-title").addEventListener("input", () => {
    renderTopInfo();
    editor.syncTitle();
  });

  function showControls() {
    renderTopInfo();
    const disabled = Boolean(locked() || !record());
    const editing = current?.editing === true;
    $("document").classList.toggle("editing-document", editing);
    $("top-group-switcher").hidden = !editing || !current?.group_id;
    $("edit-document").textContent = editing ? "更新" : "编辑";
    $("document-editor").classList.toggle("reading", !editing);
    // 右侧栏默认关闭，仅手动展开后保持打开。
    const collapsed = localStorage.getItem("zijing-sidebar-collapsed") !== "false";
    $("document").classList.toggle("sidebar-collapsed", collapsed);
    syncSidebarToggle(collapsed);
    $("document-fields").disabled = disabled;
    $("group-select").disabled = disabled;
    $("edit-current-group").disabled = disabled || !current?.group_id;
    $("jump-current-group").disabled = !current?.group_id;
    for (const id of ["settings-export", "settings-delete", "settings-move"]) $(id).disabled = disabled;
    $("settings-copy").disabled = $("settings-versions").disabled = !current;
    $("save-document").textContent = current?.saved ? "更新平台文档" : "保存到平台";
    $("organize-run").disabled = disabled || !current;
    $("organize-run").setAttribute("aria-busy", String(Boolean(current && locked())));
    $("doc-title").disabled = disabled;
    $("doc-title").tabIndex = editing ? 0 : -1;
    $("retry-editor").disabled = disabled;
    $("run-review").hidden = !editing;
    editor.lock(disabled || !editing);
    $("doc-title").readOnly = !editing;
    const reviewDisabled = disabled || !isSource();
    $("run-review").disabled = reviewDisabled;
    for (const button of $("review-entries").querySelectorAll("button")) button.disabled = reviewDisabled;
    for (const field of $("review-entries").querySelectorAll("input")) field.disabled = reviewDisabled;
  }

  $("edit-document").onclick = () => {
    if (!current) return;
    if (!current.editing) {
      current.editing = true;
      renderVersion();
      return;
    }
    action(async (generation) => {
      await saveChanges(true, generation);
      if (generation === navigation && current) {
        current.editing = false;
        editingGroupSelection = false;
        $("group-select").hidden = true;
        renderVersion();
        message("document-message", "文档已更新");
        setTimeout(() => {
          if ($("document-message").textContent === "文档已更新") message("document-message");
        }, 3000);
      }
    });
  };
  const mobileSidebarQuery = window.matchMedia("(max-width: 780px)");
  function syncSidebarToggle(collapsed) {
    $("toggle-sidebar").setAttribute("aria-expanded", String(!collapsed));
    $("toggle-sidebar").title = collapsed ? "展开右侧边栏" : "收起右侧边栏";
    $("toggle-sidebar").setAttribute("aria-label", $("toggle-sidebar").title);
    // 手机上右边栏是全屏浮层：展开时锁定页面滚动。
    document.body.classList.toggle("mobile-sidebar-open", mobileSidebarQuery.matches && !collapsed);
  }
  $("toggle-sidebar").onclick = () => {
    const collapsed = !$("document").classList.contains("sidebar-collapsed");
    $("document").classList.toggle("sidebar-collapsed", collapsed);
    localStorage.setItem("zijing-sidebar-collapsed", String(collapsed));
    syncSidebarToggle(collapsed);
    if (!collapsed && mobileSidebarQuery.matches) $("sidebar-close").focus();
  };
  $("sidebar-close").onclick = () => {
    $("document").classList.add("sidebar-collapsed");
    localStorage.setItem("zijing-sidebar-collapsed", "true");
    syncSidebarToggle(true);
    $("toggle-sidebar").focus();
  };
  mobileSidebarQuery.addEventListener("change", () => {
    syncSidebarToggle($("document").classList.contains("sidebar-collapsed"));
  });
  $("document").addEventListener("keydown", (event) => {
    if (event.key === "Escape" && document.body.classList.contains("mobile-sidebar-open")) {
      $("sidebar-close").click();
    }
  });

  // 导出：点击弹出格式选择浮层，每个格式带大图标；点击外部、Escape 或滚动时关闭。
  const exportFormats = [
    { format: "md", label: "Markdown", icon: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="2.5" y="5" width="19" height="14" rx="2"/><path d="M6 16V8.5l3 3.5 3-3.5V16"/><path d="M16.5 8.5v5.5m0 0l-2-2m2 2l2-2"/></svg>' },
    { format: "pdf", label: "PDF", icon: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 2.5h8l4 4V21.5H6z"/><path d="M14 2.5v4h4"/><path d="M9 12h6M9 15h6M9 9h2"/></svg>' },
    { format: "docx", label: "Word", icon: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 2.5h8l4 4V21.5H6z"/><path d="M14 2.5v4h4"/><path d="M8.5 10l1.3 6 1.7-4.5 1.7 4.5 1.3-6"/></svg>' },
    { format: "jpg", label: "JPG", icon: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4.5" width="18" height="15" rx="2"/><circle cx="8.5" cy="9.5" r="1.6"/><path d="M21 16l-5-5-7 7"/></svg>' },
  ];
  let exportMenu = null;
  function closeExportMenu() {
    exportMenu?.remove();
    exportMenu = null;
    $("settings-export").setAttribute("aria-expanded", "false");
  }
  $("settings-export").onclick = () => {
    if (!current || locked()) return;
    if (exportMenu) return closeExportMenu();
    closeExportMenu();
    exportMenu = node("div", "directory-menu export-menu");
    exportMenu.id = "export-menu";
    exportMenu.setAttribute("role", "menu");
    const menuSize = Math.min(224, innerWidth - 16);
    Object.assign(exportMenu.style, {
      display: "grid",
      gridTemplateColumns: "repeat(2, minmax(0, 1fr))",
      gridTemplateRows: "repeat(2, minmax(0, 1fr))",
      width: `${menuSize}px`,
      height: `${menuSize}px`,
      gap: "6px",
      padding: "8px",
      boxSizing: "border-box",
    });
    for (const { format, label, icon } of exportFormats) {
      const tile = node("button", "export-tile");
      tile.type = "button";
      tile.dataset.format = format;
      tile.setAttribute("role", "menuitem");
      Object.assign(tile.style, {
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        width: "100%",
        height: "100%",
        minWidth: "0",
        boxSizing: "border-box",
      });
      tile.innerHTML = icon;
      tile.append(node("span", "", label));
      tile.onclick = () => { closeExportMenu(); exportVersion(selected, format, label); };
      exportMenu.append(tile);
    }
    $("document").append(exportMenu);
    const rect = $("settings-export").getBoundingClientRect();
    const left = Math.min(rect.left, innerWidth - exportMenu.offsetWidth - 8);
    const below = rect.bottom + 4;
    const top = below + exportMenu.offsetHeight > innerHeight - 8 ? rect.top - exportMenu.offsetHeight - 4 : below;
    exportMenu.style.left = Math.max(8, left) + "px";
    exportMenu.style.top = Math.max(8, top) + "px";
    $("settings-export").setAttribute("aria-expanded", "true");
  };
  document.addEventListener("click", (event) => {
    if (exportMenu && !exportMenu.contains(event.target) && !event.target.closest("#settings-export")) closeExportMenu();
  });
  document.addEventListener("keydown", (event) => { if (event.key === "Escape") closeExportMenu(); });
  window.addEventListener("scroll", closeExportMenu, { passive: true });
  $("settings-copy").onclick = () => { if (current) copyDocumentLink(current); };
  $("settings-delete").onclick = () => { if (current && !locked()) openDocumentOperation(current, "delete", "删除"); };
  $("settings-move").onclick = () => { if (current && !locked()) openMoveDialog(); };

  // 文档历史按每次保存形成时间线，与下方五种文稿视图相互独立。
  const documentHistoryDialog = $("document-history-dialog");
  const documentHistoryList = $("document-history-list");
  const documentHistoryRestore = $("document-history-restore");
  let selectedHistoryEntry = null;
  let historyRequest = 0;
  const historyTime = value => new Date(value * 1000).toLocaleString();

  async function previewHistoryEntry(entry) {
    const request = ++historyRequest;
    selectedHistoryEntry = entry;
    $("document-history-preview-title").textContent = entry.title || "未命名文档";
    $("document-history-preview-time").textContent = `第 ${entry.sequence} 次保存 · ${historyTime(entry.created)}`;
    $("document-history-preview-body").textContent = "正在读取版本内容…";
    documentHistoryRestore.disabled = true;
    try {
      const detail = await api(`${endpoint()}/history/${entry.id}`);
      if (request !== historyRequest || !documentHistoryDialog.open) return;
      selectedHistoryEntry = {...entry, ...detail};
      $("document-history-preview-body").textContent = detail.body;
      documentHistoryRestore.disabled = detail.title === current?.title && detail.body === current?.body &&
        (detail.lake || "") === (current?.lake || "");
      message("document-history-message");
    } catch (error) {
      if (request === historyRequest) {
        $("document-history-preview-body").textContent = "";
        message("document-history-message", error.message);
      }
    }
  }

  async function openDocumentHistory() {
    if (!current) return;
    selectedHistoryEntry = null;
    $("document-history-preview-title").textContent = "选择一个历史版本";
    $("document-history-preview-time").textContent = "";
    $("document-history-preview-body").textContent = "";
    documentHistoryRestore.disabled = true;
    documentHistoryList.replaceChildren();
    message("document-history-message", "正在读取历史版本…");
    documentHistoryDialog.showModal();
    const docId = current.id;
    try {
      const {history} = await api(`/api/documents/${docId}/history`);
      if (!documentHistoryDialog.open || current?.id !== docId) return;
      documentHistoryList.replaceChildren(...history.map(entry => {
        const item = node("li", "document-history-item");
        const button = node("button", "document-history-entry");
        button.type = "button";
        button.append(node("strong", "", entry.title || "未命名文档"));
        button.append(node("span", "", `第 ${entry.sequence} 次保存`));
        button.append(node("time", "", historyTime(entry.created)));
        button.onclick = () => previewHistoryEntry(entry);
        item.append(button);
        return item;
      }));
      message("document-history-message", history.length ? "" : "暂无历史版本。");
      if (history.length) await previewHistoryEntry(history[0]);
    } catch (error) {
      message("document-history-message", error.message);
    }
  }

  $("settings-versions").onclick = openDocumentHistory;
  $("document-history-close").onclick = () => documentHistoryDialog.close();
  documentHistoryDialog.onclose = () => {
    historyRequest++;
    selectedHistoryEntry = null;
    message("document-history-message");
  };
  documentHistoryRestore.onclick = async () => {
    if (!current || !selectedHistoryEntry || documentHistoryRestore.disabled) return;
    const entry = selectedHistoryEntry;
    if (!confirm(`恢复到「${entry.title || "未命名文档"}」在 ${historyTime(entry.created)} 保存的版本？当前未保存的修改也会被覆盖。`)) return;
    documentHistoryRestore.disabled = $("document-history-close").disabled = true;
    try {
      const next = await api(`/api/documents/${current.id}/history/${entry.id}/restore`,
        json("POST", {version: current.version}));
      setCurrent(next);
      selected = next.source_view;
      renderVersion();
      refreshVersions(true);
      documentHistoryDialog.close();
      message("document-message", "已恢复历史版本。");
    } catch (error) {
      message("document-history-message", error.message);
    } finally {
      $("document-history-close").disabled = false;
      if (documentHistoryDialog.open) documentHistoryRestore.disabled = false;
    }
  };

  // 文档设置面板：样式选项（页面尺寸 / 正文大小），全局持久化。
  const pageWidthKey = "zijing-page-width";
  const fontSizeKey = "zijing-font-size";
  const pageWidths = { standard: "48rem", wide: "100%" };
  let pageWidth = localStorage.getItem(pageWidthKey) === "wide" ? "wide" : "standard";
  let fontSize = Math.min(22, Math.max(14, Number(localStorage.getItem(fontSizeKey)) || 16));
  function applyPageStyle() {
    $("document").classList.toggle("page-wide", pageWidth === "wide");
    $("page-width-standard").setAttribute("aria-pressed", String(pageWidth === "standard"));
    $("page-width-wide").setAttribute("aria-pressed", String(pageWidth === "wide"));
    $("font-size-range").value = String(fontSize);
    $("font-size-value").textContent = fontSize + "px";
    editor.setStyle({ width: pageWidths[pageWidth], fontSize });
  }
  function setPageWidth(mode) {
    pageWidth = mode;
    try { localStorage.setItem(pageWidthKey, mode); } catch { /* Storage may be disabled. */ }
    applyPageStyle();
  }
  $("page-width-standard").onclick = () => setPageWidth("standard");
  $("page-width-wide").onclick = () => setPageWidth("wide");
  $("font-size-range").addEventListener("input", (event) => {
    fontSize = Number(event.target.value);
    $("font-size-value").textContent = fontSize + "px";
    editor.setStyle({ fontSize });
  });
  $("font-size-range").addEventListener("change", () => {
    try { localStorage.setItem(fontSizeKey, String(fontSize)); } catch { /* Storage may be disabled. */ }
  });
  applyPageStyle();

  // 移动文档：弹窗选择目标父文档或顶层。
  const moveDialog = $("document-move-dialog");
  const moveSubmit = $("document-move-submit");
  function documentDepth(doc) {
    let depth = 0;
    let parent = doc.parent;
    const guard = new Set([doc.id]);
    while (parent && directoryDocs.has(parent) && !guard.has(parent)) {
      guard.add(parent);
      depth++;
      parent = directoryDocs.get(parent).parent;
    }
    return depth;
  }
  function openMoveDialog() {
    const doc = current;
    const excluded = new Set([doc.id]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const entry of directoryDocs.values()) {
        if (entry.parent && excluded.has(entry.parent) && !excluded.has(entry.id)) { excluded.add(entry.id); grew = true; }
      }
    }
    // directoryDocs 仅包含已保存文档（列表接口已过滤），排除自身及其子文档。
    const candidates = [...directoryDocs.values()]
      .filter((entry) => !excluded.has(entry.id))
      .sort((a, b) => a.position - b.position);
    $("document-move-info").textContent = "将「" + doc.title + "」移动到：";
    const list = $("document-move-list");
    list.replaceChildren();
    const option = (value, label, depth) => {
      const row = node("label", "document-move-option");
      const radio = node("input");
      radio.type = "radio";
      radio.name = "move-target";
      radio.value = value;
      radio.onchange = () => { moveSubmit.disabled = false; };
      const text = node("span", "", label);
      text.style.paddingInlineStart = depth * 14 + "px";
      row.append(radio, text);
      list.append(row);
    };
    option("", "顶层目录", 0);
    for (const entry of candidates) option(entry.id, entry.title || "未命名文档", documentDepth(entry) + 1);
    moveSubmit.disabled = true;
    message("document-move-error");
    moveDialog.showModal();
  }
  $("document-move-cancel").onclick = () => moveDialog.close();
  $("document-move-form").onsubmit = async (event) => {
    event.preventDefault();
    const chosen = $("document-move-list").querySelector("input:checked");
    if (!chosen || !current || moveSubmit.disabled) return;
    const target = chosen.value;
    const source = current.id;
    moveSubmit.disabled = $("document-move-cancel").disabled = true;
    try {
      const result = await api("/api/documents/move", json("POST", { source, target, placement: "inside" }));
      current.parent = target || null;
      replaceDirectory(result.documents);
      moveDialog.close();
      message("document-message", "文档已移动");
    } catch (error) {
      message("document-move-error", error.message);
    } finally {
      moveSubmit.disabled = $("document-move-cancel").disabled = false;
    }
  };

  $("copy-markdown").onclick = async () => {
    if (!current) return;
    try {
      const { body } = await fields();
      if (await copyText(body)) showCopyToast("已复制markdown格式到剪切板");
      else message("document-message", "复制失败，请检查浏览器剪贴板权限");
    } catch { message("document-message", "读取文档内容失败"); }
  };
  $("share-document").onclick = async () => {
    if (!current) return;
    const url = new URL(location.href);
    url.hash = "doc=" + current.id;
    if (navigator.share) await navigator.share({ title: current.title, url: url.href });
    else {
      await navigator.clipboard.writeText(url.href);
      message("document-message", "分享链接已复制");
    }
  };

  function setCurrent(doc) {
    const opened = current?.id !== doc.id;
    const keepEditing = !opened && current?.editing === true;
    const sourceChanged = opened || current.body !== doc.body;
    const titleChanged = current?.title !== doc.title;
    current = doc;
    current.editing = opened ? editOnOpen.delete(doc.id) : keepEditing;
    if (opened) editingGroupSelection = false;
    if (opened) selected = current.source_view;
    renderReviewProgress();
    if (sourceChanged || titleChanged) versionEntries.clear();
    if (sourceChanged) {
      versionStatus = null;
      refreshVersions(true);
    }
    const pending = current.review.filter((edit) => edit.status === "pending");
    const properNouns = current.review.filter(edit => edit.status === "proper_noun");
    const accepted = current.review.filter(edit => ["auto", "rule", "accepted"].includes(edit.status));
    const ignored = current.review.filter(edit => edit.status === "kept");
    $("review-summary").hidden = pending.length > 0;
    $("review-summary").textContent = current.review.length ? "暂无待修正内容。" : current.last_operation === "review" && !Object.keys(current.errors || {}).length
      ? "未发现需要修正的内容。" : "先运行纠错，确认列出的疑似识别错误。";
    $("review-entries").replaceChildren(...pending.map(reviewEntry));
    for (const [name, entries] of [["noun", properNouns], ["accepted", accepted], ["ignored", ignored]]) {
      $(name + "-empty").hidden = entries.length > 0;
      $(name + "-entries").replaceChildren(...entries.slice(0, 500).map((edit) => {
        const item = node("li", "audit-row");
        const text = node("button", "review-location", name === "noun" || name === "ignored" ? edit.before : `${edit.before} → ${edit.after || "删除"}`);
        text.type = "button";
        text.title = "定位到原文";
        text.onclick = () => {
          const target = name === "accepted" ? (edit.after || "") : edit.before;
          if (target) editor.jumpToText(target, edit.offset || 0);
        };
        item.append(text);
        if (edit.learned) item.append(node("span", "meta", "已加入上下文规则"));
        if (name !== "noun") {
          const button = node("button", "icon-button review-history-action");
          button.type = "button";
          button.title = name === "accepted" ? "回退并恢复原文" : "删除并重新检测";
          button.setAttribute("aria-label", button.title);
          button.innerHTML = name === "accepted"
            ? '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/></svg>'
            : '<svg viewBox="0 0 20 20"><path d="M3 5h14M8 5V3h4v2m3 0-1 12H6L5 5m3 3v6m4-6v6"/></svg>';
          button.onclick = () => applyDecision({ decision: name === "accepted" ? "rollback" : "remove_record", id: edit.id });
          item.append(button);
        } else {
          const button = node("button", "icon-button review-history-action");
          button.type = "button";
          button.title = "删除并重新检测";
          button.setAttribute("aria-label", button.title);
          button.innerHTML = '<svg viewBox="0 0 20 20"><path d="M3 5h14M8 5V3h4v2m3 0-1 12H6L5 5m3 3v6m4-6v6"/></svg>';
          button.onclick = () => applyDecision({ decision: "remove_record", id: edit.id });
          item.append(button);
        }
        return item;
      }));
      if (name === "noun" || name === "accepted") {
        $(name + "-entries").append(groupDictionaryAddRow(name === "noun" ? "word" : "rule"));
      }
    }
    $("previous-organized").hidden = !current.children.length;
    $("organized-docs").replaceChildren(...current.children.map((doc) => libraryItem(doc)));
    updateDirectory(current);
    renderVersion();
    renderGroupPicker();
    if (opened || sourceChanged) loadReadingTrack();
  }

  function exportName(view, format, title = record().title) {
    const label = labels[view];
    const safeTitle = Array.from(label ? `${title} · ${label}` : title, (char) =>
      '\\/:*?"<>|'.includes(char) || char.charCodeAt(0) < 32 ? "_" : char
    ).slice(0, 120).join("").replace(/^[ .]+|[ .]+$/g, "");
    return (safeTitle || "文档") + "." + format;
  }

  function exportVersion(view, format, label) {
    action(async (generation) => {
      await saveChanges(false, generation);
      const query = view === "original" ? "" : `?view=${view}`;
      await downloadDocument(endpoint() + "/export/" + format + query, exportName(view, format), generation);
      if (generation !== navigation) return;
      message("document-message", "已生成 " + label + " 文件。");
    });
  }

  function reviewEntry(edit) {
    const entry = node("li", "review-entry");
    const replacement = node("input");
    replacement.type = "text";
    replacement.value = edit.after;
    replacement.setAttribute("aria-label", `替换「${edit.before}」的文本`);
    const original = node("button", "review-original review-location", edit.before);
    original.type = "button";
    original.title = "定位到原文";
    original.onclick = () => editor.jumpToText(edit.before, edit.offset || 0);
    const editRow = node("div", "review-replacement");
    editRow.append(original, node("span", "review-arrow", "→"), replacement);

    const accept = () => applyDecision({
      decision: "accept", id: edit.id, replacement: replacement.value,
    });
    const actions = node("div", "review-actions");
    const origin = node("div", "review-origin");
    const certain = edit.certainty === "certain";
    const certainty = node("span", `review-certainty ${certain ? "certain" : "unsure"}`, certain ? "确定" : "疑似");
    certainty.title = certain ? "上下文明确，判定为转录错误" : "疑似转录错误，请人工判断";
    entry.append(editRow);
    for (const [action, label, path, run] of [
      ["noun", "保存为专有名词", "M5 3h10v14l-5-3-5 3z", () => applyDecision({ decision: "proper_noun", id: edit.id })],
      ["accept", "采纳并存入当前分组", "M4 10l4 4 8-9", accept],
      ["keep", "忽略", "M5 5l10 10M15 5L5 15", () => applyDecision({ decision: "keep", id: edit.id })],
    ]) {
      const button = node("button", `icon-button review-${action}`);
      button.type = "button";
      button.title = label;
      button.setAttribute("aria-label", label);
      button.innerHTML = `<svg viewBox="0 0 20 20" aria-hidden="true"><path d="${path}"/></svg>`;
      button.onclick = run;
      (action === "noun" ? origin : actions).append(button);
    }
    origin.append(certainty);
    entry.append(origin, actions);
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

  async function saveChanges(save, generation = navigation, allowUnloaded = false) {
    const base = record();
    const draft = await fields(allowUnloaded);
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
      current.updated = next.updated;
      updateDirectory(current);
      renderVersion();
      refreshVersions();
    }
  }

  // 分组区块：显示当前文档分组（后端 decision_group 解析），可更换；更换后自动按该分组纠错。
  async function loadReviewGroups(id, generation) {
    try {
      await ensureTaskGroups();
      const data = await api("/api/task-groups");
      if (generation !== navigation) return;
      reviewGroups = data.task_groups;
      renderGroupPicker();
    } catch (error) {
      if (generation === navigation) message("document-message", error.message);
    }
  }

  function renderGroupPicker() {
    const select = $("group-select");
    const active = current?.group_id;
    select.replaceChildren(...reviewGroups.map(group => {
      const option = document.createElement("option");
      option.value = group.id;
      option.textContent = group.name;
      option.selected = group.id === active;
      return option;
    }));
    const currentGroup = reviewGroups.find(group => group.id === active);
    $("top-group-switcher").hidden = !currentGroup || current?.editing !== true;
    $("top-group-switcher").classList.toggle("is-editing", editingGroupSelection);
    $("edit-current-group").setAttribute("aria-expanded", String(editingGroupSelection));
    $("top-group-name").textContent = currentGroup?.name || "";
    select.hidden = !editingGroupSelection;
    $("edit-current-group").disabled = !currentGroup || locked();
    $("jump-current-group").disabled = !currentGroup;
    $("jump-current-group").onclick = () => {
      if (!currentGroup) return;
      const url = new URL(location.href);
      url.hash = `dictionary?manage=${encodeURIComponent(currentGroup.id)}`;
      window.open(url.href, "_blank", "noopener");
    };
    reviewGroupSelection.clear();
    if (currentGroup) reviewGroupSelection.add(currentGroup.name);
    select.disabled = locked() || !current;
  }

  let editingGroupSelection = false;
  $("edit-current-group").onclick = () => {
    editingGroupSelection = !editingGroupSelection;
    $("top-group-switcher").classList.toggle("is-editing", editingGroupSelection);
    $("group-select").hidden = !editingGroupSelection;
    $("edit-current-group").setAttribute("aria-expanded", String(editingGroupSelection));
    if (editingGroupSelection) {
      $("group-select").focus();
      try { $("group-select").showPicker?.(); } catch {}
    }
  };

  $("group-select").onkeydown = event => {
    if (event.key !== "Escape") return;
    editingGroupSelection = false;
    $("top-group-switcher").classList.remove("is-editing");
    $("group-select").hidden = true;
    $("edit-current-group").setAttribute("aria-expanded", "false");
  };

  $("group-select").onchange = () => {
    if (!current || locked()) return;
    const groupId = $("group-select").value;
    action(async (generation) => {
      const next = await api(endpoint() + "/task-group", json("PUT", { group_id: groupId, version: current.version }));
      if (generation !== navigation) return;
      editingGroupSelection = false;
      setCurrent(next);
      $("group-select").hidden = true;
      $("edit-current-group").setAttribute("aria-expanded", "false");
      // 切换分组后自动按新分组的专有名词与替换规则纠错（仅原稿版本）。
      if (isSource()) await runReview(generation, true);
    });
  };

  function renderReviewProgress() {
    const active = current && ["queued", "running"].includes(current.state) && current.task?.operation === "review";
    $("review-progress").hidden = !active;
    if (!active) return;
    const { done = 0, total = 0 } = current.progress || {};
    const percent = total ? Math.round((done / total) * 100) : 0;
    $("review-progress-fill").style.width = `${percent}%`;
    $("review-progress-track").setAttribute("aria-valuenow", String(percent));
    $("review-progress-text").textContent = current.state === "queued" ? "纠错等待处理…"
      : total ? `正在扫描校对：${done} / ${total} 段` : "正在扫描正文…";
  }

  // Entering edit mode starts the Lake frame, which cannot be read yet, so fall back to the displayed body.
  async function runReview(generation, allowUnloaded = false) {
    await saveChanges(false, generation, allowUnloaded);
    const next = await api(endpoint() + "/process", json("POST", {
      operation: "review", version: current.version, groups: [...reviewGroupSelection],
    }));
    if (generation !== navigation) return;
    setCurrent(next);
    message("document-message", "纠错已排队。");
    setTimeout(() => loadDocument(current.id, generation), 1000);
  }

  function requestReview(allowUnloaded = false) {
    return action(generation => runReview(generation, allowUnloaded));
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

  async function loadDocument(id, generation, autoReview = false) {
    if (generation !== navigation) return;
    try {
      // 处理中只轮询轻量状态（不含正文/编辑器 HTML），避免每 2 秒重传整篇文档。
      const polling = current?.id === id && ["queued", "running"].includes(current.state);
      let result = await api(`/api/documents/${id}${polling ? "?status=1" : ""}`);
      if (generation !== navigation) return;
      if (polling) {
        if (["queued", "running"].includes(result.state)) {
          // 正文在处理中不变：沿用已加载内容，仅合并状态字段。
          result = { ...current, ...result, body: current.body, editor_html: current.editor_html, lake: current.lake };
        } else {
          // 处理结束：拉取完整文档以刷新正文与纠错结果。
          result = await api(`/api/documents/${id}`);
          if (generation !== navigation) return;
        }
      }
      const previous = current?.state;
      const splitView = ["split", "structure"].includes(current?.task?.operation) && current.task.view;
      if (splitView && result.state === "idle" && splitView !== result.source_view) versionEntries.delete(splitView);
      setCurrent(result);
      if (autoReview) requestReview(true);
      if (splitView && result.state === "idle" && splitView !== result.source_view) refreshVersions();
      if (running()) {
        const name = ({ review: "纠错", split: "拆分段落", structure: "提取结构" })[result.task?.operation] || "整理";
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
  $("run-review").onclick = () => requestReview();

  const organizeSteps = [...$("organize-steps").querySelectorAll("[data-organize-step]")];
  const organizeLabels = ["文本纠错", "拆分段落", "提取结构", "翻译", "成文"];
  function updateOrganizeProgress(index, state, text) {
    organizeSteps.forEach((step, stepIndex) => {
      const stepState = stepIndex < index ? "done" : stepIndex === index ? state : "waiting";
      step.dataset.state = stepState;
      if (stepState === "running") step.setAttribute("aria-current", "step");
      else step.removeAttribute("aria-current");
    });
    $("organize-motion").hidden = state !== "running";
    $("organize-progress").setAttribute("aria-label", `整理进度：${text}`);
  }

  function resetOrganizeProgress() {
    organizeSteps.forEach(step => { step.dataset.state = "waiting"; });
    updateOrganizeProgress(0, "waiting", "准备整理…");
  }

  async function waitForOrganizeOperation(operation, index, generation) {
    let result = current;
    while (["queued", "running"].includes(result.state)) {
      if (generation !== navigation) return null;
      const progress = result.progress || {};
      updateOrganizeProgress(index, "running",
        result.state === "queued" ? `${organizeLabels[index]}等待处理…`
          : operation === "review" && progress.total
            ? `正在文本纠错：${progress.done} / ${progress.total}`
            : `正在${organizeLabels[index]}…`);
      await new Promise(resolve => setTimeout(resolve, 1200));
      result = await api(endpoint());
      if (generation !== navigation) return null;
      setCurrent(result);
      if (["queued", "running"].includes(result.state) && result.task?.operation !== operation) {
        throw new Error("文档处理状态已变化，请刷新后重试。");
      }
    }
    const errors = Object.values(result.errors || {});
    if (errors.length) throw new Error(errors.join(" "));
    if (result.last_operation !== operation) throw new Error(`${organizeLabels[index]}未能完成，请重试。`);
    updateOrganizeProgress(index, "done", `${organizeLabels[index]}完成。`);
    return result;
  }

  async function waitForGeneratedViews(index, views, generation) {
    let result = await api(endpoint() + "/versions");
    while (true) {
      if (generation !== navigation) return null;
      const ready = result.ready || [];
      const completed = views.filter(view => ready.includes(view)).length;
      const errors = result.errors || {};
      const failedView = views.find(view => errors[view]);
      if (failedView) throw new Error(errors[failedView]);
      updateOrganizeProgress(index, "running",
        result.state === "queued" ? `${organizeLabels[index]}等待处理…`
          : `正在${organizeLabels[index]}：${completed} / ${views.length} 项`);
      if (completed === views.length) {
        updateOrganizeProgress(index, "done", `${organizeLabels[index]}完成。`);
        return result;
      }
      if (!["queued", "running"].includes(result.state)) {
        throw new Error(`${organizeLabels[index]}未能完成，请重试。`);
      }
      await new Promise(resolve => setTimeout(resolve, 1200));
      result = await api(endpoint() + "/versions");
    }
  }

  async function runOrganizer(generation) {
    resetOrganizeProgress();
    try {
      await saveChanges(false, generation);
      if (generation !== navigation) return;
      if (!isSource()) {
        selected = current.source_view;
        renderVersion();
        await saveChanges(false, generation);
      }
      const operations = ["review", "split", "structure"];
      for (const [index, operation] of operations.entries()) {
        if (generation !== navigation) return;
        const body = operation === "review"
          ? {operation, version: current.version, groups: [...reviewGroupSelection]}
          : {operation, view: current.source_view, version: current.version};
        updateOrganizeProgress(index, "running", `正在准备${organizeLabels[index]}…`);
        const queued = await api(endpoint() + "/process", json("POST", body));
        if (generation !== navigation) return;
        setCurrent(queued);
        const completed = await waitForOrganizeOperation(operation, index, generation);
        if (!completed) return;
      }
      const requested = await api(endpoint() + "/versions", json("POST", {retry: true}));
      if (generation !== navigation) return;
      if (["queued", "running"].includes(requested.state)) {
        updateOrganizeProgress(3, "running", "正在准备翻译…");
      }
      const translated = await waitForGeneratedViews(3, ["en", "bilingual"], generation);
      if (!translated) return;
      const composed = await waitForGeneratedViews(4, ["script", "notes"], generation);
      if (!composed) return;
      updateOrganizeProgress(organizeSteps.length, "done", "整理完成。");
      message("document-message", "整理完成。");
    } catch (error) {
      if (generation !== navigation) return;
      const activeIndex = organizeSteps.findIndex(step => step.dataset.state === "running");
      const index = activeIndex < 0 ? 0 : activeIndex;
      updateOrganizeProgress(index, "error", `${organizeLabels[index]}失败：${error.message}`);
      message("document-message", error.message);
    }
  }

  $("organize-run").onclick = () => action(runOrganizer);

  let extractionGroup;
  let taskGroups = [];
  let allGroupsData = {};
  let savedGroups = {};
  let dictionaryGroupName = "";
  let dictionaryGroupLoad = 0;

  function fillDictionary(data) {
    taskGroups = data.task_groups;
    savedGroups = data.groups;
    allGroupsData = {...data.groups};
    $("group-rows").replaceChildren(...taskGroups.map(taskGroupRow));
    if (!taskGroups.some(group => group.name === dictionaryGroupName)) dictionaryGroupName = taskGroups[0]?.name || "";
    // 本页实际选中的分组同步回「音频转录」，两页切换保持选择一致。
    const selectedNow = taskGroups.find(group => group.name === dictionaryGroupName);
    if (selectedNow) window.setSharedGroupId(selectedNow.id);
    renderDictionaryGroupTabs();
    applyDictionaryGroup();
    const selectedGroup = taskGroups.find(group => group.name === dictionaryGroupName) || null;
    manageGroup = selectedGroup;
    renderManageLists(selectedGroup);
    refreshWordsDialog();
    // 默认选中基础信息时，分组数据加载后填充配置表单。
    if ($("config-tab").getAttribute("aria-selected") === "true") renderGroupConfig();
  }

  function applyDictionaryGroup() {
    for (const row of groupRows.querySelectorAll("tr[data-group-id]")) {
      const group = taskGroups.find(item => item.id === row.dataset.groupId);
      row.hidden = group?.name !== dictionaryGroupName;
    }
  }
  function renderDictionaryGroupTabs() {
    const host = $("dictionary-group-tabs");
    const scrollLeft = host.scrollLeft;
    const existing = new Map([...host.children].map(tab => [tab.dataset.group, tab]));
    const configOpen = $("config-tab").getAttribute("aria-selected") === "true";
    const visibleGroups = configOpen ? taskGroups : taskGroups.filter(group => !group.menus || group.menus.includes("dictionary"));
    host.replaceChildren(...visibleGroups.map(group => {
      const tab = existing.get(group.id) || node("button", "dictionary-group-tab");
      tab.dataset.group = group.id;
      tab.textContent = group.name;
      tab.type = "button"; tab.role = "tab";
      tab.setAttribute("aria-selected", String(group.name === dictionaryGroupName));
      tab.onclick = async () => {
        const load = ++dictionaryGroupLoad;
        if (!await groupWrite) {
          message("dictionary-message", "当前分组内容未保存，请修正后再切换分组。");
          return;
        }
        if (load !== dictionaryGroupLoad) return;
        dictionaryGroupName = group.name;
        window.setSharedGroupId(group.id);
        manageGroup = group;
        renderManageLists(group);
        renderDictionaryGroupTabs(); applyDictionaryGroup();
        if ($("config-tab").getAttribute("aria-selected") === "true") renderGroupConfig();
        try {
          const [p, t] = await Promise.all([
            api(`/api/workflow-prompts?group=${encodeURIComponent(group.name)}`),
            api(`/api/workflow-templates?group=${encodeURIComponent(group.name)}`),
          ]);
          if (load === dictionaryGroupLoad) { fillWorkflowPrompts(p.prompts); fillWorkflowTemplates(t.templates); }
        } catch (error) { message("dictionary-message", error.message); }
      };
      return tab;
    }));
    host.scrollLeft = scrollLeft;
  }

  function attachEntryActions(item, label, hooks = {}) {
    const inputs = Array.from(item.querySelectorAll("input, textarea"));
    const previews = inputs.map(input => {
      const preview = node("span", "entry-preview", input.value);
      if (input.dataset.role) preview.dataset.role = input.dataset.role;
      if (input.dataset.wordColumn) preview.dataset.wordColumn = input.dataset.wordColumn;
      if (input.classList.contains("specialized-word-explanation")) {
        preview.classList.add("specialized-word-explanation-preview");
      }
      input.before(preview);
      return preview;
    });
    const persist = hooks.save || (() => saveRow(item.closest("tr")));
    const actions = node("div", "entry-actions");
    const action = (name, path) => {
      const button = node("button");
      button.type = "button";
      button.title = name + label;
      button.setAttribute("aria-label", button.title);
      button.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${path}"/></svg>`;
      actions.append(button);
      return button;
    };
    const edit = action("编辑", "M4 16 16 4a2.8 2.8 0 0 1 4 4L8 20l-5 1zM14 6l4 4");
    let remove = null;
    if (hooks.remove !== null) {
      remove = action("删除", "M3 6h18M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7m4-7v7");
      remove.className = "entry-delete";
    }
    item.append(actions);
    item.classList.add("dictionary-entry");

    let saved = inputs.map(input => input.value);
    const hasContent = values => hooks.hasContent ? hooks.hasContent(values) : Boolean(values[0]);
    let invalidRefocusPending = false;
    function rejectInvalidEdit() {
      if (!hooks.validate) return false;
      const conflict = hooks.validate(inputs.map(input => input.value.trim()));
      if (!conflict) return false;
      if (!invalidRefocusPending) {
        invalidRefocusPending = true;
        hooks.onInvalid?.(conflict);
        requestAnimationFrame(() => {
          inputs[0].focus();
          invalidRefocusPending = false;
        });
      }
      return true;
    }
    function setEditing(editing) {
      actions.hidden = editing;
      item.classList.toggle("entry-editing", editing);
      previews.forEach((preview, index) => {
        preview.hidden = editing;
        preview.textContent = inputs[index].value;
        preview.removeAttribute("title");
      });
      for (const input of inputs) {
        input.hidden = !editing;
        input.readOnly = !editing;
        input.removeAttribute("title");
        if (input.dataset.role === "before" || input.dataset.role === "after") {
          input.size = Math.min(28, Math.max(3, [...input.value].length + 1));
        }
        input.tabIndex = editing ? 0 : -1;
        input.setAttribute("aria-label", input.placeholder);
      }
    }
    function finish(cancel) {
      if (inputs[0].readOnly) return;
      if (!cancel && rejectInvalidEdit()) return;
      const values = inputs.map(input => input.value.trim());
      if (cancel || (!hasContent(values) && !hooks.optional)) {
        if (!hasContent(saved) && hooks.discardEmpty !== false) return item.remove();
        inputs.forEach((input, index) => { input.value = saved[index]; });
      } else {
        inputs.forEach((input, index) => { input.value = values[index]; });
        if (values.some((value, index) => value !== saved[index])) {
          saved = values;
          persist();
        }
      }
      setEditing(false);
    }

    edit.onclick = () => {
      setEditing(true);
      const focus = hooks.focusInput?.(inputs) || inputs[0];
      focus.focus();
      focus.select();
    };
    if (remove) remove.onclick = hooks.remove || (() => { item.remove(); persist(); });
    if (hooks.validate) inputs[0].addEventListener("blur", () => {
      if (!inputs[0].readOnly) rejectInvalidEdit();
    });
    item.addEventListener("focusout", event => {
      if (!actions.contains(event.target) && !item.contains(event.relatedTarget)) finish(false);
    });
    item.onkeydown = event => {
      if (event.target.matches("textarea") && event.key === "Enter") return;
      if (event.isComposing || inputs[0].readOnly || !["Enter", "Escape"].includes(event.key)) return;
      event.preventDefault();
      const inputIndex = inputs.indexOf(event.target);
      if (event.key === "Enter" && inputIndex >= 0 && inputIndex < inputs.length - 1) {
        inputs[inputIndex + 1].focus();
        return;
      }
      finish(event.key === "Escape");
      event.target.blur();
    };
    setEditing(hooks.autoEdit === false ? false : !hasContent(saved));
  }

  // 传入 save 回调时为可编辑条目（管理页面内）；否则为只读预览，悬浮显示完整文本。
  function createRuleItem(before = "", after = "", save, {sortable = true, tableRow = false} = {}) {
    const item = document.createElement("div");
    item.className = "replacement-rule-item";
    if (tableRow) item.setAttribute("role", "row");

    const inputBefore = document.createElement("input");
    inputBefore.type = "text";
    inputBefore.placeholder = "原词";
    inputBefore.value = before;
    inputBefore.dataset.role = "before";

    const arrow = document.createElement("span");
    arrow.className = "replacement-rule-arrow";
    arrow.textContent = "→";
    arrow.setAttribute("aria-hidden", "true");

    const inputAfter = document.createElement("input");
    inputAfter.type = "text";
    inputAfter.placeholder = "替换为（留空则删除）";
    inputAfter.value = after;
    inputAfter.dataset.role = "after";

    if (tableRow || (save && sortable)) item.append(createEntryReorderGrip(), inputBefore, arrow, inputAfter);
    else item.append(inputBefore, arrow, inputAfter);
    for (const input of [inputBefore, inputAfter]) {
      const resize = () => { input.size = Math.min(28, Math.max(3, [...input.value].length + 1)); };
      resize();
      input.addEventListener("input", resize);
    }
    if (save) attachEntryActions(item, "替换规则", {
      save,
      validate: values => {
        const beforeText = values[0].trim();
        if (!beforeText) return null;
        const row = item.closest("tr[data-group-id]");
        const group = row && taskGroups.find(candidate => candidate.id === row.dataset.groupId);
        const words = group
          ? allGroupsData[group.name]?.words || []
          : collectSpecializedWords(manageWordsList);
        return ruleWordConflicts(words, {[beforeText]: values[1]})[0] || null;
      },
      onInvalid: conflict => {
        markRuleConflicts([conflict]);
        showConflictNotice(groupEditorOpen() ? "history-group-error" : "dictionary-message", conflictText(conflict));
      },
    });
    else {
      for (const input of [inputBefore, inputAfter]) {
        input.readOnly = true;
        input.removeAttribute("title");
        input.tabIndex = -1;
      }
      item.classList.add("dictionary-entry");
    }
    return item;
  }

  function collectReplacementRules(row) {
    const rules = Object.create(null);
    const items = row.querySelectorAll(".replacement-rule-item");
    for (const item of items) {
      const before = item.querySelector('input[data-role="before"]').value.trim();
      const after = item.querySelector('input[data-role="after"]').value.trim();

      if (before) {
        rules[before] = after;
      }
    }

    return rules;
  }

  function addReplacementRule(container, save) {
    const tableBody = container.id === "manage-rules-list"
      ? container.querySelector(":scope > .manage-rule-table:last-of-type .manage-rule-table-body")
      : null;
    const item = createRuleItem("", "", save, {tableRow: Boolean(tableBody)});
    (tableBody || container).insertBefore(item, tableBody ? null : container.querySelector(":scope > .list-add"));
    item.querySelector('input[data-role="before"]').focus();
  }

  function createEntryReorderGrip() {
    const grip = node("span", "entry-reorder-grip", "⠿");
    grip.draggable = true;
    grip.tabIndex = 0;
    grip.setAttribute("role", "button");
    grip.setAttribute("aria-label", "拖动调整顺序，使用上下方向键也可排序");
    grip.title = "拖动调整顺序";
    return grip;
  }

  const groupEditorPage = $("history-group-page");
  const dictionaryListPage = $("dictionary-list-page");
  const dictionaryTabs = {config: $("config-tab"), groups: $("groups-tab"), rules: $("rules-tab"), prompts: $("prompts-tab"), templates: $("templates-tab")};
  const dictionaryPanels = {config: $("config-panel"), groups: $("groups-panel"), prompts: $("prompts-panel"), templates: $("templates-panel")};
  const workflowPromptKeys = ["review", "split", "structure", "translation_english", "translation_bilingual", "compose_script", "compose_notes"];
  let workflowPromptBaseline = Object.fromEntries(workflowPromptKeys.map(key => [key, ""]));
  let workflowPromptEditing = false;
  let workflowPromptSaving = false;
  let activeWorkflowPromptKey = workflowPromptKeys[0];
  const workflowTemplateKeys = ["title", "bilingual", "script", "notes"];
  let workflowTemplateBaseline = Object.fromEntries(workflowTemplateKeys.map(key => [key, ""]));
  let workflowTemplateSaving = false;
  let activeTemplateKey = "";
  let templateEditorWasHidden = true;
  const templateEditorDialog = $("template-editor-dialog");
  const templateEditorHost = $("document-editor");
  const templateEditorHome = document.createComment("document-editor-home");
  templateEditorHost.before(templateEditorHome);

  const dictionaryTabDescriptions = {
    config: "修改分组名称、介绍，设置显示菜单或删除分组",
    groups: "翻译时的特殊用词和转录时的参考用词",
    rules: "转录识别时常见的错误替换规则",
    prompts: "文本处理要求",
    templates: "成文时固定的格式",
  };

  // 配置 tab：编辑当前选中分组的名称、介绍、显示菜单，并可删除。
  function currentConfigGroup() {
    return taskGroups.find(group => group.name === dictionaryGroupName) || taskGroups[0] || null;
  }
  function renderGroupConfig() {
    const group = currentConfigGroup();
    const form = $("group-config-form");
    form.hidden = !group;
    if (!group) return;
    $("config-group-name").value = group.name;
    $("config-group-note").value = group.note || "";
    const menus = group.menus || ["workbench", "dictionary", "transcription", "activities", "files"];
    for (const key of ["workbench", "dictionary", "transcription", "activities", "files"]) {
      $("config-menu-" + key).checked = menus.includes(key);
    }
    $("config-delete-group").hidden = taskGroups.length === 1;
    message("config-group-error");
  }
  let configStatusTimer = null;
  $("group-config-form").onsubmit = async event => {
    event.preventDefault();
    const group = currentConfigGroup();
    if (!group) return;
    const name = $("config-group-name").value.trim();
    if (!name) { message("config-group-error", "请填写分组名称。"); return; }
    const menus = ["workbench", "dictionary", "transcription", "activities", "files"]
      .filter(key => $("config-menu-" + key).checked);
    message("config-group-error");
    $("config-group-status").hidden = true;
    dictionaryGroupName = name;
    changeTaskGroup("edit", {id: group.id, name, note: $("config-group-note").value.trim(), menus});
    await groupWrite;
    if (lastGroupWriteOk) {
      const status = $("config-group-status");
      status.textContent = "已保存 ✓";
      status.hidden = false;
      clearTimeout(configStatusTimer);
      configStatusTimer = setTimeout(() => { status.hidden = true; }, 2000);
    } else {
      message("config-group-error", lastGroupWriteError || "保存失败，请重试。");
    }
  };
  $("config-delete-group").onclick = () => {
    const group = currentConfigGroup();
    if (group) openGroupDeleteDialog(group);
  };

  // 删除分组：自定义清单弹窗，罗列专有名词/替换规则/转录任务/线下活动的影响。
  let groupDeleteTarget = null;
  const groupDeleteDialog = $("group-delete-dialog");
  async function openGroupDeleteDialog(group) {
    groupDeleteTarget = group;
    $("group-delete-name").textContent = `分组「${group.name}」`;
    $("group-delete-impact").replaceChildren(node("li", "meta", "正在统计…"));
    $("group-delete-warning").hidden = true;
    $("group-delete-confirm").disabled = true;
    groupDeleteDialog.showModal();
    try {
      const impact = await api(`/api/task-groups/${group.id}/impact`);
      const items = [
        ["专有名词", impact.words, "个", "删除"],
        ["替换规则", impact.rules, "条", "删除"],
        ["转录任务", impact.tasks, "个", "移至未分组"],
        ["线下活动", impact.activities, "个", impact.activities ? "需先处理" : "无"],
      ];
      $("group-delete-impact").replaceChildren(...items.map(([label, count, unit, effect]) => {
        const li = node("li", "group-delete-item");
        li.append(node("span", "group-delete-label", label),
          node("span", "group-delete-count", `${count} ${unit}`),
          node("span", "group-delete-effect meta", effect));
        return li;
      }));
      if (impact.activities > 0) {
        $("group-delete-warning").textContent = `该分组下还有 ${impact.activities} 个线下活动，请先移动或删除活动后再删除分组。`;
        $("group-delete-warning").hidden = false;
      } else {
        $("group-delete-confirm").disabled = false;
      }
    } catch (error) {
      $("group-delete-impact").replaceChildren(node("li", "error", error.message));
    }
  }
  $("group-delete-cancel").onclick = () => groupDeleteDialog.close();
  $("group-delete-confirm").onclick = () => {
    const group = groupDeleteTarget;
    groupDeleteDialog.close();
    if (group) changeTaskGroup("delete", {id: group.id, contents: allGroupsData[group.name] || {words: [], rules: {}}});
  };

  function selectDictionaryTab(name) {
    for (const [key, tab] of Object.entries(dictionaryTabs)) {
      const selected = key === name;
      tab.setAttribute("aria-selected", String(selected));
      tab.tabIndex = selected ? 0 : -1;
    }
    for (const [key, panel] of Object.entries(dictionaryPanels)) panel.hidden = (key === "groups" ? !["groups", "rules"].includes(name) : key !== name);
    $("groups-panel").classList.toggle("show-rules", name === "rules");
    if (name !== "config") {
      const visible = taskGroups.filter(group => !group.menus || group.menus.includes("dictionary"));
      if (!visible.some(group => group.name === dictionaryGroupName)) {
        dictionaryGroupName = visible[0]?.name || "";
        applyDictionaryGroup();
      }
    }
    renderDictionaryGroupTabs();
    $("group-create").hidden = false;
    if (name === "prompts") setWorkflowPromptTab(activeWorkflowPromptKey);
    if (name === "templates") setWorkflowTemplateTab(activeWorkflowTemplateKey);
    if (name === "config") renderGroupConfig();
  }

  for (const [name, tab] of Object.entries(dictionaryTabs)) {
    tab.title = dictionaryTabDescriptions[name] || "";
    tab.onclick = () => selectDictionaryTab(name);
    tab.onkeydown = event => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
      event.preventDefault();
      const names = Object.keys(dictionaryTabs);
      let index = names.indexOf(name);
      if (event.key === "Home") index = 0;
      else if (event.key === "End") index = names.length - 1;
      else index = (index + (event.key === "ArrowRight" ? 1 : -1) + names.length) % names.length;
      const next = names[index];
      selectDictionaryTab(next);
      dictionaryTabs[next].focus();
    };
  }

  // 只读视图按 markdown 渲染；只有源文本明确标记的条目才显示为列表。
  function renderPromptMarkdown(source) {
    const escape = text => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    const inline = text => escape(text)
      .replace(/`([^`]+)`/g, (_, code) => `<code>${code}</code>`)
      .replace(/(\{".*\})/g, '<code class="prompt-json">$1</code>')
      .replace(/\{\{\s*([a-z_]+)\s*\}\}/g, (_, name) => `<code class="prompt-var">${name}</code>`)
      .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
      .replace(/(?<!\*)\*([^*]+)\*(?!\*)/g, "<em>$1</em>");
    const blocks = [];
    let list = null;
    let paragraph = [];
    const flushParagraph = () => {
      if (!paragraph.length) return;
      const text = paragraph.join(" ");
      paragraph = [];
      blocks.push(`<p>${inline(text)}</p>`);
    };
    const flushList = () => {
      if (!list) return;
      blocks.push(`<${list.tag}>${list.items.map(item => `<li>${inline(item)}</li>`).join("")}</${list.tag}>`);
      list = null;
    };
    const lines = source.split(/\r?\n/);
    const tableCells = value => value.trim().replace(/^\|/, "").replace(/\|$/, "").split(/(?<!\\)\|/).map(cell => cell.replace(/\\\|/g, "|").trim());
    for (let index = 0; index < lines.length; index++) {
      const line = lines[index].trim();
      if (!line) { flushParagraph(); continue; }
      if (/^[-*]\s*$/.test(line) || /^\d+[.、]\s*$/.test(line)) continue;
      if (/^\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?$/.test(lines[index + 1] || "") && line.includes("|")) {
        flushParagraph(); flushList();
        const headers = tableCells(line);
        index++;
        const rows = [];
        while (index + 1 < lines.length && lines[index + 1].trim().includes("|")) rows.push(tableCells(lines[++index]));
        blocks.push(`<table><thead><tr>${headers.map(cell => `<th>${inline(cell)}</th>`).join("")}</tr></thead><tbody>${rows.map(row => `<tr>${headers.map((_, cell) => `<td>${inline(row[cell] || "")}</td>`).join("")}</tr>`).join("")}</tbody></table>`);
        continue;
      }
      const heading = line.match(/^(#{1,6})\s+(.*)$/);
      if (heading) { flushParagraph(); flushList(); blocks.push(`<h4>${inline(heading[2])}</h4>`); continue; }
      const bullet = line.match(/^[-*]\s+(.*)$/);
      const ordered = line.match(/^\d+[.、]\s*(.*)$/);
      if (bullet || ordered) {
        flushParagraph();
        const tag = ordered ? "ol" : "ul";
        if (!list || list.tag !== tag) { flushList(); list = {tag, items: []}; }
        list.items.push((bullet || ordered)[1]);
        continue;
      }
      flushList();
      if (/^\{\{\s*[a-z_]+\s*\}\}$/.test(line)) { flushParagraph(); blocks.push(`<p>${inline(line)}</p>`); continue; }
      paragraph.push(line);
    }
    flushParagraph();
    flushList();
    return blocks.join("");
  }

  function fillWorkflowPrompts(prompts) {
    workflowPromptBaseline = Object.fromEntries(workflowPromptKeys.map(key => [key, prompts?.[key] || ""]));
    for (const field of $("workflow-prompts-form").querySelectorAll("[data-prompt-key]")) {
      field.value = workflowPromptBaseline[field.dataset.promptKey];
    }
    setWorkflowPromptEditing(false);
  }

  function setWorkflowPromptEditing(editing) {
    workflowPromptEditing = editing;
    for (const field of $("workflow-prompts-form").querySelectorAll("[data-prompt-key]")) {
      field.readOnly = !editing;
      const active = field.dataset.promptKey === activeWorkflowPromptKey;
      field.hidden = !editing || !active;
      field.parentElement.hidden = !active;
      const view = $("workflow-prompts-form").querySelector(`[data-prompt-view="${field.dataset.promptKey}"]`);
      view.hidden = editing || !active;
    }
    $("workflow-prompts-edit").hidden = editing;
    $("workflow-prompts-edit").disabled = workflowPromptSaving;
    $("workflow-prompts-save").hidden = !editing;
    $("workflow-prompts-save").disabled = !editing || workflowPromptSaving;
    $("workflow-prompts-form").querySelectorAll("[data-prompt-variable]").forEach(button => {
      button.disabled = !editing || workflowPromptSaving;
    });
    if (!editing) {
      const view = $("workflow-prompts-form").querySelector(`[data-prompt-view="${activeWorkflowPromptKey}"]`);
      workflowReadonlyPreview.show(view, renderPromptMarkdown(workflowPromptBaseline[activeWorkflowPromptKey]));
    }
  }

  function setWorkflowPromptTab(key, focus = false) {
    if (!workflowPromptKeys.includes(key)) return;
    activeWorkflowPromptKey = key;
    for (const tab of $("workflow-prompt-tabs").querySelectorAll("[data-prompt-tab]")) {
      const active = tab.dataset.promptTab === key;
      tab.setAttribute("aria-selected", String(active));
      tab.tabIndex = active ? 0 : -1;
      if (active && focus) tab.focus();
    }
    for (const field of $("workflow-prompts-form").querySelectorAll("[data-prompt-key]")) {
      const active = field.dataset.promptKey === key;
      field.parentElement.hidden = !active;
      field.hidden = !workflowPromptEditing || !active;
      $("workflow-prompts-form").querySelector(`[data-prompt-view="${field.dataset.promptKey}"]`).hidden = workflowPromptEditing || !active;
    }
    if (!workflowPromptEditing) {
      const view = $("workflow-prompts-form").querySelector(`[data-prompt-view="${key}"]`);
      workflowReadonlyPreview.show(view, renderPromptMarkdown(workflowPromptBaseline[key]));
    }
  }

  $("workflow-prompt-tabs").addEventListener("click", event => {
    const tab = event.target.closest("[data-prompt-tab]");
    if (tab) setWorkflowPromptTab(tab.dataset.promptTab);
  });
  $("workflow-prompt-tabs").addEventListener("keydown", event => {
    const tabs = [...$("workflow-prompt-tabs").querySelectorAll("[data-prompt-tab]")];
    const index = tabs.indexOf(event.target.closest("[data-prompt-tab]"));
    if (index < 0) return;
    const next = event.key === "ArrowDown" ? (index + 1) % tabs.length
      : event.key === "ArrowUp" ? (index + tabs.length - 1) % tabs.length
        : event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : -1;
    if (next >= 0) {
      event.preventDefault();
      setWorkflowPromptTab(tabs[next].dataset.promptTab, true);
    }
  });

  $("workflow-prompts-form").querySelectorAll("[data-prompt-variable]").forEach(button => {
    button.onclick = () => {
      if (!workflowPromptEditing || workflowPromptSaving) return;
      const field = $("workflow-prompts-form").querySelector(`[data-prompt-key="${activeWorkflowPromptKey}"]`);
      field.focus();
      const start = field.selectionStart ?? field.value.length;
      const end = field.selectionEnd ?? start;
      field.setRangeText(button.dataset.promptVariable, start, end, "end");
    };
  });

  $("workflow-prompts-edit").onclick = () => {
    message("workflow-prompts-message");
    setWorkflowPromptEditing(true);
    $("workflow-prompts-form").querySelector(`[data-prompt-key="${activeWorkflowPromptKey}"]`).focus();
  };

  $("workflow-prompts-form").onsubmit = async event => {
    event.preventDefault();
    if (!workflowPromptEditing || workflowPromptSaving) return;
    const fields = [...$("workflow-prompts-form").querySelectorAll("[data-prompt-key]")];
    const prompts = Object.fromEntries(fields.map(field => [field.dataset.promptKey, field.value]));
    const group = dictionaryGroupName;
    workflowPromptSaving = true;
    setWorkflowPromptEditing(true);
    fields.forEach(field => { field.disabled = true; });
    message("workflow-prompts-message", "正在保存…");
    let saved = false;
    try {
      const result = await api("/api/workflow-prompts", json("PUT", {group, prompts, previous: workflowPromptBaseline}));
      fillWorkflowPrompts(result.prompts);
      message("workflow-prompts-message", "提示词已保存。");
      saved = true;
    } catch (error) {
      message("workflow-prompts-message", error.message);
    } finally {
      fields.forEach(field => { field.disabled = false; });
      workflowPromptSaving = false;
      setWorkflowPromptEditing(!saved);
    }
  };

  let templateEditing = false;
  let pendingTemplates = null;
  let activeWorkflowTemplateKey = "title";

  function renderTemplateView(key, value) {
    const view = $("workflow-templates-form").querySelector(`[data-template-view="${key}"]`);
    if (view) workflowReadonlyPreview.show(view, renderPromptMarkdown(value));
  }

  function setTemplateEditing(editing) {
    templateEditing = editing;
    pendingTemplates = editing ? {...workflowTemplateBaseline} : null;
    for (const field of $("workflow-templates-form").querySelectorAll("[data-template-key]")) {
      const key = field.dataset.templateKey;
      field.value = (pendingTemplates || workflowTemplateBaseline)[key];
      field.readOnly = !editing;
      field.parentElement.hidden = key !== activeWorkflowTemplateKey;
    }
    $("workflow-templates-edit").hidden = editing;
    $("workflow-templates-save").hidden = !editing;
    $("workflow-templates-save").disabled = !editing;
    $("workflow-templates-form").querySelectorAll("[data-template-variable]").forEach(button => { button.disabled = !editing; });
    if (!editing) renderTemplateView(activeWorkflowTemplateKey, workflowTemplateBaseline[activeWorkflowTemplateKey]);
  }

  function fillWorkflowTemplates(templates) {
    workflowTemplateBaseline = Object.fromEntries(workflowTemplateKeys.map(key => [key, templates?.[key] || ""]));
    for (const field of $("workflow-templates-form").querySelectorAll("[data-template-key]")) {
      field.value = workflowTemplateBaseline[field.dataset.templateKey];
    }
    setTemplateEditing(false);
  }

  function setWorkflowTemplateTab(key, focus = false) {
    if (!workflowTemplateKeys.includes(key)) return;
    activeWorkflowTemplateKey = key;
    for (const tab of $("workflow-template-tabs").querySelectorAll("[data-template-tab]")) {
      const active = tab.dataset.templateTab === key;
      tab.setAttribute("aria-selected", String(active));
      tab.tabIndex = active ? 0 : -1;
      if (active && focus) tab.focus();
    }
    for (const field of $("workflow-templates-form").querySelectorAll("[data-template-key]")) field.parentElement.hidden = field.dataset.templateKey !== key;
    if (!templateEditing) renderTemplateView(key, workflowTemplateBaseline[key]);
  }
  $("workflow-template-tabs").addEventListener("click", event => {
    const tab = event.target.closest("[data-template-tab]");
    if (tab) setWorkflowTemplateTab(tab.dataset.templateTab);
  });
  $("workflow-template-tabs").addEventListener("keydown", event => {
    const tabs = [...$("workflow-template-tabs").querySelectorAll("[data-template-tab]")];
    const index = tabs.indexOf(event.target.closest("[data-template-tab]"));
    if (index < 0) return;
    const next = event.key === "ArrowDown" ? (index + 1) % tabs.length : event.key === "ArrowUp" ? (index + tabs.length - 1) % tabs.length : event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : -1;
    if (next >= 0) { event.preventDefault(); setWorkflowTemplateTab(tabs[next].dataset.templateTab, true); }
  });
  $("workflow-templates-form").querySelectorAll("[data-template-variable]").forEach(button => {
    button.onclick = () => {
      if (!templateEditing || workflowTemplateSaving) return;
      const field = $("workflow-templates-form").querySelector(`[data-template-key="${activeWorkflowTemplateKey}"]`);
      field.focus();
      const start = field.selectionStart ?? field.value.length;
      const end = field.selectionEnd ?? start;
      field.setRangeText(button.dataset.templateVariable, start, end, "end");
      pendingTemplates[activeWorkflowTemplateKey] = field.value;
    };
  });
  $("workflow-templates-form").querySelectorAll("[data-template-key]").forEach(field => {
    field.addEventListener("input", () => { if (pendingTemplates) pendingTemplates[field.dataset.templateKey] = field.value; });
  });

  function closeTemplateEditor() {
    if (templateEditorDialog.open) templateEditorDialog.close();
    editor.clear();
    templateEditorHost.hidden = templateEditorWasHidden;
    templateEditorHome.after(templateEditorHost);
    activeTemplateKey = "";
    $("template-editor-save").disabled = false;
    workflowTemplateSaving = false;
  }

  async function openTemplateEditor(key) {
    if (!workflowTemplateKeys.includes(key) || templateEditorDialog.open) return;
    activeTemplateKey = key;
    templateEditorWasHidden = templateEditorHost.hidden;
    $("template-editor-title").textContent = `编辑${({title: "标题", bilingual: "双语", script: "讲稿", notes: "笔记"})[key]}模板`;
    message("template-editor-status", "正在打开语雀编辑器…");
    templateEditorDialog.showModal();
    templateEditorHost.hidden = false;
    $("template-editor-mount").append(templateEditorHost);
    editor.clear();
    editor.lock(false);
    const value = (pendingTemplates || workflowTemplateBaseline)[key];
    editor.set({id: `template:${key}`, body: value, lake: "", editor_html: renderPromptMarkdown(value)});
    const deadline = Date.now() + 40000;
    while (!editor.canRead() && Date.now() < deadline && activeTemplateKey === key) {
      await new Promise(resolve => setTimeout(resolve, 150));
    }
    if (activeTemplateKey === key) {
      message("template-editor-status", editor.canRead() ? "" : "编辑器启动较慢，可稍后保存或重新打开。 ");
    }
  }

  // Template values are edited directly in the active textarea.
  $("template-editor-cancel").onclick = closeTemplateEditor;
  templateEditorDialog.oncancel = event => { event.preventDefault(); closeTemplateEditor(); };
  $("template-editor-save").onclick = async () => {
    if (!activeTemplateKey || workflowTemplateSaving) return;
    workflowTemplateSaving = true;
    $("template-editor-save").disabled = true;
    message("template-editor-status", "正在读取…");
    try {
      if (!editor.canRead()) throw new Error("语雀编辑器尚未载入完成，请稍后再保存。");
      const snapshot = await editor.read();
      // 暂存到修改态，由页面底部「保存」统一提交。
      if (pendingTemplates) {
        pendingTemplates[activeTemplateKey] = snapshot.body;
        renderTemplateView(activeTemplateKey, snapshot.body);
        message("workflow-templates-message", "模板已更新，点击页面底部「保存」生效。");
      }
      closeTemplateEditor();
    } catch (error) {
      message("template-editor-status", error.message);
      workflowTemplateSaving = false;
      $("template-editor-save").disabled = false;
    }
  };

  $("workflow-templates-edit").onclick = () => {
    message("workflow-templates-message");
    setTemplateEditing(true);
    $("workflow-templates-form").querySelector(`[data-template-key="${activeWorkflowTemplateKey}"]`).focus();
  };
  $("workflow-templates-save").onclick = async () => {
    if (!templateEditing || workflowTemplateSaving) return;
    const templates = {...pendingTemplates};
    const group = dictionaryGroupName;
    workflowTemplateSaving = true;
    $("workflow-templates-save").disabled = true;
    message("workflow-templates-message", "正在保存…");
    try {
      const result = await api("/api/workflow-templates", json("PUT", {group, templates, previous: workflowTemplateBaseline}));
      fillWorkflowTemplates(result.templates);
      message("workflow-templates-message", "模板已保存。");
    } catch (error) {
      message("workflow-templates-message", error.message);
    } finally {
      workflowTemplateSaving = false;
      $("workflow-templates-save").disabled = !templateEditing;
    }
  };

  function groupEditorOpen() { return !groupEditorPage.hidden; }

  function closeGroupEditor() {
    groupEditorPage.hidden = true;
    dictionaryListPage.hidden = false;
    const selectedGroup = taskGroups.find(group => group.name === dictionaryGroupName) || taskGroups[0] || null;
    if (selectedGroup) dictionaryGroupName = selectedGroup.name;
    manageGroup = selectedGroup;
    renderDictionaryGroupTabs();
    applyDictionaryGroup();
    renderManageLists(selectedGroup);
  }

  function refreshGroupRow(group) {
    const live = groupRows.querySelector(`tr[data-group-id="${group.id}"]`);
    if (live) live.replaceWith(taskGroupRow(group));
  }

  const conflictNoticeTimers = new Map();
  function showConflictNotice(id, text) {
    clearTimeout(conflictNoticeTimers.get(id));
    message(id, text);
    const timer = setTimeout(() => {
      if (conflictNoticeTimers.get(id) !== timer) return;
      conflictNoticeTimers.delete(id);
      if ($(id).textContent === text) message(id);
    }, 3000);
    conflictNoticeTimers.set(id, timer);
  }

  // 替换规则的替换前文本不允许包含本组专有名词。
  function ruleWordConflicts(words, rules) {
    const conflicts = [];
    for (const before of Object.keys(rules)) {
      const word = words.find(item => item && before.includes(item));
      if (word) conflicts.push({before, word});
    }
    return conflicts;
  }
  const conflictText = ({before, word}) => `替换规则「${before}」的替换前文本包含专有名词「${word}」，请修改后再保存。`;

  function groupDictionaryAddRow(kind) {
    const item = node("li", "audit-row review-dictionary-add");
    const add = node("button", "review-add-trigger", "+");
    add.type = "button";
    add.title = kind === "word" ? "添加专有名词到当前分组" : "添加替换规则到当前分组";
    add.setAttribute("aria-label", add.title);
    item.append(add);
    add.onclick = () => {
      const fields = kind === "word"
        ? [Object.assign(document.createElement("input"), {type: "text", placeholder: "专有名词", maxLength: 100})]
        : [
          Object.assign(document.createElement("input"), {type: "text", placeholder: "替换前文本", maxLength: 200}),
          Object.assign(document.createElement("input"), {type: "text", placeholder: "替换后文本", maxLength: 200}),
        ];
      const save = node("button", "review-add-save", "保存");
      const cancel = node("button", "review-add-cancel", "取消");
      save.type = cancel.type = "button";
      item.replaceChildren(...fields, save, cancel);
      fields[0].focus();
      cancel.onclick = () => item.replaceChildren(add);
      save.onclick = async () => {
        const values = fields.map(field => field.value.trim());
        if (!values[0]) { fields[0].focus(); return; }
        const groupId = current?.group_id;
        if (!groupId) { message("document-message", "请先为文档选择分组。"); return; }
        save.disabled = cancel.disabled = true;
        try {
          await ensureTaskGroups();
          const data = await api("/api/dictionary");
          const group = data.task_groups.find(candidate => candidate.id === groupId);
          if (!group) throw new Error("当前分组不存在，请刷新后重试。");
          const contents = {
            words: [...(data.groups[group.name]?.words || [])],
            rules: {...(data.groups[group.name]?.rules || {})},
            word_pairs: groupWordPairs(data.groups[group.name]),
          };
          if (kind === "word") {
            if (!contents.words.includes(values[0])) contents.words.push(values[0]);
            if (!contents.word_pairs.some(pair => pair.zh === values[0] || pair.en === values[0])) {
              contents.word_pairs.push({zh: values[0], en: ""});
            }
            if (contents.word_pairs.length > 300) throw new Error("每组最多添加 300 个专有名词。");
          } else {
            const conflict = ruleWordConflicts(contents.words, {[values[0]]: values[1]})[0];
            if (conflict) throw new Error(conflictText(conflict));
            contents.rules[values[0]] = values[1];
          }
          const result = await api("/api/dictionary", json("PUT", {
            group_id: group.id,
            groups: {[group.name]: contents},
            previous: data.groups[group.name],
          }));
          taskGroups = data.task_groups;
          allGroupsData[group.name] = result.groups[group.name];
          savedGroups[group.name] = result.groups[group.name];
          const row = groupRows.querySelector(`tr[data-group-id="${group.id}"]`);
          if (row) refreshGroupRow(group);
          message("document-message", kind === "word" ? "专有名词已保存到当前分组。" : "替换规则已保存到当前分组。");
          if (kind === "word") fields[0].value = "";
          else fields.forEach(field => { field.value = ""; });
          item.replaceChildren(add);
        } catch (error) {
          message("document-message", error.message);
          save.disabled = cancel.disabled = false;
        }
      };
    };
    return item;
  }

  function markRuleConflicts(conflicts) {
    const bad = new Map(conflicts.map(item => [item.before, item.word]));
    for (const item of manageRulesList.querySelectorAll(".replacement-rule-item")) {
      const input = item.querySelector('input[data-role="before"]');
      const word = bad.get(input.value.trim());
      item.classList.toggle("rule-conflict", Boolean(word));
      input.title = input.value;
    }
  }

  // 新建分组时收集页面内词条与规则；存在冲突则高亮并阻止提交。
  function collectNewGroupEntries() {
    const words = collectSpecializedWords(manageWordsList);
    const word_pairs = collectWordPairs(manageWordsList);
    const rules = collectReplacementRules(manageRulesList);
    const conflicts = ruleWordConflicts(words, rules);
    if (conflicts.length) {
      markRuleConflicts(conflicts);
      showConflictNotice("history-group-error", conflictText(conflicts[0]));
      return null;
    }
    return {words, word_pairs, rules};
  }

  function saveRow(row, words, rules, wordPairs) {
    const group = taskGroups.find(item => item.id === row.dataset.groupId);
    const {name, id} = group;
    const contents = {
      words: words ?? [...allGroupsData[name].words],
      rules: rules ?? {...allGroupsData[name].rules},
    };
    if (wordPairs !== undefined || Array.isArray(allGroupsData[name].word_pairs)) {
      contents.word_pairs = wordPairs ?? groupWordPairs(allGroupsData[name]);
    }
    const conflicts = ruleWordConflicts(contents.words, contents.rules);
    if (conflicts.length) {
      markRuleConflicts(conflicts);
      showConflictNotice("dictionary-message", "保存失败：" + conflictText(conflicts[0]));
      if (groupEditorOpen()) showConflictNotice("history-group-error", conflictText(conflicts[0]));
      groupWrite = groupWrite.then(() => false);
      return false;
    }
    markRuleConflicts([]);
    allGroupsData[name] = contents;
    // 表格行是只读预览，保存后统一重绘。
    requestAnimationFrame(() => refreshGroupRow(group));
    groupWrite = groupWrite.then(async () => {
      try {
        const result = await api("/api/dictionary", json("PUT", {
          group_id: id, groups: {[name]: contents}, previous: savedGroups[name],
        }));
        savedGroups[name] = result.groups[name];
        message("dictionary-message");
        return true;
      } catch (error) {
        message("dictionary-message", "保存失败：" + error.message);
        return false;
      }
    });
  }

  const groupRows = $("group-rows");

  function taskGroupRow(group) {
    const row = node("tr");
    row.dataset.groupId = group.id;
    const {words, rules} = allGroupsData[group.name];
    const title = node("th");

    // 名称与描述为纯文本，悬浮显示完整文本；名称右侧「管理」按钮打开分组管理页面。
    const nameText = node("div", "group-field-text", group.name);
    nameText.title = group.name;
    const nameEntry = node("div", "group-field");
    nameEntry.append(nameText);
    const manageButton = node("button", "text-button group-manage", "管理");
    manageButton.type = "button";
    manageButton.title = "管理分组";
    manageButton.setAttribute("aria-label", "管理分组 · " + group.name);
    manageButton.onclick = () => openGroupEditor(group);
    const descText = node("div", "group-field-text", group.note || "选填描述");
    if (group.note) descText.title = group.note;
    const descEntry = node("div", "group-field");
    descEntry.append(descText);

    // 分组列：名称在上加粗，描述在下。
    const label = node("div", "group-name-wrap");
    label.append(nameEntry, manageButton);
    const description = node("div", "group-description");
    description.append(descEntry);
    const groupCell = node("div", "group-cell");
    groupCell.append(label, description);
    title.append(groupCell);
    title.scope = "row";
    const config = node("td", "group-config");
    row.append(title, config);

    function button(label, run, hint = label) {
      const control = node("button", "text-button", label);
      control.type = "button";
      control.title = hint;
      control.setAttribute("aria-label", hint + " · " + group.name);
      control.onclick = run;
      return control;
    }
    function addButton(label, run, hint) {
      const control = button(label, run, hint);
      control.classList.add("list-add");
      return control;
    }
    // 配置列：上方专有名词、下方替换规则，全部完整显示；编辑在管理页面进行。
    const wordsBlock = node("div", "config-block");
    wordsBlock.append(node("div", "config-label", "专有名词"));
    const wordList = node("div", "config-words");
    if (words.length) {
      for (const word of words) wordList.append(node("span", "config-word", word));
    } else {
      wordList.append(node("span", "config-empty", "暂无专有名词"));
    }
    wordsBlock.append(wordList, addButton("＋ 添加", () => openGroupEditor(group, {addWord: true}), "添加名词"));
    config.append(wordsBlock);

    const rulesBlock = node("div", "config-block");
    rulesBlock.append(node("div", "config-label", "替换规则"));
    const ruleList = node("div", "config-rules");
    const entries = Object.entries(rules);
    if (entries.length) {
      for (const [before, after] of entries) {
        const line = node("div", "config-rule");
        const beforeText = node("span", "config-rule-before", before);
        beforeText.title = before;
        const afterText = node("span", "config-rule-after", after || "（删除）");
        afterText.title = after || "（删除）";
        line.append(beforeText,
          node("span", "replacement-rule-arrow", "→"),
          afterText);
        ruleList.append(line);
      }
    } else {
      ruleList.append(node("span", "config-empty", "暂无替换规则"));
    }
    rulesBlock.append(ruleList, addButton("＋ 添加", () => openGroupEditor(group, {addRule: true}), "添加规则"));
    config.append(rulesBlock);
    return row;
  }

  const compareExtractDialog = $("compare-extract-dialog");
  const compareExtractForm = $("compare-extract-form");
  const compareBeforeFile = $("compare-before-file");
  const compareAfterFile = $("compare-after-file");
  const compareSubmit = $("compare-extract-submit");
  const compareAdd = $("compare-extract-add");
  let compareExtractGroup = null;
  let compareSourceState = null;

  function lockCompareSources(locked) {
    const grid = document.querySelector(".compare-source-grid");
    if (locked) {
      if (compareSourceState) return;
      compareSourceState = {
        controls: [...grid.querySelectorAll("input, select, textarea")].map(control => [control, control.disabled]),
        dropzones: [...grid.querySelectorAll(".compare-dropzone")].map(dropzone => [dropzone, dropzone.getAttribute("tabindex")]),
      };
      for (const [control] of compareSourceState.controls) control.disabled = true;
      for (const [dropzone] of compareSourceState.dropzones) dropzone.tabIndex = -1;
      grid.setAttribute("aria-disabled", "true");
      grid.classList.add("is-analyzing");
      return;
    }
    if (!compareSourceState) return;
    for (const [control, disabled] of compareSourceState.controls) control.disabled = disabled;
    for (const [dropzone, tabindex] of compareSourceState.dropzones) {
      if (tabindex === null) dropzone.removeAttribute("tabindex");
      else dropzone.setAttribute("tabindex", tabindex);
    }
    compareSourceState = null;
    grid.removeAttribute("aria-disabled");
    grid.classList.remove("is-analyzing");
  }

  function compareMode(side) {
    return document.querySelector(`input[name="compare-${side}-mode"]:checked`)?.value;
  }

  function updateCompareMode(side) {
    const active = compareMode(side);
    for (const mode of ["upload", "select", "link"]) {
      $(`compare-${side}-${mode}-pane`).hidden = mode !== active;
    }
  }

  for (const side of ["before", "after"]) {
    for (const radio of document.querySelectorAll(`input[name="compare-${side}-mode"]`)) {
      radio.onchange = () => updateCompareMode(side);
    }
    const file = side === "before" ? compareBeforeFile : compareAfterFile;
    const dropzone = $(`compare-${side}-dropzone`);
    const fileName = $(`compare-${side}-file-name`);
    const updateFileName = () => { fileName.textContent = file.files[0]?.name || "也可以点击选择文件"; };
    file.onchange = updateFileName;
    for (const type of ["dragenter", "dragover"]) {
      dropzone.addEventListener(type, event => {
        if (compareSubmit.disabled) return;
        event.preventDefault();
        dropzone.classList.add("dragging");
      });
    }
    for (const type of ["dragleave", "dragend"]) {
      dropzone.addEventListener(type, () => dropzone.classList.remove("dragging"));
    }
    dropzone.addEventListener("drop", event => {
      if (compareSubmit.disabled) return;
      event.preventDefault();
      dropzone.classList.remove("dragging");
      if (!event.dataTransfer?.files.length) return;
      const transfer = new DataTransfer();
      for (const dropped of event.dataTransfer.files) transfer.items.add(dropped);
      file.files = transfer.files;
      updateFileName();
    });
  }

  function fillCompareDocuments(documents) {
    for (const side of ["before", "after"]) {
      const select = $(`compare-${side}-doc`);
      select.replaceChildren(new Option("请选择文档", ""), ...documents.map(doc =>
        new Option(`${doc.title} · ${doc.kind}`, doc.id)));
      select.disabled = documents.length === 0;
    }
  }

  async function openCompareExtraction(group) {
    compareExtractGroup = group;
    compareExtractForm.reset();
    for (const side of ["before", "after"]) updateCompareMode(side);
    $("compare-before-file-name").textContent = "也可以点击选择文件";
    $("compare-after-file-name").textContent = "也可以点击选择文件";
    $("compare-extract-results").hidden = true;
    $("compare-extract-transcript").hidden = true;
    $("compare-extract-candidates").replaceChildren();
    compareSubmit.hidden = compareAdd.hidden = false;
    compareSubmit.textContent = "分析差异";
    compareSubmit.disabled = compareAdd.disabled = false;
    $("compare-extract-close").disabled = false;
    message("compare-extract-progress", "正在读取文档库…");
    message("compare-extract-error");
    fillCompareDocuments([]);
    compareExtractDialog.showModal();
    try {
      const {documents} = await api("/api/documents");
      if (!compareExtractDialog.open) return;
      fillCompareDocuments(documents);
      message("compare-extract-progress");
      if (!documents.length) message("compare-extract-progress", "文档库暂无已保存文档；也可以上传文件或填写链接。");
    } catch (error) {
      if (compareExtractDialog.open) message("compare-extract-error", "文档库读取失败：" + error.message);
    }
  }

  $("compare-extract-close").onclick = () => compareExtractDialog.close();
  compareExtractDialog.oncancel = event => {
    if ($("compare-extract-close").disabled) event.preventDefault();
  };
  compareExtractDialog.onclose = () => {
    compareExtractForm.reset();
    compareExtractGroup = null;
    $("compare-extract-results").hidden = true;
    $("compare-extract-transcript").hidden = true;
    message("compare-extract-progress");
    message("compare-extract-error");
  };

  compareExtractForm.onsubmit = async event => {
    event.preventDefault();
    if (!compareExtractGroup || compareSubmit.disabled) return;
    const beforeMode = compareMode("before");
    const afterMode = compareMode("after");
    const sources = [
      {side: "before", mode: beforeMode, file: compareBeforeFile, select: $("compare-before-doc"), url: $("compare-before-url")},
      {side: "after", mode: afterMode, file: compareAfterFile, select: $("compare-after-doc"), url: $("compare-after-url")},
    ];
    for (const source of sources) {
      if (source.mode === "upload" && !source.file.files.length) {
        source.file.focus();
        return message("compare-extract-error", `请上传${source.side === "before" ? "纠错前" : "纠错后"}内容。`);
      }
      if (source.mode === "select" && !source.select.value) {
        source.select.focus();
        return message("compare-extract-error", `请选择${source.side === "before" ? "纠错前" : "纠错后"}文档。`);
      }
      if (source.mode === "link" && !source.url.value.trim()) {
        source.url.focus();
        return message("compare-extract-error", `请填写${source.side === "before" ? "纠错前" : "纠错后"}链接。`);
      }
      if (source.mode === "link" && !source.url.checkValidity()) {
        source.url.focus();
        return message("compare-extract-error", "请输入有效的 HTTP(S) 链接。");
      }
    }
    const body = new FormData();
    body.set("group_id", compareExtractGroup.id);
    for (const source of sources) {
      body.set(`${source.side}_mode`, source.mode);
      if (source.mode === "upload") body.set(`${source.side}_file`, source.file.files[0]);
      if (source.mode === "select") body.set(`${source.side}_id`, source.select.value);
      if (source.mode === "link") body.set(`${source.side}_url`, source.url.value.trim());
    }

    compareSubmit.disabled = $("compare-extract-close").disabled = true;
    lockCompareSources(true);
    compareAdd.disabled = true;
    compareSubmit.textContent = "正在分析…";
    $("compare-extract-results").hidden = true;
    compareAdd.hidden = true;
    message("compare-extract-error");
    message("compare-extract-progress", "正在读取内容并比较纠错稿…");
    try {
      const result = await api("/api/dictionary/compare-extract", {method: "POST", body});
      const candidates = $("compare-extract-candidates");
      candidates.replaceChildren(...result.rules.map(rule => {
        const item = node("li", "compare-extract-candidate");
        const checkbox = node("input");
        checkbox.type = "checkbox";
        checkbox.checked = true;
        checkbox.dataset.before = rule.before;
        checkbox.dataset.after = rule.after;
        const pair = node("span", "compare-extract-pair");
        pair.append(node("span", "", rule.before), node("span", "replacement-rule-arrow", "→"), node("span", "", rule.after));
        item.append(checkbox, pair);
        return item;
      }));
      $("compare-extract-results").hidden = false;
      $("compare-extract-summary").textContent = result.rules.length
        ? `找到 ${result.rules.length} 条候选，请检查原词和替换词后选择要加入「${result.group}」的规则。`
        : "没有找到可直接对应的词语差异。可检查两段内容是否完整，或手动添加规则。";
      $("compare-extract-transcript").hidden = !result.transcribed_before;
      $("compare-extract-before-preview").textContent = result.before_text;
      compareSubmit.textContent = "重新分析";
      compareAdd.hidden = !result.rules.length;
      compareAdd.textContent = `添加选中规则（${result.rules.length}）`;
      message("compare-extract-progress");
    } catch (error) {
      message("compare-extract-error", error.message);
    } finally {
      lockCompareSources(false);
      compareSubmit.disabled = false;
      compareAdd.disabled = false;
      if (compareSubmit.textContent === "正在分析…") compareSubmit.textContent = "重新分析";
      $("compare-extract-close").disabled = false;
    }
  };

  compareAdd.onclick = async () => {
    const selected = [...$("compare-extract-candidates").querySelectorAll("input:checked")];
    if (!selected.length || !compareExtractGroup) return;
    const row = groupRows.querySelector(`tr[data-group-id="${compareExtractGroup.id}"]`);
    if (!row) return message("compare-extract-error", "分组已更新，请重新打开对照提取。");
    const group = taskGroups.find(item => item.id === compareExtractGroup.id);
    if (!group) return message("compare-extract-error", "分组已更新，请重新打开对照提取。");
    let attempted = false;
    compareAdd.disabled = $("compare-extract-close").disabled = true;
    message("compare-extract-error");
    try {
      if (!await groupWrite) throw new Error("词表保存失败，请修正后重试。");
      const {words, rules: existing} = allGroupsData[group.name];
      const chosenBefore = new Set();
      const additions = selected.filter(input => {
        const before = input.dataset.before;
        if (Object.prototype.hasOwnProperty.call(existing, before) || chosenBefore.has(before)) return false;
        chosenBefore.add(before);
        return true;
      });
      if (!additions.length) throw new Error("选中的规则已存在，请检查配置列的替换规则。");
      const conflicts = ruleWordConflicts(words, Object.fromEntries(additions.map(input => [
        input.dataset.before,
        input.dataset.after,
      ])));
      if (conflicts.length) throw new Error(conflictText(conflicts[0]));
      const rules = {...existing};
      for (const input of additions) rules[input.dataset.before] = input.dataset.after;
      attempted = true;
      if (saveRow(row, words, rules) === false) {
        throw new Error($("dictionary-message").textContent || "替换规则未通过保存校验。");
      }
      if (!await groupWrite) {
        throw new Error($("dictionary-message").textContent || "保存替换规则失败，请检查后重试。");
      }
      // 管理页面打开时同步其规则列表。
      if (groupEditorOpen() && manageGroup?.id === compareExtractGroup.id) renderManageLists(manageGroup);
      message("dictionary-message", `已向「${compareExtractGroup.name}」添加 ${additions.length} 条替换规则。`);
      compareExtractDialog.close();
    } catch (error) {
      if (attempted) {
        allGroupsData[group.name] = savedGroups[group.name];
        refreshGroupRow(group);
      }
      message("compare-extract-error", error.message);
      compareAdd.disabled = false;
      $("compare-extract-close").disabled = false;
    }
  };

  let lastGroupWriteOk = false, lastGroupWriteError = "";
  function changeTaskGroup(action, fields) {
    const generation = navigation;
    const previous = taskGroups;
    $("group-create").disabled = $("dictionary-form").inert = $("history-group-form").inert = true;
    groupWrite = groupWrite.then(async saved => {
      try {
        if (!saved) throw new Error("分组内容未保存，请先修正或刷新页面。");
        const result = await api("/api/task-groups", json("POST", {action, previous, ...fields}));
        lastGroupWriteOk = true;
        lastGroupWriteError = "";
        if (generation === navigation) {
          const beforeIds = previous.map(group => group.id);
          fillDictionary(result);
          // 新建分组后默认选中它。
          if (action === "create") {
            const added = taskGroups.find(group => !beforeIds.includes(group.id));
            if (added) {
              dictionaryGroupName = added.name;
              window.setSharedGroupId(added.id);
              manageGroup = added;
              renderDictionaryGroupTabs();
              applyDictionaryGroup();
              renderManageLists(added);
              if ($("config-tab").getAttribute("aria-selected") === "true") renderGroupConfig();
            }
          }
          closeGroupEditor();
          message("dictionary-message");
        }
      } catch (error) {
        lastGroupWriteOk = false;
        lastGroupWriteError = error.message;
        message(groupEditorOpen() ? "history-group-error" : "dictionary-message", error.message);
      } finally {
        $("group-create").disabled = $("dictionary-form").inert = $("history-group-form").inert = false;
      }
      return saved;
    });
  }

  // 分组管理页面：编辑分组名称/描述、删除分组，并增删改专有名词与替换规则（词条编辑后自动保存）。
  let manageGroup = null;
  const manageWordsList = $("manage-words-list");
  const manageRulesList = $("manage-rules-list");

  function managePersist() {
    // 新建分组时尚未入库，词条只留在页面内，随创建请求保存。
    if (manageGroup) {
      const live = groupRows.querySelector(`tr[data-group-id="${manageGroup.id}"]`);
      if (live && saveRow(live, collectSpecializedWords(manageWordsList), collectReplacementRules(manageRulesList),
        collectWordPairs(manageWordsList)) !== false) {
        refreshGroupRow(manageGroup);
      }
    }
    updateManageMeta();
    scheduleManageWordLayout();
    scheduleManageRuleLayout();
  }
  function enableManageReordering(container) {
    let moving = null;
    let target = null;
    const clearTarget = () => {
      container.querySelectorAll("[data-reorder-drop]").forEach(item => item.removeAttribute("data-reorder-drop"));
      target = null;
    };
    container.addEventListener("dragstart", event => {
      const grip = event.target.closest(".entry-reorder-grip");
      const item = grip?.closest(".dictionary-entry");
      if (!item || !container.contains(item)) return;
      moving = item;
      item.classList.add("reordering");
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("text/plain", "entry");
      event.dataTransfer.setDragImage(item, 16, 16);
    });
    container.addEventListener("dragover", event => {
      if (!moving) return;
      event.preventDefault();
      clearTarget();
      const item = event.target.closest(".dictionary-entry");
      if (!item || item === moving || !container.contains(item)) return;
      target = item;
      const rect = item.getBoundingClientRect();
      const middleY = rect.top + rect.height / 2;
      const after = event.clientY > middleY;
      item.dataset.reorderDrop = after ? "after" : "before";
      event.dataTransfer.dropEffect = "move";
    });
    container.addEventListener("drop", event => {
      if (!moving) return;
      event.preventDefault();
      const parent = target?.parentElement || moving.parentElement;
      const anchor = target
        ? target.dataset.reorderDrop === "after" ? target.nextSibling : target
        : parent.lastElementChild?.classList.contains("list-add") ? parent.lastElementChild : null;
      if (anchor !== moving) parent.insertBefore(moving, anchor);
      clearTarget();
      managePersist();
    });
    container.addEventListener("dragend", () => {
      moving?.classList.remove("reordering");
      moving = null;
      clearTarget();
    });
    container.addEventListener("keydown", event => {
      const grip = event.target.closest(".entry-reorder-grip");
      if (!grip || !["ArrowUp", "ArrowDown"].includes(event.key)) return;
      const item = grip.closest(".dictionary-entry");
      if (!item || !container.contains(item)) return;
      const items = ["manage-rules-list", "manage-words-list"].includes(container.id)
        ? [...container.querySelectorAll(".manage-rule-table-body > .dictionary-entry, .manage-word-table-body > .dictionary-entry")]
        : [...item.parentElement.querySelectorAll(":scope > .dictionary-entry")];
      const index = items.indexOf(item);
      const next = items[index + (event.key === "ArrowUp" ? -1 : 1)];
      if (!next) return;
      event.preventDefault();
      if (event.key === "ArrowUp") next.parentElement.insertBefore(item, next);
      else next.parentElement.insertBefore(item, next.nextSibling);
      managePersist();
      grip.focus();
    });
  }
  enableManageReordering(manageWordsList);
  enableManageReordering(manageRulesList);
  function updateManageMeta() {
    const words = manageWordsList.querySelectorAll(".specialized-word-item").length;
    const rules = manageRulesList.querySelectorAll(".replacement-rule-item").length;
    $("groups-tab-count").textContent = words ? String(words) : "";
    $("rules-tab-count").textContent = rules ? String(rules) : "";
  }
  function manageAddButton(hint, run) {
    const control = node("button", "text-button list-add", "＋ 添加");
    control.type = "button";
    control.title = hint;
    control.onclick = run;
    return control;
  }
  function createManageWordTable(entries) {
    const table = node("div", "manage-word-table");
    table.setAttribute("role", "table");
    const head = node("div", "manage-word-table-head");
    head.setAttribute("role", "row");
    for (const label of ["中文", "英文", "解释"]) {
      const cell = node("span", "", label);
      cell.setAttribute("role", "columnheader");
      head.append(cell);
    }
    const body = node("div", "manage-word-table-body");
    body.setAttribute("role", "rowgroup");
    for (const word of entries) body.append(createWordItem(word, managePersist, {tableRow: true}));
    table.append(head, body);
    return table;
  }
  let renderedManageWordColumns = 0;
  let pendingManageWordLayout = false;
  function manageWordColumnCount() {
    return Math.max(1, Math.floor((manageWordsList.clientWidth + 12) / 572));
  }
  function manageWordTableCount(entryCount) {
    return Math.min(manageWordColumnCount(), Math.max(1, Math.floor(entryCount / 10)));
  }
  function renderManageWordTables(entries) {
    const tableCount = manageWordTableCount(entries.length);
    const addButton = manageWordsList.querySelector(":scope > .list-add");
    if (manageWordsList.querySelector("input:not([readonly]), textarea:not([readonly])")) {
      pendingManageWordLayout = true;
      return;
    }
    const tables = [];
    const baseCount = Math.floor(entries.length / tableCount);
    const extraRows = entries.length % tableCount;
    let start = 0;
    for (let column = 0; column < tableCount; column += 1) {
      const end = start + baseCount + (column < extraRows ? 1 : 0);
      tables.push(createManageWordTable(entries.slice(start, end)));
      start = end;
    }
    manageWordsList.replaceChildren(...tables);
    if (addButton) manageWordsList.append(addButton);
    renderedManageWordColumns = tableCount;
    pendingManageWordLayout = false;
  }
  function createManageRuleTable(entries) {
    const table = node("div", "manage-rule-table");
    table.setAttribute("role", "table");
    const head = node("div", "manage-rule-table-head");
    head.setAttribute("role", "row");
    for (const label of ["替换前", "", "替换后"]) {
      const cell = node("span", "", label);
      cell.setAttribute("role", "columnheader");
      head.append(cell);
    }
    const body = node("div", "manage-rule-table-body");
    body.setAttribute("role", "rowgroup");
    for (const [before, after] of entries) {
      body.append(createRuleItem(before, after, managePersist, {tableRow: true}));
    }
    table.append(head, body);
    return table;
  }
  let renderedManageRuleColumns = 0;
  let pendingManageRuleLayout = false;
  function manageRuleColumnCount() {
    return Math.max(1, Math.floor((manageRulesList.clientWidth + 12) / 472));
  }
  function manageRuleTableCount(entryCount) {
    return Math.min(manageRuleColumnCount(), Math.max(1, Math.floor(entryCount / 10)));
  }
  function renderManageRuleTables(entries) {
    const tableCount = manageRuleTableCount(entries.length);
    const addButton = manageRulesList.querySelector(":scope > .list-add");
    if (manageRulesList.querySelector("input:not([readonly]), textarea:not([readonly])")) {
      pendingManageRuleLayout = true;
      return;
    }
    const tables = [];
    const baseCount = Math.floor(entries.length / tableCount);
    const extraRows = entries.length % tableCount;
    let start = 0;
    for (let column = 0; column < tableCount; column += 1) {
      const end = start + baseCount + (column < extraRows ? 1 : 0);
      tables.push(createManageRuleTable(entries.slice(start, end)));
      start = end;
    }
    manageRulesList.replaceChildren(...tables);
    if (addButton) manageRulesList.append(addButton);
    renderedManageRuleColumns = tableCount;
    pendingManageRuleLayout = false;
  }
  function renderManageLists(group) {
    const groupData = group ? allGroupsData[group.name] : {words: [], rules: {}};
    const {rules} = groupData;
    const pairs = groupWordPairs(groupData);
    renderedManageWordColumns = 0;
    manageWordsList.replaceChildren();
    renderManageWordTables(pairs);
    manageWordsList.append(manageAddButton("添加名词", () => {
      addSpecializedWord(manageWordsList, {zh: "", en: ""}, managePersist);
      updateManageMeta();
    }));
    const ruleEntries = Object.entries(rules);
    renderedManageRuleColumns = 0;
    manageRulesList.replaceChildren();
    renderManageRuleTables(ruleEntries);
    manageRulesList.append(manageAddButton("添加规则", () => {
      addReplacementRule(manageRulesList, managePersist);
      updateManageMeta();
    }));
    updateManageMeta();
  }
  function containmentComponents(entries, valuesFor) {
    const parents = entries.map((_, index) => index);
    const find = index => parents[index] === index ? index : (parents[index] = find(parents[index]));
    const join = (left, right) => { parents[find(left)] = find(right); };
    const values = entries.map(entry => valuesFor(entry).map(value => value.trim().toLocaleLowerCase()).filter(Boolean));
    for (let left = 0; left < entries.length; left += 1) {
      for (let right = left + 1; right < entries.length; right += 1) {
        if (values[left].some(a => values[right].some(b => a.includes(b) || b.includes(a)))) join(left, right);
      }
    }
    const groups = new Map();
    entries.forEach((entry, index) => {
      const root = find(index);
      if (!groups.has(root)) groups.set(root, []);
      groups.get(root).push(entry);
    });
    return [...groups.values()];
  }
  $("manage-words-organize").onclick = async () => {
    await groupWrite;
    const pairs = collectWordPairs(manageWordsList);
    const groups = containmentComponents(pairs, pair => [pair.zh, pair.en]);
    const sorted = groups.flatMap(group => group.sort((a, b) => `${a.zh} ${a.en}`.localeCompare(`${b.zh} ${b.en}`, "zh-Hans-CN")));
    renderManageWordTables(sorted);
    managePersist();
    await groupWrite;
  };
  $("manage-rules-organize").onclick = async () => {
    await groupWrite;
    const entries = Object.entries(collectReplacementRules(manageRulesList));
    const groups = containmentComponents(entries, entry => [entry[1]]);
    const sorted = groups.flatMap(group => group.sort((a, b) => a[1].localeCompare(b[1], "zh-Hans-CN") || a[0].localeCompare(b[0], "zh-Hans-CN")));
    renderManageRuleTables(sorted);
    managePersist();
    await groupWrite;
  };
  const scheduleManageWordLayout = () => {
    const groupData = manageGroup ? allGroupsData[manageGroup.name] : null;
    if (groupData) {
      const pairs = groupWordPairs(groupData);
      if (manageWordTableCount(pairs.length) !== renderedManageWordColumns) renderManageWordTables(pairs);
    }
  };
  const manageWordResizeObserver = new ResizeObserver(scheduleManageWordLayout);
  manageWordResizeObserver.observe(manageWordsList);
  manageWordsList.addEventListener("focusout", () => {
    if (!pendingManageWordLayout) return;
    requestAnimationFrame(() => {
      if (!manageWordsList.querySelector("input:not([readonly]), textarea:not([readonly])")) scheduleManageWordLayout();
    });
  });
  const scheduleManageRuleLayout = () => {
    const groupData = manageGroup ? allGroupsData[manageGroup.name] : null;
    if (groupData) {
      const entries = Object.entries(groupData.rules);
      if (manageRuleTableCount(entries.length) !== renderedManageRuleColumns) renderManageRuleTables(entries);
    }
  };
  const manageRuleResizeObserver = new ResizeObserver(scheduleManageRuleLayout);
  manageRuleResizeObserver.observe(manageRulesList);
  manageRulesList.addEventListener("focusout", () => {
    if (!pendingManageRuleLayout) return;
    requestAnimationFrame(() => {
      if (!manageRulesList.querySelector("input:not([readonly]), textarea:not([readonly])")) scheduleManageRuleLayout();
    });
  });
  const groupTransferDialog = $("group-transfer-dialog");
  const groupTransferInput = $("group-transfer-input");
  let groupTransferKind = "words";

  async function exportManagedEntries(kind) {
    let lines;
    if (kind === "words") {
      const seen = new Set();
      lines = collectWordPairs(manageWordsList).filter(pair => {
        const key = `${pair.zh}\u0000${pair.en}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      }).map(pair => pair.en || pair.explanation
        ? `${pair.zh}\t${pair.en}\t${pair.explanation}`
        : pair.zh);
    } else {
      const rules = new Map();
      for (const item of manageRulesList.querySelectorAll(".replacement-rule-item")) {
        const before = item.querySelector('input[data-role="before"]').value.trim();
        const after = item.querySelector('input[data-role="after"]').value.trim();
        if (before && after) rules.set(before, after);
      }
      lines = [...rules].map(([before, after]) => `${before}\t${after}`);
    }
    if (!lines.length) return showCopyToast("没有可导出的内容");
    const copied = await copyText(lines.join("\n"));
    showCopyToast(copied ? `已复制 ${lines.length} 条内容` : "复制失败，请检查剪贴板权限");
  }

  function openGroupImport(kind) {
    groupTransferKind = kind;
    const words = kind === "words";
    $("group-transfer-title").textContent = words ? "导入专有名词" : "导入替换规则";
    $("group-transfer-help").textContent = words
      ? "每行一条专有名词；可用“中文<TAB>英文<TAB>解释”导入三项，旧的单列格式按中文导入。"
      : "每行一条替换规则，格式为“原词<TAB>替换词”；空行、格式错误和已存在的原词会跳过。";
    groupTransferInput.placeholder = words ? "中文\t英文\t解释，每行一条" : "原词\t替换词，每行一条";
    groupTransferInput.value = "";
    message("group-transfer-error");
    groupTransferDialog.showModal();
    groupTransferInput.focus();
  }

  $("manage-words-export").onclick = () => exportManagedEntries("words");
  $("manage-rules-export").onclick = () => exportManagedEntries("rules");
  $("manage-words-import").onclick = () => openGroupImport("words");
  $("manage-rules-import").onclick = () => openGroupImport("rules");
  $("group-transfer-cancel").onclick = () => groupTransferDialog.close();
  $("group-transfer-form").onsubmit = async event => {
    event.preventDefault();
    const isWords = groupTransferKind === "words";
    const existing = new Set(isWords
      ? collectWordPairs(manageWordsList).map(pair => `${pair.zh}\u0000${pair.en}`)
      : [...manageRulesList.querySelectorAll('.replacement-rule-item input[data-role="before"]')].map(input => input.value.trim()).filter(Boolean));
    const seen = new Set();
    const additions = [];
    let skipped = 0;
    for (const raw of groupTransferInput.value.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line) continue;
      if (isWords) {
        const fields = raw.split("\t").map(value => value.trim());
        if (fields.length !== 1 && fields.length !== 3) { skipped++; continue; }
        const pair = fields.length === 1
          ? {zh: fields[0], en: "", explanation: ""}
          : {zh: fields[0], en: fields[1], explanation: fields[2]};
        const key = `${pair.zh}\u0000${pair.en}`;
        if ((!pair.zh && !pair.en) || existing.has(key) || seen.has(key)) { skipped++; continue; }
        seen.add(key);
        additions.push(pair);
        continue;
      }
      const separator = line.indexOf("\t");
      if (separator < 1 || separator === line.length - 1 || line.indexOf("\t", separator + 1) !== -1) { skipped++; continue; }
      const before = line.slice(0, separator).trim();
      const after = line.slice(separator + 1).trim();
      if (!before || !after || existing.has(before) || seen.has(before)) { skipped++; continue; }
      seen.add(before);
      additions.push([before, after]);
    }
    if (!additions.length) {
      message("group-transfer-error", "没有可导入的新内容，请检查格式或确认内容尚未存在。");
      return;
    }
    for (const entry of additions) {
      if (isWords) {
        const body = manageWordsList.querySelector(":scope > .manage-word-table:last-of-type .manage-word-table-body");
        (body || manageWordsList).append(createWordItem(entry, managePersist, {tableRow: Boolean(body)}));
      } else {
        const body = manageRulesList.querySelector(":scope > .manage-rule-table:last-of-type .manage-rule-table-body");
        (body || manageRulesList).append(createRuleItem(entry[0], entry[1], managePersist, {tableRow: Boolean(body)}));
      }
    }
    managePersist();
    // 新建分组时尚未入库，导入内容留在页面内随创建保存，无需等待服务端写入。
    if (!manageGroup) {
      groupTransferDialog.close();
      showCopyToast(`导入完成：新增 ${additions.length} 条，跳过 ${skipped} 条重复或格式不符内容`);
      return;
    }
    $("group-transfer-submit").disabled = true;
    const groupName = manageGroup.name;
    const saved = await groupWrite;
    $("group-transfer-submit").disabled = false;
    if (!saved) {
      allGroupsData[groupName] = savedGroups[groupName];
      renderManageLists(manageGroup);
      refreshGroupRow(manageGroup);
      message("group-transfer-error", "保存失败，已撤销本次导入，请检查网络后重试。");
      return;
    }
    groupTransferDialog.close();
    showCopyToast(`导入完成：新增 ${additions.length} 条，跳过 ${skipped} 条重复或格式不符内容`);
  };

  function openGroupEditor(group, {addWord = false, addRule = false} = {}) {
    manageGroup = group;
    dictionaryListPage.hidden = true;
    groupEditorPage.hidden = false;
    $("history-group-title").textContent = group ? "管理分组" : "新建任务分组";
    $("history-group-name").value = group?.name || "";
    $("task-group-note").value = group?.note || "";
    $("history-delete-group").hidden = !group || taskGroups.length === 1;
    message("history-group-error");
    renderManageLists(group);
    $("history-group-form").onsubmit = event => {
      event.preventDefault();
      const fields = {
        id: group?.id, name: $("history-group-name").value.trim(), note: $("task-group-note").value.trim(),
      };
      // 新建分组时把弹窗内添加的词条与规则随创建请求一并保存。
      if (!group) {
        const entries = collectNewGroupEntries();
        if (!entries) return;
        Object.assign(fields, entries);
      }
      changeTaskGroup(group ? "edit" : "create", fields);
    };
    $("history-delete-group").onclick = () => openGroupDeleteDialog(group);
    if (group && addWord) addSpecializedWord(manageWordsList, "", managePersist);
    else if (group && addRule) addReplacementRule(manageRulesList, managePersist);
    else $("history-group-name").select();
  }

  // 新建页使用提取功能时，先按当前表单与词条创建分组，再打开对应提取弹窗。
  async function createGroupThen(open) {
    const name = $("history-group-name").value.trim();
    if (!name) {
      message("history-group-error", "请先填写分组名称，再使用提取功能。");
      $("history-group-name").focus();
      return;
    }
    const entries = collectNewGroupEntries();
    if (!entries) return;
    const count = taskGroups.length;
    changeTaskGroup("create", {name, note: $("task-group-note").value.trim(), ...entries});
    await groupWrite;
    if (taskGroups.length > count) open(taskGroups[taskGroups.length - 1]);
  }
  $("manage-extract").onclick = () => {
    if (manageGroup) openExtraction(manageGroup);
    else createGroupThen(openExtraction);
  };
  $("manage-compare").onclick = () => {
    if (manageGroup) openCompareExtraction(manageGroup);
    else createGroupThen(openCompareExtraction);
  };
  $("history-group-cancel").onclick = closeGroupEditor;
  $("dictionary-link").addEventListener("click", () => {
    if (location.hash === "#dictionary" && groupEditorOpen()) closeGroupEditor();
  });
  $("group-create").onclick = () => openGroupEditor(null);

  function collectSpecializedWords(row) {
    return [...new Set(collectWordPairs(row).flatMap(pair => [pair.zh, pair.en]).filter(Boolean))];
  }

  function collectWordPairs(row) {
    return [...row.querySelectorAll(".manage-word-table-body > .dictionary-entry, :scope > .dictionary-entry")].map(item => ({
      zh: item.querySelector(".specialized-word-item")?.value.trim() || "",
      en: item.querySelector(".specialized-word-english")?.value.trim() || "",
      explanation: item.querySelector(".specialized-word-explanation")?.value.trim() || "",
    })).filter(pair => pair.zh || pair.en);
  }

  function groupWordPairs(groupData) {
    if (Array.isArray(groupData?.word_pairs)) {
      const pairs = groupData.word_pairs.map(pair => ({
        zh: pair?.zh || "", en: pair?.en || "", explanation: pair?.explanation || "",
      })).filter(pair => pair.zh || pair.en);
      const covered = new Set(pairs.flatMap(pair => [pair.zh, pair.en]).filter(Boolean));
      for (const word of groupData.words || []) {
        if (word && !covered.has(word)) pairs.push({zh: word, en: "", explanation: ""});
      }
      return pairs;
    }
    return (groupData?.words || []).map(word => ({zh: word, en: "", explanation: ""}));
  }

  function groupWordCount(groupData) {
    return groupWordPairs(groupData).length;
  }

  // 传入 save 回调时为可编辑条目（管理页面内）；否则为只读预览，悬浮显示完整文本。
  function createWordItem(word = "", save, {sortable = true, tableRow = false} = {}) {
    const pair = typeof word === "string"
      ? {zh: word, en: "", explanation: ""}
      : {zh: word?.zh || "", en: word?.en || "", explanation: word?.explanation || ""};
    const item = node("div");
    const chinese = Object.assign(document.createElement("input"), {
      type: "text", className: "specialized-word-item", placeholder: "中文专有名词", value: pair.zh, maxLength: 100,
    });
    const english = Object.assign(document.createElement("input"), {
      type: "text", className: "specialized-word-english", placeholder: "英文名称", value: pair.en, maxLength: 100,
    });
    const explanation = Object.assign(document.createElement("textarea"), {
      className: "specialized-word-explanation", placeholder: "解释", value: pair.explanation || "", rows: 2,
    });
    chinese.dataset.wordColumn = "zh";
    english.dataset.wordColumn = "en";
    explanation.dataset.wordColumn = "explanation";
    const resizeExplanation = () => {
      explanation.style.height = "auto";
      explanation.style.height = `${explanation.scrollHeight}px`;
    };
    explanation.addEventListener("input", resizeExplanation);
    resizeExplanation();
    requestAnimationFrame(resizeExplanation);
    const fields = node("div", "word-fields");
    fields.append(chinese, english, explanation);
    if (tableRow) {
      item.setAttribute("role", "row");
      item.append(createEntryReorderGrip(), fields);
    } else if (save && sortable) item.append(createEntryReorderGrip(), fields);
    else item.append(fields);
    if (save) attachEntryActions(item, "专有名词", {
      save,
      hasContent: values => Boolean(values[0] || values[1]),
      focusInput: inputs => inputs[0],
    });
    else {
      for (const input of [chinese, english, explanation]) {
        input.readOnly = true;
        input.removeAttribute("title");
        input.tabIndex = -1;
      }
      item.classList.add("dictionary-entry");
    }
    return item;
  }

  function addSpecializedWord(container, word = "", save) {
    const tableBody = container.id === "manage-words-list"
      ? container.querySelector(":scope > .manage-word-table:last-of-type .manage-word-table-body")
      : null;
    const item = createWordItem(word, save, {tableRow: Boolean(tableBody)});
    // 新词条插在末尾的「＋ 添加」按钮之前，按钮始终保持在最后。
    (tableBody || container).insertBefore(item, tableBody ? null : container.querySelector(":scope > .list-add"));
    const field = item.querySelector(".specialized-word-item");
    if (!(typeof word === "string" ? word : word?.zh || word?.en)) field?.focus();
    return item;
  }

  // 管理页面打开期间词表被更新（如文档提取）时，同步页面内容。
  function refreshWordsDialog() {
    if (!groupEditorOpen() || !manageGroup) return;
    const group = taskGroups.find(item => item.id === manageGroup.id);
    if (!group) return closeGroupEditor();
    manageGroup = group;
    renderManageLists(group);
  }

  const extractDialog = $("extract-dialog");
  const extractFields = $("extract-fields");
  const extractList = $("extract-list");
  const extractFiles = $("extract-files");
  const extractSubmit = $("extract-submit");

  function extractionSources() {
    const sources = Array.from(extractFiles.files, file => ({name: file.name, file}));
    for (const input of extractList.querySelectorAll("input:checked")) {
      sources.push({name: input.dataset.title, id: input.value});
    }
    return sources;
  }

  function updateExtractionCount() {
    const count = extractionSources().length;
    message("extract-progress", `已选 ${count} 份文档`);
    extractSubmit.disabled = !count;
  }

  $("extract-search").oninput = () => {
    const query = $("extract-search").value.trim().toLocaleLowerCase();
    for (const row of extractList.children) {
      row.hidden = !matchesTitle(row.querySelector("input").dataset, query);
    }
    if (extractList.children.length) {
      message("extract-empty", extractList.querySelector("li:not([hidden])") ? "" : "没有匹配的文档");
    }
  };
  $("extract-search").onkeydown = event => {
    if (event.key === "Enter") event.preventDefault();
  };
  extractFields.onchange = updateExtractionCount;
  $("extract-close").onclick = () => extractDialog.close();
  extractDialog.oncancel = event => {
    if ($("extract-close").disabled) event.preventDefault();
  };
  extractDialog.onclose = () => {
    $("extract-form").reset();
    extractFields.disabled = false;
    $("extract-close").textContent = "取消";
    extractSubmit.hidden = false;
    extractList.replaceChildren();
  };

  async function openExtraction(target) {
    extractionGroup = target;
    message("extract-target", `将使用文本模型提取名称，去重后自动加入「${target.name}」。每组最多 300 个词。`);
    message("extract-empty", "正在读取文档库…");
    message("extract-errors");
    updateExtractionCount();
    extractDialog.showModal();
    try {
      const {documents} = await api("/api/documents");
      if (!extractDialog.open) return;
      extractList.replaceChildren(...documents.map(doc => {
        const row = node("li");
        const label = node("label", "directory-source-option");
        const input = node("input");
        input.type = "checkbox";
        input.value = doc.id;
        input.dataset.title = doc.title;
        label.append(input, node("span", "directory-source-name", doc.title), node("span", "directory-source-kind", doc.kind));
        row.append(label);
        return row;
      }));
      message("extract-empty", documents.length ? "" : "暂无已保存的文档");
      $("extract-search").oninput();
    } catch (error) {
      message("extract-empty", "文档库读取失败：" + error.message);
    }
  }

  $("extract-form").onsubmit = async event => {
    event.preventDefault();
    const sources = extractionSources();
    if (!sources.length || extractFields.disabled || extractSubmit.hidden) return;
    const group = extractionGroup.name;
    const generation = navigation;
    const errors = [];
    let added = 0;
    let skipped = 0;
    extractFields.disabled = extractSubmit.disabled = $("extract-close").disabled = true;
    message("extract-errors");
    try {
      if (!await groupWrite) throw new Error("词表保存失败，请修正后重试。");
      for (const [index, source] of sources.entries()) {
        if (generation !== navigation) return;
        message("extract-progress", `正在提取 ${index + 1}/${sources.length} · ${source.name}`);
        const body = new FormData();
        body.set("group", group);
        body.set("group_id", extractionGroup.id);
        if (source.file) body.set("file", source.file);
        else body.set("source_id", source.id);
        try {
          const result = await api("/api/dictionary/extract", {method: "POST", body});
          if (generation !== navigation) return;
          fillDictionary(result.settings);
          added += result.added;
          skipped += result.skipped;
          if (groupWordCount(allGroupsData[group]) >= 300) break;
        } catch (error) {
          errors.push(`${source.name}：${error.message}`);
        }
      }
      const full = groupWordCount(allGroupsData[group]) >= 300;
      const summary = `已向「${group}」添加 ${added} 个专有名词。` +
        (full ? "分组已满，已停止提取。" : "") + (skipped ? `另有 ${skipped} 个新词未添加。` : "");
      message("extract-result", summary);
      message("extract-progress", summary);
      if (errors.length) {
        message("extract-errors", errors.join("\n"));
        $("extract-close").textContent = "关闭";
        extractSubmit.hidden = true;
      } else {
        extractDialog.close();
      }
    } catch (error) {
      message("extract-errors", error.message);
    } finally {
      extractFields.disabled = extractSubmit.hidden;
      extractSubmit.disabled = $("extract-close").disabled = false;
    }
  };

  async function dictionary(generation, manageId = "") {
    window.scrollTo(0, 0);
    selectDictionaryTab("config");
    if (!taskGroups.length) taskGroups = workbenchGroups.length ? workbenchGroups : fileCenterGroups;
    if (taskGroups.length) {
      dictionaryGroupName = taskGroups.find(group => group.id === window.getSharedGroupId())?.name || taskGroups[0].name;
      renderDictionaryGroupTabs();
    }
    $("dictionary-form").inert = true;
    $("group-create").disabled = true;
    message("extract-result");
    message("dictionary-message", "正在读取词表…");
    try {
      await ensureTaskGroups();
      // 带入「音频转录」选中的分组；未选中分组时置空，由 fillDictionary 回退第一个已添加分组。
      // 刷新后 historyGroups 可能尚未加载，直接拉取分组以恢复选中。
      dictionaryGroupName = historyFilter
        ? ((await api("/api/task-groups")).task_groups.find(group => group.id === historyFilter)?.name || "")
        : "";
      const [data, promptData, templateData] = await Promise.all([
        api("/api/dictionary"), api(`/api/workflow-prompts?group=${encodeURIComponent(dictionaryGroupName || "默认")}`), api(`/api/workflow-templates?group=${encodeURIComponent(dictionaryGroupName || "默认")}`),
      ]);
      if (generation !== navigation) return;
      fillDictionary(data);
      fillWorkflowPrompts(promptData.prompts);
      fillWorkflowTemplates(templateData.templates);
      groupWrite = Promise.resolve(true);
      $("dictionary-form").inert = false;
      $("group-create").disabled = false;
      message("dictionary-message");
      if (manageId) {
        const group = taskGroups.find(item => item.id === manageId);
        if (group) openGroupEditor(group);
      }
    } catch (error) {
      if (generation === navigation) message("dictionary-message", error.message);
    }
  }

  // 文件中心：各分组独立的文件空间，聚合在线文档与上传/生成的文件，可按类型筛选。
  let fileCenterGroups = [];
  let fileCenterGroupId = null;
  let fileCenterFiles = [];
  let fileCenterFilter = "all";
  let fileCenterLoad = 0;
  const fileTypeNames = {image: "图片", audio: "音频", video: "视频", text: "文本", document: "文档"};
  const fileTypePaths = {
    image: "M4 4h16v16H4zM8 9h.01M20 15l-5-5-8 9",
    audio: "M9 18V5l12-2v13M6 18a3 3 0 1 0 3-3M18 16a3 3 0 1 0 3-3",
    video: "M4 6h16v12H4zM10 9l5 3-5 3z",
    text: "M6 3h9l4 4v14H6zM14 3v5h5M9 12h7M9 16h7",
    document: "M5 3h10l4 4v14H5zM14 3v5h5M8 12h8M8 16h8",
    all: "M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z",
  };

  // 文档图标：带地球标记的多元素 SVG（文件中心文档统一使用）。
  const fileTypeShapes = {
    document: [
      ["path", {d: "M13 21H5a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h9l5 5v4"}],
      ["path", {d: "M14 3v5h5M8 8h2M8 12h5M8 16h3"}],
      ["circle", {cx: "17.5", cy: "17.5", r: "4.5"}],
      ["ellipse", {cx: "17.5", cy: "17.5", rx: "2", ry: "4.5"}],
      ["path", {d: "M13 17.5h9"}],
    ],
  };
  function fileTypeIcon(type) {
    const ns = "http://www.w3.org/2000/svg";
    const icon = document.createElementNS(ns, "svg");
    icon.classList.add("file-type-icon");
    icon.setAttribute("viewBox", "0 0 24 24");
    icon.setAttribute("width", "20");
    icon.setAttribute("height", "20");
    icon.setAttribute("data-type", type);
    icon.setAttribute("aria-hidden", "true");
    if (fileTypeShapes[type]) {
      for (const [tag, attrs] of fileTypeShapes[type]) {
        const shape = document.createElementNS(ns, tag);
        for (const [key, value] of Object.entries(attrs)) shape.setAttribute(key, value);
        icon.append(shape);
      }
    } else {
      const path = document.createElementNS(ns, "path");
      path.setAttribute("d", fileTypePaths[type] || fileTypePaths.document);
      icon.append(path);
    }
    return icon;
  }

  function renderFileCenterTabs() {
    const host = $("file-center-group-tabs");
    const scrollLeft = host.scrollLeft;
    const selected = fileCenterGroupId || window.getSharedGroupId();
    const existing = new Map([...host.children].map(tab => [tab.dataset.group, tab]));
    const tabs = fileCenterGroups.map(group => {
      const tab = existing.get(group.id) || node("button", "dictionary-group-tab");
      tab.type = "button";
      tab.role = "tab";
      tab.dataset.group = group.id;
      tab.textContent = group.name;
      tab.setAttribute("aria-selected", String(group.id === selected));
      tab.onclick = () => {
        if (group.id === fileCenterGroupId) return;
        window.setSharedGroupId(group.id);
        renderFileCenterTabs();
        loadFileCenter();
      };
      return tab;
    });
    host.replaceChildren(...tabs);
    host.scrollLeft = scrollLeft;
  }

  async function loadFileCenter() {
    const load = ++fileCenterLoad;
    const requested = window.getSharedGroupId();
    try {
      await ensureTaskGroups();
      const groups = (await api("/api/task-groups")).task_groups;
      if (load !== fileCenterLoad) return;
      fileCenterGroups = groups.filter(group => !group.menus || group.menus.includes("files"));
      const group = fileCenterGroups.find(item => item.id === requested) || fileCenterGroups[0];
      if (!group) { renderFileCenterTabs(); return; }
      const data = await api("/api/files?group=" + encodeURIComponent(group.id));
      if (load !== fileCenterLoad || $("document-center").hidden) return;
      fileCenterGroupId = data.group_id;
      window.setSharedGroupId(data.group_id);
      fileCenterFiles = data.files;
      renderFileCenterTabs();
      renderFileCenter();
    } catch (error) {
      if (load === fileCenterLoad) message("library-message", error.message);
    }
  }

  function fileCenterItem(file) {
    if (file.type === "document") {
      const item = libraryItem({id: file.id, title: file.name, kind: file.kind || "文档", updated: file.updated}, true);
      item.firstElementChild.insertBefore(fileTypeIcon(file.type), item.firstElementChild.firstChild);
      return item;
    }
    const item = node("li");
    const link = node("a", "history-row");
    const previewable = ["audio", "video", "text"].includes(file.type);
    link.href = window.directMediaUrl(previewable ? file.url + (file.url.includes("?") ? "&" : "?") + "preview=1" : file.url);
    if (file.type === "audio" || file.type === "video" || file.type === "text") {
      link.onclick = event => {
        event.preventDefault();
        const index = Number(file.url.match(/\/(?:files|outputs)\/(\d+)$/)?.[1]);
        if (!Number.isInteger(index)) return;
        // 文件中心预览附带删除入口（删除其所属转录任务）。
        if (file.type === "text") window.openTextPreview({id: file.job_id}, index, file.name, true);
        else window.openMediaPreview({id: file.job_id}, index, file.name, true);
      };
    } else if (file.type === "image") {
      // 图片也在弹窗内预览（不新开页面），但不提供删除按钮。
      link.onclick = event => {
        event.preventDefault();
        window.openImagePreview(file.url, file.name);
      };
    } else {
      link.target = "_blank";
      link.rel = "noopener";
    }
    const title = node("span", "library-document-title");
    const updated = new Date(file.updated * 1000);
    const time = node("time", "meta", editTime.format(updated));
    time.dateTime = updated.toISOString();
    const size = file.size ? displaySize(file.size) + " · " : "";
    title.append(node("strong", "", file.name), node("span", "meta", fileTypeNames[file.type] + " · " + size), time);
    // 点击文件行本身即预览，不再放单独的预览按钮。
    link.append(fileTypeIcon(file.type), title);
    const download = node("a", "button secondary file-center-download", "下载");
    download.href = window.directMediaUrl(file.url + (file.type === "image" ? "?download=1" : ""));
    download.download = file.name;
    download.title = `下载 ${file.name}`;
    item.append(link, download);
    if (["audio", "video", "text"].includes(file.type)) {
      const rename = node("button", "button secondary file-center-rename", "重命名");
      rename.type = "button";
      rename.title = `重命名 ${file.name}`;
      rename.onclick = () => openFileRename(file);
      item.append(rename);
    }
    return item;
  }

  // 文件中心重命名：音视频改源文件名，转录文本改输出名；提交后刷新列表。
  const fileRenameDialog = $("file-rename-dialog");
  let renamingFile = null;
  function openFileRename(file) {
    const index = Number(file.url.match(/\/(?:files|outputs)\/(\d+)$/)?.[1]);
    if (!Number.isInteger(index)) return;
    renamingFile = { job_id: file.job_id, kind: file.type === "text" ? "output" : "file", index };
    $("file-rename-title").textContent = `重命名「${file.name}」`;
    const input = $("file-rename-value");
    // 文本输出默认去掉 .txt 后缀便于编辑；媒体保留完整文件名。
    input.value = file.type === "text" ? file.name.replace(/\.txt$/i, "") : file.name;
    $("file-rename-error").textContent = "";
    fileRenameDialog.showModal();
    input.select();
  }
  $("file-rename-cancel").onclick = () => fileRenameDialog.close();
  $("file-rename-form").onsubmit = async (event) => {
    event.preventDefault();
    if (!renamingFile) return;
    const name = $("file-rename-value").value.trim();
    if (!name) return $("file-rename-error").textContent = "请输入文件名。";
    const submit = $("file-rename-submit");
    submit.disabled = $("file-rename-cancel").disabled = true;
    try {
      await api(`/api/jobs/${renamingFile.job_id}/rename`,
        json("PUT", { kind: renamingFile.kind, index: renamingFile.index, name }));
      fileRenameDialog.close();
      loadFileCenter();
    } catch (error) {
      $("file-rename-error").textContent = error.message;
    } finally {
      submit.disabled = $("file-rename-cancel").disabled = false;
    }
  };

  // 预览弹窗删除文件后刷新文件中心列表。
  window.refreshFileCenter = () => loadFileCenter();

  function renderFileCenter() {
    const files = fileCenterFiles.filter(file => fileCenterFilter === "all" || file.type === fileCenterFilter);
    message("library-message", files.length ? "" : fileCenterFiles.length ? "没有该类型的文件。" : "该分组暂无文件。");
    $("library-list").replaceChildren(...files.map(fileCenterItem));
  }

  const fileFilterButtons = [...$("file-center-filters").querySelectorAll(".file-filter")];
  for (const button of fileFilterButtons) {
    button.prepend(fileTypeIcon(button.dataset.filter));
    button.onclick = () => {
      fileCenterFilter = button.dataset.filter;
      for (const other of fileFilterButtons) other.setAttribute("aria-pressed", String(other === button));
      renderFileCenter();
    };
  }
  function workflowRoute() {
    const generation = ++navigation;
    const hash = location.hash.slice(1);
    const route = /^doc=([a-f0-9]{32}(?:-\d+)?)(?:&correct=1)?$/.exec(hash);
    const id = route?.[1];
    const autoReview = Boolean(route && hash.endsWith("&correct=1"));
    const previous = current;
    // 仅保留本次打开文档的「打开即编辑」标记，清除其余陈旧标记。
    for (const key of [...editOnOpen]) if (key !== id) editOnOpen.delete(key);
    $("document-outline-panel").hidden = !id;
    current = null;
    renderTopInfo();
    const dictionaryRoute = /^dictionary(?:\?manage=[a-f0-9-]+)?$/.test(hash);
    if (!dictionaryRoute && groupEditorOpen()) closeGroupEditor();
    if (groupTransferDialog.open) groupTransferDialog.close();
    if (extractDialog.open) extractDialog.close();
    if (directoryDialog.open) directoryDialog.close();
    if (actionDialog.open) actionDialog.close();
    closeMenus();
    showDirectory(false);
    busy = false;
    clearTimeout(versionTimer);
    clearTimeout(readingTimer);
    readingRequest++;
    readingPlayer.pause();
    readingTrack = null;
    versionRequest++;
    versionStatus = null;
    if (id !== previous?.id) {
      selectReviewTab(reviewTabs[0]);
      editor.clear();
      selected = "zh";
      editorKey = null;
      versionEntries.clear();
      if (previous && drafts.size) parkedDrafts.set(previous.id, new Map(drafts));
      drafts.clear();
      for (const [view, draft] of parkedDrafts.get(id) || []) drafts.set(view, draft);
      parkedDrafts.delete(id);
      renderVersion();
    }
    editor.warm();
    if (id) {
      $("document").hidden = false;
      if (id !== previous?.id) window.scrollTo(0, 0);
      renderDirectory();
      loadDirectory();
      loadReviewGroups(id, generation);
      showControls();
      if (id !== previous?.id) {
        if (autoReview) editOnOpen.add(id);
        $("doc-title").value = "";
        editor.syncTitle();
        $("review-entries").replaceChildren();
        $("previous-organized").hidden = true;
        $("organized-docs").replaceChildren();
        closeExportMenu();
      }
      message("document-message", "正在读取文档…");
      loadDocument(id, generation, autoReview);
    } else if (hash === "library" || hash === "documents" || !hash) {
      if (hash !== "documents") {
        if (taskGroups.length) workbenchGroups = taskGroups;
        renderWorkbenchGroupTabs();
        ensureWorkbench(true);
      }
      window.scrollTo(0, 0);
      $("document-editor").hidden = true;
      renderDirectory();
      if (directoryReady) renderLibrary();
      loadDirectory(true);
    } else if (dictionaryRoute) {
      renderDirectory();
      loadDirectory();
      const manageId = /^dictionary\?manage=([a-f0-9-]+)$/.exec(hash)?.[1] || "";
      dictionary(generation, manageId);
    } else if (hash === "history" || /^task=[a-f0-9]{32}$/.test(hash)) {
      window.scrollTo(0, 0);
      renderDirectory();
      loadDirectory();
    }
  }

  window.addEventListener("hashchange", workflowRoute);
  workflowRoute();
})();
