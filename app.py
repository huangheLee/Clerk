"""Web interface and resumable media intake."""
import base64
import hashlib
import hmac
import io
import json
import mimetypes
import os
import re
import shutil
import subprocess
import tempfile
import time
import unicodedata
import uuid
from contextlib import closing
from functools import lru_cache
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlencode, urlsplit

import segno
from flask import Flask, Response, abort, g, jsonify, redirect, request, send_file, send_from_directory
from itsdangerous import BadSignature, URLSafeTimedSerializer
from PIL import Image, ImageOps, UnidentifiedImageError

import asr
import activities
import document_routes
import documents
import jobs
import object_storage as storage
import lake_assets
import media
import org_routes
import tenancy
from media import parse_url

app = Flask(__name__, static_folder="static")
app.logger.setLevel("INFO")
app.config["MAX_CONTENT_LENGTH"] = jobs.UPLOAD_CHUNK
MAX_METADATA = 1024 * 1024
tenancy.bootstrap()
tenancy.initialize_all()
app.register_blueprint(document_routes.bp)
app.register_blueprint(activities.bp)
app.register_blueprint(org_routes.bp)

DIRECT_READ_PATH = re.compile(
    r"(?:/api/jobs/[a-f0-9]{32}/(?:files/\d+(?:/cover)?|outputs/\d+)"
    r"|/api/activity-assets/[a-f0-9]{32}|/editor/images/[a-f0-9]{32}"
    r"|/api/documents/[a-f0-9]{32}/(?:export/(?:txt|md|docx|pdf|jpg)|reading-audio/file))"
)


def session_serializer():
    return URLSafeTimedSerializer(tenancy.session_secret(), salt="zijing-login")


def source_grant(token):
    return jobs.DATA / "source-grants" / hashlib.sha256(token.encode()).hexdigest()


def issue_source_share(job_id, index):
    """Server-only. Remove the grant file to revoke the link."""
    token = uuid.uuid4().hex
    grant = source_grant(token)
    grant.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    path = f"/api/jobs/{job_id}/files/{index}"
    grant.write_text(json.dumps([tenancy.current_org(), path]))
    return f"{path}?share={token}"


def direct_read_ticket():
    # 票据携带用户与组织，供免登录直读路由定位组织（生成时处于已登录上下文）。
    user = getattr(request, "user", None)
    if not user:
        return ""
    return URLSafeTimedSerializer(tenancy.session_secret(), salt="zijing-direct-read").dumps(
        {"u": user["id"], "o": tenancy.current_org()})


def issue_session(response, user_id, org_id):
    token = session_serializer().dumps({"u": user_id, "o": org_id})
    response.set_cookie("zijing_session", token, max_age=14 * 86400, httponly=True,
                        secure=request.is_secure or request.headers.get("X-Forwarded-Proto") == "https",
                        samesite="Lax")


def enter_org(org_id):
    g.org_token = tenancy.set_org(org_id)


def adopt(user, org_id=None):
    # 超级管理员可进入任意组织，行使所有者权限。
    if user.get("superuser"):
        org_id = tenancy.ADMIN_ORG
        request.user, request.org, request.role = user, org_id, "owner"
        enter_org(org_id)
        return
    role = tenancy.role_in(user["id"], org_id) if org_id else None
    if role is None:
        ms = tenancy.memberships(user["id"])
        if not ms:
            return
        org_id, role = ms[0]["org_id"], ms[0]["role"]
    request.user, request.org, request.role = user, org_id, role
    enter_org(org_id)


@app.teardown_appcontext
def leave_org(exc):
    token = g.pop("org_token", None)
    if token is not None:
        tenancy.reset_org(token)


@app.get('/activities')
def activities_page():
    return send_from_directory(app.static_folder, 'activities.html')


@app.before_request
def authenticate():
    request.user = request.org = request.role = None
    path = request.path
    if path in {"/login", "/static/login.css", "/static/login.js"}:
        return
    if request.method == "OPTIONS" and re.fullmatch(r"/api/jobs/[a-f0-9]{32}/files/\d+", path):
        return "", 204
    # 手机扫码上传 PUT：凭 upload token 定位任务与组织；无有效 token 时回落常规鉴权。
    if request.method == "PUT" and re.fullmatch(r"/api/jobs/[a-f0-9]{32}/files/\d+", path):
        job_id = path.split("/")[3]
        org = tenancy.org_of(job_id)
        if org:
            with tenancy.context(org):
                job = jobs.get(job_id)
            supplied = request.headers.get("X-Upload-Token", "")
            if (job and job["state"] == "draft" and time.time() - job["created"] < 24 * 60 * 60
                    and job.get("upload_token") and supplied
                    and hmac.compare_digest(job["upload_token"], supplied)):
                enter_org(org)
                return
    # editor 图片公开直读：按资源索引定位组织。
    if path.startswith("/editor/images/"):
        org = tenancy.org_of(path.rsplit("/", 1)[-1])
        if org:
            enter_org(org)
            return
        abort(404)
    if request.endpoint == "download_source" and request.method in {"GET", "HEAD"} and "share" in request.args:
        try:
            org, target = json.loads(source_grant(request.args["share"]).read_text())
        except (FileNotFoundError, ValueError):
            abort(404)
        if target != path or not tenancy.get_org(org):
            abort(404)
        enter_org(org)
        return
    # 跨源直读票据（任务媒体/活动附件/文档导出）：票据内含组织。
    if request.method in {"GET", "HEAD"} and DIRECT_READ_PATH.fullmatch(path):
        try:
            data = URLSafeTimedSerializer(tenancy.session_secret(), salt="zijing-direct-read").loads(
                request.args.get("ticket", ""), max_age=8 * 3600)
        except BadSignature:
            data = None
        if data and tenancy.get_user(data.get("u")) and tenancy.get_org(data.get("o")):
            enter_org(data["o"])
            return
    # 手机扫码上传页免登录，按会话 token 定位组织。
    if path.startswith("/m/"):
        org = tenancy.org_of(path.split("/")[2])
        if org:
            enter_org(org)
        return
    if request.endpoint in {"health", "lake_editor", "lake_asset"} or path in {
        "/static/lake-frame.js", "/static/lake-frame.css", "/static/lake-boot.js", "/static/paragraphs.js",
        "/static/app.webmanifest", "/static/icon-192.png", "/static/icon-512.png",
        "/static/mobile-upload.css", "/static/mobile-upload.js", "/static/mobile-scan.js",
        "/static/vendor/jsqr.js",
    }:
        return
    # 已登录会话：解析用户与当前组织（须仍为该组织成员）。
    try:
        data = session_serializer().loads(request.cookies.get("zijing_session", ""), max_age=14 * 86400)
    except BadSignature:
        data = None
    user = tenancy.get_user(data["u"]) if data else None
    if user:
        adopt(user, data.get("o"))
    # 兼容 Basic 认证：核对账号密码（引导所有者亦可用环境变量密码）。
    if request.user is None and request.authorization and request.authorization.type == "basic":
        auth = request.authorization
        candidate = tenancy.get_user_by_name(auth.username or "")
        env_password = os.getenv("APP_PASSWORD", "")
        owner_ok = (candidate and candidate["username"] == os.getenv("APP_USER", "asr") and env_password
                    and hmac.compare_digest((auth.password or "").encode(), env_password.encode()))
        if candidate and (tenancy.verify_password(candidate["password_hash"], auth.password or "") or owner_ok):
            adopt(candidate)
    # 未设置密码时为开放模式（开发/测试）：以引导所有者身份进入默认组织。
    if request.user is None and not os.getenv("APP_PASSWORD"):
        owner = tenancy.get_user_by_name(os.getenv("APP_USER", "asr"))
        if owner:
            adopt(owner)
    if request.user is None:
        if path.startswith("/api/"):
            return jsonify(error="请先登录。"), 401
        return send_from_directory(app.static_folder, "login.html", max_age=0), 401
    if request.method in {"POST", "PUT"} and request.headers.get("X-ASR-Request") != "1":
        abort(403)


