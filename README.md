# agy-web-hud

面向 **Antigravity CLI (`agy`)** 与 **Remote Control 网页版** 的轻量 Token / 缓存 / 上下文用量监控工具（零外部依赖，仅依赖 Node.js 内置模块）。

提供两种按需可选的使用方式，**推荐优先使用内置 Skill（零常驻进程、跨平台通用）**，如需在浏览器输入框下方常驻实时状态条可叠加启用 Web HUD：

| 对比项 | 方案一：`token-usage` Skill（推荐 · 优先） | 方案二：Web 实时状态条（本地服务 + 油猴） |
| --- | --- | --- |
| 常驻后台进程 | **不需要**（按需调用即出报告） | 需要本地运行 `server.js` |
| 浏览器插件 | **不需要** | 需要 Tampermonkey |
| 远端主机 / 无头 Linux | **原生支持**（直接随远端 `agy` 运行） | 仅适用于 `agy` 与浏览器在同一台本机 |
| 适用场景 | 随时输入 `/token-usage` 查详细账单、缓存失效诊断、多会话 `--recent` 对比 | 浏览器输入框正下方常驻 5 分钟缓存倒计时、多色上下文条与悬停详单卡片 |

---

## 方案一（推荐）：安装 `token-usage` Skill

安装后，在任意 Antigravity 对话（含本地 CLI、Remote Control 网页、远端 Linux 主机）中直接输入 `/token-usage` 或询问“看看当前 token 用量 / 缓存命中率 / 最近几个对话消耗”，Agent 会自动读取当前会话 `$ANTIGRAVITY_CONVERSATION_ID` 的本地 `transcript.jsonl` 并输出完整结构化报告。

### 安装（将 `skills/token-usage` 复制到全局技能目录）

- **Windows (PowerShell)**：
  ```powershell
  Copy-Item -Recurse -Force .\skills\token-usage "$env:USERPROFILE\.gemini\config\skills\token-usage"
  ```
- **macOS / Linux**：
  ```bash
  mkdir -p ~/.gemini/config/skills
  cp -r ./skills/token-usage ~/.gemini/config/skills/token-usage
  ```

安装完成后新开对话即可使用。也可在终端直接运行脚本：

```bash
# 查看当前或最新会话报告
node ~/.gemini/config/skills/token-usage/scripts/inspect-usage.js

# 对比最近 5 个会话的 Token 消耗
node ~/.gemini/config/skills/token-usage/scripts/inspect-usage.js --recent 5

# 查看指定会话 UUID 或输出原始 JSON
node ~/.gemini/config/skills/token-usage/scripts/inspect-usage.js <conversation-id> --json
```

### 输出内容示例

- **Token 累计用量**：总计 Token、缓存命中率、5 分钟 Prompt Cache 有效期状态、未缓存输入、缓存读取、输出、最近一步单步明细（`+入 · 缓 · 出`）。
- **上下文已用与分段估算**：进度条与百分比，估算拆分 `系统提示词` / `工具定义` / `对话消息` / `工具输出`。
- **缓存失效诊断**：自动识别大额整段缓存未命中（如切换模型或超时过期导致的重复未缓存输入），并在上下文过高时给出 `/compact` 建议。

---

## 方案二：Remote Control Web 实时状态条（本地服务 + 油猴脚本）

如果你希望在 `https://antigravity.google.com/` 网页端输入框正下方**常驻实时显示**（类似终端 `agy-hud`），可启用本方案：

```
● 🪙 1.05M tok  94% 缓存 ⏱4:18  |  上下文 8% [██▌▌──────] ~76.4K / 1M     #24 [URL]
```

悬停或点击左侧 **Token 用量** / 右侧 **上下文** 区域，可分别向上弹出独立详单卡片：
- **Token 用量卡片**：总 Token、缓存命中率、5 分钟缓存倒计时（`⏱` 绿 → 黄 → 已过期）、未缓存输入、缓存读取、输出及最近一步明细；
- **上下文已用卡片**：多色分段占比条 + 系统提示词 / 工具定义 / 对话消息 / 工具输出估算拆分。

### 安装步骤

要求：Node.js 18+（零依赖，无需 `npm install`）、Chrome + Tampermonkey。

1. **启动本地服务**：运行 `node server.js`（Windows 可双击 `start-hud.bat`，后台静默运行用 `start-hud-hidden.vbs`，一键配置开机自启运行 `install-autostart.bat`，停止用 `stop-hud.bat`）。
2. **安装油猴脚本**：Tampermonkey 新建脚本，粘贴 `agy-web-hud.user.js` 并保存；首次访问 `127.0.0.1` 时选择「始终允许」。
3. **Chrome 138+ 权限**：在 `chrome://extensions` 里打开 Tampermonkey 的「允许运行用户脚本」。
4. **刷新生效**：打开/刷新 `https://antigravity.google.com/` 的 Remote Control 页面。

### 环境变量配置

| 环境变量 | 默认 | 说明 |
| --- | --- | --- |
| `AGY_WEB_HUD_PORT` | `17891` | 本地服务端口（修改后需同步修改脚本内 `SERVER_PORT`） |
| `AGY_DATA_DIR` | 自动探测 | 自定义 `agy` 数据目录（Skill 与 Web 服务均支持） |

---

## 工作原理

- **数据源**：读取本地 `~/.gemini/antigravity-cli/brain/<conversation-id>/.system_generated/logs/transcript.jsonl` 中 `PLANNER_RESPONSE` 记录的 `input_tokens` / `cache_read_tokens` / `output_tokens` / `model`（Remote Control 网页走端到端加密 WebChannel/WebRTC，网页侧不下发明文 usage，因此两种方案均以本地日志为准）。
- **Web 实时推送**：`server.js` 仅监听 `127.0.0.1:17891`，按字节增量读取日志，提供原生 WebSocket 推送与 HTTP 长轮询（被页面 CSP 拦截时油猴脚本自动降级）。
- **双帧协同注入**：油猴脚本同时注入 `antigravity.google.com` 顶层页（监听 URL 中的对话 ID 并经 `postMessage` 传给当前标签页的子帧）与 `antigravity.static.usercontent.goog` 真实 UI iframe（直接嵌入输入框卡片正下方，零遮挡）。`URL / AUTO` 按钮可切换「跟随当前网页对话 / 本机最新活跃对话」。

> Web 状态条仅适用于 `agy` 与浏览器在**同一台机器**上；若对话运行在远端主机（如通过 Remote Control 连接的 Linux 服务器），推荐直接使用**方案一（`token-usage` Skill）**。

## 隐私与安全

- 所有数据仅在本机流转，绝不联网上传；只统计 token 计数、模型名、步骤号与对话标题，不输出或上传对话正文。
- Web 服务的 HTTP 接口带 `Access-Control-Allow-Origin: *`，同机其它网页理论上可读取 `127.0.0.1:17891` 上的统计数据（不含对话内容）；如完全不想开放本机端口，仅使用方案一的 Skill 即可。

## 许可证

MIT
