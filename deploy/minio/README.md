# MinIO 文件存储

- 服务目录：`/data/app/minio`，数据目录：`/data/app/minio/data`。
- 镜像固定为 `minio/minio:RELEASE.2025-04-22T22-12-26Z`。
- S3 地址：`https://files.zijing.org.cn`，控制台：`https://files.zijing.org.cn/console/`。
- 根凭据只放在服务器的 `.env`（权限 0600）；应用使用仅限 `zijing-asr` 私有桶的专用账号（`app-policy.json`），不使用根凭据，不提交凭据。
- 9000/9001 只监听本机，由两层 Nginx 转发；数据桶默认私有。

## 服务安装

将本目录的 `compose.yaml` 放到 `/data/app/minio`，设置 `MINIO_ROOT_USER`、`MINIO_ROOT_PASSWORD`，执行 `docker compose up -d`。
后端 Nginx 使用 `deploy/nginx/files.zijing.org.cn.conf`。
域名入口服务器使用 `deploy/nginx/files.zijing.org.cn.transmit.conf`。
TLS 证书由入口服务器 Certbot webroot 签发，挑战目录 `/var/www/letsencrypt`；`certbot.timer` 定期续期，deploy hook 校验并重载 Nginx。

## 应用接入

在应用服务器 `.env` 中设置 `S3_ENDPOINT=http://host.docker.internal`、`S3_PUBLIC_ENDPOINT=https://files.zijing.org.cn`、`S3_ACCESS_KEY`、`S3_SECRET_KEY`、`S3_BUCKET=zijing-asr`。
部署前创建私有桶。应用容器通过宿主 Nginx 访问 MinIO，浏览器使用外网 HTTPS 临时签名链接。
未设置 `S3_ENDPOINT` 时保持原来的本地存储方式。

## 迁移

`docker compose exec -T web python migrate_storage.py --evict`

逐文件上传、回读并校验 SHA-256；校验成功后删除大文件本地副本。小文件保留本地缓存，全部持久文件均有对象存储副本。
迁移跳过未完成上传、正在处理的任务与临时音轨，保留数据库和锁文件，数据库另做一致性快照上传到私有桶。
迁移前应暂停 worker，结束后重启，并核对对象总数、字节数、文件下载与媒体预览。
数据库及对象索引保留在 `/data/store`，不要删除应用数据卷；索引保存对象大小、时间和校验值，供文件列表及按需取回使用。
重复运行迁移命令可补齐缓存和新增文件，不删除任何远端对象。
