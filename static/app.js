"use strict";

const $ = (id) => document.getElementById(id);
const state = {
  poll: 0, visibleJob: null, historySnapshot: null,
  limits: { file_limit: 8 * 1024 ** 3, job_limit: 16 * 1024 ** 3, file_count: 100, upload_chunk: 16 * 1024 ** 2 },
};
window.directMediaUrl = (path) => {
  const origin = state.limits.direct_origin;
  const ticket = state.limits.direct_read_ticket;
  if (!origin || !ticket || !path.startsWith("/")) return path;
  const url = new URL(path, origin);
  if (!/^(?:\/api\/jobs\/[a-f0-9]{32}\/(?:files\/\d+(?:\/cover)?|outputs\/\d+)|\/api\/activity-assets\/[a-f0-9]{32}|\/editor\/images\/[a-f0-9]{32}|\/api\/documents\/[a-f0-9]{32}\/export\/(?:txt|md|docx|pdf|jpg))$/.test(url.pathname)) return path;
  url.searchParams.set("ticket", ticket);
  return url.href;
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

async function uploadPiece(path, file, offset, completed, total, statusId, chunkSize = state.limits.upload_chunk, token = "") {
  try {
    return await api(path, {
      method: "PUT", headers: { "Upload-Offset": offset, "Content-Type": "application/octet-stream",
        ...(token ? {"X-Upload-Token": token} : {}) },
      body: file.slice(offset, offset + chunkSize),
    });
  } catch (error) {
    if (Number.isSafeInteger(error.offset) && error.offset >= 0 && error.offset <= file.size &&
        error.offset !== offset) return { offset: error.offset };
    message(statusId, `已上传 ${Math.floor((completed + offset) / total * 100)}%`);
    throw error;
  }
}

function taskFile(name, path) {
  const file = node(path ? "a" : "span", "task-file-name", name);
  file.title = name;
  if (path) {
    file.href = window.directMediaUrl(path);
    file.download = name;
  }
  return file;
}

const historyGroupsKey = "zijing-asr-history-groups";
const selectedGroupKey = "zijing-asr-selected-group";
// 刷新后保持上次选中的分组（无对应分组时各页自行回退）。
let historyFilter = (() => { try { return localStorage.getItem(selectedGroupKey) || null; } catch { return null; } })();
// 跨菜单页（含线下活动 iframe）共享当前选中分组，并持久化以便刷新保持。
window.getSharedGroupId = () => historyFilter;
window.setSharedGroupId = (id) => {
  historyFilter = id;
  try { id ? localStorage.setItem(selectedGroupKey, id) : localStorage.removeItem(selectedGroupKey); } catch { /* 忽略存储失败 */ }
};
let draggedTask = null;
let historyEntries = [];
let historyJobs = new Map();

let historyGroups = [];
let historyMembers = {};
let groupMigration;
let groupWrite = Promise.resolve(true);

async function ensureTaskGroups() {
  await groupWrite;
  if (!groupMigration) {
    groupMigration = (async () => {
      let legacy;
      try { legacy = JSON.parse(localStorage.getItem(historyGroupsKey)); } catch { return; }
      if (!Array.isArray(legacy?.names) || !legacy.members) return;
      const organization = await api("/api/orgs");
      if (organization.current === "admin-workspace") return;
      await api("/api/task-groups", {
        method: "POST", headers: {"Content-Type": "application/json"},
        body: JSON.stringify({action: "import", names: legacy.names, members: legacy.members}),
      });
      localStorage.removeItem(historyGroupsKey);
    })().catch(error => {
      groupMigration = null;
      throw error;
    });
  }
  await groupMigration;
}

function assignTask(id, groupId) {
  return api(`/api/jobs/${id}/task-group`, {
    method: "PUT", headers: {"Content-Type": "application/json"},
    body: JSON.stringify({group_id: groupId}),
  });
}

async function moveHistoryTask(id, groupId) {
  const generation = state.poll;
  try {
    await assignTask(id, groupId);
    if (generation !== state.poll) return;
    historyMembers[id] = groupId;
    const group = historyGroups.find(g => g.id === groupId);
    message("history-group-message", group ? `任务已移至「${group.name}」。` : "任务已移至未分组。");
  } catch (error) {
    if (generation !== state.poll) return;
    message("history-group-message", error.message);
  }
  showTaskGroups();
}

// 分组描述悬浮提示：原生 title 延迟且易被忽略，改用即时浮层；挂在 body 上避开 #history-scroll 裁剪。
let groupTip = null;
function showGroupTip(button) {
  const note = button.dataset.note;
  if (!note) return;
  if (!groupTip) {
    groupTip = node("div", "group-tip");
    groupTip.setAttribute("role", "tooltip");
    document.body.append(groupTip);
  }
  groupTip.textContent = note;
  groupTip.hidden = false;
  const rect = button.getBoundingClientRect();
  const left = Math.min(Math.max(8, rect.left), innerWidth - groupTip.offsetWidth - 8);
  const above = rect.top - groupTip.offsetHeight - 8 >= 0;
  groupTip.style.left = left + "px";
  groupTip.style.top = (above ? rect.top - groupTip.offsetHeight - 8 : rect.bottom + 8) + "px";
}
function hideGroupTip() {
  if (groupTip) groupTip.hidden = true;
}
window.addEventListener("scroll", hideGroupTip, { passive: true });

function showTaskGroups() {
  hideGroupTip();
  // 分组栏只显示勾选了「音频转录」菜单的分组；任务按分组查看，不再提供未分组/全部标签。
  const groupIds = historyGroups
    .filter(group => (group.menus || ["transcription", "activities"]).includes("transcription"))
    .map(group => group.id);
  const members = historyMembers;
  if (!groupIds.includes(historyFilter)) historyFilter = groupIds[0] || null;
  const matches = (entry, groupId) => groupId === null || (members[entry.id] || "") === groupId;

  function groupButton(groupId) {
    const button = node("button", "dictionary-group-tab");
    const group = historyGroups.find(g => g.id === groupId);
    const title = group?.name || "";
    button.type = "button";
    if (group?.note) {
      button.dataset.note = group.note;
      button.setAttribute("aria-label", `${title}：${group.note}`);
      button.addEventListener("mouseenter", () => showGroupTip(button));
      button.addEventListener("mouseleave", hideGroupTip);
      button.addEventListener("focus", () => showGroupTip(button));
      button.addEventListener("blur", hideGroupTip);
    } else {
      button.title = title;
    }
    button.setAttribute("aria-pressed", String(groupId === historyFilter));
    button.textContent = title;
    button.onclick = () => {
      window.setSharedGroupId(groupId);
      message("history-group-message");
      showTaskGroups();
      $("history-groups").querySelector('[aria-pressed="true"]').focus({preventScroll: true});
    };
    const target = node("div", "history-tab");
    target.append(button);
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
      moveHistoryTask(id, groupId);
    };
    return target;
  }
  $("history-custom").replaceChildren(...groupIds.map(groupButton));
  $("history-default-filters").replaceChildren();
  const visible = historyEntries.filter(entry => matches(entry, historyFilter));
  message("history-empty", visible.length ? "" : historyFilter === null
    ? "还没有转录任务。" : "此分组暂无任务。");
  $("history-list").replaceChildren(...visible.map(entry =>
    historyTask(entry, historyJobs.get(entry.id), members[entry.id])));
}

$("history-scroll").addEventListener("wheel", event => {
  if (event.deltaX || event.ctrlKey || event.shiftKey) return;
  const strip = event.currentTarget;
  const before = strip.scrollLeft;
  strip.scrollLeft += event.deltaY;
  if (strip.scrollLeft !== before) event.preventDefault();
}, {passive: false});

