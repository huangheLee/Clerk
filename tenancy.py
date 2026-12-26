"""Multi-organization identity, data-isolation context, and per-org storage routing.

Isolation model: each organization owns a separate SQLite database and data directory.
The bootstrap ("default") organization keeps the legacy layout (DATA/jobs.sqlite3,
DATA/<job>) so existing data needs no migration; organizations created later live under
DATA/orgs/<id>/. All organizations share one private MinIO bucket (the deployed app
account is authorized for that bucket only); object keys carry the orgs/<id>/ prefix for
non-default organizations, so their objects never collide.

A context variable carries the active organization for the current request/task; every
database connection and file path resolves through it, so business queries stay
unchanged while data is isolated. A global identity database holds organizations, users,
memberships, and a resource->org index used to route unauthenticated public reads.
"""
import json
import os
import secrets
import shutil
import sqlite3
import time
import uuid
from contextlib import closing, contextmanager
from contextvars import ContextVar
from pathlib import Path

from werkzeug.security import check_password_hash, generate_password_hash

import jobs

DEFAULT_ORG = "default"
ADMIN_ORG = "admin-workspace"
ROLES = ("owner", "admin", "member")
_current_org = ContextVar("zijing_org", default=None)


# --- organization context -------------------------------------------------

def current_org():
    # 未显式设置上下文时回退默认组织（历史单租户）；请求与 worker 均显式设置上下文，
    # worker 子线程另行传递组织，避免回退掩盖跨组织错误。
    return _current_org.get() or DEFAULT_ORG


def active_org():
    return _current_org.get()


@contextmanager
def context(org_id):
    token = _current_org.set(org_id)
    try:
        yield org_id
    finally:
        _current_org.reset(token)


def set_org(org_id):
    return _current_org.set(org_id)


def reset_org(token):
    _current_org.reset(token)


def org_root(org_id):
    # 默认组织沿用历史布局，存量数据/对象键无需迁移；新组织独立目录。
    return jobs.DATA if org_id == DEFAULT_ORG else jobs.DATA / "orgs" / org_id


def org_db_path(org_id):
    return org_root(org_id) / "jobs.sqlite3"


def org_bucket(org_id):
    # 所有组织共用一个私有桶：部署的应用账号策略仅授权该桶（deploy/minio/app-policy.json），
    # 无法为每个组织单独建桶/授权。组织隔离由对象键前缀保证——默认组织沿用历史布局，
    # 其余组织的键均带 orgs/<id>/ 前缀（见 org_root），互不冲突。
    return os.getenv("S3_BUCKET", "zijing-asr")


# --- global identity database ---------------------------------------------

def global_db():
    return sqlite3.connect(jobs.DATA / "global.sqlite3", timeout=30)


@contextmanager
def global_transaction():
    with closing(global_db()) as db, db:
        db.execute("BEGIN IMMEDIATE")
        yield db


def initialize_global():
    jobs.DATA.mkdir(parents=True, exist_ok=True)
    with closing(global_db()) as db, db:
        db.execute("PRAGMA journal_mode=WAL")
        db.execute("PRAGMA synchronous=NORMAL")
        db.execute("""CREATE TABLE IF NOT EXISTS organizations (
            id TEXT PRIMARY KEY, name TEXT NOT NULL, bucket TEXT NOT NULL, created REAL NOT NULL
        )""")
        db.execute("""CREATE TABLE IF NOT EXISTS users (
            id TEXT PRIMARY KEY, username TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL,
            nickname TEXT NOT NULL, created REAL NOT NULL, superuser INTEGER NOT NULL DEFAULT 0
        )""")
        # 旧库补齐超级管理员标记列。
        if "superuser" not in {row[1] for row in db.execute("PRAGMA table_info(users)")}:
            db.execute("ALTER TABLE users ADD COLUMN superuser INTEGER NOT NULL DEFAULT 0")
        db.execute("""CREATE TABLE IF NOT EXISTS memberships (
            user_id TEXT NOT NULL, org_id TEXT NOT NULL, role TEXT NOT NULL,
            PRIMARY KEY (user_id, org_id)
        )""")
        db.execute("""CREATE TABLE IF NOT EXISTS resource_org (
            id TEXT PRIMARY KEY, org_id TEXT NOT NULL, kind TEXT NOT NULL
        )""")


def org_ids():
    with closing(global_db()) as db:
        return [row[0] for row in db.execute("SELECT id FROM organizations ORDER BY created")]


def get_org(org_id):
    with closing(global_db()) as db:
        row = db.execute("SELECT id, name, bucket FROM organizations WHERE id = ?", (org_id,)).fetchone()
    return {"id": row[0], "name": row[1], "bucket": row[2]} if row else None


# --- resource -> org index (routes public reads) --------------------------

def register(resource_id, kind):
    with closing(global_db()) as db, db:
        db.execute("INSERT OR REPLACE INTO resource_org VALUES (?, ?, ?)",
                   (resource_id, current_org(), kind))


def org_of(resource_id):
    with closing(global_db()) as db:
        row = db.execute("SELECT org_id FROM resource_org WHERE id = ?", (resource_id,)).fetchone()
    return row[0] if row else None


# --- users / memberships --------------------------------------------------

def hash_password(password):
    return generate_password_hash(password)


def verify_password(stored, password):
    try:
        return check_password_hash(stored, password)
    except (ValueError, TypeError):
        return False


def _user_row(row):
    return {"id": row[0], "username": row[1], "password_hash": row[2], "nickname": row[3],
            "superuser": bool(row[4])} if row else None


def get_user_by_name(username):
    with closing(global_db()) as db:
        row = db.execute("SELECT id, username, password_hash, nickname, superuser FROM users WHERE username = ?",
                         (username,)).fetchone()
    return _user_row(row)


