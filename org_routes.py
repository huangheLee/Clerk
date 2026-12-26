"""Organization management: name, members, account creation, password reset, roles."""
import re
from contextlib import closing

from flask import Blueprint, abort, jsonify, request

import tenancy

bp = Blueprint("orgs", __name__)


def _role(org_id):
    return tenancy.role_in(request.user["id"], org_id)


def _require(org_id, *roles):
    # 超级管理员可管理所有组织，视同所有者。
    if request.user.get("superuser"):
        if not tenancy.get_org(org_id):
            abort(404, "组织不存在。")
        return "owner"
    role = _role(org_id)
    if role is None:
        abort(404, "组织不存在。")
    if roles and role not in roles:
        abort(403, "需要管理员权限。")
    return role


def _can_manage_orgs():
    return (request.user.get("superuser") and request.org == tenancy.ADMIN_ORG) or (
        request.org == tenancy.DEFAULT_ORG and request.role == "admin"
    )


def _require_admin_grant(org_id, *roles):
    if org_id == tenancy.DEFAULT_ORG and "admin" in roles and not request.user.get("superuser"):
        abort(403, "默认组织的管理员权限由 admin 分配。")


def _valid_password(password):
    return isinstance(password, str) and 6 <= len(password) <= 128 and not any(ord(c) < 32 for c in password)


def _valid_name(name, limit=60):
    return isinstance(name, str) and 1 <= len(name.strip()) <= limit and not any(ord(c) < 32 for c in name)


@bp.get("/api/orgs")
def list_orgs():
    orgs = tenancy.all_orgs() if request.user.get("superuser") else tenancy.memberships(request.user["id"])
    user_orgs = [] if request.user.get("superuser") else tenancy.memberships(request.user["id"])
    display_org = next((org for org in user_orgs if org["org_id"] == request.org), None)
    if request.user.get("superuser"):
        display_org = {"name": "自媒体工作台"}
    return {"orgs": orgs, "current": request.org,
            "display_org": display_org,
            "can_manage_orgs": _can_manage_orgs(),
            "can_assign_default_admin": request.org != tenancy.DEFAULT_ORG or bool(request.user.get("superuser"))}


@bp.post("/api/orgs")
def create_org():
    if not _can_manage_orgs():
        abort(403, "请在默认组织中使用组织管理权限。")
    data = request.get_json(silent=True) or {}
    name = data.get("name")
    if not _valid_name(name):
        return jsonify(error="组织名称须为 1–60 个字符。"), 400
    org_id = tenancy.create_org(name.strip(), request.user["id"])
    tenancy.initialize_org(org_id)
    # 启用对象存储时确认共用私有桶已建立，避免首次上传才暴露 NoSuchBucket。
    import object_storage as storage
    with tenancy.context(org_id):
        storage.ensure_bucket()
    return {"id": org_id, "name": name.strip(), "role": "owner"}, 201


@bp.put("/api/orgs/<org_id>")
def rename_org(org_id):
    _require(org_id, "owner", "admin")
    data = request.get_json(silent=True) or {}
    name = data.get("name")
    if not _valid_name(name):
        return jsonify(error="组织名称须为 1–60 个字符。"), 400
    with tenancy.global_transaction() as db:
        db.execute("UPDATE organizations SET name = ? WHERE id = ?", (name.strip(), org_id))
    return {"id": org_id, "name": name.strip()}


@bp.get("/api/orgs/<org_id>/members")
def list_members(org_id):
    _require(org_id)
    # 特权组织（admin-workspace）外不显示超级管理员账号。
    hide_superuser = int(org_id != tenancy.ADMIN_ORG)
    with closing(tenancy.global_db()) as db:
        rows = db.execute("""SELECT u.id, u.username, u.nickname, m.role FROM memberships m
                             JOIN users u ON u.id = m.user_id WHERE m.org_id = ?
                             AND (? = 0 OR u.superuser = 0)
                             ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END, u.username""",
                          (org_id, hide_superuser)).fetchall()
    return {"members": [{"id": r[0], "username": r[1], "nickname": r[2], "role": r[3]} for r in rows]}


