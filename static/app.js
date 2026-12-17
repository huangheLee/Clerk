"use strict";

const $ = (id) => document.getElementById(id);
const state = {
  items: [], nextId: 1, uploading: false, draft: null, poll: 0, visibleJob: null, historySnapshot: null,
  limits: { file_limit: 8 * 1024 ** 3, job_limit: 16 * 1024 ** 3, file_count: 100, upload_chunk: 16 * 1024 ** 2 },
};
const states = {
  waiting: "等待处理", draft: "待上传", queued: "排队中", running: "处理中",
  done: "已完成", failed: "失败", partial: "部分完成",
};
const historyKey = "zijing-asr-jobs";

function node(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    ...options, headers: { "X-ASR-Request": "1", ...options.headers },
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.error || `请求暂时失败（HTTP ${response.status}）`);
    error.offset = data.offset;
    throw error;
  }
  return data;
}

function message(id, value = "") {
  const element = $(id);
  element.textContent = value;
  element.hidden = !value;
}

function displaySize(size) {
  if (size >= 1024 ** 3) return `${(size / 1024 ** 3).toFixed(1).replace(/\.0$/, "")} GB`;
  if (size >= 1024 ** 2) return `${(size / 1024 ** 2).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(size / 1024))} KB`;
}

function chooseTab(isFile) {
  $("file-tab").setAttribute("aria-pressed", isFile);
  $("url-tab").setAttribute("aria-pressed", !isFile);
  $("file-panel").hidden = !isFile;
  $("url-panel").hidden = isFile;
  message("source-error");
}

function autoName(name) {
  const dot = name.lastIndexOf(".");
  return (dot > 0 ? name.slice(0, dot) : name) || "转录";
}

function groups() {
  const output = new Map();
  state.items.forEach((item, index) => {
    const key = item.group || item;
    if (!output.has(key)) output.set(key, { key, members: [], indices: [] });
    output.get(key).members.push(item);
    output.get(key).indices.push(index);
  });
  return [...output.values()];
}

function refreshActions() {
  const count = state.items.filter((item) => item.selected).length;
  const locked = state.uploading || Boolean(state.draft);
  $("select-all").textContent = count === state.items.length ? "取消全选" : "全选";
  $("select-all").disabled = locked;
  $("group-selected").disabled = locked || count < 2;
  $("group-all").disabled = locked || state.items.length < 2 || groups().length === 1;
}

function renderWorkspace() {
  const locked = state.uploading || Boolean(state.draft);
  $("source-count").textContent = `${state.items.length} 个来源`;
  $("queue").hidden = state.items.length === 0;
  for (const id of ["dropzone", "url-input"]) $(id).disabled = locked;
  $("url-panel").querySelector("button").disabled = locked;
  refreshActions();

  $("sources-list").replaceChildren(...state.items.map((item) => {
    const row = node("li", "source-row");
    const label = node("label");
    const check = node("input");
    check.type = "checkbox";
    check.checked = item.selected;
    check.disabled = locked;
    check.addEventListener("change", () => { item.selected = check.checked; refreshActions(); });
    const info = node("div");
    const descriptor = item.start || item.end != null
      ? `截取 ${item.start || 0} 秒至 ${item.end == null ? "结尾" : item.end + " 秒"}`
      : item.file ? displaySize(item.file.size) : "下载链接";
    info.append(node("strong", "", item.name), node("span", "meta", descriptor));
    label.append(check, info);
    const remove = node("button", "text-button", "移除");
    remove.type = "button";
    remove.disabled = locked;
    remove.setAttribute("aria-label", `移除 ${item.name}`);
    remove.onclick = () => {
      state.items = state.items.filter((candidate) => candidate.id !== item.id);
      normalizeGroups();
      renderWorkspace();
    };
    const edit = node("button", "text-button", "截取");
    edit.type = "button";
    edit.disabled = locked;
    edit.setAttribute("aria-label", `截取或拆分 ${item.name}`);
    edit.onclick = () => openClip(item);
    row.append(label, edit, remove);
    return row;
  }));

  const outputs = groups();
  $("empty-outputs").hidden = outputs.length > 0;
  $("output-count").textContent = outputs.length ? `${outputs.length} 份` : "";
  $("output-list").replaceChildren(...outputs.map(({ key, members }, index) => {
    const row = node("div", "output-row");
    const field = node("label", "file-name");
    const input = node("input");
    input.type = "text";
    input.maxLength = 120;
    input.placeholder = autoName(members[0].name);
    input.value = key.outputName || "";
    input.disabled = locked;
    input.setAttribute("aria-label", `第 ${index + 1} 个输出文件名`);
    input.addEventListener("input", () => { key.outputName = input.value; });
    field.append(input, node("span", "meta", ".txt"));
    row.append(field);
    if (members.length > 1) {
      const membership = node("div", "output-members");
      const split = node("button", "text-button", "拆分");
      split.type = "button";
      split.disabled = locked;
      split.onclick = () => {
        members.forEach((member) => { member.group = null; });
        renderWorkspace();
      };
      membership.append(node("span", "meta", members.map((member) => member.name).join("、")), split);
      row.append(membership);
      const method = node("label", "merge-method");
      const toggle = node("input");
      toggle.type = "checkbox";
      toggle.checked = key.mergeMedia !== false;
      toggle.disabled = locked;
      toggle.onchange = () => { key.mergeMedia = toggle.checked; };
      method.append(toggle, node("span", "meta", "先合并音轨再转录"));
      row.append(method);
    }
    return row;
  }));
  $("start").disabled = state.uploading || !state.items.length;
  $("start").textContent = state.uploading ? "正在提交…" : state.draft ? "继续上传并提交" : "开始转录";
}

