import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import app
import activities
import jobs
import tenancy


class ActivitiesTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        data = patch.object(jobs, 'DATA', Path(temp.name))
        data.start()
        self.addCleanup(data.stop)
        auth = patch.dict('os.environ', {'APP_PASSWORD': 'secret', 'APP_USER': 'asr'})
        auth.start()
        self.addCleanup(auth.stop)
        tenancy.bootstrap()
        tenancy.initialize_all()
        self.client = app.app.test_client()
        self.headers = {'Authorization': 'Basic YXNyOnNlY3JldA==', 'X-ASR-Request': '1'}

    def request(self, method, path, **kw):
        headers = {**self.headers, **kw.pop('headers', {})}
        return self.client.open(path, method=method, headers=headers, **kw)

    def test_category_activity_media_and_attendees(self):
        self.assertEqual(self.client.get('/activities').status_code, 401)
        embedded = self.request('GET', '/activities?embed=1')
        self.assertEqual(embedded.status_code, 200)
        self.assertIn("frame-ancestors 'self'", embedded.headers['Content-Security-Policy'])
        category = self.request('POST', '/api/activity-categories', json={'name': '读书会'}).json['id']
        self.assertEqual(self.request('GET', '/api/activity-categories').json['items'][0]['count'], 0)
        poster = self.request('POST', '/api/activity-assets', json={'name': 'poster.png', 'kind': 'image', 'size': 4}).json['id']
        self.assertEqual(self.request('PUT', f'/api/activity-assets/{poster}', data=b'ab', headers={**self.headers, 'Upload-Offset': '0'}).json['offset'], 2)
        self.assertEqual(self.request('GET', f'/api/activity-assets/{poster}').status_code, 404)
        self.assertEqual(self.request('PUT', f'/api/activity-assets/{poster}', data=b'xx', headers={**self.headers, 'Upload-Offset': '0'}).status_code, 409)
        self.assertEqual(self.request('PUT', f'/api/activity-assets/{poster}', data=b'cd', headers={**self.headers, 'Upload-Offset': '2'}).json['offset'], 4)
        self.assertEqual(self.request('GET', f'/api/activity-assets/{poster}').mimetype, 'image/png')
        video = self.request('POST', '/api/activity-assets', json={'name': '现场.mov', 'kind': 'video', 'size': 3}).json['id']
        self.request('PUT', f'/api/activity-assets/{video}', data=b'mov', headers={**self.headers, 'Upload-Offset': '0'})
        data = {'category_id': category, 'title': '冬日活动', 'copy': '欢迎参加\n请报名', 'poster': poster,
                'photos': [poster], 'videos': [video], 'attendees': [{'name': '小李', 'career': '教师', 'note': '带朋友', 'confirmed': True, 'paid': False}]}
        created = self.request('POST', '/api/activities', json=data)
        self.assertEqual(created.status_code, 201, created.json)
        key = created.json['id']
        self.assertEqual(self.request('GET', f'/api/activity-categories/{category}/activities').json['items'][0]['title'], '冬日活动')
        self.assertEqual(self.request('GET', f'/api/activities/{key}').json['attendees'][0]['note'], '带朋友')
        self.assertEqual(self.request('GET', f'/api/activities/{key}').json['attendees'][0]['confirmed'], True)
        data['attendees'][0]['paid'] = True
        self.assertTrue(self.request('PUT', f'/api/activities/{key}', json=data).json['attendees'][0]['paid'])
        self.assertEqual(self.request('DELETE', f'/api/activity-categories/{category}').status_code, 409)
        data['title'] = '春日活动'
        data['title'] = '春日活动'
        self.assertEqual(self.request('PUT', f'/api/activities/{key}', json=data).json['title'], '春日活动')
        self.assertEqual(self.request('DELETE', f'/api/activities/{key}').status_code, 200)
        self.assertEqual(self.request('GET', f'/api/activity-assets/{video}').status_code, 404)
        self.assertEqual(self.request('GET', f'/api/activity-assets/{poster}').status_code, 404)
        self.assertEqual(self.request('DELETE', f'/api/activity-categories/{category}').status_code, 200)

    def test_activities_list_sorted_by_date_desc(self):
        category = self.request('POST', '/api/activity-categories', json={'name': '排序测试'}).json['id']
        base = {'category_id': category, 'copy': '', 'poster': None, 'photos': [], 'videos': [], 'attendees': []}
        for title, date in [('早', '2026-01-01'), ('无日期', ''), ('晚', '2026-12-01'), ('中', '2026-06-01')]:
            self.assertEqual(self.request('POST', '/api/activities', json={**base, 'title': title, 'date': date}).status_code, 201)
        items = self.request('GET', f'/api/activity-categories/{category}/activities').json['items']
        # 活动日期倒序，无日期排最后。
        self.assertEqual([i['title'] for i in items], ['晚', '中', '早', '无日期'])

    def test_invalid_media_and_registration_rejected(self):
        category = self.request('POST', '/api/activity-categories', json={'name': '读书会'}).json['id']
        base = {'category_id': category, 'title': '活动', 'copy': '', 'poster': None, 'photos': [], 'videos': [], 'attendees': []}
        self.assertEqual(self.request('POST', '/api/activities', json={**base, 'photos': ['0' * 32]}).status_code, 400)
        self.assertEqual(self.request('POST', '/api/activities', json={**base, 'attendees': [{'name': '', 'career': '', 'note': ''}]}).status_code, 400)
        self.assertEqual(self.request('POST', '/api/activities', json=base).status_code, 201)
