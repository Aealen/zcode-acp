# zcode-acp

**独立的 ACP server**：把本机 ZCode 暴露成标准 ACP v1 agent，任何支持 ACP 的客户端（Zed、Cindy、或其他编排器）都能通过一条 stdio 命令使用 ZCode 的全部能力——会话、流式输出、工具调用、权限审批、MCP 服务器、模型选择。

> 关键发现：ZCode 桌面版自带一个无 GUI 的 **ZCode Protocol stdio server**，入口是
> `<ZCode 安装目录>/resources/glm/zcode.cjs app-server --stdio`（Windows 默认安装示例：
> `%LOCALAPPDATA%\Programs\ZCode\resources\glm\zcode.cjs`）。
> 桌面端自己就是用它拉起 agent 的。zcode-acp 只是在它外面套一层 ACP 翻译。

## 架构

```
任意 ACP client（Zed / Cindy / 自测 client）
        │ stdio JSON-RPC（ACP v1）
        ▼
   zcode-acp.cjs            ← 本项目主入口
        │ stdio NDJSON（ZCode Protocol v1）
        ▼
   zcode.cjs app-server --stdio
        │
        ▼
   ZCode 运行时（工具、模型、会话持久化）
```

- `zcode-acp.cjs`：左边说标准 ACP v1，右边说 ZCode 私有协议，负责会话、prompt、事件、权限、MCP、模型的翻译。不含任何宿主私有逻辑。
- `resolve-zcode.cjs`：ZCode 安装探测（标准位置 + 注册表卸载项兜底）、`app-server` 启动、provider 配置路径兼容。
- `cindy-plugin/`：**宿主适配形式之一**——Cindy 插件包装（manifest、检测上报、打包）。核心协议代码全部在仓库根，包装层不含协议实现。

## 独立使用

前提：本机已安装 ZCode 桌面版（探测不到才需要 `ZCODE_CJS` 显式指定）。

```bash
# 以 ACP server 身份启动（stdio）
node zcode-acp.cjs
```

Zed 等支持自定义 ACP agent 的客户端，把 agent server 命令配成上面的启动命令即可。能力边界：

- 会话、流式输出、工具调用、**权限审批**（`session/request_permission`，客户端会收到审批请求而非静默放行）、**MCP 服务器**（stdio/http，随 `session/new` 传入）、**跨进程 resume** 均为标准 ACP 交互。
- **模型选择 / thinking effort** 走 `configOptions`（`category:'model'` / `category:'thought_level'`）——这是宿主协商约定，支持的客户端会渲染选择器并级联更新，不支持的客户端忽略之，不影响核心会话。
- 权限默认 `build` 模式：每个工具调用都须经客户端批准，不会静默放行。

## 快速开始（开发自测）

```bash
cd M:/Maxon-Project/zcode-acp
npm install

# 手写 client：建会话 → 发真实 prompt → 打印流式输出
node client.mjs --prompt "只回复 OK，不要调用任何工具。"

# 官方 ACP SDK client 做协议级验证
node sdk-client.mjs
```

## 已验证能力

| 能力 | 状态 |
|---|---|
| ACP `initialize` / `session/new` / `session/prompt` | ✅ |
| 流式文本（`model.streaming/text_delta` → `agent_message_chunk`） | ✅ |
| 工具调用（`tool_call` / `tool_call_update`） | ✅ |
| 权限请求（ZCode `interaction/requestPermission` → ACP `session/request_permission`） | ✅ |
| ACP `session/cancel` → ZCode `session/stop` | 已实现，未专项验证 |
| 跨进程 `session/resume` | ✅ |
| MCP 服务器转发（宿主 `mcpServers`，stdio/http 实测） | ✅ |
| 模型选择（`configOptions` + `session/setModel`，真实 ZCode 0.18.4 切换/切回、`thought_level` 级联） | ✅ |
| 官方 SDK `@agentclientprotocol/sdk` 2.15.0 客户端 | ✅ |
| 多轮会话（同一 sessionId 连续 prompt） | 协议支持，未专项验证 |
| SSE 类型 MCP | ZCode 协议支持，未经端到端实测，`initialize` 声明 `false` |

