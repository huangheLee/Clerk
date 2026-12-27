"""Serve a fixed set of Lake assets from the deployment's origin."""
import gzip
import io
import re
import tempfile
import time
import zlib
from concurrent.futures import ThreadPoolExecutor
from http.client import HTTPException
from pathlib import Path
from threading import Lock, Thread
from urllib.error import URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

import jobs
import object_storage as storage

ALIPAY = "https://gw.alipayobjects.com"
LAKE = ALIPAY + "/render/p/yuyan_npm/@alipay_lakex-doc/1.71.0/umd"
NPM_CDNS = ("https://cdn.jsdelivr.net/npm/", "https://unpkg.com/")
ALLOWED_HOSTS = {"gw.alipayobjects.com", "mdn.alipayobjects.com", "cdn.jsdelivr.net", "unpkg.com"}
MAX_BYTES = 32 * 1024 * 1024
BROWSER_VERSION = "12"  # Must match LAKE_ASSET_VERSION in static/lake-editor.js, which builds the URLs.
CSS_SOURCE_MAP = re.compile(rb"/\*#[ \t]*sourceMappingURL\s*=\s*[^\s*]+\s*\*/\s*\Z")


def npm(path):
    return tuple(base + path for base in NPM_CDNS)


ASSETS = {
    "react.js": npm("react@18.2.0/umd/react.production.min.js"),
    "react-dom.js": npm("react-dom@18.2.0/umd/react-dom.production.min.js"),
    "antd.css": (ALIPAY + "/os/lib/antd/4.24.13/dist/antd.css", *npm("antd@4.24.13/dist/antd.css")),
    "codemirror.js": (ALIPAY + "/render/p/yuyan_v/180020010000005484/7.1.4/CodeMirror.js",),
    "lake.js": (LAKE + "/doc.umd.js",),
    "lake.css": (LAKE + "/doc.css",),
    "lake-icons.js": ("https://mdn.alipayobjects.com/design_kitchencore/afts/file/V5A9T5utGK8AAAAAAAAAAAAADhulAQBr",),
    "turndown.js": npm("turndown@7.2.0/dist/turndown.js"),
    "turndown-gfm.js": npm("turndown-plugin-gfm@1.0.2/dist/turndown-plugin-gfm.js"),
}
_locks = {name: Lock() for name in ASSETS}
_retry_after = {}
_warm_lock = Lock()


class AssetUnavailable(Exception):
    pass


class AssetRedirects(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        parsed = urlsplit(newurl)
        if parsed.scheme != "https" or parsed.netloc not in ALLOWED_HOSTS:
            raise URLError("unexpected editor asset redirect")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def download(url, target):
    request = Request(url, headers={"User-Agent": "Zijing-ASR Lake assets", "Accept-Encoding": "gzip"})
    opener = build_opener(AssetRedirects)
    with opener.open(request, timeout=7) as response:
        content_type = response.headers.get_content_type()
        length = response.headers.get("Content-Length", "")
        encoding = response.headers.get("Content-Encoding", "identity").lower()
        if (content_type in {"text/html", "application/json"} or encoding not in {"identity", "gzip"}
                or (length.isdecimal() and int(length) > MAX_BYTES)):
            raise ValueError("invalid asset response")
        data = response.read(MAX_BYTES + 1)
    if (not data or len(data) > MAX_BYTES
            or (length.isdecimal() and len(data) != int(length))):
        raise ValueError("invalid asset body")
    if encoding == "gzip":
        with gzip.GzipFile(fileobj=io.BytesIO(data)) as stream:
            decoded = stream.read(MAX_BYTES + 1)
    else:
        decoded = data
    if not decoded or len(decoded) > MAX_BYTES or decoded.lstrip().startswith(b"<"):
        raise ValueError("invalid decoded editor asset")
    cleaned = CSS_SOURCE_MAP.sub(b"", decoded) if target.suffix == ".css" else decoded
    if encoding == "gzip" and cleaned == decoded:
        atomic_write(target.with_suffix(target.suffix + ".gz"), data)
    atomic_write(target, cleaned)


def atomic_write(target, data):
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(dir=target.parent, delete=False) as file:
            temporary = Path(file.name)
            file.write(data)
        temporary.replace(target)
        storage.put(target)
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


def cache_path(name):
    version = "lake-assets-v2" if name.endswith(".css") else "lake-assets-v1"
    return jobs.DATA / version / name


def get(name):
    # The caller checks membership before building any path or opening a URL.
    target = storage.materialize(cache_path(name))
    if target.is_file():
        return target
    with _locks[name]:
        if target.is_file():
            return target
        if _retry_after.get(name, 0) > time.monotonic():
            raise AssetUnavailable(name)
        target.parent.mkdir(exist_ok=True)
        if target.suffix == ".css":
            legacy = jobs.DATA / "lake-assets-v1" / name
            if legacy.is_file():
                atomic_write(target, CSS_SOURCE_MAP.sub(b"", legacy.read_bytes()))
                return target
        for url in ASSETS[name]:
            try:
                download(url, target)
                _retry_after.pop(name, None)
                return target
            except (OSError, ValueError, EOFError, HTTPException, zlib.error):
                continue
        _retry_after[name] = time.monotonic() + 15
        raise AssetUnavailable(name)


def compressed(name):
    source = get(name)
    target = source.with_suffix(source.suffix + ".gz")
    if not target.is_file():
        with _locks[name]:
            if not target.is_file():
                atomic_write(target, gzip.compress(source.read_bytes(), compresslevel=4, mtime=0))
    return target


def warm():
    if not _warm_lock.acquire(blocking=False):
        return

    def prepare(name):
        try:
            compressed(name)
        except (AssetUnavailable, OSError):
            # A browser request will report failures or retry once the cooldown passes.
            pass

    def prefetch():
        try:
            with ThreadPoolExecutor(max_workers=4, thread_name_prefix="lake-assets") as pool:
                list(pool.map(prepare, missing))
        finally:
            _warm_lock.release()

    try:
        now = time.monotonic()
        paths = (cache_path(name) for name in ASSETS if _retry_after.get(name, 0) <= now)
        missing = [path.name for path in paths if not (
            path.is_file() and path.with_suffix(path.suffix + ".gz").is_file()
        )]
        if missing:
            Thread(target=prefetch, name="lake-warmup", daemon=True).start()
        else:
            _warm_lock.release()
    except RuntimeError:
        _warm_lock.release()
