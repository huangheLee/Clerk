"use strict";
// 独立作用域：避免与 mobile-upload.js 的全局常量冲突。
(() => {
// 页内扫新码：优先浏览器原生 BarcodeDetector；iOS WebKit 等无原生能力时用内置 jsQR 解码相机画面；
// 相机不可用时退化为系统相机拍摄二维码照片、服务端 zbar 解码。全程带超时与状态提示。
const button = document.getElementById("rescan");
const video = document.getElementById("scan-video");
const hint = document.getElementById("scan-hint");
const frame = document.getElementById("scan-frame");
const controls = document.querySelector(".scan-controls");
const torchButton = document.getElementById("scan-torch");
const zoomWrap = document.getElementById("scan-zoom-wrap");
const zoomInput = document.getElementById("scan-zoom");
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
  frame.hidden = true;
  controls.hidden = true;
  torchButton.hidden = true;
  zoomWrap.hidden = true;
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
    capture.accept = "image/jpeg,image/png";
    capture.capture = "environment";
    capture.id = "scan-capture";
    capture.hidden = true;
    capture.onchange = async () => {
      const file = capture.files[0];
      capture.value = "";
      if (!file) return;
      hint.textContent = "正在上传照片…";
      const form = new FormData();
      form.append("file", file, "qr.jpg");
      // XHR：上传进度可见 + 45s 超时，避免“一直识别中”无反馈。
      const xhr = new XMLHttpRequest();
      xhr.open("POST", `/m/${scanToken}/scan-photo`);
      for (const [key, value] of Object.entries(scanHeaders)) xhr.setRequestHeader(key, value);
      xhr.timeout = 45000;
      xhr.upload.onprogress = event => {
        if (event.lengthComputable) {
          hint.textContent = `正在上传照片 ${Math.floor(event.loaded / event.total * 100)}%…`;
        }
      };
      xhr.upload.onload = () => { hint.textContent = "正在识别照片中的二维码…"; };
      xhr.onload = () => {
        let data = null;
        try { data = JSON.parse(xhr.responseText); } catch (error) { /* 非 JSON */ }
        if (xhr.status < 200 || xhr.status >= 300) {
          hint.textContent = `${data?.error || `识别失败（${xhr.status}）`} 请重拍或直接用系统相机扫码。`;
          return;
        }
        const target = accept(data?.url || "");
        if (!target) {
          hint.textContent = "照片中的二维码不是本站上传链接，请重拍。";
          return;
        }
        location.assign(target);
      };
      xhr.onerror = () => { hint.textContent = "网络中断，识别未完成，请重试或直接用系统相机扫码。"; };
      xhr.ontimeout = () => { hint.textContent = "识别超时，请重试或直接用系统相机扫码。"; };
      xhr.send(form);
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
      navigator.mediaDevices.getUserMedia({
        audio: false,
        video: {facingMode: "environment", width: {ideal: 1920}, height: {ideal: 1080}},
      }),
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
  frame.hidden = false;
  controls.hidden = false;
  hint.textContent = "将二维码放入取景框并靠近一些，自动实时识别…";
  const track = stream.getVideoTracks()[0];
  const capabilities = track?.getCapabilities ? track.getCapabilities() : {};
  if (capabilities.focusMode?.includes?.("continuous")) {
    track.applyConstraints({advanced: [{focusMode: "continuous"}]}).catch(() => {});
  }
  if (capabilities.torch) {
    torchButton.hidden = false;
    let torchOn = false;
    torchButton.onclick = () => {
      torchOn = !torchOn;
      track.applyConstraints({advanced: [{torch: torchOn}]}).catch(() => {});
      torchButton.textContent = torchOn ? "关闭手电筒" : "手电筒";
    };
  }
  if (capabilities.zoom) {
    zoomWrap.hidden = false;
    zoomInput.min = capabilities.zoom.min;
    zoomInput.max = capabilities.zoom.max;
    zoomInput.step = capabilities.zoom.step || 0.1;
    zoomInput.value = capabilities.zoom.min;
    zoomInput.oninput = () => track.applyConstraints({advanced: [{zoom: Number(zoomInput.value)}]}).catch(() => {});
  }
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
    // 中心取景框裁剪 + 高分辨率解码：二维码模块更大，偏角/远距离更易识别。
    const vw = video.videoWidth || 640;
    const vh = video.videoHeight || 480;
    const side = Math.min(vw, vh) * 0.76;
    const sx = (vw - side) / 2;
    const sy = (vh - side) / 2;
    const width = 960;
    canvas.width = width;
    canvas.height = width;
    context.drawImage(video, sx, sy, side, side, 0, 0, width, width);
    const image = context.getImageData(0, 0, width, width);
    const result = window.jsQR(image.data, width, width, {inversionAttempts: "attemptBoth"});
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
