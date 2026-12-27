import io
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from test_workflow import app, jobs, tenancy, worker
import asr
import documents
import publishing
import reading_audio


class ReadingAudioTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        data = patch.object(jobs, "DATA", Path(temporary.name))
        data.start()
        self.addCleanup(data.stop)
        tenancy.bootstrap()
        tenancy.initialize_all()
        self.client = app.app.test_client()
        self.headers = {"X-ASR-Request": "1"}

    def test_html_import_extracts_readable_text_safely(self):
        body = publishing.import_body("sample.html", b"<h1>Title</h1><p>Hello <i>world</i>. Next sentence.</p><script>bad()</script>")
        self.assertIn("Hello *world*. Next sentence.", body)
        self.assertNotIn("bad()", body)

    def test_timed_words_split_at_sentence_punctuation(self):
        sentence = {"words": [
            {"text": "Hello", "begin_time": 100, "end_time": 400, "punctuation": ""},
            {"text": "world", "begin_time": 400, "end_time": 800, "punctuation": "."},
            {"text": "Next", "begin_time": 900, "end_time": 1200, "punctuation": ""},
            {"text": "line", "begin_time": 1200, "end_time": 1500, "punctuation": "."},
        ]}
        result = list(reading_audio.timed_sentences(sentence, 10, 20))
        self.assertEqual([item["text"] for item in result], ["Hello world.", "Next line."])
        self.assertEqual(result[0]["start"], 10.1)
        self.assertEqual(result[1]["end"], 11.5)

    def test_timed_asr_uses_final_sse_sentences(self):
        events = (b'data: {"output":{"sentence":{"sentence_id":1,"text":"Partial","sentence_end":false}}}\n\n'
                  b'data: {"output":{"sentence":{"sentence_id":1,"text":"Hello.","begin_time":0,"end_time":500,"sentence_end":true,"words":[]}}}\n\n'
                  b'data: {"output":{"sentence":{"sentence_id":2,"text":"World.","begin_time":500,"end_time":900,"sentence_end":true,"words":[]}}}\n\n')

        class Response(io.BytesIO):
            headers = {"Content-Type": "text/event-stream"}

        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary) / "clip.mp3"
            path.write_bytes(b"audio")
            with patch.dict("os.environ", {"TOKEN_PLAN_API_KEY": "test"}), \
                 patch.object(asr, "urlopen", return_value=Response(events)):
                result = asr.recognize_timed_file(path)
        self.assertEqual([item["text"] for item in result], ["Hello.", "World."])

    def test_edit_preserves_unique_manual_link_and_marks_ambiguous_link_stale(self):
        segments = [{"text": "First sentence."}, {"text": "Second sentence."}]
        first = reading_audio.align(segments, "First sentence. Second sentence.")
        first["manual"] = {"1": {"unit": 1, "quote": "Second sentence."}}
        updated = reading_audio.align(segments, "New opening. First sentence. Second sentence.", first)
        self.assertEqual(updated["units"][updated["links"][1]]["text"], "Second sentence.")
        stale = reading_audio.align(segments, "First sentence. Another ending.", first)
        self.assertIsNone(stale["links"][1])
        self.assertTrue(stale["manual"]["1"]["stale"])

    def test_english_narration_links_chinese_and_bilingual_sentences(self):
        segments = [{"text": "Hello world."}, {"text": "Next line."}]
        with patch.object(documents, "structured", return_value=["你好世界。", "下一句。"]):
            chinese = reading_audio.align(segments, "你好世界。下一句。")
            bilingual = reading_audio.align(segments, "你好世界。\n\n> Hello world.\n\n下一句。\n\n> Next line.")
        self.assertEqual(chinese["links"], [0, 1])
        self.assertEqual([bilingual["units"][i]["text"] for i in bilingual["links"]],
                         ["Hello world.", "Next line."])
        self.assertEqual([bilingual["units"][i]["text"] for i in bilingual["dual_links"]],
                         ["你好世界。", "下一句。"])
        bilingual["manual"]["zh:1"] = {"unit": bilingual["dual_links"][1], "quote": "下一句。"}
        with patch.object(documents, "structured", return_value=["你好世界。", "下一句。"]):
            updated = reading_audio.align(segments, "新增段落。\n\n你好世界。\n\n> Hello world.\n\n下一句。\n\n> Next line.", bilingual)
        self.assertEqual(updated["units"][updated["dual_links"][1]]["text"], "下一句。")

    def test_attach_process_manual_link_and_delete(self):
        with jobs.transaction() as db:
            doc = documents.create(db, "Reading", "Hello world. Next line.")
        job = jobs.create([{"kind": "file", "name": "voice.mp3", "size": 5, "start": 0, "end": None}],
                          [{"indices": [0], "name": "", "merge_media": False}], {"mode": "raw"})
        jobs.source_path(job["id"], 0).write_bytes(b"audio")
        url = f"/api/documents/{doc['id']}/reading-audio"
        with patch.object(app.media, "probe", return_value=(12.0, False)):
            attached = self.client.post(url, json={"job_id": job["id"], "index": 0, "version": 0}, headers=self.headers)
        self.assertEqual(attached.status_code, 201, attached.get_data(as_text=True))
        self.assertEqual(self.client.get(url + "?view=en").json["track"]["state"], "queued")
        claimed = reading_audio.claim()
        self.assertEqual(claimed[0], doc["id"])

        def make_part(arguments, error, timeout=None):
            Path(arguments[-1]).write_bytes(b"mp3")

        words = [{"text": "Hello", "begin_time": 0, "end_time": 300, "punctuation": ""},
                 {"text": "world", "begin_time": 300, "end_time": 700, "punctuation": "."},
                 {"text": "Next", "begin_time": 800, "end_time": 1100, "punctuation": ""},
                 {"text": "line", "begin_time": 1100, "end_time": 1500, "punctuation": "."}]
        with patch.object(reading_audio.media, "run_ffmpeg", side_effect=make_part), \
             patch.object(reading_audio.asr, "recognize_timed_file", return_value=[{"words": words}]), \
             patch.object(worker, "reserve_recognition"):
            reading_audio.process(*claimed)
        ready = self.client.get(url + "?view=en").json["track"]
        self.assertEqual(ready["state"], "ready")
        self.assertEqual(ready["alignment"]["links"], [0, 1])
        self.assertEqual(self.client.get(url + "/file").get_data(), b"audio")
        fixed = self.client.put(url + "/link", json={"view": "en", "segment": 1, "unit": 0}, headers=self.headers)
        self.assertEqual(fixed.status_code, 200)
        self.assertEqual(fixed.json["alignment"]["links"], [0, 0])
        removed = self.client.delete(url, json={"version": 0}, headers=self.headers)
        self.assertEqual(removed.status_code, 200)
        self.assertIsNone(self.client.get(url).json["track"])


if __name__ == "__main__":
    unittest.main()
