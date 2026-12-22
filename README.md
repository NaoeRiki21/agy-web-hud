# agy-web-hud

在 **Antigravity CLI (`agy`) Remote Control 网页版** 输入框下方，实时显示当前对话的 **Input / Output / Cache / Context** Token 用量（类似 `agy-hud` 状态栏）。

零依赖 Node.js 本地服务 + Tampermonkey 用户脚本。所有数据只在本机 `127.0.0.1` 流转，不联网上传。

```
● 🪙 1.05M tok  94% 缓存 ⏱4:18  |  上下文 8% [██▌▌──────] ~76.4K / 1M     #24 [URL]
```

悬停或点击左侧 **Token 用量** / 右侧 **上下文** 区域，可分别向上弹出独立详单卡片：
- **Token 用量卡片**：总 Token、缓存命中率、5 分钟缓存倒计时（`⏱` 绿 → 黄 → 已过期）、未缓存输入、缓存读取、输出及最近一步明细；
- **上下文已用卡片**：多色分段占比条 + 系统提示词 / 工具定义 / 对话消息 / 工具输出估算拆分。

## 工作原理

- **数据源**：增量读取本地 `~/.gemini/antigravity-cli/brain/<conversation-id>/.system_generated/logs/transcript.jsonl` 中 `PLANNER_RESPONSE` 记录的 `input_tokens` / `cache_read_tokens` / `output_tokens` / `model`。
  - Remote Control 网页走加密 WebChannel/WebRTC，网页端拿不到明文 usage，所以采用本地日志方案。
- **本地服务**：`server.js` 监听 `127.0.0.1:17891`，提供 WebSocket 推送与 HTTP 长轮询（被页面 CSP 拦截 WebSocket 时油猴脚本自动降级）。
- **用户脚本**：同时注入 `antigravity.google.com` 顶层页（负责监听 URL 中的对话 ID 并通过 `postMessage` 传给当前标签页的子帧）和 `antigravity.static.usercontent.goog` 真实 UI iframe（直接把精简状态条嵌在输入框卡片正下方，零遮挡）。`URL / AUTO` 按钮切换「跟随当前网页对话 / 本机最新活跃对话」。

> 仅适用于 `agy` 与浏览器在**同一台机器**上；对话在远端主机运行时本机没有日志，HUD 会提示无本地日志。

## 安装

要求：Node.js 18+（使用内置模块，无需 `npm install`）、Chrome + Tampermonkey。

1. 启动服务：`node server.js`（Windows 可双击 `start-hud.bat`，后台静默运行用 `start-hud-hidden.vbs`，一键配置开机自启运行 `install-autostart.bat`，停止用 `stop-hud.bat`）。
2. Tampermonkey 新建脚本，粘贴 `agy-web-hud.user.js` 并保存；首次访问 `127.0.0.1` 时选择「始终允许」。
3. Chrome 138+ 需在 `chrome://extensions` 里打开 Tampermonkey 的「允许运行用户脚本」。
4. 打开/刷新 `https://antigravity.google.com/` 的 Remote Control 页面。

## 配置

| 环境变量 | 默认 | 说明 |
| --- | --- | --- |
| `AGY_WEB_HUD_PORT` | `17891` | 服务端口（修改后需同步修改脚本内 `SERVER_PORT`） |
| `AGY_DATA_DIR` | 自动探测 | agy 数据目录 |

## 隐私与安全

- 服务仅绑定 `127.0.0.1`，不读取对话正文，只提取 token 计数、模型名、步骤号与对话标题。
- HTTP 接口带 `Access-Control-Allow-Origin: *`，同机其它网页理论上可读取这些统计数据（不含对话内容）。

## 许可证

MIT
