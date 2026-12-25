"use strict";
(() => {
  const $ = id => document.getElementById(id);
  const section = $("orgs");
  if (!section) return;
  const ROLE_LABEL = {owner: "所有者", admin: "管理员", member: "成员"};
  let current = null, role = null, orgs = [], canAssignAdmin = false, managementOrg = null;
  let sessionOrg = null, infoOrg = null, infoRole = null, memberTargetOrg = null, passwordTargetOrg = null;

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

  function renderMembers(members) {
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
        option.disabled = (value === "owner" && role !== "owner") || (value === "admin" && !canAssignAdmin);
        select.append(option);
      }
      // 所有者角色仅所有者可改；管理员不能改所有者。
      const protectedAdmin = m.role === "admin" && !canAssignAdmin;
      select.disabled = !canManage() || protectedAdmin || (m.role === "owner" && role !== "owner");
      select.onchange = async () => {
        try { await orgFetch(`/api/orgs/${current}/members/${m.id}`, {method: "PUT", headers: {"Content-Type": "application/json"}, body: JSON.stringify({role: select.value})}); await load(); }
        catch (error) { message(error.message); select.value = m.role; }
      };
      roleCell.append(select);
      const actions = document.createElement("td");
      actions.className = "orgs-row-actions";
      if (canManage() && !protectedAdmin) {
        const reset = document.createElement("button");
        reset.type = "button"; reset.className = "button secondary"; reset.textContent = "重置密码";
        reset.onclick = () => openPassword(m);
        actions.append(reset);
      }
      if (canManage() && !protectedAdmin && m.role !== "owner" && !(m.role === "admin" && role !== "owner")) {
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

  const onOrgPage = () => location.hash === "#orgs";

  async function load() {
    try {
      const data = await orgFetch("/api/orgs");
      orgs = data.orgs;
      sessionOrg = data.current;
      current = managementOrg || data.current;
      const organization = orgs.find(o => o.org_id === current);
      const displayOrganization = data.display_org;
      role = organization?.role;
      canAssignAdmin = data.can_assign_default_admin;
      const nameLink = $("org-members-link");
      nameLink.textContent = displayOrganization?.name || "";
      nameLink.title = displayOrganization?.name || "";
      nameLink.hidden = !displayOrganization;
      const managementLink = $("orgs-link");
      const hideManagement = !data.can_manage_orgs;
      $("orgs-switch").dataset.superuser = String(data.display_org?.name === "自媒体工作台");
      const visibilityChanged = managementLink.hidden !== hideManagement;
      managementLink.hidden = hideManagement;
      if (location.hash === "#orgs" && visibilityChanged) route();
      if (!onOrgPage() || managementLink.hidden) return;
      section.setAttribute("aria-label", "组织管理");
      renderSwitch();
      $("orgs-create").hidden = location.hash !== "#orgs";
      $("orgs-rename").hidden = !canManage();
      $("orgs-add-member").hidden = !canManage();
      $("orgs-member-role").querySelector('[value="admin"]').disabled = !canAssignAdmin;
      const result = await orgFetch(`/api/orgs/${current}/members`);
      renderMembers(result.members);
      if ($("org-info-dialog").open) refreshOrgInfo();
      message("");
    } catch (error) { message(error.message); }
  }

  const infoCanManage = () => infoRole === "owner" || infoRole === "admin";

  function renderOrgInfo(members) {
    const manage = infoCanManage();
    $("org-info-actions-head").hidden = !manage;
    $("org-info-add").hidden = !manage;
    const rows = members.map(member => {
      const row = document.createElement("tr");
      const nickname = document.createElement("td"); nickname.textContent = member.nickname;
      const username = document.createElement("td"); username.textContent = member.username;
      const roleCell = document.createElement("td");
      const protectedAdmin = member.role === "admin" && !canAssignAdmin;
      if (manage) {
        const select = document.createElement("select");
        select.setAttribute("aria-label", `${member.nickname} 的角色`);
        for (const value of ["owner", "admin", "member"]) {
          const option = document.createElement("option");
          option.value = value; option.textContent = ROLE_LABEL[value]; option.selected = member.role === value;
          option.disabled = (value === "owner" && infoRole !== "owner") || (value === "admin" && !canAssignAdmin);
          select.append(option);
        }
        select.disabled = protectedAdmin || (member.role === "owner" && infoRole !== "owner");
        select.onchange = async () => {
          try { await orgFetch(`/api/orgs/${infoOrg}/members/${member.id}`, {method: "PUT", headers: {"Content-Type": "application/json"}, body: JSON.stringify({role: select.value})}); await refreshOrgInfo(); await load(); }
          catch (error) { $("org-info-message").textContent = error.message; select.value = member.role; }
        };
        roleCell.append(select);
      } else {
        roleCell.textContent = ROLE_LABEL[member.role];
      }
      row.append(nickname, username, roleCell);
      if (manage) {
        const actions = document.createElement("td");
        actions.className = "orgs-row-actions";
        if (!protectedAdmin) {
          const reset = document.createElement("button");
          reset.type = "button"; reset.className = "button secondary"; reset.textContent = "重置密码";
          reset.onclick = () => openPassword(member, infoOrg);
          actions.append(reset);
        }
        if (!protectedAdmin && member.role !== "owner" && !(member.role === "admin" && infoRole !== "owner")) {
          const remove = document.createElement("button");
          remove.type = "button"; remove.className = "button secondary danger"; remove.textContent = "移除";
          remove.onclick = async () => {
            if (!confirm(`将 ${member.nickname} 移出组织？`)) return;
            try { await orgFetch(`/api/orgs/${infoOrg}/members/${member.id}`, {method: "DELETE"}); await refreshOrgInfo(); await load(); }
            catch (error) { $("org-info-message").textContent = error.message; }
          };
          actions.append(remove);
        }
        row.append(actions);
      }
      return row;
    });
    $("org-info-members").replaceChildren(...rows);
  }

  async function refreshOrgInfo() {
    if (!$("org-info-dialog").open || !infoOrg) return;
    try { renderOrgInfo((await orgFetch(`/api/orgs/${infoOrg}/members`)).members); }
    catch (error) { $("org-info-message").textContent = error.message; }
  }

  async function openOrgInfo() {
    infoOrg = sessionOrg;
    const organization = orgs.find(o => o.org_id === infoOrg);
    infoRole = organization?.role || null;
    $("org-info-title").textContent = organization?.name || $("org-members-link").textContent || "组织信息";
    $("org-info-message").textContent = "";
    $("org-info-members").replaceChildren();
    $("org-info-add").hidden = !infoCanManage();
    $("org-info-actions-head").hidden = !infoCanManage();
    $("org-info-dialog").showModal();
    await refreshOrgInfo();
  }

  $("org-info-close").onclick = () => $("org-info-dialog").close();
  const orgNameLink = $("org-members-link");
  orgNameLink.onclick = openOrgInfo;
  orgNameLink.onkeydown = event => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); openOrgInfo(); } };
  $("org-info-add").onclick = () => {
    memberTargetOrg = infoOrg;
    $("orgs-member-form").reset();
    $("orgs-member-error").textContent = "";
    $("orgs-member-dialog").showModal();
  };

  // 切换组织：重签会话后整页刷新，使所有模块加载该组织数据。
  $("orgs-switch").onchange = async event => {
    try {
      if (event.target.dataset.superuser === "true") {
        managementOrg = event.target.value;
        await load();
      } else {
        await orgFetch("/api/session/org", {method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify({org_id: event.target.value})});
        location.reload();
      }
    }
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
        if ($("orgs-switch").dataset.superuser === "true") {
          managementOrg = created.id;
          $("orgs-name-dialog").close();
          await load();
        } else {
          await orgFetch("/api/session/org", {method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify({org_id: created.id})});
          location.reload();
        }
      } else {
        await orgFetch(`/api/orgs/${current}`, {method: "PUT", headers: {"Content-Type": "application/json"}, body: JSON.stringify({name})});
        $("orgs-name-dialog").close();
        await load();
      }
    } catch (error) { $("orgs-name-error").textContent = error.message; }
  };

  // 添加成员（组织管理页或组织信息弹窗，目标组织由 memberTargetOrg 决定）。
  $("orgs-add-member").onclick = () => {
    memberTargetOrg = current;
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
      await orgFetch(`/api/orgs/${memberTargetOrg || current}/members`, {method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify(body)});
      $("orgs-member-dialog").close();
      await load();
      await refreshOrgInfo();
    } catch (error) { $("orgs-member-error").textContent = error.message; }
  };

  // 重置密码。
  let passwordTarget = null;
  const openPassword = (member, orgId) => {
    passwordTarget = member;
    passwordTargetOrg = orgId || current;
    $("orgs-password-who").textContent = `为 ${member.nickname}（${member.username}）设置新密码`;
    $("orgs-password-value").value = "";
    $("orgs-password-error").textContent = "";
    $("orgs-password-dialog").showModal();
  };
  $("orgs-password-cancel").onclick = () => $("orgs-password-dialog").close();
  $("orgs-password-form").onsubmit = async event => {
    event.preventDefault();
    try {
      await orgFetch(`/api/orgs/${passwordTargetOrg || current}/members/${passwordTarget.id}/password`, {method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify({password: $("orgs-password-value").value})});
      $("orgs-password-dialog").close();
      message(`已重置 ${passwordTarget.nickname} 的密码。`);
      await refreshOrgInfo();
    } catch (error) { $("orgs-password-error").textContent = error.message; }
  };

  window.addEventListener("hashchange", () => {
    $("orgs-create").hidden = location.hash !== "#orgs" || $("orgs-link").hidden;
    if (onOrgPage()) load();
  });
  load();
})();
