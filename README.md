# agy-web-hud

在 **Antigravity CLI (`agy`) Remote Control 网页版** 输入框下方，实时显示当前对话的 **Input / Output / Cache / Context** Token 用量与 5 分钟缓存倒计时（类似终端 `agy-hud` 状态栏）。

零外部依赖（纯 Node.js 内置模块），所有数据仅在本机流转，绝不联网上传。

```
● 🪙 1.05M tok  94% 缓存 ⏱4:18  |  上下文 8% [██▌▌──────] ~76.4K / 1M     #24 [URL]
```

悬停或点击左侧 **Token 用量** / 右侧 **上下文** 区域，可分别向上弹出独立详单卡片：
- **Token 用量卡片**：总 Token、缓存命中率、5 分钟缓存倒计时（`⏱` 绿 → 黄 → 已过期）、未缓存输入、缓存读取、输出及最近一步明细；
- **上下文已用卡片**：多色分段占比条 + 系统提示词 / 工具定义 / 对话消息 / 工具输出估算拆分。

---

## 方式一（主力）：Web 实时状态条（本地服务 + 油猴插件）

要求：Node.js 18+（零依赖，无需 `npm install`）、Chrome + Tampermonkey。

1. **启动本地服务**：运行 `node server.js`（Windows 可双击 `start-hud.bat`，后台静默运行用 `start-hud-hidden.vbs`，一键配置开机自启运行 `install-autostart.bat`，停止用 `stop-hud.bat`）。
2. **安装油猴脚本**：Tampermonkey 新建脚本，粘贴 `agy-web-hud.user.js` 并保存；首次访问 `127.0.0.1` 时选择「始终允许」。
3. **Chrome 138+ 权限**：在 `chrome://extensions` 里打开 Tampermonkey 的「允许运行用户脚本」。
4. **刷新生效**：打开/刷新 `https://antigravity.google.com/` 的 Remote Control 页面即可在输入框正下方看到状态条。

### 环境变量配置

| 环境变量 | 默认 | 说明 |
| --- | --- | --- |
| `AGY_WEB_HUD_PORT` | `17891` | 本地服务端口（修改后需同步修改脚本内 `SERVER_PORT`） |
| `AGY_DATA_DIR` | 自动探测 | 自定义 `agy` 数据目录（Web 服务与 Skill 均支持） |

> Web 状态条适用于 `agy` 与浏览器在**同一台机器**上；如果对话运行在远端主机（如无头 Linux 服务器）或不想常驻后台进程，可使用下方**方式二（`token-usage` Skill）**。

---

## 方式二（轻量免常驻）：`token-usage` Skill

仓库同时附带了一个零常驻、免浏览器插件的 Antigravity Skill（`skills/token-usage`），跨 Windows / macOS / Linux 与远端主机通用。安装后在任意对话输入 `/token-usage` 或询问“查看当前 token 用量 / 最近几个对话消耗”，即可输出完整账单、上下文分段估算与大额缓存失效诊断。

### 安装（复制到全局技能目录）

- **Windows (PowerShell)**：
  ```powershell
  Copy-Item -Recurse -Force .\skills\token-usage "$env:USERPROFILE\.gemini\config\skills\token-usage"
  ```
- **macOS / Linux**：
  ```bash
  mkdir -p ~/.gemini/config/skills
  cp -r ./skills/token-usage ~/.gemini/config/skills/token-usage
  ```

安装后新开对话即可触发；也可在终端直接运行：

```bash
# 查看当前或最新会话报告
node ~/.gemini/config/skills/token-usage/scripts/inspect-usage.js

# 对比最近 5 个会话的 Token 消耗
node ~/.gemini/config/skills/token-usage/scripts/inspect-usage.js --recent 5

# 查看指定会话 UUID 或输出原始 JSON
node ~/.gemini/config/skills/token-usage/scripts/inspect-usage.js <conversation-id> --json
```

---

## 两种方式对比

| 对比项 | 方式一：Web 实时状态条（主力） | 方式二：`token-usage` Skill |
| --- | --- | --- |
| 展示形式 | 输入框下方常驻实时条 + 5 分钟倒计时 + 悬停详单卡片 | 对话内按需调用 `/token-usage` 输出 Markdown 报告 |
| 常驻后台 / 插件 | 需要本地 `server.js` + Tampermonkey | **不需要**（零常驻、免插件） |
| 远端主机 / 无头 Linux | 仅支持与浏览器同机 | **原生支持**，并附带多会话 `--recent` 对比与缓存失效诊断 |

## 工作原理

- **数据源**：读取本地 `~/.gemini/antigravity-cli/brain/<conversation-id>/.system_generated/logs/transcript.jsonl` 中 `PLANNER_RESPONSE` 记录的 `input_tokens` / `cache_read_tokens` / `output_tokens` / `model`（Remote Control 网页走端到端加密 WebChannel/WebRTC，网页侧不下发明文 usage，因此两种方式均基于本地日志）。
- **Web 实时推送**：`server.js` 仅监听 `127.0.0.1:17891`，按字节增量读取日志，提供原生 WebSocket 推送与 HTTP 长轮询（被页面 CSP 拦截时油猴脚本自动降级）。
- **双帧协同注入**：油猴脚本同时注入 `antigravity.google.com` 顶层页（监听 URL 中的对话 ID 并经 `postMessage` 传给当前标签页的子帧）与 `antigravity.static.usercontent.goog` 真实 UI iframe（直接嵌入输入框卡片正下方，零遮挡）。`URL / AUTO` 按钮可切换「跟随当前网页对话 / 本机最新活跃对话」。

## 隐私与安全

- 所有数据仅在本机流转，绝不联网上传；只统计 token 计数、模型名、步骤号与对话标题，不输出或上传对话正文。
- Web 服务的 HTTP 接口带 `Access-Control-Allow-Origin: *`，同机其它网页理论上可读取 `127.0.0.1:17891` 上的统计数据（不含对话内容）；如完全不想开放本机端口，可只使用方式二的 Skill。

## 许可证

MIT