// 左边栏「转录任务」加号：不离开当前页即可上传或按链接新建转录。
const quickDialog = $("quick-task-dialog");
let quickItems = [];
let quickBusy = false;
let quickDraft = null;
let quickDraftKey = "";
let quickUploadOrigin = "";
let quickUploadToken = "";
let quickUploads = new Map();
let quickUploading = 0;
const QUICK_UPLOAD_CONCURRENCY = 6;
const QUICK_UPLOAD_CHUNK = 4 * 1024 ** 2;
let quickUploadSlots = 0;
const quickUploadWaiters = [];
let quickLinkCount = 0;
// 「选择音视频」：从当前分组文件中心挑选已有音视频，提交时服务端复制源文件直接转录。
let quickLibraryFiles = [];
let quickLibrarySelected = new Set();
let quickLibraryLoad = 0;
// 分组固定为当前选中分组（弹窗内不可改）；加载完成前禁止提交。
let quickGroupId = "";
let quickGroupsReady = false;
// 上传 / 链接 / 扫码上传为同一单选组的三个选项，提交时只取当前方式的来源。
const quickModeInputs = [...quickDialog.querySelectorAll('input[name="quick-source-mode"]')];
const quickMode = () => quickModeInputs.find((input) => input.checked).value;
let quickScanToken = "";
let quickScanTicket = "";
let quickScanItems = [];
let quickScanTimer = null;
let quickScanScanned = false;

function renderQuickScanList() {
  $("quick-scan-list").hidden = !quickScanItems.length;
  $("quick-scan-list").replaceChildren(...quickScanItems.map((item) => {
    const row = node("li", "scan-row");
    const line = node("div", "scan-line");
    if (item.cover) {
      const thumb = node("img", "scan-thumb");
      thumb.src = item.cover;
      thumb.alt = "";
      line.append(thumb);
    }
    const info = node("div", "scan-info");
    // 文案与手机端一致：左侧「上传中 N%」，右侧接收大小 / 总大小。
    info.append(node("strong", "", item.name));
    if (item.done) {
      info.append(node("span", "meta", `上传完成 · 总大小 ${displaySize(item.size)}`));
    } else {
      const metaLine = node("div", "meta scan-meta-line");
      metaLine.append(node("span", "scan-pct", `上传中 ${Math.floor(item.uploaded / item.size * 100)}%`),
        node("span", "", `接收 ${displaySize(item.uploaded)} / 总大小 ${displaySize(item.size)}`));
      info.append(metaLine);
    }
    line.append(info);
    const bar = node("progress", "scan-progress");
    bar.max = item.size;
    bar.value = item.uploaded;
    bar.setAttribute("aria-label", `${item.name} 上传进度`);
    row.append(line, bar);
    return row;
  }));
  const total = $("quick-scan-total");
  total.hidden = !quickScanItems.length;
  if (quickScanItems.length) {
    const size = quickScanItems.reduce((sum, item) => sum + item.size, 0);
    const uploaded = quickScanItems.reduce((sum, item) => sum + item.uploaded, 0);
    total.textContent = `共 ${quickScanItems.length} 个文件 · 已上传 ${displaySize(uploaded)} / 总大小 ${displaySize(size)}`;
  }
  syncModeLock();
}

function renderQuickScanState(scanned) {
  quickScanScanned = Boolean(scanned);
  const badge = $("quick-scan-state");
  badge.textContent = scanned ? "已扫码" : "等待扫码";
  badge.classList.toggle("scanned", Boolean(scanned));
  // 二维码一次性：扫描后失效，点「重新上传」刷新二维码。
  $("quick-qr").classList.toggle("expired", Boolean(scanned));
}

// 扫码上传直连源站：二维码指向直连源（IP），手机页面与分片上传都走直连源；未配置时退回本页域名。
const quickScanOrigin = () => state.limits.direct_origin || location.origin;

async function renewQuickScan() {
  if (!quickScanToken) return;
  try {
    const session = await api(`/api/upload-sessions/${quickScanToken}/renew`, { method: "POST" });
    quickScanToken = session.token;
    quickScanTicket = session.ticket;
    quickScanAborted = false;
    quickScanItems = [];
    renderQuickScanList();
    renderQuickScanState(false);
    $("quick-qr").src = `/api/upload-sessions/${quickScanToken}/qr.svg?url=${encodeURIComponent(`${quickScanOrigin()}/m/${quickScanToken}?t=${quickScanTicket}&e=${session.exp}&s=${session.sig}`)}`;
    // 重新上传刷新二维码时巡检/心跳已停止，需重启。
    stopQuickScan();
    quickScanTimer = setInterval(pollQuickScan, 1200);
    startQuickScanBeat();
    pollQuickScan();
    message("quick-error");
  } catch (error) {
    message("quick-error", error.message);
  }
}

let quickScanPolling = false;
async function pollQuickScan() {
  if (quickScanPolling || !quickScanToken || quickMode() !== "scan" || !quickDialog.open) return;
  quickScanPolling = true;
  const token = quickScanToken;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const known = quickScanItems.flatMap((item, index) => item.cover ? [index] : []).join(",");
    const data = await api(`/api/upload-sessions/${token}?known_covers=${known}`, {signal: controller.signal});
    if (token !== quickScanToken) return;
    quickScanItems = data.items.map((item, index) => ({...item, cover: item.cover || quickScanItems[index]?.cover}));
    renderQuickScanState(data.scanned);
    renderQuickScanList();
  } catch (error) {
    if (token !== quickScanToken || error.name === "AbortError") return;
    message("quick-error", error.message);
    stopQuickScan();
  } finally {
    clearTimeout(timeout);
    quickScanPolling = false;
  }
}

let quickScanBeatTimer = null;

function stopQuickScan() {
  clearInterval(quickScanTimer);
  quickScanTimer = null;
  clearInterval(quickScanBeatTimer);
  quickScanBeatTimer = null;
}

function startQuickScanBeat() {
  clearInterval(quickScanBeatTimer);
  const beat = () => {
    if (quickScanToken) api(`/api/upload-sessions/${quickScanToken}/beat`, { method: "POST" }).catch(() => {});
  };
  beat();
  quickScanBeatTimer = setInterval(beat, 2000);
}

// 页面刷新/离开时通知服务端：手机端据此终止上传并提示重新扫码。
window.addEventListener("pagehide", () => {
  if (quickScanToken && navigator.sendBeacon) {
    navigator.sendBeacon(`/api/upload-sessions/${quickScanToken}/beat`,
      new Blob([JSON.stringify({closed: true})], {type: "application/json"}));
  }
});

function cleanupQuickScan() {
  stopQuickScan();
  if (quickScanToken) {
    api(`/api/upload-sessions/${quickScanToken}`, { method: "DELETE" }).catch(() => {});
  }
  quickScanToken = "";
  quickScanTicket = "";
  quickScanItems = [];
  quickScanAborted = false;
  quickAborted = false;
  renderQuickScanState(false);
  renderQuickScanList();
}

async function startQuickScan() {
  if (quickScanToken) return;
  try {
    const session = await api("/api/upload-sessions", { method: "POST" });
    quickScanToken = session.token;
    quickScanTicket = session.ticket;
    quickScanAborted = false;
    renderQuickScanState(false);
    $("quick-qr").src = `/api/upload-sessions/${quickScanToken}/qr.svg?url=${encodeURIComponent(`${quickScanOrigin()}/m/${quickScanToken}?t=${quickScanTicket}&e=${session.exp}&s=${session.sig}`)}`;
    stopQuickScan();
    quickScanTimer = setInterval(pollQuickScan, 1200);
    startQuickScanBeat();
    pollQuickScan();
  } catch (error) {
    message("quick-error", error.message);
  }
}

let quickScanAborted = false;
let quickAborted = false;

// 上传进行中锁定来源切换与显示「重新上传」按钮。
function uploadingActive() {
  if (quickBusy || quickUploading > 0) return true;
  if (quickMode() === "scan") return !quickScanAborted && quickScanItems.some((item) => !item.done);
  return false;
}

// 所有模式：媒体未就绪（未上传完成/无有效链接/扫码未收齐）不允许开始转录。
function mediaReady() {
  const mode = quickMode();
  if (mode === "scan") return quickScanItems.length > 0 && quickScanItems.every((item) => item.done);
  if (mode === "link") return quickLinkCount > 0;
  if (mode === "library") return quickLibrarySelected.size > 0;
  // 拍摄/录音停止后文件进入上传列表：与本地上传共用就绪判断，标签保持不变。
  if (!fileModes.includes(mode)) return false;
  return quickItems.length > 0 && quickItems.every((_, i) => quickUploads.get(i)?.status === "done");
}

function syncModeLock() {
  const locked = uploadingActive();
  for (const input of quickModeInputs) input.disabled = locked || quickBusy;
  // 「重新上传」：上传中可中断重来；已扫码（二维码已失效）或中断刷新失败时也保留入口。
  const scanRedo = quickMode() === "scan" && (quickScanScanned || quickScanAborted);
  $("quick-reupload").hidden = !(locked || scanRedo);
  syncSubmitState();
}