@app.route("/login", methods=["GET", "POST"])
def login():
    if request.method == "GET":
        return send_from_directory(app.static_folder, "login.html", max_age=0)
    username = request.form.get("username", "")
    supplied = request.form.get("password", "")
    target = request.form.get("next", "/")
    if not target.startswith("/") or target.startswith("//") or "\\" in target:
        target = "/"
    user = tenancy.get_user_by_name(username)
    ms = tenancy.memberships(user["id"]) if user else []
    superuser = bool(user and user.get("superuser"))
    env_password = os.getenv("APP_PASSWORD", "")
    owner_ok = (user and user["username"] == os.getenv("APP_USER", "asr") and env_password
                and hmac.compare_digest(supplied.encode(), env_password.encode()))
    # 超级管理员默认进入独立的管理组织。
    if not user or not (ms or superuser) or not (tenancy.verify_password(user["password_hash"], supplied) or owner_ok):
        return redirect("/login?" + urlencode({"error": "1", "next": target}), code=303)
    response = redirect(target, code=303)
    issue_session(response, user["id"], tenancy.ADMIN_ORG if superuser else ms[0]["org_id"])
    return response


def avatar_path(user_id):
    return jobs.DATA / "avatars" / f"{user_id}.png"


def app_password():
    # 历史链接签名回退密钥；多用户密码存于账号表，不再使用全局密码。
    return os.getenv("APP_PASSWORD", "")


def profile_data():
    user = request.user
    return {"username": user["username"],
            "nickname": user["nickname"],
            "avatar_url": "/api/profile/avatar" if avatar_path(user["id"]).is_file() else None}


@app.get("/api/profile")
def get_profile():
    return profile_data()


@app.put("/api/profile")
def update_profile():
    data = request.get_json(silent=True) or {}
    nickname = data.get("nickname")
    if not isinstance(nickname, str) or not 1 <= len(nickname.strip()) <= 40 or any(ord(char) < 32 for char in nickname):
        return jsonify(error="昵称须为 1–40 个字符，且不能包含控制字符。"), 400
    nickname = nickname.strip()
    with tenancy.global_transaction() as db:
        db.execute("UPDATE users SET nickname = ? WHERE id = ?", (nickname, request.user["id"]))
    request.user["nickname"] = nickname
    return profile_data()


@app.post("/api/profile/password")
def update_password():
    data = request.get_json(silent=True) or {}
    current, new = data.get("current_password"), data.get("new_password")
    if not isinstance(current, str) or not isinstance(new, str):
        return jsonify(error="密码参数无效。"), 400
    if not tenancy.verify_password(request.user["password_hash"], current):
        return jsonify(error="当前密码不正确。"), 403
    if not 6 <= len(new) <= 128 or any(ord(char) < 32 for char in new):
        return jsonify(error="新密码须为 6–128 个字符，且不能包含控制字符。"), 400
    with tenancy.global_transaction() as db:
        db.execute("UPDATE users SET password_hash = ? WHERE id = ?",
                   (tenancy.hash_password(new), request.user["id"]))
    # 重签会话，修改后本机不掉线；其他设备需重新登录。
    response = jsonify(profile_data())
    issue_session(response, request.user["id"], request.org)
    return response


@app.get("/api/profile/avatar")
def get_profile_avatar():
    path = avatar_path(request.user["id"])
    if not path.is_file():
        abort(404)
    return send_file(path, mimetype="image/png", max_age=0)


@app.post("/api/profile/avatar")
def update_profile_avatar():
    upload = request.files.get("avatar")
    if not upload:
        return jsonify(error="请选择头像图片。"), 400
    content = upload.read(2 * 1024 * 1024 + 1)
    if len(content) > 2 * 1024 * 1024:
        return jsonify(error="头像图片不能超过 2 MB。"), 400
    try:
        with Image.open(io.BytesIO(content)) as source:
            if source.format not in {"PNG", "JPEG", "WEBP"} or source.width * source.height > 16_000_000:
                raise ValueError()
            avatar = ImageOps.fit(ImageOps.exif_transpose(source).convert("RGB"), (256, 256))
    except (UnidentifiedImageError, OSError, ValueError, Image.DecompressionBombError):
        return jsonify(error="请选择有效的 PNG、JPEG 或 WebP 图片。"), 400
    path = avatar_path(request.user["id"])
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, prefix="avatar-", suffix=".png", delete=False) as file:
        temporary = file.name
        avatar.save(file, format="PNG")
    os.replace(temporary, path)
    return profile_data()


@app.delete("/api/profile/avatar")
def delete_profile_avatar():
    if request.headers.get("X-ASR-Request") != "1":
        abort(403)
    avatar_path(request.user["id"]).unlink(missing_ok=True)
    return profile_data()


@app.post("/logout")
def logout():
    response = redirect("/login", code=303)
    response.delete_cookie("zijing_session", httponly=True, samesite="Lax")
    return response


@app.after_request
def headers(response):
    if (request.headers.get("Origin") == "https://admin.zijing.org.cn"
            and re.fullmatch(r"/api/jobs/[a-f0-9]{32}/files/\d+", request.path)):
        response.headers["Access-Control-Allow-Origin"] = "https://admin.zijing.org.cn"
        response.headers["Access-Control-Allow-Methods"] = "PUT, OPTIONS"
        response.headers["Access-Control-Allow-Headers"] = "Content-Type, Upload-Offset, X-Upload-Token, X-ASR-Request"
        response.headers["Vary"] = "Origin"
    response.headers["X-Content-Type-Options"] = "nosniff"
    if request.method in {"GET", "HEAD"} and DIRECT_READ_PATH.fullmatch(request.path):
        if request.headers.get("Origin") == "https://admin.zijing.org.cn":
            response.headers["Access-Control-Allow-Origin"] = "https://admin.zijing.org.cn"
            response.headers["Vary"] = "Origin"
    response.headers["Referrer-Policy"] = "no-referrer"
    if request.path.startswith(("/m/", "/api/upload-sessions")):
        response.headers["Cache-Control"] = "no-store"
    if request.path.startswith("/static/"):
        # 静态资源每次协商校验（304），避免部署后浏览器新旧版本混用导致界面异常。
        response.headers["Cache-Control"] = "no-cache"
    response.headers["Content-Security-Policy"] = (
        "default-src 'self'; img-src 'self' data: https://82.157.5.60; media-src 'self' blob: https://files.zijing.org.cn https://82.157.5.60; connect-src 'self' https://files.zijing.org.cn https://82.157.5.60; "
        "object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
    )
    if request.endpoint == "activities_page":
        response.headers["Content-Security-Policy"] = response.headers["Content-Security-Policy"].replace(
            "frame-ancestors 'none'", "frame-ancestors 'self'")
    if request.endpoint == "lake_editor":
        response.headers["Content-Security-Policy"] = (
            "sandbox allow-scripts; default-src 'none'; frame-ancestors 'self'; "
            "connect-src https://collect.alipay.com; object-src 'none'; base-uri 'none'; form-action 'none'; "
            "img-src data: blob: https: http:; "
            "font-src data: https://at.alicdn.com https://gw.alipayobjects.com/os/bmw-prod/; "
            "style-src 'self' 'unsafe-inline'; "
            "script-src 'self' blob:"
        )
    # 首帧缩略图内容不可变，允许浏览器缓存；其余 API 一律 no-store。
    if request.path.startswith("/api/") and request.endpoint != "source_cover":
        response.headers["Cache-Control"] = "no-store"
    return response


@app.errorhandler(400)
@app.errorhandler(403)
@app.errorhandler(404)
@app.errorhandler(409)
@app.errorhandler(413)
@app.errorhandler(503)
def json_error(error):
    if request.path.startswith("/api/"):
        return jsonify(error=error.description), error.code
    return error


