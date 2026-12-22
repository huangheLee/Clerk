"use strict";
// 独立作用域：避免与 mobile-upload.js 的全局常量冲突。
(() => {
// 页内扫新码：优先浏览器原生 BarcodeDetector；iOS WebKit 等无原生能力时用内置 jsQR 解码相机画面；
// 相机不可用时退化为系统相机拍摄二维码照片、服务端 zbar 解码。全程带超时与状态提示。
const button = document.getElementById("rescan");
const video = document.getElementById("scan-video");
const hint = document.getElementById("scan-hint");
const DEFAULT_HINT = hint.textContent;
const scanToken = location.pathname.split("/").filter(Boolean).pop();
const linkParams = new URLSearchParams(location.search);
const scanHeaders = {
  "X-Upload-T": linkParams.get("t") || "",
  "X-Upload-E": linkParams.get("e") || "",
  "X-Upload-S": linkParams.get("s") || "",
};
let stream = null;
let scanning = false;
let watchdog = null;
let capture = null;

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

// 系统相机拍摄二维码照片 → 服务端解码 → 跳转（相机不可用时的兜底）。
function capturePhoto() {
  if (!capture) {
    capture = document.createElement("input");
    capture.type = "file";
    capture.accept = "image/*";
    capture.capture = "environment";
    capture.id = "scan-capture";
    capture.hidden = true;
    capture.onchange = async () => {
      const file = capture.files[0];
      capture.value = "";
      if (!file) return;
      hint.textContent = "正在识别照片中的二维码…";
      const form = new FormData();
      form.append("file", file, "qr.jpg");
      try {
        const response = await fetch(`/m/${scanToken}/scan-photo`, {method: "POST", headers: scanHeaders, body: form});
        const data = await response.json().catch(() => null);
        if (!response.ok) throw new Error(data?.error || `识别失败（${response.status}）`);
        const target = accept(data.url);
        if (!target) throw new Error("照片中的二维码不是本站上传链接。");
        location.assign(target);
      } catch (error) {
        hint.textContent = `${error.message} 请重拍或直接用系统相机扫码。`;
      }
    };
    document.body.append(capture);
  }
  hint.textContent = "已打开系统相机，请拍摄电脑端的新二维码…";
  capture.click();
}

button.onclick = async () => {
  if (scanning) { stop(); hint.textContent = DEFAULT_HINT; return; }
  const hasDetector = "BarcodeDetector" in window;
  const hasJsqr = typeof window.jsQR === "function";
  if ((!hasDetector && !hasJsqr) || !navigator.mediaDevices?.getUserMedia) {
    capturePhoto();
    return;
  }
  button.disabled = true;
  hint.textContent = "正在请求相机权限…";
  try {
    stream = await withTimeout(
      navigator.mediaDevices.getUserMedia({video: {facingMode: "environment"}}),
      10000, "相机权限请求超时。");
  } catch (error) {
    stop();
    capturePhoto();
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
  const detector = hasDetector ? new BarcodeDetector({formats: ["qr_code"]}) : null;
  const canvas = hasDetector ? null : document.createElement("canvas");
  const context = canvas ? canvas.getContext("2d", {willReadFrequently: true}) : null;
  let lastFrame = Date.now();
  watchdog = setTimeout(() => {
    if (scanning && Date.now() - lastFrame > 8000) fallback("相机无画面输出。");
  }, 9000);
  const decode = async () => {
    if (detector) {
      const codes = await detector.detect(video);
      return codes.map(code => code.rawValue);
    }
    const width = 480;
    const ratio = (video.videoHeight || 360) / (video.videoWidth || 480);
    canvas.width = width;
    canvas.height = Math.max(1, Math.round(width * ratio));
    context.drawImage(video, 0, 0, canvas.width, canvas.height);
    const image = context.getImageData(0, 0, canvas.width, canvas.height);
    const result = window.jsQR(image.data, canvas.width, canvas.height, {inversionAttempts: "dontInvert"});
    return result ? [result.data] : [];
  };
  const tick = async () => {
    if (!scanning) return;
    if (video.readyState >= 2) {
      lastFrame = Date.now();
      try {
        for (const raw of await decode()) {
          const target = accept(raw);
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
})();
