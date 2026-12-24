import os
import tempfile
import unittest
from unittest.mock import patch

with tempfile.TemporaryDirectory() as initial_dir:
    with patch.dict(os.environ, {"DATA_DIR": initial_dir, "APP_PASSWORD": ""}):
        import app


class LoginTest(unittest.TestCase):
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


if __name__ == "__main__":
    unittest.main()
