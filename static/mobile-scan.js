"use strict";
// 页内扫新码：优先浏览器原生 BarcodeDetector + 相机；全程带超时与状态提示，绝不空转。
const button = document.getElementById("rescan");
const video = document.getElementById("scan-video");
const hint = document.getElementById("scan-hint");
const DEFAULT_HINT = hint.textContent;
let stream = null;
let scanning = false;
let watchdog = null;

function stop() {
  scanning = false;
  clearTimeout(watchdog);
  if (stream) stream.getTracks().forEach(track => track.stop());
  stream = null;
  video.hidden = true;
  video.srcObject = null;
  button.disabled = false;
  button.lastChild.textContent = "打开相机扫新码";
}

function accept(raw) {
  try {
    const url = new URL(raw, location.origin);
    if (url.origin !== location.origin) return null;
    if (!/^\/m\/[a-f0-9]{32}$/.test(url.pathname)) return null;
    return url.href;
  } catch (error) {
    return null;
  }
}

function withTimeout(promise, ms, message) {
  return Promise.race([
    promise,
    new Promise((resolve, reject) => setTimeout(() => reject(new Error(message)), ms)),
  ]);
}

function fallback(message) {
  stop();
  hint.textContent = `${message}请改用系统相机扫描电脑端「扫码上传」界面的新二维码。`;
}

button.onclick = async () => {
  if (scanning) { stop(); hint.textContent = DEFAULT_HINT; return; }
  // 浏览器原生识别能力优先；不支持时立即给出系统相机指引，不启动相机空转。
  if (!("BarcodeDetector" in window) || !navigator.mediaDevices?.getUserMedia) {
    hint.textContent = "当前浏览器不支持页内扫码，请用系统相机扫描电脑端的新二维码。";
    return;
  }
  button.disabled = true;
  hint.textContent = "正在请求相机权限…";
  try {
    stream = await withTimeout(
      navigator.mediaDevices.getUserMedia({video: {facingMode: "environment"}}),
      10000, "相机权限请求超时。");
  } catch (error) {
    fallback(`无法打开相机（${error.message}）。`);
    return;
  }
  scanning = true;
  button.disabled = false;
  button.lastChild.textContent = "停止扫码";
  video.srcObject = stream;
  video.hidden = false;
  hint.textContent = "相机已开启，将电脑端的新二维码对准取景框…";
  try {
    await withTimeout(video.play(), 5000, "相机画面启动超时。");
  } catch (error) { /* 仍尝试识别 */ }
  const detector = new BarcodeDetector({formats: ["qr_code"]});
  let lastFrame = Date.now();
  watchdog = setTimeout(() => {
    if (scanning && Date.now() - lastFrame > 8000) fallback("相机无画面输出。");
  }, 9000);
  const tick = async () => {
    if (!scanning) return;
    if (video.readyState >= 2) {
      lastFrame = Date.now();
      try {
        const codes = await detector.detect(video);
        for (const code of codes) {
          const target = accept(code.rawValue);
          if (target) {
            stop();
            location.assign(target);
            return;
          }
        }
      } catch (error) { /* 单帧识别失败继续 */ }
    }
    setTimeout(tick, 350);
  };
  tick();
};

window.addEventListener("pagehide", stop);