function normalizeGroups() {
  for (const { key, members } of groups()) {
    if (members.length === 1 && members[0].group === key) members[0].group = null;
  }
}

function merge(items) {
  if (items.length < 2 || state.draft || state.uploading) return;
  const first = items[0];
  const group = { outputName: first.group?.outputName || first.outputName, mergeMedia: true };
  items.forEach((item) => { item.group = group; item.selected = false; });
  normalizeGroups();
  renderWorkspace();
}

function addItems(items) {
  if (state.draft || state.uploading) return false;
  if (state.items.length + items.length > state.limits.file_count) {
    message("source-error", `每批最多添加 ${state.limits.file_count} 个来源。`);
    return false;
  }
  const uniqueFiles = new Set([...state.items, ...items].map((item) => item.file).filter(Boolean));
  const size = [...uniqueFiles].reduce((sum, file) => sum + file.size, 0);
  if (size > state.limits.job_limit) {
    message("source-error", `每批媒体总大小上限为 ${displaySize(state.limits.job_limit)}。`);
    return false;
  }
  state.items.push(...items.map((item) => ({ ...item, id: state.nextId++, selected: false, group: null, sourceKey: {} })));
  message("source-error");
  message("submit-error");
  renderWorkspace();
  return true;
}

function addFiles(files) {
  const selected = [...files];
  if (selected.some((file) => !file.size || file.size > state.limits.file_limit)) {
    message("source-error", `请选择非空文件，单文件上限为 ${displaySize(state.limits.file_limit)}。`);
    return;
  }
  addItems(selected.map((file) => ({ name: file.name, file })));
}

function parseMediaLinks(value, baseCount) {
  const urls = value.split(/\r?\n/).map((url) => url.trim()).filter(Boolean);
  if (!urls.length) throw new Error("请输入音视频下载直链。");
  const items = [];
  for (const url of urls) {
    try {
      const parsed = new URL(url);
      if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password || parsed.port === "0" ||
          url.length > 8192 || /\s/.test(url)) throw new Error();
      const lastPart = parsed.pathname.split("/").pop();
      let name = lastPart || `媒体 ${baseCount + items.length + 1}`;
      try { name = decodeURIComponent(name); } catch { /* Keep the URL-encoded name. */ }
      items.push({ url: parsed.href, name });
    } catch {
      throw new Error("链接格式无效，请输入公网 HTTP(S) 下载地址，每行一条。");
    }
  }
  return items;
}

function addLinks(event) {
  event.preventDefault();
  try {
    if (addItems(parseMediaLinks($("url-input").value, state.items.length))) $("url-input").value = "";
  } catch (error) {
    message("source-error", error.message);
  }
}

function readHistory() {
  try { return JSON.parse(localStorage.getItem(historyKey)) || []; } catch { return []; }
}

function remember(job) {
  const previous = readHistory().filter((saved) => saved.id !== job.id);
  const entry = {
    id: job.id, created: job.created, name: job.groups[0]?.name || "转录任务",
    count: job.groups.length, state: job.state,
  };
  try { localStorage.setItem(historyKey, JSON.stringify([entry, ...previous].slice(0, 100))); } catch { /* Optional local history. */ }
}