function syncSubmitState() {
  $("quick-submit").disabled = quickBusy || !mediaReady();
}

function updateQuickMode() {
  const mode = quickMode();
  $("quick-upload-pane").hidden = mode !== "upload";
  $("quick-link-pane").hidden = mode !== "link";
  $("quick-scan-pane").hidden = mode !== "scan";
  $("quick-capture-pane").hidden = mode !== "capture";
  $("quick-record-pane").hidden = mode !== "record";
  $("quick-library-pane").hidden = mode !== "library";
  // 文件列表跟随当前来源标签：拍摄/录音停止后文件就地可见。
  if (fileModes.includes(mode)) $(`quick-${mode}-pane`).append($("quick-list"));
  // 离开拍摄/录音标签即释放设备并丢弃未停止的录制。
  if (mode !== "capture") captureCtl.release();
  if (mode !== "record") recordCtl.release();
  quickDraft = null;
  message("quick-error");
  if (mode === "scan") startQuickScan();
  else stopQuickScan();
  if (mode === "library") loadQuickLibrary();
  syncModeLock();
}
for (const input of quickModeInputs) input.onchange = updateQuickMode;
quickDialog.addEventListener("close", () => {
  readingPicker = null;
  captureCtl.release();
  recordCtl.release();
  cleanupQuickScan();
});

// 「选择音视频」：列出当前分组文件中心里的音频/视频，多选后提交即转录。
async function loadQuickLibrary() {
  const load = ++quickLibraryLoad;
  const list = $("quick-library-list");
  const note = $("quick-library-message");
  if (!quickGroupId) {
    quickLibraryFiles = [];
    quickLibrarySelected.clear();
    list.replaceChildren();
    note.hidden = false;
    note.textContent = quickGroupsReady ? "还没有任务分组，请先在「分组管理」中新建分组。" : "任务分组加载中，请稍候。";
    syncSubmitState();
    return;
  }
  note.hidden = false;
  note.textContent = "正在加载文件中心…";
  list.replaceChildren();
  try {
    const data = await api("/api/files?group=" + encodeURIComponent(quickGroupId));
    if (load !== quickLibraryLoad) return;
    quickLibraryFiles = data.files.filter((file) => file.type === "audio" || file.type === "video");
    // 仅保留仍存在于列表中的选中项。
    const ids = new Set(quickLibraryFiles.map((file) => file.id));
    for (const id of [...quickLibrarySelected]) if (!ids.has(id)) quickLibrarySelected.delete(id);
    renderQuickLibrary();
  } catch (error) {
    if (load !== quickLibraryLoad) return;
    quickLibraryFiles = [];
    quickLibrarySelected.clear();
    list.replaceChildren();
    note.hidden = false;
    note.textContent = "文件中心读取失败：" + error.message;
    syncSubmitState();
  }
}

function renderQuickLibrary() {
  const list = $("quick-library-list");
  const note = $("quick-library-message");
  note.hidden = quickLibraryFiles.length > 0;
  if (!quickLibraryFiles.length) note.textContent = "当前分组的文件中心暂无音视频。";
  list.replaceChildren(...quickLibraryFiles.map((file) => {
    const item = node("li", "quick-library-row");
    const label = node("label", "quick-library-label");
    const checkbox = node("input");
    checkbox.type = "checkbox";
    checkbox.checked = quickLibrarySelected.has(file.id);
    checkbox.disabled = quickBusy;
    checkbox.onchange = () => {
      if (checkbox.checked) quickLibrarySelected.add(file.id);
      else quickLibrarySelected.delete(file.id);
      syncSubmitState();
    };
    const text = node("span", "quick-library-text");
    const kind = file.type === "video" ? "视频" : "音频";
    const size = file.size ? displaySize(file.size) + " · " : "";
    text.append(node("strong", "", file.name), node("span", "meta", kind + " · " + size));
    label.append(checkbox, text);
    item.append(label);
    return item;
  }));
  syncSubmitState();
}

// 拍摄/录音：电脑摄像头/麦克风 + MediaRecorder，停止后作为文件进入上传列表。
function captureMime(kind) {
  if (!window.MediaRecorder) return null;
  const candidates = kind === "video"
    ? ["video/webm;codecs=vp9,opus", "video/webm;codecs=vp8,opus", "video/webm", "video/mp4"]
    : ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"];
  return candidates.find((type) => MediaRecorder.isTypeSupported(type)) || "";
}