@app.get("/")
def index():
    lake_assets.warm()
    return send_from_directory(app.static_folder, "index.html", max_age=0)


@app.get("/editor/lake")
def lake_editor():
    lake_assets.warm()
    versioned = request.args.get("v") == lake_assets.BROWSER_VERSION
    response = send_from_directory(app.static_folder, "lake-frame.html", max_age=86400 if versioned else 0)
    response.cache_control.public = versioned
    response.cache_control.immutable = versioned
    return response


@app.get("/editor/lake-assets/<name>")
def lake_asset(name):
    if name not in lake_assets.ASSETS:
        abort(404)
    try:
        accepts_gzip = request.accept_encodings.quality("gzip") > 0
        path = lake_assets.compressed(name) if accepts_gzip else lake_assets.get(name)
    except lake_assets.AssetUnavailable:
        app.logger.warning("Lake asset upstream unavailable: %s", name)
        return "暂时无法获取编辑器资源。", 502, {"Cache-Control": "no-store"}
    mimetype = "text/css" if name.endswith(".css") else "application/javascript"
    response = send_file(path, mimetype=mimetype, download_name=name, max_age=86400)
    response.cache_control.public = True
    response.cache_control.immutable = request.args.get("v") == lake_assets.BROWSER_VERSION
    response.vary.add("Accept-Encoding")
    if accepts_gzip:
        response.headers["Content-Encoding"] = "gzip"
    return response


@app.get("/healthz")
def health():
    return {"status": "ok"}


@app.get("/api/config")
def config():
    return {"file_limit": jobs.FILE_LIMIT, "job_limit": jobs.JOB_LIMIT, "file_count": jobs.FILE_COUNT,
            "upload_chunk": jobs.UPLOAD_CHUNK, "languages": documents.LANGUAGES,
            "direct_origin": os.getenv("UPLOAD_DIRECT_ORIGIN", ""), "direct_read_ticket": direct_read_ticket()}


def filename(value, fallback, output=False):
    if not isinstance(value, str):
        return fallback
    cleaned = re.sub(r'[\x00-\x1f\x7f<>:"/\\|?*]', "_", unicodedata.normalize("NFC", value))
    cleaned = cleaned.strip().strip(".").strip()
    if output and cleaned.lower().endswith(".txt"):
        cleaned = cleaned[:-4].rstrip(" .")
    cleaned = cleaned[:120].rstrip(" .")
    if re.fullmatch(r"(?i:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?", cleaned):
        cleaned = "_" + cleaned
    return cleaned or fallback


def build_plan(data):
    if not isinstance(data, dict):
        abort(400, "任务配置无效。")
    sources, group_specs = data.get("items"), data.get("groups", [])
    mode, language = data.get("mode", "raw"), data.get("language", "")
    if mode not in ("raw", "script", "notes") or not isinstance(language, str) or (
        language and language not in documents.LANGUAGES
    ):
        abort(400, "输出选项无效。")
    if not isinstance(sources, list) or not 1 <= len(sources) <= jobs.FILE_COUNT:
        abort(400, f"每批请选择 1 至 {jobs.FILE_COUNT} 个来源。")
    items = []
    for index, item in enumerate(sources):
        if not isinstance(item, dict):
            abort(400, "媒体来源无效。")
        fallback = f"媒体 {index + 1}"
        if item.get("kind") == "link" and isinstance(item.get("url"), str):
            url = item["url"]
            try:
                parsed = parse_url(url)
            except asr.ServiceError as exc:
                abort(400, str(exc))
            name = filename(unquote(parsed.path.rsplit("/", 1)[-1]), fallback)
            items.append({"kind": "link", "url": url, "name": name, "state": "waiting"})
        elif item.get("kind") == "file" and type(item.get("size")) is int:
            if not 0 < item["size"] <= jobs.FILE_LIMIT:
                abort(413, "上传文件为空或超过单文件大小限制。")
            items.append({"kind": "file", "size": item["size"], "state": "waiting",
                          "name": filename(item.get("name"), fallback)})
        else:
            abort(400, "媒体来源无效。")
        copy_of = item.get("copy_of")
        if copy_of is not None:
            if type(copy_of) is not int or not 0 <= copy_of < index:
                abort(400, "媒体分段引用无效。")
            source = items[copy_of]
            if "copy_of" in source or any(items[-1].get(key) != source.get(key)
                                         for key in ("kind", "size", "name", "url")):
                abort(400, "媒体分段必须引用同一个文件或链接。")
            items[-1]["copy_of"] = copy_of
        start, end = item.get("start", 0), item.get("end")
        if type(start) is not int or not 0 <= start <= 7 * 86400 or (
            end is not None and (type(end) is not int or not start < end <= 7 * 86400)
        ):
            abort(400, "截取终点必须晚于起点，时间请使用整秒。")
        if start or end is not None:
            items[-1]["clip"] = {"start": start, "end": end}
    if sum(item.get("size", 0) for item in items if "copy_of" not in item) > jobs.JOB_LIMIT:
        abort(413, "上传文件总大小超过本批限制。")
    if not isinstance(group_specs, list) or len(group_specs) > len(items):
        abort(400, "输出分组无效。")
    groups, used = [], set()
    for group in group_specs:
        indices = group.get("indices") if isinstance(group, dict) else None
        if (not isinstance(indices, list) or not indices
                or any(type(i) is not int or not 0 <= i < len(items) for i in indices)
                or len(set(indices)) != len(indices) or used.intersection(indices)):
            abort(400, "每个来源只能属于一个输出组。")
        groups.append({"indices": sorted(indices), "name": group.get("name"),
                       "merge_media": len(indices) > 1 and group.get("merge_media") is True})
        used.update(indices)
    groups.extend({"indices": [i], "name": None} for i in range(len(items)) if i not in used)
    groups.sort(key=lambda group: group["indices"][0])
    names = set()
    for group in groups:
        first = items[group["indices"][0]]["name"]
        default = filename(Path(first).stem, "转录")
        base = filename(group["name"], default, output=True)
        candidate, count = base + ".txt", 2
        while candidate.casefold() in names:
            candidate = f"{base} ({count}).txt"
            count += 1
        names.add(candidate.casefold())
        group.update(name=candidate, state="waiting")
    return items, groups, {"mode": mode, "language": documents.LANGUAGES.get(language, "")}


def job_or_404(job):
    if job is None:
        abort(404, "任务不存在。")
    return job


def uploaded(job_id, index, job=None):
    if job is not None:
        ranges = job["items"][index].get("ranges")
        if ranges is not None:
            return sum(end - start for start, end in ranges)
    path = jobs.source_path(job_id, index)
    return storage.stat(path).st_size if storage.exists(path) else 0


def downloadable_source(job, index):
    item = job["items"][index]
    source = job["items"][item.get("copy_of", index)]
    source_index = item.get("copy_of", index)
    path = jobs.source_path(job["id"], item.get("copy_of", index))
    if source["kind"] == "file" and uploaded(job["id"], source_index, job) != source["size"]:
        return None
    try:
        size = storage.stat(path).st_size
    except FileNotFoundError:
        return None
    if size > 0 and (source["kind"] != "file" or size == source["size"]):
        return path
    return None


@lru_cache(maxsize=1024)
def output_chars(path, stamp):
    # stamp=(mtime_ns, size)：输出文件不可变，按文件签名缓存字数，避免轮询重复读盘。
    return sum(not character.isspace() for character in Path(path).read_text(encoding="utf-8"))


