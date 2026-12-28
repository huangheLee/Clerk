"""HTTP routes for the transcription document workflow."""
import http.client
import json
import mimetypes
import re
import shutil
import uuid
from email.message import Message
from contextlib import closing
from html.parser import HTMLParser
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.parse import quote, urljoin

from flask import Blueprint, abort, request, send_file

import asr
import document_versions
import documents
import jobs
import object_storage as storage
import media
import publishing
import reading_audio

bp = Blueprint("documents", __name__, url_prefix="/api")
TEXT_LIMIT = 8 * 1024 * 1024
LAKE_LIMIT = 6 * 1024 * 1024
MEDIA_SUFFIXES = {".3g2", ".3gp", ".aac", ".aiff", ".amr", ".asf", ".avi", ".flac", ".flv", ".m2ts",
                  ".m4a", ".m4v", ".mkv", ".mov", ".mp3", ".mp4", ".mpeg", ".mpegts", ".mpg",
                  ".mts", ".ogg", ".rm", ".ts", ".wav", ".webm", ".wma"}


def payload():
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        abort(400, "请提交有效的文档数据。")
    return data


def required_doc(doc):
    if doc is None:
        abort(404, "文档不存在。")
    return doc


def editable(doc, data):
    if doc["state"] in documents.WORKING:
        abort(409, "文档正在处理，请稍后再试。")
    if type(data.get("version")) is not int or doc["version"] != data["version"]:
        abort(409, "文档已有更新，请重新打开文档后再操作。")


def text_value(value, limit, allow_empty=False):
    if (not isinstance(value, str) or len(value.encode("utf-8", "replace")) > limit
            or (not allow_empty and not value.strip()) or "\x00" in value
            or any(0xD800 <= ord(char) <= 0xDFFF for char in value)):
        abort(400, "文档或词条内容无效，或超过长度限制。")
    return value


def word_entries(words, word_pairs=None):
    """Validate bilingual proper-noun entries while keeping the legacy flat words list."""
    if not isinstance(words, list):
        abort(400, "每组最多 300 个专有名词条目。")
    if word_pairs is None:
        if len(words) > 300:
            abort(400, "每组最多 300 个专有名词条目。")
        terms = [text_value(word, 240).strip() for word in words]
        return list(dict.fromkeys(terms)), None
    if len(words) > 600 or not isinstance(word_pairs, list) or len(word_pairs) > 300:
        abort(400, "每组最多 300 个专有名词条目。")
    pairs = []
    seen = set()
    terms = []
    for pair in word_pairs:
        if not isinstance(pair, dict):
            abort(400, "专有名词中英文配置格式无效。")
        zh = text_value(pair.get("zh", ""), 240, allow_empty=True).strip()
        en = text_value(pair.get("en", ""), 240, allow_empty=True).strip()
        explanation = text_value(pair.get("explanation", ""), 1200, allow_empty=True).strip()
        if not (zh or en) or (zh, en) in seen:
            continue
        seen.add((zh, en))
        pairs.append({"zh": zh, "en": en, "explanation": explanation})
        terms.extend(value for value in (zh, en) if value)
    return list(dict.fromkeys(terms)), pairs


def preserve_word_pairs(previous, words):
    terms = set(words)
    pairs = []
    covered = set()
    for pair in documents.group_word_pairs(previous):
        zh = pair["zh"] if pair["zh"] in terms else ""
        en = pair["en"] if pair["en"] in terms else ""
        if zh or en:
            pairs.append({"zh": zh, "en": en, "explanation": pair.get("explanation", "")})
            covered.update(value for value in (zh, en) if value)
    pairs.extend({"zh": term, "en": "", "explanation": ""} for term in words if term not in covered)
    return pairs


def editor_document(doc, status_only=False):
    visible = {key: value for key, value in doc.items() if key != "yuque"}
    visible["source_view"] = documents.source_view(doc)
    if status_only:
        # 处理中的状态轮询：正文不变，省去整篇正文与编辑器 HTML 的重复渲染和传输。
        for key in ("body", "editor_html", "lake"):
            visible.pop(key, None)
    else:
        visible["editor_html"] = publishing.render_markup(document_versions.source_body(doc))
    with closing(jobs.connection()) as db:
        visible["group_id"] = documents.decision_group(db, doc, documents.preferences(db))["id"]
    return visible


def invalidate_review(doc):
    for edit in doc["review"]:
        if edit["status"] == "pending":
            edit["status"] = "stale"


@bp.get("/dictionary")
def dictionary():
    return documents.preferences()


@bp.get("/workflow-prompts")
def workflow_prompts():
    settings = documents.preferences()
    group = request.args.get("group", "")
    return {"prompts": settings.get("workflow_prompts_by_group", {}).get(group, settings.get("workflow_prompts", {}))}


@bp.put("/workflow-prompts")
def update_workflow_prompts():
    data = payload()
    prompts = data.get("prompts")
    group = text_value(data.get("group", ""), 160, allow_empty=True)
    if not isinstance(prompts, dict) or set(prompts) != set(documents.WORKFLOW_PROMPT_KEYS):
        abort(400, "整理步骤提示词格式无效。")
    with jobs.transaction() as db:
        settings = documents.preferences(db)
        scoped = settings.setdefault("workflow_prompts_by_group", {})
        current = scoped.get(group, settings.get("workflow_prompts", {})) if group else settings.get("workflow_prompts", {})
        if data.get("previous") != current:
            abort(409, "整理步骤提示词已更新，请重新打开后再保存。")
        normalized = {}
        for key in documents.WORKFLOW_PROMPT_KEYS:
            value = text_value(prompts[key], 48000).strip()
            if not value:
                abort(400, "整理步骤提示词不能为空。")
            normalized[key] = value
        if group:
            scoped[group] = normalized
        else:
            settings["workflow_prompts"] = normalized
        documents.save_preferences(db, settings)
        result = normalized
    return {"prompts": result}


@bp.get("/workflow-templates")
def workflow_templates():
    settings = documents.preferences()
    group = request.args.get("group", "")
    return {"templates": settings.get("workflow_templates_by_group", {}).get(group, settings.get("workflow_templates", {}))}


@bp.put("/workflow-templates")
def update_workflow_templates():
    data = payload()
    templates = data.get("templates")
    group = text_value(data.get("group", ""), 160, allow_empty=True)
    if not isinstance(templates, dict) or set(templates) != set(documents.WORKFLOW_TEMPLATE_KEYS):
        abort(400, "整理模板配置格式无效。")
    with jobs.transaction() as db:
        settings = documents.preferences(db)
        scoped = settings.setdefault("workflow_templates_by_group", {})
        current = scoped.get(group, settings.get("workflow_templates", {})) if group else settings.get("workflow_templates", {})
        if data.get("previous") != current:
            abort(409, "整理模板已更新，请重新打开后再保存。")
        normalized = {}
        for key in documents.WORKFLOW_TEMPLATE_KEYS:
            limit = 192000 if key in {"script", "notes"} else 12000
            value = text_value(templates[key], limit).strip()
            if not value:
                abort(400, "整理模板不能为空。")
            if key == "bilingual" and not all(marker in value for marker in ("{{中文}}", "{{英文}}")):
                abort(400, "双语模板必须包含 {{中文}} 和 {{英文}} 占位符。")
            normalized[key] = value
        if group:
            scoped[group] = normalized
        else:
            settings["workflow_templates"] = normalized
        documents.save_preferences(db, settings)
        result = normalized
    return {"templates": result}


@bp.get("/task-groups")
def task_groups():
    with closing(jobs.connection()) as db:
        result = {"task_groups": documents.preferences(db)["task_groups"]}
        job_id = request.args.get("job_id")
        if job_id:
            result["assigned_group"] = documents.task_members(db, [job_id]).get(job_id)
        return result


WORKBENCH_COLORS = ("", "gray", "red", "orange", "yellow", "green", "blue", "purple")


def workbench_color(value):
    if not isinstance(value, str) or value not in WORKBENCH_COLORS:
        abort(400, "底色无效。")
    return value


