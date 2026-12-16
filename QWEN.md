# 紫荆转录工作台 (Zijing ASR)

## 项目概述

紫荆转录工作台是一个基于 Flask 的音视频转写、纠错、整理和导出平台。它支持上传文件或公网下载直链，利用阿里云百炼（Bailian）的语音识别模型（`qwen-audio-3.0-asr-flash`）进行转录，并使用文本模型（默认 `qwen3.6-plus`）进行翻译、纠错和内容整理。

### 核心功能
*   **转录**：支持多种媒体格式，自动提取音轨并分段识别。
*   **纠错**：提供固定规则替换、疑似错误待确认以及基于参考文档的上下文校对。
*   **整理**：自动生成讲稿、笔记、讲义、话题拆分及多语言译文。
*   **导出**：支持 DOCX、PDF、Markdown 和 TXT 格式导出。
*   **站内编辑器**：集成语雀 Lake 富文本编辑器，支持实时保存和版本管理。

### 技术栈
*   **后端**：Python 3.12, Flask, Gunicorn
*   **基础设施**：Docker, Docker Compose, SQLite
*   **AI 服务**：阿里云百炼 (Token Plan & 按量计费)
*   **多媒体处理**：FFmpeg
*   **文档生成**：LibreOffice Writer, Noto CJK 字体

## 目录结构

| 文件/目录 | 说明 |
| :--- | :--- |
| `app.py` | Web 入口，处理认证、路由、静态资源和 API 请求 |
| `worker.py` | 后台任务处理器，负责转录、整理和文档版本生成 |
| `asr.py` | 阿里云百炼 API 客户端封装（语音识别与文本编辑） |
| `jobs.py` | 基于 SQLite 的任务队列与持久化存储 |
| `documents.py` | 文档管理、纠错逻辑及内容整理算法 |
| `document_routes.py` | 文档相关的 HTTP 接口（增删改查、导出、决策） |
| `media.py` | 媒体下载、安全校验及 FFmpeg 音频分段处理 |
| `publishing.py` | Markdown 渲染及 Office/PDF 导出逻辑 |
| `lake_assets.py` | 语雀 Lake 编辑器资源的本地缓存与注入 |
| `compose.yaml` | 基础 Docker 编排配置 |
| `deploy.sh` | 自动化部署脚本（SSH + Git + Docker Compose） |

## 开发与运行

### 环境准备
复制 `.env.example` 为 `.env` 并填写必要的密钥：
```bash
cp .env.example .env
```
*   `TOKEN_PLAN_API_KEY`: 用于语音识别。
*   `TEXT_API_KEY`: 用于翻译、纠错和整理（需使用百炼按量计费 API Key）。

### 启动服务
```bash
docker compose up -d --build
```
访问地址：`http://127.0.0.1:8080`

### 公网部署
1. 设置 `APP_USER` 和 `APP_PASSWORD` 启用 Basic Auth。
2. 确保服务器开放 80/443 端口。
3. 使用 `compose.public.yaml` 启动 Caddy 以自动签发 HTTPS 证书：
   ```bash
   docker compose -f compose.yaml -f compose.public.yaml up -d --build
   ```

### 自动化部署
提交代码后，执行以下命令推送到远端并触发服务器更新：
```bash
git push origin main && sh deploy.sh
```
*注：需先在本地仓库配置 `git config --local zijing.deployTarget <ssh-host>`。*

## 开发规范

*   **代码风格**：遵循 KISS 原则，保持代码简洁。
*   **测试**：修改相关逻辑后，请运行 `python -m unittest discover -s tests -v` 验证。
*   **安全性**：所有对外部输入的解析（URL、文件名、API 响应）均包含严格的安全校验。
*   **持久化**：所有任务数据、媒体文件和文档均保存在 `asr-data` 卷中。

## 常用维护命令

*   查看日志：`docker compose logs -f web worker`
*   重启服务：`docker compose up -d --build`
*   进入容器：`docker compose exec web bash`
