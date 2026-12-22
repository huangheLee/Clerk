import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

import media


@unittest.skipUnless(shutil.which("ffmpeg"), "ffmpeg is required")
class QtaMediaTest(unittest.TestCase):
    def test_quicktime_audio_container_with_qta_extension_can_be_segmented(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            qta = root / "voice-memo.qta"
            subprocess.run([
                "ffmpeg", "-loglevel", "error", "-f", "lavfi", "-i", "sine=frequency=733:duration=2.2",
                "-c:a", "aac", "-f", "ipod", str(qta),
            ], check=True)
            parts_dir = root / "parts"
            parts_dir.mkdir()
            parts = media.segments(qta, parts_dir)
            # 扫码上传落盘时使用无扩展名的 source-0，仍须能识别相同音频。
            uploaded = root / "source-0"
            shutil.copyfile(qta, uploaded)
            upload_parts_dir = root / "uploaded-parts"
            upload_parts_dir.mkdir()
            upload_parts = media.segments(uploaded, upload_parts_dir)
        self.assertTrue(parts)
        self.assertTrue(upload_parts)
