"""Private S3 object storage with a local index and a disposable processing cache."""
import hashlib
import mimetypes
import os
import sqlite3
import tempfile
from contextlib import closing
from datetime import timedelta
from functools import lru_cache
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import urlsplit

import jobs


def enabled():
    return bool(os.getenv('S3_ENDPOINT'))


def bucket():
    import tenancy
    return tenancy.org_bucket(tenancy.active_org() or tenancy.DEFAULT_ORG)


_buckets_ready = set()


def ensure_bucket():
    # 组织创建只登记桶名，真正的 MinIO 桶在首次写入时按需建立；
    # 已存在的桶（含历史组织）幂等跳过，进程内缓存避免每次写入都探测。
    if not enabled():
        return
    name = bucket()
    if name in _buckets_ready:
        return
    if not client().bucket_exists(name):
        from minio.error import S3Error
        try:
            client().make_bucket(name)
        except S3Error as exc:
            if exc.code not in ('BucketAlreadyOwnedByYou', 'BucketAlreadyExists'):
                raise
    _buckets_ready.add(name)


@lru_cache(maxsize=2)
def client(public=False):
    from minio import Minio
    endpoint = urlsplit(os.environ['S3_PUBLIC_ENDPOINT' if public else 'S3_ENDPOINT'])
    return Minio(endpoint.netloc, access_key=os.environ['S3_ACCESS_KEY'],
                 secret_key=os.environ['S3_SECRET_KEY'], secure=endpoint.scheme == 'https', region='us-east-1')


@lru_cache(maxsize=1)
def direct_client():
    from minio import Minio
    endpoint = urlsplit(os.environ['S3_DIRECT_ENDPOINT'])
    return Minio(endpoint.netloc, access_key=os.environ['S3_ACCESS_KEY'],
                 secret_key=os.environ['S3_SECRET_KEY'], secure=endpoint.scheme == 'https', region='us-east-1')


def key(path):
    return Path(path).resolve().relative_to(jobs.DATA.resolve()).as_posix()


def index():
    db = sqlite3.connect(jobs.DATA / '_object_index.sqlite3', timeout=30)
    db.execute('CREATE TABLE IF NOT EXISTS objects (key TEXT PRIMARY KEY, size INTEGER, modified REAL, digest TEXT)')
    return db


def record(path):
    if not enabled():
        return None
    with closing(index()) as db:
        return db.execute('SELECT size, modified, digest FROM objects WHERE key=?', (key(path),)).fetchone()


def stat(path):
    try:
        return Path(path).stat()
    except FileNotFoundError:
        saved = record(path)
        if not saved:
            raise
        return SimpleNamespace(st_size=saved[0], st_mtime=saved[1], st_mtime_ns=int(saved[1] * 1e9))


def exists(path):
    return Path(path).is_file() or record(path) is not None


def digest_file(path):
    digest = hashlib.sha256()
    with Path(path).open('rb') as handle:
        for block in iter(lambda: handle.read(4 * 1024 * 1024), b''):
            digest.update(block)
    return digest.hexdigest()


def put(path, verify=False, evict=False):
    path = Path(path)
    if not enabled() or not path.is_file():
        return
    ensure_bucket()
    before = path.stat()
    digest = digest_file(path)
    object_key = key(path)
    client().fput_object(bucket(), object_key, str(path),
                         content_type=mimetypes.guess_type(path.name)[0] or 'application/octet-stream',
                         metadata={'sha256': digest}, num_parallel_uploads=2, part_size=16 * 1024 * 1024)
    remote = client().stat_object(bucket(), object_key)
    if remote.size != before.st_size:
        raise OSError('对象存储文件大小校验失败')
    if verify or evict:
        response = client().get_object(bucket(), object_key)
        check = hashlib.sha256()
        try:
            for block in response.stream(4 * 1024 * 1024):
                check.update(block)
        finally:
            response.close()
            response.release_conn()
        if check.hexdigest() != digest:
            raise OSError('对象存储文件内容校验失败')
    after = path.stat()
    if (before.st_size, before.st_mtime_ns) != (after.st_size, after.st_mtime_ns):
        raise OSError('文件上传期间发生变化，请重试')
    with closing(index()) as db, db:
        db.execute('INSERT OR REPLACE INTO objects VALUES (?,?,?,?)',
                   (object_key, before.st_size, before.st_mtime, digest))
    if evict:
        path.unlink()


def materialize(path):
    path = Path(path)
    if path.is_file() or not enabled():
        return path
    saved = record(path)
    if not saved:
        return path
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, name = tempfile.mkstemp(prefix='.s3-', dir=path.parent)
    os.close(fd)
    temporary = Path(name)
    try:
        client().fget_object(bucket(), key(path), str(temporary))
        if temporary.stat().st_size != saved[0] or digest_file(temporary) != saved[2]:
            raise OSError('对象存储下载校验失败')
        os.utime(temporary, (saved[1], saved[1]))
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)
    return path


def serve(path, **options):
    # Keep authentication, Content-Type and HTTP Range semantics at the original application URL.
    # Small files are cached; large media is served through a short-lived signed URL.
    from flask import redirect, request, send_file
    path = Path(path)
    if record(path) and stat(path).st_size > 32 * 1024 * 1024:
        disposition = 'attachment' if options.get('as_attachment') else 'inline'
        from urllib.parse import quote
        name = options.get('download_name', path.name)
        response_headers = {'response-content-disposition': disposition + "; filename*=UTF-8''" + quote(name)}
        if options.get('mimetype'):
            response_headers['response-content-type'] = options['mimetype']
        direct = os.getenv('S3_DIRECT_ENDPOINT', '')
        signer = direct_client() if direct and request.host == urlsplit(direct).netloc else client(True)
        url = signer.presigned_get_object(bucket(), key(path), expires=timedelta(hours=1),
                                                response_headers=response_headers)
        response = redirect(url, code=307)
        response.headers['Cache-Control'] = 'no-store'
        return response
    return send_file(materialize(path), **options)


def delete(path):
    path = Path(path)
    if record(path):
        client().remove_object(bucket(), key(path))
        with closing(index()) as db, db:
            db.execute('DELETE FROM objects WHERE key=?', (key(path),))
    path.unlink(missing_ok=True)


def delete_tree(path):
    if not enabled():
        return
    prefix = key(path).rstrip('/') + '/'
    with closing(index()) as db:
        keys = [row[0] for row in db.execute('SELECT key FROM objects WHERE key LIKE ?', (prefix + '%',))]
    for name in keys:
        delete(jobs.DATA / name)


def media_source(path):
    """Allow ffprobe/thumbnail extraction to seek remotely instead of caching multi-GB video."""
    if record(path):
        return client().presigned_get_object(bucket(), key(path), expires=timedelta(hours=1))
    return path