function setupCapture(kind, ui) {
  const startBtn = $(ui.start), stopBtn = $(ui.stop), timeLabel = $(ui.time);
  const openBtn = ui.open ? $(ui.open) : null;
  const preview = ui.preview ? $(ui.preview) : null;
  const wave = ui.wave ? $(ui.wave) : null;
  let stream = null, recorder = null, chunks = [], timer = null, startedAt = 0;
  let waveCtx = null, waveAnalyser = null, waveRaf = 0, waveBuf = null;
  const recording = () => Boolean(recorder && recorder.state === "recording");

  // 录音音波图：时域峰值画成竖条，逐帧左移形成滚动波形。
  function stopWave() {
    cancelAnimationFrame(waveRaf);
    waveRaf = 0;
    if (waveCtx) { waveCtx.close().catch(() => {}); waveCtx = null; }
    waveAnalyser = null;
    if (wave) wave.hidden = true;
  }

  function startWave() {
    if (!wave || !stream) return;
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    stopWave();
    waveCtx = new Ctx();
    waveCtx.resume().catch(() => {});
    waveAnalyser = waveCtx.createAnalyser();
    waveAnalyser.fftSize = 1024;
    waveCtx.createMediaStreamSource(stream).connect(waveAnalyser);
    waveBuf = new Uint8Array(waveAnalyser.fftSize);
    // 先显示再量尺寸：hidden 状态下 clientWidth 为 0。
    wave.hidden = false;
    const dpr = window.devicePixelRatio || 1;
    wave.width = Math.max(1, Math.round(wave.clientWidth * dpr));
    wave.height = Math.max(1, Math.round(wave.clientHeight * dpr));
    const ctx = wave.getContext("2d");
    ctx.fillStyle = "#f6faf7";
    ctx.fillRect(0, 0, wave.width, wave.height);
    const bar = Math.max(2, Math.round(2 * dpr));
    const draw = () => {
      waveRaf = requestAnimationFrame(draw);
      waveAnalyser.getByteTimeDomainData(waveBuf);
      let peak = 0;
      for (let i = 0; i < waveBuf.length; i++) peak = Math.max(peak, Math.abs(waveBuf[i] - 128));
      const amp = Math.min(1, (peak / 128) * 2.5);
      const w = wave.width, h = wave.height;
      ctx.drawImage(wave, -bar, 0);
      ctx.fillStyle = "#f6faf7";
      ctx.fillRect(w - bar, 0, bar, h);
      const barH = Math.max(bar, Math.round(amp * (h - 4 * dpr)));
      ctx.fillStyle = "#14624f";
      ctx.fillRect(w - bar, Math.round((h - barH) / 2), bar, barH);
    };
    draw();
  }

  function paint() {
    if (openBtn) openBtn.hidden = Boolean(stream);
    if (preview) preview.hidden = !stream;
    startBtn.hidden = recording() || (kind === "video" && !stream);
    stopBtn.hidden = !recording();
    timeLabel.hidden = !recording();
    // 摄像头开启时弹窗进入全屏拍摄态，并提供镜像/全屏工具。
    if (kind === "video") {
      quickDialog.classList.toggle("camera-open", Boolean(stream));
      $("capture-mirror").hidden = !stream;
      $("capture-fullscreen").hidden = !stream;
    }
    // 拍摄/录音进行中：标题行出现圆圈箭头，放弃后回到可重新选择标签的状态。
    const abandon = $("capture-abandon");
    abandon.hidden = !stream;
    if (stream) {
      const label = kind === "video" ? "放弃拍摄" : "放弃录音";
      abandon.title = label;
      abandon.setAttribute("aria-label", label);
    }
  }

  async function open() {
    message("quick-error");
    try {
      stream = await navigator.mediaDevices.getUserMedia(kind === "video"
        ? { video: { width: { ideal: 1280 } }, audio: true } : { audio: true });
    } catch (error) {
      message("quick-error", error.name === "NotAllowedError"
        ? "浏览器拒绝了摄像头/麦克风权限，请在地址栏允许后重试。"
        : "无法打开摄像头/麦克风，请检查设备是否可用。");
      return false;
    }
    if (preview) {
      // 先显示再绑流播放：display:none 时 play() 会让部分浏览器一直黑屏。
      preview.hidden = false;
      preview.srcObject = stream;
      preview.onloadedmetadata = () => preview.play().catch(() => {});
      preview.play().catch(() => {});
    }
    startWave();
    paint();
    return true;
  }

  function begin() {
    if (!stream || recording()) return;
    const mime = captureMime(kind);
    if (mime === null) {
      message("quick-error", "当前浏览器不支持录制，请改用最新版 Chrome/Edge/Safari。");
      return;
    }
    try {
      recorder = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
    } catch (error) {
      recorder = null;
      message("quick-error", "无法启动录制，请改用最新版 Chrome/Edge/Safari。");
      return;
    }
    chunks = [];
    recorder.ondataavailable = (event) => { if (event.data.size) chunks.push(event.data); };
    recorder.onstop = save;
    recorder.start(1000);
    startedAt = Date.now();
    timeLabel.textContent = "00:00";
    timer = setInterval(() => { timeLabel.textContent = formatDuration((Date.now() - startedAt) / 1000); }, 500);
    paint();
  }

  // 释放设备并丢弃未保存的录制（切换标签/关闭弹窗/保存后）。
  function release() {
    if (recorder) {
      recorder.onstop = null;
      if (recording()) { try { recorder.stop(); } catch (error) { /* 已停止 */ } }
    }
    recorder = null;
    clearInterval(timer);
    timer = null;
    if (stream) { for (const track of stream.getTracks()) track.stop(); stream = null; }
    if (preview) preview.srcObject = null;
    stopWave();
    paint();
  }

  function save() {
    clearInterval(timer);
    timer = null;
    const type = recorder.mimeType || (kind === "video" ? "video/webm" : "audio/webm");
    const blob = new Blob(chunks, { type });
    chunks = [];
    release();
    if (!blob.size) {
      message("quick-error", "录制内容为空，请重试。");
      return;
    }
    const ext = type.includes("mp4") ? "mp4" : type.includes("ogg") ? "ogg" : "webm";
    const now = new Date();
    const pad = (value) => String(value).padStart(2, "0");
    const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`;
    const file = new File([blob], `${kind === "video" ? "拍摄" : "录音"} ${stamp}.${ext}`, { type });
    // 文件进入上传列表并后台上传；保持当前标签，不自动跳回第一个标签。
    addQuickFiles([file]);
  }

  if (openBtn) openBtn.onclick = open;
  startBtn.onclick = async () => {
    if (kind === "audio" && !stream) { if (await open()) begin(); }
    else begin();
  };
  stopBtn.onclick = () => { if (recording()) recorder.stop(); };
  paint();
  return { release };
}

const captureCtl = setupCapture("video", {
  preview: "capture-preview", open: "capture-open",
  start: "capture-start", stop: "capture-stop", time: "capture-time",
});
const recordCtl = setupCapture("audio", { start: "record-start", stop: "record-stop", time: "record-time", wave: "record-wave" });

// 放弃拍摄/录音：释放设备并丢弃未停止的录制，回到可重新选择标签的状态。
$("capture-abandon").onclick = () => { captureCtl.release(); recordCtl.release(); };

// 左右镜像：只翻转预览画面，不影响录制内容；设置在会话内保持。
let captureMirrored = false;
$("capture-mirror").onclick = () => {
  captureMirrored = !captureMirrored;
  $("capture-preview").classList.toggle("mirrored", captureMirrored);
  $("capture-mirror").setAttribute("aria-pressed", String(captureMirrored));
};

// 全屏拍摄：优先整个取景框全屏，旧版 iOS 退回视频原生全屏。
function syncCaptureFullscreen() {
  const active = Boolean(document.fullscreenElement || document.webkitFullscreenElement);
  const button = $("capture-fullscreen");
  button.setAttribute("aria-pressed", String(active));
  button.title = active ? "退出全屏" : "全屏";
  button.setAttribute("aria-label", button.title);
}
$("capture-fullscreen").onclick = async () => {
  const box = document.querySelector("#quick-capture-pane .quick-capture-box");
  if (document.fullscreenElement || document.webkitFullscreenElement) {
    if (document.exitFullscreen) await document.exitFullscreen().catch(() => {});
    else if (document.webkitExitFullscreen) document.webkitExitFullscreen();
    return;
  }
  try {
    if (box.requestFullscreen) await box.requestFullscreen();
    else if (box.webkitRequestFullscreen) box.webkitRequestFullscreen();
    else $("capture-preview").webkitEnterFullscreen?.();
  } catch {
    $("capture-preview").webkitEnterFullscreen?.();
  }
};
document.addEventListener("fullscreenchange", syncCaptureFullscreen);
document.addEventListener("webkitfullscreenchange", syncCaptureFullscreen);

function renderQuickList() {
  $("quick-list").hidden = !quickItems.length;
  $("quick-list").replaceChildren(...quickItems.map((item, index) => {
    const row = node("li", "source-row quick-file-row");
    const info = node("div", "scan-info");
    info.append(node("strong", "", item.name), node("span", "meta", displaySize(item.file.size)));
    const upload = quickUploads.get(index);
    info.append(node("span", "meta", upload?.status === "done" ? "上传完成"
      : upload?.status === "failed" ? `上传失败：${upload.error}`
      : upload?.status === "uploading" ? `上传中 ${Math.floor((upload.uploaded / item.file.size) * 100)}%`
      : "等待上传"));
    const actions = node("div", "scan-controls");
    if (upload?.status === "failed") {
      const retry = node("button", "text-button", "重试");
      retry.type = "button";
      retry.onclick = () => uploadFile(index);
      actions.append(retry);
    }
    const remove = node("button", "text-button", "移除");
    remove.type = "button";
    remove.disabled = quickBusy || quickUploading > 0;
    remove.setAttribute("aria-label", `移除 ${item.name}`);
    remove.onclick = () => {
      quickItems = quickItems.filter((_, i) => i !== index);
      quickDraft = null;
      quickDraftKey = "";
      quickUploads = new Map();
      renderQuickList();
      syncModeLock();
      ensureDraftAndUpload();
    };
    actions.append(remove);
    // 信息与操作同行，进度条单独通栏，与上方拖拽区同宽。
    const line = node("div", "scan-line");
    line.append(info, actions);
    const bar = node("progress", "scan-progress");
    bar.max = item.file.size;
    bar.value = upload?.uploaded || 0;
    bar.setAttribute("aria-label", `${item.name} 上传进度`);
    row.append(line, bar);
    return row;
  }));
}

// 选择文件后即创建草稿并后台上传；上传完成前「开始转录」置灰。
// 拍摄/录音停止后文件留在当前标签后台上传，三种持有文件的模式共用上传流程。
const fileModes = ["upload", "capture", "record"];
async function ensureDraftAndUpload() {
  if (quickBusy || !fileModes.includes(quickMode()) || !quickItems.length) return;
  const key = quickItems.map((item) => `${item.name}:${item.file.size}`).join("|");
  if (!quickDraft || quickDraftKey !== key) {
    try {
      const definition = {
        items: quickItems.map((item) => ({ kind: "file", name: item.name, size: item.file.size, start: 0, end: null })),
        groups: quickItems.map((_, index) => ({ indices: [index], name: "", merge_media: false })),
      };
      const draft = await api(readingPicker ? "/api/reading-uploads" : "/api/jobs", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(definition),
      });
      quickDraft = draft.id;
      quickDraftKey = key;
      quickUploadOrigin = draft.upload_origin || "";
      quickUploadToken = draft.upload_token || "";
      quickUploads = new Map();
    } catch (error) {
      message("quick-error", error.message);
      return;
    }
  }
  uploadNext();
}

function uploadNext() {
  if (quickBusy || !fileModes.includes(quickMode()) || !quickDialog.open) return;
  while (quickUploading < QUICK_UPLOAD_CONCURRENCY) {
    const index = quickItems.findIndex((_, i) => {
      const upload = quickUploads.get(i);
      return !upload || (upload.status !== "done" && upload.status !== "uploading");
    });
    if (index < 0) break;
    uploadFile(index);
  }
}

async function acquireQuickUploadSlot() {
  if (quickUploadSlots < QUICK_UPLOAD_CONCURRENCY) {
    quickUploadSlots += 1;
    return;
  }
  await new Promise(resolve => quickUploadWaiters.push(resolve));
}

function releaseQuickUploadSlot() {
  const next = quickUploadWaiters.shift();
  if (next) next();
  else quickUploadSlots -= 1;
}

async function uploadFile(index) {
  const item = quickItems[index];
  if (!item || !quickDraft) return;
  const previous = quickUploads.get(index);
  const upload = { status: "uploading", uploaded: previous?.uploaded || 0,
    acknowledged: new Set(previous?.acknowledged || []), error: "" };
  quickUploads.set(index, upload);
  quickUploading += 1;
  renderQuickList();
  syncModeLock();
  try {
    const chunkSize = Math.min(QUICK_UPLOAD_CHUNK, state.limits.upload_chunk);
    const offsets = [];
    for (let offset = 0; offset < item.file.size; offset += chunkSize)
      if (!upload.acknowledged.has(offset)) offsets.push(offset);
    let nextOffset = 0;
    const transfer = async () => {
      while (nextOffset < offsets.length) {
        if (quickAborted || !quickDialog.open) throw new Error("已中断上传。");
        const offset = offsets[nextOffset++];
        await acquireQuickUploadSlot();
        try {
          if (quickAborted || !quickDialog.open) throw new Error("已中断上传。");
          const path = `/api/jobs/${quickDraft}/files/${index}`;
          try {
            await uploadPiece(quickUploadOrigin && quickUploadToken ? quickUploadOrigin + path : path,
              item.file, offset, upload.uploaded, item.file.size, "quick-status", chunkSize, quickUploadToken);
          } catch (error) {
            if (!quickUploadOrigin || !(error instanceof TypeError)) throw error;
            quickUploadOrigin = "";
            await uploadPiece(path, item.file, offset, upload.uploaded, item.file.size, "quick-status", chunkSize);
          }
          upload.acknowledged.add(offset);
          upload.uploaded += Math.min(chunkSize, item.file.size - offset);
          renderQuickList();
        } finally {
          releaseQuickUploadSlot();
        }
      }
    };
    const transfers = Math.min(QUICK_UPLOAD_CONCURRENCY, offsets.length);
    const results = await Promise.allSettled(Array.from({length: transfers}, transfer));
    const failure = results.find(result => result.status === "rejected");
    if (failure) throw failure.reason;
    upload.status = "done";
    message("quick-status");
  } catch (error) {
    upload.status = "failed";
    upload.error = error.message;
    message("quick-status");
  } finally {
    quickUploading -= 1;
    renderQuickList();
    syncModeLock();
    uploadNext();
  }
}

function quickLocked(locked) {
  quickBusy = locked;
  for (const id of ["quick-file", "quick-urls", "quick-cancel"]) $(id).disabled = locked;
  for (const input of quickModeInputs) input.disabled = locked;
  for (const input of $("quick-library-list").querySelectorAll("input")) input.disabled = locked;
  $("quick-submit").textContent = locked ? "正在提交…" : readingPicker ? "添加领读音频" : "开始转录";
  renderQuickList();
  syncModeLock();
}

// 「重新上传」：扫码会话通知服务端关闭（手机端巡检后终止）并刷新二维码；本地上传置中断标志停循环。
// 瞬态提示：2s 后自动消失；期间若有新提示则不覆盖清除。
function flashQuickStatus(text) {
  message("quick-status", text);
  setTimeout(() => {
    if ($("quick-status").textContent === text) message("quick-status");
  }, 2000);
}

async function abortQuickUpload() {
  if (quickMode() === "scan" && quickScanToken) {
    await api(`/api/upload-sessions/${quickScanToken}/beat`, {
      method: "POST", headers: {"Content-Type": "application/json"},
      body: JSON.stringify({closed: true, reason: "abort"}),
    }).catch(() => {});
    quickScanAborted = true;
    stopQuickScan();
    // 清空进度条与文件列表，并刷新二维码供重新扫码。
    quickScanItems = [];
    renderQuickScanList();
    await renewQuickScan();
    if (quickScanAborted) {
      // 刷新失败：保留「重新上传」入口供重试。
      quickScanScanned = false;
      $("quick-scan-state").textContent = "已中断";
      $("quick-scan-state").classList.remove("scanned");
      $("quick-qr").classList.add("expired");
    } else {
      flashQuickStatus("已中断手机上传，二维码已刷新，请重新扫码上传。");
    }
  } else {
    quickAborted = true;
  }
  syncModeLock();
}
$("quick-reupload").onclick = abortQuickUpload;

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
  quickDraftKey = "";
  quickUploads = new Map();
  message("quick-error");
  renderQuickList();
  syncModeLock();
  ensureDraftAndUpload();
}

let readingPicker = null;
function openReadingPicker(group, attach) {
  readingPicker = {group, attach};
  return openQuickTask();
}

async function openQuickTask() {
  const picker = typeof readingPicker === "undefined" ? null : readingPicker;
  $("quick-task-title").textContent = picker ? "添加领读音频" : "新建转录任务";
  $("quick-file").multiple = !picker;
  $("quick-dropzone").querySelector?.(".meta")?.replaceChildren(picker ? "请选择一个音频或视频文件" : "可多选 MP3、WAV、M4A、QTA、MP4、MOV 等");
  $("quick-library-pane").querySelector?.(".meta")?.replaceChildren(picker ? "从当前分组选择一个音视频文件。" : "从当前分组的文件中心选择音视频，可多选，选择后直接开始转录。");
  quickItems = [];
  quickDraft = null;
  quickDraftKey = "";
  quickUploads = new Map();
  quickLinkCount = 0;
  quickLibraryFiles = [];
  quickLibrarySelected.clear();
  quickAborted = false;
  cleanupQuickScan();
  quickModeInputs[0].checked = true;
  updateQuickMode();
  $("quick-file").value = "";
  $("quick-urls").value = "";
  quickGroupId = "";
  quickGroupsReady = false;
  $("quick-group-name").textContent = "";
  message("quick-error");
  message("quick-status");
  quickLocked(false);
  quickDialog.showModal();
  try {
    await ensureTaskGroups();
    const data = await api("/api/task-groups");
    // 分组固定为当前选中分组；未选中时取第一个分组，弹窗内不提供切换。
    const shared = picker?.group || window.getSharedGroupId();
    const group = data.task_groups.find(item => item.id === shared) || data.task_groups[0];
    quickGroupId = group?.id || "";
    $("quick-group-name").textContent = group?.name || "";
    quickGroupsReady = true;
  } catch (error) {
    message("quick-error", "任务分组读取失败：" + error.message);
  }
}

async function submitQuick(event) {
  event.preventDefault();
  if (quickBusy) return;
  quickAborted = false;
  if (!mediaReady()) {
    message("quick-error", quickMode() === "scan" ? "请先用手机扫码上传音视频。"
      : quickMode() === "link" ? "请输入有效的下载直链。"
      : quickMode() === "library" ? "请先在文件中心选择音视频。"
      : (quickMode() === "capture" || quickMode() === "record") && !quickItems.length ? "请先停止录制，文件会自动加入上传列表。"
      : "请等待音视频上传完成后再开始转录。");
    return;
  }
  // 分组固定为当前分组：未加载或无分组时阻止提交。
  if (!quickGroupId) {
    message("quick-error", !quickGroupsReady ? "任务分组加载中，请稍候。"
      : "还没有任务分组，请先在「分组管理」中新建分组。");
    return;
  }
  message("quick-error");
  quickLocked(true);
  try {
    if (readingPicker) {
      const mode = quickMode();
      const count = mode === "scan" ? quickScanItems.length : mode === "link" ? quickLinkCount
        : mode === "library" ? quickLibrarySelected.size : quickItems.length;
      if (count !== 1) throw new Error("每篇文档只能添加一个领读音频，请选择一个来源。");
      let source;
      let draft;
      if (mode === "library") {
        const file = quickLibraryFiles.find(item => quickLibrarySelected.has(item.id));
        source = {job_id: file.job_id, index: Number(file.url.match(/\/files\/(\d+)$/)[1])};
      } else if (mode === "link") {
        source = {url: parseMediaLinks($("quick-urls").value.trim(), 0)[0].url};
      } else {
        draft = mode === "scan" ? (await api(`/api/upload-sessions/${quickScanToken}/reading-upload`, {method: "POST"})).id : quickDraft;
        source = {job_id: draft, index: 0};
      }
      await readingPicker.attach(source);
      quickDialog.close();
      if (draft) await api(`/api/jobs/${draft}`, {method: "DELETE"}).catch(() => {});
      return;
    }
    let draftId = quickDraft;
    if (quickMode() === "scan") {
      const committed = await api(`/api/upload-sessions/${quickScanToken}/commit`, { method: "POST" });
      draftId = committed.id;
    } else if (quickMode() === "link") {
      const links = parseMediaLinks($("quick-urls").value.trim(), 0);
      const definition = {
        items: links.map((link) => ({ kind: "link", url: link.url, start: 0, end: null })),
        groups: links.map((_, index) => ({ indices: [index], name: "", merge_media: false })),
      };
      const draft = await api("/api/jobs", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(definition),
      });
      draftId = draft.id;
    } else if (quickMode() === "library") {
      const sources = quickLibraryFiles
        .filter((file) => quickLibrarySelected.has(file.id))
        .map((file) => ({ job_id: file.job_id, index: Number(file.url.match(/\/files\/(\d+)$/)[1]) }));
      const created = await api("/api/jobs/from-media", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sources }),
      });
      draftId = created.id;
    }
    if (!draftId) throw new Error("任务创建失败，请重试。");
    await assignTask(draftId, quickGroupId);
    const job = await api(`/api/jobs/${draftId}/start`, { method: "POST" });
    remember(job);
    quickDialog.close();
    quickItems = [];
    quickDraft = null;
    quickDraftKey = "";
    quickUploads = new Map();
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
$("quick-urls").addEventListener("input", () => {
  quickDraft = null;
  try { quickLinkCount = parseMediaLinks($("quick-urls").value.trim(), 0).length; } catch (error) { quickLinkCount = 0; }
  syncSubmitState();
});
quickDialog.addEventListener("cancel", (event) => { if (quickBusy) event.preventDefault(); });

function historyTask(entry, job, groupId) {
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
  select.add(new Option("未分组", ""));
  for (const group of historyGroups) select.add(new Option(group.name, group.id));
  select.value = groupId || "";
  select.title = select.selectedOptions[0]?.text || "未分组";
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
    line.append(taskFileLine(item.name, item.downloadable ? endpoint + "/files/" + index : "",
      () => openMediaPreview(job, index, item.name)));
    if (!item.downloadable && job.state === "done") line.append(node("span", "history-file-note", "源文件不可下载"));
    mediaList.append(line);
  });
  media.append(items.length ? mediaList : node("p", "meta", "暂无媒体"));

  const text = node("td", "history-text");
  const outputs = node("ul", "history-file-list");
  groups.forEach((group, index) => {
    const line = node("li");
    line.append(taskFileLine(group.name, group.downloadable ? endpoint + "/outputs/" + index : "",
      () => openTextPreview(job, index, group.name)));
    outputs.append(line);
  });
  text.append(outputs);
  if (groups.length > 1 || entry.count > 1) text.append(node("span", "history-file-note", count));

  const status = node("td", "history-status");
  const badge = node("span", "history-task-status", job ? states[job.state] : "记录不可用");
  badge.dataset.state = job?.state || "unknown";
  status.append(badge);

  // 操作列移除：整行点击进详情（交互元素除外）。
  const openDetail = () => { location.hash = "task=" + entry.id; };
  card.addEventListener("click", (event) => {
    if (event.target.closest("button, a, select, input")) return;
    openDetail();
  });
  card.tabIndex = 0;
  card.addEventListener("keydown", (event) => {
    if (event.target !== card) return;
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      openDetail();
    }
  });
  card.append(media, text, status, groupCell, header);
  return card;
}

async function renderHistory(generation) {
  const local = readHistory().filter((entry) => /^[a-f0-9]{32}$/.test(entry.id) && Number.isFinite(entry.created));
  if (state.historySnapshot === null) message("history-feedback", "正在读取任务…");
  try {
    await ensureTaskGroups();
    // 服务端最近任务与本地历史合并：换设备/移动端也能看到已有任务。
    const { jobs, task_groups, members } = await api("/api/jobs/history");
    const merged = new Map();
    for (const job of jobs) {
      merged.set(job.id, { id: job.id, created: job.created, name: job.groups[0]?.name || "转录任务",
        count: job.groups.length, state: job.state });
    }
    for (const entry of local) if (!merged.has(entry.id)) merged.set(entry.id, entry);
    const entries = [...merged.values()].sort((a, b) => b.created - a.created).slice(0, 100);
    historyEntries = entries;
    if (generation !== state.poll) return;
    const snapshot = JSON.stringify([entries, jobs, task_groups, members]);
    if (snapshot !== state.historySnapshot && !draggedTask) {
      historyGroups = task_groups;
      historyMembers = members;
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

// 详情页单表：每个音频一行，含进度条、对应文本与查看/纠错/重试操作。
function itemProgress(item) {
  const bar = node("progress", "task-item-progress");
  bar.setAttribute("aria-label", `${item.name} 转录进度`);
  if (item.state === "done") {
    bar.max = 1;
    bar.value = 1;
  } else if (item.state === "running" && item.parts) {
    bar.max = item.parts;
    bar.value = Math.max(0, (item.part || 1) - 1);
  } else if (item.state === "running") {
    bar.max = 1;
    bar.removeAttribute("value");
  } else {
    bar.max = item.parts || 1;
    bar.value = item.state === "failed" ? Math.max(0, (item.part || 1) - 1) : 0;
    if (item.state === "failed") bar.classList.add("failed");
  }
  return bar;
}

// 媒体元信息（时长/是否视频）按任务+序号缓存，轮询重绘不重复探测。
const taskMetaCache = new Map();

function taskMediaMeta(job, index) {
  const key = `${job.id}:${index}`;
  if (!taskMetaCache.has(key)) {
    taskMetaCache.set(key, api(`/api/jobs/${job.id}/files/${index}/meta`).catch(() => null));
  }
  return taskMetaCache.get(key);
}

function formatDuration(seconds) {
  const total = Math.max(0, Math.round(seconds));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const rest = String(total % 60).padStart(2, "0");
  return hours
    ? `${hours}:${String(minutes).padStart(2, "0")}:${rest}`
    : `${minutes}:${rest}`;
}

// 文件名点击预览；悬浮右侧出现下载按钮。
function taskFileLine(name, url, onPreview) {
  const line = node("div", "task-file-line");
  const label = node("button", "task-file-name task-preview-name", name);
  label.type = "button";
  label.title = url ? `预览 ${name}` : name;
  label.disabled = !url;
  label.onclick = onPreview;
  line.append(label);
  if (url) {
    const download = node("a", "task-download", "下载");
    download.href = window.directMediaUrl(url);
    download.download = name;
    download.title = `下载 ${name}`;
    download.setAttribute("aria-label", `下载 ${name}`);
    line.append(download);
  }
  return line;
}

const taskPreviewDialog = $("task-preview-dialog");

const AUDIO_EXT = /\.(mp3|m4a|m4b|aac|wav|flac|ogg|oga|opus|amr|wma|qta|aiff?|wv)$/i;

// 文件中心打开的预览附带删除入口；任务详情页打开的不显示（详情页另有删除任务）。
let previewDelete = null;
function setPreviewDelete(job, name, deletable) {
  previewDelete = deletable ? {job, name} : null;
  $("task-preview-delete").hidden = !deletable;
}

// 自定义音频播放器：录音 WebM 等容器头部不含时长，原生控件会显示 0:00/0:00。
// 用 ffprobe 探测到的时长作总时长， currentTime 驱动进度，保证时长与进度条正确。
function createAudioPlayer(src, knownDuration) {
  const wrap = node("div", "audio-player");
  const audio = document.createElement("audio");
  audio.preload = "metadata";
  audio.src = src;
  const playIcon = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg>';
  const pauseIcon = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M6 5h4v14H6zM14 5h4v14h-4z"/></svg>';
  const play = node("button", "audio-play");
  play.type = "button";
  play.innerHTML = playIcon;
  play.setAttribute("aria-label", "播放");
  const current = node("span", "audio-time", "0:00");
  const seek = node("input", "audio-seek");
  seek.type = "range";
  seek.min = "0";
  seek.step = "0.1";
  seek.value = "0";
  seek.setAttribute("aria-label", "播放进度");
  const total = node("span", "audio-time", "0:00");
  let duration = 0;
  let seeking = false;
  const applyDuration = (value) => {
    if (!(value > 0) || !isFinite(value)) return;
    duration = value;
    seek.max = String(duration);
    total.textContent = formatDuration(duration);
  };
  applyDuration(knownDuration);
  audio.addEventListener("loadedmetadata", () => applyDuration(audio.duration));
  audio.addEventListener("durationchange", () => applyDuration(audio.duration));
  audio.addEventListener("timeupdate", () => {
    current.textContent = formatDuration(audio.currentTime);
    if (!seeking) seek.value = String(duration ? Math.min(audio.currentTime, duration) : audio.currentTime);
  });
  const setPlaying = (playing) => {
    play.innerHTML = playing ? pauseIcon : playIcon;
    play.setAttribute("aria-label", playing ? "暂停" : "播放");
  };
  audio.addEventListener("play", () => setPlaying(true));
  audio.addEventListener("pause", () => setPlaying(false));
  audio.addEventListener("ended", () => setPlaying(false));
  play.onclick = () => { if (audio.paused) audio.play().catch(() => {}); else audio.pause(); };
  seek.addEventListener("input", () => {
    seeking = true;
    current.textContent = formatDuration(Number(seek.value));
  });
  seek.addEventListener("change", () => {
    audio.currentTime = Number(seek.value);
    seeking = false;
  });
  wrap.append(audio, play, current, seek, total);
  return wrap;
}

async function openMediaPreview(job, index, name, deletable = false) {
  $("task-preview-title").textContent = name;
  setPreviewDelete(job, name, deletable);
  const probe = await taskMediaMeta(job, index);
  // 音频用自定义播放器（探测时长兜底），视频用原生控件；探测失败时按扩展名兜底。
  const isVideo = probe ? probe.video : !AUDIO_EXT.test(name);
  const src = window.directMediaUrl(`/api/jobs/${job.id}/files/${index}?preview=1`);
  let player;
  if (isVideo) {
    player = document.createElement("video");
    player.controls = true;
    player.preload = "metadata";
    player.playsInline = true;
    player.src = src;
  } else {
    player = createAudioPlayer(src, probe?.duration || 0);
  }
  $("task-preview-body").replaceChildren(player);
  taskPreviewDialog.showModal();
  // 焦点落在弹窗本身，避免自动聚焦删除按钮出现选中描边。
  taskPreviewDialog.focus();
}

async function openTextPreview(job, position, name, deletable = false) {
  $("task-preview-title").textContent = name;
  setPreviewDelete(job, name, deletable);
  const pre = node("pre", "task-preview-text", "正在加载…");
  $("task-preview-body").replaceChildren(pre);
  taskPreviewDialog.showModal();
  taskPreviewDialog.focus();
  try {
    const response = await fetch(window.directMediaUrl(`/api/jobs/${job.id}/outputs/${position}?preview=1`));
    if (!response.ok) throw new Error(`加载失败（${response.status}）`);
    pre.textContent = await response.text();
  } catch (error) {
    pre.textContent = error.message;
  }
}
// 图片预览：弹窗内展示，不新开页面，也不提供删除入口。
async function openImagePreview(url, name) {
  $("task-preview-title").textContent = name;
  setPreviewDelete(null, name, false);
  const img = document.createElement("img");
  img.src = window.directMediaUrl(url);
  img.alt = name;
  $("task-preview-body").replaceChildren(img);
  taskPreviewDialog.showModal();
  taskPreviewDialog.focus();
}

$("task-preview-close").onclick = () => taskPreviewDialog.close();
taskPreviewDialog.onclose = () => {
  const player = $("task-preview-body").querySelector("video, audio");
  if (player) player.pause();
  previewDelete = null;
  $("task-preview-delete").hidden = true;
};

// 删除任务使用自定义确认弹窗（非浏览器默认 confirm）；文件中心预览删除共用确认。
const deleteTaskDialog = $("delete-task-dialog");
let pendingDelete = null, deleteOrigin = "task";
$("delete-task").onclick = () => {
  const job = visibleJob;
  if (!job) return;
  pendingDelete = job;
  deleteOrigin = "task";
  $("delete-task-message").textContent = `删除任务「${job.items[0]?.name || job.id}」及其媒体文件？`;
  deleteTaskDialog.showModal();
};
$("task-preview-delete").onclick = () => {
  if (!previewDelete) return;
  pendingDelete = previewDelete.job;
  deleteOrigin = "file-center";
  $("delete-task-message").textContent = `删除「${previewDelete.name}」？其所属转录任务的全部文件将一并删除。`;
  deleteTaskDialog.showModal();
};
$("delete-task-cancel").onclick = () => deleteTaskDialog.close();
$("delete-task-confirm").onclick = async () => {
  const job = pendingDelete;
  if (!job) return deleteTaskDialog.close();
  const button = $("delete-task-confirm");
  button.disabled = true;
  try {
    await api(`/api/jobs/${job.id}`, { method: "DELETE" });
    try {
      localStorage.setItem(historyKey, JSON.stringify(readHistory().filter(entry => entry.id !== job.id)));
    } catch (error) { /* 本地历史可选 */ }
    deleteTaskDialog.close();
    if (deleteOrigin === "file-center") {
      taskPreviewDialog.close();
      window.refreshFileCenter?.();
    } else {
      location.hash = "history";
    }
  } catch (error) {
    deleteTaskDialog.close();
    message("task-message", error.message);
  } finally {
    button.disabled = false;
    pendingDelete = null;
  }
};

function taskMediaRow(job, item, index) {
  const row = node("tr");
  const audio = node("td", "task-audio");
  const media = node("div", "task-media");
  const info = node("div", "task-media-info");
  info.append(taskFileLine(item.name, item.downloadable ? `/api/jobs/${job.id}/files/${index}` : "",
    () => openMediaPreview(job, index, item.name)));
  // 媒体列：时长 · 大小；视频另显示首帧缩略图（异步探测后补齐）。
  const sizeText = item.size ? `大小 ${displaySize(item.size)}` : "";
  const meta = node("span", "meta task-media-meta", sizeText);
  meta.hidden = !sizeText;
  info.append(meta);
  media.append(info);
  audio.append(media);
  if (item.downloadable) {
    taskMediaMeta(job, index).then((probe) => {
      if (!probe) return;
      const durationText = probe.duration ? `时长 ${formatDuration(probe.duration)}` : "";
      meta.textContent = [durationText, sizeText].filter(Boolean).join(" · ");
      meta.hidden = !meta.textContent;
      if (probe.video) {
        const cover = node("img", "task-cover");
        cover.src = window.directMediaUrl(`/api/jobs/${job.id}/files/${index}/cover`);
        cover.alt = "";
        cover.loading = "lazy";
        cover.onerror = () => cover.remove();
        media.prepend(cover);
      }
    });
  }

  // 文本列：转录完成前显示进度条，完成后显示输出文本。
  const text = node("td", "task-text");
  const outputs = job.groups.map((group, position) => ({group, position}))
    .filter(({group}) => group.indices.includes(index));
  if (item.state !== "done") {
    text.append(itemProgress(item));
    if (item.parts) text.append(node("span", "meta", `${item.part || 0} / ${item.parts} 段`));
  } else if (!outputs.length) {
    text.append(node("span", "meta", "暂无输出"));
  } else {
    for (const {group, position} of outputs) {
      const line = node("div", "task-output-line");
      line.append(taskFileLine(group.name, group.downloadable ? `/api/jobs/${job.id}/outputs/${position}` : "",
        () => openTextPreview(job, position, group.name)));
      if (group.state === "done" && Number.isFinite(group.chars)) {
        line.append(node("span", "meta", `字数 ${group.chars.toLocaleString("zh-CN")}`));
      }
      if (group.indices.length > 1) line.append(node("span", "meta", `合并 ${group.indices.length} 个来源`));
      if (group.state !== "done") line.append(node("span", "meta", states[group.state]));
      if (group.error) line.append(node("span", "error", group.error));
      text.append(line);
    }
  }

  const status = node("td", "task-status");
  const badge = node("span", "task-state", states[item.state]);
  badge.dataset.state = item.state;
  status.append(badge);
  if (item.error) status.append(node("span", "error", item.error));

  // flex 布局放在单元格内的 div 上：td 保持 table-cell，vertical-align 才能垂直居中。
  const actionsCell = node("td", "task-actions-cell");
  const actions = node("div", "task-actions");
  const done = outputs.find(({group}) => group.state === "done");
  const openOutput = async (button, correct) => {
    button.disabled = true;
    try {
      const doc = await api(`/api/jobs/${job.id}/outputs/${done.position}/document`, { method: "POST" });
      if (location.hash === `#task=${job.id}`) location.hash = `doc=${doc.id}${correct ? "&correct=1" : ""}`;
    } catch (error) {
      message("task-message", error.message);
    } finally {
      button.disabled = false;
    }
  };
  const view = node("button", "button secondary", "查看文档");
  view.type = "button";
  view.disabled = !done;
  view.title = done ? "查看文本文档" : "转录完成后可查看";
  view.onclick = () => openOutput(view, false);
  const correct = node("button", "button secondary", "纠错");
  correct.type = "button";
  correct.disabled = !done;
  correct.title = done ? "前往文本纠错" : "转录完成后可纠错";
  correct.onclick = () => openOutput(correct, true);
  actions.append(view, correct);
  if (item.state === "failed") {
    const retry = node("button", "button secondary", "重试");
    retry.type = "button";
    retry.title = "重试本任务中失败的来源";
    retry.onclick = async () => {
      retry.disabled = true;
      try {
        await api(`/api/jobs/${job.id}/retry`, { method: "POST" });
        if (location.hash === `#task=${job.id}`) route();
      } catch (error) {
        message("task-message", error.message);
      } finally {
        retry.disabled = false;
      }
    };
    actions.append(retry);
  }
  actionsCell.append(actions);
  row.append(audio, text, status, actionsCell);
  return row;
}