async function uploadPiece(path, file, offset, completed, total, statusId = "upload-status") {
  try {
    return await api(path, {
      method: "PUT", headers: { "Upload-Offset": offset, "Content-Type": "application/octet-stream" },
      body: file.slice(offset, offset + state.limits.upload_chunk),
    });
  } catch (error) {
    if (Number.isSafeInteger(error.offset) && error.offset >= 0 && error.offset <= file.size &&
        error.offset !== offset) return { offset: error.offset };
    message(statusId, `已上传 ${Math.floor((completed + offset) / total * 100)}%`);
    throw error;
  }
}

let selectedClip = null;

function openClip(item) {
  selectedClip = item;
  $("clip-title").textContent = `截取与拆分 · ${item.name}`;
  $("clip-start").value = item.start || 0;
  $("clip-end").value = item.end ?? "";
  $("clip-points").value = "";
  message("clip-error");
  $("clip-dialog").showModal();
}

function editClip(event) {
  event.preventDefault();
  if (!selectedClip) return;
  const start = Number($("clip-start").value || 0);
  const end = $("clip-end").value ? Number($("clip-end").value) : null;
  const raw = $("clip-points").value.trim();
  const cuts = raw ? raw.split(/[，,、\s]+/).filter(Boolean).map(Number) : [];
  const points = [start, ...cuts, ...(end === null ? [] : [end])];
  if (points.some((point, index) => !Number.isInteger(point) || point < 0 || (index && point <= points[index - 1]))) {
    message("clip-error", "请输入递增的整秒时间点，拆分点须位于截取范围内。");
    return;
  }
  if (state.items.length + cuts.length > state.limits.file_count) {
    message("clip-error", `每批最多包含 ${state.limits.file_count} 个来源及片段。`);
    return;
  }
  if (!cuts.length) {
    Object.assign(selectedClip, { start, end });
  } else {
    const index = state.items.indexOf(selectedClip);
    const bounds = [start, ...cuts, end];
    const title = selectedClip.outputName || autoName(selectedClip.name);
    const clips = bounds.slice(0, -1).map((value, i) => ({
      ...selectedClip, id: state.nextId++, start: value, end: bounds[i + 1], group: null, selected: false,
      outputName: `${title}（片段 ${i + 1}）`,
    }));
    state.items.splice(index, 1, ...clips);
    normalizeGroups();
  }
  $("clip-dialog").close();
  renderWorkspace();
}

async function submit() {
  if (state.uploading || !state.items.length) return;
  state.uploading = true;
  renderWorkspace();
  message("submit-error");
  try {
    const firstUses = new Map();
    const items = state.items.map(({ name, file, url, sourceKey, start, end }, index) => {
      const source = file ? { kind: "file", name, size: file.size } : { kind: "link", url };
      if (firstUses.has(sourceKey)) source.copy_of = firstUses.get(sourceKey);
      else firstUses.set(sourceKey, index);
      return { ...source, start: start || 0, end: end ?? null };
    });
    const definition = {
      items,
      groups: groups().map(({ key, indices }) => ({
        indices, name: key.outputName || "", merge_media: indices.length > 1 && key.mergeMedia !== false,
      })),
    };
    const draft = state.draft
      ? await api(`/api/jobs/${state.draft}`)
      : await api("/api/jobs", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(definition),
      });
    state.draft = draft.id;
    const url = `/api/jobs/${draft.id}`;
    if (draft.state === "draft") {
      const total = draft.items.reduce((sum, item) => sum + (item.kind === "file" && item.copy_of === undefined ? item.size : 0), 0);
      let completed = 0;
      for (const [index, { file, name }] of state.items.entries()) {
        if (!file || draft.items[index].copy_of !== undefined) continue;
        let offset = draft.items[index].uploaded || 0;
        while (offset < file.size) {
          const percent = Math.floor((completed + offset) / total * 100);
          message("upload-status", `上传中 ${percent}% · ${name}`);
          ({ offset } = await uploadPiece(`${url}/files/${index}`, file, offset, completed, total));
        }
        completed += file.size;
      }
    }
    const job = await api(`${url}/start`, { method: "POST" });
    remember(job);
    state.items = [];
    state.draft = null;
    message("upload-status");
    location.hash = `task=${job.id}`;
  } catch (error) {
    message("submit-error", error.message || "提交失败，请重试。");
  } finally {
    state.uploading = false;
    renderWorkspace();
  }
}

function taskFile(name, path) {
  const file = node(path ? "a" : "span", "task-file-name", name);
  file.title = name;
  if (path) {
    file.href = path;
    file.download = name;
  }
  return file;
}

const historyGroupsKey = "zijing-asr-history-groups";
let historyFilter = null;
let draggedTask = null;
let historyEntries = [];
let historyJobs = new Map();

