import io
import json
import unittest
from email.message import Message
from unittest.mock import patch
from urllib.error import HTTPError

import asr


class TextProviderTest(unittest.TestCase):
    def test_text_uses_configured_endpoint_and_key(self):
        url = "https://example.cn/compatible-mode/v1/chat/completions"
        result = {"choices": [{"message": {"content": "Translated"}}]}
        with patch.dict("os.environ", {
            "TOKEN_PLAN_API_KEY": "sk-sp-audio-only", "TEXT_API_KEY": "sk-text-only", "TEXT_API_URL": url,
            "TEXT_MODEL": "qwen3.6-plus",
        }), patch.object(asr, "urlopen", return_value=io.BytesIO(json.dumps(result).encode())) as request:
            self.assertEqual(asr.edit_text("翻译为英语", "测试"), "Translated")
        sent = request.call_args.args[0]
        self.assertEqual(sent.full_url, url)
        self.assertEqual(sent.get_header("Authorization"), "Bearer sk-text-only")
        self.assertEqual(json.loads(sent.data)["model"], "qwen3.6-plus")

    def test_text_key_validation_does_not_send_requests(self):
        with patch.dict("os.environ", {"TOKEN_PLAN_API_KEY": "sk-sp-audio-only", "TEXT_API_URL": ""}),                 patch.object(asr, "urlopen") as request:
            for key in ("", "sk-sp-old-text-key"):
                with self.subTest(key=key), patch.dict("os.environ", {"TEXT_API_KEY": key}):
                    with self.assertRaisesRegex(asr.ServiceError, "TEXT_API_KEY"):
                        asr.edit_text("test", "test")
            request.assert_not_called()

    def test_forbidden_response_keeps_code_and_request_id_only(self):
        headers = Message()
        headers["X-Request-Id"] = "req-123"
        response = json.dumps({"error": {"code": "AccessDenied.Unpurchased",
                               "message": "credential sk-text-only and transcript"}}).encode()
        error = HTTPError(asr.TEXT_URL, 403, "Forbidden", headers, io.BytesIO(response))
        with patch.dict("os.environ", {"TEXT_API_KEY": "sk-text-only", "TEXT_API_URL": ""}),                 patch.object(asr, "urlopen", side_effect=error) as request:
            with self.assertRaises(asr.ServiceError) as failure:
                asr.edit_text("test", "transcript")
        detail = str(failure.exception)
        self.assertIn("HTTP 403", detail)
        self.assertIn("AccessDenied.Unpurchased", detail)
        self.assertIn("req-123", detail)
        self.assertNotIn("sk-text-only", detail)
        self.assertNotIn("transcript", detail)
        request.assert_called_once()