def public_job(job):
    items = []
    for index, item in enumerate(job["items"]):
        visible = {key: value for key, value in item.items() if key not in {"url", "ranges"}}
        visible["downloadable"] = downloadable_source(job, index) is not None
        if job["state"] == "draft" and item["kind"] == "file" and "copy_of" not in item:
            visible["uploaded"] = uploaded(job["id"], index, job)
        items.append(visible)
    root = jobs.directory(job["id"])
    groups = []
    for index, group in enumerate(job["groups"]):
        path = storage.materialize(root / f"output-{index}.txt")
        visible = {**group, "downloadable": group["state"] == "done" and path.is_file()}
        if visible["downloadable"] and "chars" not in visible:
            # 兼容旧任务：完成时未记录字数的，读取时计算。
            stat = path.stat()
            visible["chars"] = output_chars(str(path), (stat.st_mtime_ns, stat.st_size))
        groups.append(visible)
    merged_id = job.get("merged_doc")
    merged = documents.get(merged_id) if merged_id else None
    if merged is None:
        # 兼容早期按约定 ID 生成的合并文档。
        merged = documents.get(f"{job['id']}-merged")
        merged_id = merged["id"] if merged else None
    return {**{key: value for key, value in job.items() if key != "upload_token"}, "items": items, "groups": groups,
            "merged_doc": merged_id,
            "merge_order": merged.get("merge_order") if merged else None}


@app.post("/api/reading-uploads", defaults={"reading_upload": True})
@app.post("/api/jobs")
def create_job(reading_upload=False):
    if not request.content_length or request.content_length > MAX_METADATA:
        abort(413, "任务配置过大。")
    items, groups, options = build_plan(request.get_json(silent=True))
    if not reading_upload and not asr.api_key():
        abort(503, "服务端尚未配置百炼 API Key。")
    if options["mode"] != "raw" or options["language"]:
        try:
            asr.text_settings()
        except asr.ServiceError as exc:
            abort(503, str(exc))
    job = jobs.create(items, groups, options)
    response = public_job(job)
    response["upload_token"] = job["upload_token"]
    response["upload_origin"] = os.getenv("UPLOAD_DIRECT_ORIGIN", "")
    return jsonify(response), 201


@app.get("/api/jobs/history")
def job_history():
    ids = request.args.getlist("id")
    if len(ids) > 100 or any(not re.fullmatch(r"[a-f0-9]{32}", job_id) for job_id in ids):
        abort(400, "任务记录无效。")
    with closing(jobs.connection()) as db:
        # 不带 id 时列出服务端最近任务，移动端无本地历史也能看到数据。
        listed = jobs.get_many(ids) if ids else jobs.recent(100)
        return {"jobs": [public_job(job) for job in listed],
                "task_groups": documents.preferences(db)["task_groups"],
                "members": documents.task_members(db, [job["id"] for job in listed])}


@app.get("/api/jobs/<job_id>")
def get_job(job_id):
    return public_job(job_or_404(jobs.get(job_id)))


@app.get("/api/jobs/<job_id>/files/<int:index>")
def download_source(job_id, index):
    job = job_or_404(jobs.get(job_id))
    if index >= len(job["items"]):
        abort(404, "媒体文件不存在。")
    path = downloadable_source(job, index)
    if path is None:
        abort(404, "媒体文件不可下载。")
    name = job["items"][index]["name"]
    if request.args.get("preview"):
        # 页内预览：按扩展名给正确 MIME 且 inline，供 video/audio 标签播放。
        return storage.serve(path, as_attachment=False, download_name=name,
                         mimetype=mimetypes.guess_type(name)[0] or "video/mp4", max_age=0)
    return storage.serve(path, as_attachment=True, download_name=name,
                     mimetype="application/octet-stream", max_age=0)


def ready_source(job, index):
    if index >= len(job["items"]):
        abort(404, "媒体文件不存在。")
    path = downloadable_source(job, index)
    if path is None:
        abort(404, "媒体文件尚未就绪。")
    return path


@app.get("/api/jobs/<job_id>/files/<int:index>/meta")
def source_meta(job_id, index):
    # 时长与是否视频：ffprobe 探测一次后按文件大小缓存，供详情页媒体列展示。
    job = job_or_404(jobs.get(job_id))
    path = ready_source(job, index)
    real = job["items"][index].get("copy_of", index)
    size = storage.stat(path).st_size
    cache = storage.materialize(jobs.directory(job_id) / f"probe-{real}.json")
    try:
        saved = json.loads(cache.read_text(encoding="utf-8"))
        # v2：封面判定修正（单帧图片流不算视频），旧缓存重新探测。
        if saved.get("v") == 2 and saved.get("size") == size:
            return jsonify(saved)
    except (OSError, ValueError):
        pass
    try:
        duration, video = media.probe(storage.media_source(path))
    except asr.ServiceError as exc:
        abort(404, str(exc))
    payload = {"v": 2, "size": size, "duration": duration, "video": video}
    try:
        cache.write_text(json.dumps(payload), encoding="utf-8")
        storage.put(cache)
    except OSError:
        pass
    return jsonify(payload)


@app.get("/api/jobs/<job_id>/files/<int:index>/cover")
def source_cover(job_id, index):
    # 视频首帧缩略图：生成一次后落盘复用。
    job = job_or_404(jobs.get(job_id))
    path = ready_source(job, index)
    real = job["items"][index].get("copy_of", index)
    cache = storage.materialize(jobs.directory(job_id) / f"cover-{real}.jpg")
    if not cache.is_file():
        try:
            if storage.record(path):
                media.cover(storage.media_source(path), cache, remote=True)
            else:
                media.cover(path, cache)
            storage.put(cache)
        except asr.ServiceError as exc:
            abort(404, str(exc))
    return send_file(cache, mimetype="image/jpeg", max_age=86400)


@app.delete("/api/jobs/<job_id>")
def delete_job(job_id):
    # 删除任务记录与媒体文件；已生成的文档（含合并文档）不受影响。
    with jobs.transaction() as db:
        job = job_or_404(jobs.load(job_id, db))
        if job["state"] in {"queued", "running"}:
            abort(409, "任务正在进行中，请完成或失败后再删除。")
        db.execute("DELETE FROM jobs WHERE id = ?", (job_id,))
    storage.delete_tree(jobs.directory(job_id))
    shutil.rmtree(jobs.directory(job_id), ignore_errors=True)
    return {"deleted": True}


@app.put("/api/jobs/<job_id>/files/<int:index>")
def upload(job_id, index):
    length = request.content_length or 0
    offset = request.headers.get("Upload-Offset", "")
    if not length or length > jobs.UPLOAD_CHUNK or not re.fullmatch(r"[0-9]{1,12}", offset):
        abort(400, "上传分片无效。")
    job = job_or_404(jobs.get(job_id))
    if job["state"] != "draft" or index >= len(job["items"]):
        abort(409, "该文件无法继续上传。")
    item = job["items"][index]
    if item["kind"] != "file" or "copy_of" in item:
        abort(409, "该文件无法继续上传。")
    payload = request.get_data(cache=False)
    if len(payload) != length:
        abort(400, "上传分片不完整。")
    start = int(offset)
    if start + length > item["size"]:
        abort(413, "上传大小超过申报大小。")
    # 提前返回只认快照里已收齐的区间：区间单调增长，结论不会过期。
    # 不能用 uploaded() 的文件大小兜底——快照在读 body 前加载，可能尚无区间，
    # 而乱序分片已把稀疏文件撑到申报大小；慢分片会误判“已传完”跳过写入，
    # 留下永久空洞，导致 /start 一直 409。无区间/未收齐时落入下方写事务重新判定。
    ranges = item.get("ranges")
    if ranges is not None and sum(end - begin for begin, end in ranges) == item["size"]:
        return {"offset": min(start + length, item["size"])}
    path = jobs.source_path(job_id, index)
    completed = False
    with jobs.transaction() as db:
        job = job_or_404(jobs.load(job_id, db))
        if job["state"] != "draft":
            abort(409, "任务已提交。")
        target = job["items"][index]
        ranges = target.get("ranges")
        if ranges is None:
            existing = path.stat().st_size if path.exists() else 0
            ranges = [[0, existing]] if existing else []
        previous = sum(end - begin for begin, end in ranges)
        if previous == target["size"]:
            return {"offset": min(start + length, target["size"])}
        path.parent.mkdir(parents=True, exist_ok=True)
        fd = os.open(path, os.O_CREAT | os.O_RDWR, 0o600)
        try:
            written = 0
            while written < length:
                count = os.pwrite(fd, payload[written:], start + written)
                if count <= 0:
                    raise OSError("上传文件写入失败")
                written += count
            os.fsync(fd)
        finally:
            os.close(fd)
        target["ranges"] = merge_ranges(ranges, start, start + length)
        received = sum(end - begin for begin, end in target["ranges"])
        completed = received == target["size"] and previous != target["size"]
        jobs.save(job, db)
    if completed:
        storage.put(path, verify=True, evict=True)
    return {"offset": start + length}


