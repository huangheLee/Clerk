import io
import os
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from test_workflow import app, jobs
import activities
import documents
import object_storage as storage


class FakeResponse:
    def __init__(self, body): self.body = body
    def stream(self, size):
        yield self.body
    def close(self): pass
    def release_conn(self): pass


class FakeS3:
    def __init__(self):
        self.objects = {}
        self.corrupt = False
    def fput_object(self, bucket, key, path, **kwargs): self.objects[key] = Path(path).read_bytes()
    def stat_object(self, bucket, key): return SimpleNamespace(size=len(self.objects[key]))
    def get_object(self, bucket, key):
        data = self.objects[key]
        return FakeResponse(b'!' * len(data) if self.corrupt else data)
    def fget_object(self, bucket, key, path): Path(path).write_bytes(self.objects[key])
    def bucket_exists(self, bucket): return True
    def remove_object(self, bucket, key): del self.objects[key]
    def presigned_get_object(self, bucket, key, **kwargs): return 'https://files.zijing.org.cn/private-signed-object'


class ObjectStorageTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        for context in [patch.object(jobs, 'DATA', root),
                        patch.object(activities, 'ASSET_DIR', root / 'activity-assets'),
                        patch.dict(os.environ, {'S3_ENDPOINT': 'http://minio:9000', 'APP_PASSWORD': ''})]:
            context.start()
            self.addCleanup(context.stop)
        self.s3 = FakeS3()
        context = patch.object(storage, 'client', return_value=self.s3)
        context.start()
        self.addCleanup(context.stop)
        jobs.initialize()
        documents.initialize()
        activities.initialize()
        self.client = app.app.test_client()
        self.headers = {'X-ASR-Request': '1'}

    def test_upload_verify_evict_and_read_after_local_cache_is_removed(self):
        path = jobs.DATA / 'activity-assets' / 'one'
        path.write_bytes(b'original data')
        storage.put(path, evict=True)
        self.assertFalse(path.exists())
        self.assertEqual(storage.stat(path).st_size, 13)
        self.assertTrue(storage.exists(path))
        self.assertEqual(storage.materialize(path).read_bytes(), b'original data')
        storage.delete(path)
        self.assertFalse(storage.exists(path))
        self.assertNotIn('activity-assets/one', self.s3.objects)

    def test_failed_content_verification_preserves_original_and_does_not_publish_index(self):
        path = jobs.DATA / 'activity-assets' / 'one'
        path.write_bytes(b'original data')
        self.s3.corrupt = True
        with self.assertRaises(OSError): storage.put(path, evict=True)
        self.assertEqual(path.read_bytes(), b'original data')
        self.assertIsNone(storage.record(path))

    def test_download_verification_rejects_corrupt_data(self):
        path = jobs.DATA / 'activity-assets' / 'one'
        path.write_bytes(b'original data')
        storage.put(path, evict=True)
        self.s3.objects['activity-assets/one'] = b'corruptedbody'
        with self.assertRaises(OSError): storage.materialize(path)
        self.assertFalse(path.exists())

    def test_completed_media_upload_uses_minio_and_original_url_still_supports_range(self):
        job = jobs.create([{'kind': 'file', 'name': 'test.wav', 'size': 8, 'state': 'waiting'}], [], {})
        url = f"/api/jobs/{job['id']}/files/0"
        response = self.client.put(url, data=b'abcdefgh', headers={**self.headers, 'Upload-Offset': '0'})
        self.assertEqual(response.status_code, 200)
        path = jobs.source_path(job['id'], 0)
        self.assertFalse(path.exists())
        self.assertEqual(app.uploaded(job['id'], 0), 8)
        listing = self.client.get('/api/files')
        self.assertEqual(listing.status_code, 200)
        self.assertTrue(any(item.get('job_id') == job['id'] for item in listing.json['files']))
        self.assertFalse(path.exists())
        with self.client.get(url + '?preview=1', headers={'Range': 'bytes=2-4'}) as downloaded:
            self.assertEqual(downloaded.status_code, 206)
            self.assertEqual(downloaded.get_data(), b'cde')

    def test_large_media_redirect_does_not_download_to_local_cache(self):
        path = jobs.DATA / 'activity-assets' / 'large'
        with closing(storage.index()) as db, db:
            db.execute('INSERT INTO objects VALUES (?,?,?,?)', ('activity-assets/large', 40 * 1024 * 1024, 1, 'digest'))
        with app.app.test_request_context('/'):
            response = storage.serve(path, as_attachment=False, download_name='video.mp4')
        self.assertEqual(response.status_code, 307)
        self.assertEqual(response.location, 'https://files.zijing.org.cn/private-signed-object')
        self.assertFalse(path.exists())

    def test_large_media_on_direct_host_uses_direct_signer(self):
        path = jobs.DATA / 'activity-assets' / 'large'
        with closing(storage.index()) as db, db:
            db.execute('INSERT INTO objects VALUES (?,?,?,?)', ('activity-assets/large', 40 * 1024 * 1024, 1, 'digest'))
        with patch.dict(os.environ, {'S3_DIRECT_ENDPOINT': 'https://82.157.5.60'}), \
                patch.object(storage, 'direct_client') as signer, \
                app.app.test_request_context('/', base_url='https://82.157.5.60'):
            signer.return_value.presigned_get_object.return_value = 'https://82.157.5.60/zijing-asr/signed'
            response = storage.serve(path, as_attachment=False, download_name='video.mp4')
        self.assertEqual(response.status_code, 307)
        self.assertEqual(response.location, 'https://82.157.5.60/zijing-asr/signed')
        signer.return_value.presigned_get_object.assert_called_once()
        self.assertFalse(path.exists())

    def test_partial_upload_stays_local_until_complete(self):
        job = jobs.create([{'kind': 'file', 'name': 'test.wav', 'size': 8, 'state': 'waiting'}], [], {})
        url = f"/api/jobs/{job['id']}/files/0"
        response = self.client.put(url, data=b'abcd', headers={**self.headers, 'Upload-Offset': '0'})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(jobs.source_path(job['id'], 0).read_bytes(), b'abcd')
        self.assertEqual(self.s3.objects, {})

    def test_migration_skips_unfinished_uploads_and_backs_up_database_and_index(self):
        import migrate_storage
        pending = jobs.create([{'kind': 'file', 'name': 'partial.wav', 'size': 8}], [], {})
        jobs.source_path(pending['id'], 0).write_bytes(b'part')
        completed = jobs.create([{'kind': 'file', 'name': 'done.wav', 'size': 4}], [], {})
        completed['state'] = 'done'
        jobs.save(completed)
        path = jobs.source_path(completed['id'], 0)
        path.write_bytes(b'done')
        migrate_storage.migrate()
        self.assertIn(storage.key(path), self.s3.objects)
        self.assertNotIn(storage.key(jobs.source_path(pending['id'], 0)), self.s3.objects)
        self.assertIn('backups/jobs.sqlite3', self.s3.objects)
        self.assertIn('backups/object-index.sqlite3', self.s3.objects)

    def test_keys_cannot_escape_application_storage(self):
        with self.assertRaises(ValueError): storage.key(jobs.DATA / '..' / 'outside')

    def test_deleting_one_job_removes_only_its_own_objects(self):
        root = jobs.DATA / 'one'
        root.mkdir()
        path = root / 'source-0'
        path.write_bytes(b'one')
        storage.put(path, evict=True)
        other = jobs.DATA / 'activity-assets' / 'two'
        other.write_bytes(b'two')
        storage.put(other, evict=True)
        storage.delete_tree(root)
        self.assertFalse(storage.exists(path))
        self.assertTrue(storage.exists(other))


if __name__ == '__main__': unittest.main()
