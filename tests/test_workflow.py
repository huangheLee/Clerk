import base64
from concurrent.futures import ThreadPoolExecutor
import io
import os
import shutil
import subprocess
import tempfile
import time
import unittest
import urllib.parse
from pathlib import Path
from unittest.mock import patch

# Initialize Flask against a temporary data directory, never the live queue.
with tempfile.TemporaryDirectory() as initial_dir:
    with patch.dict("os.environ", {"DATA_DIR": initial_dir, "APP_PASSWORD": ""}):
        import app
        import asr
        import documents
        import jobs
        import media
        import tenancy
        import worker


@unittest.skipUnless(shutil.which("ffmpeg"), "ffmpeg is required")
class WorkflowTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        os.environ["UPLOAD_SIGN_KEY"] = "test-sign-key"
        cls.media_directory = tempfile.TemporaryDirectory()
        root = Path(cls.media_directory.name)
        cls.wav = root / "audio.wav"
        cls.video = root / "video.mp4"
        subprocess.run([
            "ffmpeg", "-loglevel", "error", "-f", "lavfi", "-i", "sine=frequency=733:duration=2.2",
            str(cls.wav),
        ], check=True)
        subprocess.run([
            "ffmpeg", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=green:s=48x48:d=2.2",
            "-i", str(cls.wav), "-c:v", "mpeg4", "-c:a", "aac", str(cls.video),
        ], check=True)

    @classmethod
    def tearDownClass(cls):
        os.environ.pop("UPLOAD_SIGN_KEY", None)
        cls.media_directory.cleanup()

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        data = patch.object(jobs, "DATA", Path(temp.name))
        data.start()
        self.addCleanup(data.stop)
        env = patch.dict("os.environ", {
            "TOKEN_PLAN_API_KEY": "placeholder", "TEXT_API_KEY": "text-test", "TEXT_API_URL": "", "APP_PASSWORD": "",
        })
        env.start()
        self.addCleanup(env.stop)
        tenancy.bootstrap()
        tenancy.initialize_all()
        self.client = app.app.test_client()
        self.headers = {"X-ASR-Request": "1"}

    def prepare(self, data):
        response = self.client.post("/api/jobs", json=data, headers=self.headers)
        self.assertEqual(response.status_code, 201, response.get_data(as_text=True))
        return "/api/jobs/" + response.json["id"]

    def put(self, url, offset, payload):
        return self.client.put(url, data=payload, headers={**self.headers, "Upload-Offset": str(offset)})

    def test_direct_upload_ticket_allows_only_draft_chunks(self):
        with patch.dict(os.environ, {"APP_PASSWORD": "upload-test-password"}):
            auth = "Basic " + base64.b64encode(b"asr:upload-test-password").decode()
            response = self.client.post("/api/jobs", json={
                "items": [{"kind": "file", "name": "recording.wav", "size": 4}],
                "groups": [{"indices": [0], "name": "recording"}],
                "mode": "raw", "language": "",
            }, headers={**self.headers, "Authorization": auth})
            self.assertEqual(response.status_code, 201, response.get_data(as_text=True))
            url = "/api/jobs/" + response.json["id"] + "/files/0"
            self.assertTrue(response.json["upload_token"])
            preflight = self.client.options(url, headers={"Origin": "https://admin.zijing.org.cn"})
            self.assertEqual(preflight.status_code, 204)
            self.assertEqual(preflight.headers["Access-Control-Allow-Origin"], "https://admin.zijing.org.cn")
            denied = self.client.put(url, data=b"test", headers={**self.headers, "Upload-Offset": "0"})
            self.assertEqual(denied.status_code, 401)
            accepted = self.client.put(url, data=b"test", headers={
                **self.headers, "Upload-Offset": "0", "X-Upload-Token": response.json["upload_token"],
                "Origin": "https://admin.zijing.org.cn",
            })
            self.assertEqual(accepted.status_code, 200, accepted.get_data(as_text=True))
            self.assertEqual(accepted.json["offset"], 4)
            self.assertEqual(accepted.headers["Access-Control-Allow-Origin"], "https://admin.zijing.org.cn")
            visible = self.client.get("/api/jobs/" + response.json["id"], headers={"Authorization": auth})
            self.assertNotIn("upload_token", visible.json)

    def test_direct_read_ticket_allows_media_but_not_other_api(self):
        with patch.dict(os.environ, {"APP_PASSWORD": "read-test-password", "UPLOAD_DIRECT_ORIGIN": "https://82.157.5.60"}):
            auth = "Basic " + base64.b64encode(b"asr:read-test-password").decode()
            created = self.client.post("/api/jobs", json={
                "items": [{"kind": "file", "name": "recording.wav", "size": 4}],
                "groups": [{"indices": [0], "name": "recording"}],
            }, headers={**self.headers, "Authorization": auth})
            self.assertEqual(created.status_code, 201)
            path = f"/api/jobs/{created.json['id']}/files/0"
            uploaded = self.client.put(path, data=b"test", headers={
                **self.headers, "Upload-Offset": "0", "X-Upload-Token": created.json["upload_token"],
            })
            self.assertEqual(uploaded.status_code, 200)
            config = self.client.get("/api/config", headers={"Authorization": auth}).json
            self.assertEqual(config["direct_origin"], "https://82.157.5.60")
            ticket = config["direct_read_ticket"]
            self.assertEqual(self.client.get(path + "?preview=1").status_code, 401)
            preview = self.client.get(path + "?preview=1&ticket=" + ticket, headers={
                "Origin": "https://admin.zijing.org.cn", "Range": "bytes=1-2"}, base_url="https://82.157.5.60")
            self.assertEqual(preview.status_code, 206)
            self.assertEqual(preview.data, b"es")
            self.assertEqual(preview.headers["Access-Control-Allow-Origin"], "https://admin.zijing.org.cn")
            self.assertEqual(self.client.get(path + "?ticket=bad").status_code, 401)
            self.assertEqual(self.client.get("/api/config?ticket=" + ticket).status_code, 401)

            link = app.issue_source_share(created.json["id"], 0)
            with self.client.get(link) as response:
                self.assertEqual(response.data, b"test")
            self.assertEqual(self.client.get(link.replace("/files/0", "/files/1")).status_code, 404)
            self.assertEqual(self.client.get(link + "x").status_code, 404)
            app.source_grant(link.split("=")[1]).unlink()
            self.assertEqual(self.client.get(link).status_code, 404)

    def test_partial_merge_with_video_chunking_translation_and_download(self):
        audio, video = self.wav.read_bytes(), self.video.read_bytes()
        url = self.prepare({
            "items": [
                {"kind": "file", "name": "开场.wav", "size": len(audio)},
                {"kind": "link", "url": "https://example.com/访谈.mp4"},
                {"kind": "file", "name": "附件.mp4", "size": len(video)},
            ],
            "groups": [{"indices": [1, 0], "name": "合并稿.txt"}],
            "mode": "script", "language": "en",
        })
        self.assertEqual(self.client.post(url + "/start", headers=self.headers).status_code, 409)
        self.assertEqual(self.put(url + "/files/0", 0, audio[:150]).json["offset"], 150)
        mismatch = self.put(url + "/files/0", 0, audio[:150])
        self.assertEqual((mismatch.status_code, mismatch.json["offset"]), (200, 150))
        self.assertEqual(self.put(url + "/files/0", 150, audio[150:]).json["offset"], len(audio))
        self.assertEqual(self.put(url + "/files/2", 0, video).json["offset"], len(video))
        self.assertEqual(self.client.post(url + "/start", headers=self.headers).status_code, 202)

        requests = []

        def provider(endpoint, payload, key=None):
            requests.append(payload)
            if endpoint == asr.ASR_URL:
                audio_data = payload["input"]["messages"][0]["content"][0]["input_audio"]["data"]
                self.assertTrue(audio_data.startswith("data:audio/mpeg;base64,"))
                self.assertGreater(len(base64.b64decode(audio_data.split(",", 1)[1])), 0)
                return {"output": {"text": "转录内容"}}
            transcript = payload["messages"][1]["content"]
            return {"choices": [{"message": {"content": transcript}, "finish_reason": "stop"}]}

        def download(_url, path, limit):
            self.assertGreaterEqual(limit, len(video))
            path.write_bytes(video)

        with patch.object(media, "SEGMENT_SECONDS", 1), patch.object(media, "download", download), \
                patch.object(asr, "call", provider), patch.object(worker, "RECOGNIZE_INTERVAL", 0):
            worker.process(jobs.claim())
        result = self.client.get(url).json
        self.assertEqual(result["state"], "done")
        doc_id = f"{result['id']}-0"
        self.assertIn(doc_id, {doc["id"] for doc in documents.list_documents()})
        queued = self.client.get(f"/api/documents/{doc_id}/versions")
        self.assertEqual(queued.json["state"], "queued")
        self.assertGreater(result["items"][0]["parts"], 1)
        self.assertNotIn("url", result["items"][1])
        self.assertEqual([group["name"] for group in result["groups"]], ["合并稿.txt", "附件.txt"])
        outputs = sum("input" in payload for payload in requests)
        self.assertEqual(outputs, sum(item["parts"] for item in result["items"]))
        self.assertEqual(sum("messages" in payload for payload in requests), 4)
        with self.client.get(url + "/outputs/0") as reply:
            self.assertEqual(reply.status_code, 200)
            content = reply.get_data(as_text=True)
            self.assertLess(content.index("开场"), content.index("访谈"))
            self.assertIn("译文（英语）", content)
            self.assertIn("filename*=UTF-8''", reply.headers["Content-Disposition"])
            reply.close()
        with self.client.get(url + "/outputs/0?preview=1") as reply:
            self.assertEqual(reply.status_code, 200)
            self.assertIn("inline", reply.headers["Content-Disposition"])
            self.assertEqual(reply.get_data(as_text=True), content)
        with self.client.get(url + "/files/0") as reply:
            self.assertEqual(reply.status_code, 200)
            self.assertEqual(reply.get_data(), audio)
            self.assertIn("attachment", reply.headers["Content-Disposition"])
        history = self.client.get(f"/api/jobs/history?id={result['id']}").json["jobs"]
        self.assertEqual(len(history), 1)
        self.assertTrue(history[0]["items"][0]["downloadable"])
        self.assertNotIn("url", history[0]["items"][1])

    def test_file_upload_accepts_parallel_out_of_order_chunks(self):
        payload = bytes(range(256)) * 8
        url = self.prepare({"items": [{"kind": "file", "name": "parallel.mov", "size": len(payload)}]})
        chunk = len(payload) // 4

        def put(offset):
            with app.app.test_client() as client:
                response = client.put(url + "/files/0", data=payload[offset:offset + chunk],
                                      headers={**self.headers, "Upload-Offset": str(offset)})
                self.assertEqual(response.status_code, 200, response.get_data(as_text=True))
                return response.json["offset"]

        self.assertEqual(put(chunk * 3), len(payload))
        partial = self.client.get(url, headers=self.headers).json["items"][0]
        self.assertEqual(partial["uploaded"], chunk)
        self.assertFalse(partial["downloadable"])
        self.assertEqual(self.client.post(url + "/start", headers=self.headers).status_code, 409)
        with ThreadPoolExecutor(max_workers=4) as pool:
            list(pool.map(put, (chunk, 0, chunk * 2)))
        job_id = url.rsplit("/", 1)[-1]
        self.assertEqual(jobs.source_path(job_id, 0).read_bytes(), payload)
        self.assertEqual(self.client.get(url, headers=self.headers).json["items"][0]["uploaded"], len(payload))

    def test_slow_chunk_still_writes_when_sparse_file_already_reaches_size(self):
        # 回归：分片快照在读 body 前加载（可能尚无区间），乱序分片先把稀疏文件撑到
        # 申报大小；慢分片若凭文件大小兜底误判“已传完”会跳过写入，留下永久空洞，
        # 客户端全收到 200 但 /start 一直 409。此处让 offset 0 的 body 读取发生在
        # 其余分片（含末片）落盘之后，复现该时序。
        import flask
        chunk = 512
        payload = bytes(range(256)) * 25 + bytes(44)  # 12 整片 + 300 字节末片
        size = 12 * chunk + 300
        self.assertEqual(len(payload), size)
        url = self.prepare({"items": [{"kind": "file", "name": "slow.m4a", "size": size}]})
        others = [i * chunk for i in range(1, 13)]
        original = flask.Request.get_data
        triggered = []

        def slow_get_data(request, *args, **kwargs):
            if request.headers.get("Upload-Offset") == "0" and not triggered:
                triggered.append(True)
                for offset in others:
                    with app.app.test_client() as client:
                        response = client.put(url + "/files/0", data=payload[offset:offset + chunk],
                                              headers={**self.headers, "Upload-Offset": str(offset)})
                        self.assertEqual(response.status_code, 200, response.get_data(as_text=True))
            return original(request, *args, **kwargs)

        with patch.object(flask.Request, "get_data", slow_get_data):
            response = self.client.put(url + "/files/0", data=payload[:chunk],
                                       headers={**self.headers, "Upload-Offset": "0"})
        self.assertEqual(response.status_code, 200, response.get_data(as_text=True))
        self.assertTrue(triggered)
        job_id = url.rsplit("/", 1)[-1]
        self.assertEqual(jobs.source_path(job_id, 0).read_bytes(), payload)
        self.assertEqual(self.client.get(url, headers=self.headers).json["items"][0]["uploaded"], size)
        self.assertEqual(self.client.post(url + "/start", headers=self.headers).status_code, 202)

    def test_create_job_from_existing_media_copies_source_and_starts(self):
        payload = self.wav.read_bytes()
        url = self.prepare({"items": [{"kind": "file", "name": "源.wav", "size": len(payload)}]})
        job_id = url.rsplit("/", 1)[-1]
        self.assertEqual(self.put(url + "/files/0", 0, payload).status_code, 200)
        response = self.client.post("/api/jobs/from-media",
                                    json={"sources": [{"job_id": job_id, "index": 0}]}, headers=self.headers)
        self.assertEqual(response.status_code, 201, response.get_data(as_text=True))
        new_id = response.json["id"]
        self.assertNotEqual(new_id, job_id)
        self.assertEqual(jobs.source_path(new_id, 0).read_bytes(), payload)
        self.assertEqual(response.json["items"][0]["uploaded"], len(payload))
        self.assertEqual(self.client.post(f"/api/jobs/{new_id}/start", headers=self.headers).status_code, 202)

    def test_create_job_from_media_rejects_incomplete_or_invalid_sources(self):
        payload = self.wav.read_bytes()
        url = self.prepare({"items": [{"kind": "file", "name": "源.wav", "size": len(payload)}]})
        job_id = url.rsplit("/", 1)[-1]
        # 源文件未上传完成。
        self.assertEqual(self.client.post("/api/jobs/from-media",
            json={"sources": [{"job_id": job_id, "index": 0}]}, headers=self.headers).status_code, 409)
        # 越界索引与空选择。
        self.assertEqual(self.client.post("/api/jobs/from-media",
            json={"sources": [{"job_id": job_id, "index": 5}]}, headers=self.headers).status_code, 400)
        self.assertEqual(self.client.post("/api/jobs/from-media",
            json={"sources": []}, headers=self.headers).status_code, 400)

    def test_rename_job_file_and_output(self):
        payload = self.wav.read_bytes()
        url = self.prepare({"items": [{"kind": "file", "name": "源.wav", "size": len(payload)}]})
        job_id = url.rsplit("/", 1)[-1]
        self.assertEqual(self.put(url + "/files/0", 0, payload).status_code, 200)
        rename = f"/api/jobs/{job_id}/rename"
        # 媒体重命名保留原扩展名。
        response = self.client.put(rename, json={"kind": "file", "index": 0, "name": "新名字"}, headers=self.headers)
        self.assertEqual(response.status_code, 200, response.get_data(as_text=True))
        self.assertEqual(response.json["name"], "新名字.wav")
        self.assertEqual(jobs.get(job_id)["items"][0]["name"], "新名字.wav")
        # 转录文本重命名补 .txt 后缀。
        response = self.client.put(rename, json={"kind": "output", "index": 0, "name": "新文本"}, headers=self.headers)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json["name"], "新文本.txt")
        # 非法参数。
        self.assertEqual(self.client.put(rename, json={"kind": "file", "index": 0, "name": "  "}, headers=self.headers).status_code, 400)
        self.assertEqual(self.client.put(rename, json={"kind": "file", "index": 9, "name": "x"}, headers=self.headers).status_code, 400)
        # 处理中禁止重命名。
        self.assertEqual(self.client.post(url + "/start", headers=self.headers).status_code, 202)
        self.assertEqual(self.client.put(rename, json={"kind": "file", "index": 0, "name": "x"}, headers=self.headers).status_code, 409)

    def test_ten_sources_five_combined_and_duplicate_names(self):
        items = [{"kind": "file", "name": "会议.wav", "size": 100} for _ in range(10)]
        _, groups, options = app.build_plan({
            "items": items, "groups": [{"indices": list(range(5))}], "mode": "notes",
        })
        self.assertEqual(groups[0]["indices"], list(range(5)))
        self.assertEqual([group["indices"] for group in groups[1:]], [[i] for i in range(5, 10)])
        self.assertEqual(groups[-1]["name"], "会议 (6).txt")
        self.assertEqual(options["mode"], "notes")

    def test_partial_failure_preserves_ready_outputs_and_retries(self):
        payload = self.wav.read_bytes()
        url = self.prepare({
            "items": [{"kind": "file", "name": f"{i}.wav", "size": len(payload)} for i in range(2)],
        })
        for index in range(2):
            self.put(url + f"/files/{index}", 0, payload)
        self.client.post(url + "/start", headers=self.headers)
        job = jobs.claim()
        jobs.recover()
        job = jobs.claim()
        with patch.object(asr, "recognize_file", side_effect=["成功", asr.ServiceError("暂时无法识别")]), \
                patch.object(worker, "RECOGNIZE_INTERVAL", 0):
            worker.process(job)
        self.assertEqual(self.client.get(url).json["state"], "partial")
        self.assertEqual(self.client.post(url + "/retry", headers=self.headers).status_code, 202)
        with patch.object(asr, "recognize_file", return_value="重试完成") as recognition, \
                patch.object(worker, "RECOGNIZE_INTERVAL", 0):
            worker.process(jobs.claim())
        recognition.assert_called_once()
        self.assertEqual(self.client.get(url).json["state"], "done")

    def test_split_and_merge_audio_tracks(self):
        wav = self.wav.read_bytes()
        video = self.video.read_bytes()
        root = self.prepare({
            "items": [
                {"kind": "file", "name": "音频.wav", "size": len(wav), "end": 1},
                {"kind": "file", "name": "音频.wav", "size": len(wav), "copy_of": 0, "start": 1},
                {"kind": "file", "name": "讲解.mp4", "size": len(video), "end": 1},
            ],
            "groups": [{"indices": [1, 2], "name": "合并", "merge_media": True}],
        })
        self.assertEqual(self.put(root + "/files/0", 0, wav).status_code, 200)
        self.assertEqual(self.put(root + "/files/1", 0, wav).status_code, 409)
        self.assertEqual(self.put(root + "/files/2", 0, video).status_code, 200)
        self.assertEqual(self.client.post(root + "/start", headers=self.headers).status_code, 202)
        with patch.object(media, "SEGMENT_SECONDS", 240), patch.object(asr, "recognize_file", return_value="识别") as recognize, \
                patch.object(worker, "RECOGNIZE_INTERVAL", 0):
            worker.process(jobs.claim())
        self.assertEqual(self.client.get(root).json["state"], "done")
        self.assertEqual(recognize.call_count, 2)
        self.assertEqual(self.client.get(root).json["groups"][1]["name"], "合并.txt")

    def test_parallel_recognition_keeps_slice_order_and_reuses_checkpoints(self):
        payload = self.wav.read_bytes()
        url = self.prepare({"items": [{"kind": "file", "name": "a.wav", "size": len(payload)}]})
        self.put(url + "/files/0", 0, payload)
        self.client.post(url + "/start", headers=self.headers)
        job = jobs.claim()
        cache = jobs.directory(job["id"]) / "segments-test"
        with tempfile.TemporaryDirectory() as temporary:
            parts = [Path(temporary) / f"{index:08d}.mp3" for index in range(3)]
            for part in parts:
                part.write_bytes(b"audio")
            finished = []

            def recognize(path):
                index = int(path.stem)
                if index == 0:
                    time.sleep(0.3)
                finished.append(index)
                return f"段{index}"

            with patch.object(asr, "recognize_file", side_effect=recognize), \
                    patch.object(worker, "RECOGNIZE_INTERVAL", 0), patch.object(worker, "ASR_CONCURRENCY", 3):
                text = worker.recognize_parts(job, parts, cache, "a.wav")
            # 首段最晚完成，证明切片并行；拼接仍按切片顺序。
            self.assertEqual(finished[-1], 0)
            self.assertEqual(text, "段0\n段1\n段2")
            for part in parts:
                part.write_bytes(b"audio")
            with patch.object(asr, "recognize_file", side_effect=AssertionError("检查点命中不应再请求")), \
                    patch.object(worker, "RECOGNIZE_INTERVAL", 0):
                self.assertEqual(worker.recognize_parts(job, parts, cache, "a.wav"), text)

    def test_merge_document_combines_finished_outputs_once(self):
        payload = self.wav.read_bytes()
        url = self.prepare({
            "items": [{"kind": "file", "name": f"{name}.wav", "size": len(payload)} for name in ("甲", "乙")],
            "groups": [{"indices": [0], "name": "甲.txt", "merge_media": False},
                       {"indices": [1], "name": "乙.txt", "merge_media": False}],
        })
        job_id = url.rsplit("/", 1)[-1]
        for index in range(2):
            self.put(url + f"/files/{index}", 0, payload)
        self.client.post(url + "/start", headers=self.headers)
        # 未全部完成时拒绝合并。
        self.assertEqual(self.client.post(url + "/merge-document", headers=self.headers).status_code, 409)
        root = jobs.directory(job_id)
        with jobs.transaction() as db:
            job = jobs.load(job_id, db)
            for item in job["items"]:
                item.update(state="done", part=1, parts=1)
            for index, group in enumerate(job["groups"]):
                group.update(state="done", downloadable=True)
                (root / f"output-{index}.txt").write_text(f"正文{index}\n", encoding="utf-8")
            job.update(state="done", message="转录完成")
            jobs.save(job, db)
        merged = self.client.post(url + "/merge-document", headers=self.headers)
        self.assertEqual(merged.status_code, 200, merged.get_data(as_text=True))
        doc_id = merged.json["id"]
        # 新建文档的 ID 记录在任务里，供跳转使用。
        self.assertEqual(self.client.get(url).json["merged_doc"], doc_id)
        with jobs.transaction() as db:
            self.assertEqual(jobs.load(job_id, db)["merged_doc"], doc_id)
        doc = documents.get(doc_id)
        self.assertIn("## 甲", doc["body"])
        self.assertIn("正文0", doc["body"])
        self.assertIn("正文1", doc["body"])
        # 重复点击复用同一篇合并文档。
        again = self.client.post(url + "/merge-document", headers=self.headers)
        self.assertEqual(again.json["id"], doc_id)
        self.assertEqual(self.client.get(url).json["merged_doc"], doc_id)
        # 调整顺序后重建正文，非法顺序被拒绝。
        reordered = self.client.post(url + "/merge-document", headers=self.headers,
                                     json={"order": [1, 0]})
        self.assertEqual(reordered.status_code, 200, reordered.get_data(as_text=True))
        self.assertEqual(reordered.json["order"], [1, 0])
        body = documents.get(doc_id)["body"]
        self.assertLess(body.index("## 乙"), body.index("## 甲"))
        self.assertEqual(self.client.get(url).json["merge_order"], [1, 0])
        bad = self.client.post(url + "/merge-document", headers=self.headers, json={"order": [0, 0]})
        self.assertEqual(bad.status_code, 400)

    def test_history_lists_server_jobs_without_local_ids(self):
        # 移动端没有本地历史：不带 id 请求也能列出服务端最近任务。
        created = self.client.post("/api/jobs", json={
            "items": [{"kind": "file", "name": "recording.wav", "size": 4}],
            "groups": [{"indices": [0], "name": "recording"}],
        }, headers=self.headers)
        self.assertEqual(created.status_code, 201, created.get_data(as_text=True))
        listed = self.client.get("/api/jobs/history", headers=self.headers)
        self.assertEqual(listed.status_code, 200)
        self.assertIn(created.json["id"], [job["id"] for job in listed.json["jobs"]])

    def test_profile_password_change_reissues_session(self):
        # 密码存于账号表：先设定所有者密码，验证改密后会话重签、旧密码失效。
        owner = tenancy.get_user_by_name("asr")
        with tenancy.global_transaction() as db:
            db.execute("UPDATE users SET password_hash = ? WHERE id = ?",
                       (tenancy.hash_password("old-pass-123"), owner["id"]))
        with patch.dict(os.environ, {"APP_PASSWORD": "env-not-used-xyz"}):
            auth = "Basic " + base64.b64encode(b"asr:old-pass-123").decode()
            headers = {**self.headers, "Authorization": auth}
            wrong = self.client.post("/api/profile/password", headers=headers,
                                     json={"current_password": "nope", "new_password": "new-pass-456"})
            self.assertEqual(wrong.status_code, 403)
            short = self.client.post("/api/profile/password", headers=headers,
                                     json={"current_password": "old-pass-123", "new_password": "123"})
            self.assertEqual(short.status_code, 400)
            ok = self.client.post("/api/profile/password", headers=headers,
                                  json={"current_password": "old-pass-123", "new_password": "new-pass-456"})
            self.assertEqual(ok.status_code, 200, ok.get_data(as_text=True))
            # 重签的会话 cookie 本机继续可用。
            self.assertEqual(self.client.get("/api/profile", headers=self.headers).status_code, 200)
            # 旧密码失效，新密码可登录。
            fresh = app.app.test_client()
            self.assertEqual(fresh.get("/api/profile", headers={**self.headers, "Authorization": auth}).status_code, 401)
            login = fresh.post("/login", data={"username": "asr", "password": "new-pass-456", "next": "/"})
            self.assertEqual(login.status_code, 303)

    def test_static_assets_revalidate_to_avoid_stale_mixed_versions(self):
        # 静态资源须每次协商校验，避免部署后浏览器缓存新旧 CSS/JS 混用。
        response = self.client.get("/static/style.css")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers["Cache-Control"], "no-cache")

    def test_mobile_scan_upload_session_feeds_job(self):
        payload = self.wav.read_bytes()
        created = self.client.post("/api/upload-sessions", headers=self.headers)
        self.assertEqual(created.status_code, 201, created.get_data(as_text=True))
        current = created.json
        token = current["token"]

        def query(payload):
            return f"t={payload['ticket']}&e={payload['exp']}&s={payload['sig']}"

        def mheaders(payload):
            return {"X-Upload-T": payload["ticket"], "X-Upload-E": str(payload["exp"]),
                    "X-Upload-S": payload["sig"]}

        # 链接无签名/伪造签名一律拒绝（防伪造）；过期签名拒绝（防重放）。
        self.assertEqual(self.client.get(f"/m/{token}").status_code, 403)
        self.assertEqual(self.client.get(f"/m/{token}?t={current['ticket']}&e={current['exp']}&s=deadbeef").status_code, 403)
        expired = dict(current, exp=1, sig="x")
        self.assertEqual(self.client.get(f"/m/{token}?{query(expired)}").status_code, 403)
        self.assertFalse(self.client.get(f"/api/upload-sessions/{token}",
                                         headers=self.headers).json["scanned"])
        with patch.dict("os.environ", {"APP_PASSWORD": "local-test-password"}):
            page = self.client.get(f"/m/{token}?{query(current)}")
            self.assertEqual(page.status_code, 200)
            self.assertIn("上传音视频".encode(), page.data)
            for asset in ("/static/mobile-upload.css", "/static/mobile-upload.js"):
                self.assertEqual(self.client.get(asset).status_code, 200)
            self.assertEqual(self.client.get("/api/upload-sessions", headers={}).status_code, 401)
        # 手机打开页面后电脑端可见「已扫码」。
        self.assertTrue(self.client.get(f"/api/upload-sessions/{token}",
                                        headers=self.headers).json["scanned"])
        # 同一二维码二次扫描（其他设备）失效；已扫码设备凭 cookie 刷新仍可续传。
        other = app.app.test_client()
        self.assertEqual(other.get(f"/m/{token}?{query(current)}").status_code, 410)
        self.assertEqual(self.client.get(f"/m/{token}?{query(current)}").status_code, 200)
        # 重新生成后旧会话作废。
        renewed = self.client.post(f"/api/upload-sessions/{token}/renew", headers=self.headers)
        self.assertEqual(renewed.status_code, 201, renewed.get_data(as_text=True))
        self.assertEqual(self.client.get(f"/api/upload-sessions/{token}",
                                         headers=self.headers).status_code, 404)
        self.assertEqual(other.get(f"/m/{token}?{query(current)}").status_code, 410)
        current = renewed.json
        token = current["token"]
        self.assertEqual(other.get(f"/m/{token}?{query(current)}").status_code, 200)
        qr_url = urllib.parse.quote(f"http://localhost/m/{token}?{query(current)}", safe="")
        qr = self.client.get(f"/api/upload-sessions/{token}/qr.svg?url={qr_url}",
                             headers=self.headers)
        self.assertEqual(qr.status_code, 200)
        self.assertEqual(qr.mimetype, "image/svg+xml")
        self.assertEqual(qr.headers["Cache-Control"], "no-store")
        # 二维码仅限本站本会话的签名地址，防止被用作任意链接生成器。
        for bad in (f"http://evil.example/m/{token}?{query(current)}",
                    f"http://localhost/m/{'0' * 32}?{query(current)}",
                    f"http://localhost/other/{token}?{query(current)}",
                    f"http://localhost/m/{token}"):
            self.assertEqual(self.client.get(
                f"/api/upload-sessions/{token}/qr.svg?url={urllib.parse.quote(bad, safe='')}",
                headers=self.headers).status_code, 400)
        # 配置直连源后，二维码与照片解码可指向直连源（IP）；其他主机仍拒绝。
        with patch.dict("os.environ", {"UPLOAD_DIRECT_ORIGIN": "https://203.0.113.7"}):
            direct = urllib.parse.quote(f"https://203.0.113.7/m/{token}?{query(current)}", safe="")
            self.assertEqual(self.client.get(
                f"/api/upload-sessions/{token}/qr.svg?url={direct}",
                headers=self.headers).status_code, 200)
            foreign = urllib.parse.quote(f"https://evil.example/m/{token}?{query(current)}", safe="")
            self.assertEqual(self.client.get(
                f"/api/upload-sessions/{token}/qr.svg?url={foreign}",
                headers=self.headers).status_code, 400)
            import segno
            direct_qr = io.BytesIO()
            segno.make(f"https://203.0.113.7/m/{token}?{query(current)}", error="m").save(
                direct_qr, kind="png", scale=4)
            direct_photo = self.client.post(f"/m/{token}/scan-photo", headers=mheaders(current),
                                            data={"file": (io.BytesIO(direct_qr.getvalue()), "qr.png")},
                                            content_type="multipart/form-data")
            self.assertEqual(direct_photo.status_code, 200, direct_photo.get_data(as_text=True))
            self.assertEqual(direct_photo.json["url"], f"https://203.0.113.7/m/{token}?{query(current)}")
        # 手机接口无签名拒绝。
        self.assertEqual(self.client.get(f"/m/{token}/status").status_code, 403)
        # 系统相机拍摄二维码照片 → 服务端 zbar 解码跳转链接。
        import segno
        buffer = io.BytesIO()
        segno.make(f"http://localhost/m/{token}?{query(current)}", error="m").save(buffer, kind="png", scale=4)
        photo = self.client.post(f"/m/{token}/scan-photo", headers=mheaders(current),
                                 data={"file": (io.BytesIO(buffer.getvalue()), "qr.png")},
                                 content_type="multipart/form-data")
        self.assertEqual(photo.status_code, 200, photo.get_data(as_text=True))
        self.assertEqual(photo.json["url"], f"http://localhost/m/{token}?{query(current)}")
        bad_photo = self.client.post(f"/m/{token}/scan-photo", headers=mheaders(current),
                                     data={"file": (io.BytesIO(payload), "not-qr.png")},
                                     content_type="multipart/form-data")
        self.assertEqual(bad_photo.status_code, 400)
        # 模糊/缩小的翻拍照片经放大+对比+锐化变体仍可解码。
        from PIL import Image, ImageFilter
        with Image.open(io.BytesIO(buffer.getvalue())) as qr_image:
            degraded = qr_image.convert("L").resize(
                (qr_image.width // 2, qr_image.height // 2), Image.LANCZOS)
            degraded = degraded.filter(ImageFilter.GaussianBlur(0.8))
            out = io.BytesIO()
            degraded.save(out, format="PNG")
        blurred = self.client.post(f"/m/{token}/scan-photo", headers=mheaders(current),
                                   data={"file": (io.BytesIO(out.getvalue()), "blur.png")},
                                   content_type="multipart/form-data")
        self.assertEqual(blurred.status_code, 200, blurred.get_data(as_text=True))
        # 手机大图（4000x3000）限尺寸解码应秒级返回，而非分钟级“一直识别中”。
        with Image.open(io.BytesIO(buffer.getvalue())) as qr_image:
            photo = Image.new("L", (4000, 3000), 200)
            qr_big = qr_image.convert("L").resize((1200, 1200), Image.LANCZOS)
            photo.paste(qr_big, (1400, 900))
            photo = photo.filter(ImageFilter.GaussianBlur(0.6))
            big_out = io.BytesIO()
            photo.save(big_out, format="JPEG", quality=80)
        started = time.time()
        big = self.client.post(f"/m/{token}/scan-photo", headers=mheaders(current),
                               data={"file": (io.BytesIO(big_out.getvalue()), "big.jpg")},
                               content_type="multipart/form-data")
        self.assertEqual(big.status_code, 200, big.get_data(as_text=True))
        self.assertLess(time.time() - started, 15)
        heic = self.client.post(f"/m/{token}/scan-photo", headers=mheaders(current),
                                data={"file": (io.BytesIO(b"\x00\x00\x00\x18ftypheic" + b"\x00" * 64), "x.heic")},
                                content_type="multipart/form-data")
        self.assertEqual(heic.status_code, 400)
        item = self.client.post(f"/m/{token}/items", headers=mheaders(current),
                                json={"name": "手机录音.m4a", "size": len(payload)})
        self.assertEqual(item.status_code, 200, item.get_data(as_text=True))
        index = item.json["index"]
        cover = self.client.post(f"/m/{token}/cover", headers=mheaders(current),
                                 json={"index": index, "data": "data:image/jpeg;base64,/9j/4AAQ"})
        self.assertEqual(cover.status_code, 200, cover.get_data(as_text=True))
        half = len(payload) // 2
        # 区间分片支持乱序/并行：先传后半段再传前半段。
        second = self.client.put(f"/m/{token}/files/{index}", data=payload[half:],
                                 headers={"Upload-Offset": str(half), **mheaders(current)})
        self.assertEqual(second.status_code, 200, second.get_data(as_text=True))
        self.assertEqual(second.json["received"], len(payload) - half)
        mobile_status = self.client.get(f"/m/{token}/status", headers=mheaders(current)).json
        self.assertEqual(mobile_status["items"][0]["received"], len(payload) - half)
        self.assertEqual(mobile_status["items"][0]["ranges"], [[half, len(payload)]])
        first = self.client.put(f"/m/{token}/files/{index}", data=payload[:half],
                                headers={"Upload-Offset": "0", **mheaders(current)})
        self.assertEqual(first.status_code, 200, first.get_data(as_text=True))
        self.assertEqual(first.json["received"], len(payload))
        # 幂等重传不重复计数。
        again = self.client.put(f"/m/{token}/files/{index}", data=payload[:half],
                                headers={"Upload-Offset": "0", **mheaders(current)})
        self.assertEqual(again.json["received"], len(payload))
        status = self.client.get(f"/api/upload-sessions/{token}", headers=self.headers).json
        self.assertTrue(status["items"][0]["done"])
        self.assertEqual(status["items"][0]["cover"], "data:image/jpeg;base64,/9j/4AAQ")
        # 心跳：电脑端存活时手机端可继续；关闭/刷新心跳后手机端据此终止。
        beat = self.client.post(f"/api/upload-sessions/{token}/beat", headers=self.headers)
        self.assertTrue(beat.json["alive"])
        self.assertTrue(self.client.get(f"/m/{token}/status", headers=mheaders(current)).json["desktop_alive"])
        closed = self.client.post(f"/api/upload-sessions/{token}/beat", headers=self.headers,
                                  json={"closed": True})
        self.assertFalse(closed.json["alive"])
        self.assertFalse(self.client.get(f"/m/{token}/status", headers=mheaders(current)).json["desktop_alive"])
        # 未上传完成不能提交；完成后提交生成任务并拷贝源文件。
        empty = self.client.post("/api/upload-sessions", headers=self.headers).json["token"]
        # 同一网络并发会话数受限（已有 2 个，再建 3 个到上限）。
        for _ in range(3):
            self.assertEqual(self.client.post("/api/upload-sessions", headers=self.headers).status_code, 201)
        self.assertEqual(self.client.post("/api/upload-sessions", headers=self.headers).status_code, 400)
        self.assertEqual(self.client.post(f"/api/upload-sessions/{empty}/commit",
                                          headers=self.headers).status_code, 400)
        committed = self.client.post(f"/api/upload-sessions/{token}/commit", headers=self.headers)
        self.assertEqual(committed.status_code, 201, committed.get_data(as_text=True))
        job = committed.json
        self.assertEqual(job["items"][0]["name"], "手机录音.m4a")
        self.assertTrue(job["items"][0]["downloadable"])
        self.assertEqual(jobs.source_path(job["id"], 0).read_bytes(), payload)
        # 提交后会话保留 60s 供手机端丢失的末片确认/重传收尾。
        after = self.client.get(f"/api/upload-sessions/{token}", headers=self.headers).json
        self.assertTrue(after["committed"])
        late = self.client.put(f"/m/{token}/files/{index}", data=payload[:half],
                               headers={"Upload-Offset": "0", **mheaders(current)})
        self.assertEqual(late.status_code, 200)
        self.assertEqual(late.json["received"], len(payload))
        self.assertTrue(self.client.get(f"/m/{token}/status", headers=mheaders(current)).json["committed"])

    def test_editor_pasted_images_stored_and_served_locally(self):
        png = base64.b64decode(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==")
        uploaded = self.client.post("/api/editor/images", headers=self.headers,
                                    data={"file": (io.BytesIO(png), "paste.png")})
        self.assertEqual(uploaded.status_code, 201, uploaded.get_data(as_text=True))
        url = uploaded.json["url"]
        self.assertRegex(url, r"^/editor/images/[a-f0-9]{32}$")
        # 图片链接免登录可访问（沙箱编辑器帧无登录态）。
        with patch.dict("os.environ", {"APP_PASSWORD": "local-test-password"}):
            served = self.client.get(url)
            self.assertEqual(served.status_code, 200)
            self.assertEqual(served.mimetype, "image/png")
            self.assertEqual(served.data, png)
        encoded = self.client.post("/api/editor/images", headers=self.headers,
                                   json={"base64": "data:image/png;base64," + base64.b64encode(png).decode()})
        self.assertEqual(encoded.status_code, 201)
        self.assertEqual(self.client.get(encoded.json["url"]).data, png)
        with patch.object(media, "download", side_effect=lambda url, path, limit: path.write_bytes(png)) as crawl:
            crawled = self.client.post("/api/editor/images", headers=self.headers,
                                       json={"url": "https://example.com/a.png"})
            self.assertEqual(crawled.status_code, 201, crawled.get_data(as_text=True))
            crawl.assert_called_once()
            self.assertEqual(crawl.call_args.args[0], "https://example.com/a.png")
        self.assertEqual(self.client.get(crawled.json["url"]).data, png)
        rejected = self.client.post("/api/editor/images", headers=self.headers,
                                    data={"file": (io.BytesIO(b"not an image"), "x.png")})
        self.assertEqual(rejected.status_code, 400)

    def test_job_delete_keeps_documents_and_preview_mime(self):
        payload = self.wav.read_bytes()
        single = self.prepare({"items": [{"kind": "file", "name": "a.wav", "size": len(payload)}]})
        self.put(single + "/files/0", 0, payload)
        self.client.post(single + "/start", headers=self.headers)
        with patch.object(asr, "recognize_file", return_value="转录正文"):
            worker.process(jobs.claim())
        preview = self.client.get(single + "/files/0?preview=1")
        self.assertEqual(preview.status_code, 200)
        self.assertNotEqual(preview.mimetype, "application/octet-stream")
        self.assertIn("inline", preview.headers.get("Content-Disposition", ""))
        # 单来源禁止合并。
        self.assertEqual(self.client.post(single + "/merge-document",
                                          headers=self.headers).status_code, 400)
        url = self.prepare({"items": [{"kind": "file", "name": f"{n}.wav", "size": len(payload)}
                                      for n in ("a", "b")]})
        job_id = url.rsplit("/", 1)[-1]
        for index in range(2):
            self.put(url + f"/files/{index}", 0, payload)
        self.client.post(url + "/start", headers=self.headers)
        with patch.object(asr, "recognize_file", return_value="转录正文"):
            worker.process(jobs.claim())
        merged = self.client.post(url + "/merge-document", headers=self.headers)
        self.assertEqual(merged.status_code, 200, merged.get_data(as_text=True))
        doc_id = merged.json["id"]
        deleted = self.client.delete(url, headers=self.headers)
        self.assertEqual(deleted.status_code, 200, deleted.get_data(as_text=True))
        self.assertEqual(self.client.get(url).status_code, 404)
        # 已合并文档不受任务删除影响。
        self.assertIsNotNone(documents.get(doc_id))
        # 进行中的任务禁止删除。
        running = self.prepare({"items": [{"kind": "file", "name": "b.wav", "size": len(payload)}]})
        self.put(running + "/files/0", 0, payload)
        self.client.post(running + "/start", headers=self.headers)
        self.assertEqual(self.client.delete(running, headers=self.headers).status_code, 409)

    def test_auth_and_media_url_validation(self):
        with patch.dict("os.environ", {"APP_USER": "asr", "APP_PASSWORD": "local-test-password"}):
            self.assertEqual(self.client.get("/").status_code, 401)
            self.assertEqual(self.client.get("/healthz").status_code, 200)
            with patch.object(app.lake_assets, "warm"), self.client.get("/", auth=("asr", "local-test-password")) as response:
                self.assertEqual(response.status_code, 200)
                response.close()
        self.assertEqual(self.client.post("/api/jobs", json={}).status_code, 403)
        with self.assertRaises(asr.ServiceError):
            media.open_public(media.parse_url("http://127.0.0.1/media.wav"))
        with self.assertRaises(asr.ServiceError):
            media.parse_url("file:///example.wav")


if __name__ == "__main__":
    unittest.main()
