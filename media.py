"""Bounded direct-media downloads and audio segmentation."""
import http.client
import ipaddress
import json
import os
import socket
import subprocess
import time
from pathlib import Path
from urllib.parse import quote, urljoin, urlsplit

from asr import ServiceError

SEGMENT_SECONDS = max(1, min(290, int(os.getenv("ASR_SEGMENT_SECONDS", "240"))))
MEDIA_FORMATS = ("aac,aiff,amr,asf,avi,flac,flv,matroska,webm,mov,mp4,m4a,3gp,3g2,"
                 "mj2,mp3,mpeg,mpegts,ogg,rm,w64,wav,wv")


def parse_url(value):
    try:
        if len(value) > 8192 or any(ord(char) < 33 or ord(char) == 127 for char in value):
            raise ValueError
        parsed = urlsplit(value)
        if (parsed.scheme not in {"http", "https"} or not parsed.hostname or parsed.username is not None
                or parsed.port == 0
                or "\\" in parsed.netloc):
            raise ValueError
        return parsed
    except ValueError:
        raise ServiceError("请输入可直接下载媒体的公网 HTTP(S) 链接。") from None


def open_public(parsed):
    port = parsed.port or (443 if parsed.scheme == "https" else 80)
    host = parsed.hostname.encode("idna").decode()
    addresses = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    allowed = []
    for family, kind, proto, _, address in addresses:
        ip = ipaddress.ip_address(address[0])
        ip = getattr(ip, "ipv4_mapped", None) or ip
        if not ip.is_global or ip.is_multicast or ip.is_reserved or getattr(ip, "is_site_local", False):
            raise ServiceError("媒体链接必须指向公网地址。")
        allowed.append((family, kind, proto, address))

    def connect_pinned(_address, timeout, source_address=None):
        for family, kind, proto, address in allowed:
            sock = socket.socket(family, kind, proto)
            try:
                sock.settimeout(timeout)
                sock.connect(address)
                return sock
            except OSError:
                sock.close()
        raise OSError("connection failed")

    client = http.client.HTTPSConnection if parsed.scheme == "https" else http.client.HTTPConnection
    conn = client(host, port, timeout=20)
    conn._create_connection = connect_pinned
    return conn


def download(url, path, byte_limit):
    temporary = path.with_suffix(".download")
    deadline = time.monotonic() + int(os.getenv("DOWNLOAD_TIMEOUT", "7200"))
    try:
        for _ in range(6):
            parsed = parse_url(url)
            conn = open_public(parsed)
            try:
                target = quote(parsed.path or "/", safe="/%:@!$&'()*+,;=-._~")
                if parsed.query:
                    target += "?" + quote(parsed.query, safe="/?%:@!$&'()*+,;=-._~[]")
                conn.request("GET", target, headers={"Accept-Encoding": "identity", "User-Agent": "Zijing-ASR/1.0"})
                with conn.getresponse() as response:
                    location = response.getheader("Location")
                    if response.status in {301, 302, 303, 307, 308} and location:
                        url = urljoin(url, location)
                        continue
                    if response.status != 200:
                        raise ServiceError(f"媒体下载失败（HTTP {response.status}）。")
                    content_type = response.getheader("Content-Type", "").lower()
                    if "text/html" in content_type or "mpegurl" in content_type:
                        raise ServiceError("链接返回网页或播放列表，请提供音视频下载直链。")
                    length = response.getheader("Content-Length", "")
                    if length.isdecimal() and int(length) > byte_limit:
                        raise ServiceError("链接文件超过大小限制。")
                    size = 0
                    with temporary.open("wb") as target_file:
                        while True:
                            chunk = response.read1(1024 ** 2)
                            if not chunk:
                                break
                            size += len(chunk)
                            if size > byte_limit:
                                raise ServiceError("链接文件超过大小限制。")
                            if time.monotonic() > deadline:
                                raise ServiceError("下载链接超时。")
                            target_file.write(chunk)
                    if not size or (length.isdecimal() and size != int(length)):
                        raise ServiceError("媒体下载不完整。")
                    temporary.replace(path)
                    return
            finally:
                conn.close()
        raise ServiceError("媒体链接跳转次数过多。")
    except (OSError, UnicodeError, http.client.HTTPException):
        raise ServiceError("无法下载媒体，请检查链接和来源站点。") from None
    finally:
        temporary.unlink(missing_ok=True)


