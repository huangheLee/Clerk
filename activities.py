"""Offline activity categories, details, registrations and private media."""
import json
import mimetypes
import re
import time
import uuid
from contextlib import closing

from flask import Blueprint, abort, jsonify, request, send_file

import jobs

bp = Blueprint('activities', __name__)
ASSET_DIR = jobs.DATA / 'activity-assets'
CHUNK = jobs.UPLOAD_CHUNK
MAX_VIDEO = jobs.FILE_LIMIT
MAX_IMAGE = 20 * 1024 * 1024


def initialize():
    ASSET_DIR.mkdir(parents=True, exist_ok=True)
    with closing(jobs.connection()) as db, db:
        db.execute('CREATE TABLE IF NOT EXISTS activity_categories (id TEXT PRIMARY KEY, name TEXT NOT NULL, created REAL NOT NULL)')
        db.execute('CREATE TABLE IF NOT EXISTS activities (id TEXT PRIMARY KEY, category_id TEXT NOT NULL, title TEXT NOT NULL, copy TEXT NOT NULL, poster TEXT, photos TEXT NOT NULL, videos TEXT NOT NULL, attendees TEXT NOT NULL, updated REAL NOT NULL)')
        db.execute('CREATE INDEX IF NOT EXISTS activities_category ON activities(category_id, updated DESC)')
        db.execute('CREATE TABLE IF NOT EXISTS activity_assets (id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL, size INTEGER NOT NULL, received INTEGER NOT NULL DEFAULT 0)')
        # 场地/日期/时间/价格/收款人为后加字段：旧库按列补齐。
        columns = {row[1] for row in db.execute('PRAGMA table_info(activities)')}
        for name, decl in (('venue', "TEXT NOT NULL DEFAULT ''"), ('date', "TEXT NOT NULL DEFAULT ''"),
                           ('time', "TEXT NOT NULL DEFAULT ''"), ('price', 'REAL'), ('payee', "TEXT NOT NULL DEFAULT ''"),
                           ('ended_at', 'REAL')):
            if name not in columns:
                db.execute(f'ALTER TABLE activities ADD COLUMN {name} {decl}')


def identifier(value):
    if not isinstance(value, str) or not re.fullmatch(r'[a-f0-9]{32}', value):
        abort(404)
    return value


def category(db, value):
    row = db.execute('SELECT id, name FROM activity_categories WHERE id=?', (identifier(value),)).fetchone()
    if not row:
        abort(404, '类别不存在。')
    return {'id': row[0], 'name': row[1]}


def activity(db, value):
    row = db.execute('SELECT id, category_id, title, copy, poster, photos, videos, attendees, updated, venue, date, time, price, payee, ended_at FROM activities WHERE id=?', (identifier(value),)).fetchone()
    if not row:
        abort(404, '活动不存在。')
    return dict(zip(('id', 'category_id', 'title', 'copy', 'poster', 'photos', 'videos', 'attendees', 'updated', 'venue', 'date', 'time', 'price', 'payee', 'ended_at'),
                    (row[0], row[1], row[2], row[3], row[4], json.loads(row[5]), json.loads(row[6]), json.loads(row[7]), row[8], row[9], row[10], row[11], row[12], row[13], row[14])))


def text(value, limit=200):
    if not isinstance(value, str) or not value.strip() or len(value) > limit or '\x00' in value:
        abort(400, '内容不能为空或超过长度限制。')
    return value.strip()


def payload():
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        abort(400, '请求数据无效。')
    return data


@bp.get('/api/activity-categories')
def categories():
    with closing(jobs.connection()) as db:
        rows = db.execute('SELECT c.id, c.name, COUNT(a.id) FROM activity_categories c LEFT JOIN activities a ON a.category_id=c.id GROUP BY c.id ORDER BY c.created DESC').fetchall()
    return {'items': [{'id': row[0], 'name': row[1], 'count': row[2]} for row in rows]}


@bp.post('/api/activity-categories')
def create_category():
    name = text(payload().get('name'))
    key = uuid.uuid4().hex
    with jobs.transaction() as db:
        db.execute('INSERT INTO activity_categories VALUES (?,?,?)', (key, name, time.time()))
    return {'id': key, 'name': name, 'count': 0}, 201


@bp.patch('/api/activity-categories/<key>')
def rename_category(key):
    name = text(payload().get('name'))
    with jobs.transaction() as db:
        category(db, key)
        db.execute('UPDATE activity_categories SET name=? WHERE id=?', (name, key))
    return {'id': key, 'name': name}


