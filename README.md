# zcode-acp（PoC，已跑通）

把 **ZCode 变成一个标准 ACP agent**，让 Orca / Cindy / Zed 这类客户端能用 ACP 协议创建会话、发 prompt、收流式输出和工具调用。

> 关键发现：ZCode 桌面版自带一个无 GUI 的 **ZCode Protocol stdio server**，入口是
> `<ZCode 安装目录>/resources/glm/zcode.cjs app-server --stdio`（Windows 默认安装示例：
> `%LOCALAPPDATA%\Programs\ZCode\resources\glm\zcode.cjs`）。
> 桌面端自己就是用它拉起 agent 的。我们只需要在它外面套一层 ACP 翻译。

## 适用环境与要求

- **前提：本机已安装 ZCode 桌面版**。未安装时插件如实上报 `available: false`，Cindy 中不会出现可用引擎。
- **Windows**：优先用 ZCode 自带 Electron（`ELECTRON_RUN_AS_NODE=1`）拉起引擎，无需系统 Node。探测顺序：`%LOCALAPPDATA%\Programs\ZCode`、`%LOCALAPPDATA%\ZCode`、`%ProgramFiles%\ZCode`、`%ProgramFiles(x86)%\ZCode`、非标准位置 `C:\Tools\ZCode` 兜底；全部未命中时查询注册表卸载项（HKCU / HKLM / Wow6432Node 三条 `Uninstall` 分支中 `DisplayName` 含 ZCode 的 `InstallLocation`），自定义安装目录也能找到；仍找不到才上报不可用。
- **macOS / Linux**：探测 `/Applications/ZCode.app`、`/opt/ZCode`、`/usr/lib/zcode`；这两个平台通过系统 Node 兜底拉起引擎，要求 `node` 在 PATH 中（未实测）。
- **ZCode 版本**：目前仅在 ZCode **0.18.4** 上验证。ZCode Protocol 是私有协议，ZCode 大版本升级可能需要同步调整本插件。
- **Cindy 版本**：要求 ≥ 0.1.170（manifest `minCindyVersion`）。
- 权限默认走 Cindy 审批（`build` 模式），不会静默放行任何工具调用。

## 架构

```
ACP client（Orca / Cindy / Zed / 自测 client）
        │ stdio JSON-RPC（ACP v1）
        ▼
   zcode-acp.mjs
        │ stdio NDJSON（ZCode Protocol v1）
        ▼
   zcode.cjs app-server --stdio
        │
        ▼
   ZCode 运行时（工具、模型、会话持久化）
```

- `zcode-acp.mjs`：左边说 ACP，右边说 ZCode Protocol，负责会话、prompt、事件翻译。
- `zcode.cjs`：ZCode CLI 本体（0.18.4），`app-server` 子命令启动常驻 stdio server。
- hooks 只是**可选的旁听通道**，不参与 ACP 主链路。

## 快速开始

```bash
cd M:/Maxon-Project/zcode-acp
npm install

# 自测 client：建会话 → 发真实 prompt → 打印流式输出
node client.mjs --prompt "只回复 OK，不要调用任何工具。"

# 用官方 ACP SDK 的 client 做协议级验证
node sdk-client.mjs
```

`sdk-client.mjs` 的输出（已实测）：

```
INIT {"protocolVersion":1,"agentCapabilities":{...}}
SESSION sess_f388aa5f-...
OK
RESULT {"stopReason":"end_turn"}
```

## 已验证能力

| 能力 | 状态 |
|---|---|
| ACP `initialize` | ✅ |
| ACP `session/new` → ZCode `session/create` | ✅ |
| ACP `session/prompt` → ZCode `session/send` | ✅ |
| 流式文本（`model.streaming/text_delta` → `agent_message_chunk`） | ✅ |
| 工具调用（`tool_call` / `tool_call_update`） | ✅ |
| ACP `session/cancel` → ZCode `session/stop` | 已实现，未专项验证 |
| 官方 SDK `@agentclientprotocol/sdk` 2.15.0 客户端 | ✅ |
| 多轮会话（同一 sessionId 连续 prompt） | 协议支持，未专项验证 |
| `session/load` / resume | ❌ 未实现（独立 PoC 版）；Cindy 插件版已实现 resume |
| 权限请求（ACP `session/request_permission`） | ❌ 未实现（独立 PoC 版）；Cindy 插件版已实现 |
| MCP 服务器（Cindy 插件） | ✅ 转发宿主 `mcpServers`（stdio/http 实测，见下文） |