function readTaskGroups() {
  try {
    const data = JSON.parse(localStorage.getItem(historyGroupsKey));
    if (Array.isArray(data?.names) && data.members) return data;
  } catch { /* The history page also works without local storage. */ }
  return { names: [], members: {} };
}

function saveTaskGroups(data, filter, notice) {
  const ids = new Set(readHistory().map(entry => entry.id));
  for (const id of Object.keys(data.members)) {
    if (!ids.has(id)) delete data.members[id];
  }
  try {
    localStorage.setItem(historyGroupsKey, JSON.stringify(data));
  } catch {
    message("history-group-message", "分组保存失败，请检查浏览器存储设置。");
    showTaskGroups();
    return;
  }
  historyFilter = filter;
  showTaskGroups();
  message("history-group-message", notice);
}

function moveHistoryTask(id, name) {
  const data = readTaskGroups();
  if (name && !data.names.includes(name)) return showTaskGroups();
  if (name) data.members[id] = name;
  else delete data.members[id];
  saveTaskGroups(data, historyFilter, name ? `任务已移至「${name}」。` : "任务已移至未分组。");
}

function showTaskGroups() {
  const {names, members} = readTaskGroups();
  if (historyFilter && !names.includes(historyFilter)) historyFilter = null;
  const matches = (entry, name) => name === null || (members[entry.id] || "") === name;
  const hasUngrouped = historyEntries.some(entry => matches(entry, ""));
  if (historyFilter === "" && !hasUngrouped) historyFilter = null;

  function groupButton(name) {
    const button = node("button", "history-group");
    const title = name === null ? "全部任务" : name || "未分组";
    button.type = "button";
    button.title = title;
    button.setAttribute("aria-pressed", String(name === historyFilter));
    button.append(node("span", "", title), node("small", "", historyEntries.filter(entry => matches(entry, name)).length));
    button.onclick = () => {
      historyFilter = name;
      message("history-group-message");
      showTaskGroups();
      $("history-groups").querySelector('[aria-pressed="true"]').focus({preventScroll: true});
    };
    if (name === null) return button;
    const target = node("div", "history-tab");
    target.append(button);
    if (name) {
      const edit = node("button", "history-edit-group");
      edit.type = "button";
      edit.title = `编辑分组「${name}」`;
      edit.setAttribute("aria-label", edit.title);
      edit.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor"
        stroke-width="2" stroke-linejoin="round"><path d="M4 16 16 4a2.8 2.8 0 0 1 4 4L8 20l-5 1zM14 6l4 4"/></svg>`;
      edit.onclick = () => editTaskGroup(name);
      target.append(edit);
    }
    target.ondragover = event => {
      if (!draggedTask) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "move";
      button.classList.add("drop-target");
    };
    target.ondragleave = event => {
      if (!target.contains(event.relatedTarget)) button.classList.remove("drop-target");
    };
    target.ondrop = event => {
      if (!draggedTask) return;
      event.preventDefault();
      const id = draggedTask;
      draggedTask = null;
      moveHistoryTask(id, name);
    };
    return target;
  }
  $("history-custom").replaceChildren(...names.map(groupButton));
  const filters = $("history-default-filters");
  filters.replaceChildren(groupButton(null));
  if (hasUngrouped) filters.prepend(groupButton(""));
  const visible = historyEntries.filter(entry => matches(entry, historyFilter));
  message("history-empty", visible.length ? "" : historyFilter === null
    ? "此浏览器还没有转录任务。" : "此分组暂无任务，可从「全部任务」拖入。");
  $("history-list").replaceChildren(...visible.map(entry =>
    historyTask(entry, historyJobs.get(entry.id), names, members[entry.id])));
}

$("history-scroll").addEventListener("wheel", event => {
  if (event.deltaX || event.ctrlKey || event.shiftKey) return;
  const strip = event.currentTarget;
  const before = strip.scrollLeft;
  strip.scrollLeft += event.deltaY;
  if (strip.scrollLeft !== before) event.preventDefault();
}, {passive: false});

const historyDialog = $("history-group-dialog");
function editTaskGroup(name = "") {
  $("history-group-title").textContent = name ? "编辑任务分组" : "新建任务分组";
  $("history-group-name").value = name;
  $("history-delete-group").hidden = !name;
  message("history-group-error");
  historyDialog.showModal();
  $("history-group-name").select();
  $("history-group-form").onsubmit = event => {
    event.preventDefault();
    const next = $("history-group-name").value.trim();
    const data = readTaskGroups();
    if (!next || ["全部任务", "未分组"].includes(next) || (next !== name && data.names.includes(next))) {
      return message("history-group-error", "请填写不重复的分组名称。");
    }
    if (name) {
      data.names = data.names.map(value => value === name ? next : value);
      for (const id of Object.keys(data.members)) {
        if (data.members[id] === name) data.members[id] = next;
      }
    } else data.names.push(next);
    historyDialog.close();
    saveTaskGroups(data, name && historyFilter === name ? next : historyFilter, name ? "分组已更新。" : `已创建「${next}」，可将任务拖到分组上。`);
  };
  $("history-delete-group").onclick = () => {
    if (!confirm(`删除分组「${name}」？其中的任务将移至未分组。`)) return;
    const data = readTaskGroups();
    data.names = data.names.filter(value => value !== name);
    for (const id of Object.keys(data.members)) {
      if (data.members[id] === name) delete data.members[id];
    }
    historyDialog.close();
    saveTaskGroups(data, historyFilter, "已删除分组，任务已保留。");
  };
}
$("history-new-group").onclick = () => editTaskGroup();
$("history-group-cancel").onclick = () => historyDialog.close();

// 左边栏「转录任务」加号：不离开当前页即可上传或按链接新建转录。
const quickDialog = $("quick-task-dialog");
let quickItems = [];
let quickBusy = false;
let quickDraft = null;

function renderQuickList() {
  $("quick-list").hidden = !quickItems.length;
  $("quick-list").replaceChildren(...quickItems.map((item) => {
    const row = node("li", "source-row");
    const info = node("div");
    info.append(node("strong", "", item.name), node("span", "meta", displaySize(item.file.size)));
    const remove = node("button", "text-button", "移除");
    remove.type = "button";
    remove.disabled = quickBusy;
    remove.setAttribute("aria-label", `移除 ${item.name}`);
    remove.onclick = () => {
      quickItems = quickItems.filter((candidate) => candidate !== item);
      quickDraft = null;
      renderQuickList();
    };
    row.append(info, remove);
    return row;
  }));
}

function quickLocked(locked) {
  quickBusy = locked;
  for (const id of ["quick-file", "quick-urls", "quick-group", "quick-cancel"]) $(id).disabled = locked;
  $("quick-submit").disabled = locked;
  $("quick-submit").textContent = locked ? "正在提交…" : "开始转录";
  renderQuickList();
}

function addQuickFiles(files) {
  if (quickBusy) return;
  const picked = [...files];
  if (picked.some((file) => !file.size || file.size > state.limits.file_limit)) {
    message("quick-error", `请选择非空文件，单文件上限为 ${displaySize(state.limits.file_limit)}。`);
    return;
  }
  const all = [...quickItems, ...picked.map((file) => ({ name: file.name, file }))];
  if (all.length > state.limits.file_count) {
    message("quick-error", `每批最多添加 ${state.limits.file_count} 个来源。`);
    return;
  }
  if (all.reduce((sum, item) => sum + item.file.size, 0) > state.limits.job_limit) {
    message("quick-error", `每批媒体总大小上限为 ${displaySize(state.limits.job_limit)}。`);
    return;
  }
  quickItems = all;
  quickDraft = null;
  message("quick-error");
  renderQuickList();
}

function openQuickTask() {
  quickItems = [];
  quickDraft = null;
  $("quick-file").value = "";
  $("quick-urls").value = "";
  $("quick-group").replaceChildren(new Option("未分组", ""),
    ...readTaskGroups().names.map((name) => new Option(name, name)));
  message("quick-error");
  message("quick-status");
  quickLocked(false);
  quickDialog.showModal();
}

async function submitQuick(event) {
  event.preventDefault();
  if (quickBusy) return;
  let links = [];
  try {
    const text = $("quick-urls").value.trim();
    if (text) links = parseMediaLinks(text, quickItems.length);
  } catch (error) {
    message("quick-error", error.message);
    return;
  }
  const items = [...quickItems, ...links];
  if (!items.length) {
    message("quick-error", "请添加音视频文件或下载链接。");
    return;
  }
  if (items.length > state.limits.file_count) {
    message("quick-error", `每批最多添加 ${state.limits.file_count} 个来源。`);
    return;
  }
  message("quick-error");
  quickLocked(true);
  try {
    let draft = null;
    if (quickDraft) {
      draft = await api(`/api/jobs/${quickDraft}`).catch(() => null);
      if (draft && (draft.state !== "draft" || draft.items.length !== items.length)) draft = null;
    }
    if (!draft) {
      const definition = {
        items: items.map((item) => ({
          ...(item.file ? { kind: "file", name: item.name, size: item.file.size } : { kind: "link", url: item.url }),
          start: 0, end: null,
        })),
        groups: items.map((item, index) => ({ indices: [index], name: "", merge_media: false })),
      };
      draft = await api("/api/jobs", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(definition),
      });
      quickDraft = draft.id;
    }
    const url = `/api/jobs/${draft.id}`;
    const total = quickItems.reduce((sum, item) => sum + item.file.size, 0);
    let completed = 0;
    for (const [index, item] of quickItems.entries()) {
      let offset = draft.items[index].uploaded || 0;
      while (offset < item.file.size) {
        message("quick-status", `上传中 ${Math.floor((completed + offset) / total * 100)}% · ${item.name}`);
        ({ offset } = await uploadPiece(`${url}/files/${index}`, item.file, offset, completed, total, "quick-status"));
      }
      completed += item.file.size;
    }
    const job = await api(`${url}/start`, { method: "POST" });
    remember(job);
    const group = $("quick-group").value;
    if (group) moveHistoryTask(job.id, group);
    quickDialog.close();
    quickItems = [];
    quickDraft = null;
    message("quick-status");
    const target = `task=${job.id}`;
    if (location.hash === `#${target}`) route();
    else location.hash = target;
  } catch (error) {
    message("quick-error", error.message || "提交失败，请重试。");
  } finally {
    quickLocked(false);
  }
}

$("quick-task-add").onclick = openQuickTask;
$("quick-task-form").onsubmit = submitQuick;
$("quick-cancel").onclick = () => quickDialog.close();
$("quick-file").onchange = (event) => { addQuickFiles(event.target.files); event.target.value = ""; };
$("quick-urls").addEventListener("input", () => { quickDraft = null; });
quickDialog.addEventListener("cancel", (event) => { if (quickBusy) event.preventDefault(); });

function historyFile(name, path) {
  const file = taskFile(name, path);
  if (path) {
    file.insertAdjacentHTML("beforeend", `<svg viewBox="0 0 24 24" aria-hidden="true" fill="none"
      stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
      <path d="M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4"/>
    </svg>`);
  }
  return file;
}

function historyTask(entry, job, names, groupName) {
  const card = node("tr", "history-task-card");
  const header = node("td", "history-task-header");
  const date = new Date(entry.created * 1000);
  const time = node("time", "", date.toLocaleDateString("zh-CN", {
    year: "numeric", month: "2-digit", day: "2-digit",
  }));
  time.append(node("span", "history-clock", date.toLocaleTimeString("zh-CN", {
    hour: "2-digit", minute: "2-digit", hour12: false,
  })));
  time.dateTime = date.toISOString();
  const groups = job?.groups || [{ name: entry.name }];
  const ready = job?.groups.filter((group) => group.downloadable).length;
  const count = ready === undefined ? entry.count + " 份文本" : ready + " / " + groups.length + " 份文本";
  const handle = node("span", "history-grip", "⠿");
  handle.title = "拖到上方分组";
  handle.setAttribute("aria-hidden", "true");
  const select = node("select", "history-move");
  select.setAttribute("aria-label", "移动任务到分组：" + entry.name);
  for (const name of ["", ...names]) select.add(new Option(name || "未分组", name));
  select.value = groupName || "";
  select.title = groupName || "未分组";
  select.onchange = () => moveHistoryTask(entry.id, select.value);
  header.append(handle, time);
  const groupCell = node("td", "history-group-cell");
  groupCell.append(select);
  card.draggable = true;
  card.ondragstart = event => {
    if (event.target !== card) return;
    draggedTask = entry.id;
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("text/plain", entry.id);
    const preview = node("div", "history-drag-preview", job?.items[0]?.name || entry.name);
    document.body.append(preview);
    event.dataTransfer.setDragImage(preview, -14, -28);
    requestAnimationFrame(() => preview.remove());
    card.classList.add("moving");
  };
  card.ondragend = () => {
    draggedTask = null;
    card.classList.remove("moving");
    $("history-groups").querySelector(".drop-target")?.classList.remove("drop-target");
  };

  const media = node("td", "history-media");
  const mediaList = node("ul", "history-file-list");
  const items = job?.items || [];
  const endpoint = "/api/jobs/" + entry.id;
  items.forEach((item, index) => {
    const line = node("li");
    line.append(historyFile(item.name, item.downloadable ? endpoint + "/files/" + index : ""));
    if (!item.downloadable && job.state === "done") line.append(node("span", "history-file-note", "源文件不可下载"));
    mediaList.append(line);
  });
  media.append(items.length ? mediaList : node("p", "meta", "暂无媒体"));

  const text = node("td", "history-text");
  const outputs = node("ul", "history-file-list");
  groups.forEach((group, index) => {
    const line = node("li");
    line.append(historyFile(group.name, group.downloadable ? endpoint + "/outputs/" + index : ""));
    outputs.append(line);
  });
  text.append(outputs);
  if (groups.length > 1 || entry.count > 1) text.append(node("span", "history-file-note", count));

  const status = node("td", "history-status");
  const badge = node("span", "history-task-status", job ? states[job.state] : "记录不可用");
  badge.dataset.state = job?.state || "unknown";
  status.append(badge);

  const actions = node("td", "history-actions");
  const link = node("a", "history-detail", "查看任务");
  link.href = "#task=" + entry.id;
  actions.append(link);
  card.append(header, media, text, status, groupCell, actions);
  return card;
}

async function renderHistory(generation) {
  const entries = readHistory().filter((entry) => /^[a-f0-9]{32}$/.test(entry.id) && Number.isFinite(entry.created))
    .sort((a, b) => b.created - a.created);
  historyEntries = entries;
  if (!entries.length) {
    historyJobs = new Map();
    showTaskGroups();
    message("history-feedback");
    return;
  }
  if (state.historySnapshot === null) message("history-feedback", "正在读取任务…");
  try {
    const query = new URLSearchParams(entries.map((entry) => ["id", entry.id]));
    const { jobs } = await api("/api/jobs/history?" + query);
    if (generation !== state.poll) return;
    const snapshot = JSON.stringify([entries, jobs]);
    if (snapshot !== state.historySnapshot && !draggedTask) {
      historyJobs = new Map(jobs.map(job => [job.id, job]));
      showTaskGroups();
      state.historySnapshot = snapshot;
    }
    message("history-feedback");
    if (draggedTask || jobs.some((job) => ["queued", "running"].includes(job.state))) {
      setTimeout(() => {
        if (generation === state.poll) renderHistory(generation);
      }, 4000);
    }
  } catch (error) {
    if (generation !== state.poll) return;
    if (state.historySnapshot === null) showTaskGroups();
    message("history-feedback", error.message);
  }
}

function taskRow(entry, action, details, download) {
  const row = node("li", "task-row");
  const text = node("div");
  text.append(download ? taskFile(entry.name, download) : node("strong", "", entry.name));
  if (details) text.append(node("span", "meta", details));
  if (entry.error) text.append(node("span", "error", entry.error));
  row.append(text, action || node("span", "meta", states[entry.state]));
  return row;
}

function renderJob(job) {
  remember(job);
  message("task-message", job.message);
  const ready = job.groups.filter((group) => group.state === "done").length;
  message("task-count", `已生成 ${ready} / ${job.groups.length} 份文件`);
  const active = ["queued", "running"].includes(job.state);
  const progress = $("task-progress");
  progress.hidden = !active;
  const segment = job.items.find((item) => item.state === "running" && item.parts);
  progress.setAttribute("aria-label", "转录进度");
  if (segment) {
    progress.max = segment.parts;
    progress.value = segment.part - 1;
  } else {
    progress.removeAttribute("value");
  }
  $("retry").hidden = !["partial", "failed"].includes(job.state);
  $("task-outputs").replaceChildren(...job.groups.map((group, index) => {
    const download = group.downloadable ? `/api/jobs/${job.id}/outputs/${index}` : "";
    let actions = null;
    if (group.state === "done") {
      actions = node("div", "document-actions");
      const edit = node("button", "button primary-small", "进入纠错");
      edit.type = "button";
      edit.onclick = async () => {
        edit.disabled = true;
        try {
          const doc = await api(`/api/jobs/${job.id}/outputs/${index}/document`, { method: "POST" });
          if (location.hash === `#task=${job.id}`) location.hash = `doc=${doc.id}`;
        } catch (error) {
          message("task-message", error.message);
        } finally {
          edit.disabled = false;
        }
      };
      actions.append(edit);
    }
    return taskRow(group, actions, group.indices.length > 1 ? `合并 ${group.indices.length} 个来源` : "", download);
  }));
  $("task-sources").replaceChildren(...job.items.map((item, index) => taskRow(
    item, null, item.parts ? `${item.part} / ${item.parts} 段` : "",
    item.downloadable ? `/api/jobs/${job.id}/files/${index}` : "",
  )));
  return active;
}

async function pollJob(id, generation) {
  try {
    const job = await api(`/api/jobs/${id}`);
    if (generation !== state.poll) return;
    const serialized = JSON.stringify(job);
    const active = serialized === state.visibleJob
      ? ["queued", "running"].includes(job.state)
      : renderJob(job);
    state.visibleJob = serialized;
    if (active) setTimeout(() => pollJob(id, generation), 2000);
  } catch (error) {
    if (generation !== state.poll) return;
    message("task-message", error.message);
    if (state.visibleJob || error instanceof TypeError) {
      state.visibleJob = null;
      setTimeout(() => pollJob(id, generation), 4000);
    }
  }
}

function route() {
  const destination = location.hash.slice(1);
  const id = /^task=([a-f0-9]{32})$/.exec(destination)?.[1];
  const history = destination === "history";
  const isLibrary = destination === "library";
  const isDictionary = destination === "dictionary";
  const isDocument = /^doc=[a-f0-9]{32}(?:-\d+)?$/.test(destination);
  const taskSection = history || Boolean(id);
  const workspace = !taskSection && !isLibrary && !isDictionary && !isDocument;
  $("workspace").hidden = !workspace;
  $("history").hidden = !history;
  $("task").hidden = !id;
  $("dictionary").hidden = !isDictionary;
  $("document").hidden = workspace;
  $("library").hidden = $("library-back").hidden = !isLibrary;
  $("document-back").hidden = workspace || isLibrary;
  for (const panel of ["document-fields", "document-top-actions", "document-editor", "document-sidebar", "sidebar-resizer", "version-tabs"]) {
    $(panel).hidden = !isDocument;
  }
  document.body.classList.toggle("document-open", !workspace);
  for (const [link, current] of [
    ["workspace-link", workspace],
    ["library-link", !workspace],
    ["dictionary-link", isDictionary], ["history-link", taskSection],
    ["directory-library-link", isLibrary],
  ]) {
    if (current) $(link).setAttribute("aria-current", "page");
    else $(link).removeAttribute("aria-current");
  }
  state.poll++;
  state.visibleJob = null;
  if (historyDialog.open) historyDialog.close();
  if (quickDialog.open && !quickBusy) quickDialog.close();
  draggedTask = null;
  if (history) {
    state.historySnapshot = null;
    historyJobs = new Map();
    message("history-group-message");
    $("history-empty").hidden = true;
    $("history-list").replaceChildren();
    renderHistory(state.poll);
  }
  if (id) {
    $("task-progress").hidden = true;
    $("retry").hidden = true;
    $("task-outputs").replaceChildren();
    $("task-sources").replaceChildren();
    message("task-count");
    message("task-message", "正在读取任务…");
    pollJob(id, state.poll);
  }
}

$("file-tab").onclick = () => chooseTab(true);
$("url-tab").onclick = () => { chooseTab(false); $("url-input").focus(); };
$("url-panel").onsubmit = addLinks;
$("dropzone").onclick = () => $("file-input").click();
$("file-input").onchange = (event) => { addFiles(event.target.files); event.target.value = ""; };
for (const event of ["dragenter", "dragover", "dragleave", "drop"]) {
  $("dropzone").addEventListener(event, (drag) => {
    drag.preventDefault();
    $("dropzone").classList.toggle("dragging", ["dragenter", "dragover"].includes(drag.type));
    if (drag.type === "drop") addFiles(drag.dataTransfer.files);
  });
}
$("select-all").onclick = () => {
  const all = state.items.every((item) => item.selected);
  state.items.forEach((item) => { item.selected = !all; });
  renderWorkspace();
};
$("group-selected").onclick = () => merge(state.items.filter((item) => item.selected));
$("group-all").onclick = () => merge(state.items);
$("clip-form").onsubmit = editClip;
$("clip-cancel").onclick = () => $("clip-dialog").close();
$("start").onclick = submit;
$("retry").onclick = async () => {
  const id = location.hash.slice(6);
  $("retry").disabled = true;
  try {
    await api(`/api/jobs/${id}/retry`, { method: "POST" });
    if (location.hash === `#task=${id}`) route();
  } catch (error) {
    message("task-message", error.message);
  } finally {
    $("retry").disabled = false;
  }
};
window.addEventListener("hashchange", route);

const wave = "001012301234352314564232010203454642323653223012343243210101233452321020100100";
$("waveform").append(...Array.from(wave, (height) => node("i", `h${height}`)));
renderWorkspace();
route();
api("/api/config").then((result) => {
  state.limits = result;
  $("file-limit").textContent = `支持 MP3、WAV、MP4 等 · 单文件 ${displaySize(result.file_limit)}`;
}).catch(() => { /* The initial upload defaults remain available. */ });
