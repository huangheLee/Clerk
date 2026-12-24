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
    $("profile-username").textContent = `账号：${data.username}`;
    $("profile-nickname").value = data.nickname;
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
