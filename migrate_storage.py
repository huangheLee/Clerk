"""Resumable, verified migration of durable application files to the private bucket."""
import argparse
import re
import shutil
import sqlite3
from contextlib import closing

import jobs
import object_storage as storage


def migrate(evict=False):
    if not storage.enabled():
        raise RuntimeError('Set S3_ENDPOINT and credentials before migrating')
    if not storage.client().bucket_exists(storage.bucket()):
        storage.client().make_bucket(storage.bucket())
    with closing(jobs.connection()) as db:
        active = {row[0] for row in db.execute("SELECT id FROM jobs WHERE state IN ('draft','queued','running')")}
        incomplete_assets = {row[0] for row in db.execute('SELECT id FROM activity_assets WHERE size != received')}
    paths = []
    for path in jobs.DATA.rglob('*'):
        if not path.is_file() or path.is_symlink():
            continue
        relative = path.relative_to(jobs.DATA)
        if len(relative.parts) < 2 or relative.parts[0] == 'upload-sessions' or relative.parts[0] in active:
            continue  # SQLite databases/locks and in-flight chunks must remain local.
        if relative.parts[0] == 'activity-assets' and path.name in incomplete_assets:
            continue
        if any(part.startswith(('audio-', 'segments-', 'merged-cache-', '.s3-')) for part in relative.parts):
            continue
        if path.suffix in {'.writing', '.download', '.tmp', '.part'}:
            continue
        paths.append(path)
    total = 0
    pending = []
    for path in paths:
        # A previous interrupted run may already have verified and evicted this file.
        # Keeping migration idempotent lets it resume from the remaining local files.
        if not path.is_file() and storage.record(path):
            continue
        if path.is_file():
            pending.append(path)
    for path in sorted(pending, key=lambda p: p.stat().st_size):
        size = path.stat().st_size
        if evict and size + 512 * 1024 * 1024 > shutil.disk_usage(jobs.DATA).free:
            raise RuntimeError(f'Not enough space to verify {path.name} before eviction')
        # Small text/editor caches stay local too, but all receive a verified S3 copy.
        storage.put(path, verify=True, evict=evict and size > 32 * 1024 * 1024)
        total += size
        print(f'verified {path.relative_to(jobs.DATA)} bytes={size}', flush=True)
    # Consistent database backup for recovery; the live SQLite database is never moved.
    backup = jobs.DATA / 'backups' / 'jobs.sqlite3'
    backup.parent.mkdir(exist_ok=True)
    with closing(jobs.connection()) as source, closing(sqlite3.connect(backup)) as target:
        source.backup(target)
    storage.put(backup, verify=True)
    index_backup = backup.with_name('object-index.sqlite3')
    with closing(storage.index()) as source, closing(sqlite3.connect(index_backup)) as target:
        source.backup(target)
    storage.put(index_backup, verify=True)
    with closing(storage.index()) as db:
        count, stored = db.execute('SELECT COUNT(*), COALESCE(SUM(size),0) FROM objects').fetchone()
    print(f'completed files={len(paths)} transferred_bytes={total} indexed_objects={count} indexed_bytes={stored}', flush=True)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--evict', action='store_true', help='Remove large local copies only after full remote content verification')
    migrate(parser.parse_args().evict)