def workbench_content(widget, entry, required):
    # 卡片/区块内容：表格(rows) 或 步骤/时间线/链接(items)。区块内容可选。
    title_align = widget.get("title_align", "left")
    if title_align not in ("left", "center", "right"):
        abort(400, "标题对齐无效。")
    entry["title_align"] = title_align
    entry["title_hidden"] = widget.get("title_hidden", False) is True
    style = widget.get("style", "grid")
    if style not in ("grid", "steps", "row", "timeline", "links"):
        abort(400, "卡片样式无效。")
    entry["style"] = style
    if style == "grid":
        rows = widget.get("rows")
        if rows is None:
            if required:
                abort(400, "表格行数无效（1-50 行）。")
            return
        if not isinstance(rows, list) or not 1 <= len(rows) <= 50:
            abort(400, "表格行数无效（1-50 行）。")
        clean_rows = []
        for row in rows:
            if not isinstance(row, list) or not 1 <= len(row) <= 8:
                abort(400, "表格列数无效（1-8 列）。")
            clean = []
            for cell in row:
                if not isinstance(cell, dict):
                    abort(400, "表格单元格格式无效。")
                text = text_value(cell.get("text", ""), 480, allow_empty=True).strip()
                url = text_value(cell.get("url", ""), 6144, allow_empty=True).strip()
                if url and not url.startswith(("https://", "http://", "#")):
                    abort(400, "超链接仅支持 http(s) 链接或 # 开头的页内地址。")
                clean.append({"text": text, "url": url})
            clean_rows.append(clean)
        entry["rows"] = clean_rows
        row_colors = widget.get("row_colors")
        if row_colors is not None:
            if not isinstance(row_colors, list) or len(row_colors) != len(rows):
                abort(400, "行底色数量与行数不一致。")
            entry["row_colors"] = [workbench_color(value) for value in row_colors]
    else:
        items = widget.get("items", [])
        if not isinstance(items, list) or len(items) > 50:
            abort(400, "条目数量无效（最多 50 项）。")
        clean = []
        for item in items:
            if not isinstance(item, dict):
                abort(400, "条目格式无效。")
            text = text_value(item.get("text", ""), 480, allow_empty=True).strip()
            url = text_value(item.get("url", ""), 6144, allow_empty=True).strip()
            if url and not url.startswith(("https://", "http://", "#")):
                abort(400, "超链接仅支持 http(s) 链接或 # 开头的页内地址。")
            icon = text_value(item.get("icon", ""), 40, allow_empty=True).strip()
            clean.append({"text": text, "url": url, "icon": icon})
        entry["items"] = clean


def workbench_widget(widget, seen, top=True):
    """校验单个组件：最近编辑 / 超链接表格 / 区块（可含子卡片，禁止嵌套区块）。"""
    if not isinstance(widget, dict):
        abort(400, "工作台组件格式无效。")
    wid = widget.get("id")
    if not isinstance(wid, str) or not wid.isascii() or not 1 <= len(wid) <= 64 or wid in seen:
        abort(400, "工作台组件标识无效。")
    seen.add(wid)
    if len(seen) > 30:
        abort(400, "工作台组件数量无效（含区块内卡片最多 30 个）。")
    kind = widget.get("type")
    if kind not in ("recent", "table", "zone", "text", "spacer") or (kind == "zone" and not top):
        abort(400, "工作台组件类型无效。")
    entry = {"id": wid, "type": kind}
    color = workbench_color(widget.get("color", ""))
    if color:
        entry["color"] = color
    if kind == "table":
        entry["title"] = text_value(widget.get("title", ""), 240).strip()
        workbench_content(widget, entry, required=True)
    elif kind == "zone":
        entry["title"] = text_value(widget.get("title", ""), 240).strip()
        workbench_content(widget, entry, required=False)
        children = widget.get("children", [])
        if not isinstance(children, list) or len(children) > 10:
            abort(400, "区块内卡片数量无效（最多 10 个）。")
        entry["children"] = [workbench_widget(child, seen, top=False) for child in children]
    elif kind == "text":
        entry["text"] = text_value(widget.get("text", ""), 20000, allow_empty=True)
    if top:
        # 自由画布坐标与尺寸（10px 网格吸附在客户端完成）；旧布局缺省时由前端自动摆放。
        for key in ("x", "y", "w", "h"):
            value = widget.get(key)
            if value is None:
                continue
            minimum, maximum = (0, 20000) if key in ("x", "y") else (10, 4000)
            if type(value) is not int or not minimum <= value <= maximum:
                abort(400, "工作台组件位置或尺寸无效。")
            entry[key] = value
    return entry


def workbench_has_recent(widgets):
    return any(w["type"] == "recent" or workbench_has_recent(w.get("children", [])) for w in widgets)


def workbench_widgets(data):
    widgets = data.get("widgets")
    if not isinstance(widgets, list) or not 1 <= len(widgets) <= 30:
        abort(400, "工作台组件数量无效。")
    seen = set()
    result = [workbench_widget(widget, seen) for widget in widgets]
    if not workbench_has_recent(result):
        result.insert(0, {"id": "recent", "type": "recent"})
    return result


def workbench_group(settings):
    key = request.args.get("group") or settings["task_groups"][0]["id"]
    if not any(group["id"] == key for group in settings["task_groups"]):
        abort(404, "分组不存在。")
    return key


@bp.get("/workbench")
def workbench():
    settings = documents.preferences()
    key = workbench_group(settings)
    return {"widgets": settings["workbenches"].get(key) or [{"id": "recent", "type": "recent"}],
            "group_id": key, "task_groups": settings["task_groups"]}


@bp.put("/workbench")
def update_workbench():
    widgets = workbench_widgets(payload())
    with jobs.transaction() as db:
        settings = documents.preferences(db)
        key = workbench_group(settings)
        settings["workbenches"][key] = widgets
        documents.save_preferences(db, settings)
    return {"widgets": widgets, "group_id": key}