## 适用环境与要求

- **前提：本机已安装 ZCode 桌面版**。
- **Windows**：优先用 ZCode 自带 Electron（`ELECTRON_RUN_AS_NODE=1`）拉起引擎，无需系统 Node。探测顺序：`%LOCALAPPDATA%\Programs\ZCode`、`%LOCALAPPDATA%\ZCode`、`%ProgramFiles%\ZCode`、`%ProgramFiles(x86)%\ZCode`、非标准位置 `C:\Tools\ZCode` 兜底；全部未命中时查询注册表卸载项（HKCU / HKLM / Wow6432Node 三条 `Uninstall` 分支中 `DisplayName` 含 ZCode 的 `InstallLocation`），自定义安装目录也能找到。
- **macOS / Linux**：探测 `/Applications/ZCode.app`、`/opt/ZCode`、`/usr/lib/zcode`；这两个平台通过系统 Node 兜底拉起引擎，要求 `node` 在 PATH 中（未实测）。
- **ZCode 版本**：目前仅在 ZCode **0.18.4** 上验证。ZCode Protocol 是私有协议，ZCode 大版本升级可能需要同步调整本适配层。

## 配置

| 环境变量 | 默认 | 说明 |
|---|---|---|
| `ZCODE_CJS` | 自动探测 | 显式指定 zcode.cjs 路径；未设置时按「适用环境与要求」中的探测顺序查找 |
| `ZCODE_ACP_MODE` | `build` | 传给 `session/create` 的权限模式（build/edit/plan/guarded/yolo） |
| `ZCODE_ACP_MCP` | 关 | 仅影响客户端未提供非空 `mcpServers` 的会话：设为 `1` 时省略字段（ZCode 回落本地 MCP 配置），否则发 `mcpServers: []` |

### Provider 配置路径兼容

启动 ZCode 时会自动探测内置和个人 provider 配置。当前桌面安装布局中的 `resources/config/provider/zcode-builtin.json` 会被自动识别并注入 ZCode 子进程；显式设置 `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE` / `ZCODE_PERSONAL_PROVIDER_CONFIG_FILE` 时优先使用显式值。不修改 ZCode 安装目录，也不写入系统环境变量。

## ZCode Protocol 速查

- 传输：stdio，**一行一个 JSON**（NDJSON）；请求 `{id, method, params}`，响应 `{id, result|error}`，通知 `{method, params}`，无 `jsonrpc` 字段。
- 握手 `runtime/capabilities` → `session/create`（快照含 `settings.model.available` / `settings.thoughtLevel.available`）→ `session/subscribe` → `session/send` → `session/stop`。
- 切换：`session/setModel {sessionId, model:{providerId, modelId, options?:{reasoningLevel?}}}`、`session/setThoughtLevel`、`session/setMode`（均返回完整新快照；`setModel` 响应的 `settings.model.available` 被裁剪为仅含当前模型）。
- 事件 `session/event`：`turn.started/completed`、`model.streaming`（text_delta/reasoning_delta/tool_call）、`tool.updated`。
- 必须应答的反向请求：`session/requestRuntimePreferences`、`interaction/requestOfficialMcpAuthHeaders`、`session/readReplyLanguage`。

## 宿主适配：Cindy 插件

`cindy-plugin/` 把同一个 ACP server 包装成 Cindy 本地插件：

