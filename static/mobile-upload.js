"use strict";
const token = location.pathname.split("/").filter(Boolean).pop();
const CHUNK = 4 * 1024 * 1024;
const FILE_CONCURRENCY = 2;
const CHUNK_RETRIES = 4;

function formatSize(bytes) {
  if (bytes >= 1024 * 1024 * 1024) return (bytes / 1024 / 1024 / 1024).toFixed(2) + " GB";
  if (bytes >= 1024 * 1024) return (bytes / 1024 / 1024).toFixed(1) + " MB";
  if (bytes >= 1024) return (bytes / 1024).toFixed(1) + " KB";
  return bytes + " B";
}

const list = document.getElementById("list");
const fatal = document.getElementById("fatal");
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
const picker = document.getElementById("file");
const pickLabel = document.querySelector("label.pick");
const doneBanner = document.getElementById("done-banner");
let uploading = 0;
let finished = 0;
let failed = 0;
let selected = 0;
let totalBytes = 0;
let sentBytes = 0;

window.addEventListener("beforeunload", event => {
  if (uploading > 0) { event.preventDefault(); event.returnValue = ""; }
});

function syncPicker() {
  const busy = uploading > 0;
  picker.disabled = busy;
  pickLabel.classList.toggle("disabled", busy);
}

function updateTitle() {
  if (uploading > 0) {
    const pct = totalBytes ? Math.floor(sentBytes / totalBytes * 100) : 0;
    document.title = `⏫ ${pct}% 上传中`;
  } else if (selected && failed > 0 && finished + failed === selected) {
    document.title = "⚠️ 部分上传失败";
  } else if (selected && finished === selected) {
    document.title = "✅ 上传完成";
  } else {
    document.title = "上传音视频";
  }
}

function maybeFinish() {
  updateTitle();
  syncPicker();
  if (!selected || finished + failed !== selected || uploading > 0 || failed > 0) return;
  doneBanner.hidden = false;
  // 页签提醒后尝试自动关闭；浏览器不允许关闭非脚本打开的页签时保留提示横幅。
  const tryClose = () => { try { window.close(); } catch (error) { /* 浏览器拒绝关闭 */ } };
  tryClose();
  setTimeout(tryClose, 1500);
  setTimeout(() => {
    if (!window.closed) {
      doneBanner.textContent = "✅ 全部上传完成，请关闭本页回到电脑端开始转录。";
    }
  }, 2500);
}

function showFatal(text) {
  fatal.hidden = false;
  fatal.textContent = text;
}

function row(name) {
  const item = document.createElement("li");
  const title = document.createElement("div");
  title.className = "name";
  title.textContent = name;
  const state = document.createElement("div");
  state.className = "state";
  const bar = document.createElement("progress");
  bar.max = 1;
  bar.value = 0;
  item.append(title, state, bar);
  list.append(item);
  return {state, bar, item};
}

function paint(entry, file, sent, done) {
  entry.bar.max = file.size;
  entry.bar.value = Math.min(sent, file.size);
  if (done) {
    entry.state.className = "state done";
    entry.state.textContent = `上传完成 · 总大小 ${formatSize(file.size)}`;
  } else {
    entry.state.className = "state";
    entry.state.textContent = `上传中 ${Math.floor(sent / file.size * 100)}% · 已上传 ${formatSize(sent)} / 总大小 ${formatSize(file.size)}`;
  }
}

