"use strict";
const token = location.pathname.split("/").filter(Boolean).pop();
// 二维码链接签名随请求头携带：服务端校验防伪造/防重放。
const linkParams = new URLSearchParams(location.search);
const linkHeaders = {
  "X-Upload-T": linkParams.get("t") || "",
  "X-Upload-E": linkParams.get("e") || "",
  "X-Upload-S": linkParams.get("s") || "",
};
// 小分片缩短弱网下确认与重传的等待，避免三路各积压 1MB。
const SLOT = 256 * 1024;
const CONC = 3;
const SLOT_RETRIES = 4;

function formatSize(bytes) {
  if (bytes >= 1024 * 1024 * 1024) return (bytes / 1024 / 1024 / 1024).toFixed(2) + " GB";
  if (bytes >= 1024 * 1024) return (bytes / 1024 / 1024).toFixed(1) + " MB";
  if (bytes >= 1024) return (bytes / 1024).toFixed(1) + " KB";
  return bytes + " B";
}

const list = document.getElementById("list");
const fatal = document.getElementById("fatal");
const picker = document.getElementById("file");
const memoPicker = document.getElementById("memo-file");
const pickLabel = document.querySelector("label.pick");
const memoLabel = document.querySelector('label[for="memo-file"]');
const chatPicker = document.getElementById("chat-file");
const chatLabel = document.getElementById("chat-pick");
const wechatHelp = document.getElementById("wechat-help");
// 微信内打开：文件选择菜单自带「从聊天记录中选择」，用不带 accept 限制的入口触发；
// 选完后按类型/扩展名校验（见 isMediaFile）。
if (/MicroMessenger/i.test(navigator.userAgent)) {
  chatLabel.hidden = false;
  wechatHelp.textContent = "点上方按钮，在选择菜单里选「从聊天记录中选择」；若无此选项，可长按聊天里的视频「保存视频」，再从相册选择。";
} else {
  wechatHelp.textContent = "微信聊天里的视频：先在微信里长按视频「保存视频」，再回到本页从相册选择。";
}
wechatHelp.hidden = false;
const doneDialog = document.getElementById("done-dialog");
const debugLog = document.getElementById("debug-log");

// 开发阶段排查日志：打印在进度条下方的日志面板。
function log(message) {
  const now = new Date();
  const stamp = now.toTimeString().slice(0, 8) + "." + String(now.getMilliseconds()).padStart(3, "0");
  debugLog.append(`${stamp} ${message}\n`);
  while (debugLog.childNodes.length > 400) debugLog.removeChild(debugLog.firstChild);
  debugLog.scrollTop = debugLog.scrollHeight;
}
log(`页面加载 token=${token.slice(0, 8)}… ua=${navigator.userAgent.slice(0, 60)}`);

let uploading = 0;
let halted = false;
const activeUploads = new Set();
let pollTimer = null;
let finished = 0;
let failed = 0;
let selected = 0;
let totalBytes = 0;
const entries = [];
const pendingItems = [];

window.addEventListener("beforeunload", event => {
  if (uploading > 0) { event.preventDefault(); event.returnValue = ""; }
});

function syncPicker() {
  const busy = uploading > 0;
  picker.disabled = busy;
  memoPicker.disabled = busy;
  chatPicker.disabled = busy;
  pickLabel.classList.toggle("disabled", busy);
  memoLabel.classList.toggle("disabled", busy);
  chatLabel.classList.toggle("disabled", busy);
}

function updateTitle() {
  if (uploading > 0) {
    const received = entries.reduce((sum, entry) => sum + entry.received, 0);
    const pct = totalBytes ? Math.floor(received / totalBytes * 100) : 0;
    document.title = `⏫ ${pct}% 上传中`;
  } else if (selected && failed > 0 && finished + failed === selected) {
    document.title = "⚠️ 部分上传失败";
  } else if (selected && finished === selected) {
    document.title = "✅ 上传完成";
  } else {
    document.title = "上传音视频";
  }
}