## ZCode Protocol 速查

- 传输：stdio，**一行一个 JSON**（NDJSON）。
- 消息：请求 `{id, method, params}`；响应 `{id, result}` / `{id, error}`；通知 `{method, params}`。没有 `jsonrpc` 字段。
- 握手：`runtime/capabilities`，返回能力集。
- 会话：
  - `session/create`：`{workspace:{workspacePath, workspaceKey}, mode, mcpServers?}` → `result.session.sessionId`
  - `session/subscribe`：`{sessionId, deliveryKind:"desktop-continuous", includeSnapshot}` → `{eventSeq, events}`
  - `session/send`：`{sessionId, content}` → `{accepted:true, stateRevision}`
  - `session/stop`：`{sessionId}`
- 事件：`session/event` 通知，`params.type` + `params.payload`。
  - `turn.started` / `turn.completed`
  - `model.streaming`：`text_delta` / `reasoning_delta` / `tool_call`
  - `tool.updated`：`scheduled` / `started` / `result`
- 服务端会反向请求客户端，必须应答：
  - `session/requestRuntimePreferences` → `{nativeSearchEnhancementsEnabled:true}`
  - `interaction/requestOfficialMcpAuthHeaders` → `{headers:{}}`
  - `session/readReplyLanguage` → `{language:null}`

## 配置

| 环境变量 | 默认 | 说明 |
|---|---|---|
| `ZCODE_CJS` | 自动探测 | 显式指定 zcode.cjs 路径；未设置时按「适用环境与要求」中的探测顺序查找 |
| `ZCODE_ACP_MODE` | `yolo`（独立版）；Cindy 插件版默认 `build` | 传给 `session/create` 的权限模式 |
| `ZCODE_ACP_MCP` | 关 | 仅影响宿主未提供非空 `mcpServers` 的会话：设为 `1` 时省略字段（ZCode 回落本地 MCP 配置），否则发 `mcpServers: []` |
| `ZCODE_ACP_HOOK_PORT` | `47831` | hooks 旁听 HTTP 端口 |

### Provider 配置路径兼容

Cindy 插件启动 ZCode 时会自动探测内置和个人 provider 配置。当前桌面安装布局中的 `resources/config/provider/zcode-builtin.json` 会被自动识别，并注入到 ZCode 子进程。若显式设置 `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE` 或 `ZCODE_PERSONAL_PROVIDER_CONFIG_FILE`，插件会优先使用显式值。这个兼容逻辑不修改 ZCode 安装目录，也不写入系统环境变量。

### MCP 服务器转发（Cindy 插件）

Cindy 宿主会在 `session/new` / `session/resume` 里下发 `mcpServers`（协作桥固定是 HTTP 类型）。插件从 0.1.1 起把它们转发给 ZCode：

- **转发规则**：ACP `session/new` 与 `session/resume`（含 `session/load`）收到非空 `mcpServers` 数组时，逐字段白名单转换后传给 ZCode 的 `session/create` / `session/resume`。宿主非空清单优先。
  - stdio → `{name, command, args, env}`（ACP stdio 条目不带 `type` 字段）
  - http → `{type:'http', name, url, headers}`
  - sse → `{type:'sse', name, url, headers}`
  - ACP 扩展字段（如 `_meta`）一律丢弃——ZCode 0.18.4 对 server 对象做 `.strict()` 校验，未知字段会被拒绝。
