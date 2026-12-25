# 紫荆转录工作台

手机和电脑均可使用，公网入口配置为 `https://admin.zijing.org.cn`。浏览器可将工作台添加到主屏幕或安装为应用，具体入口随浏览器而异。

## 本机启动

需要 Docker 和 Docker Compose。复制配置并填写 `.env` 中的 `TOKEN_PLAN_API_KEY`。

```bash
cp .env.example .env
docker compose up -d --build
```

在本机访问 `http://127.0.0.1:8080`。Docker 默认在宿主机所有地址发布该端口，修改 `WEB_PORT` 可使用其他端口。需要通过服务器 IP 直接访问时，在 `.env` 设置 `APP_PASSWORD`，并允许客户端访问相应的 TCP 端口。

## 公网部署

将 `admin.zijing.org.cn` 的 DNS 记录指向部署服务器，并确保公网可以访问服务器的 TCP 80 和 443 端口。使用 AAAA 记录时，服务器也需要具备相应的 IPv6 连通性。

在服务器的 `.env` 设置 `TOKEN_PLAN_API_KEY`、`APP_USER` 和 `APP_PASSWORD` 后执行以下命令。Caddy 会为域名签发和续期 HTTPS 证书。网站使用共享的部署账号，访问者可通过任务链接和该账号查看对应任务及结果。

```bash
docker compose -f compose.yaml -f compose.public.yaml up -d --build
docker compose -f compose.yaml -f compose.public.yaml ps
```

如果服务器已有 HTTPS 反向代理，可以使用基础 Compose 文件，把该域名代理到本机的 `127.0.0.1:8080`，同时配置 `APP_PASSWORD`。外层代理需要允许至少 16 MiB 的单次请求体，以接收上传分片。

## 转录、纠错、整理、导出

1. **转录**。上传文件或粘贴音视频下载直链，可以混合添加。每个来源的“截取”支持指定起止秒数和多个拆分时间点。拆出的片段共享原文件，每个片段可以独立输出。用“合并选中”或“合并全部”可按列表顺序拼接音轨，再统一识别。取消勾选“先合并音轨再转录”时，先分别识别，再按组拼接文字。文件名在输出行自定义。
2. **纠错**。从转录结果点“进入纠错”，再运行“识别并纠错”。固定规则及高置信错字会应用到正文并留下记录。疑似识别错误会列在待确认区，可保留原文、接受建议或输入自己的替换词，也可以把替换固化为规则。从查看模式点“编辑”进入编辑模式时会自动重新检测；已存为专有名词、已采纳和已忽略的原文词会作为检测参考保留在各自分页，不再重复列回待确认区。常用词和固定替换可在“词汇与替换规则”中持续维护。词表随站点账号保存在服务器。
3. **整理**。转录完成后，后台默认生成中文、英文、双语、讲稿和笔记。在编辑器底部切换版本。中文或英文原稿会选中对应标签并标注「原稿」。每个版本都能独立编辑和保存，双语稿逐段对照，英文按短段排版。已有文稿打开后会自动补齐，保存正文修改后会重新生成。译稿、讲稿和笔记可按当前版本导出。过去手动生成的独立文档可从「已有整理稿」打开。
4. **导出**。在编辑区保存到平台后，其他设备可从文档库打开同一份文档。文档库和编辑页左栏共用目录，独立整理稿列在原稿下。点击文档在当前浏览器标签页内打开。「导出文档」标题显示文档名。选择底部的文稿标签后，点击 Word（DOCX）、PDF 或 Markdown 下载该版本。Docker 镜像包含 LibreOffice Writer 和 Noto CJK 字体，用于 Word 和 PDF 输出。

单个媒体默认上限 8 GiB，每批总量上限 16 GiB、最多 100 个来源及片段。上传采用 16 MiB 分片，可在当前页面继续上传。提交后可关闭网页。转录进度和结果可通过当前浏览器的任务记录或任务地址查看。下载链接需直接返回媒体文件，支持重定向。支持 iPhone 语音备忘录导出的 `.qta` QuickTime 音频文件。FFmpeg 取第一条音轨，默认每约 4 分钟切分一次，再送到百炼 `qwen-audio-3.0-asr-flash`。可通过 `ASR_SEGMENT_SECONDS` 调整识别段长（1–290 秒）。翻译、纠错和整理默认使用百炼按量计费的 `qwen3.6-plus`，需要为 `TEXT_API_KEY` 单独填写有模型权限的普通百炼 API Key。