let doneShown = false;
// 上传完成：弹出完成弹窗并结束巡检——手机端使命结束，电脑端后续操作不再同步到本页。
function maybeFinish() {
  updateTitle();
  syncPicker();
  if (!selected || uploading > 0 || failed > 0 || !entries.every(entry => entry.done)) return;
  if (doneShown) return;
  doneShown = true;
  clearInterval(pollTimer);
  pollTimer = null;
  for (const controller of activeUploads) controller.abort();
  activeUploads.clear();
  queue.length = 0;
  doneDialog.showModal();
}
document.getElementById("done-close-page").onclick = () => {
  try { window.close(); } catch (error) { /* 浏览器拒绝关闭 */ }
  setTimeout(() => {
    if (!window.closed) {
      document.getElementById("done-hint").textContent = "浏览器不允许自动关闭，请手动关闭本页。";
    }
  }, 300);
};
document.getElementById("done-stay").onclick = () => doneDialog.close();

function showFatal(text) {
  fatal.hidden = false;
  fatal.textContent = text;
}

function row(name) {
  const item = document.createElement("li");
  const thumb = document.createElement("img");
  thumb.className = "thumb";
  thumb.alt = "";
  thumb.hidden = true;
  const body = document.createElement("div");
  body.className = "row-body";
  const title = document.createElement("div");
  title.className = "name";
  title.textContent = name;
  const state = document.createElement("div");
  state.className = "state";
  const bar = document.createElement("progress");
  bar.max = 1;
  bar.value = 0;
  body.append(title, state, bar);
  item.append(thumb, body);
  list.append(item);
  const entry = {state, bar, item, thumb, slots: new Map(), pending: new Map(), received: 0, sent: 0};
  entries.push(entry);
  return entry;
}

// 视频首帧封面：本地解码抽帧，填充选择框与文件行缩略图。
function makeCover(file) {
  return new Promise(resolve => {
    if (!file.type.startsWith("video/")) return resolve(null);
    const url = URL.createObjectURL(file);
    const video = document.createElement("video");
    video.muted = true;
    video.playsInline = true;
    video.preload = "auto";
    let settled = false;
    const finish = value => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      URL.revokeObjectURL(url);
      video.remove();
      resolve(value);
    };
    const capture = () => {
      try {
        const canvas = document.createElement("canvas");
        const width = 320;
        canvas.width = width;
        canvas.height = Math.max(1, Math.round((video.videoHeight || 180) * width / (video.videoWidth || 320)));
        canvas.getContext("2d").drawImage(video, 0, 0, canvas.width, canvas.height);
        finish(canvas.toDataURL("image/jpeg", 0.72));
      } catch (error) {
        finish(null);
      }
    };
    const timer = setTimeout(() => finish(null), 8000);
    video.onloadeddata = () => {
      try { video.currentTime = Math.min(0.1, (video.duration || 2) / 2); } catch (error) { /* 直接抽当前帧 */ }
      setTimeout(capture, 1500);
    };
    video.onseeked = capture;
    video.ontimeupdate = capture;
    if (video.requestVideoFrameCallback) video.requestVideoFrameCallback(() => capture());
    video.onerror = () => finish(null);
    video.src = url;
    // iOS Safari 需实际播放才解码帧：静音播放后立即抽帧并暂停。
    video.play().then(() => setTimeout(() => { capture(); video.pause(); }, 300)).catch(() => {});
  });
}

function sendCover(entry) {
  if (!entry.cover || entry.index === undefined || entry.coverSent) return;
  entry.coverSent = true;
  fetch(`/m/${token}/cover`, {
    method: "POST", headers: {"Content-Type": "application/json", ...linkHeaders},
    body: JSON.stringify({index: entry.index, data: entry.cover}),
  }).catch(() => {});
}

function applyCover(entry, data) {
  if (!data) return;
  entry.cover = data;
  entry.thumb.src = data;
  entry.thumb.hidden = false;
  entry.item.classList.add("has-thumb");
  sendCover(entry);
  if (!pickLabel.classList.contains("has-cover")) {
    pickLabel.style.backgroundImage = `url("${data}")`;
    pickLabel.classList.add("has-cover");
    log("已生成视频首帧封面并填充选择框");
  }
}

