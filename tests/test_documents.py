import gzip
import io
import json
from email.message import Message
from threading import Event, Thread
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from test_workflow import app, asr, jobs, tenancy
import documents
import document_routes
import document_versions
import lake_assets


class DocumentWorkflowTest(unittest.TestCase):
    def test_shared_annotations_are_scoped_to_view(self):
        with jobs.transaction() as db:
            doc = documents.create(db, "批注", "一段文字")
        path = "/api/documents/" + doc["id"] + "/annotations/"
        item = self.post(path + "zh", {"kind": "comment", "quote": "文字", "note": "核对"}, status=201)
        self.assertEqual(self.client.get(path + "zh").json["items"], [item])
        self.assertEqual(self.client.get(path + "en").json["items"], [])
        member = tenancy.create_user("reader", "pw123456", "Reader")
        tenancy.add_member(member, tenancy.current_org(), "member")
        second = app.app.test_client()
        auth = ("reader", "pw123456")
        shared = second.get(path + "zh", auth=auth).json["items"][0]
        self.assertEqual(shared["note"], "核对")
        self.assertFalse(shared["mine"])
        mark = {"kind": "wave", "quote": "文字", "color": "sky"}
        self.post(path + "zh", mark, status=201)
        self.assertIn("sky", [row.get("color") for row in second.get(path + "zh", auth=auth).json["items"]])
        self.post(path + "zh", dict(mark, color="invalid"), status=400)
        self.assertEqual(second.delete(path + "zh", auth=auth, json={"id": item["id"]}).status_code, 404)
        toggle = {"action": "toggle", "kind": "wave", "expected": [], "add": [], "remove": []}
        conflict = self.post(path + "zh", toggle)
        self.assertTrue(conflict["conflict"])
        key = conflict["items"][0]["id"]
        toggle.update(expected=[key], remove=[key])
        self.assertEqual(second.post(path + "zh", auth=auth, json=toggle, headers=self.headers).status_code, 403)
        self.post(path + "zh", dict(toggle, add=[dict(mark, color="bad")]), status=400)
        self.assertEqual(self.post(path + "zh", toggle)["items"], [])
        with patch.dict("os.environ", {"APP_PASSWORD": "required"}):
            self.assertEqual(second.get(path + "zh").status_code, 401)
        self.assertEqual(self.client.delete(path + "zh", json={"id": item["id"]},
                                            headers=self.headers).status_code, 200)

    def test_markdown_images_render_for_editor_and_keep_safe_urls(self):
        import publishing
        source = '正文\n\n![课程配图](https://example.com/photo.png "图片标题")\n'
        html = publishing.render_markup(source)
        self.assertIn('src="https://example.com/photo.png"', html)
        self.assertIn('alt="课程配图"', html)
        self.assertIn('title="图片标题"', html)
        self.assertIn('<p>正文</p>', html)
        self.assertNotIn('<img', publishing.render_markup('![bad](javascript:alert(1))'))
        self.assertNotIn('<script>', publishing.render_markup('<script>alert(1)</script>'))
        with jobs.transaction() as db:
            doc = documents.create(db, "图片文档", source)
        url = "/api/documents/" + doc["id"]
        opened = self.client.get(url).json
        self.assertIn('src="https://example.com/photo.png"', opened["editor_html"])
        self.put(url, {"title": doc["title"], "body": source, "version": 0, "save": True})
        self.assertIn('src="https://example.com/photo.png"', self.client.get(url).json["editor_html"])
        self.assertIn('![课程配图]', self.client.get(url + "/export/md").get_data(as_text=True))

    def test_status_poll_omits_body_and_editor_html(self):
        with jobs.transaction() as db:
            doc = documents.create(db, "状态文档", "一段较长的正文内容")
        url = "/api/documents/" + doc["id"]
        full = self.client.get(url).json
        self.assertEqual(full["body"], "一段较长的正文内容")
        self.assertIn("editor_html", full)
        status = self.client.get(url + "?status=1").json
        # 轻量状态轮询省去正文与编辑器 HTML，但保留状态字段。
        for key in ("body", "editor_html", "lake"):
            self.assertNotIn(key, status)
        self.assertEqual(status["id"], doc["id"])
        self.assertEqual(status["title"], "状态文档")
        self.assertIn("state", status)
        self.assertIn("review", status)

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        data = patch.object(jobs, "DATA", Path(directory.name))
        data.start()
        self.addCleanup(data.stop)
        env = patch.dict("os.environ", {
            "TOKEN_PLAN_API_KEY": "test", "TEXT_API_KEY": "text-test", "TEXT_API_URL": "", "APP_PASSWORD": "",
        })
        env.start()
        self.addCleanup(env.stop)
        tenancy.bootstrap()
        tenancy.initialize_all()
        self.client = app.app.test_client()
        self.headers = {"X-ASR-Request": "1"}

    def put(self, path, data):
        response = self.client.put(path, json=data, headers=self.headers)
        self.assertEqual(response.status_code, 200, response.get_data(as_text=True))
        return response.json

    def post(self, path, data=None, status=200):
        response = self.client.post(path, json=data, headers=self.headers)
        self.assertEqual(response.status_code, status, response.get_data(as_text=True))
        return response.json

    def test_workbench_group_isolation_and_legacy_migration(self):
        with jobs.transaction() as db:
            settings = documents.preferences(db)
            legacy = [{"id": "recent", "type": "recent", "x": 250, "y": 20, "w": 320, "h": 200}]
            settings.pop("workbenches", None)
            settings["workbench"] = legacy
            documents.save_preferences(db, settings)
        first = self.client.get("/api/workbench").json
        self.assertEqual(first["widgets"], legacy)
        original_id = first["group_id"]
        settings = self.post("/api/task-groups", {"action": "create", "name": "新画布",
                             "previous": documents.preferences()["task_groups"]})
        second_id = settings["task_groups"][-1]["id"]
        path = "/api/workbench?group=" + second_id
        self.assertEqual(self.client.get(path).json["widgets"], [{"id": "recent", "type": "recent"}])
        changed = [{"id": "recent", "type": "recent", "x": 650, "y": 80}]
        self.assertEqual(self.put(path, {"widgets": changed})["widgets"], changed)
        self.assertEqual(self.client.get("/api/workbench?group=" + original_id).json["widgets"], legacy)
        settings = self.post("/api/task-groups", {"action": "edit", "id": original_id, "name": "改名",
                             "previous": settings["task_groups"]})
        self.post("/api/task-groups", {"action": "move", "id": original_id, "index": 1,
                  "previous": settings["task_groups"]})
        self.assertEqual(self.client.get("/api/workbench?group=" + original_id).json["widgets"], legacy)
        self.assertEqual(self.client.get(path).json["widgets"], changed)
        self.assertEqual(self.client.get("/api/workbench?group=missing").status_code, 404)
        response = self.client.put("/api/workbench?group=missing", json={"widgets": changed}, headers=self.headers)
        self.assertEqual(response.status_code, 404)
        settings = documents.preferences()
        self.post("/api/task-groups", {"action": "delete", "id": second_id,
                  "previous": settings["task_groups"], "contents": settings["groups"]["新画布"]})
        self.assertNotIn(second_id, documents.preferences()["workbenches"])
        self.assertEqual(self.client.get("/api/workbench?group=" + original_id).json["widgets"], legacy)

    def test_file_center_group_spaces_and_types(self):
        with jobs.transaction() as db:
            doc = documents.create(db, "默认文档", "正文", format_name="文档")
            doc["saved"] = True
            documents.save(db, doc)
        settings = self.post("/api/task-groups", {"action": "create", "name": "影音组",
                             "previous": documents.preferences()["task_groups"]})
        second = settings["task_groups"][-1]["id"]
        payload = b"RIFF0000WAVEfmt "
        job = jobs.create([{"kind": "file", "size": len(payload), "state": "done", "name": "录音.mp3"}],
                          [{"indices": [0], "name": "录音.txt", "state": "done", "merge_media": False}],
                          {"mode": "raw", "language": ""})
        jobs.source_path(job["id"], 0).write_bytes(payload)
        (jobs.directory(job["id"]) / "output-0.txt").write_text("转录正文", encoding="utf-8")
        self.put(f"/api/jobs/{job['id']}/task-group", {"group_id": second})
        # 分组文档引用的图片归该分组；未引用的图片归默认分组。
        folder = jobs.DATA / "editor-images"
        folder.mkdir(parents=True, exist_ok=True)
        referenced, orphan = "a" * 32, "b" * 32
        with jobs.transaction() as db:
            for image_id in (referenced, orphan):
                (folder / image_id).write_bytes(b"\x89PNG\r\n\x1a\n")
                db.execute("INSERT INTO editor_images VALUES (?, ?, ?, ?)",
                           (image_id, time.time(), "image/png", 8))
            grouped = documents.create(db, "分组文档", f"![图](/editor/images/{referenced})", format_name="文档")
            grouped["saved"] = True
            grouped["group_id"] = second
            documents.save(db, grouped)
        default = self.client.get("/api/files").json
        self.assertEqual(default["group_id"], documents.preferences()["task_groups"][0]["id"])
        names = {file["name"] for file in default["files"]}
        self.assertIn("默认文档", names)
        self.assertIn(f"图片 {orphan[:8]}.png", names)
        self.assertNotIn("录音.mp3", names)
        self.assertNotIn(f"图片 {referenced[:8]}.png", names)
        second_files = self.client.get("/api/files?group=" + second).json
        by_name = {file["name"]: file for file in second_files["files"]}
        self.assertEqual(by_name["录音.mp3"]["type"], "audio")
        self.assertEqual(by_name["录音.mp3"]["url"], f"/api/jobs/{job['id']}/files/0")
        self.assertEqual(by_name["录音.txt"]["type"], "text")
        self.assertEqual(by_name["录音.txt"]["url"], f"/api/jobs/{job['id']}/outputs/0")
        self.assertEqual(by_name["分组文档"]["type"], "document")
        self.assertEqual(by_name[f"图片 {referenced[:8]}.png"]["type"], "image")
        self.assertNotIn("默认文档", by_name)
        self.assertEqual(self.client.get("/api/files?group=missing").status_code, 404)

    def test_task_group_migration_order_and_members(self):
        job = jobs.create([], [], {})
        content = {"words": ["紫荆"], "rules": {"紫金": "紫荆"}}
        self.put("/api/dictionary", {"groups": {"课程": content}})
        endpoint = "/api/task-groups"
        legacy = {"action": "import", "names": ["课程", "会议"], "members": {job["id"]: "课程"}}
        settings = self.post(endpoint, legacy)
        self.assertEqual(settings, self.post(endpoint, legacy))
        course, meeting = settings["task_groups"]
        history = "/api/jobs/history?id=" + job["id"]
        self.assertEqual(self.client.get(history).json["members"], {job["id"]: course["id"]})
        renamed = self.post(endpoint, {"action": "edit", "id": course["id"], "name": "培训", "note": "第 1 期",
                                       "previous": settings["task_groups"]})
        self.assertEqual(renamed["groups"]["培训"], content)
        move = {"action": "move", "id": course["id"], "index": 1, "previous": renamed["task_groups"]}
        ordered = self.post(endpoint, move)
        self.assertEqual(ordered["task_groups"], [meeting, {**course, "name": "培训", "note": "第 1 期"}])
        self.post(endpoint, move, status=409)
        self.assertEqual(self.client.get(history).json["task_groups"], ordered["task_groups"])
        self.assertEqual(self.client.get(history).json["members"][job["id"]], course["id"])
        self.post(endpoint, {"action": "create", "name": "培训", "previous": ordered["task_groups"]}, status=400)
        self.put("/api/jobs/" + job["id"] + "/task-group", {"group_id": ""})
        self.post(endpoint, legacy)
        self.assertEqual(self.client.get(history).json["members"], {})
        self.put("/api/jobs/" + job["id"] + "/task-group", {"group_id": meeting["id"]})
        self.post(endpoint, legacy)
        self.assertEqual(self.client.get(history).json["members"][job["id"]], meeting["id"])
        self.post(endpoint, {"action": "delete", "id": meeting["id"], "previous": ordered["task_groups"],
                             "contents": ordered["groups"]["会议"]})
        self.assertEqual(self.client.get(history).json["members"], {})
        self.assertEqual(documents.preferences()["groups"], {"培训": content})

    def test_workflow_templates_are_configurable_and_applied(self):
        defaults = self.client.get("/api/workflow-templates").json["templates"]
        self.assertEqual(defaults["title"], "{年月日}-{标题}")
        long_template = "允许表格" * 4000
        custom = {**defaults, "title": "{年月日}-{标题}-{类型}",
                  "bilingual": "中文：{{中文}}\nEnglish: {{英文}}", "script": long_template, "notes": long_template}
        saved = self.put("/api/workflow-templates", {"templates": custom, "previous": defaults})["templates"]
        self.assertEqual(saved, custom)
        self.assertTrue(documents.render_title_template("Murli", "笔记", saved).endswith("-Murli-笔记"))
        self.assertEqual(documents.format_bilingual_pair("你好", "Hello", saved), "中文：你好\nEnglish: Hello")
        self.assertIn(long_template, documents.with_output_template("讲稿提示", "script", saved))
        self.assertEqual(self.client.put("/api/workflow-templates", json={"templates": defaults,
                         "previous": defaults}, headers=self.headers).status_code, 409)

    def test_compare_extract_returns_only_exact_grounded_replacement_pairs(self):
        model = {"rules": [
            {"before": "紫金", "after": "紫荆"},
            {"before": "缺失原词", "after": "紫荆"},
            {"before": "紫金", "after": "不存在的新词"},
            {"before": "相同", "after": "相同"},
            {"before": "紫金", "after": ""},
        ]}
        with patch.object(asr, "edit_text", return_value=json.dumps(model, ensure_ascii=False)):
            rules = documents.extract_replacement_rules("紫金课程", "紫荆课程")
        self.assertEqual(rules, [{"before": "紫金", "after": "紫荆"}])

    def test_compare_extract_accepts_upload_selection_link_and_media_sources(self):
        group_id = documents.preferences()["task_groups"][0]["id"]
        endpoint = "/api/dictionary/compare-extract"
        with jobs.transaction() as db:
            before_doc = documents.create(db, "纠错前", "文档原稿")
            after_doc = documents.create(db, "纠错后", "人工修订稿")
            for doc in (before_doc, after_doc):
                doc["saved"] = True
                documents.save(db, doc)

        with patch.object(documents, "extract_replacement_rules", return_value=[
                {"before": "原词", "after": "新词"}]) as extract:
            response = self.client.post(endpoint, headers=self.headers, data={
                "group_id": group_id, "before_mode": "upload", "after_mode": "upload",
                "before_file": (io.BytesIO("文档原稿".encode()), "before.txt"),
                "after_file": (io.BytesIO("纠错文档".encode()), "after.txt"),
            })
            self.assertEqual(response.status_code, 200, response.get_data(as_text=True))
            extract.assert_called_once_with("文档原稿", "纠错文档")

            extract.reset_mock()
            response = self.client.post(endpoint, headers=self.headers, data={
                "group_id": group_id, "before_mode": "select", "after_mode": "select",
                "before_id": before_doc["id"], "after_id": after_doc["id"],
            })
            self.assertEqual(response.status_code, 200, response.get_data(as_text=True))
            extract.assert_called_once_with("文档原稿", "人工修订稿")

            extract.reset_mock()
            with patch.object(document_routes, "linked_body", side_effect=[
                    ("<article><p>原稿 紫金</p><script>ignore me</script></article>".encode(), "text/html", "/article"),
                    ("修订稿 紫荆".encode(), "text/plain", "/corrected.txt")]):
                response = self.client.post(endpoint, headers=self.headers, data={
                    "group_id": group_id, "before_mode": "link", "after_mode": "link",
                    "before_url": "https://example.com/article", "after_url": "https://example.com/corrected.txt",
                })
            self.assertEqual(response.status_code, 200, response.get_data(as_text=True))
            extract.assert_called_once_with("原稿 紫金", "修订稿 紫荆")

            invalid = self.client.post(endpoint, headers=self.headers, data={
                "group_id": group_id, "before_mode": "link", "after_mode": "select",
                "before_url": "file:///etc/passwd", "after_id": after_doc["id"],
            })
            self.assertEqual(invalid.status_code, 400)

            extract.reset_mock()
            def save_media(_url, path, _limit):
                path.write_bytes(b"media")
            with patch.object(document_routes.media, "download", side_effect=save_media), \
                    patch.object(document_routes.media, "segments", return_value=[Path("part.mp3")]), \
                    patch.object(asr, "recognize_file", return_value="音视频转录原稿"):
                response = self.client.post(endpoint, headers=self.headers, data={
                    "group_id": group_id, "before_mode": "link", "after_mode": "select",
                    "before_url": "https://example.com/lesson.mp4", "after_id": after_doc["id"],
                })
            self.assertEqual(response.status_code, 200, response.get_data(as_text=True))
            self.assertTrue(response.json["transcribed_before"])
            extract.assert_called_once_with("音视频转录原稿", "人工修订稿")

    def test_group_scoped_edits_and_review_decisions(self):
        job = jobs.create([], [], {})
        settings = self.post("/api/task-groups", {"action": "create", "name": "课程", "note": "术语",
                             "previous": documents.preferences()["task_groups"]})
        course = settings["task_groups"][-1]
        self.put("/api/jobs/" + job["id"] + "/task-group", {"group_id": course["id"]})
        with jobs.transaction() as db:
            doc = documents.create(db, "课程", "紫荆", origin=job["id"])
            doc["review"] = [{"id": "1", "status": "pending", "before": "紫荆", "after": "紫金", "offset": 0}]
            documents.save(db, doc)
        self.post("/api/documents/" + doc["id"] + "/decisions", {
            "version": doc["version"], "decision": "proper_noun", "id": "1"})
        choices = self.client.get("/api/task-groups?job_id=" + job["id"]).json
        self.assertEqual(choices["assigned_group"], course["id"])
        data = self.client.get("/api/dictionary").json
        self.assertEqual(data["groups"]["课程"]["words"], ["紫荆"])
        self.assertEqual(data["groups"]["默认"]["words"], [])
        update = {"group_id": course["id"], "groups": {"课程": {"words": ["紫荆"], "rules": {"甲": "乙"}}},
                  "previous": settings["groups"]["课程"]}
        self.assertEqual(self.client.put("/api/dictionary", json=update, headers=self.headers).status_code, 409)
        updated = self.put("/api/dictionary", {**update, "previous": data["groups"]["课程"]})
        self.assertEqual(updated["task_groups"], settings["task_groups"])
        self.assertEqual(updated["groups"]["课程"]["rules"], {"甲": "乙"})

    def test_create_group_with_initial_words_and_rules(self):
        settings = self.post("/api/task-groups", {
            "action": "create", "name": "课程", "previous": documents.preferences()["task_groups"],
            "words": ["紫荆", " 紫荆 ", "OpenAI"], "rules": {"紫金": "紫荆", "甲": ""},
        })
        self.assertEqual(settings["groups"]["课程"],
                         {"words": ["紫荆", "OpenAI"], "rules": {"紫金": "紫荆", "甲": ""}})
        # 未指定 menus 时默认在所有菜单显示（含分组管理），避免新分组被隐藏。
        created = next(g for g in settings["task_groups"] if g["name"] == "课程")
        self.assertEqual(created["menus"], ["workbench", "dictionary", "transcription", "activities", "files"])
        # 超出上限被拒绝，且不影响已有分组。
        previous = settings["task_groups"]
        self.post("/api/task-groups", {"action": "create", "name": "超限", "previous": previous,
                                       "words": [f"词{i}" for i in range(301)]}, status=400)
        self.post("/api/task-groups", {"action": "create", "name": "超限", "previous": previous,
                                       "rules": {f"词{i}": "义" for i in range(301)}}, status=400)
        self.assertEqual(documents.preferences()["task_groups"], previous)
        # 替换前文本包含本组专有名词时拒绝创建。
        self.post("/api/task-groups", {"action": "create", "name": "冲突", "previous": previous,
                                       "words": ["紫荆"], "rules": {"紫荆花": "紫荆"}}, status=400)
        self.assertEqual(documents.preferences()["task_groups"], previous)

    def test_group_proper_nouns_store_bilingual_translation_pairs(self):
        settings = self.post("/api/task-groups", {
            "action": "create", "name": "翻译术语", "previous": documents.preferences()["task_groups"],
            "words": ["紫荆", "Zijing", "OpenAI"],
            "word_pairs": [{"zh": "紫荆", "en": "Zijing", "explanation": "组织名称"},
                           {"zh": "", "en": "OpenAI", "explanation": "人工智能公司"}],
        })
        group = settings["groups"]["翻译术语"]
        self.assertEqual(group["words"], ["紫荆", "Zijing", "OpenAI"])
        self.assertEqual(group["word_pairs"], [
            {"zh": "紫荆", "en": "Zijing", "explanation": "组织名称"},
            {"zh": "", "en": "OpenAI", "explanation": "人工智能公司"},
        ])
        self.assertEqual(documents.translation_glossary(group), "紫荆 → Zijing（组织名称）\nOpenAI（人工智能公司）")
        prompt = documents.translation_prompt("translation_english", {
            "source_language": "简体中文", "target_language": "英语",
            "proper_nouns": documents.translation_glossary(group),
        })
        self.assertIn("紫荆 → Zijing", prompt)
        self.assertIn("OpenAI", prompt)
        group_id = next(item["id"] for item in settings["task_groups"] if item["name"] == "翻译术语")
        saved = self.put("/api/dictionary", {
            "group_id": group_id, "previous": group,
            "groups": {"翻译术语": {"words": group["words"], "rules": {}}},
        })
        self.assertEqual(saved["groups"]["翻译术语"]["word_pairs"], group["word_pairs"])

    def test_dictionary_save_rejects_rules_containing_group_words(self):
        previous = documents.preferences()["task_groups"]
        settings = self.post("/api/task-groups", {"action": "create", "name": "课程", "previous": previous})
        group = settings["task_groups"][-1]
        update = {"group_id": group["id"], "previous": settings["groups"]["课程"]}
        # 替换前文本包含专有名词（含完全相等）被拒绝，且不改动已保存内容。
        for rules in ({"紫荆花": "紫金"}, {"紫荆": "紫金"}):
            response = self.client.put("/api/dictionary", headers=self.headers, json={
                **update, "groups": {"课程": {"words": ["紫荆"], "rules": rules}}})
            self.assertEqual(response.status_code, 400, response.get_data(as_text=True))
        self.assertEqual(documents.preferences()["groups"]["课程"], {"words": [], "rules": {}})
        saved = self.put("/api/dictionary", {
            **update, "groups": {"课程": {"words": ["紫荆"], "rules": {"紫金": "紫荆"}}}})
        self.assertEqual(saved["groups"]["课程"], {"words": ["紫荆"], "rules": {"紫金": "紫荆"}})

    def test_document_group_override_drives_decisions_and_falls_back(self):
        job = jobs.create([], [], {})
        previous = documents.preferences()["task_groups"]
        course = self.post("/api/task-groups", {"action": "create", "name": "课程", "previous": previous})["task_groups"][-1]
        meeting = self.post("/api/task-groups", {"action": "create", "name": "会议",
                              "previous": documents.preferences()["task_groups"]})["task_groups"][-1]
        self.put("/api/jobs/" + job["id"] + "/task-group", {"group_id": course["id"]})
        with jobs.transaction() as db:
            doc = documents.create(db, "文档", "紫荆开会", origin=job["id"])
            doc["review"] = [
                {"id": "1", "status": "pending", "before": "紫荆", "after": "紫金", "offset": 0},
                {"id": "2", "status": "pending", "before": "开会", "after": "会议", "offset": 2},
            ]
            documents.save(db, doc)
        path = "/api/documents/" + doc["id"]
        # 无文档级覆盖时沿用来源任务分组。
        self.assertEqual(self.client.get(path).json["group_id"], course["id"])
        version = self.client.get(path).json["version"]
        overridden = self.put(path + "/task-group", {"group_id": meeting["id"], "version": version})
        self.assertEqual(overridden["group_id"], meeting["id"])
        # 收藏的专有名词与采纳的替换都写入当前（覆盖后的）分组。
        self.post(path + "/decisions", {"version": overridden["version"], "decision": "proper_noun", "id": "1"})
        version = self.client.get(path).json["version"]
        self.post(path + "/decisions", {"version": version, "decision": "accept", "id": "2",
                                        "replacement": "会议"})
        groups = self.client.get("/api/dictionary").json["groups"]
        self.assertEqual(groups["会议"]["words"], ["紫荆"])
        self.assertEqual(groups["会议"]["rules"], {"开会": "会议"})
        self.assertEqual(groups["课程"]["words"], [])
        self.assertEqual(groups["课程"]["rules"], {})
        # 清除覆盖后回退到来源任务分组。
        version = self.client.get(path).json["version"]
        cleared = self.put(path + "/task-group", {"group_id": "", "version": version})
        self.assertEqual(cleared["group_id"], course["id"])
        # 未知分组被拒绝。
        response = self.client.put(path + "/task-group", json={"group_id": "missing", "version": cleared["version"]},
                                   headers=self.headers)
        self.assertEqual(response.status_code, 409)

    def test_accept_skips_rule_storage_for_unsavable_and_full_groups(self):
        with jobs.transaction() as db:
            doc = documents.create(db, "文档", "甲乙丙=>丁戊。")
            doc["review"] = [
                {"id": "1", "status": "pending", "before": "甲", "after": "A", "offset": 0},
                {"id": "2", "status": "pending", "before": "乙", "after": "B", "offset": 1},
                {"id": "3", "status": "pending", "before": "丙=>丁", "after": "C", "offset": 2},
                {"id": "4", "status": "pending", "before": "戊", "after": "D", "offset": 6},
            ]
            documents.save(db, doc)
        path = "/api/documents/" + doc["id"]
        # 跨行替换与含分隔符的原词只应用，不写入分组规则。
        doc = self.post(path + "/decisions", {"decision": "accept", "id": "1", "version": 0,
                                              "replacement": "A\nA"})
        self.assertEqual(doc["body"], "A\nA乙丙=>丁戊。")
        self.assertEqual(self.client.get("/api/dictionary").json["groups"]["默认"]["rules"], {})
        doc = self.post(path + "/decisions", {"decision": "accept", "id": "3", "version": doc["version"]})
        self.assertEqual(doc["body"], "A\nA乙C戊。")
        self.assertEqual(self.client.get("/api/dictionary").json["groups"]["默认"]["rules"], {})
        # 规则已满时新词只应用不入库，已有规则仍可更新。
        full = {"戊": "旧", **{f"词{i}": f"义{i}" for i in range(299)}}
        self.put("/api/dictionary", {"groups": {"默认": {"words": [], "rules": full}}})
        doc = self.post(path + "/decisions", {"decision": "accept", "id": "2", "version": doc["version"]})
        self.assertEqual(doc["body"], "A\nABC戊。")
        rules = self.client.get("/api/dictionary").json["groups"]["默认"]["rules"]
        self.assertEqual(len(rules), 300)
        self.assertNotIn("乙", rules)
        doc = self.post(path + "/decisions", {"decision": "accept", "id": "4", "version": doc["version"],
                                              "replacement": "D"})
        self.assertEqual(doc["body"], "A\nABCD。")
        rules = self.client.get("/api/dictionary").json["groups"]["默认"]["rules"]
        self.assertEqual(len(rules), 300)
        self.assertEqual(rules["戊"], "D")

    def test_extract_names_from_upload_and_library(self):
        path = "/api/dictionary/extract"
        groups = {"默认": {"words": [], "rules": {}}, "课程": {"words": ["紫荆"], "rules": {"紫金": "紫荆"}}}
        self.put("/api/dictionary", {"groups": groups})
        with patch.object(asr, "edit_text", return_value=json.dumps({
                "words": ["紫荆", " OpenAI ", "OpenAI", "未出现", "123", None, "甲\n乙"]})):
            response = self.client.post(path, headers=self.headers, data={
                "group": "课程", "file": (io.BytesIO("紫荆 OpenAI 123 甲\n乙".encode()), "课程.md")})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json["added"], 1)
        self.assertEqual(documents.list_documents(), [])
        doc = self.client.post("/api/documents", headers=self.headers, data={
            "file": (io.BytesIO("OpenAI 北京大学".encode()), "笔记.txt")}).json

        def infer(prompt, text, json_output):
            self.assertTrue(json_output)
            self.assertEqual(text, "OpenAI 北京大学")
            with jobs.transaction() as db:
                settings = documents.preferences(db)
                settings["groups"]["课程"]["words"].append("并发新增")
                documents.save_preferences(db, settings)
            return json.dumps({"words": ["OpenAI", "北京大学"]})

        with patch.object(asr, "edit_text", side_effect=infer):
            result = self.client.post(path, headers=self.headers, data={"group": "课程", "source_id": doc["id"]})
        self.assertEqual(result.json["added"], 1)
        groups["课程"]["words"].extend(["OpenAI", "并发新增", "北京大学"])
        self.assertEqual(documents.preferences()["groups"], groups)
        self.assertEqual(documents.get(doc["id"])["body"], "OpenAI 北京大学")

    def test_extract_names_limits_and_failures(self):
        def extract(content, filename="来源.txt"):
            return self.client.post("/api/dictionary/extract", headers=self.headers, data={
                "group": "默认", "file": (io.BytesIO(content.encode()), filename)})

        self.assertEqual(extract("").status_code, 400)
        self.assertEqual(extract("bad", "bad.pdf").status_code, 400)
        with jobs.transaction() as db:
            draft = documents.create(db, "草稿", "未保存")
        response = self.client.post("/api/dictionary/extract", headers=self.headers,
                                    data={"group": "默认", "source_id": draft["id"]})
        self.assertEqual(response.status_code, 404)
        with patch.object(asr, "edit_text", side_effect=['{"words":["北京"]}', 'invalid']):
            self.assertEqual(extract("北京" + "甲" * documents.TEXT_BLOCK).status_code, 502)
        self.assertEqual(documents.preferences()["groups"]["默认"]["words"], [])
        words = [str(i) for i in range(299)]
        self.put("/api/dictionary", {"groups": {"默认": {"words": words}}})
        with patch.object(asr, "edit_text", return_value='{"words":["北京","上海"]}'):
            response = extract("北京 上海")
        self.assertEqual((response.json["added"], response.json["skipped"]), (1, 1))
        self.assertEqual(documents.preferences()["groups"]["默认"]["words"], words + ["北京"])

    def test_create_rename_and_delete_directory_children(self):
        path = "/api/documents"
        parent = self.post(path, {"title": "课程"}, status=201)
        child = self.post(path, {"title": "讲义", "parent_id": parent["id"]}, status=201)
        imported = self.client.post(path, headers=self.headers, data={
            "file": (io.BytesIO(b"lesson"), "notes.md"), "parent_id": child["id"],
        }).json
        merged = self.post(path, {"title": "汇总", "parent_id": child["id"],
                                 "source_ids": [child["id"], imported["id"]]}, status=201)
        self.post(path, {"title": "无效", "parent_id": "missing"}, status=400)
        url = path + "/" + child["id"]
        self.post(url + "/rename", {"version": 0, "title": "新讲义"})
        self.assertEqual(documents.get(child["id"])["title"], "新讲义")
        self.post(url + "/delete", {"version": 0}, status=409)
        rows = self.post(url + "/delete", {"version": 1})["documents"]
        self.assertIsNone(documents.get(child["id"]))
        self.assertEqual({doc["id"]: doc["parent"] for doc in rows}, {
            parent["id"]: None, imported["id"]: parent["id"], merged["id"]: parent["id"],
        })

    def test_directory_moves_keep_subtrees_and_reject_cycles(self):
        with jobs.transaction() as db:
            first = documents.create(db, "课程", "正文")
            child = documents.create(db, "讲义", "内容", origin=first["id"], format_name="讲义")
            second = documents.create(db, "笔记", "正文")
            for doc in (first, child, second):
                doc["saved"] = True
                documents.save(db, doc)

        def move(source, target, placement, status=200):
            return self.post("/api/documents/move", {"source": source["id"], "target": target["id"],
                                                    "placement": placement}, status=status)

        move(first, second, "inside")
        move(second, child, "inside", 400)
        move(second, child, "before", 400)
        rows = {doc["id"]: doc for doc in documents.list_documents()}
        self.assertEqual(rows[first["id"]]["parent"], second["id"])
        self.assertEqual(rows[child["id"]]["parent"], first["id"])
        move(child, second, "after")
        move(first, second, "before")
        ordered = sorted(documents.list_documents(), key=lambda doc: doc["position"])
        self.assertEqual([doc["title"] for doc in ordered], ["课程", "笔记", "讲义"])
        self.assertTrue(all(doc["parent"] is None for doc in ordered))
        self.assertEqual(documents.get(child["id"]), child)

    def test_move_to_root_with_empty_target(self):
        with jobs.transaction() as db:
            parent = documents.create(db, "父文档", "正文")
            child = documents.create(db, "子文档", "内容", origin=parent["id"])
            for doc in (parent, child):
                doc["saved"] = True
                documents.save(db, doc)
            documents.move_document(db, child["id"], parent["id"], "inside")
        rows = {doc["id"]: doc for doc in documents.list_documents()}
        self.assertEqual(rows[child["id"]]["parent"], parent["id"])
        self.post("/api/documents/move", {"source": child["id"], "target": "", "placement": "inside"})
        rows = {doc["id"]: doc for doc in documents.list_documents()}
        self.assertIsNone(rows[child["id"]]["parent"])
        self.post("/api/documents/move", {"source": child["id"], "target": child["id"], "placement": "inside"}, status=400)

    def test_import_defaults_to_filename_when_title_is_optional(self):
        for title in (None, "  ", "自定义标题"):
            data = {"file": (io.BytesIO(b"notes"), "课程.第一讲.md")}
            if title is not None:
                data["title"] = title
            response = self.client.post("/api/documents", headers=self.headers, data=data)
            self.assertEqual(response.status_code, 201)
            self.assertEqual(response.json["title"], (title or "").strip() or "课程.第一讲")

    def test_import_text_documents_and_reject_invalid_files_before_saving(self):
        def upload(name, data):
            return self.client.post("/api/documents", headers=self.headers,
                                    data={"title": "课程", "file": (io.BytesIO(data), name)})

        for name, encoding in (("课程.MD", "utf-8-sig"), ("课程.markdown", "utf-8"),
                               ("课程.txt", "gbk"), ("笔记.txt", "utf-16")):
            body = "## 讲义\n\n正文内容"
            response = upload(name, body.encode(encoding))
            self.assertEqual(response.status_code, 201)
            doc = documents.get(response.json["id"])
            self.assertTrue(doc["saved"])
            self.assertEqual(doc["body"], body)
            self.assertEqual(doc["title"], "课程")
        for name in ("wrong.pdf", "bad.doc", "bad.docx", "empty.txt"):
            self.assertEqual(upload(name, b" ").status_code, 400)
        self.assertEqual(len(documents.list_documents()), 4)

    def test_add_document_merges_saved_sources_in_requested_order(self):
        path = "/api/documents"
        first = self.post(path, {"title": "第一份"}, status=201)
        second = self.post(path, {"title": "第二份"}, status=201)
        self.assertTrue(first["saved"])
        self.assertEqual(first["body"], "")
        for doc, body in ((first, "**第一段**"), (second, "## 第二段\n\n正文")):
            self.put(f"{path}/{doc['id']}", {"title": doc["title"], "body": body, "version": doc["version"]})

        merged = self.post(path, {"title": "汇总", "source_ids": [second["id"], first["id"]]}, status=201)
        self.assertEqual(merged["body"], "## 第二段\n\n正文\n\n---\n\n**第一段**")
        self.assertTrue(merged["saved"])
        self.assertEqual(documents.get(first["id"])["body"], "**第一段**")
        self.assertEqual(documents.get(second["id"])["body"], "## 第二段\n\n正文")
        with jobs.transaction() as db:
            draft = documents.create(db, "未保存", "草稿正文")
        self.post(path, {"title": "重复", "source_ids": [first["id"], first["id"]]}, status=400)
        self.post(path, {"title": "无效", "source_ids": [first["id"], draft["id"]]}, status=404)
        self.assertEqual({doc["id"] for doc in self.client.get(path).json["documents"]},
                         {first["id"], second["id"], merged["id"]})

    def test_default_versions_keep_paragraphs_aligned_and_export_the_selected_view(self):
        with jobs.transaction() as db:
            doc = documents.create(db, "会议", "第一段。\n\n第二段。")
        url = f"/api/documents/{doc['id']}"
        self.assertEqual(self.post(f"{url}/versions", {})["state"], "queued")
        self.assertEqual(self.post(f"{url}/versions", {})["state"], "queued")

        def text_model(prompt, text, json_output=False):
            if json_output:
                self.assertEqual(json.loads(text), ["第一段。", "第二段。"])
                return json.dumps({"paragraphs": [{"en": "First paragraph."}, {"en": "Second paragraph."}]})
            return "讲稿内容" if "朗读" in prompt else "笔记内容"

        claimed = document_versions.claim()
        self.assertIsNotNone(claimed)
        self.assertIsNone(document_versions.claim())
        document_versions.recover()
        claimed = document_versions.claim()
        with patch.object(asr, "edit_text", side_effect=text_model):
            document_versions.generate(*claimed)

        result = self.client.get(f"{url}/versions?view=bilingual").json
        self.assertEqual(result["state"], "ready")
        self.assertEqual(set(result["ready"]), {"zh", "en", "bilingual", "script", "notes"})
        positions = [result["html"].index(item) for item in ("第一段。", "First paragraph.", "第二段。", "Second paragraph.")]
        self.assertEqual(positions, sorted(positions))
        self.assertEqual(self.client.get(f"{url}/versions?view=notes").json["html"], "<p>笔记内容</p>\n")
        with self.client.get(f"{url}/export/md?view=en") as export:
            self.assertEqual(export.get_data(as_text=True), "First paragraph.\n\nSecond paragraph.")
        self.assertEqual(self.client.get(url).json["body"], doc["body"])

    def test_generation_progress_is_visible_before_all_views_finish(self):
        with jobs.transaction() as db:
            doc = documents.create(db, "进度", "第一段。")
        url = f"/api/documents/{doc['id']}"
        self.post(f"{url}/versions", {})
        claimed = document_versions.claim()

        notes_started = Event()
        release_notes = Event()
        real_render = documents.render

        def slow_render(body, view):
            if view == "notes":
                notes_started.set()
                self.assertTrue(release_notes.wait(5))
            return real_render(body, view)

        def text_model(prompt, text, json_output=False):
            if json_output:
                return json.dumps({"paragraphs": [{"en": "First paragraph."}]})
            return "讲稿内容"

        with patch.object(asr, "edit_text", side_effect=text_model), \
             patch.object(documents, "render", side_effect=slow_render):
            worker = Thread(target=document_versions.generate, args=claimed)
            worker.start()
            try:
                self.assertTrue(notes_started.wait(5))
                deadline = time.time() + 5
                while time.time() < deadline:
                    status = self.client.get(f"{url}/versions").json
                    if {"zh", "en", "bilingual"} <= set(status["ready"]):
                        break
                    time.sleep(0.05)
                self.assertEqual(status["state"], "running")
                self.assertTrue({"zh", "en", "bilingual"} <= set(status["ready"]))
                self.assertNotIn("notes", status["ready"])
            finally:
                release_notes.set()
                worker.join(5)
        self.assertEqual(self.client.get(f"{url}/versions").json["state"], "ready")

    def test_source_language_and_independent_versions_survive_regeneration(self):
        with jobs.transaction() as db:
            english = documents.create(db, "Meeting", "We will review the agenda and discuss next steps.")
            chinese = documents.create(db, "会议", "本次会议主要讨论项目交付，API 由团队负责。")
            legacy = documents.create(db, "Old document", "This is an older English transcript.")
            legacy.pop("source_view")
            documents.save(db, legacy)
            document_versions.enqueue(db, english)
        english_url = f"/api/documents/{english['id']}"
        self.assertEqual(self.client.get(english_url).json["source_view"], "en")
        self.assertEqual(self.client.get(f"/api/documents/{chinese['id']}").json["source_view"], "zh")
        self.assertEqual(self.client.get(f"/api/documents/{legacy['id']}").json["source_view"], "en")
        _, source, _ = document_versions.claim()
        document_versions.save_result(english["id"], source, {
            "zh": "中文译文", "en": "旧英语生成稿", "bilingual": "双语稿", "script": "讲稿", "notes": "笔记",
        }, {})
        self.assertEqual(self.client.get(f"{english_url}/versions?view=en").json["body"], english["body"])

        for view in ("zh", "bilingual", "script", "notes"):
            url = f"{english_url}/versions?view={view}"
            old = self.client.get(url).json
            draft = {"body": f"Edited {view}", "title": f"Custom {view}", "lake": "<p>Rich content</p>",
                     "revision": old["revision"], "save": True}
            saved = self.put(url, draft)
            self.assertEqual(saved["revision"], "edited:1")
            self.assertEqual(saved["body"], draft["body"])
            self.assertEqual(saved["lake"], draft["lake"])
            self.assertEqual(self.client.put(url, json=draft, headers=self.headers).status_code, 409)

        updated = self.put(english_url, {"title": "Meeting", "body": "现在原稿内容已改成中文。", "version": 0})
        self.assertEqual(updated["source_view"], "en")
        _, source, _ = document_versions.claim()
        document_versions.save_result(english["id"], source, {"zh": "新机器译文", "notes": "新机器笔记"}, {})
        edited = self.client.get(f"{english_url}/versions?view=notes").json
        self.assertEqual(edited["body"], "Edited notes")
        self.assertEqual(edited["title"], "Custom notes")
        with self.client.get(f"{english_url}/export/md?view=notes") as export:
            self.assertEqual(export.get_data(as_text=True), "Edited notes")
            self.assertIn("Custom", export.headers["Content-Disposition"])
        self.assertEqual(self.client.get(f"{english_url}/versions?view=en").json["body"], updated["body"])
        self.assertEqual(self.client.get("/api/documents").json["documents"][0]["id"], english["id"])

    def test_bilingual_translation_pairs_short_units_even_with_multiline_results(self):
        source = "这是课程中的一段话。我们接着来看下一段内容。" * 10
        units = []

        def translate(prompt, text, json_output):
            batch = json.loads(text)
            units.extend(batch)
            return json.dumps({"paragraphs": [{"en": "First line.\n\nNext line."} for _ in batch]})

        with patch.object(asr, "edit_text", side_effect=translate):
            versions = document_versions.parallel_text(source, "zh")
        self.assertEqual("".join(units), source)
        self.assertGreater(len(units), 1)
        paragraphs = versions["bilingual"].split("\n\n")
        self.assertEqual(paragraphs[::2], units)
        self.assertEqual(paragraphs[1::2], ["> First line. Next line."] * len(units))

    def test_english_reflows_independently_but_bilingual_preview_keeps_pairs(self):
        with jobs.transaction() as db:
            doc = documents.create(db, "会议", "中文原稿。")
            document_versions.enqueue(db, doc)
        _, source, _ = document_versions.claim()
        english = ("The team reviewed the latest draft with the [project group](https://example.com/team). "
                   "They agreed to verify the remaining details and share their findings before the next meeting. "
                   "The notes preserve the original wording and all decisions.")
        original_quote = "这段中文作为原文引用，应当完整保留。"
        document_versions.save_result(doc["id"], source, {
            "en": f"# Meeting\n\n{english}\n\n```\nkeep this code block as written\n```",
            "bilingual": f"> {original_quote}\n\n中文原稿。\n\n> {english}",
        }, {})
        url = f"/api/documents/{doc['id']}"
        preview = self.client.get(f"{url}/versions?view=bilingual").json["html"]
        self.assertIn(f"<p>{original_quote}</p>", preview)
        self.assertIn('<a href="https://example.com/team">project group</a>', preview)
        self.assertEqual(preview.count("<p>"), 3)
        self.assertIn("The notes preserve the original", preview)
        with self.client.get(f"{url}/export/md?view=en") as export:
            markdown = export.get_data(as_text=True)
        self.assertIn("# Meeting", markdown)
        self.assertIn("```\nkeep this code block as written\n```", markdown)
        self.assertEqual(" ".join(markdown.split("\n\n")[1:-1]), english)
        self.assertTrue(all(len(paragraph) <= 72 for paragraph in markdown.split("\n\n")[1:-1]))

    def test_version_retry_keeps_successes_and_stale_completion_cannot_replace_new_source(self):
        with jobs.transaction() as db:
            doc = documents.create(db, "English source", "The source in English.")
        url = f"/api/documents/{doc['id']}"
        self.post(f"{url}/versions", {})

        def text_model(prompt, text, json_output=False):
            if json_output:
                return json.dumps({"paragraphs": [{"en": text, "zh": "中文译文"}]})
            if "朗读" in prompt:
                raise asr.ServiceError("暂时不可用")
            return "Notes."

        old = document_versions.claim()
        with patch.object(asr, "edit_text", side_effect=text_model):
            document_versions.generate(*old)
        status = self.client.get(f"{url}/versions?view=zh").json
        self.assertFalse(status["native"])
        self.assertIn("中文译文", status["html"])
        self.assertEqual(status["state"], "failed")
        self.assertIn("script", status["errors"])
        self.post(f"{url}/versions", {"retry": True})
        retry = document_versions.claim()
        self.assertEqual(set(retry[2]), {"zh", "en", "bilingual", "notes"})
        self.put(url, {"title": doc["title"], "body": "新原稿", "version": doc["version"]})
        document_versions.save_result(doc["id"], retry[1], {"script": "过期讲稿"}, {})
        self.assertEqual(self.client.get(f"{url}/versions?view=script").json["state"], "queued")
        self.assertEqual(document_versions.claim()[0]["body"], "新原稿")

    def test_bookmark_original_term_keeps_body_and_deduplicates_dictionary(self):
        with jobs.transaction() as db:
            doc = documents.create(db, "课程", "紫荆和紫荆")
            doc["review"] = [{"id": str(n), "status": "pending", "before": "紫荆",
                              "after": "紫金", "offset": n} for n in (0, 3)]
            documents.save(db, doc)
        for n in (0, 3):
            doc = self.post("/api/documents/" + doc["id"] + "/decisions", {
                "version": doc["version"], "decision": "proper_noun", "id": str(n)})
        self.assertEqual(doc["body"], "紫荆和紫荆")
        self.assertEqual([edit["status"] for edit in doc["review"]], ["proper_noun"] * 2)
        self.assertEqual(documents.preferences()["groups"]["默认"]["words"].count("紫荆"), 1)
        with patch.object(asr, "edit_text", return_value='{"edits":[]}'):
            doc = self.post("/api/documents/" + doc["id"] + "/decisions", {
                "version": doc["version"], "decision": "remove_record", "id": "0"})
        self.assertEqual(doc["review"][0]["status"], "removed")
        self.assertEqual(documents.preferences()["groups"]["默认"]["words"], [])

    def test_structure_adds_headings_only_before_eligible_paragraphs(self):
        body = "## 已有标题\n\n保留段落。\n\n新话题。\n\n具体例子。"
        headings = [{"id": 3, "level": 2, "title": "重复标题"},
                    {"id": 5, "level": 2, "title": "话题"},
                    {"id": 7, "level": 3, "title": "例子"}]
        with patch.object(asr, "edit_text", return_value=json.dumps({"headings": headings})):
            result = documents.extract_structure(body)
        self.assertEqual(result, body.replace("新话题。", "## 1、话题\n\n新话题。")
                         .replace("具体例子。", "## 2、例子\n\n具体例子。"))

    def test_structure_numbers_long_nested_topics(self):
        body = "\n\n".join(word * 80 for word in "甲乙丙丁戊")
        headings = [{"id": i * 2 + 1, "level": level, "title": "标题"}
                    for i, level in enumerate([2, 3, 3, 2, 3])]
        with patch.object(asr, "edit_text", return_value=json.dumps({"headings": headings[::-1]})):
            result = documents.extract_structure(body)
        self.assertEqual([line for line in result.splitlines() if line.startswith("#")],
                         ["## 一、标题", "### 1、标题", "### 2、标题", "## 二、标题", "### 1、标题"])

    def test_split_paragraphs_uses_numbered_positions_and_preserves_repeated_text(self):
        with jobs.transaction() as db:
            doc = documents.create(db, "课堂", "再跟读。再跟读。下面练习发音。")
        url = "/api/documents/" + doc["id"]
        options = {"operation": "split", "version": 0, "view": doc["source_view"]}
        self.post(url + "/process", options, status=202)
        with patch.object(asr, "edit_text", return_value='{"breaks":[{"id":99}]}'):
            documents.process(documents.claim())
        result = self.client.get(url).json
        self.assertIn("split", result["errors"])
        self.assertEqual(result["body"], doc["body"])
        self.post(url + "/process", options, status=202)
        breaks = [{"id": "3", "heading": " 发音练习 "}, {"id": 2, "heading": None}, {"id": 999}]
        with patch.object(asr, "edit_text", return_value=json.dumps({"breaks": breaks})):
            documents.process(documents.claim())
        result = self.client.get(url).json
        self.assertEqual(result["body"], "再跟读。\n\n再跟读。\n\n## 发音练习\n\n下面练习发音。")
        self.assertEqual(result["version"], 1)

    def test_reference_review_accepts_save_rules_to_current_group(self):
        with jobs.transaction() as db:
            ref = documents.create(db, "参考", "大家一起唱 oh，shangti。")
            ref["saved"] = True
            documents.save(db, ref)
            doc = documents.create(db, "现场", "大家一起唱哦，身体。哦，身体好多了。待定。错音。")
        url = "/api/documents/" + doc["id"]
        options = {"operation": "review", "version": 0, "reference_id": ref["id"]}
        self.post(url + "/process", {**options, "reference_id": doc["id"]}, status=400)
        self.post(url + "/process", options, status=202)
        edit = {"source": "reference", "before": "哦，身体", "after": "oh，shangti",
                "context": "大家一起唱哦，身体。", "reason": "歌词语境与参考发音相符", "certainty": "certain"}
        edits = [edit, {**edit, "before": "待定", "certainty": "uncertain"},
                 {**edit, "before": "错音", "after": "参考中没有"}]
        with patch.object(asr, "edit_text", return_value=json.dumps({"edits": edits})) as model:
            documents.process(documents.claim())
        self.assertEqual(json.loads(model.call_args.args[1])["reference"], ref["body"])
        result = self.client.get(url).json
        self.assertEqual(result["body"], "大家一起唱哦，身体。哦，身体好多了。待定。错音。")
        self.assertEqual([item["status"] for item in result["review"]], ["pending"] * 3)
        self.assertEqual([item["certainty"] for item in result["review"]], ["certain", "uncertain", "uncertain"])
        self.assertEqual(self.client.get("/api/dictionary").json["context_rules"], {})
        accepted = self.post(url + "/decisions", {
            "decision": "accept", "id": result["review"][0]["id"], "version": result["version"]})
        self.assertEqual(accepted["body"], "大家一起唱oh，shangti。哦，身体好多了。待定。错音。")
        self.post(url + "/decisions", {
            "decision": "accept", "id": result["review"][2]["id"], "version": accepted["version"]})
        self.assertEqual(documents.get(ref["id"]), ref)
        settings = self.client.get("/api/dictionary").json
        # 采纳的替换（含参考来源）统一存入当前分组固定规则，不再写入全局上下文规则。
        self.assertEqual(settings["context_rules"], {})
        self.assertEqual(settings["groups"]["默认"]["rules"],
                         {"哦，身体": "oh，shangti", "错音": "参考中没有"})
        # 存入分组的规则在下次纠错时自动应用。
        with patch.object(asr, "edit_text", return_value='{"edits":[]}'):
            self.assertEqual(documents.review_text("哦，身体好多了。", settings),
                             ("oh，shangti好多了。", [{"before": "哦，身体", "after": "oh，shangti",
                                                      "status": "rule", "reason": "固定替换规则"}]))
        stale = {**settings, "context_rules": {}, "previous_context_rules": {"甲": "乙"}}
        self.assertEqual(self.client.put("/api/dictionary", json=stale, headers=self.headers).status_code, 409)
        self.put("/api/dictionary", {**stale, "previous_context_rules": {}})
        self.assertEqual(documents.preferences()["context_rules"], {})

    def test_review_keeps_only_phrase_sized_corrections(self):
        body = ("紫金会议记录完整。今天的紫金会议内容完整。"
                "we will review the notes. we shall review the agenda items now.")
        edits = [
            {"before": "紫金会议记录", "after": "紫荆会议记录", "certainty": "uncertain"},
            {"before": "今天的紫金会议内容", "after": "今天的紫荆会议内容", "certainty": "uncertain"},
            {"before": "review the notes", "after": "review the note", "certainty": "uncertain"},
            {"before": "review the agenda items", "after": "review the agenda item", "certainty": "uncertain"},
            {"before": "we shall review the agenda items", "after": "we shall review the item",
             "certainty": "uncertain"},
        ]
        with patch.object(asr, "edit_text", return_value=json.dumps({"edits": edits})):
            corrected, audit = documents.review_text(body, documents.preferences())
        self.assertEqual([edit["before"] for edit in audit],
                         ["紫金会议记录", "review the notes", "review the agenda items"])
        self.assertEqual([edit["status"] for edit in audit], ["pending"] * 3)
        self.assertEqual(corrected, body)

    def test_review_uses_only_selected_groups_and_reports_progress(self):
        self.put("/api/dictionary", {"groups": {
            "默认": {"words": ["紫荆"], "rules": {}},
            "课程": {"words": ["身体"], "rules": {"身休": "身体"}},
        }})
        with jobs.transaction() as db:
            doc = documents.create(db, "现场", "身休很好。")
        url = "/api/documents/" + doc["id"]
        self.post(url + "/process", {"operation": "review", "version": 0, "groups": "默认"}, status=400)
        self.post(url + "/process", {"operation": "review", "version": 0, "groups": ["不存在"]}, status=400)
        self.post(url + "/process", {"operation": "review", "version": 0, "groups": []}, status=202)
        self.assertEqual(documents.get(doc["id"])["task"]["settings"]["groups"], {})
        with patch.object(asr, "edit_text", return_value='{"edits":[]}'):
            documents.process(documents.claim())
        version = documents.get(doc["id"])["version"]
        self.post(url + "/process", {"operation": "review", "version": version, "groups": ["课程"]}, status=202)
        self.assertEqual(list(documents.get(doc["id"])["task"]["settings"]["groups"]), ["课程"])
        seen = []

        def model(prompt, text, json_output=False):
            seen.append(prompt)
            self.assertEqual(documents.get(doc["id"])["progress"], {"done": 0, "total": 1})
            return '{"edits":[]}'

        with patch.object(asr, "edit_text", side_effect=model):
            documents.process(documents.claim())
        self.assertIn("身体", seen[0])
        self.assertNotIn("紫荆", seen[0])
        finished = documents.get(doc["id"])
        self.assertNotIn("progress", finished)
        self.assertEqual(finished["state"], "idle")

    def test_review_progress_counts_blocks(self):
        steps = []
        with patch.object(asr, "edit_text", return_value='{"edits":[]}'):
            documents.review_text("第一段。" * 1500, documents.preferences(),
                                  progress=lambda done, total: steps.append((done, total)))
        self.assertEqual(steps, [(0, 2), (1, 2), (2, 2)])

    def test_review_locates_repeated_phrase_by_context(self):
        body = "身体很好。今天身体也好。"
        edits = [
            {"before": "身体", "after": "身材", "context": "今天身体也好。", "certainty": "uncertain"},
            {"before": "身体", "after": "身体状态", "certainty": "uncertain"},
            {"before": "很好", "after": "不错", "context": "身体很好。", "certainty": "certain"},
        ]
        with patch.object(asr, "edit_text", return_value=json.dumps({"edits": edits})):
            corrected, audit = documents.review_text(body, documents.preferences())
        self.assertEqual([edit["before"] for edit in audit], ["很好", "身体"])
        self.assertEqual([edit["status"] for edit in audit], ["pending", "pending"])
        self.assertEqual([edit["certainty"] for edit in audit], ["certain", "uncertain"])
        self.assertEqual([edit["offset"] for edit in audit], [2, 7])
        self.assertEqual(corrected, body)

    def test_review_skips_terms_the_user_already_settled(self):
        body = "身体很好。今天身体也好。"
        fake = json.dumps({"edits": [
            {"before": "身体", "after": "身材", "context": "今天身体也好。", "certainty": "certain"},
        ]})
        with patch.object(asr, "edit_text", return_value=fake):
            empty = {"groups": {"默认": {"words": [], "rules": {}}}}
            booked = {"groups": {"默认": {"words": ["身体"], "rules": {}}}}
            self.assertEqual(documents.review_text(body, empty, decided={"身体"}), (body, []))
            self.assertEqual(documents.review_text(body, booked), (body, []))

    def test_repeated_review_keeps_settled_terms_out_of_the_pending_list(self):
        with jobs.transaction() as db:
            doc = documents.create(db, "现场", "紫金会议。待确认进度。错音词。")
        url = "/api/documents/" + doc["id"]
        edits = [{"before": "紫金", "after": "紫荆", "certainty": "uncertain"},
                 {"before": "待确认", "after": "待讨论", "certainty": "uncertain"},
                 {"before": "错音词", "after": "正确词", "certainty": "uncertain"}]
        self.post(url + "/process", {"operation": "review", "version": 0}, status=202)
        with patch.object(asr, "edit_text", return_value=json.dumps({"edits": edits})):
            documents.process(documents.claim())
        doc = self.client.get(url).json
        pending = [edit for edit in doc["review"] if edit["status"] == "pending"]
        self.assertEqual([edit["before"] for edit in pending], ["紫金", "待确认", "错音词"])
        for edit in pending[1:]:
            doc = self.post(url + "/decisions", {"decision": "keep", "id": edit["id"], "version": doc["version"]})
        doc = self.post(url + "/decisions", {
            "decision": "accept", "id": pending[0]["id"], "replacement": "紫荆花", "version": doc["version"],
        })
        self.assertEqual(doc["body"], "紫荆花会议。待确认进度。错音词。")
        positions = [(edit["before"], edit["status"], edit["offset"]) for edit in doc["review"]]
        self.assertEqual(positions, [("紫金", "accepted", 0), ("待确认", "kept", 6), ("错音词", "kept", 12)])
        self.post(url + "/process", {"operation": "review", "version": doc["version"]}, status=202)
        again = edits + [{"before": "会议", "after": "碰头会", "certainty": "certain", "reason": "口语连读"}]
        with patch.object(asr, "edit_text", return_value=json.dumps({"edits": again})):
            documents.process(documents.claim())
        doc = self.client.get(url).json
        self.assertEqual(doc["body"], "紫荆花会议。待确认进度。错音词。")
        self.assertEqual([(edit["before"], edit["status"], edit["offset"]) for edit in doc["review"]],
                         [("紫金", "accepted", 0), ("会议", "pending", 3),
                          ("待确认", "kept", 6), ("错音词", "kept", 12)])

    def test_correction_review_organization_and_export(self):
        job = jobs.create([], [{"name": "会议.txt", "state": "done"}], {})
        root = jobs.directory(job["id"])
        (root / "raw-0.txt").write_text("紫金会议，重重要讨论。\n费用20元。\n进度待确认。", encoding="utf-8")
        doc = self.post(f"/api/jobs/{job['id']}/outputs/0/document")
        url = "/api/documents/" + doc["id"]
        self.put("/api/dictionary", {"groups": {"默认": {"words": ["紫荆"], "rules": {"紫金": "紫荆"}}}})
        self.post(url + "/process", {"operation": "review", "version": 0}, status=202)
        fake = json.dumps({"edits": [
            {"before": "重重要", "after": "重要", "certainty": "certain", "reason": "连续重复"},
            {"before": "费用20元", "after": "费用30元", "certainty": "certain"},
            {"before": "待确认", "after": "尚未确认", "certainty": "uncertain"},
        ]})
        with patch.object(asr, "edit_text", return_value=fake):
            documents.process(documents.claim())
        doc = self.client.get(url).json
        self.assertIn("紫荆会议，重重要讨论", doc["body"])
        pending = [edit for edit in doc["review"] if edit["status"] == "pending"]
        self.assertEqual([edit["before"] for edit in pending], ["重重要", "费用20元", "待确认"])
        self.assertEqual([edit["certainty"] for edit in pending], ["certain", "uncertain", "uncertain"])
        self.post(url + "/process", {"operation": "organize", "modes": ["script"], "version": doc["version"]}, status=409)
        doc = self.post(url + "/decisions", {"decision": "accept", "id": pending[0]["id"], "version": doc["version"]})
        self.assertIn("紫荆会议，重要讨论", doc["body"])
        doc = self.post(url + "/decisions", {"decision": "keep", "id": pending[1]["id"], "version": doc["version"]})
        doc = self.post(url + "/decisions", {
            "decision": "accept", "id": pending[2]["id"], "version": doc["version"],
            "replacement": "待讨论",
        })
        self.assertIn("费用20元", doc["body"])
        self.assertIn("进度待讨论", doc["body"])
        self.assertEqual(self.client.get("/api/dictionary").json["groups"]["默认"]["rules"]["待确认"], "待讨论")
        doc = self.put(url, {"title": "会议成稿", "body": doc["body"], "version": doc["version"], "save": True})

        def text_model(prompt, source, json_output=False):
            if json_output:
                return json.dumps({"topics": [
                    {"title": "开场", "paragraphs": [1]}, {"title": "费用", "paragraphs": [2]},
                ]})
            return "## 成稿\n\n" + source

        self.post(url + "/process", {
            "operation": "organize", "modes": ["script", "notes", "handout"], "topics": True,
            "language": "en", "version": doc["version"],
        }, status=202)
        document = documents.claim()
        documents.recover()
        self.assertEqual(documents.claim()["id"], document["id"])
        with patch.object(asr, "edit_text", side_effect=text_model):
            documents.process(document)
        doc = self.client.get(url).json
        self.assertEqual({child["kind"] for child in doc["children"]}, {"讲稿", "笔记", "讲义", "话题", "译文（英语）"})
        topics = [documents.get(child["id"]) for child in doc["children"] if child["kind"] == "话题"]
        self.assertEqual({topic["title"] for topic in topics}, {"开场", "费用", "其他讨论"})
        self.assertIn("进度待讨论", next(topic["body"] for topic in topics if topic["title"] == "其他讨论"))
        self.assertEqual(self.client.get("/api/documents").json["documents"][0]["title"], "会议成稿")
        for fmt in ("txt", "md"):
            with self.client.get(url + "/export/" + fmt) as response:
                self.assertEqual(response.status_code, 200)
                self.assertIn("紫荆", response.get_data(as_text=True))
                response.close()

    def test_jpg_export_rasterizes_and_stitches_pages(self):
        import shutil
        import pymupdf
        import publishing
        from PIL import Image, ImageChops
        # 直接验证 PDF->JPG 光栅化与多页纵向拼接（不依赖 LibreOffice）。
        pdf = pymupdf.open()
        for index in range(2):
            page = pdf.new_page(width=300, height=200)
            page.insert_text((30, 100), f"Page {index + 1}", fontsize=20)
        jpg = publishing.pdf_to_jpg(pdf.tobytes())
        self.assertEqual(jpg[:3], b"\xff\xd8\xff")
        image = Image.open(io.BytesIO(jpg))
        self.assertEqual(image.format, "JPEG")
        self.assertEqual(image.width, 600)  # 2x 缩放，宽度不变
        self.assertLess(image.height, 800)  # 首尾页边距/留白已裁剪
        # 内容上下各留不超过 32px 呼吸空间，两页文字完整保留。
        bbox = ImageChops.difference(image.convert("RGB"), Image.new("RGB", image.size, "white")).getbbox()
        self.assertLessEqual(bbox[1], publishing.EXPORT_IMAGE_PADDING)
        self.assertGreaterEqual(bbox[3], image.height - publishing.EXPORT_IMAGE_PADDING)
        self.assertGreater(bbox[3] - bbox[1], 400)
        # 全空白页不裁剪、不报错。
        empty = pymupdf.open()
        empty.new_page(width=300, height=200)
        blank = Image.open(io.BytesIO(publishing.pdf_to_jpg(empty.tobytes())))
        self.assertEqual(blank.size, (600, 400))
        # 完整导出路由（HTML->PDF->JPG，需要 LibreOffice）。
        if not (shutil.which("soffice") or shutil.which("libreoffice")):
            self.skipTest("LibreOffice 不可用，跳过完整 JPG 导出。")
        with jobs.transaction() as db:
            doc = documents.create(db, "图片导出", "第一段中文。\n\n第二段内容。")
            doc["saved"] = True
            documents.save(db, doc)
        with self.client.get(f"/api/documents/{doc['id']}/export/jpg") as response:
            self.assertEqual(response.status_code, 200)
            self.assertEqual(response.mimetype, "image/jpeg")
            data = response.get_data()
            self.assertEqual(data[:3], b"\xff\xd8\xff")
            self.assertIn(".jpg", response.headers["Content-Disposition"])
            response.close()

    def test_export_tables_use_grid_and_content_width_tiers(self):
        import pymupdf
        import publishing
        captured = {}

        def fake_convert(source, filter_name, output):
            captured["html"] = source.read_text(encoding="utf-8")
            pdf = pymupdf.open()
            pdf.new_page(width=300, height=200)
            return pdf.tobytes()

        small = "| 姓名 | 职业 |\n| --- | --- |\n| 张三 | 工程师 |"
        with patch.object(publishing, "convert_office", side_effect=fake_convert):
            # 图片最小 80%；间隙网格 + 表头加粗填色 + 单元格白底。
            publishing.export("表格", small, "jpg")
            self.assertIn('cellspacing="1"', captured["html"])
            # frame 补全外框（含右边框），rules=none 关掉内边框，cellpadding=0 避免行高叠加。
            self.assertIn('frame="border"', captured["html"])
            self.assertIn('rules="none"', captured["html"])
            self.assertIn('cellpadding="0"', captured["html"])
            self.assertIn('width="80%"', captured["html"])
            self.assertIn("<b>姓名</b>", captured["html"])
            self.assertIn('bgcolor="#f4f5f5"', captured["html"])
            self.assertIn(">张三</td>", captured["html"])
            self.assertIn("td, th { padding: 2px 8px; line-height: 1.2; }", captured["html"])
            # PDF/Word 最小 70%。
            publishing.export("表格", small, "pdf")
            self.assertIn('width="70%"', captured["html"])
            # 内容很宽时逐级扩到 100%。
            wide = "| 列 |\n| --- |\n| " + "很长的一段中文内容" * 12 + " |"
            publishing.export("表格", wide, "jpg")
            self.assertIn('width="100%"', captured["html"])

    def test_table_width_tiers(self):
        import publishing
        # 页面/Word/PDF 档位 70→80→90→100；图片 80→90→100；不低于各自最小值。
        self.assertEqual(publishing._table_width_tier(100, False), 70)
        self.assertEqual(publishing._table_width_tier(100, True), 80)
        self.assertEqual(publishing._table_width_tier(500, False), 80)   # ~78%
        self.assertEqual(publishing._table_width_tier(500, True), 80)
        self.assertEqual(publishing._table_width_tier(560, False), 90)   # ~87.5%
        self.assertEqual(publishing._table_width_tier(600, False), 100)  # ~94%
        self.assertEqual(publishing._table_width_tier(900, True), 100)   # 超宽封顶

    def test_lake_html_tables_render_as_tables_not_escaped_markup(self):
        import publishing
        # Lake 编辑器把表格存成 ne-table 原始 HTML（单元格内嵌 p/span）。
        body = ('前文\n\n<table id="UquEu" class="ne-table" style="width: 750px"><tbody>'
                '<tr style="height: 33px"><td width="250"><p class="ne-p"><span class="ne-text">层次</span></p></td>'
                '<td width="250"><p class="ne-p"><span class="ne-text">核心关键词</span></p></td></tr>'
                '<tr><td><p><span>第一层</span></p></td><td><p><span>超脱者</span></p></td></tr>'
                '</tbody></table>\n\n后文')
        html = publishing.render_markup(body)
        # 原文档未标记表头：首行普通字重，不强制加粗；保留列宽比例与浅灰边框。
        self.assertIn(">层次</td>", html)
        self.assertIn(">超脱者</td>", html)
        self.assertNotIn("<th>", html)
        self.assertNotIn("<b>", html)
        self.assertIn('width="50%"', html)
        self.assertIn('bgcolor="#999999"', html)
        self.assertIn('cellspacing="1"', html)
        self.assertNotIn("ne-table", html)
        self.assertNotIn("&lt;table", html)
        self.assertIn("<p>前文</p>", html)
        self.assertIn("<p>后文</p>", html)
        # 标记了行表头的表格：首行加粗填色。
        headed = publishing.render_markup(
            '<table ne-table-row-head="true"><tr><td>概念</td><td>内涵</td></tr>'
            '<tr><td>灵魂</td><td>真正的自己</td></tr></table>')
        self.assertIn('<b>概念</b>', headed)
        self.assertIn('bgcolor="#f4f5f5"', headed)
        self.assertNotIn("<b>灵魂</b>", headed)
        # 单元格文本按 HTML 转义，竖线等字符原样保留。
        grid = publishing.render_markup('<table><tr><td>a|b</td><td>c</td></tr></table>')
        self.assertIn(">a|b</td>", grid)
        # 代码块里的表格 HTML 保持原样。
        fenced = publishing.render_markup('```\n<table><tr><td>x</td></tr></table>\n```')
        self.assertIn("&lt;table&gt;", fenced)
        self.assertNotIn("<th>", fenced)

    def test_translation_requires_its_own_key_but_raw_transcripts_do_not(self):
        with jobs.transaction() as db:
            doc = documents.create(db, "会议", "正文")
        url = "/api/documents/" + doc["id"]
        with patch.dict("os.environ", {"TEXT_API_KEY": ""}):
            response = self.post(url + "/process", {"operation": "organize", "language": "en", "version": 0},
                                 status=503)
            self.assertIn("TEXT_API_KEY", response["error"])
            self.assertEqual(self.client.get(url).json["state"], "idle")
            self.post("/api/jobs", {"items": [{"kind": "file", "name": "audio.wav", "size": 12}]}, status=201)

    def test_translation_only_does_not_start_an_executor(self):
        with jobs.transaction() as db:
            doc = documents.create(db, "会议", "Text to translate")
        url = "/api/documents/" + doc["id"]
        self.post(url + "/process", {"operation": "organize", "language": "zh", "version": 0}, status=202)
        with patch.object(documents, "ThreadPoolExecutor", side_effect=RuntimeError("threads unavailable")):
            with patch.object(asr, "edit_text", return_value="已经翻译"):
                documents.process(documents.claim())
        result = self.client.get(url).json
        self.assertEqual(result["errors"], {})
        self.assertEqual(documents.get(result["children"][0]["id"])["body"], "已经翻译")

    def test_translation_exception_preserves_successful_parallel_outputs(self):
        with jobs.transaction() as db:
            doc = documents.create(db, "会议", "Text to translate")
        url = "/api/documents/" + doc["id"]
        options = {"operation": "organize", "modes": ["notes"], "language": "zh", "version": 0}
        self.post(url + "/process", options, status=202)
        with self.assertLogs(documents.LOGGER, level="ERROR") as captured:
            with patch.object(documents, "translate", side_effect=RuntimeError("unexpected")), (
                patch.object(documents, "render", return_value="笔记完成")
            ):
                documents.process(documents.claim())
        result = self.client.get(url).json
        self.assertEqual(result["state"], "idle")
        self.assertIn(doc["id"], result["errors"]["translation"])
        self.assertIn("operation translation failed", captured.output[0])
        self.assertEqual(documents.get(result["children"][0]["id"])["body"], "笔记完成")

    def test_embedded_lake_persists_rich_text_and_uses_markdown_for_export(self):
        with jobs.transaction() as db:
            doc = documents.create(db, "会议", "## 原始文本")
            doc["yuque"] = {"url": "https://www.yuque.com/example/private/legacy"}
            documents.save(db, doc)
        url = "/api/documents/" + doc["id"]
        opened = self.client.get(url).json
        self.assertEqual(opened["editor_html"].strip(), "<h2>原始文本</h2>")
        self.assertNotIn("yuque", opened)
        rich = "<p><span>正文加粗</span></p>"
        saved = self.put(url, {"title": "会议", "body": "**正文加粗**", "lake": rich,
                               "version": opened["version"], "save": True})
        reloaded = self.client.get(url).json
        self.assertEqual(reloaded["lake"], rich)
        self.assertIn("<strong>正文加粗</strong>", reloaded["editor_html"])
        with self.client.get(url + "/export/md") as response:
            self.assertEqual(response.get_data(as_text=True), "**正文加粗**")
        same = self.put(url, {"title": "新标题", "body": saved["body"], "version": saved["version"]})
        self.assertEqual(same["lake"], rich)
        updated = self.put(url, {"title": same["title"], "body": "Markdown正文", "version": same["version"]})
        self.assertNotIn("lake", updated)
        self.assertEqual(self.client.post(url + "/yuque", headers=self.headers).status_code, 404)

    def test_document_history_records_saves_and_restores_previous_content(self):
        with jobs.transaction() as db:
            doc = documents.create(db, "历史测试", "初始正文")
        url = f"/api/documents/{doc['id']}"
        history_url = url + "/history"

        initial = self.client.get(history_url).json["history"]
        self.assertEqual(len(initial), 1)
        self.assertEqual(self.client.get(f"{history_url}/{initial[0]['id']}").json["body"], "初始正文")

        saved = self.put(url, {"title": "历史测试", "body": "第二版正文", "version": doc["version"], "save": True})
        history = self.client.get(history_url).json["history"]
        self.assertEqual(len(history), 2)
        self.assertEqual([entry["sequence"] for entry in history], [2, 1])
        self.assertEqual(self.client.get(f"{history_url}/{history[-1]['id']}").json["body"], "初始正文")

        restored = self.post(f"{history_url}/{history[-1]['id']}/restore", {"version": saved["version"]})
        self.assertEqual(restored["body"], "初始正文")
        self.assertEqual(self.client.get(url).json["body"], "初始正文")
        self.assertEqual(len(self.client.get(history_url).json["history"]), 3)

    def test_manifest_and_icons_are_available_before_login(self):
        with patch.dict("os.environ", {"APP_PASSWORD": "local-test-password"}):
            with self.client.get("/static/app.webmanifest") as manifest:
                self.assertEqual(manifest.status_code, 200)
                self.assertEqual(manifest.mimetype, "application/manifest+json")
                icons = [icon["src"] for icon in json.loads(manifest.get_data())["icons"]]
            for url in ["/static/app.webmanifest", *icons]:
                with self.client.head(url) as response:
                    self.assertEqual(response.status_code, 200)
                    self.assertNotIn("WWW-Authenticate", response.headers)
            self.assertEqual(self.client.get("/").status_code, 401)
            self.assertEqual(self.client.get("/api/documents").status_code, 401)

    def test_editor_frame_has_its_own_content_policy(self):
        with patch.object(lake_assets, "warm") as warm:
            self.check_editor_frame()
            self.assertEqual(warm.call_count, 3)

    def check_editor_frame(self):
        with self.client.get("/") as parent:
            self.assertIn("frame-ancestors 'none'", parent.headers["Content-Security-Policy"])
            self.assertNotIn("gw.alipayobjects.com", parent.headers["Content-Security-Policy"])
            self.assertNotIn("同步语雀", parent.get_data(as_text=True))
        with self.client.get("/editor/lake") as frame:
            self.assertEqual(frame.status_code, 200)
            policy = frame.headers["Content-Security-Policy"]
            self.assertIn("sandbox allow-scripts", policy)
            self.assertIn("img-src data: blob: https: http:;", policy)
            self.assertIn("connect-src https://collect.alipay.com", policy)
            self.assertIn("frame-ancestors 'self'", policy)
            markup = frame.get_data(as_text=True)
            # The sandboxed frame only requests the bootstrap; the parent posts everything else.
            self.assertIn("/static/lake-boot.js", markup)
            self.assertNotIn("/editor/lake-assets/", markup)
            self.assertFalse(frame.cache_control.immutable)
            self.assertNotIn("https://unpkg.com", markup)
            directives = dict(directive.strip().split(maxsplit=1) for directive in policy.split(";"))
            self.assertIn("https://gw.alipayobjects.com/os/bmw-prod/", directives["font-src"].split())
            self.assertIn("blob:", directives["script-src"].split())
            self.assertNotIn("gw.alipayobjects.com", directives["script-src"])
        with self.client.get(f"/editor/lake?v={lake_assets.BROWSER_VERSION}") as frame:
            self.assertEqual(frame.cache_control.max_age, 86400)
            self.assertTrue(frame.cache_control.immutable)

    def test_parent_page_delivers_every_editor_asset_in_order(self):
        script = (Path(__file__).resolve().parents[1] / "static" / "lake-editor.js").read_text(encoding="utf-8")
        self.assertIn(f'const LAKE_ASSET_VERSION = "{lake_assets.BROWSER_VERSION}";', script)
        manifest = script.split("const LAKE_ASSETS = [", 1)[1].split("];", 1)[0]
        for name in lake_assets.ASSETS:
            self.assertIn(f'name: "{name}"', manifest)
        for name in ("lake-frame.css", "paragraphs.js", "lake-frame.js"):
            self.assertIn(f'url: "/static/{name}"', manifest)
        self.assertLess(manifest.index('name: "react.js"'), manifest.index('name: "lake.js"'))
        # The frame logic must stay last so it runs against an initialized editor.
        self.assertLess(manifest.index('name: "paragraphs.js"'), manifest.index('name: "lake-frame.js"'))
        self.assertEqual(manifest.rindex("name:"), manifest.index('name: "lake-frame.js"'))

    def test_parent_can_fetch_frame_assets_without_credentials(self):
        with patch.dict("os.environ", {"APP_PASSWORD": "local-test-password"}):
            for path in ("/static/lake-frame.css", "/static/paragraphs.js", "/static/lake-frame.js",
                         "/static/lake-boot.js"):
                with self.client.get(path) as response:
                    self.assertEqual(response.status_code, 200)
                    self.assertNotIn("WWW-Authenticate", response.headers)
            self.assertEqual(self.client.get("/").status_code, 401)

    def test_editor_assets_use_fixed_sources_and_cache_locally(self):
        sources = []

        def fake_download(url, target):
            sources.append(url)
            target.write_bytes(b"window.Doc = {};")

        with patch.object(lake_assets, "download", side_effect=fake_download):
            for _ in range(2):
                with self.client.get("/editor/lake-assets/lake.js") as response:
                    self.assertEqual(response.status_code, 200)
                    self.assertIn("javascript", response.mimetype)
                    self.assertEqual(response.get_data(), b"window.Doc = {};")
                    self.assertIn("Accept-Encoding", response.vary)
                    self.assertEqual(response.cache_control.max_age, 86400)
                    self.assertFalse(response.cache_control.immutable)
            for version in (lake_assets.BROWSER_VERSION, "old"):
                with self.client.get(f"/editor/lake-assets/lake.js?v={version}") as response:
                    self.assertEqual(response.cache_control.immutable, version == lake_assets.BROWSER_VERSION)
                    self.assertEqual(response.cache_control.max_age, 86400)
            with self.client.get("/editor/lake-assets/lake.js", headers={"Accept-Encoding": "gzip"}) as response:
                self.assertEqual(response.headers["Content-Encoding"], "gzip")
                self.assertIn("Accept-Encoding", response.vary)
                self.assertEqual(gzip.decompress(response.get_data()), b"window.Doc = {};")
            self.assertEqual(self.client.get("/editor/lake-assets/unknown.js").status_code, 404)
        self.assertEqual(sources, list(lake_assets.ASSETS["lake.js"]))

    def test_editor_stylesheets_strip_source_maps_from_old_cache_and_new_downloads(self):
        css = b".editor{color:red}\n"
        mapped_css = css + b"/*# sourceMappingURL=editor.css.map */\n"
        legacy = jobs.DATA / "lake-assets-v1"
        legacy.mkdir()
        (legacy / "antd.css").write_bytes(mapped_css)
        (legacy / "antd.css.gz").write_bytes(gzip.compress(mapped_css))
        upstream = io.BytesIO(gzip.compress(mapped_css))
        upstream.headers = Message()
        upstream.headers["Content-Type"] = "text/css"
        upstream.headers["Content-Encoding"] = "gzip"
        upstream.headers["Content-Length"] = str(upstream.getbuffer().nbytes)

        with patch.object(lake_assets, "build_opener") as opener:
            opener.return_value.open.return_value = upstream
            for name in ("antd.css", "lake.css"):
                with self.subTest(name=name):
                    url = f"/editor/lake-assets/{name}?v=2"
                    with self.client.get(url, headers={"Accept-Encoding": "gzip"}) as response:
                        self.assertEqual(response.status_code, 200)
                        self.assertEqual(response.headers["Content-Encoding"], "gzip")
                        self.assertEqual(gzip.decompress(response.get_data()), css)
                    with self.client.get(url) as response:
                        self.assertEqual(response.get_data(), css)
            opener.return_value.open.assert_called_once()

    def test_editor_warmup_populates_cache_before_opening(self):
        started, unblock, finished = Event(), Event(), Event()
        original = lake_assets.compressed

        def fake_download(_url, target):
            started.set()
            if unblock.wait(2):
                target.write_bytes(b"window.Doc = {};")

        def tracked_compression(name):
            try:
                return original(name)
            finally:
                finished.set()

        with (patch.object(lake_assets, "ASSETS", {"lake.js": lake_assets.ASSETS["lake.js"]}),
              patch.object(lake_assets, "download", side_effect=fake_download) as downloader,
              patch.object(lake_assets, "compressed", side_effect=tracked_compression)):
            try:
                with self.client.get("/") as page:
                    self.assertEqual(page.status_code, 200)
                self.assertTrue(started.wait(2))
                lake_assets.warm()
            finally:
                unblock.set()
                self.assertTrue(finished.wait(3))
            with self.client.get("/editor/lake-assets/lake.js", headers={"Accept-Encoding": "gzip"}) as asset:
                self.assertEqual(gzip.decompress(asset.get_data()), b"window.Doc = {};")
            downloader.assert_called_once()