SESSION_TTL = 1800
SESSION_PER_IP = 5


def session_or_404(db, token):
    if not re.fullmatch(r"[a-f0-9]{32}", token):
        abort(404, "上传会话不存在。")
    row = db.execute("SELECT data FROM upload_sessions WHERE token = ? AND created >= ?",
                     (token, time.time() - SESSION_TTL)).fetchone()
    if row is None:
        abort(404, "上传会话已过期，请重新扫码。")
    return json.loads(row[0])


def purge_sessions(db):
    cutoff = time.time() - SESSION_TTL
    committed_cutoff = time.time() - 60
    for token, in db.execute(
            "SELECT token FROM upload_sessions WHERE created < ?"
            " OR (json_extract(data, '$.committed_at') IS NOT NULL AND json_extract(data, '$.committed_at') < ?)",
            (cutoff, committed_cutoff)).fetchall():
        shutil.rmtree(jobs.session_directory(token), ignore_errors=True)
        db.execute("DELETE FROM upload_sessions WHERE token = ?", (token,))


def touch_session(db, token):
    db.execute("UPDATE upload_sessions SET data = json_set(data, '$.touched', ?) WHERE token = ?",
               (time.time(), token))


def item_ranges(item):
    # 兼容早期顺序追加的会话：无 ranges 时按磁盘已有字节视为连续区间。
    if "ranges" in item:
        return item["ranges"]
    return [[0, item.get("uploaded_legacy", 0)]] if item.get("uploaded_legacy") else []


def merge_ranges(ranges, start, end):
    merged = []
    for s, e in sorted(ranges + [[start, end]]):
        if merged and s <= merged[-1][1]:
            merged[-1][1] = max(merged[-1][1], e)
        else:
            merged.append([s, e])
    return merged


def session_received(token, session, index):
    item = session["items"][index]
    if "ranges" not in item:
        path = jobs.session_source_path(token, index)
        legacy = path.stat().st_size if path.exists() else 0
        item["ranges"] = [[0, legacy]] if legacy else []
    return sum(e - s for s, e in item["ranges"])


def new_session(db, address):
    # 仅统计近 5 分钟有活动的会话，避免被遗弃的会话占满名额。
    active = db.execute(
        "SELECT COUNT(*) FROM upload_sessions WHERE json_extract(data, '$.ip') = ?"
        " AND json_extract(data, '$.touched') > ?",
        (address, time.time() - 300)).fetchone()[0]
    if active >= SESSION_PER_IP:
        abort(400, "该网络同时进行的扫码上传过多，请先完成或取消已有上传。")
    token = uuid.uuid4().hex
    ticket = uuid.uuid4().hex
    now = time.time()
    db.execute("INSERT INTO upload_sessions VALUES (?, ?, ?)",
               (token, now, json.dumps({"items": [], "ip": address, "ticket": ticket,
                                        "touched": now, "beat": now})))
    jobs.session_directory(token).mkdir(parents=True, exist_ok=True)
    tenancy.register(token, "session")
    return token, ticket


def session_payload(token, ticket):
    return {"token": token, "ticket": ticket, **link_params(token, ticket)}


@app.post("/api/upload-sessions")
def create_upload_session():
    with jobs.transaction() as db:
        purge_sessions(db)
        token, ticket = new_session(db, request.remote_addr or "")
    return session_payload(token, ticket), 201


@app.post("/api/upload-sessions/<token>/renew")
def renew_upload_session(token):
    # 二维码一次性：扫描后即失效，只能在电脑端界面重新生成。
    with jobs.transaction() as db:
        session_or_404(db, token)
        purge_sessions(db)
        new_token, ticket = new_session(db, request.remote_addr or "")
        db.execute("DELETE FROM upload_sessions WHERE token = ?", (token,))
    shutil.rmtree(jobs.session_directory(token), ignore_errors=True)
    return session_payload(new_token, ticket), 201


# 心跳 2s 一次：容忍 1-2 次失败（网络抖动），连续 3 次失败（6s）+2s 在途余量后才判定中断。
DESKTOP_BEAT_WINDOW = 8


def upload_sign_key():
    secret = os.getenv("UPLOAD_SIGN_KEY") or app_password() or "zijing-asr-dev"
    return hashlib.sha256(("zijing-upload:" + secret).encode()).digest()


def upload_direct_netloc():
    # 扫码上传直连源站（IP）的 host：二维码与照片解码允许指向它；未配置时为空。
    return urlsplit(os.getenv("UPLOAD_DIRECT_ORIGIN", "")).netloc


def sign_link(token, ticket, exp):
    return hmac.new(upload_sign_key(), f"{token}|{ticket}|{exp}".encode(), hashlib.sha256).hexdigest()


def link_params(token, ticket):
    exp = int(time.time() + SESSION_TTL)
    return {"exp": exp, "sig": sign_link(token, ticket, exp)}


def check_link(token, get):
    # 二维码链接带 HMAC 签名与有效期：防伪造、防过期重放。
    ticket, exp, sig = get("t"), get("e"), get("s")
    if not ticket or not sig:
        return False
    try:
        exp = int(exp)
    except (TypeError, ValueError):
        return False
    if exp < time.time():
        return False
    return hmac.compare_digest(sig, sign_link(token, ticket, exp))


def mobile_guard(token):
    if not check_link(token, lambda key: request.headers.get(f"X-Upload-{key.upper()}")):
        abort(403, "上传链接无效或已过期。")


def desktop_alive(session):
    # 电脑端弹窗每 2 秒心跳；关闭/刷新/手动中断后心跳停止，手机端据此终止上传。
    return not session.get("closed") and time.time() - session.get("beat", 0) < DESKTOP_BEAT_WINDOW


@app.post("/api/upload-sessions/<token>/beat")
def upload_session_beat(token):
    body = request.get_json(silent=True) or {}
    closed = bool(body.get("closed"))
    with jobs.transaction() as db:
        session = session_or_404(db, token)
        now = time.time()
        session["touched"] = now
        if closed:
            session["closed"] = True
            session["closed_reason"] = body.get("reason") or "leave"
        else:
            session["beat"] = now
        db.execute("UPDATE upload_sessions SET data = ? WHERE token = ?",
                   (json.dumps(session, ensure_ascii=False), token))
    return {"alive": desktop_alive(session)}


@app.get("/api/upload-sessions/<token>")
def upload_session_status(token):
    # 心跳负责续活；状态轮询只读，避免与并发分片争抢写锁。
    with closing(jobs.connection()) as db:
        session = session_or_404(db, token)
    known_covers = set(request.args.get("known_covers", "").split(","))
    return {"scanned": bool(session.get("scanned")),
            "desktop_alive": desktop_alive(session),
            "committed": bool(session.get("committed")),
            "closed_reason": session.get("closed_reason"),
            "items": [{**{key: value for key, value in item.items()
                          if key != "cover" or str(index) not in known_covers},
                       "uploaded": session_received(token, session, index),
                       "done": session_received(token, session, index) == item["size"]}
                      for index, item in enumerate(session["items"])]}