// 进度以服务端确认接收的字节为准（与电脑端一致），不含在途未确认字节。
function paint(entry) {
  const received = Math.min(entry.received, entry.size);
  entry.bar.max = entry.size;
  entry.bar.value = received;
  if (received >= entry.size && entry.done) {
    entry.state.className = "state done";
    entry.state.textContent = `上传完成 · 总大小 ${formatSize(entry.size)}`;
  } else {
    // 左侧「上传中 N%」，右侧接收大小 / 总大小，与电脑端一致。
    entry.state.className = "state uploading";
    const pct = document.createElement("span");
    pct.className = "pct";
    pct.textContent = `上传中 ${Math.floor(received / entry.size * 100)}%`;
    const receivedText = document.createElement("span");
    receivedText.textContent = `接收 ${formatSize(received)} / 总大小 ${formatSize(entry.size)}`;
    entry.state.replaceChildren(pct, receivedText);
  }
}

// PUT 响应和状态轮询都能确认分片。即使浏览器迟迟不交付响应，也能释放并发名额。
async function sendSlot(entry, slot) {
  const start = slot * SLOT;
  const end = Math.min(start + SLOT, entry.size);
  const controller = new AbortController();
  const started = performance.now();
  const confirmed = new Promise(resolve => entry.pending.set(slot, resolve));
  activeUploads.add(controller);
  const timer = setTimeout(() => controller.abort(), 180000);
  try {
    log(`分片开始 offset=${start} size=${end - start}`);
    const request = fetch(`/m/${token}/files/${entry.index}`, {
      method: "PUT", headers: {...linkHeaders, "Upload-Offset": String(start)},
      body: entry.file.slice(start, end), signal: controller.signal,
    }).then(async response => {
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || `上传失败（${response.status}）`);
      if (data.offset !== end || !Number.isSafeInteger(data.received)) throw new Error("上传响应无效。");
      return {received: data.received, via: response.headers.get("Server-Timing") || "PUT"};
    });
    const result = await Promise.race([request, confirmed]);
    entry.received = Math.max(entry.received, result.received);
    log(`分片确认 offset=${start} 耗时=${((performance.now() - started) / 1000).toFixed(2)}s 来源=${result.via}`);
  } finally {
    clearTimeout(timer);
    entry.pending.delete(slot);
    activeUploads.delete(controller);
    controller.abort();
  }
}

function syncReceived(item) {
  const entry = entries.find(candidate => candidate.index === item.index);
  if (!entry || entry.size !== item.size) return;
  entry.received = Math.max(entry.received, item.received);
  const complete = item.received === item.size;
  for (const [slot, confirm] of entry.pending) {
    const start = slot * SLOT;
    const end = Math.min(start + SLOT, entry.size);
    if (complete || item.ranges.some(([low, high]) => low <= start && high >= end)) {
      confirm({received: item.received, via: "状态轮询"});
    }
  }
  if (complete) entry.done = true;
  paint(entry);
}

async function runSlot(entry, slot) {
  const record = entry.slots.get(slot);
  for (let attempt = 0; ; attempt += 1) {
    if (entry.done || halted) return;
    try {
      await sendSlot(entry, slot);
      record.acked = true;
      record.sent = 0;
      paint(entry);
      return;
    } catch (error) {
      // 会话已提交收尾：中止的重传静默结束，不算失败。
      if (entry.done || halted) return;
      log(`分片失败 offset=${slot * SLOT} 第${attempt + 1}次：${error.message}`);
      if (attempt + 1 > SLOT_RETRIES) throw error;
      entry.state.className = "state";
      entry.state.textContent = `${error.message}（第 ${attempt + 1} 次重试）`;
      await new Promise(resolve => setTimeout(resolve, 1000 * 2 ** attempt));
    }
  }
}

const queue = [];
let running = 0;
function pump() {
  while (!halted && running < CONC && queue.length) {
    const task = queue.shift();
    running += 1;
    task.run().finally(() => { running -= 1; pump(); });
  }
}