@bp.delete('/api/activity-categories/<key>')
def remove_category(key):
    with jobs.transaction() as db:
        category(db, key)
        if db.execute('SELECT 1 FROM activities WHERE category_id=? LIMIT 1', (key,)).fetchone():
            abort(409, '类别中还有活动，请先移动或删除活动。')
        db.execute('DELETE FROM activity_categories WHERE id=?', (key,))
    return {'deleted': True}


@bp.get('/api/activity-categories/<key>/activities')
def list_activities(key):
    with closing(jobs.connection()) as db:
        category(db, key)
        rows = db.execute('SELECT id, title, poster, updated, attendees, venue, date, time, price, payee FROM activities WHERE category_id=? ORDER BY updated DESC', (key,)).fetchall()
    return {'items': [{'id': r[0], 'title': r[1], 'poster': r[2], 'updated': r[3],
                       'attendee_count': len(json.loads(r[4])), 'venue': r[5], 'date': r[6], 'time': r[7],
                       'price': r[8], 'payee': r[9]} for r in rows]}


def validate_assets(db, ids, kind, limit):
    if not isinstance(ids, list) or len(ids) > limit or len(set(ids)) != len(ids):
        abort(400, '附件列表无效或数量过多。')
    for key in ids:
        row = db.execute('SELECT kind, size, received FROM activity_assets WHERE id=?', (identifier(key),)).fetchone()
        if not row or row[0] != kind or row[1] != row[2]:
            abort(400, '附件尚未上传完成或类型不符。')


def validate_data(db, data):
    category(db, data.get('category_id'))
    title = text(data.get('title'))
    copy = data.get('copy', '')
    if not isinstance(copy, str) or len(copy) > 20000 or '\x00' in copy:
        abort(400, '招募文案无效或超过长度限制。')
    poster = data.get('poster')
    photos = data.get('photos', [])
    videos = data.get('videos', [])
    validate_assets(db, [poster] if poster else [], 'image', 1)
    validate_assets(db, photos, 'image', 100)
    validate_assets(db, videos, 'video', 100)
    attendees = data.get('attendees', [])
    if not isinstance(attendees, list) or len(attendees) > 1000:
        abort(400, '报名清单无效。')
    clean = []
    for person in attendees:
        if not isinstance(person, dict):
            abort(400, '报名清单无效。')
        name = text(person.get('name'), 100)
        career = person.get('career', '')
        note = person.get('note', '')
        if not isinstance(career, str) or len(career) > 100 or not isinstance(note, str) or len(note) > 1000:
            abort(400, '报名信息过长。')
        clean.append({'name': name, 'career': career.strip(), 'note': note.strip(),
                      'confirmed': person.get('confirmed', False) is True,
                      'paid': person.get('paid', False) is True,
                      'checked_in': person.get('checked_in', False) is True})
    if len({person['name'] for person in clean}) > 1000:
        abort(400, '报名清单无效。')
    venue = data.get('venue') or ''
    if not isinstance(venue, str) or len(venue) > 200 or '\x00' in venue:
        abort(400, '活动场地无效或超过长度限制。')
    date = data.get('date') or ''
    if not isinstance(date, str) or (date and not re.fullmatch(r'\d{4}-\d{2}-\d{2}', date)):
        abort(400, '活动日期格式应为 YYYY-MM-DD。')
    clock = data.get('time') or ''
    if not isinstance(clock, str) or (clock and not re.fullmatch(r'\d{2}:\d{2}(?:-\d{2}:\d{2})?', clock)):
        abort(400, '活动时间格式应为 HH:MM 或 HH:MM-HH:MM 时间段。')
    price = data.get('price')
    if price in (None, ''):
        price = None
    else:
        if isinstance(price, bool):
            abort(400, '报名费无效。')
        try:
            price = float(price)
        except (TypeError, ValueError):
            abort(400, '报名费无效。')
        if not 0 <= price <= 1000000:
            abort(400, '报名费应在 0 到 1000000 之间。')
        price = round(price, 2)
    payee = data.get('payee') or ''
    if not isinstance(payee, str) or len(payee) > 100 or '\x00' in payee:
        abort(400, '收款人无效或超过长度限制。')
    return (data['category_id'], title, copy, poster, json.dumps(photos), json.dumps(videos), json.dumps(clean),
            venue.strip(), date, clock, price, payee.strip())


def prune_assets(ids):
    """Remove media dropped by an activity when no other activity uses it."""
    removed = []
    with jobs.transaction() as db:
        for key in ids:
            used = db.execute(
                "SELECT 1 FROM activities WHERE poster=? OR photos LIKE ? OR videos LIKE ? LIMIT 1",
                (key, f'%{key}%', f'%{key}%')).fetchone()
            if not used:
                db.execute('DELETE FROM activity_assets WHERE id=?', (key,))
                removed.append(key)
    for key in removed:
        (ASSET_DIR / key).unlink(missing_ok=True)


