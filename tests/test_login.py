import os
import io
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from PIL import Image

with tempfile.TemporaryDirectory() as initial_dir:
    with patch.dict(os.environ, {"DATA_DIR": initial_dir, "APP_PASSWORD": ""}):
        import app
        import jobs
        import tenancy


class LoginTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        data = patch.object(jobs, "DATA", Path(temp.name))
        data.start()
        self.addCleanup(data.stop)
        tenancy.bootstrap()
        tenancy.initialize_all()

    def test_form_login_and_protected_api(self):
        with patch.dict(os.environ, {"APP_USER": "asr", "APP_PASSWORD": "test-secret"}):
            client = app.app.test_client()
            blocked = client.get("/")
            self.assertEqual(blocked.status_code, 401)
            self.assertIn(b"login-password", blocked.data)
            self.assertNotIn("WWW-Authenticate", blocked.headers)
            self.assertEqual(client.get("/api/config").status_code, 401)
            wrong = client.post("/login", data={"username": "asr", "password": "wrong", "next": "/activities"})
            self.assertEqual(wrong.status_code, 303)
            self.assertIn("error=1", wrong.headers["Location"])
            good = client.post("/login", data={"username": "asr", "password": "test-secret", "next": "/activities"})
            self.assertEqual(good.status_code, 303)
            self.assertEqual(good.headers["Location"], "/activities")
            self.assertIn("HttpOnly", good.headers["Set-Cookie"])
            self.assertEqual(client.get("/api/config").status_code, 200)
            self.assertEqual(client.get("/activities").status_code, 200)
            client.set_cookie("zijing_session", "bad-token")
            self.assertEqual(client.get("/api/config").status_code, 401)

    def test_profile_avatar_and_logout(self):
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {"APP_USER": "asr", "APP_PASSWORD": "test-secret"}):
            root = Path(directory)
            with patch.object(app.jobs, "DATA", root):
                tenancy.bootstrap()
                tenancy.initialize_all()
                client = app.app.test_client()
                self.assertEqual(client.get("/api/profile").status_code, 401)
                client.post("/login", data={"username": "asr", "password": "test-secret"})
                self.assertEqual(client.get("/api/profile").json["nickname"], "asr")
                self.assertEqual(client.put("/api/profile", json={"nickname": "紫荆"}).status_code, 403)
                updated = client.put("/api/profile", json={"nickname": "紫荆"}, headers={"X-ASR-Request": "1"})
                self.assertEqual(updated.json["nickname"], "紫荆")
                self.assertEqual(client.get("/api/profile").json["nickname"], "紫荆")
                self.assertEqual(client.put("/api/profile", json={"nickname": " "}, headers={"X-ASR-Request": "1"}).status_code, 400)
                self.assertEqual(client.post("/api/profile/avatar", data={"avatar": (io.BytesIO(b"invalid"), "avatar.png")}, headers={"X-ASR-Request": "1"}).status_code, 400)
                image = Image.new("RGB", (300, 200), "#14624f")
                pixels = io.BytesIO()
                image.save(pixels, format="PNG")
                pixels.seek(0)
                uploaded = client.post("/api/profile/avatar", data={"avatar": (pixels, "avatar.png")}, headers={"X-ASR-Request": "1"})
                self.assertEqual(uploaded.json["avatar_url"], "/api/profile/avatar")
                with Image.open(io.BytesIO(client.get("/api/profile/avatar").data)) as saved:
                    self.assertEqual(saved.size, (256, 256))
                self.assertEqual(client.delete("/api/profile/avatar").status_code, 403)
                self.assertEqual(client.delete("/api/profile/avatar", headers={"X-ASR-Request": "1"}).json["avatar_url"], None)
                self.assertEqual(client.get("/api/profile/avatar").status_code, 404)
                logged_out = client.post("/logout", headers={"X-ASR-Request": "1"})
                self.assertEqual(logged_out.status_code, 303)
                self.assertEqual(logged_out.headers["Location"], "/login")
                self.assertEqual(client.get("/api/profile").status_code, 401)

    def test_page_qr_is_same_origin_only(self):
        import urllib.parse
        with patch.dict(os.environ, {"APP_USER": "asr", "APP_PASSWORD": "test-secret"}):
            client = app.app.test_client()
            client.post("/login", data={"username": "asr", "password": "test-secret"})
            quote = lambda url: "/api/qr.svg?url=" + urllib.parse.quote(url, safe="")
            ok = client.get(quote("http://localhost/#library"))
            self.assertEqual(ok.status_code, 200)
            self.assertEqual(ok.mimetype, "image/svg+xml")
            self.assertIn(b"<svg", ok.data)
            # 跨域地址拒绝，避免被当作任意链接二维码生成器。
            self.assertEqual(client.get(quote("https://evil.example/x")).status_code, 400)
            self.assertEqual(client.get(quote("ftp://localhost/x")).status_code, 400)
            self.assertEqual(client.get("/api/qr.svg").status_code, 400)


if __name__ == "__main__":
    unittest.main()
