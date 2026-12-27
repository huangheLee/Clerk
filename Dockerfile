FROM python:3.12-slim-bookworm

ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 DATA_DIR=/data/store
WORKDIR /app

RUN sed -i 's|deb.debian.org|mirrors.tencentyun.com|g' /etc/apt/sources.list.d/debian.sources \
    && apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates ffmpeg libreoffice-writer fonts-noto-cjk zbar-tools \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --system asr \
    && useradd --system --create-home --gid asr asr \
    && install -d -o asr -g asr -m 0700 /data/store

COPY requirements.txt .
# 服务器直连 pypi.org 下载缓慢，使用腾讯云内网 PyPI 镜像加速构建（与服务器 /etc/pip.conf 一致）。
RUN pip install --no-cache-dir -i http://mirrors.tencentyun.com/pypi/simple \
    --trusted-host mirrors.tencentyun.com -r requirements.txt
COPY object_storage.py migrate_storage.py app.py activities.py asr.py document_routes.py document_versions.py documents.py jobs.py lake_assets.py media.py org_routes.py publishing.py reading_audio.py tenancy.py worker.py ./
COPY static ./static

USER asr
EXPOSE 8080
CMD ["gunicorn", "--bind", "0.0.0.0:8080", "--workers", "1", "--threads", "12", "--timeout", "180", "app:app"]
