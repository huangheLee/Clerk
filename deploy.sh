#!/bin/sh
set -eu

target=$(git config --local --get zijing.deployTarget || true)
if [ -z "$target" ]; then
    echo '请先用 git config --local zijing.deployTarget 设置 SSH 部署目标。' >&2
    exit 1
fi

expected=$(git rev-parse HEAD)
if [ "$expected" != "$(git rev-parse origin/main)" ]; then
    echo '本地提交与 origin/main 不一致，请先检查推送结果。' >&2
    exit 1
fi

ssh -o BatchMode=yes -o ConnectTimeout=15 -- "$target" sh -s -- "$expected" <<'REMOTE'
set -eu
cd /data/app/zijing-asr
if [ "$(git branch --show-current)" != main ]; then
    echo '服务器当前分支不是 main，请检查部署目录。' >&2
    exit 1
fi
git pull --ff-only origin main
if [ "$(git rev-parse HEAD)" != "$1" ]; then
    echo '服务器提交与本次推送不一致，请检查远端分支。' >&2
    exit 1
fi
git log -1 --oneline
install -m 0644 deploy/nginx/admin.zijing.org.cn.conf /etc/nginx/conf.d/admin.zijing.org.cn.conf
# 域名已更换为 admin：移除旧 conf，避免重复的 log_format 导致 nginx -t 失败。
# 旧域名的 Host 仍由默认 server（admin conf）兜底转发，过渡期不中断。
rm -f /etc/nginx/conf.d/asr.zijing.org.cn.conf
install -m 0644 deploy/nginx/upload-ip.conf /etc/nginx/conf.d/upload-ip.conf
install -d /etc/letsencrypt/renewal-hooks/deploy
printf '%s\n' '#!/bin/sh' 'systemctl reload nginx' > /etc/letsencrypt/renewal-hooks/deploy/reload-nginx.sh
chmod 0755 /etc/letsencrypt/renewal-hooks/deploy/reload-nginx.sh
if [ -f /data/app/minio/compose.yaml ]; then
    install -m 0644 deploy/nginx/files.zijing.org.cn.conf /etc/nginx/conf.d/files.zijing.org.cn.conf
fi
nginx -t
systemctl reload nginx
docker compose build
docker compose run --rm --no-deps -T web python - <<'PY_STORAGE'
import object_storage as storage
if storage.enabled():
    if not storage.client().bucket_exists(storage.bucket()):
        raise RuntimeError("Prepare the private application bucket using an administrator before deploying")
    print("Private object storage ready")
PY_STORAGE
docker compose up -d --build
docker compose ps
docker compose exec -T web python - <<'PY'
import time
from urllib.request import urlopen

for attempt in range(15):
    try:
        with urlopen("http://127.0.0.1:8080/healthz", timeout=3) as response:
            print(response.read().decode())
        break
    except OSError:
        if attempt == 14:
            raise
        time.sleep(2)
PY
docker compose ps --status running --services | grep -x worker
REMOTE
