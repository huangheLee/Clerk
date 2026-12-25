"""Upload throughput regressions, using an isolated database and real file writes."""
import tempfile
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch

from tests.test_workflow import app, jobs, tenancy


class MobileUploadTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        data = patch.object(jobs, 'DATA', Path(directory.name))
        data.start()
        self.addCleanup(data.stop)
        env = patch.dict('os.environ', {'APP_PASSWORD': '', 'UPLOAD_SIGN_KEY': 'upload-test'})
        env.start()
        self.addCleanup(env.stop)
        tenancy.bootstrap()
        tenancy.initialize_all()
        self.client = app.app.test_client()
        self.desktop = {'X-ASR-Request': '1'}
        session = self.client.post('/api/upload-sessions', headers=self.desktop).json
        self.token = session['token']
        self.headers = {'X-Upload-T': session['ticket'], 'X-Upload-E': str(session['exp']),
                        'X-Upload-S': session['sig']}
        self.url = f'/m/{self.token}'

    def declare(self, size):
        response = self.client.post(self.url + '/items', headers=self.headers,
                                    json={'name': 'test.mov', 'size': size})
        self.assertEqual(response.status_code, 200)

    def test_status_reads_during_writer_and_omits_known_cover(self):
        self.declare(100)
        cover = 'data:image/jpeg;base64,' + 'A' * 26000
        self.client.post(self.url + '/cover', headers=self.headers, json={'index': 0, 'data': cover})
        # A pending writer must not block either device's progress request.
        with jobs.transaction():
            full = self.client.get(f'/api/upload-sessions/{self.token}', headers=self.desktop)
            small = self.client.get(f'/api/upload-sessions/{self.token}?known_covers=0', headers=self.desktop)
            mobile = self.client.get(self.url + '/status', headers=self.headers)
        self.assertEqual(full.json['items'][0]['cover'], cover)
        self.assertNotIn('cover', small.json['items'][0])
        self.assertLess(len(small.data), 1000)
        self.assertEqual(mobile.status_code, 200)
        self.assertEqual(mobile.json['items'][0]['received'], 0)

    def test_parallel_out_of_order_chunks_and_retry_preserve_file(self):
        slot = 256 * 1024
        payload = b''.join(bytes([i]) * slot for i in range(12)) + b'end'
        self.declare(len(payload))

        def put(start):
            with app.app.test_client() as client:
                response = client.put(self.url + '/files/0', data=payload[start:start + slot],
                                      headers={**self.headers, 'Upload-Offset': str(start)})
                self.assertEqual(response.status_code, 200)
                self.assertIn('read;dur=', response.headers['Server-Timing'])
                return response.json

        with ThreadPoolExecutor(max_workers=3) as pool:
            list(pool.map(put, reversed(range(0, len(payload), slot))))
        self.assertEqual(put(0)['received'], len(payload))
        self.assertEqual(jobs.session_source_path(self.token, 0).read_bytes(), payload)
        status = self.client.get(self.url + '/status', headers=self.headers).json
        self.assertEqual(status['items'][0]['ranges'], [[0, len(payload)]])

    def test_short_disk_writes_do_not_lose_bytes(self):
        self.declare(100)
        real_write = app.os.pwrite
        with patch.object(app.os, 'pwrite', side_effect=lambda fd, data, offset: real_write(fd, data[:7], offset)):
            result = self.client.put(self.url + '/files/0', data=b'x' * 100,
                                     headers={**self.headers, 'Upload-Offset': '0'})
        self.assertEqual(result.status_code, 200)
        self.assertEqual(jobs.session_source_path(self.token, 0).read_bytes(), b'x' * 100)

    def test_read_only_status_still_rejects_expired_session(self):
        with jobs.transaction() as db:
            db.execute('UPDATE upload_sessions SET created = ? WHERE token = ?',
                       (time.time() - app.SESSION_TTL - 1, self.token))
        self.assertEqual(self.client.get(self.url + '/status', headers=self.headers).status_code, 404)
        self.assertEqual(self.client.get(f'/api/upload-sessions/{self.token}', headers=self.desktop).status_code, 404)