function halt(message) {
  if (halted) return;
  halted = true;
  clearInterval(pollTimer);
  for (const controller of activeUploads) controller.abort();
  activeUploads.clear();
  queue.length = 0;
  uploading = 0;
  for (const entry of entries) {
    if (!entry.done) {
      entry.state.className = "state error";
      entry.state.textContent = "上传已终止";
      entry.bar.value = 0;
    }
  }
  syncPicker();
  document.getElementById("halt-message").textContent = message;
  document.getElementById("halt-overlay").hidden = false;
  log(`上传终止：${message}`);
}

// 心跳巡检：电脑端弹窗关闭/刷新（心跳停止）或会话作废时终止本页上传。
let haltGrace = 0;
let polling = false;
function startPoll() {
  clearInterval(pollTimer);
  pollTimer = setInterval(async () => {
    if (halted || polling) return;
    const allDone = entries.length > 0 && entries.every(entry => entry.done);
    // 已全部完成：会话被电脑端提交删除属正常收尾，展示完成提示而非终止。
    if (allDone && uploading === 0) {
      clearInterval(pollTimer);
      maybeFinish();
      return;
    }
    polling = true;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    try {
      const response = await fetch(`/m/${token}/status`, {headers: linkHeaders, signal: controller.signal});
      if (!response.ok) {
        // 电脑端可能在最后一片确认前就提交：留 8s 宽限等待在途分片收尾。
        if (!haltGrace) haltGrace = Date.now() + 8000;
        if (Date.now() > haltGrace) halt("上传会话已结束或过期，请在电脑端重新扫码上传。");
        return;
      }
      haltGrace = 0;
      const data = await response.json();
      // 以服务端确认接收进度刷新本页进度（与电脑端同源）。
      // 服务端已收齐即视为完成：末片确认丢失也不影响完成弹窗。
      data.items.forEach(syncReceived);
      updateTitle();
      if (entries.length && entries.every((entry) => entry.done)) maybeFinish();
      // 电脑端已提交：以服务端状态为准收尾（末片确认丢失/重传也不误报终止）。
      if (data.committed) {
        clearInterval(pollTimer);
        maybeFinish();
        return;
      }
      if (data.desktop_alive === false) {
        halt(data.closed_reason === "abort"
          ? "电脑端已中断本次上传，二维码已刷新，请直接扫描电脑端新二维码重新上传。"
          : "电脑端页面已关闭或刷新，本次上传已终止。请在电脑端重新打开「扫码上传」获取新二维码。");
      }
    } catch (error) { /* 网络抖动忽略，下次巡检再判 */ }
    finally { clearTimeout(timeout); polling = false; }
  }, 2000);
}

async function upload(file, entry, index) {
  if (halted) return;
  uploading += 1;
  syncPicker();
  updateTitle();
  entry.file = file;
  entry.size = file.size;
  entry.state.className = "state";
  entry.state.textContent = "准备上传…";
  try {
    if (index === undefined) {
      const created = await fetch(`/m/${token}/items`, {
        method: "POST", headers: {"Content-Type": "application/json", ...linkHeaders},
        body: JSON.stringify({name: file.name, size: file.size}),
      });
      if (!created.ok) throw new Error((await created.json().catch(() => null))?.error || `申报失败（${created.status}）`);
      index = (await created.json()).index;
      log(`申报成功 name=${file.name} size=${file.size} index=${index}`);
    } else {
      log(`续传 name=${file.name} index=${index} 已收=${formatSize(entry.received)}`);
    }
    entry.index = index;
    sendCover(entry);
    const slots = Math.ceil(file.size / SLOT);
    const tasks = [];
    for (let slot = 0; slot < slots; slot += 1) {
      if (entry.slots.get(slot)?.acked) continue;
      entry.slots.set(slot, {acked: false, sent: 0});
      tasks.push({run: () => runSlot(entry, slot)});
    }
    // 文件内分片并行 CONC 路：高延迟移动网络下保持管道充满，单片卡顿不阻塞整体。
    await Promise.all(tasks.map(task => new Promise((resolve, reject) => {
      queue.push({run: () => task.run().then(resolve, reject)});
      pump();
    })));
    entry.done = true;
    finished += 1;
    log(`文件完成 name=${file.name} size=${file.size}`);
    paint(entry);
  } catch (error) {
    log(`文件失败 name=${file.name}：${error.message}`);
    entry.state.className = "state error";
    entry.state.textContent = error.message || "上传失败，请重试";
    const retry = document.createElement("button");
    retry.className = "retry";
    retry.type = "button";
    retry.textContent = "重试";
    retry.onclick = () => { retry.remove(); failed -= 1; upload(file, entry, entry.index); };
    entry.item.append(retry);
    failed += 1;
  } finally {
    uploading -= 1;
    maybeFinish();
  }
}

