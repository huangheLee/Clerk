"use strict";
// 失效页内置扫码：调用相机 + BarcodeDetector 识别电脑端新二维码并跳转。
const button = document.getElementById("rescan");
const video = document.getElementById("scan-video");
const hint = document.getElementById("scan-hint");
let stream = null;

function stop() {
  if (stream) stream.getTracks().forEach(track => track.stop());
  stream = null;
  video.hidden = true;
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

button.onclick = async () => {
  if (!("BarcodeDetector" in window) || !navigator.mediaDevices?.getUserMedia) {
    hint.textContent = "当前浏览器不支持页内扫码，请用系统相机扫描电脑端的新二维码。";
    return;
  }
  button.disabled = true;
  try {
    stream = await navigator.mediaDevices.getUserMedia({video: {facingMode: "environment"}});
    video.srcObject = stream;
    video.hidden = false;
    await video.play();
    hint.textContent = "将电脑端的新二维码对准取景框…";
    const detector = new BarcodeDetector({formats: ["qr_code"]});
    const tick = async () => {
      if (!stream) return;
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
      setTimeout(tick, 400);
    };
    tick();
  } catch (error) {
    stop();
    hint.textContent = `无法打开相机（${error.message}），请用系统相机扫描电脑端的新二维码。`;
  } finally {
    button.disabled = false;
  }
};

window.addEventListener("pagehide", stop);