@app.errorhandler(404)
def not_found(error):
    # 手机端链接失效统一展示样式化提示页，而非 Flask 默认错误页。
    if request.path.startswith("/m/"):
        return send_from_directory(app.static_folder, "mobile-expired.html"), 404
    return error


@app.get("/m/<token>/status")
def mobile_upload_status(token):
    mobile_guard(token)
    with closing(jobs.connection()) as db:
        session = session_or_404(db, token)
    return {"desktop_alive": desktop_alive(session),
            "committed": bool(session.get("committed")),
            "closed_reason": session.get("closed_reason"),
            "items": [{"index": index, "name": item["name"], "size": item["size"],
                       "received": session_received(token, session, index),
                       "ranges": item.get("ranges", [])}
                      for index, item in enumerate(session["items"])]}


@app.delete("/api/upload-sessions/<token>")
def delete_upload_session(token):
    with jobs.transaction() as db:
        session_or_404(db, token)
        db.execute("DELETE FROM upload_sessions WHERE token = ?", (token,))
    shutil.rmtree(jobs.session_directory(token), ignore_errors=True)
    return {"deleted": True}


@app.get("/api/upload-sessions/<token>/qr.svg")
def upload_session_qr(token):
    with jobs.transaction() as db:
        session_or_404(db, token)
    url = request.args.get("url", "")
    parsed = urlsplit(url)
    # 仅允许为本站本次会话生成二维码，避免被当作任意链接的二维码生成器。
    query = {key: values[0] for key, values in parse_qs(parsed.query).items()}
    if (parsed.scheme not in {"http", "https"} or parsed.netloc not in {request.host, upload_direct_netloc()}
            or parsed.path != f"/m/{token}" or len(url) > 2048
            or not check_link(token, query.get)):
        abort(400, "二维码地址无效。")
    buffer = io.BytesIO()
    # 高纠错等级 + 大模块：手机远距离/偏角更易识别。
    segno.make(url, error="Q").save(buffer, kind="svg", scale=6, border=2,
                                    dark="#172922", light="#ffffff")
    return Response(buffer.getvalue(), mimetype="image/svg+xml")


@app.get("/api/qr.svg")
def page_qr():
    url = request.args.get("url", "")
    parsed = urlsplit(url)
    # 仅为本站地址生成二维码，避免被当作任意链接的二维码生成器。
    if parsed.scheme not in {"http", "https"} or parsed.netloc != request.host or len(url) > 2048:
        abort(400, "二维码地址无效。")
    buffer = io.BytesIO()
    segno.make(url, error="M").save(buffer, kind="svg", scale=6, border=2,
                                    dark="#172922", light="#ffffff")
    return Response(buffer.getvalue(), mimetype="image/svg+xml")


@app.get("/m/<token>")
def mobile_upload_page(token):
    if not re.fullmatch(r"[a-f0-9]{32}", token):
        abort(404)
    if not check_link(token, request.args.get):
        return send_from_directory(app.static_folder, "mobile-expired.html"), 403
    resume = None
    with jobs.transaction() as db:
        row = db.execute("SELECT data FROM upload_sessions WHERE token = ?", (token,)).fetchone()
        if row is None:
            return send_from_directory(app.static_folder, "mobile-expired.html"), 410
        session = json.loads(row[0])
        touch_session(db, token)
        cookie = request.cookies.get(f"mres_{token}")
        if session.get("resume") and cookie and hmac.compare_digest(cookie, session["resume"]):
            pass  # 已扫码设备刷新/续传，凭恢复 cookie 放行。
        elif session.get("ticket") and request.args.get("t") == session["ticket"]:
            # 一次性扫码凭据：消费后二维码即失效，仅本设备凭 cookie 可再打开。
            resume = uuid.uuid4().hex
            session["ticket"] = None
            session["scanned"] = True
            session["resume"] = resume
            db.execute("UPDATE upload_sessions SET data = ? WHERE token = ?",
                       (json.dumps(session, ensure_ascii=False), token))
        else:
            return send_from_directory(app.static_folder, "mobile-expired.html"), 410
    response = send_from_directory(app.static_folder, "mobile-upload.html")
    if resume:
        response.set_cookie(f"mres_{token}", resume, max_age=SESSION_TTL,
                            httponly=True, samesite="Lax", path=f"/m/{token}")
    return response


@app.post("/m/<token>/items")
def mobile_upload_item(token):
    mobile_guard(token)
    with jobs.transaction() as db:
        session = session_or_404(db, token)
        touch_session(db, token)
        data = request.get_json(silent=True) or {}
        size = data.get("size")
        if type(size) is not int or not 0 < size <= jobs.FILE_LIMIT:
            abort(413, "文件为空或超过单文件大小限制。")
        if len(session["items"]) >= jobs.FILE_COUNT:
            abort(400, f"每批最多添加 {jobs.FILE_COUNT} 个来源。")
        if sum(item["size"] for item in session["items"]) + size > jobs.JOB_LIMIT:
            abort(413, "本批媒体总大小超过限制。")
        index = len(session["items"])
        session["items"].append({"name": filename(data.get("name"), f"媒体 {index + 1}"),
                                 "size": size, "ranges": []})
        db.execute("UPDATE upload_sessions SET data = ? WHERE token = ?",
                   (json.dumps(session, ensure_ascii=False), token))
    return {"index": index}


@app.post("/m/<token>/cover")
def mobile_upload_cover(token):
    mobile_guard(token)
    data = request.get_json(silent=True) or {}
    cover = data.get("data")
    index = data.get("index")
    if (type(index) is not int or not isinstance(cover, str)
            or not cover.startswith(("data:image/jpeg;base64,", "data:image/png;base64,"))
            or len(cover) > 400_000):
        abort(400, "封面数据无效。")
    with jobs.transaction() as db:
        session = session_or_404(db, token)
        touch_session(db, token)
        if index >= len(session["items"]):
            abort(409, "该文件不存在。")
        session["items"][index]["cover"] = cover
        db.execute("UPDATE upload_sessions SET data = ? WHERE token = ?",
                   (json.dumps(session, ensure_ascii=False), token))
    return {"ok": True}


@app.post("/m/<token>/scan-photo")
def mobile_scan_photo(token):
    # 无原生 BarcodeDetector 的浏览器（iOS WebKit）：系统相机拍摄二维码照片，服务端 zbar 解码。
    # 仅校验链接签名（会话可能已过期/被重新生成）；解码目标跳转时再按其自身签名与会话校验。
    if not check_link(token, lambda key: request.headers.get(f"X-Upload-{key.upper()}")):
        abort(403, "上传链接无效或已过期。")
    upload = request.files.get("file")
    if upload is None:
        abort(400, "请选择二维码照片。")
    payload = upload.read(8 * 1024 * 1024 + 1)
    if len(payload) > 8 * 1024 * 1024:
        abort(413, "照片超过 8MB 限制。")
    if payload[4:12] in (b"ftypheic", b"ftypheix", b"ftyphevc", b"ftypmif1"):
        abort(400, "照片为 HEIC 格式无法解码，请重拍（相机拍摄为 JPEG）或直接用系统相机扫码。")
    candidates = []
    try:
        # 屏幕翻拍常见模糊/摩尔纹/低对比：限尺寸+小图放大+自动对比+锐化多变体提高识别率。
        # 限制像素规模避免大图 zbar 解码耗时数分钟（表现为“一直识别中”）。
        from PIL import Image, ImageFilter, ImageOps
        with Image.open(io.BytesIO(payload)) as image:
            gray = image.convert("L")
            gray.thumbnail((1600, 1600), Image.LANCZOS)
            if max(gray.size) < 800:
                gray = gray.resize((gray.width * 2, gray.height * 2), Image.LANCZOS)
            for variant in (gray, ImageOps.autocontrast(gray),
                            ImageOps.autocontrast(gray).filter(ImageFilter.SHARPEN)):
                handle = tempfile.NamedTemporaryFile(suffix=".png", delete=False)
                variant.save(handle, format="PNG")
                handle.close()
                candidates.append(handle.name)
    except Exception:
        abort(400, "照片无法读取，请重拍或直接用系统相机扫码。")
    try:
        for candidate in candidates:
            try:
                result = subprocess.run(["zbarimg", "--raw", "-q", candidate],
                                        capture_output=True, text=True, timeout=8)
            except (OSError, subprocess.SubprocessError):
                abort(503, "服务端解码组件不可用，请用系统相机直接扫描新二维码。")
            for line in result.stdout.splitlines():
                line = line.strip()
                try:
                    url = urlsplit(line)
                except ValueError:
                    continue
                if (url.scheme in {"http", "https"} and url.netloc in {request.host, upload_direct_netloc()}
                        and re.fullmatch(r"/m/[a-f0-9]{32}", url.path)):
                    return {"url": line}
    finally:
        for candidate in candidates:
            os.unlink(candidate)
    abort(400, "照片未识别到有效新二维码，请对准电脑端二维码重拍。")