def run_ffmpeg(arguments, error, timeout=None):
    try:
        subprocess.run(
            ["ffmpeg", "-hide_banner", "-loglevel", "error", "-nostdin", "-y", *arguments],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            timeout=timeout or int(os.getenv("FFMPEG_TIMEOUT", "21600")), check=True,
        )
    except (OSError, subprocess.SubprocessError):
        raise ServiceError(error) from None


def is_video_stream(stream):
    if stream.get("codec_type") != "video" or stream.get("disposition", {}).get("attached_pic"):
        return False
    # MP4/M4A 内嵌封面常不带 attached_pic 标记：单帧图片流按封面处理，不算视频。
    if stream.get("codec_name") in {"mjpeg", "png", "bmp", "gif", "webp"}:
        if stream.get("nb_frames", "N/A") in {"N/A", "0", "1"} or stream.get("avg_frame_rate") == "0/0":
            return False
    return True


def probe(source: Path):
    """读取时长（秒）与是否含视频轨；音频内嵌封面不算视频。"""
    try:
        result = subprocess.run(
            ["ffprobe", "-v", "error", "-show_entries",
             "format=duration:stream=codec_type,codec_name,nb_frames,avg_frame_rate"
             ":stream_disposition=attached_pic",
             "-of", "json", str(source)],
            capture_output=True, text=True, timeout=60, check=True,
        )
        data = json.loads(result.stdout)
        duration = float(data.get("format", {}).get("duration") or 0)
    except (OSError, subprocess.SubprocessError, ValueError, TypeError):
        raise ServiceError("无法读取媒体信息，请检查文件格式。") from None
    video = any(is_video_stream(stream) for stream in data.get("streams", []))
    return duration, video


def cover(source: Path, target: Path, remote=False):
    """提取视频首帧缩略图；先写临时文件再原子替换，避免并发请求互相覆盖。"""
    temporary = target.with_name(f".{target.name}.{os.getpid()}.tmp.jpg")
    try:
        run_ffmpeg(
            ["-protocol_whitelist", "http,https,tcp,tls,file,pipe" if remote else "file,pipe",
             "-format_whitelist", MEDIA_FORMATS,
             "-i", str(source), "-map", "0:v:0", "-frames:v", "1",
             "-vf", "scale=320:-2", "-q:v", "5", str(temporary)],
            "无法提取视频首帧。", timeout=60,
        )
        temporary.replace(target)
    finally:
        temporary.unlink(missing_ok=True)


def segment_flags(folder):
    return ["-f", "segment", "-segment_time", str(SEGMENT_SECONDS),
            "-reset_timestamps", "1", str(folder / "%08d.mp3")]


def segments(source: Path, folder: Path, clip=None):
    clip = clip or {}
    start, end = clip.get("start", 0), clip.get("end")
    seek = ["-ss", str(start)] if start else []
    duration = ["-t", str(end - start)] if end is not None else []
    # QTA is a QuickTime audio container, but its extension is not recognized by FFmpeg.
    input_format = ["-f", "mov"] if source.suffix.lower() == ".qta" else []
    error = "无法读取音轨，请检查媒体格式、文件完整性和截取时间。"
    run_ffmpeg(
        ["-protocol_whitelist", "file,pipe", "-format_whitelist", MEDIA_FORMATS, *seek,
         *input_format, "-i", str(source), *duration, "-map", "0:a:0", "-vn", "-sn", "-dn",
         "-ac", "1", "-ar", "16000", "-c:a", "libmp3lame", "-b:a", "48k",
         *segment_flags(folder)], error,
    )
    result = sorted(folder.glob("*.mp3"))
    # Encoded audio with no input frames can produce only an MP3 header.
    result = [part for part in result if part.stat().st_size > 300]
    if not result:
        raise ServiceError(error)
    return result


def merge_segments(folder, source_parts):
    manifest = folder / "inputs.txt"
    manifest.write_text("".join(f"file {part.relative_to(folder).as_posix()}\n" for part in source_parts),
                        encoding="ascii")
    output = folder / "merged"
    output.mkdir()
    run_ffmpeg(["-protocol_whitelist", "file,pipe", "-f", "concat", "-safe", "1",
                "-i", str(manifest), "-map", "0:a:0", "-c:a", "copy", *segment_flags(output)],
               "无法合并这些媒体的音轨。")
    parts = sorted(output.glob("*.mp3"))
    if not parts:
        raise ServiceError("合并后的媒体没有音轨。")
    return parts