let visibleJob = null;

function renderJob(job) {
  remember(job);
  visibleJob = job;
  message("task-message", job.message);
  const ready = job.groups.filter((group) => group.state === "done").length;
  message("task-count", `已生成 ${ready} / ${job.groups.length} 份文件`);
  const active = ["queued", "running"].includes(job.state);
  $("retry").hidden = !["partial", "failed"].includes(job.state);
  const merged = job.state === "done" && Boolean(job.merged_doc);
  // 仅多个视频且多个文本文件时提供合并入口。
  const multi = job.items.length > 1 && job.groups.length > 1;
  $("merge-document").hidden = job.state !== "done" || merged || !multi;
  $("merge-reorder").hidden = !merged;
  $("merge-view").hidden = !merged;
  $("task-rows").replaceChildren(...job.items.map((item, index) => taskMediaRow(job, item, index)));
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
  const isDictionary = /^dictionary(?:\?manage=[a-f0-9-]+)?$/.test(destination);
  const isDocument = /^doc=[a-f0-9]{32}(?:-\d+)?(?:&correct=1)?$/.test(destination);
  const isActivities = destination === "activities";
  const isDocumentCenter = destination === "documents";
  const isOrgManagement = destination === "orgs" && !$("orgs-link").hidden;
  const isOrgMembers = destination === "org-members";
  const isOrgs = isOrgManagement || isOrgMembers;
  const taskSection = history || Boolean(id);
  // 未匹配的地址仍落到工作台首页。
  const isLibrary = !taskSection && !isDictionary && !isDocument && !isActivities && !isDocumentCenter && !isOrgs;
  $("activities-panel").hidden = !isActivities;
  $("history").hidden = !history;
  $("task").hidden = !id;
  $("dictionary").hidden = !isDictionary;
  $("library").hidden = !isLibrary;
  $("document-center").hidden = !isDocumentCenter;
  $("orgs").hidden = !isOrgs;
  for (const panel of ["document-fields", "document-top-actions", "document-editor", "document-sidebar", "sidebar-resizer", "version-tabs"]) {
    $(panel).hidden = !isDocument;
  }
  document.body.classList.toggle("document-page", isDocument);
  for (const [link, current] of [
    ["dictionary-link", isDictionary], ["activities-link", isActivities], ["history-link", taskSection],
    ["directory-library-link", isLibrary], ["directory-documents-link", isDocumentCenter], ["orgs-link", isOrgManagement], ["org-members-link", isOrgMembers],
  ]) {
    if (current) $(link).setAttribute("aria-current", "page");
    else $(link).removeAttribute("aria-current");
  }
  // 顶栏快捷入口图标同步当前页高亮。
  const quickCurrent = { library: isLibrary, dictionary: isDictionary, activities: isActivities,
    history: taskSection, documents: isDocumentCenter };
  for (const link of document.querySelectorAll("#topbar-quick [data-nav]")) {
    if (quickCurrent[link.dataset.nav]) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
  state.poll++;
  state.visibleJob = null;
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
    $("retry").hidden = true;
    $("merge-document").hidden = true;
    $("merge-reorder").hidden = true;
    $("merge-view").hidden = true;
    visibleJob = null;
    $("task-rows").replaceChildren();
    message("task-count");
    message("task-message", "正在读取任务…");
    pollJob(id, state.poll);
  }
}