// 与后端可解封装格式对齐：聊天记录/文件入口不带 accept 限制，选完后校验。
const MEDIA_EXT = new Set(("aac,aiff,amr,asf,avi,flac,flv,mkv,webm,mov,mp4,m4a,m4b,m4v,"
  + "3gp,3g2,mj2,mp3,mpeg,mpg,ts,ogg,oga,opus,rm,w64,wav,wv,wmv,wma,qta").split(","));

function isMediaFile(file) {
  if (/^(audio|video)\//.test(file.type)) return true;
  const dot = file.name.lastIndexOf(".");
  return dot >= 0 && MEDIA_EXT.has(file.name.slice(dot + 1).toLowerCase());
}

function selectFiles(event) {
  if (halted) return;
  fatal.hidden = true;
  for (const file of event.target.files) {
    if (!isMediaFile(file)) { showFatal(`「${file.name}」不是支持的音视频格式。`); continue; }
    if (!file.size) { showFatal("存在空文件，请重新选择。"); continue; }
    selected += 1;
    totalBytes += file.size;
    const entry = row(file.name);
    makeCover(file).then(data => applyCover(entry, data));
    // 刷新后重选同名同大小文件：按服务端已收区间续传。
    const pending = pendingItems.find(item => item.name === file.name && item.size === file.size
      && item.received < item.size);
    if (pending) {
      pendingItems.splice(pendingItems.indexOf(pending), 1);
      entry.received = pending.received;
      for (const [start, end] of pending.ranges) {
        for (let slot = Math.floor(start / SLOT); slot < Math.ceil(end / SLOT); slot += 1) {
          if (start <= slot * SLOT && Math.min(end, file.size) >= Math.min((slot + 1) * SLOT, file.size)) {
            entry.slots.set(slot, {acked: true, sent: 0});
          }
        }
      }
      upload(file, entry, pending.index);
    } else {
      upload(file, entry);
    }
  }
  event.target.value = "";
  updateTitle();
  syncPicker();
}
picker.onchange = selectFiles;
memoPicker.onchange = selectFiles;
chatPicker.onchange = selectFiles;

// 上传日志一键复制（Clipboard API 优先，降级 execCommand）。
const copyButton = document.getElementById("copy-log");
copyButton.onclick = async event => {
  event.preventDefault();
  event.stopPropagation();
  const text = debugLog.textContent;
  try {
    await navigator.clipboard.writeText(text);
  } catch (error) {
    const area = document.createElement("textarea");
    area.value = text;
    document.body.append(area);
    area.select();
    try { document.execCommand("copy"); } catch (fallbackError) { /* 忽略 */ }
    area.remove();
  }
  copyButton.textContent = "已复制 ✓";
  setTimeout(() => { copyButton.textContent = "复制"; }, 1500);
};

// 页面打开时查询未完成上传，供重选文件续传。
fetch(`/m/${token}/status`, {headers: linkHeaders}).then(response => response.ok ? response.json() : null).then(data => {
  if (!data) return;
  for (const item of data.items) {
    if (item.received < item.size) {
      pendingItems.push(item);
      log(`发现未完成上传 name=${item.name} 已收=${formatSize(item.received)}/${formatSize(item.size)}，重选该文件可续传`);
    }
  }
  if (pendingItems.length) {
    showFatal("检测到未完成的上传：重新选择相同文件即可从断点续传。");
    fatal.style.color = "#0e4a3c";
  }
}).catch(() => {});
startPoll();
