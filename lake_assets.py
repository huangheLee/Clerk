"""Serve a fixed set of Lake assets from the deployment's origin."""
from http.client import HTTPException
from pathlib import Path
import tempfile
import time
from threading import Lock
from urllib.error import URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

import jobs

ALIPAY = "https://gw.alipayobjects.com"
LAKE = ALIPAY + "/render/p/yuyan_npm/@alipay_lakex-doc/1.71.0/umd"
NPM_CDNS = ("https://cdn.jsdelivr.net/npm/", "https://unpkg.com/")
ALLOWED_HOSTS = {"gw.alipayobjects.com", "cdn.jsdelivr.net", "unpkg.com"}
MAX_BYTES = 32 * 1024 * 1024


def npm(path):
    return tuple(base + path for base in NPM_CDNS)


ASSETS = {
    "react.js": npm("react@18.2.0/umd/react.production.min.js"),
    "react-dom.js": npm("react-dom@18.2.0/umd/react-dom.production.min.js"),
    "antd.css": (ALIPAY + "/os/lib/antd/4.24.13/dist/antd.css", *npm("antd@4.24.13/dist/antd.css")),
    "codemirror.js": (ALIPAY + "/render/p/yuyan_v/180020010000005484/7.1.4/CodeMirror.js",),
    "lake.js": (LAKE + "/doc.umd.js",),
    "lake.css": (LAKE + "/doc.css",),
    "turndown.js": npm("turndown@7.2.0/dist/turndown.js"),
    "turndown-gfm.js": npm("turndown-plugin-gfm@1.0.2/dist/turndown-plugin-gfm.js"),
}
_locks = {name: Lock() for name in ASSETS}
_retry_after = {}


class AssetUnavailable(Exception):
    pass


class AssetRedirects(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        parsed = urlsplit(newurl)
        if parsed.scheme != "https" or parsed.netloc not in ALLOWED_HOSTS:
            raise URLError("unexpected editor asset redirect")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def download(url, target):
    request = Request(url, headers={"User-Agent": "Zijing-ASR Lake assets", "Accept-Encoding": "identity"})
    opener = build_opener(AssetRedirects)
    with opener.open(request, timeout=7) as response:
        content_type = response.headers.get_content_type()
        length = response.headers.get("Content-Length", "")
        encoding = response.headers.get("Content-Encoding", "identity")
        if (content_type in {"text/html", "application/json"} or encoding.lower() != "identity"
                or (length.isdecimal() and int(length) > MAX_BYTES)):
            raise ValueError("invalid asset response")
        data = response.read(MAX_BYTES + 1)
    if (not data or len(data) > MAX_BYTES or data.lstrip().startswith(b"<")
            or (length.isdecimal() and len(data) != int(length))):
        raise ValueError("invalid asset body")
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(dir=target.parent, delete=False) as file:
            temporary = Path(file.name)
            file.write(data)
        temporary.replace(target)
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


def get(name):
    # The caller checks membership before building any path or opening a URL.
    target = jobs.DATA / "lake-assets-v1" / name
    if target.is_file():
        return target
    with _locks[name]:
        if target.is_file():
            return target
        if _retry_after.get(name, 0) > time.monotonic():
            raise AssetUnavailable(name)
        target.parent.mkdir(exist_ok=True)
        for url in ASSETS[name]:
            try:
                download(url, target)
                _retry_after.pop(name, None)
                return target
            except (OSError, ValueError, HTTPException):
                continue
        _retry_after[name] = time.monotonic() + 15
        raise AssetUnavailable(name)