$("history-new-task").onclick = openQuickTask;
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
// 合并顺序弹窗：上移/下移调整转录先后，确认后合并或更新已合并文档。
const mergeOrderDialog = $("merge-order-dialog");
let mergeOrderJob = null;
let mergeOrderExisting = false;
let mergeOrder = [];

function renderMergeOrder() {
  $("merge-order-list").replaceChildren(...mergeOrder.map((position, row) => {
    const item = node("li", "merge-order-row");
    item.append(node("span", "merge-order-name", mergeOrderJob.groups[position].name));
    const up = node("button", "text-button", "上移");
    up.type = "button";
    up.disabled = row === 0;
    up.onclick = () => {
      [mergeOrder[row - 1], mergeOrder[row]] = [mergeOrder[row], mergeOrder[row - 1]];
      renderMergeOrder();
    };
    const down = node("button", "text-button", "下移");
    down.type = "button";
    down.disabled = row === mergeOrder.length - 1;
    down.onclick = () => {
      [mergeOrder[row + 1], mergeOrder[row]] = [mergeOrder[row], mergeOrder[row + 1]];
      renderMergeOrder();
    };
    item.append(up, down);
    return item;
  }));
}

function openMergeOrder(job, existing) {
  mergeOrderJob = job;
  mergeOrderExisting = existing;
  mergeOrder = existing && Array.isArray(job.merge_order)
    ? [...job.merge_order]
    : job.groups.map((group, index) => index);
  $("merge-order-title").textContent = existing ? "调整合并顺序" : "合并为一篇文档";
  $("merge-order-submit").textContent = existing ? "保存顺序" : "合并";
  renderMergeOrder();
  message("merge-order-error");
  mergeOrderDialog.showModal();
}

