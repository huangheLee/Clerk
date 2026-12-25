"use strict";
(() => {
  const $ = id => document.getElementById(id);
  const section = $("orgs");
  if (!section) return;
  const ROLE_LABEL = {owner: "所有者", admin: "管理员", member: "成员"};
  let current = null, role = null, orgs = [], members = [];

  async function orgFetch(path, options = {}) {
    const response = await fetch(path, {...options, headers: {"X-ASR-Request": "1", ...(options.headers || {})}});
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `请求失败（${response.status}）`);
    return data;
  }
  const canManage = () => role === "owner" || role === "admin";
  const message = text => { $("orgs-message").textContent = text || ""; };

  function renderSwitch() {
    const select = $("orgs-switch");
    select.replaceChildren(...orgs.map(o => {
      const option = document.createElement("option");
      option.value = o.org_id;
      option.textContent = o.name;
      option.selected = o.org_id === current;
      return option;
    }));
  }

  function renderMembers() {
    const rows = members.map(m => {
      const tr = document.createElement("tr");
      const nickname = document.createElement("td"); nickname.textContent = m.nickname;
      const username = document.createElement("td"); username.textContent = m.username;
      const roleCell = document.createElement("td");
      const select = document.createElement("select");
      select.setAttribute("aria-label", `${m.nickname} 的角色`);
      for (const value of ["owner", "admin", "member"]) {
        const option = document.createElement("option");
        option.value = value; option.textContent = ROLE_LABEL[value]; option.selected = m.role === value;
        select.append(option);
      }
      // 所有者角色仅所有者可改；管理员不能改所有者。
      select.disabled = !canManage() || (m.role === "owner" && role !== "owner");
      select.onchange = async () => {
        try { await orgFetch(`/api/orgs/${current}/members/${m.id}`, {method: "PUT", headers: {"Content-Type": "application/json"}, body: JSON.stringify({role: select.value})}); await load(); }
        catch (error) { message(error.message); select.value = m.role; }
      };
      roleCell.append(select);
      const actions = document.createElement("td");
      actions.className = "orgs-row-actions";
      if (canManage()) {
        const reset = document.createElement("button");
        reset.type = "button"; reset.className = "button secondary"; reset.textContent = "重置密码";
        reset.onclick = () => openPassword(m);
        actions.append(reset);
      }
      if (canManage() && m.role !== "owner" && !(m.role === "admin" && role !== "owner")) {
        const remove = document.createElement("button");
        remove.type = "button"; remove.className = "button secondary danger"; remove.textContent = "移除";
        remove.onclick = async () => {
          if (!confirm(`将 ${m.nickname} 移出组织？`)) return;
          try { await orgFetch(`/api/orgs/${current}/members/${m.id}`, {method: "DELETE"}); await load(); }
          catch (error) { message(error.message); }
        };
        actions.append(remove);
      }
      tr.append(nickname, username, roleCell, actions);
      return tr;
    });
    $("orgs-members").replaceChildren(...rows);
  }

  async function load() {
    try {
      const data = await orgFetch("/api/orgs");
      orgs = data.orgs; current = data.current;
      role = orgs.find(o => o.org_id === current)?.role || null;
      renderSwitch();
      const result = await orgFetch(`/api/orgs/${current}/members`);
      members = result.members;
      renderMembers();
      $("orgs-rename").hidden = !canManage();
      $("orgs-add-member").hidden = !canManage();
      message("");
    } catch (error) { message(error.message); }
  }

  // 切换组织：重签会话后整页刷新，使所有模块加载该组织数据。
  $("orgs-switch").onchange = async event => {
    try { await orgFetch("/api/session/org", {method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify({org_id: event.target.value})}); location.reload(); }
    catch (error) { message(error.message); event.target.value = current; }
  };

  // 新建/重命名组织共用名称弹窗。
  let nameMode = "create";
  const openName = mode => {
    nameMode = mode;
    $("orgs-name-title").textContent = mode === "create" ? "新建组织" : "重命名组织";
    $("orgs-name-value").value = mode === "create" ? "" : (orgs.find(o => o.org_id === current)?.name || "");
    $("orgs-name-error").textContent = "";
    $("orgs-name-dialog").showModal();
  };
  $("orgs-create").onclick = () => openName("create");
  $("orgs-rename").onclick = () => openName("rename");
  $("orgs-name-cancel").onclick = () => $("orgs-name-dialog").close();
  $("orgs-name-form").onsubmit = async event => {
    event.preventDefault();
    const name = $("orgs-name-value").value.trim();
    try {
      if (nameMode === "create") {
        const created = await orgFetch("/api/orgs", {method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify({name})});
        await orgFetch("/api/session/org", {method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify({org_id: created.id})});
        location.reload();
      } else {
        await orgFetch(`/api/orgs/${current}`, {method: "PUT", headers: {"Content-Type": "application/json"}, body: JSON.stringify({name})});
        $("orgs-name-dialog").close();
        await load();
      }
    } catch (error) { $("orgs-name-error").textContent = error.message; }
  };

  // 添加成员。
  $("orgs-add-member").onclick = () => {
    $("orgs-member-form").reset();
    $("orgs-member-error").textContent = "";
    $("orgs-member-dialog").showModal();
  };
  $("orgs-member-cancel").onclick = () => $("orgs-member-dialog").close();
  $("orgs-member-form").onsubmit = async event => {
    event.preventDefault();
    const body = {
      username: $("orgs-member-username").value.trim(),
      nickname: $("orgs-member-nickname").value.trim() || $("orgs-member-username").value.trim(),
      password: $("orgs-member-password").value,
      role: $("orgs-member-role").value,
    };
    try {
      await orgFetch(`/api/orgs/${current}/members`, {method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify(body)});
      $("orgs-member-dialog").close();
      await load();
    } catch (error) { $("orgs-member-error").textContent = error.message; }
  };

  // 重置密码。
  let passwordTarget = null;
  const openPassword = member => {
    passwordTarget = member;
    $("orgs-password-who").textContent = `为 ${member.nickname}（${member.username}）设置新密码`;
    $("orgs-password-value").value = "";
    $("orgs-password-error").textContent = "";
    $("orgs-password-dialog").showModal();
  };
  $("orgs-password-cancel").onclick = () => $("orgs-password-dialog").close();
  $("orgs-password-form").onsubmit = async event => {
    event.preventDefault();
    try {
      await orgFetch(`/api/orgs/${current}/members/${passwordTarget.id}/password`, {method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify({password: $("orgs-password-value").value})});
      $("orgs-password-dialog").close();
      message(`已重置 ${passwordTarget.nickname} 的密码。`);
    } catch (error) { $("orgs-password-error").textContent = error.message; }
  };

  window.addEventListener("hashchange", () => { if (location.hash.slice(1) === "orgs") load(); });
  if (location.hash.slice(1) === "orgs") load();
})();