@app.put("/m/<token>/files/<int:index>")
def mobile_upload_chunk(token, index):
    mobile_guard(token)
    length = request.content_length or 0
    offset = request.headers.get("Upload-Offset", "")
    if not length or length > jobs.UPLOAD_CHUNK or not re.fullmatch(r"[0-9]{1,12}", offset):
        abort(400, "上传分片无效。")
    # 区间分片：允许乱序/并行上传与幂等重传；校验在短事务内完成，
    # 流式收 body 期间不持有 SQLite 写锁，避免阻塞电脑端轮询。
    start = int(offset)
    entered = time.monotonic()
    with closing(jobs.connection()) as db:
        session = session_or_404(db, token)
        if index >= len(session["items"]):
            abort(409, "该文件无法继续上传。")
        size = session["items"][index]["size"]
        if start >= size or start + length > size:
            abort(413, "上传大小超过申报大小。")
    app.logger.info("chunk enter token=%s offset=%s len=%s tx_wait=%.2fs",
                    token[:8], start, length, time.monotonic() - entered)
    path = jobs.session_source_path(token, index)
    path.parent.mkdir(parents=True, exist_ok=True)
    # 边收边按偏移落盘：电脑端轮询即可看到与手机发送几乎同步的进度。
    received = 0
    read_seconds = write_seconds = metadata_seconds = 0
    last_flush = time.monotonic()
    fd = os.open(path, os.O_CREAT | os.O_RDWR, 0o600)
    try:
        while received < length:
            phase = time.monotonic()
            block = request.stream.read(min(64 * 1024, length - received))
            read_seconds += time.monotonic() - phase
            if not block:
                break
            phase = time.monotonic()
            written = 0
            while written < len(block):
                count = os.pwrite(fd, block[written:], start + received + written)
                if count <= 0:
                    raise OSError("上传文件写入失败")
                written += count
            write_seconds += time.monotonic() - phase
            received += len(block)
            # 每 2 秒把已收区间登记一次：慢速网络下电脑端进度平滑推进，且减少写锁 churn。
            if time.monotonic() - last_flush >= 2:
                last_flush = time.monotonic()
                phase = time.monotonic()
                with jobs.transaction() as db:
                    session = session_or_404(db, token)
                    item = session["items"][index]
                    if "ranges" not in item:
                        session_received(token, session, index)
                    item["ranges"] = merge_ranges(item["ranges"], start, start + received)
                    db.execute("UPDATE upload_sessions SET data = ? WHERE token = ?",
                               (json.dumps(session, ensure_ascii=False), token))
                metadata_seconds += time.monotonic() - phase
        if received != length:
            abort(400, "上传分片不完整。")
    finally:
        os.close(fd)
    app.logger.info("chunk read done token=%s offset=%s read=%.2fs",
                    token[:8], start, time.monotonic() - entered)
    phase = time.monotonic()
    with jobs.transaction() as db:
        session = session_or_404(db, token)
        session["touched"] = time.time()
        item = session["items"][index]
        if "ranges" not in item:
            session_received(token, session, index)
        item["ranges"] = merge_ranges(item["ranges"], start, start + length)
        total = sum(e - s for s, e in item["ranges"])
        db.execute("UPDATE upload_sessions SET data = ? WHERE token = ?",
                   (json.dumps(session, ensure_ascii=False), token))
    # 收齐才 fsync：减少慢盘停顿。
    if total == size:
        with path.open("rb") as handle:
            os.fsync(handle.fileno())
    metadata_seconds += time.monotonic() - phase
    elapsed = time.monotonic() - entered
    app.logger.info("chunk complete token=%s offset=%s bytes=%s total=%.3fs read=%.3fs write=%.3fs metadata=%.3fs",
                    token[:8], start, length, elapsed, read_seconds, write_seconds, metadata_seconds)
    response = jsonify(offset=start + length, received=total)
    response.headers["Server-Timing"] = (
        f"read;dur={read_seconds * 1000:.1f}, write;dur={write_seconds * 1000:.1f}, "
        f"metadata;dur={metadata_seconds * 1000:.1f}")
    return response


IMAGE_LIMIT = 20 * 1024 * 1024


def editor_image_dir():
    return tenancy.org_root(tenancy.current_org()) / "editor-images"


def sniff_image(payload):
    if payload.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if payload.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if payload.startswith((b"GIF87a", b"GIF89a")):
        return "image/gif"
    if payload.startswith(b"RIFF") and payload[8:12] == b"WEBP":
        return "image/webp"
    return None


@app.post("/api/editor/images")
def upload_editor_image():
    image_id = uuid.uuid4().hex
    folder = editor_image_dir()
    folder.mkdir(parents=True, exist_ok=True)
    upload = request.files.get("file")
    if upload is not None:
        payload = upload.read(IMAGE_LIMIT + 1)
    else:
        data = request.get_json(silent=True) or {}
        if isinstance(data.get("base64"), str):
            raw = data["base64"]
            raw = raw.split(",", 1)[1] if raw.startswith("data:") else raw
            try:
                payload = base64.b64decode(raw, validate=True)
            except (ValueError, TypeError):
                abort(400, "图片数据无效。")
        elif isinstance(data.get("url"), str):
            temporary = folder / f"{image_id}.tmp"
            try:
                media.download(data["url"], temporary, IMAGE_LIMIT)
                payload = temporary.read_bytes()
            except asr.ServiceError as exc:
                abort(400, str(exc))
            finally:
                temporary.unlink(missing_ok=True)
        else:
            abort(400, "请提供图片文件、base64 或图片链接。")
    if len(payload) > IMAGE_LIMIT:
        abort(413, "图片超过 20MB 限制。")
    mime = sniff_image(payload)
    if not mime:
        abort(400, "仅支持 PNG、JPEG、GIF、WebP 图片。")
    (folder / image_id).write_bytes(payload)
    storage.put(folder / image_id, verify=True, evict=True)
    with jobs.transaction() as db:
        db.execute("INSERT INTO editor_images VALUES (?, ?, ?, ?)",
                   (image_id, time.time(), mime, len(payload)))
    tenancy.register(image_id, "editor_image")
    return {"url": f"/editor/images/{image_id}"}, 201


@app.get("/editor/images/<image_id>")
def editor_image(image_id):
    if not re.fullmatch(r"[a-f0-9]{32}", image_id):
        abort(404)
    with closing(jobs.connection()) as db:
        row = db.execute("SELECT mime FROM editor_images WHERE id = ?", (image_id,)).fetchone()
    path = editor_image_dir() / image_id
    if row is None or not storage.exists(path):
        abort(404)
    return storage.serve(path, mimetype=row[0], max_age=31536000,
                         as_attachment=bool(request.args.get("download")),
                         download_name=f"{image_id}{mimetypes.guess_extension(row[0]) or '.png'}")


