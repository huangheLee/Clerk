"use strict";
(() => {
  const $ = id => document.getElementById(id);
  const dialog = $("profile-dialog");
  const fileInput = $("profile-avatar-file");
  const error = $("profile-error");
  let profile = null;
  let previewUrl = null;

  function showError(value = "") {
    error.textContent = value;
    error.hidden = !value;
  }

  async function profileRequest(path, options = {}) {
    const response = await fetch(path, { ...options, headers: {"X-ASR-Request": "1", ...options.headers} });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `请求失败（${response.status}）`);
    return data;
  }

  // 桌面侧栏与移动端抽屉头部各有一个头像按钮，行为与头像同步一致。
  const avatarButtons = [$("directory-avatar"), $("directory-avatar-mobile")];

  function renderAvatar(url) {
    for (const imageId of ["directory-avatar-image", "mobile-avatar-image", "profile-avatar-image"]) {
      const image = $(imageId);
      image.hidden = !url;
      image.parentElement.querySelector("svg").hidden = Boolean(url);
      if (url) image.src = url;
      else image.removeAttribute("src");
    }
    $("profile-avatar-remove").hidden = !profile?.avatar_url;
  }

  function renderProfile(data) {
    profile = data;
    // 账号只读展示，昵称可编辑；移动端抽屉头像旁同步昵称。
    $("profile-username").textContent = data.username;
    $("profile-nickname").value = data.nickname;
    $("mobile-nickname").textContent = data.nickname;
    for (const button of avatarButtons) {
      button.title = data.nickname;
      button.setAttribute("aria-label", `${data.nickname}的用户资料`);
    }
    renderAvatar(data.avatar_url ? `${data.avatar_url}?v=${Date.now()}` : null);
  }

  const openProfile = async () => {
    showError();
    dialog.showModal();
    try { renderProfile(await profileRequest("/api/profile")); }
    catch (cause) { showError(cause.message); }
  };
  for (const button of avatarButtons) button.onclick = openProfile;
  $("profile-close").onclick = () => dialog.close();
  dialog.addEventListener("click", (event) => {
    if (event.target !== dialog) return;
    const bounds = dialog.getBoundingClientRect();
    if (event.clientX < bounds.left || event.clientX > bounds.right ||
        event.clientY < bounds.top || event.clientY > bounds.bottom) dialog.close();
  });

  // 头像右侧手机图标：悬浮或点击弹出当前页二维码（扫码在手机打开同一页面）。
  const qrWrap = document.querySelector(".directory-qr-wrap");
  const qrButton = $("directory-qr");
  const qrPopover = $("directory-qr-popover");
  const qrImage = $("directory-qr-image");
  const positionQr = () => {
    const bounds = qrButton.getBoundingClientRect();
    qrPopover.style.left = `${bounds.left}px`;
    qrPopover.style.top = `${bounds.bottom + 8}px`;
  };
  const showQr = () => {
    qrImage.src = `/api/qr.svg?url=${encodeURIComponent(location.href)}`;
    positionQr();
    qrPopover.hidden = false;
    qrButton.setAttribute("aria-expanded", "true");
  };
  const hideQr = () => {
    qrPopover.hidden = true;
    qrButton.setAttribute("aria-expanded", "false");
  };
  if (qrWrap && qrButton && qrPopover && qrImage) {
    // Place the popover outside the scrolling sidebar so it can cross the divider.
    document.body.append(qrPopover);
    qrWrap.onmouseenter = showQr;
    qrWrap.onmouseleave = hideQr;
    qrButton.onclick = () => { qrPopover.hidden ? showQr() : hideQr(); };
    document.addEventListener("keydown", (event) => { if (event.key === "Escape") hideQr(); });
    window.addEventListener("resize", () => { if (!qrPopover.hidden) positionQr(); });
  }

  // 修改密码：独立提交，成功后清空输入；服务端重签会话，本机不掉线。
  $("profile-password-save").onclick = async () => {
    const current = $("profile-password-current").value;
    const next = $("profile-password-new").value;
    const confirm = $("profile-password-confirm").value;
    $("profile-password-status").textContent = "";
    if (next.length < 6) { showError("新密码至少 6 个字符。"); return; }
    if (next !== confirm) { showError("两次输入的新密码不一致。"); return; }
    const button = $("profile-password-save");
    button.disabled = true;
    showError();
    try {
      await profileRequest("/api/profile/password", {
        method: "POST", headers: {"Content-Type": "application/json"},
        body: JSON.stringify({current_password: current, new_password: next}),
      });
      for (const id of ["profile-password-current", "profile-password-new", "profile-password-confirm"]) $(id).value = "";
      $("profile-password-status").textContent = "密码已更新。";
    } catch (cause) { showError(cause.message); }
    finally { button.disabled = false; }
  };
  dialog.onclose = () => {
    fileInput.value = "";
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    previewUrl = null;
    if (profile) renderAvatar(profile.avatar_url ? `${profile.avatar_url}?v=${Date.now()}` : null);
  };

  fileInput.onchange = () => {
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    previewUrl = null;
    const file = fileInput.files[0];
    if (!file) return;
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > 2 * 1024 * 1024) {
      fileInput.value = "";
      showError("请选择 2 MB 以内的 PNG、JPEG 或 WebP 图片。");
      return;
    }
    showError();
    previewUrl = URL.createObjectURL(file);
    renderAvatar(previewUrl);
  };

  $("profile-form").onsubmit = async event => {
    event.preventDefault();
    const nickname = $("profile-nickname").value.trim();
    if (!nickname) { showError("请输入昵称。"); return; }
    const save = $("profile-save");
    save.disabled = true;
    showError();
    try {
      let data = await profileRequest("/api/profile", {method: "PUT", headers: {"Content-Type": "application/json"}, body: JSON.stringify({nickname})});
      if (fileInput.files[0]) {
        const body = new FormData();
        body.append("avatar", fileInput.files[0]);
        data = await profileRequest("/api/profile/avatar", {method: "POST", body});
      }
      fileInput.value = "";
      if (previewUrl) URL.revokeObjectURL(previewUrl);
      previewUrl = null;
      renderProfile(data);
      dialog.close();
    } catch (cause) { showError(cause.message); }
    finally { save.disabled = false; }
  };

  $("profile-avatar-remove").onclick = async () => {
    showError();
    try {
      renderProfile(await profileRequest("/api/profile/avatar", {method: "DELETE"}));
      fileInput.value = "";
      if (previewUrl) URL.revokeObjectURL(previewUrl);
      previewUrl = null;
    } catch (cause) { showError(cause.message); }
  };

  $("profile-logout").onclick = async () => {
    showError();
    try {
      const response = await fetch("/logout", {method: "POST", headers: {"X-ASR-Request": "1"}});
      if (!response.ok) throw new Error();
      location.assign("/login");
    } catch { showError("退出登录失败，请重试。"); }
  };

  profileRequest("/api/profile").then(renderProfile).catch(() => {});
})();