def get_user(user_id):
    with closing(global_db()) as db:
        row = db.execute("SELECT id, username, password_hash, nickname, superuser FROM users WHERE id = ?",
                         (user_id,)).fetchone()
    return _user_row(row)


def is_superuser(user_id):
    user = get_user(user_id)
    return bool(user and user["superuser"])


def all_orgs():
    with closing(global_db()) as db:
        rows = db.execute("SELECT id, name FROM organizations ORDER BY created").fetchall()
    return [{"org_id": row[0], "name": row[1], "role": "owner"} for row in rows]


def memberships(user_id):
    with closing(global_db()) as db:
        rows = db.execute("""SELECT m.org_id, m.role, o.name FROM memberships m
                             JOIN organizations o ON o.id = m.org_id
                             WHERE m.user_id = ? ORDER BY o.created""", (user_id,)).fetchall()
    return [{"org_id": row[0], "role": row[1], "name": row[2]} for row in rows]


def role_in(user_id, org_id):
    with closing(global_db()) as db:
        row = db.execute("SELECT role FROM memberships WHERE user_id = ? AND org_id = ?",
                         (user_id, org_id)).fetchone()
    return row[0] if row else None


def create_user(username, password, nickname=None, superuser=False):
    user_id = uuid.uuid4().hex
    with closing(global_db()) as db, db:
        db.execute("INSERT INTO users VALUES (?, ?, ?, ?, ?, ?)",
                   (user_id, username, hash_password(password), nickname or username, time.time(), int(superuser)))
    return user_id


def create_org(name, owner_id, org_id=None, bucket=None):
    org_id = org_id or uuid.uuid4().hex
    bucket = bucket or org_bucket(org_id)
    with closing(global_db()) as db, db:
        db.execute("INSERT INTO organizations VALUES (?, ?, ?, ?)", (org_id, name, bucket, time.time()))
        if owner_id:
            db.execute("INSERT INTO memberships VALUES (?, ?, ?)", (owner_id, org_id, "owner"))
    org_root(org_id).mkdir(parents=True, exist_ok=True)
    return org_id


def add_member(user_id, org_id, role):
    if role not in ROLES:
        raise ValueError("invalid role")
    with closing(global_db()) as db, db:
        db.execute("INSERT OR REPLACE INTO memberships VALUES (?, ?, ?)", (user_id, org_id, role))


def ensure_superuser():
    """Provision the global `admin` superuser (creates and manages all orgs).

    Password comes from ADMIN_PASSWORD; otherwise a random one is generated and
    written once to DATA/admin-initial-password.txt (0600) for retrieval. Idempotent.
    Returns the initial plaintext password only when the account is first created.
    """
    if get_user_by_name("admin"):
        return None
    password = os.getenv("ADMIN_PASSWORD") or secrets.token_urlsafe(12)
    create_user("admin", password, "管理员", superuser=True)
    if not os.getenv("ADMIN_PASSWORD"):
        path = jobs.DATA / "admin-initial-password.txt"
        path.write_text(password + "\n", encoding="utf-8")
        path.chmod(0o600)
    return password


# --- session secret -------------------------------------------------------

def session_secret():
    # 稳定的服务端签名密钥（多用户后不再用各自密码签名会话）。
    path = jobs.DATA / "session.key"
    if path.is_file():
        return path.read_text(encoding="utf-8").strip()
    secret = secrets.token_urlsafe(48)
    path.write_text(secret, encoding="utf-8")
    path.chmod(0o600)
    return secret


# --- bootstrap / migration ------------------------------------------------

def bootstrap():
    """Create the default organization and its owner from the legacy env login.

    Existing data already lives in the legacy layout, which the default organization
    reuses, so no data movement is required. Idempotent: skips once any user exists.
    """
    initialize_global()
    with closing(global_db()) as db:
        has_users = bool(db.execute("SELECT 1 FROM users LIMIT 1").fetchone())
    if not has_users:
        username = os.getenv("APP_USER", "asr")
        password = os.getenv("APP_PASSWORD", "")
        nickname = username
        # 迁移历史资料：用户曾在资料页改密/改昵称/上传头像，沿用以免所有者被锁。
        try:
            password = json.loads((jobs.DATA / "profile-password.json").read_text(encoding="utf-8")).get("password") or password
        except (FileNotFoundError, ValueError):
            pass
        try:
            nickname = json.loads((jobs.DATA / "profile.json").read_text(encoding="utf-8")).get("nickname") or username
        except (FileNotFoundError, ValueError):
            pass
        try:
            owner_id = create_user(username, password or secrets.token_urlsafe(16), nickname)
            create_org("默认组织", owner_id, org_id=DEFAULT_ORG, bucket=org_bucket(DEFAULT_ORG))
        except sqlite3.IntegrityError:
            # web 与 worker 同时启动时仅一方完成引导，另一方直接复用。
            pass
        else:
            legacy_avatar = jobs.DATA / "profile-avatar.png"
            if legacy_avatar.is_file():
                target = jobs.DATA / "avatars" / f"{owner_id}.png"
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(legacy_avatar, target)
            initialize_org(DEFAULT_ORG)
    ensure_superuser()
    admin = get_user_by_name("admin")
    if admin and admin["superuser"] and not get_org(ADMIN_ORG):
        try:
            create_org("自媒体工作台", admin["id"], org_id=ADMIN_ORG)
        except sqlite3.IntegrityError:
            pass


def initialize_org(org_id):
    import activities
    import documents
    org_root(org_id).mkdir(parents=True, exist_ok=True)
    with context(org_id):
        jobs.initialize()
        documents.initialize()
        activities.initialize()


def initialize_all():
    initialize_global()
    for org_id in org_ids():
        initialize_org(org_id)