- `ghost.json`：manifest（`harnesses[].protocol: "acp"`，入口即根目录 `zcode-acp.cjs`）。
- `main.js`：检测本机 ZCode 并 `PUT /harnesses` 发布可用性与 `models` 列表（`listZCodeModels` 经一次性探测会话从真实快照读取，≤200 条，过滤 disabled）。
- `worker.cjs`：Cindy Node worker，提供 `detect` / `listModels`。
- 打包：`npm run pack:cindy`（核心三文件与包装文件在包内同层扁平布局，`require('./...')` 与仓库根一致），生成 `zcode-acp-<version>.cindy`，拖入 Cindy 窗口或「插件 → 从文件安装」。
- **MCP 协作桥**：Cindy 下发的 `mcpServers`（`cindy_orca` / `orca_worker_bridge`，HTTP 类型）原样白名单转发，ZCode 因此可担任 Cindy 多 Agent 协作的 worker。
- **模型选择契约**：`configOptions` 的 `value` 编码为 `providerId/modelId`（按首个 `/` 分割往返）；切换经 `session/set_config_option`，`options.reasoningLevel` 取目标模型 `reasoning.defaultLevel ?? levels[0]`；`thought_level` 随模型级联重建；`disabledReason` 非空的模型一律滤除；非法 value 返回 `-32602`，ZCode 侧错误（如 `ModelNotFound`）原样透传。

## 测试

| 命令 | 内容 |
|---|---|
| `npm run test:cindy` | 端到端回归：MCP 白名单转发、模型选择与级联、`listZCodeModels`、权限转发、工具调用、跨进程 resume + **真实 ZCode 联调**（模型切换、echo 工具，id 全部取自真实列表） |
| `npm run test:mcp:live` | 真实 ZCode + 本地 stdio/HTTP MCP 全链路联调（需模型可用） |
| `npm run demo` / `npm run demo:sdk` | 对根主入口的手写 / 官方 SDK 客户端冒烟 |
| `npm run pack:cindy` | 打包 Cindy 插件 |

## 已知缺口

- 每个 ACP 进程只起一个 app-server；多会话复用同一个 app-server。
- 为兼容 stable 客户端，`tool_call` 未带 `rawInput` / `rawOutput`（完整 v1 schema 支持）。
- `session/load` 分支存在但未回放历史（`initialize` 声明 `loadSession: false`，宿主走 `session/resume`）。
- MCP：客户端非空清单优先转发；空/缺省时默认 `mcpServers: []`（`ZCODE_ACP_MCP=1` 则省略）；该 ZCode 版本 `[]` 与省略字段语义相同，**不保证关闭本机 MCP**。

## Orca 接入现状

- Orca 当前版本的插件贡献点里，`agentHarnesses`（把新 agent 当数据声明）还是 **Planned**，不能直接加自定义 ACP agent。
- 可行路径：发布到 ACP Registry，或 fork Orca 加一个 `zcode-acp` launch spec。

## 文件

- `zcode-acp.cjs`：主入口，ACP v1 ↔ ZCode Protocol 翻译层（会话/流式/工具/权限/MCP/模型）。
- `resolve-zcode.cjs`：ZCode 安装探测（标准位置 + 注册表兜底）、app-server 启动、provider 路径兼容、`listZCodeModels` 探测。
- `model-value.cjs`：模型 value 编码/解析（`providerId/modelId`）。
- `client.mjs` / `sdk-client.mjs`：手写 / 官方 SDK 自测 client。
- `cindy-plugin/`：Cindy 宿主包装（`ghost.json`、`main.js`、`worker.cjs`、`locales/`）。
- `test-cindy-acp.mjs` / `test-mcp-live.mjs`：端到端回归 / 真实 MCP 联调。
- `pack-cindy.mjs`：零依赖 `.cindy` 打包脚本。
- `probe-app-server.mjs` / `probe-session.mjs`：协议探针，保留作参考。

## 参考

- ACP：<https://agentclientprotocol.com>
- Orca ACP 适配参考：`stablyai/orca` 的 `src/main/acp/`、`src/main/dsh/dsh-acp-launch-spec.ts`