def asset_ids(item):
    return set(([item['poster']] if item['poster'] else []) + item['photos'] + item['videos'])


@bp.post('/api/activities')
def create_activity():
    data = payload()
    key = uuid.uuid4().hex
    with jobs.transaction() as db:
        fields = validate_data(db, data)
        db.execute('INSERT INTO activities (id, category_id, title, copy, poster, photos, videos, attendees, venue, date, time, price, payee, updated) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
                   (key, *fields, time.time()))
        result = activity(db, key)
    return result, 201


@bp.get('/api/activities/<key>')
def get_activity(key):
    with closing(jobs.connection()) as db:
        return activity(db, key)


@bp.put('/api/activities/<key>')
def update_activity(key):
    data = payload()
    with jobs.transaction() as db:
        previous = activity(db, key)
        fields = validate_data(db, data)
        if previous['ended_at'] is not None:
            # 活动结束后锁定活动信息；报名清单（签到/确认/缴费）仍可维护。
            locked = (previous['category_id'], previous['title'], previous['copy'], previous['poster'],
                      json.dumps(previous['photos']), json.dumps(previous['videos']),
                      previous['venue'], previous['date'], previous['time'], previous['price'], previous['payee'])
            if tuple(fields[:6] + fields[7:]) != locked:
                abort(409, '活动已结束，活动信息不可编辑。')
        db.execute('UPDATE activities SET category_id=?,title=?,copy=?,poster=?,photos=?,videos=?,attendees=?,venue=?,date=?,time=?,price=?,payee=?,updated=? WHERE id=?', (*fields, time.time(), key))
        result = activity(db, key)
    prune_assets(asset_ids(previous) - asset_ids(result))
    return result


@bp.post('/api/activities/<key>/end')
def end_activity(key):
    with jobs.transaction() as db:
        item = activity(db, key)
        if item['ended_at'] is None:
            db.execute('UPDATE activities SET ended_at=? WHERE id=?', (time.time(), key))
        return activity(db, key)


@bp.delete('/api/activities/<key>')
def remove_activity(key):
    with jobs.transaction() as db:
        previous = activity(db, key)
        db.execute('DELETE FROM activities WHERE id=?', (key,))
    prune_assets(asset_ids(previous))
    return {'deleted': True}


@bp.post('/api/activity-assets')
def create_asset():
    data = payload()
    kind = data.get('kind')
    name = text(data.get('name'), 240)
    size = data.get('size')
    limit = MAX_IMAGE if kind == 'image' else MAX_VIDEO if kind == 'video' else 0
    if type(size) is not int or not 0 < size <= limit:
        abort(413, '附件大小或类型无效。')
    key = uuid.uuid4().hex
    with jobs.transaction() as db:
        db.execute('INSERT INTO activity_assets VALUES (?,?,?,?,0)', (key, kind, name, size))
    return {'id': key, 'offset': 0}, 201


@bp.put('/api/activity-assets/<key>')
def upload_asset(key):
    length = request.content_length or 0
    try:
        offset = int(request.headers.get('Upload-Offset', '-1'))
    except ValueError:
        abort(400)
    if not 0 < length <= CHUNK:
        abort(413)
    with jobs.transaction() as db:
        row = db.execute('SELECT size, received, kind FROM activity_assets WHERE id=?', (identifier(key),)).fetchone()
        if not row:
            abort(404)
        size, received, kind = row
        if offset != received or offset + length > size:
            return {'offset': received}, 409
        body = request.get_data(cache=False)
        if len(body) != length:
            abort(400)
        path = ASSET_DIR / key
        with path.open('ab') as handle:
            handle.write(body)
        db.execute('UPDATE activity_assets SET received=? WHERE id=?', (received + length, key))
    return {'offset': received + length}


@bp.get('/api/activity-assets/<key>')
def get_asset(key):
    with closing(jobs.connection()) as db:
        row = db.execute('SELECT kind, size, received, name FROM activity_assets WHERE id=?', (identifier(key),)).fetchone()
    if not row or row[1] != row[2]:
        abort(404)
    path = ASSET_DIR / key
    if not path.is_file():
        abort(404)
    mime = mimetypes.guess_type(row[3])[0] or 'application/octet-stream'
    if not mime.startswith(row[0] + '/'):
        mime = 'application/octet-stream'
    return send_file(path, mimetype=mime, conditional=True)