@app.post("/api/upload-sessions/<token>/reading-upload", defaults={"reading_upload": True})
@app.post("/api/upload-sessions/<token>/commit")
def commit_upload_session(token, reading_upload=False):
    if not reading_upload and not asr.api_key():
        abort(503, "服务端尚未配置百炼 API Key。")
    with jobs.transaction() as db:
        session = session_or_404(db, token)
        if not session["items"]:
            abort(400, "请先用手机扫码上传音视频。")
        for index, item in enumerate(session["items"]):
            if session_received(token, session, index) != item["size"]:
                abort(409, "仍有文件未上传完成。")
        definition = {
            "items": [{"kind": "file", "name": item["name"], "size": item["size"], "start": 0, "end": None}
                      for item in session["items"]],
            "groups": [{"indices": [index], "name": "", "merge_media": False}
                       for index in range(len(session["items"]))],
        }
        items, groups, options = build_plan(definition)
        # 标记已提交但保留会话 60s：手机端丢失的末片确认/重传仍可收尾，避免误报终止。
        session["committed"] = True
        session["committed_at"] = time.time()
        db.execute("UPDATE upload_sessions SET data = ? WHERE token = ?",
                   (json.dumps(session, ensure_ascii=False), token))
    # jobs.create 自带事务，不能嵌套在外层写事务内。
    job = jobs.create(items, groups, options)
    for index in range(len(items)):
        shutil.copyfile(jobs.session_source_path(token, index), jobs.source_path(job["id"], index))
        storage.put(jobs.source_path(job["id"], index), verify=True, evict=True)
    return public_job(job), 201


@app.post("/api/jobs/from-media")
def create_job_from_media():
    # 从文件中心已有的音视频直接建转录任务：复制其源文件到新任务，无需重新上传。
    if not asr.api_key():
        abort(503, "服务端尚未配置百炼 API Key。")
    data = request.get_json(silent=True) or {}
    sources = data.get("sources")
    if not isinstance(sources, list) or not 1 <= len(sources) <= jobs.FILE_COUNT:
        abort(400, f"每批请选择 1 至 {jobs.FILE_COUNT} 个音视频。")
    resolved = []
    total = 0
    for source in sources:
        if not isinstance(source, dict):
            abort(400, "音视频来源无效。")
        job_id, index = source.get("job_id"), source.get("index")
        if not isinstance(job_id, str) or not re.fullmatch(r"[a-f0-9]{32}", job_id) or type(index) is not int:
            abort(400, "音视频来源无效。")
        origin = job_or_404(jobs.get(job_id))
        if not 0 <= index < len(origin["items"]) or "copy_of" in origin["items"][index]:
            abort(400, "音视频来源无效。")
        path = downloadable_source(origin, index)
        if path is None:
            abort(409, "所选文件尚未上传完成。")
        size = storage.stat(path).st_size
        resolved.append((job_id, index, origin["items"][index]["name"], size))
        total += size
    if total > jobs.JOB_LIMIT:
        abort(413, "所选音视频总大小超过本批限制。")
    definition = {
        "items": [{"kind": "file", "name": name, "size": size, "start": 0, "end": None}
                  for _, _, name, size in resolved],
        "groups": [{"indices": [index], "name": "", "merge_media": False}
                   for index in range(len(resolved))],
        "mode": data.get("mode", "raw"), "language": data.get("language", ""),
    }
    items, groups, options = build_plan(definition)
    if options["mode"] != "raw" or options["language"]:
        try:
            asr.text_settings()
        except asr.ServiceError as exc:
            abort(503, str(exc))
    job = jobs.create(items, groups, options)
    # jobs.create 自带事务；复制与对象存储校验放在事务外，避免长时间持写锁。
    for index, (job_id, source_index, _, size) in enumerate(resolved):
        source = storage.materialize(jobs.source_path(job_id, source_index))
        shutil.copyfile(source, jobs.source_path(job["id"], index))
        storage.put(jobs.source_path(job["id"], index), verify=True, evict=True)
    with jobs.transaction() as db:
        fresh = jobs.load(job["id"], db)
        for index, (_, _, _, size) in enumerate(resolved):
            fresh["items"][index]["ranges"] = [[0, size]]
        jobs.save(fresh, db)
    return public_job(jobs.get(job["id"])), 201


@app.put("/api/jobs/<job_id>/rename")
def rename_job_file(job_id):
    # 文件中心重命名：改源文件名（kind=file）或转录文本名（kind=output）。
    data = request.get_json(silent=True) or {}
    kind, index, name = data.get("kind"), data.get("index"), data.get("name")
    if kind not in ("file", "output") or type(index) is not int or not isinstance(name, str) or not name.strip():
        abort(400, "重命名参数无效。")
    with jobs.transaction() as db:
        job = job_or_404(jobs.load(job_id, db))
        if job["state"] in {"queued", "running"}:
            abort(409, "任务正在处理中，完成后才能重命名。")
        if kind == "file":
            if not 0 <= index < len(job["items"]) or "copy_of" in job["items"][index]:
                abort(400, "文件不存在。")
            item = job["items"][index]
            cleaned = filename(name, item["name"])
            suffix = Path(item["name"]).suffix
            if suffix and not Path(cleaned).suffix:
                cleaned = filename(cleaned + suffix, item["name"])
            item["name"] = cleaned
            result = cleaned
        else:
            if not 0 <= index < len(job["groups"]):
                abort(400, "文件不存在。")
            group = job["groups"][index]
            base = filename(name, Path(group["name"]).stem, output=True)
            taken = {other["name"].casefold() for i, other in enumerate(job["groups"]) if i != index}
            candidate, count = base + ".txt", 2
            while candidate.casefold() in taken:
                candidate = f"{base} ({count}).txt"
                count += 1
            group["name"] = candidate
            result = candidate
        jobs.save(job, db)
    return {"name": result}


@app.post("/api/jobs/<job_id>/start")
def start(job_id):
    if storage.enabled():
        pending = job_or_404(jobs.get(job_id))
        if pending["state"] == "draft":
            for index, item in enumerate(pending["items"]):
                if item["kind"] == "file" and "copy_of" not in item and uploaded(job_id, index, pending) == item["size"]:
                    storage.put(jobs.source_path(job_id, index), verify=True, evict=True)
    with jobs.transaction() as db:
        job = job_or_404(jobs.load(job_id, db))
        if job["state"] == "draft":
            if any(item["kind"] == "file" and "copy_of" not in item and uploaded(job_id, index, job) != item["size"]
                   for index, item in enumerate(job["items"])):
                abort(409, "请先上传所有文件。")
            job.update(state="queued", message="等待后台处理")
            jobs.save(job, db)
    return public_job(job), 202


@app.post("/api/jobs/<job_id>/retry")
def retry(job_id):
    with jobs.transaction() as db:
        job = job_or_404(jobs.load(job_id, db))
        if job["state"] in {"failed", "partial"}:
            job.update(state="queued", message="等待重试")
            jobs.save(job, db)
        elif job["state"] not in {"queued", "running"}:
            abort(409, "此任务无法重试。")
    return public_job(job), 202


@app.get("/api/jobs/<job_id>/outputs/<int:index>")
def output(job_id, index):
    job = job_or_404(jobs.get(job_id))
    if index >= len(job["groups"]) or job["groups"][index]["state"] != "done":
        abort(404, "输出尚未生成。")
    path = storage.materialize(jobs.directory(job_id) / f"output-{index}.txt")
    if not path.is_file():
        abort(404, "输出文件不存在。")
    return send_file(path, as_attachment=not bool(request.args.get("preview")),
                     download_name=job["groups"][index]["name"],
                     mimetype="text/plain", max_age=0)


if __name__ == "__main__":
    app.run(host="127.0.0.1", port=int(os.getenv("PORT", "8080")))
