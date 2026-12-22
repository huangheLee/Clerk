"use strict";
// 独立作用域：避免与 mobile-upload.js 的全局常量冲突。
(() => {
const button = document.getElementById("rescan");
const video = document.getElementById("scan-video");
const hint = document.getElementById("scan-hint");
const frame = document.getElementById("scan-frame");
const controls = document.querySelector(".scan-controls");
const torchButton = document.getElementById("scan-torch");
const zoomWrap = document.getElementById("scan-zoom-wrap");
const zoomInput = document.getElementById("scan-zoom");
const DEFAULT_HINT = hint.textContent;
let stream = null;
let scanning = false;
let generation = 0;
let timer, watchdog;

function stop(message = DEFAULT_HINT) {
  generation++;
  scanning = false;
  clearTimeout(timer);
  clearTimeout(watchdog);
  stream?.getTracks().forEach(track => track.stop());
  stream = null;
  video.hidden = frame.hidden = controls.hidden = true;
  video.srcObject = null;
  torchButton.hidden = zoomWrap.hidden = true;
  button.lastChild.textContent = "打开相机扫新码";
  hint.textContent = message;
}

function accept(raw) {
  try {
    const url = new URL(raw);
    if (url.origin !== location.origin || url.username || url.password ||
        url.pathname === location.pathname || !/^\/m\/[a-f0-9]{32}$/.test(url.pathname)) return null;
    if (!["t", "e", "s"].every(key => url.searchParams.get(key))) return null;
    if (!(Number(url.searchParams.get("e")) > Date.now() / 1000)) return null;
    return url.href;
  } catch { return null; }
}

button.onclick = async () => {
  if (scanning) return stop();
  if (!window.isSecureContext) {
    hint.textContent = "实时扫码需要 HTTPS。请用手机系统相机直接扫描电脑上的新码，点击链接打开，无需拍照。";
    return;
  }
  if (!navigator.mediaDevices?.getUserMedia) {
    hint.textContent = "当前浏览器无法使用相机，请用 Safari 或系统相机扫描新码。";
    return;
  }
  scanning = true;
  const id = ++generation;
  button.lastChild.textContent = "停止扫码";
  hint.textContent = "请允许浏览器使用后置相机";
  try {
    const camera = await navigator.mediaDevices.getUserMedia({
      audio: false, video: {facingMode: {ideal: "environment"}, width: {ideal: 1280}, height: {ideal: 720}},
    });
    if (generation !== id) {
      camera.getTracks().forEach(track => track.stop());
      return;
    }
    stream = camera;
    video.hidden = frame.hidden = false;
    video.muted = true;
    video.srcObject = camera;
    watchdog = setTimeout(() => stop("相机启动超时，请关闭其他占用相机的应用后重试。"), 10000);
    await video.play();
    if (generation !== id) return;
    clearTimeout(watchdog);
  } catch (error) {
    if (generation === id) stop(error.name === "NotAllowedError"
      ? "相机权限已关闭，请在浏览器的网站设置中允许相机，再点一次扫码。"
      : "无法启动相机，请关闭其他占用相机的应用后重试，或用系统相机直接扫新码。");
    return;
  }
  hint.textContent = "对准电脑上的新二维码，识别后自动打开";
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
  controls.hidden = torchButton.hidden && zoomWrap.hidden;
  let detector;
  try { detector = new window.BarcodeDetector({formats: ["qr_code"]}); } catch { /* 使用本地 jsQR */ }
  if (!detector && !window.jsQR) return stop("扫码组件未加载，请刷新重试。");
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d", {willReadFrequently: true});
  let frames = 0;
  function decodeFrame() {
    // 交替读取取景框和完整预览，兼顾远处小码和靠近边缘的二维码。
    const side = Math.min(video.videoWidth, video.videoHeight) * (++frames % 3 ? 0.8 : 1);
    const width = Math.min(640, Math.floor(side));
    if (canvas.width !== width) canvas.width = canvas.height = width;
    context.drawImage(video, (video.videoWidth - side) / 2, (video.videoHeight - side) / 2,
      side, side, 0, 0, width, width);
    const image = context.getImageData(0, 0, width, width);
    return window.jsQR(image.data, width, width, {inversionAttempts: "dontInvert"})?.data;
  }
  async function tick() {
    if (generation !== id) return;
    if (video.readyState >= 2 && video.videoWidth) {
      let codes = [];
      if (detector) {
        try { codes = (await detector.detect(video)).map(code => code.rawValue); }
        catch { detector = null; }
        if (generation !== id) return;
      }
      if (!codes.length && window.jsQR && (!detector || ++frames % 4 === 0)) {
        try {
          const value = decodeFrame();
          if (value) codes.push(value);
        } catch { /* 下一帧重试 */ }
      }
      for (const raw of codes) {
        const target = accept(raw);
        if (target) {
          stop("已识别，正在打开…");
          location.replace(target);
          return;
        }
        hint.textContent = "请对准电脑上新生成的有效上传码";
      }
    }
    timer = setTimeout(tick, 130);
  }
  await tick();
};

window.addEventListener("pagehide", () => stop());
document.addEventListener("visibilitychange", () => {
  if (document.hidden && scanning) stop();
});
})();
