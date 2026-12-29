# NPU 资源看板

四台共享服务器的实时状态和用卡登记。团队名称由登记人填写。登记到期后自动释放，提交登记的浏览器可提前释放或延长时间。可登记单卡、多卡或整机。登记用于协调使用。

## 构建与测试

需要 Node.js 22 和 Python 3。

```sh
npm run build
npm test
python3 tests/collector_test.py
```

前端只有一份，即仓库根目录的 `index.html`。GitHub Pages 直接发布它，`npm run build` 也会把它打包进 Worker 供 Sites 在 `/` 提供。页面内联样式和脚本，修改后须重新计算 `<meta http-equiv="Content-Security-Policy">` 中的两个 sha256 哈希。

`dist/server/index.js` 是 Sites 的 Worker 入口。数据库绑定为 `DB`，SQL 迁移在 `drizzle/` 下。每台机器在 Sites 的环境变量中使用独立的 `COLLECTOR_TOKEN_1` 至 `COLLECTOR_TOKEN_5`。公开接口 `GET /api/board` 只返回机器 IP、指标和团队登记，机器编号 1 至 5 依次对应 `worker.mjs` 中 `MACHINE_HOSTS` 的五个 IP。

使用记录和使用统计保存在服务端，所有访问者看到的一致。`GET /api/activity` 返回最近 200 条记录：登记、续期、释放由对应请求写入，到期释放在清理过期登记时补记，任务启停和机器中断、恢复在机器上报时与上一份快照对比得出。每次上报还按分钟写入一条利用率采样，`GET /api/usage?from=<毫秒>&to=<毫秒>` 按 30 分钟时段汇总某一天（页面传入本地零点）的采样和登记次数。采样保留 7 天，记录保留 30 天。团队交流消息通过 `GET/POST/DELETE /api/messages` 存取（对应 `drizzle/0007_messages.sql`，内置防刷屏限流，仅发送者所在浏览器可撤回，保留 30 天、展示最近 100 条）。

## 服务器采集

采集脚本只读取主机指标和昇腾设备指标。每台机器的 `/etc/npu-board/collector.env` 中设置 `NPU_BOARD_ENDPOINT` 和 `NPU_BOARD_TOKEN`。上报地址以 `/api/ingest/1` 到 `/api/ingest/4` 结尾。主机配置目录和凭据文件分别使用 0700 和 0600 权限。

采集脚本位于 `/opt/npu-board/collect.py`。用 `systemctl status npu-board-collect.timer` 检查定时器，用 `journalctl -u npu-board-collect.service` 检查上报日志。运行 `python3 /opt/npu-board/collect.py --sample` 可在本机查看一次脱敏采样。

登记时填写姓名，看板公开显示。为兼容旧页面，接口在缺少 `name` 时把 `employee` 字段当作姓名。早期登记存过的工号列仍在数据库中，但不再返回或显示。

## 遥测中转与 GitHub 推送

直传不可达时，支持两种中转方式，中转与站点共用同一组独立的 `RELAY_TOKEN_1` 至 `RELAY_TOKEN_5` 机密值（64 位十六进制），每份快照均带 HMAC-SHA256 签名，密钥不随快照传输：

1. **GitHub 遥测分支（推荐，无需公网端口、无需 Mac）**：在一台可互通全部节点的服务器上运行 `collector/github_publish.py`（配套 `npu-board-github.service` / `.timer`），每 60 秒聚合 5 台节点的本地缓存，写请求之间间隔 1 秒并以单提交孤儿分支强制推送至 `telemetry` 分支的 `metrics.json`（同时附带最近 12 小时签名采样及限流退避）。站点配置 `COLLECTOR_RELAY_URL` 为 `https://api.github.com/repos/<owner>/<repo>/contents/metrics.json?ref=telemetry` 以及只读 `COLLECTOR_RELAY_TOKEN`，即可按需拉取（内置 30 秒节流，180 秒离线判定）。
2. **内网 HTTP 中转**：运行 `collector/relay.py` 和 `npu-board-relay.service`，站点用 `COLLECTOR_RELAY_URL` 读取 `/v1/metrics`。

## Mac 中转与 GitHub Pages

站点前端发布在 [GitHub Pages](https://huangzjun.github.io/Npu_Machine/)，由 Sites API 处理占用登记。Mac 的 `local.npu-board.mac-relay` 用户 LaunchAgent 每 30 秒通过受限 SSH 读取四台机器的脱敏样本并推送到 Sites。Mac 休眠、退出登录或断网期间，后台采集会暂停。

Mac 采集程序使用 `collector/mac/relay.mjs`。各服务器通过缓存定时器生成样本，专用 SSH 账号仅运行 `collector/mac/read_sample.py`。