@bp.post("/api/orgs/<org_id>/members")
def add_member(org_id):
    _require(org_id, "owner", "admin")
    data = request.get_json(silent=True) or {}
    username = (data.get("username") or "").strip()
    password = data.get("password")
    role = data.get("role", "member")
    nickname = data.get("nickname") or username
    if not re.fullmatch(r"[A-Za-z0-9_.-]{2,40}", username):
        return jsonify(error="账号须为 2–40 位字母、数字、下划线、点或连字符。"), 400
    if not _valid_password(password):
        return jsonify(error="密码须为 6–128 个字符，且不能包含控制字符。"), 400
    if role not in ("admin", "member"):
        return jsonify(error="角色无效。"), 400
    _require_admin_grant(org_id, role)
    if not _valid_name(nickname, 40):
        return jsonify(error="昵称须为 1–40 个字符。"), 400
    if tenancy.get_user_by_name(username):
        return jsonify(error="该账号已存在。"), 409
    user_id = tenancy.create_user(username, password, nickname.strip())
    tenancy.add_member(user_id, org_id, role)
    return {"id": user_id, "username": username, "nickname": nickname.strip(), "role": role}, 201


@bp.put("/api/orgs/<org_id>/members/<user_id>")
def set_role(org_id, user_id):
    actor = _require(org_id, "owner", "admin")
    data = request.get_json(silent=True) or {}
    role = data.get("role")
    if role not in tenancy.ROLES:
        return jsonify(error="角色无效。"), 400
    target = tenancy.role_in(user_id, org_id)
    if target is None:
        abort(404, "成员不存在。")
    if role != target:
        _require_admin_grant(org_id, role, target)
    # 所有者角色只能由所有者授予/撤销；管理员不能改动所有者。
    if (role == "owner" or target == "owner") and actor != "owner":
        abort(403, "只有所有者可以管理所有者角色。")
    if target == "owner" and role != "owner":
        with closing(tenancy.global_db()) as db:
            owners = db.execute("SELECT COUNT(*) FROM memberships WHERE org_id = ? AND role = 'owner'",
                                (org_id,)).fetchone()[0]
        if owners <= 1:
            return jsonify(error="组织至少须保留一名所有者。"), 400
    tenancy.add_member(user_id, org_id, role)
    return {"id": user_id, "role": role}


@bp.post("/api/orgs/<org_id>/members/<user_id>/password")
def reset_password(org_id, user_id):
    _require(org_id, "owner", "admin")
    target = tenancy.role_in(user_id, org_id)
    if target is None:
        abort(404, "成员不存在。")
    _require_admin_grant(tenancy.DEFAULT_ORG, tenancy.role_in(user_id, tenancy.DEFAULT_ORG))
    data = request.get_json(silent=True) or {}
    password = data.get("password")
    if not _valid_password(password):
        return jsonify(error="密码须为 6–128 个字符，且不能包含控制字符。"), 400
    with tenancy.global_transaction() as db:
        db.execute("UPDATE users SET password_hash = ? WHERE id = ?", (tenancy.hash_password(password), user_id))
    return {"id": user_id, "reset": True}


@bp.delete("/api/orgs/<org_id>/members/<user_id>")
def remove_member(org_id, user_id):
    actor = _require(org_id, "owner", "admin")
    target = tenancy.role_in(user_id, org_id)
    if target is None:
        abort(404, "成员不存在。")
    _require_admin_grant(org_id, target)
    if target == "owner":
        abort(403, "不能移除所有者，请先转移所有权。")
    if actor != "owner" and target == "admin":
        abort(403, "只有所有者可以移除管理员。")
    with tenancy.global_transaction() as db:
        db.execute("DELETE FROM memberships WHERE user_id = ? AND org_id = ?", (user_id, org_id))
    return {"id": user_id, "removed": True}


@bp.post("/api/session/org")
def switch_org():
    data = request.get_json(silent=True) or {}
    org_id = data.get("org_id")
    if request.user.get("superuser") and org_id != tenancy.ADMIN_ORG:
        abort(403, "超级管理员的工作台固定在特权组织。")
    allowed = tenancy.get_org(org_id) if request.user.get("superuser") else tenancy.role_in(request.user["id"], org_id)
    if not allowed:
        abort(403, "你不是该组织成员。")
    from app import issue_session
    response = jsonify({"current": org_id})
    issue_session(response, request.user["id"], org_id)
    return response