接口参见[百炼 Token Plan 语音识别文档](https://help.aliyun.com/zh/model-studio/token-plan-speech-recognition)和[兼容接口接入示例](https://help.aliyun.com/zh/simple-application-server/use-cases/hermes-agent-third-party-model)。

## 文本处理配置及 HTTP 403

在部署服务器的 `.env` 中填写 `TEXT_API_KEY`。默认使用北京地域的按量计费接口 `https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions`。使用业务空间专属接口时，把控制台给出的完整 Chat Completions 地址填入 `TEXT_API_URL`。`TEXT_MODEL` 默认为 `qwen3.6-plus`。

修改配置后，用启动时相同的一组 Compose 文件重新创建服务。HTTP 403 时，页面会显示百炼错误码和请求 ID（如果返回），便于核对模型授权、业务空间或服务开通状态。原始转录只需要原有的语音识别配置。如果页面显示后台处理异常，使用 `docker compose logs --tail=100 worker` 根据页面给出的文档 ID 查找对应堆栈。

参见[百炼 OpenAI 兼容 API](https://help.aliyun.com/zh/model-studio/qwen-api-via-openai-chat-completions/)和[百炼错误码](https://help.aliyun.com/zh/model-studio/error-code-start)。

## 站内语雀 Lake 编辑器

打开任何转录或整理结果，就可在工作台内用语雀 Lake 富文本编辑器修改正文。编辑内容随站内文档保存，Markdown 正文用于纠错、整理和导出，Lake 格式用于重新打开富文本。纠错改动正文后会按新 Markdown 重建编辑内容。

编辑器在独立沙盒内运行。沙盒 iframe 的源是不透明的，浏览器不会缓存它发起的任何子资源，所以编辑器资源改由父页面获取：父页面按 static/lake-editor.js 中的 LAKE_ASSETS 清单拉取一次（同源请求，命中浏览器 24 小时 immutable 缓存），再用 postMessage 把字节交给 iframe，由 static/lake-boot.js 以 blob: 注入样式和脚本；iframe 自己只请求 /editor/lake 页面和 /static/lake-boot.js。刷新时资源不再重复走网络，编辑器就绪时间从数秒降到 1 秒以内。改动资源或清单时必须同步更新 lake_assets.BROWSER_VERSION 和 static/lake-editor.js 里的 LAKE_ASSET_VERSION，测试会校验两者一致。应用也会复用数据卷 gzip 缓存。同域的 /editor/lake-assets/ 由应用获取固定版本的公开资源，首次下载需要应用容器能访问 gw.alipayobjects.com 和提供工具栏图标的 mdn.alipayobjects.com，并能连接 cdn.jsdelivr.net 或 unpkg.com。资源加载失败时会自动切换到 Markdown 编辑，并提示缺失文件。参见 [Lake 嵌入示例](https://github.com/Entity-Now/yuque-rich-text)。

使用 NGINX 时，检查 /editor/lake 的公开响应。此页面应使用应用返回的 frame-ancestors 'self'。如果配置为所有响应额外添加 X-Frame-Options: DENY 或 Content-Security-Policy: frame-ancestors 'none'，请把该规则移出 /editor/lake 的匹配范围。

## 维护

公网部署时，下列命令中的 Compose 调用也应带上 `-f compose.yaml -f compose.public.yaml`。

```bash
docker compose ps
docker compose logs -f web worker
docker compose up -d --build
```

任务队列、媒体、原始转录、词表和平台文档保存在 `asr-data` 卷中。Worker 重启后会接续排队和处理中任务，复用已完成的识别片段。全部输出生成后会清理中间转录文件，保留源媒体和结果文件供任务记录下载。旧版本已清理的源文件会显示为不可下载。管理员可按需备份和清理，日常升级保留数据卷。

验证接口和 FFmpeg 流程时，可在安装了 Python、依赖和 FFmpeg 的环境运行 `python -m unittest discover -s tests -v`。测试替身模拟百炼接口，无需云端密钥。
# Clerk