FILE_IMAGE_SUFFIXES = {".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".svg"}
FILE_AUDIO_SUFFIXES = {".mp3", ".wav", ".m4a", ".aac", ".flac", ".ogg", ".opus", ".wma", ".amr", ".aiff"}
FILE_VIDEO_SUFFIXES = {".mp4", ".mov", ".mkv", ".avi", ".webm", ".flv", ".ts", ".m4v", ".wmv", ".3gp",
                       ".3g2", ".mpeg", ".mpg", ".m2ts", ".mts", ".asf", ".rm"}


def uploaded_file_type(name, probe_video=None):
    # 有 ffprobe 缓存时以探测结果为准，其余按扩展名归类；办公/文本文件统一归入「文本」。
    if probe_video is not None:
        return "video" if probe_video else "audio"
    suffix = Path(name).suffix.lower()
    if suffix in FILE_IMAGE_SUFFIXES:
        return "image"
    if suffix in FILE_AUDIO_SUFFIXES:
        return "audio"
    if suffix in FILE_VIDEO_SUFFIXES:
        return "video"
    return "text"


@bp.get("/files")
def file_center():
    # 文件中心：每个分组一个文件空间，聚合在线文档、上传媒体、转录文本与编辑器图片。
    settings = documents.preferences()
    key = workbench_group(settings)
    groups = settings["task_groups"]
    default = next((g for g in groups if g["name"] == "默认"), groups[0])
    files = []
    with closing(jobs.connection()) as db:
        docs = [(summary, documents.read(db, summary["id"])) for summary in documents.list_documents(db)]
        doc_groups = {}
        for summary, doc in docs:
            group = documents.decision_group(db, doc, settings)
            doc_groups[doc["id"]] = group["id"]
            if group["id"] != key:
                continue
            files.append({"id": doc["id"], "name": doc["title"], "type": "document", "kind": doc["kind"],
                          "updated": doc["updated"], "url": "#doc=" + doc["id"]})
        rows = db.execute("SELECT id, data FROM jobs ORDER BY created DESC").fetchall()
        members = documents.task_members(db, [row[0] for row in rows])
        for job_id, data in rows:
            if (members.get(job_id) or default["id"]) != key:
                continue
            job = json.loads(data)
            root = jobs.directory(job_id)
            for index, item in enumerate(job["items"]):
                if "copy_of" in item:
                    continue
                path = root / f"source-{index}"
                try:
                    size = storage.stat(path).st_size
                except OSError:
                    continue
                if not size or (item["kind"] == "file" and size != item.get("size")):
                    continue
                probe_video = None
                try:
                    probe = json.loads((root / f"probe-{index}.json").read_text(encoding="utf-8"))
                    if probe.get("v") == 2 and probe.get("size") == size:
                        probe_video = bool(probe.get("video"))
                except (OSError, ValueError):
                    pass
                files.append({"id": f"{job_id}-{index}", "name": item["name"],
                              "type": uploaded_file_type(item["name"], probe_video), "size": size,
                              "updated": storage.stat(path).st_mtime,
                              "url": f"/api/jobs/{job_id}/files/{index}", "job_id": job_id})
            for index, group in enumerate(job["groups"]):
                if group.get("state") != "done":
                    continue
                path = root / f"output-{index}.txt"
                try:
                    stat = storage.stat(path)
                except OSError:
                    continue
                files.append({"id": f"{job_id}-output-{index}", "name": group["name"], "type": "text",
                              "size": stat.st_size, "updated": stat.st_mtime,
                              "url": f"/api/jobs/{job_id}/outputs/{index}", "job_id": job_id})
        # 编辑器图片归属引用它的文档所在分组；未被引用的图片归入默认分组。
        image_groups = {}
        for summary, doc in docs:
            text = (doc.get("body") or "") + json.dumps(doc.get("lake") or "", ensure_ascii=False)
            for image_id in re.findall(r"/editor/images/([a-f0-9]{32})", text):
                image_groups.setdefault(image_id, doc_groups[doc["id"]])
        for image_id, created, mime, size in db.execute(
                "SELECT id, created, mime, size FROM editor_images ORDER BY created DESC"):
            if image_groups.get(image_id, default["id"]) != key:
                continue
            extension = mimetypes.guess_extension(mime) or ".png"
            files.append({"id": image_id, "name": f"图片 {image_id[:8]}{extension}", "type": "image",
                          "size": size, "updated": created, "url": f"/editor/images/{image_id}"})
    files.sort(key=lambda item: item["updated"], reverse=True)
    return {"files": files, "group_id": key, "task_groups": groups}


@bp.get("/task-groups/<key>/impact")
def task_group_impact(key):
    # 删除分组前的影响清单：专有名词/替换规则/转录任务/线下活动数量。
    with closing(jobs.connection()) as db:
        settings = documents.preferences(db)
        group = next((g for g in settings["task_groups"] if g["id"] == key), None)
        if not group:
            abort(404, "任务分组不存在。")
        contents = settings["groups"].get(group["name"], {"words": [], "rules": {}})
        tasks = db.execute("SELECT COUNT(*) FROM task_group_members WHERE group_id=?", (key,)).fetchone()[0]
        activities = activities_count(db, key)
    return {"name": group["name"], "words": len(contents.get("words", [])),
            "rules": len(contents.get("rules", {})), "tasks": tasks, "activities": activities}


def activities_count(db, key):
    # 活动表由 activities 模块建立；未启用时按 0 处理。
    if not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='activities'").fetchone():
        return 0
    return db.execute("SELECT COUNT(*) FROM activities WHERE category_id=?", (key,)).fetchone()[0]


def new_group(name):
    return {"id": uuid.uuid4().hex, "name": name, "note": ""}


TASK_GROUP_MENUS = ("workbench", "dictionary", "transcription", "activities", "files")


def task_group_menus(value):
    if not isinstance(value, list) or any(m not in TASK_GROUP_MENUS for m in value):
        abort(400, "显示菜单设置无效。")
    return [m for m in TASK_GROUP_MENUS if m in value]


@bp.post("/task-groups")
def manage_task_groups():
    data = payload()
    action = data.get("action")
    with jobs.transaction() as db:
        settings = documents.preferences(db)
        groups = settings["task_groups"]
        contents = settings["groups"]
        if action == "import":
            names, members = data.get("names"), data.get("members")
            if not isinstance(names, list) or not isinstance(members, dict):
                abort(400, "旧任务分组格式无效。")
            legacy = dict(db.execute("SELECT name, group_id FROM legacy_task_groups"))
            by_name = {g["name"]: g["id"] for g in groups}
            active_ids = set(by_name.values())
            for raw in names:
                name = text_value(raw, 160).strip()
                if name in legacy:
                    if legacy[name] in active_ids:
                        by_name[name] = legacy[name]
                    else:
                        by_name.pop(name, None)
                    continue
                if name not in by_name:
                    group = new_group(name)
                    groups.append(group)
                    contents[name] = {"words": [], "rules": {}}
                    by_name[name] = group["id"]
                db.execute("INSERT INTO legacy_task_groups VALUES (?, ?)", (name, by_name[name]))
                legacy[name] = by_name[name]
                active_ids.add(by_name[name])
            for job_id, name in members.items():
                if isinstance(name, str) and name in by_name:
                    db.execute("""INSERT OR IGNORE INTO task_group_members (job_id, group_id)
                                  SELECT id, ? FROM jobs WHERE id = ?""", (by_name[name], job_id))
        else:
            if data.get("previous") != groups:
                abort(409, "任务分组已更新，请刷新后重试。")
            group = next((g for g in groups if g["id"] == data.get("id")), None)
            if action == "create":
                if len(groups) >= 50:
                    abort(400, "最多只能创建 50 个任务分组。")
                group = new_group("")
                groups.append(group)
            elif not group:
                abort(404, "任务分组不存在。")
            if action in ("edit", "delete"):
                db.execute("INSERT OR IGNORE INTO legacy_task_groups VALUES (?, ?)", (group["name"], group["id"]))
            if action in ("create", "edit"):
                name = text_value(data.get("name"), 160).strip()
                if name in ("未分组", "全部任务") or (name != group["name"] and name in contents):
                    abort(400, "分组名已使用，请更换名称。")
                note = text_value(data.get("note", ""), 2000, allow_empty=True).strip()
                old_name = group["name"]
                contents[name] = contents.pop(group["name"], {"words": [], "rules": {}})
                for field in ("workflow_prompts_by_group", "workflow_templates_by_group"):
                    scoped = settings.get(field, {})
                    if old_name != name and old_name in scoped:
                        scoped[name] = scoped.pop(old_name)
                if action == "create":
                    # 新建分组时可一并提交专有名词与替换规则，校验与词表保存一致。
                    words, rules = data.get("words", []), data.get("rules", {})
                    unique_words, word_pairs = word_entries(words, data.get("word_pairs"))
                    if not isinstance(rules, dict) or len(rules) > 300:
                        abort(400, f"分组「{name}」的固定替换最多 300 条。")
                    contents[name] = {
                        "words": unique_words,
                        "rules": {text_value(term, 720).strip(): text_value(value, 720, allow_empty=True)
                                  for term, value in rules.items()},
                    }
                    if word_pairs is not None:
                        contents[name]["word_pairs"] = word_pairs
                    conflict = rule_word_conflict(contents[name]["words"], contents[name]["rules"])
                    if conflict:
                        abort(400, f"替换规则「{conflict[0]}」的替换前文本包含专有名词「{conflict[1]}」，请修改后再保存。")
                group.update(name=name, note=note)
                if action == "create":
                    # 默认在所有菜单显示（与前端一致），避免新建分组在分组管理/工作台等页面被隐藏。
                    group["menus"] = task_group_menus(data.get("menus", list(TASK_GROUP_MENUS)))
                elif "menus" in data:
                    group["menus"] = task_group_menus(data["menus"])
            elif action == "move":
                index = data.get("index")
                if type(index) is not int or not 0 <= index < len(groups):
                    abort(400, "分组位置无效。")
                groups.remove(group)
                groups.insert(index, group)
            elif action == "delete":
                if len(groups) == 1:
                    abort(400, "请至少保留一个任务分组。")
                if data.get("contents") != contents[group["name"]]:
                    abort(409, "分组内容已更新，请刷新后确认。")
                if activities_count(db, group["id"]) > 0:
                    abort(409, "该分组下还有线下活动，请先移动或删除活动。")
                groups.remove(group)
                settings["workbenches"].pop(group["id"], None)
                del contents[group["name"]]
                settings.get("workflow_prompts_by_group", {}).pop(group["name"], None)
                settings.get("workflow_templates_by_group", {}).pop(group["name"], None)
                db.execute("UPDATE task_group_members SET group_id = '' WHERE group_id = ?", (group["id"],))
            else:
                abort(400, "无效的分组操作。")
        settings["groups"] = {g["name"]: contents[g["name"]] for g in groups}
        documents.save_preferences(db, settings)
    return settings


@bp.put("/jobs/<job_id>/task-group")
def assign_task_group(job_id):
    group_id = payload().get("group_id")
    with jobs.transaction() as db:
        if not db.execute("SELECT 1 FROM jobs WHERE id = ?", (job_id,)).fetchone():
            abort(404, "任务不存在。")
        if group_id != "" and not any(g["id"] == group_id for g in documents.preferences(db)["task_groups"]):
            abort(409, "任务分组已变更，请刷新后重试。")
        # Keep explicit ungrouping so a later legacy import cannot undo it.
        db.execute("INSERT OR REPLACE INTO task_group_members VALUES (?, ?)", (job_id, group_id))
    return {"group_id": group_id}


@bp.put("/documents/<doc_id>/task-group")
def assign_document_group(doc_id):
    data = payload()
    group_id = data.get("group_id")
    with jobs.transaction() as db:
        doc = required_doc(documents.read(db, doc_id))
        editable(doc, data)
        settings = documents.preferences(db)
        if group_id != "" and not any(g["id"] == group_id for g in settings["task_groups"]):
            abort(409, "任务分组已变更，请刷新后重试。")
        # 空值清除文档级覆盖，回退到来源任务分组或默认分组。
        if group_id:
            doc["group_id"] = group_id
        else:
            doc.pop("group_id", None)
        documents.save(db, doc)
    return editor_document(doc)


@bp.put("/dictionary")
def update_dictionary():
    data = payload()
    groups_data = data.get("groups")
    if not isinstance(groups_data, dict) or len(groups_data) == 0:
        abort(400, "至少需要一个任务分组。")
    if len(groups_data) > 50:
        abort(400, "最多只能创建 50 个分组。")
    
    validated_groups = {}
    for group_name, group_data in groups_data.items():
        name = text_value(group_name, 160).strip()
        if not name:
            abort(400, "分组名称不能为空。")
        if not isinstance(group_data, dict):
            abort(400, f"分组「{name}」的数据格式无效。")
        
        words = group_data.get("words", [])
        rules = group_data.get("rules", {})
        unique_words, word_pairs = word_entries(words, group_data.get("word_pairs"))
        if not isinstance(rules, dict) or len(rules) > 300:
            abort(400, f"分组「{name}」的固定替换最多 300 条。")
        validated_rules = {text_value(term, 720).strip(): text_value(value, 720, allow_empty=True)
                          for term, value in rules.items()}
        conflict = rule_word_conflict(unique_words, validated_rules)
        if conflict:
            abort(400, f"替换规则「{conflict[0]}」的替换前文本包含专有名词「{conflict[1]}」，请修改后再保存。")
        validated_groups[name] = {"words": unique_words, "rules": validated_rules}
        if word_pairs is not None:
            validated_groups[name]["word_pairs"] = word_pairs
    
    with jobs.transaction() as db:
        settings = documents.preferences(db)
        for name, group_data in validated_groups.items():
            previous_group = settings["groups"].get(name, {})
            if "word_pairs" not in group_data and isinstance(previous_group.get("word_pairs"), list):
                group_data["word_pairs"] = preserve_word_pairs(previous_group, group_data["words"])
        if "group_id" in data:
            group = next((g for g in settings["task_groups"] if g["id"] == data["group_id"]), None)
            if not group or list(validated_groups) != [group["name"]]:
                abort(409, "任务分组已变更，请刷新后重试。")
            if settings["groups"][group["name"]] != data.get("previous"):
                abort(409, "分组内容已更新，请刷新后重试。")
            settings["groups"].update(validated_groups)
            documents.save_preferences(db, settings)
            return settings
        context_rules = settings.get("context_rules", {})
        if "context_rules" in data:
            if data.get("previous_context_rules") != context_rules:
                abort(409, "上下文规则已有更新，请重新打开词表后再保存。")
            entries = data["context_rules"]
            if not isinstance(entries, dict) or len(entries) > 300:
                abort(400, "上下文规则最多保存 300 条。")
            context_rules = {text_value(term, 720).strip(): text_value(value, 720).strip()
                             for term, value in entries.items()}
        
        metadata = [g for g in settings["task_groups"] if g["name"] in validated_groups]
        for group in settings["task_groups"]:
            if group["name"] not in validated_groups:
                db.execute("UPDATE task_group_members SET group_id = '' WHERE group_id = ?", (group["id"],))
        metadata.extend(new_group(name) for name in validated_groups if name not in settings["groups"])
        result = {"groups": validated_groups, "context_rules": context_rules, "task_groups": metadata,
                  "workflow_prompts": settings.get("workflow_prompts", {}),
                  "workflow_prompts_by_group": settings.get("workflow_prompts_by_group", {}),
                  "workflow_templates": settings.get("workflow_templates", {}),
                  "workflow_templates_by_group": settings.get("workflow_templates_by_group", {})}
        documents.save_preferences(db, result)
    return result


def rule_word_conflict(words, rules):
    """替换规则的替换前文本不允许包含本组专有名词，返回首个冲突。"""
    for before in rules:
        for word in words:
            if word and word in before:
                return before, word
    return None


def upload_body(upload):
    content = upload.read(TEXT_LIMIT + 1)
    return imported_body(upload.filename, content)


def imported_body(filename, content):
    if len(content) > TEXT_LIMIT:
        abort(413, "上传文件不能超过 8 MB。")
    try:
        body = publishing.import_body(filename, content)
    except asr.ServiceError as exc:
        abort(400, str(exc))
    if not body.strip():
        abort(400, "文件中没有可导入的正文。")
    return text_value(body, TEXT_LIMIT)


class WebpageText(HTMLParser):
    """Extract readable text while dropping executable and non-content elements."""
    BLOCKS = {"address", "article", "blockquote", "br", "div", "h1", "h2", "h3", "h4", "h5",
              "h6", "li", "main", "p", "section", "tr"}
    SKIP = {"script", "style", "noscript", "svg", "iframe", "template"}

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.parts = []
        self.skipping = 0

    def handle_starttag(self, tag, attrs):
        if tag in self.SKIP:
            self.skipping += 1
        elif not self.skipping and tag in self.BLOCKS:
            self.parts.append("\n")

    def handle_endtag(self, tag):
        if tag in self.SKIP and self.skipping:
            self.skipping -= 1
        elif not self.skipping and tag in self.BLOCKS:
            self.parts.append("\n")

    def handle_data(self, data):
        if not self.skipping:
            self.parts.append(data)


def linked_body(url):
    """Fetch a public text or webpage link with pinned DNS and a strict size limit."""
    current = url
    for _ in range(6):
        parsed = media.parse_url(current)
        try:
            connection = media.open_public(parsed)
        except asr.ServiceError:
            raise
        except OSError:
            raise asr.ServiceError("无法连接网页或文本链接。") from None
        try:
            target = quote(parsed.path or "/", safe="/%:@!$&'()*+,;=-._~")
            if parsed.query:
                target += "?" + quote(parsed.query, safe="/?%:@!$&'()*+,;=-._~[]")
            connection.request("GET", target, headers={"Accept-Encoding": "identity", "User-Agent": "Zijing-ASR/1.0"})
            with connection.getresponse() as response:
                location = response.getheader("Location")
                if response.status in {301, 302, 303, 307, 308} and location:
                    current = urljoin(current, location)
                    continue
                if response.status != 200:
                    raise asr.ServiceError(f"链接读取失败（HTTP {response.status}）。")
                encoding = response.getheader("Content-Encoding", "identity").lower()
                length = response.getheader("Content-Length", "")
                if encoding != "identity":
                    raise asr.ServiceError("链接返回了不支持的压缩格式。")
                if length.isdecimal() and int(length) > TEXT_LIMIT:
                    raise asr.ServiceError("网页或文本链接内容超过 8 MB。")
                content = response.read(TEXT_LIMIT + 1)
                if len(content) > TEXT_LIMIT:
                    raise asr.ServiceError("网页或文本链接内容超过 8 MB。")
                return content, response.getheader("Content-Type", "").lower(), parsed.path
        except (OSError, UnicodeError, http.client.HTTPException):
            raise asr.ServiceError("无法读取链接，请检查地址和网页权限。") from None
        finally:
            connection.close()
    raise asr.ServiceError("链接跳转次数过多。")


def webpage_body(content, content_type):
    metadata = Message()
    metadata["content-type"] = content_type or "text/html; charset=utf-8"
    try:
        html = content.decode(metadata.get_content_charset() or "utf-8", errors="replace")
    except LookupError:
        html = content.decode("utf-8", errors="replace")
    parser = WebpageText()
    parser.feed(html)
    body = " ".join("".join(parser.parts).split())
    return text_value(body, TEXT_LIMIT)


def transcribe_compare_media(path, root):
    try:
        parts = media.segments(path, root / "segments")
        body = "\n".join(asr.recognize_file(part) for part in parts).strip()
    except asr.ServiceError as exc:
        abort(400, str(exc))
    if not body:
        abort(400, "音视频没有识别出文本。")
    return text_value(body, TEXT_LIMIT)


@bp.post("/dictionary/extract")
def extract_dictionary():
    group = text_value(request.form.get("group"), 160).strip()
    uploads = request.files.getlist("file")
    ids = request.form.getlist("source_id")
    if len(uploads) + len(ids) != 1:
        abort(400, "每次请求请选择一个来源文档。")
    group_id = request.form.get("group_id")

    def matches(settings):
        return any(g["name"] == group and (group_id is None or g["id"] == group_id)
                   for g in settings["task_groups"])

    settings = documents.preferences()
    if not matches(settings):
        abort(409, "分组已变更，请刷新后重试。")
    group_data = settings["groups"][group]
    count = len(group_data["word_pairs"]) if isinstance(group_data.get("word_pairs"), list) else len(group_data["words"])
    if count >= 300:
        return {"settings": settings, "added": 0, "skipped": 0}
    if uploads:
        body = upload_body(uploads[0])
    else:
        doc = required_doc(documents.get(text_value(ids[0], 64)))
        if not doc.get("saved"):
            abort(404, "来源文档尚未保存到文档库。")
        body = text_value(doc["body"], TEXT_LIMIT)
    try:
        names = documents.extract_names(body)
    except asr.ServiceError as exc:
        abort(502, str(exc))

    # Read again after model inference so concurrent edits survive the merge.
    with jobs.transaction() as db:
        settings = documents.preferences(db)
        if not matches(settings):
            abort(409, "分组已变更，请刷新后重试。")
        words = settings["groups"][group]["words"]
        existing = set(words)
        new = [word for word in names if word not in existing]
        pair_count = len(settings["groups"][group]["word_pairs"]) if isinstance(
            settings["groups"][group].get("word_pairs"), list) else len(words)
        added = new[:max(0, 300 - pair_count)]
        if added:
            words.extend(added)
            if isinstance(settings["groups"][group].get("word_pairs"), list):
                known = {(item.get("zh", ""), item.get("en", "")) for item in settings["groups"][group]["word_pairs"]
                         if isinstance(item, dict)}
                settings["groups"][group]["word_pairs"].extend(
                    {"zh": word, "en": "", "explanation": ""} for word in added if (word, "") not in known
                )
            documents.save_preferences(db, settings)
    return {"settings": settings, "added": len(added), "skipped": len(new) - len(added)}


@bp.post("/dictionary/compare-extract")
def compare_extract_dictionary():
    group_id = text_value(request.form.get("group_id"), 64).strip()
    settings = documents.preferences()
    group = next((item for item in settings["task_groups"] if item["id"] == group_id), None)
    if not group:
        abort(409, "分组已变更，请刷新后重试。")

    def existing_document(key):
        doc = required_doc(documents.get(text_value(request.form.get(key), 64).strip()))
        if not doc.get("saved"):
            abort(404, "来源文档尚未保存到文档库。")
        return text_value(doc["body"], TEXT_LIMIT)

    def from_upload(key, allow_media, root):
        upload = request.files.get(key)
        if not upload or not upload.filename:
            abort(400, "请选择要上传的文档或媒体文件。")
        suffix = Path(upload.filename).suffix.lower()
        is_media = allow_media and (suffix in MEDIA_SUFFIXES or upload.mimetype.startswith(("audio/", "video/")))
        if is_media:
            content = upload.read(jobs.UPLOAD_CHUNK + 1)
            if not content or len(content) > jobs.UPLOAD_CHUNK:
                abort(413, "音视频文件为空或超过 16 MB。")
            if suffix not in MEDIA_SUFFIXES:
                suffix = mimetypes.guess_extension(upload.mimetype) or (
                    ".mp4" if upload.mimetype.startswith("video/") else ".mp3")
                if suffix not in MEDIA_SUFFIXES:
                    suffix = ".mp4" if upload.mimetype.startswith("video/") else ".mp3"
            source = root / (key + suffix)
            source.write_bytes(content)
            return transcribe_compare_media(source, root), True
        return imported_body(upload.filename, upload.read(TEXT_LIMIT + 1)), False

    def from_link(key, allow_media, root):
        url = text_value(request.form.get(key), 8192).strip()
        try:
            parsed = media.parse_url(url)
        except asr.ServiceError as exc:
            abort(400, str(exc))
        suffix = Path(parsed.path).suffix.lower()
        if suffix in MEDIA_SUFFIXES:
            if not allow_media:
                abort(400, "纠错后的来源请使用网页或文本链接。")
            source = root / ("linked-media" + suffix)
            try:
                media.download(url, source, jobs.FILE_LIMIT)
            except asr.ServiceError as exc:
                abort(400, str(exc))
            return transcribe_compare_media(source, root), True
        try:
            content, content_type, path = linked_body(url)
        except asr.ServiceError as exc:
            abort(400, str(exc))
        content_suffix = Path(path).suffix.lower()
        if content_type.startswith(("audio/", "video/")):
            if not allow_media:
                abort(400, "纠错后的来源请使用网页或文本链接。")
            suffix = content_suffix if content_suffix in MEDIA_SUFFIXES else ".mp4" if content_type.startswith("video/") else ".mp3"
            source = root / ("linked-media" + suffix)
            source.write_bytes(content)
            return transcribe_compare_media(source, root), True
        if "text/html" in content_type or "application/xhtml+xml" in content_type or content_suffix in {".html", ".htm"}:
            return webpage_body(content, content_type), False
        if content_type.startswith("text/") or content_suffix in {".txt", ".md", ".markdown", ".doc", ".docx"}:
            name = Path(path).name or "linked.txt"
            try:
                return imported_body(name if Path(name).suffix else "linked.txt", content), False
            except asr.ServiceError:
                try:
                    return text_value(content.decode("utf-8-sig"), TEXT_LIMIT), False
                except UnicodeDecodeError:
                    abort(400, "无法读取文本链接的编码。")
        abort(400, "链接应指向视频、音频、网页或文本文件。")

    with TemporaryDirectory(prefix="zijing-compare-") as temporary:
        root = Path(temporary)
        before_mode = request.form.get("before_mode")
        if before_mode == "upload":
            before, transcribed = from_upload("before_file", True, root)
        elif before_mode == "select":
            before, transcribed = existing_document("before_id"), False
        elif before_mode == "link":
            before, transcribed = from_link("before_url", True, root)
        else:
            abort(400, "请选择纠错前内容的来源方式。")

        after_mode = request.form.get("after_mode")
        if after_mode == "upload":
            after, _ = from_upload("after_file", False, root)
        elif after_mode == "select":
            after = existing_document("after_id")
        elif after_mode == "link":
            after, _ = from_link("after_url", False, root)
        else:
            abort(400, "请选择纠错后内容的来源方式。")

    try:
        rules = documents.extract_replacement_rules(before, after)
    except asr.ServiceError as exc:
        abort(502, str(exc))
    return {"before_text": before, "transcribed_before": transcribed,
            "rules": rules, "group": group["name"]}


@bp.post("/jobs/<job_id>/outputs/<int:index>/document")
def open_output(job_id, index):
    job = jobs.get(job_id)
    if job is None or index >= len(job["groups"]) or job["groups"][index]["state"] != "done":
        abort(404, "没有可打开的转录输出。")
    doc_id = f"{job_id}-{index}"
    with jobs.transaction() as db:
        doc = documents.read(db, doc_id)
        if doc is None:
            root = jobs.directory(job_id)
            raw = storage.materialize(root / f"raw-{index}.txt")
            path = raw if raw.is_file() else storage.materialize(root / f"output-{index}.txt")
            if not path.is_file():
                abort(404, "转录文本不存在。")
            title = Path(job["groups"][index]["name"]).stem
            doc = documents.create(db, title, path.read_text(encoding="utf-8"), doc_id, job_id)
        document_versions.enqueue(db, doc)
    return editor_document(doc)


@bp.post("/jobs/<job_id>/merge-document")
def merge_document(job_id):
    with jobs.transaction() as db:
        job = jobs.load(job_id, db)
        if job is None or not job["groups"] or any(group["state"] != "done" for group in job["groups"]):
            abort(409, "转录尚未全部完成。")
        # 仅多个视频且多个文本时才允许合并。
        if len(job["items"]) < 2 or len(job["groups"]) < 2:
            abort(400, "仅一个来源或一份文本，无需合并。")
        order = (request.get_json(silent=True) or {}).get("order")
        if order is not None and (not isinstance(order, list)
                                  or sorted(order) != list(range(len(job["groups"])))):
            abort(400, "合并顺序无效。")
        # 文档 ID 记录在任务里，供后续跳转；兼容早期按约定 ID 生成的合并文档。
        doc_id = job.get("merged_doc")
        doc = documents.read(db, doc_id) if doc_id else None
        if doc is None:
            doc_id = f"{job_id}-merged"
            doc = documents.read(db, doc_id)
        if order is None:
            order = (doc or {}).get("merge_order") or list(range(len(job["groups"])))
        root = jobs.directory(job_id)
        parts = []
        for index in order:
            group = job["groups"][index]
            path = storage.materialize(root / f"output-{index}.txt")
            if not path.is_file():
                path = storage.materialize(root / f"raw-{index}.txt")
            if not path.is_file():
                abort(404, "转录文本不存在。")
            text = path.read_text(encoding="utf-8").strip()
            parts.append(f"## {Path(group['name']).stem}\n\n{text}" if len(job["groups"]) > 1 else text)
        body = "\n\n".join(parts)
        if doc is None:
            # 拼接文本新建一篇文档，并把文档 ID 记录到任务。
            doc = documents.create(db, "合并文档", body, None, job_id, format_name="合并")
            doc_id = doc["id"]
        else:
            # 调整顺序后重建正文，清除编辑器缓存。
            doc.update(body=body, version=doc["version"] + 1)
            doc.pop("lake", None)
        doc["merge_order"] = list(order)
        documents.save(db, doc)
        if job.get("merged_doc") != doc_id:
            job["merged_doc"] = doc_id
            jobs.save(job, db)
        document_versions.enqueue(db, doc)
    return {"id": doc_id, "order": doc["merge_order"]}


@bp.get("/documents")
def library():
    return {"documents": documents.list_documents()}


@bp.post("/documents/move")
def move_document():
    data = payload()
    source, target, placement = data.get("source"), data.get("target"), data.get("placement")
    if not isinstance(source, str) or not isinstance(target, str) or placement not in ("before", "after", "inside"):
        abort(400, "请选择有效的目录位置。")
    with jobs.transaction() as db:
        try:
            documents.move_document(db, source, target, placement)
        except ValueError as exc:
            abort(400, str(exc))
        return {"documents": documents.list_documents(db)}


@bp.post("/documents")
def add_document():
    uploading = request.mimetype == "multipart/form-data"
    data = request.form if uploading else payload()
    parent_id = data.get("parent_id")
    if parent_id is not None and (not isinstance(parent_id, str) or not parent_id.isascii()):
        abort(400, "父文档无效。")
    title = text_value(data.get("title", ""), 600, allow_empty=uploading).strip()
    source_ids = data.get("source_ids", [])
    if (not isinstance(source_ids, list)
            or any(not isinstance(doc_id, str) or not doc_id.isascii() or not 1 <= len(doc_id) <= 64
                   for doc_id in source_ids)
            or len(set(source_ids)) != len(source_ids)):
        abort(400, "请选择有效且不重复的来源文档。")

    sections = []
    kind = "合并文档" if source_ids else "文档"
    if uploading:
        upload = request.files.get("file")
        if not upload or not upload.filename:
            abort(400, "请选择要上传的文件。")
        if not title:
            stem = Path(upload.filename.replace("\\", "/")).stem.strip()
            title = text_value(stem[:150] or "未命名文档", 600)
        sections.append(upload_body(upload))
        kind = "导入文档"
    separator = "\n\n---\n\n"
    size = 0
    with jobs.transaction() as db:
        for doc_id in source_ids:
            source = required_doc(documents.read(db, doc_id))
            if not source.get("saved"):
                abort(404, "来源文档尚未保存到文档库。")
            body = source["body"]
            if body.strip():
                size += len(body.encode("utf-8")) + (len(separator) if sections else 0)
                if size > TEXT_LIMIT:
                    abort(400, "合并后的正文超过长度限制。")
                sections.append(body)
        doc = documents.create(db, title, separator.join(sections), format_name=kind)
        doc["saved"] = True
        documents.save(db, doc)
        if parent_id is not None:
            try:
                documents.move_document(db, doc["id"], parent_id, "inside")
            except ValueError as exc:
                abort(400, str(exc))
            doc["parent"] = parent_id
    return editor_document(doc), 201


@bp.post("/documents/<doc_id>/rename")
@bp.post("/documents/<doc_id>/delete")
def manage_document(doc_id):
    data = payload()
    deleting = request.path.endswith("/delete")
    with jobs.transaction() as db:
        doc = required_doc(documents.read(db, doc_id))
        editable(doc, data)
        origin = documents.read(db, doc["origin"]) if doc.get("origin") and doc["kind"] != "转录" else None
        if origin and origin["state"] in documents.WORKING:
            abort(409, "来源文档正在处理，请稍后再试。")
        if deleting:
            documents.delete_document(db, doc_id)
        else:
            previous_title = doc["title"]
            doc["title"] = text_value(data.get("title"), 600).strip()
            doc["version"] += 1
            documents.save(db, doc)
            if doc["title"] != previous_title:
                documents.record_history(db, doc)
        if origin:
            if deleting:
                origin["children"] = [child for child in origin["children"] if child["id"] != doc_id]
            else:
                for child in origin["children"]:
                    if child["id"] == doc_id:
                        child["title"] = doc["title"]
            documents.save(db, origin)
        result = {"documents": documents.list_documents(db), "version": doc["version"]}
    if deleting:
        storage.delete_tree(reading_audio.folder(doc_id))
        shutil.rmtree(reading_audio.folder(doc_id), ignore_errors=True)
    return result


@bp.get("/documents/<doc_id>")
def get_document(doc_id):
    return editor_document(required_doc(documents.get(doc_id)), status_only=bool(request.args.get("status")))


READING_AUDIO_SUFFIXES = MEDIA_SUFFIXES | {".qta", ".opus", ".wmv", ".aif", ".weba"}


@bp.route("/documents/<doc_id>/reading-audio", methods=["GET", "POST", "DELETE"])
def document_reading_audio(doc_id):
    import app as web
    doc = required_doc(documents.get(doc_id))
    view = request.args.get("view") or documents.source_view(doc)
    if view not in {*document_versions.LABELS, "original"}:
        abort(400, "未知的文稿版本。")
    if request.method == "GET":
        with jobs.transaction() as db:
            return {"track": reading_audio.status(db, doc, view)}
    if request.method == "DELETE":
        with jobs.transaction() as db:
            editable(doc, payload())
            if not reading_audio.read(db, doc_id):
                abort(404, "领读音频不存在。")
            db.execute("DELETE FROM document_reading WHERE doc_id = ?", (doc_id,))
        storage.delete_tree(reading_audio.folder(doc_id))
        shutil.rmtree(reading_audio.folder(doc_id), ignore_errors=True)
        return {"deleted": True}
    data = payload()
    editable(doc, data)
    if "url" in data:
        url = text_value(data["url"], 8192).strip()
        try:
            name = Path(media.parse_url(url).path).name or "领读音频"
            with TemporaryDirectory() as directory:
                source = Path(directory) / "media"
                media.download(url, source, jobs.FILE_LIMIT)
                return store_reading_source(doc_id, data, source, name, view, linked=True)
        except asr.ServiceError as exc:
            abort(400, str(exc))
    job_id, index = data.get("job_id"), data.get("index")
    if not isinstance(job_id, str) or not re.fullmatch(r"[a-f0-9]{32}", job_id) or type(index) is not int:
        abort(400, "音频来源无效。")
    job = jobs.get(job_id)
    if not job or not 0 <= index < len(job["items"]):
        abort(404, "音频来源不存在。")
    path = web.downloadable_source(job, index)
    if path is None:
        abort(409, "音频尚未上传完成。")
    name = job["items"][index]["name"]
    if Path(name).suffix.lower() not in READING_AUDIO_SUFFIXES:
        abort(400, "请选择音频文件。")
    return store_reading_source(doc_id, data, storage.materialize(path), name, view)


def store_reading_source(doc_id, data, source, name, view, linked=False):
    # MediaRecorder 生成的 WebM 可能没有时长元数据；提取音轨后再测时长。
    convert = linked or Path(name).suffix.lower() in {".webm", ".weba"}
    try:
        if not convert:
            duration, convert = media.probe(source)
        if convert:
            with TemporaryDirectory() as directory:
                audio = Path(directory) / "audio.m4a"
                media.run_ffmpeg(["-protocol_whitelist", "file,pipe", "-i", str(source), "-map", "0:a:0",
                                  "-vn", "-c:a", "aac", str(audio)], "无法提取音轨，请选择带声音的音视频。")
                return store_reading_source(doc_id, data, audio, Path(name).stem + ".m4a", view)
    except asr.ServiceError as exc:
        abort(400, str(exc))
    if not 0 < duration <= 12 * 3600:
        abort(400, "请选择不超过 12 小时的有效音频。")
    asset = uuid.uuid4().hex + Path(name).suffix.lower()
    dest_dir = reading_audio.folder(doc_id)
    dest_dir.mkdir(parents=True, exist_ok=True)
    dest = dest_dir / asset
    shutil.copyfile(source, dest)
    try:
        storage.put(dest, verify=True, evict=True)
        with jobs.transaction() as db:
            current = required_doc(documents.read(db, doc_id))
            editable(current, data)
            old, track = reading_audio.reserve(db, doc_id, name, asset, duration)
            result = reading_audio.status(db, current, view)
    except Exception:
        storage.delete(dest)
        dest.unlink(missing_ok=True)
        raise
    if old:
        try:
            storage.delete(dest_dir / old["asset"])
            (dest_dir / old["asset"]).unlink(missing_ok=True)
        except OSError:
            pass
    return {"track": result}, 201


@bp.get("/documents/<doc_id>/reading-audio/file")
def document_reading_file(doc_id):
    with closing(jobs.connection()) as db:
        required_doc(documents.read(db, doc_id))
        data = reading_audio.read(db, doc_id)
    if not data:
        abort(404, "领读音频不存在。")
    path = reading_audio.folder(doc_id) / data["asset"]
    if not storage.exists(path):
        abort(404, "领读音频文件不存在。")
    return storage.serve(path, as_attachment=False, download_name=data["name"],
                         mimetype=mimetypes.guess_type(data["name"])[0] or "audio/mpeg", max_age=0)


@bp.post("/documents/<doc_id>/reading-audio/retry")
def retry_document_reading(doc_id):
    doc = required_doc(documents.get(doc_id))
    with jobs.transaction() as db:
        data = reading_audio.read(db, doc_id)
        if not data:
            abort(404, "领读音频不存在。")
        data.update(state="queued", error="")
        reading_audio.save(db, doc_id, data)
        result = reading_audio.status(db, doc, request.args.get("view") or documents.source_view(doc))
    return {"track": result}


@bp.put("/documents/<doc_id>/reading-audio/link")
def edit_document_reading_link(doc_id):
    required_doc(documents.get(doc_id))
    data = payload()
    view = data.get("view")
    segment, unit = data.get("segment"), data.get("unit")
    if view not in {*document_versions.LABELS, "original"} or type(segment) is not int or type(unit) is not int:
        abort(400, "领读关联无效。")
    with jobs.transaction() as db:
        track = reading_audio.read(db, doc_id)
        alignment = track.get("views", {}).get(view) if track else None
        if not alignment or not 0 <= segment < len(track["segments"]) or not 0 <= unit < len(alignment["units"]):
            abort(409, "领读关联尚未生成。")
        quote = alignment["units"][unit]["text"]
        dual = "dual_links" in alignment and re.search(r"[\u3400-\u9fff]", quote)
        key = f"zh:{segment}" if dual else str(segment)
        (alignment["dual_links"] if dual else alignment["links"])[segment] = unit
        alignment.setdefault("manual", {})[key] = {"unit": unit, "quote": quote}
        reading_audio.save(db, doc_id, track)
        return {"alignment": alignment}


@bp.get("/documents/<doc_id>/history")
def document_history(doc_id):
    with jobs.transaction() as db:
        doc = required_doc(documents.read(db, doc_id))
        entries = documents.history_summaries(db, doc_id)
        if not entries:
            documents.record_history(db, doc)
            entries = documents.history_summaries(db, doc_id)
        total = len(entries)
        return {"history": [{**entry, "sequence": total - index}
                            for index, entry in enumerate(entries)]}


@bp.get("/documents/<doc_id>/history/<revision_id>")
def get_document_history_entry(doc_id, revision_id):
    with closing(jobs.connection()) as db:
        required_doc(documents.read(db, doc_id))
        entry = documents.history_entry(db, doc_id, revision_id)
    if not entry:
        abort(404, "历史版本不存在。")
    return entry


@bp.post("/documents/<doc_id>/history/<revision_id>/restore")
def restore_document_history_entry(doc_id, revision_id):
    data = payload()
    with jobs.transaction() as db:
        doc = required_doc(documents.read(db, doc_id))
        editable(doc, data)
        entry = documents.history_entry(db, doc_id, revision_id)
        if not entry:
            abort(404, "历史版本不存在。")
        body_changed = doc["body"] != entry["body"]
        if body_changed:
            invalidate_review(doc)
        doc.update(title=entry["title"], body=entry["body"], version=doc["version"] + 1, saved=True)
        if "lake" in entry:
            doc["lake"] = entry["lake"]
        else:
            doc.pop("lake", None)
        documents.save(db, doc)
        if body_changed:
            document_versions.enqueue(db, doc)
        documents.record_history(db, doc)
    return editor_document(doc)


@bp.route("/documents/<doc_id>/versions", methods=["GET", "POST", "PUT"])
def versions(doc_id):
    view = request.args.get("view")
    if view and view not in document_versions.LABELS:
        abort(404, "未知的文稿版本。")
    if request.method == "POST":
        data = payload()
        with jobs.transaction() as db:
            doc = required_doc(documents.read(db, doc_id))
            result = document_versions.enqueue(db, doc, retry=data.get("retry") is True)
    elif request.method == "PUT":
        if not view:
            abort(400, "请选择要保存的文稿版本。")
        data = payload()
        title = text_value(data.get("title"), 600).strip()
        body = text_value(data.get("body"), TEXT_LIMIT, allow_empty=True)
        lake = text_value(data["lake"], LAKE_LIMIT, allow_empty=True) if "lake" in data else None
        with jobs.transaction() as db:
            doc = required_doc(documents.read(db, doc_id))
            if doc["state"] in documents.WORKING or view == documents.source_view(doc):
                abort(409, "该版本当前不能通过此入口保存。")
            result = document_versions.status(db, doc, view)
            if "body" not in result or data.get("revision") != result["revision"]:
                abort(409, "该版本已有更新，请重新打开文档后再操作。")
            if lake is None:
                lake = result.get("lake", "") if result["body"] == body else ""
            result.update(document_versions.save_edit(db, doc_id, view, body, title, lake, result["revision"]))
            result["titles"][view] = title
            if data.get("save") is True:
                doc["saved"] = True
            documents.save(db, doc)
            result["updated"] = doc["updated"]
            result["saved"] = doc["saved"]
    else:
        with closing(jobs.connection()) as db:
            doc = required_doc(documents.read(db, doc_id))
            result = document_versions.status(db, doc, view)
    if "body" in result:
        result["html"] = publishing.render_markup(result["body"])
    return result


@bp.put("/documents/<doc_id>")
def update_document(doc_id):
    data = payload()
    title = text_value(data.get("title"), 600).strip()
    body = text_value(data.get("body"), TEXT_LIMIT, allow_empty=True)
    lake = text_value(data["lake"], LAKE_LIMIT, allow_empty=True) if "lake" in data else None
    with jobs.transaction() as db:
        doc = required_doc(documents.read(db, doc_id))
        editable(doc, data)
        doc.setdefault("source_view", documents.source_view(doc))
        title_changed = doc["title"] != title
        body_changed = doc["body"] != body
        lake_changed = lake is not None and lake != doc.get("lake", "")
        if body_changed:
            invalidate_review(doc)
        if title_changed or body_changed or lake_changed:
            doc.update(title=title, body=body, version=doc["version"] + 1)
            if lake:
                doc["lake"] = lake
            elif body_changed or lake == "":
                doc.pop("lake", None)
        if data.get("save") is True:
            doc["saved"] = True
        documents.save(db, doc)
        if body_changed:
            document_versions.enqueue(db, doc)
        if title_changed or body_changed or lake_changed or data.get("save") is True:
            documents.record_history(db, doc)
    return editor_document(doc)


@bp.post("/documents/<doc_id>/process")
def queue_processing(doc_id):
    data = payload()
    operation = data.get("operation")
    with jobs.transaction() as db:
        doc = required_doc(documents.read(db, doc_id))
        editable(doc, data)
        if not doc["body"].strip():
            abort(400, "文档为空。")
        if operation == "review":
            settings = documents.preferences(db)
            names = data.get("groups")
            if names is not None:
                if not isinstance(names, list) or not all(isinstance(name, str) for name in names):
                    abort(400, "任务分组格式无效。")
                if any(name not in settings.get("groups", {}) for name in names):
                    abort(400, "未知的任务分组，请刷新后重试。")
                settings = {**settings, "groups": {name: settings["groups"][name] for name in names}}
            task = {"operation": operation, "settings": settings}
            reference_id = data.get("reference_id")
            if reference_id is not None:
                if not isinstance(reference_id, str) or not reference_id.isascii() or reference_id == doc_id:
                    abort(400, "请选择其他已保存的文档作为参考。")
                reference = required_doc(documents.read(db, reference_id))
                if not reference["saved"] or not reference["body"].strip():
                    abort(400, "参考文章需要已保存且原稿正文非空。")
                task.update(reference_id=reference_id, reference_version=reference["version"])
        elif operation in ("split", "structure"):
            view = data.get("view")
            task = {"operation": operation, "view": view}
            if view != documents.source_view(doc):
                if not isinstance(view, str) or view not in document_versions.LABELS:
                    abort(400, "无效的文稿版本。")
                entry = document_versions.status(db, doc, view)
                if not entry.get("body") or entry["revision"] != data.get("revision"):
                    abort(409, "文稿版本已更新，请重新打开后再操作。")
                task["revision"] = entry["revision"]
        elif operation == "organize":
            modes, language, topics = data.get("modes", []), data.get("language", ""), data.get("topics") is True
            if (not isinstance(modes, list) or any(not isinstance(mode, str) or mode not in documents.FORMATS
                                                  for mode in modes)
                    or not isinstance(language, str) or (language and language not in documents.LANGUAGES)
                    or not (modes or topics or language)):
                abort(400, "请选择至少一个有效的整理方向。")
            if any(edit["status"] == "pending" for edit in doc["review"]):
                abort(409, "请先处理待确认的纠错建议。")
            task = {"operation": operation, "modes": list(dict.fromkeys(modes)),
                    "topics": topics, "language": documents.LANGUAGES.get(language, "")}
        else:
            abort(400, "未知的文档操作。")
        try:
            asr.text_settings()
        except asr.ServiceError as exc:
            abort(503, str(exc))
        doc.update(task=task, state="queued", errors={})
        documents.save(db, doc)
    return editor_document(doc), 202


@bp.post("/documents/<doc_id>/decisions")
def decide(doc_id):
    data = payload()
    decision = data.get("decision")
    if decision not in ("accept", "keep", "keep_all", "proper_noun", "remove_record", "rollback"):
        abort(400, "无效的纠错操作。")
    with jobs.transaction() as db:
        doc = required_doc(documents.read(db, doc_id))
        editable(doc, data)
        pending = [edit for edit in doc["review"] if edit["status"] == "pending"]
        if decision in ("remove_record", "rollback"):
            edit = next((item for item in doc["review"] if item["id"] == data.get("id")), None)
            if edit is None or edit["status"] not in (("proper_noun", "kept") if decision == "remove_record" else ("accepted",)):
                abort(409, "这条记录已变化，请刷新后重试。")
            if decision == "rollback":
                before, after = edit["before"], edit["after"]
                start = edit.get("offset", -1)
                if start < 0 or doc["body"][start:start + len(after)] != after:
                    abort(409, "原文位置已变化，请重新纠错后再回退。")
                doc["body"] = doc["body"][:start] + before + doc["body"][start + len(after):]
                for other in doc["review"]:
                    if other is not edit and other.get("offset", -1) > start:
                        other["offset"] += len(before) - len(after)
                edit["status"] = "rolled_back"
                doc.pop("lake", None)
            else:
                if edit["status"] == "proper_noun":
                    settings = documents.preferences(db)
                    group_id = edit.get("word_group_id")
                    group = next((g for g in settings["task_groups"] if g["id"] == group_id), None)
                    if not group_id:
                        group = documents.decision_group(db, doc, settings)
                    if group and edit.get("word_added", True):
                        words = settings["groups"][group["name"]]["words"]
                        if edit["before"] in words:
                            words.remove(edit["before"])
                            documents.save_preferences(db, settings)
                term = edit["before"]
                start = edit.get("offset", 0)
                context = doc["body"][max(0, start - 80):start + len(term) + 80]
                settings = documents.preferences(db)
                _, candidates = documents.review_text(context, settings)
                for candidate in candidates:
                    if candidate["before"] != term:
                        continue
                    candidate["offset"] += max(0, start - 80)
                    candidate["status"] = "pending"
                    doc["review"].append(candidate)
                edit["status"] = "removed"
        elif decision == "keep_all":
            for edit in pending:
                edit["status"] = "kept"
        else:
            edit = next((edit for edit in pending if edit["id"] == data.get("id")), None)
            if edit is None:
                abort(409, "这条建议已经处理。")
            if decision == "proper_noun":
                word = text_value(edit["before"], 240).strip()
                if len(word.splitlines()) != 1:
                    abort(400, "专有名词不能跨行。")
                settings = documents.preferences(db)
                group = documents.decision_group(db, doc, settings)
                words = settings["groups"][group["name"]]["words"]
                edit["word_group_id"] = group["id"]
                edit["word_added"] = word not in words
                if word not in words:
                    if len(words) >= 300:
                        abort(400, "词汇最多保存 300 条。")
                    words.append(word)
                    documents.save_preferences(db, settings)
                edit["status"] = "proper_noun"
            elif decision == "keep":
                edit["status"] = "kept"
            else:
                before = edit["before"]
                replacement = text_value(data.get("replacement", edit["after"]), 720, allow_empty=True)
                start, end = edit["offset"], edit["offset"] + len(before)
                if doc["body"][start:end] != before:
                    abort(409, "原文已发生变化，请重新纠错。")
                # 确认的替换统一存入当前分组的固定规则；跨行、含分隔符或规则已满时只替换不入库。
                if not any(char in before + replacement for char in "\r\n") and "=>" not in before:
                    settings = documents.preferences(db)
                    group = documents.decision_group(db, doc, settings)
                    rules = settings["groups"][group["name"]]["rules"]
                    if before in rules or len(rules) < 300:
                        rules[before] = replacement
                        documents.save_preferences(db, settings)
                edit.update(status="accepted", after=replacement)
                if edit.get("source") == "reference":
                    documents.learn_context_rules(db, [edit], documents.preferences(db))
                for other in doc["review"]:
                    if other is not edit and other.get("offset", -1) >= end:
                        other["offset"] += len(replacement) - len(before)
                doc.setdefault("source_view", documents.source_view(doc))
                doc["body"] = doc["body"][:start] + replacement + doc["body"][end:]
                doc.pop("lake", None)
        doc["version"] += 1
        documents.save(db, doc)
        document_versions.enqueue(db, doc)
        documents.record_history(db, doc)
    return editor_document(doc)


@bp.get("/documents/<doc_id>/export/<fmt>")
def export_document(doc_id, fmt):
    if fmt not in publishing.EXPORTS:
        abort(404, "未知的导出格式。")
    doc = required_doc(documents.get(doc_id))
    title, body = doc["title"], doc["body"]
    view = request.args.get("view")
    if view:
        if view not in document_versions.LABELS:
            abort(404, "未知的文稿版本。")
        with closing(jobs.connection()) as db:
            version = document_versions.status(db, doc, view)
        if "body" not in version:
            abort(409, "该版本尚未生成。")
        body = version["body"]
        title = f"{version['title']} · {document_versions.LABELS[view]}"
    elif documents.source_view(doc) == "en":
        body = document_versions.source_body(doc)
    try:
        binary = publishing.export(title, body, fmt)
    except asr.ServiceError as exc:
        abort(503, str(exc))
    title = "".join("_" if character in '\\/:*?"<>|' or ord(character) < 32 else character
                    for character in title)[:120].strip(" .") or "文档"
    return send_file(binary, as_attachment=True, download_name=f"{title}.{fmt}",
                     mimetype=publishing.EXPORTS[fmt], max_age=0)


@bp.post("/documents/<doc_id>/reading-preview")
def reading_preview(doc_id):
    required_doc(documents.get(doc_id))
    body = payload().get("body")
    if not isinstance(body, str) or len(body.encode()) > TEXT_LIMIT:
        abort(400)
    return {"html": publishing.render_markup(body)}


@bp.route("/documents/<doc_id>/annotations/<view>", methods=["GET", "POST", "DELETE"])
def annotations(doc_id, view):
    required_doc(documents.get(doc_id))
    if view not in {*document_versions.LABELS, "original"}:
        abort(400)
    user = request.user
    if not user:
        abort(401)
    owner = str(user["id"])
    with closing(jobs.connection()) as db, db:
        if request.method == "GET":
            rows = db.execute("SELECT id,owner,data FROM annotations WHERE doc=? AND view=?", (doc_id, view))
            return {"items": [dict(json.loads(data), id=key, mine=uid == owner) for key, uid, data in rows]}
        body = payload()
        if request.method == "DELETE":
            if not db.execute("DELETE FROM annotations WHERE doc=? AND view=? AND id=? AND owner=?",
                              (doc_id, view, body.get("id"), owner)).rowcount:
                abort(404)
            return {"ok": True}
        if body.get("action") == "toggle":
            kind = body.get("kind")
            if kind not in ("highlight", "under", "strike", "wave"):
                abort(400)
            db.execute("BEGIN IMMEDIATE")
            rows = db.execute("SELECT id,owner,data FROM annotations WHERE doc=? AND view=?", (doc_id, view))
            current = {}
            for key, uid, data in rows:
                item = json.loads(data)
                if item["kind"] == kind:
                    current[key] = dict(item, id=key, mine=uid == owner)
            expected = body.get("expected")
            remove = body.get("remove")
            add = body.get("add")
            if not all(isinstance(group, list) for group in (expected, remove, add)):
                abort(400)
            if not all(isinstance(key, str) for key in expected + remove):
                abort(400)
            if set(expected) != current.keys():
                return {"conflict": True, "items": list(current.values())}
            for key in remove:
                if not current.get(key, {}).get("mine"):
                    abort(403)
                db.execute("DELETE FROM annotations WHERE id=?", (key,))
                del current[key]
            for part in add:
                if not isinstance(part, dict) or part.get("kind") != kind:
                    abort(400)
                item = annotation_data(part, user)
                key = uuid.uuid4().hex
                db.execute("INSERT INTO annotations VALUES (?,?,?,?,?)", (doc_id, view, key, owner, json.dumps(item)))
                current[key] = dict(item, id=key, mine=True)
            return {"items": list(current.values())}
        item = annotation_data(body, user)
        key = uuid.uuid4().hex
        db.execute("INSERT INTO annotations VALUES (?,?,?,?,?)", (doc_id, view, key, owner, json.dumps(item)))
        return dict(item, id=key, mine=True), 201


def annotation_data(body, user):
    item = {}
    for field, limit in (("quote", 64000), ("before", 64), ("after", 64), ("note", 4000)):
        value = body.get(field, "")
        if not isinstance(value, str) or len(value) > limit:
            abort(400)
        item[field] = value
    kind = body.get("kind")
    if kind not in ("highlight", "under", "strike", "wave", "comment") or not item["quote"]:
        abort(400)
    if kind == "comment" and not item["note"].strip():
        abort(400)
    start = body.get("start")
    if type(start) is int and 0 <= start <= TEXT_LIMIT:
        item["start"] = start
    if "color" in body:
        if body["color"] not in ("rose", "gold", "leaf", "sky"):
            abort(400)
        item["color"] = body["color"]
    item.update(kind=kind, author=user.get("nickname") or user["username"])
    return item
