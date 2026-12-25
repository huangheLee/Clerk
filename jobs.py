"""Persistent queue shared by the web and transcription processes."""
import json
import os
import secrets
import sqlite3
import time
import uuid
from contextlib import closing, contextmanager
from pathlib import Path

DATA = Path(os.getenv("DATA_DIR", "./data")).resolve()
FILE_LIMIT = int(os.getenv("MAX_FILE_GIB", "8")) * 1024 ** 3
JOB_LIMIT = int(os.getenv("MAX_JOB_GIB", "16")) * 1024 ** 3
FILE_COUNT = 100
UPLOAD_CHUNK = 16 * 1024 ** 2


def connection():
    import tenancy
    return sqlite3.connect(tenancy.org_db_path(tenancy.current_org()), timeout=30)


def initialize():
    DATA.mkdir(parents=True, exist_ok=True)
    with closing(connection()) as db, db:
        # WAL：读不阻塞写、写不阻塞读，避免上传流式落盘与轮询相互等待。
        db.execute("PRAGMA journal_mode=WAL")
        # WAL 下 NORMAL 已足够 durable：免去每次提交的 fsync，云盘上显著降低提交延迟。
        db.execute("PRAGMA synchronous=NORMAL")
        db.execute("""CREATE TABLE IF NOT EXISTS jobs (
            id TEXT PRIMARY KEY, state TEXT NOT NULL, created REAL NOT NULL, data TEXT NOT NULL
        )""")
        db.execute("""CREATE TABLE IF NOT EXISTS upload_sessions (
            token TEXT PRIMARY KEY, created REAL NOT NULL, data TEXT NOT NULL
        )""")


def directory(job_id):
    import tenancy
    return tenancy.org_root(tenancy.current_org()) / job_id


def session_directory(token):
    import tenancy
    return tenancy.org_root(tenancy.current_org()) / "upload-sessions" / token


def session_source_path(token, index):
    return session_directory(token) / f"source-{index}"


def source_path(job_id, index):
    return directory(job_id) / f"source-{index}"


def load(job_id, db):
    row = db.execute("SELECT data FROM jobs WHERE id = ?", (job_id,)).fetchone()
    return json.loads(row[0]) if row else None


def get(job_id):
    with closing(connection()) as db:
        return load(job_id, db)


@contextmanager
def transaction():
    with closing(connection()) as db, db:
        db.execute("BEGIN IMMEDIATE")
        yield db


def create(items, groups, options):
    job_id = uuid.uuid4().hex
    job = {
        "id": job_id, "state": "draft", "created": time.time(), "items": items,
        "groups": groups, "options": options, "message": "等待上传",
        "upload_token": secrets.token_urlsafe(32),
    }
    directory(job_id).mkdir(mode=0o700)
    with closing(connection()) as db, db:
        db.execute("INSERT INTO jobs VALUES (?, ?, ?, ?)",
                   (job_id, job["state"], job["created"], json.dumps(job, ensure_ascii=False)))
    import tenancy
    tenancy.register(job_id, "job")
    return job


def save(job, db=None):
    if db is None:
        with closing(connection()) as owned, owned:
            save(job, owned)
        return
    db.execute("UPDATE jobs SET state = ?, data = ? WHERE id = ?",
               (job["state"], json.dumps(job, ensure_ascii=False), job["id"]))


def get_many(ids):
    if not ids:
        return []
    placeholders = ", ".join("?" for _ in ids)
    with closing(connection()) as db:
        rows = db.execute(f"SELECT data FROM jobs WHERE id IN ({placeholders})", tuple(ids))
        return [json.loads(row[0]) for row in rows]


def recent(limit=100):
    # 跨设备查看最近任务：移动端没有本地历史时也能列出服务端任务。
    with closing(connection()) as db:
        rows = db.execute("SELECT data FROM jobs ORDER BY created DESC LIMIT ?", (limit,)).fetchall()
    return [json.loads(row[0]) for row in rows]


def claim():
    with transaction() as db:
        row = db.execute("SELECT data FROM jobs WHERE state = 'queued' ORDER BY created LIMIT 1").fetchone()
        if not row:
            return None
        job = json.loads(row[0])
        job.update(state="running", message="正在准备媒体")
        save(job, db)
        return job


def recover():
    with transaction() as db:
        for row in db.execute("SELECT data FROM jobs WHERE state = 'running'").fetchall():
            job = json.loads(row[0])
            job.update(state="queued", message="服务已重启，等待继续处理")
            save(job, db)