- **空数组与缺省**：宿主下发空数组或不下发时保持原有行为——默认发 `mcpServers: []`；设 `ZCODE_ACP_MCP=1` 则省略字段。注意该 ZCode 版本里 `[]` 与省略字段语义相同（都不注入显式 MCP，回落本地配置解析），**不保证关闭本机 MCP**。
- **能力声明**：`initialize` 返回 `mcpCapabilities: {http:true, sse:false}`。HTTP 已用本地 HTTP MCP 服务实测通过（工具调用、权限转发、end_turn 全链路）；SSE 协议在 ZCode 侧支持但未经端到端实测，声明为 `false`，宿主会据此过滤掉 SSE 类型服务。
- **非法条目**：缺 `name`、http/sse 缺 `url`、stdio 缺 `command` 视为非法，`session/new` 等请求返回明确错误；错误信息只含字段名与服务名，不包含 url/header/env 值。
- **验证**：`node test-mcp-live.mjs`（需真实 ZCode + 模型，未并入 `test:cindy`）会起本地 stdio/HTTP MCP 服务，让 ZCode 实际调用 echo 工具并断言全链路。

## hooks（可选旁听）

hooks 不参与 ACP 主链路，只用于观察桌面端会话：

```bash
node install-hooks.mjs            # 追加 7 个事件，先备份，不动 Orca 的
node install-hooks.mjs --uninstall
```

- 端口 `47831`，只绑定 `127.0.0.1`。
- 事件落在 `~/.zcode-acp/hooks-events.jsonl`。
- hooks 只在**新 session** 生效（或当前会话 `/reload`）。

## 已知缺口

- `session/load` / resume 未实现；ACP 重连后不能恢复旧会话。
- 权限默认 `yolo`，没有把 ZCode 的权限请求翻译成 ACP `session/request_permission`。
- MCP：宿主非空清单优先转发；空/缺省时默认 `mcpServers: []`（`ZCODE_ACP_MCP=1` 则省略）。
- 每个 ACP 进程只起一个 app-server；多会话复用同一个 app-server。
- 为兼容 stable 客户端，`tool_call` 没带 `rawInput` / `rawOutput`（完整 v1 schema 支持，但 SDK stable 入口不收）。
- `session/close` 未接；进程退出时 app-server 一起退出。

## Orca 接入现状

- Orca 当前版本的插件贡献点里，`agentHarnesses`（把新 agent 当数据声明）还是 **Planned**，不能直接加自定义 ACP agent。
- 可行路径：发布到 ACP Registry，或 fork Orca 加一个 `zcode-acp` launch spec（参考 `dsh-acp-launch-spec.ts`）。
- Cindy 支持 ACP 插件，接入成本更低。

## 文件

- `zcode-acp.mjs`：独立版 ACP agent + ZCode Protocol client + hooks HTTP 旁听。
- `client.mjs`：手写 ACP 自测 client。
- `sdk-client.mjs`：官方 SDK 自测 client。
- `cindy-plugin/`：Cindy 本地插件源码（`ghost.json`、`main.js`、`worker.cjs`、`resolve-zcode.cjs`、`zcode-acp.cjs`、`locales/`）。
- `test-cindy-acp.mjs`：模拟 Cindy `AcpSession` 流程的端到端自测（含 `detect`、MCP 白名单转发校验、权限转发 `session/request_permission`、工具调用、跨进程 `session/resume`）。
- `test-mcp-live.mjs`：真实 ZCode 联调脚本，验证 MCP stdio/HTTP 转发全链路（不并入 `test:cindy`）。
- `pack-cindy.mjs`：零依赖打包脚本，生成 `zcode-acp-0.1.3.cindy`。
- `probe-app-server.mjs` / `probe-session.mjs`：协议探针，保留作参考。
- `hook.cmd` / `install-hooks.mjs`：hooks 旁听安装。

## Cindy 插件打包与安装

```bash
cd M:/Maxon-Project/zcode-acp
npm run test:cindy   # 模拟 Cindy 流程端到端验证
npm run pack:cindy   # 生成 zcode-acp-0.1.3.cindy
```

将 `zcode-acp-0.1.3.cindy` 拖入 Cindy 窗口，或在 Cindy 的「插件 → 添加插件 → 从文件安装…」中选中安装。运行日志落在 `~/.zcode-acp/cindy-acp.log`。

## 参考

- ZCode CLI：`C:\Tools\ZCode\resources\glm\zcode.cjs --help`
- ZCode Protocol：`app-server` 子命令，`runtime/capabilities` 握手
- ACP：<https://agentclientprotocol.com>
- Orca ACP 适配参考：`stablyai/orca` 的 `src/main/acp/`、`src/main/dsh/dsh-acp-launch-spec.ts`