// 单分片用 XHR 上传：upload.onprogress 提供实时发送进度，失败自动退避重试并从已确认偏移续传。
function sendChunk(file, index, offset, entry, onSent) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", `/m/${token}/files/${index}`);
    xhr.setRequestHeader("Upload-Offset", String(offset));
    xhr.timeout = 180000;
    let lastLog = 0;
    xhr.upload.onprogress = event => {
      if (!event.lengthComputable) return;
      onSent(offset + event.loaded);
      const now = Date.now();
      if (now - lastLog > 1000) {
        lastLog = now;
        log(`分片发送中 offset=${offset} 已发=${event.loaded}/${event.total}`);
      }
    };
    xhr.onload = () => {
      log(`分片响应 offset=${offset} status=${xhr.status} body=${xhr.responseText.slice(0, 80)}`);
      if (xhr.status === 409) {
        try { resolve({resync: JSON.parse(xhr.responseText).offset}); } catch (error) { reject(new Error("续传偏移无效。")); }
        return;
      }
      if (xhr.status < 200 || xhr.status >= 300) {
        let message = `上传失败（${xhr.status}）`;
        try { message = JSON.parse(xhr.responseText).error || message; } catch (error) { /* 保留默认 */ }
        reject(new Error(message));
        return;
      }
      try { resolve({offset: JSON.parse(xhr.responseText).offset}); } catch (error) { reject(new Error("上传响应无效。")); }
    };
    xhr.onerror = () => { log(`分片网络错误 offset=${offset} readyState=${xhr.readyState}`); reject(new Error("网络中断，正在重试…")); };
    xhr.ontimeout = () => { log(`分片超时 offset=${offset}`); reject(new Error("上传超时，正在重试…")); };
    log(`分片开始 offset=${offset} size=${Math.min(CHUNK, file.size - offset)}`);
    xhr.send(file.slice(offset, offset + CHUNK));
  });
}

async function upload(file, entry, index) {
  uploading += 1;
  syncPicker();
  updateTitle();
  entry.state.className = "state";
  entry.state.textContent = "准备上传…";
  let acked = 0;
  try {
    if (index === undefined) {
      const created = await fetch(`/m/${token}/items`, {
        method: "POST", headers: {"Content-Type": "application/json"},
        body: JSON.stringify({name: file.name, size: file.size}),
      });
      if (!created.ok) throw new Error((await created.json().catch(() => null))?.error || `申报失败（${created.status}）`);
      index = (await created.json()).index;
      log(`申报成功 name=${file.name} size=${file.size} index=${index}`);
    }
    while (acked < file.size) {
      let attempt = 0;
      for (;;) {
        try {
          const result = await sendChunk(file, index, acked, entry, sent => {
            // 重试会重发已计字节：用峰值水位避免全局进度重复累加。
            const peak = Math.max(entry.peak || 0, sent);
            sentBytes += Math.max(0, peak - (entry.peak || 0));
            entry.peak = peak;
            paint(entry, file, sent, false);
            updateTitle();
          });
          acked = result.resync !== undefined ? result.resync : result.offset;
          entry.peak = Math.max(entry.peak || 0, acked);
          paint(entry, file, acked, acked >= file.size);
          break;
        } catch (error) {
          attempt += 1;
          log(`分片失败 offset=${acked} 第${attempt}次重试：${error.message}`);
          if (attempt > CHUNK_RETRIES) throw error;
          entry.state.className = "state";
          entry.state.textContent = `${error.message}（第 ${attempt} 次重试）`;
          await new Promise(resolve => setTimeout(resolve, 1000 * 2 ** (attempt - 1)));
        }
      }
    }
    finished += 1;
    log(`文件完成 name=${file.name} size=${file.size}`);
    paint(entry, file, file.size, true);
  } catch (error) {
    log(`文件失败 name=${file.name}：${error.message}`);
    entry.state.className = "state error";
    entry.state.textContent = error.message || "上传失败，请重试";
    const retry = document.createElement("button");
    retry.className = "retry";
    retry.type = "button";
    retry.textContent = "重试";
    retry.onclick = () => { retry.remove(); failed -= 1; upload(file, entry, index); };
    entry.item.append(retry);
    failed += 1;
  } finally {
    uploading -= 1;
    maybeFinish();
  }
}

const queue = [];
let running = 0;
function pump() {
  while (running < FILE_CONCURRENCY && queue.length) {
    const task = queue.shift();
    running += 1;
    upload(task.file, task.entry).finally(() => { running -= 1; pump(); });
  }
}

picker.onchange = event => {
  fatal.hidden = true;
  doneBanner.hidden = true;
  for (const file of event.target.files) {
    if (!file.size) { showFatal("存在空文件，请重新选择。"); continue; }
    selected += 1;
    totalBytes += file.size;
    const entry = row(file.name);
    entry.peak = 0;
    queue.push({file, entry});
  }
  event.target.value = "";
  pump();
  updateTitle();
  syncPicker();
};