$("merge-document").onclick = () => {
  if (visibleJob) openMergeOrder(visibleJob, false);
};
$("merge-reorder").onclick = () => {
  if (visibleJob) openMergeOrder(visibleJob, true);
};
$("merge-view").onclick = () => {
  if (visibleJob?.merged_doc) location.hash = `doc=${visibleJob.merged_doc}`;
};
$("merge-order-cancel").onclick = () => mergeOrderDialog.close();
$("merge-order-form").onsubmit = async event => {
  event.preventDefault();
  if (!mergeOrderJob) return;
  const submit = $("merge-order-submit");
  submit.disabled = true;
  try {
    const result = await api(`/api/jobs/${mergeOrderJob.id}/merge-document`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({order: mergeOrder}),
    });
    mergeOrderDialog.close();
    if (!mergeOrderExisting) {
      location.hash = `doc=${result.id}`;
    } else {
      message("task-message", "合并顺序已更新。");
      if (location.hash === `#task=${mergeOrderJob.id}`) route();
    }
  } catch (error) {
    message("merge-order-error", error.message);
  } finally {
    submit.disabled = false;
  }
};
window.addEventListener("hashchange", route);

document.body.classList.add("document-open");
api("/api/config").then((result) => { state.limits = result; })
  .catch(() => { /* The initial upload defaults remain available. */ })
  .finally(route);
setInterval(() => api("/api/config").then((result) => { state.limits = result; }).catch(() => {}), 60 * 60 * 1000);
