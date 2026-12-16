# 提交与部署

在本仓库完成用户要求的修改后，除非用户另有指示，自动执行以下流程。

1. 运行相关测试和 `git diff --check`，通过后仅提交本次任务的修改。
2. 在主分支执行 `git push origin main`。
3. 推送成功后执行 `sh deploy.sh`。脚本通过 SSH 进入服务器的 `/data/app/zijing-asr`，拉取代码并执行 `docker compose up -d --build`。
4. 核对部署的提交、Web 健康检查和 worker 状态，报告结果。任一步骤失败时先解决问题，再从失败处继续。

SSH 登录目标从本机仓库的 `git config --local zijing.deployTarget` 读取，支持 SSH 主机别名。
