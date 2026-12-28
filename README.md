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
- 标准 ACP `session/list`、`session/set_mode`（`modes` 宣告 + `current_mode_update`）、`session/update` 跟进（`available_commands_update` / `plan` / `usage_update` / `session_info_update` / `config_option_update` / `current_mode_update`）、反向请求 `interaction/requestUserInput` → `elicitation/create`（需客户端宣告 `elicitation.form`）均已实现；`additionalDirectories`、`systemPrompt`（`append`，首次 prompt 前缀模拟）见「标准 ACP 方法、事件推送与能力边界」。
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
| 工具调用（`tool_call` / `tool_call_update`，含 `rawInput` / `rawOutput`） | ✅ |
| 权限请求（ZCode `interaction/requestPermission` → ACP `session/request_permission`） | ✅ |
| ACP `session/cancel` → ZCode `session/stop` | 已实现，未专项验证 |
| 跨进程 `session/resume`（不回放历史） | ✅ |
| `session/load` 历史回放（文本 + 工具调用，假 CLI 回归）；`session/resume` 默认不回放，需显式扩展开关 | ✅ |
| 标准 ACP `session/list`（白名单映射、`cwd` 过滤；无分页，传 `cursor` 返回 `-32602`） | ✅（假 CLI 回归） |
| 标准 ACP `session/set_mode`（`modes` 宣告 + `current_mode_update` / `config_option_update`） | ✅（假 CLI 回归） |
| `session/update` 跟进：`available_commands_update` / `plan` / `usage_update` / `session_info_update` / `config_option_update` / `current_mode_update` | ✅（假 CLI 回归；真实 ZCode 未专项验证） |
| 反向请求 `interaction/requestUserInput` → ACP `elicitation/create`（客户端宣告 `elicitation.form` 时） | ✅（假 CLI 回归；真实 ZCode 未专项验证） |
| `additionalDirectories` 透传；`systemPrompt`（仅 `append`，首次 prompt 前缀模拟） | ✅（假 CLI 回归） |
| 同会话并发 `session/prompt` 保护（已有 turn 进行中返回 `-32603`，不覆盖 pending） | ✅（假 CLI 回归） |
| 扩展方法 `zcode/listSessions`（白名单过滤、`sessionIds`/`limit`/workspace 字段，假 CLI 回归） | ✅ |
| ZCode 原生扩展 `zcode/*`（fork/compact/messages/events/usage/usageStats/subagents/goal/todos/cancelBackgroundTask/mcpList/mcpReadResource/mcpTrust/provider*；严格参数白名单、错误透传、返回白名单） | 已实现（0.2.2 新增，回归/真实联调由测试阶段覆盖） |
| `session/set_title` / `session/delete` | ❌ ZCode Protocol 无 rename/delete API；未宣告能力，显式 `-32601` |
| MCP 服务器转发（宿主 `mcpServers`，stdio/http 实测） | ✅ |
| 模型选择（`configOptions` + `session/setModel`，真实 ZCode 0.18.4 切换/切回、`thought_level` 级联） | ✅ |
| 官方 SDK `@agentclientprotocol/sdk` 2.15.0 客户端 | ✅ |
| 多轮会话（同一 sessionId 连续 prompt） | 协议支持，未专项验证 |
| prompt 多模态（`image` / `audio` / `embeddedContext`） | ❌ 保持 `false`（未验证能力不宣告，见「标准 ACP 方法、事件推送与能力边界」） |
| SSE 类型 MCP | ZCode 协议支持，未经端到端实测，`initialize` 声明 `false` |

## 适用环境与要求

- **前提：本机已安装 ZCode 桌面版**。
- **Windows**：优先用 ZCode 自带 Electron（`ELECTRON_RUN_AS_NODE=1`）拉起引擎，无需系统 Node。探测顺序：`%LOCALAPPDATA%\Programs\ZCode`、`%LOCALAPPDATA%\ZCode`、`%ProgramFiles%\ZCode`、`%ProgramFiles(x86)%\ZCode`、非标准位置 `C:\Tools\ZCode` 兜底；全部未命中时查询注册表卸载项（HKCU / HKLM / Wow6432Node 三条 `Uninstall` 分支中 `DisplayName` 含 ZCode 的 `InstallLocation`），自定义安装目录也能找到。
- **macOS / Linux**：探测 `/Applications/ZCode.app`、`/opt/ZCode`、`/usr/lib/zcode`；这两个平台通过系统 Node 兜底拉起引擎，要求 `node` 在 PATH 中（未实测）。
- **ZCode 版本**：已在 ZCode **0.18.4** 与 **0.21.1** 上核实协议契约（含 `session/fork`、`workspace/generateText`、`toolAllowlist`、`titleGenerationEnabled`）。ZCode Protocol 是私有协议，ZCode 大版本升级可能需要同步调整本适配层；`runtime/capabilities` 不返回方法清单，方法缺席表为人工维护，升级后需重新核实。

## 配置

| 环境变量 | 默认 | 说明 |
|---|---|---|
| `ZCODE_CJS` | 自动探测 | 显式指定 zcode.cjs 路径；未设置时按「适用环境与要求」中的探测顺序查找 |
| `ZCODE_ACP_MODE` | `build` | 传给 `session/create` 的权限模式（build/edit/plan/guarded/yolo） |
| `ZCODE_ACP_MCP` | 关 | 仅影响客户端未提供非空 `mcpServers` 的会话：设为 `1` 时省略字段（ZCode 回落本地 MCP 配置），否则发 `mcpServers: []` |
| `ZCODE_ACP_RESUME_REPLAY` | 关 | 仅当设为 `1` 时允许 `session/resume` 回放历史（显式扩展，偏离 ACP v1 规范；详见「会话信息」小节） |
| `ZCODE_ACP_TITLE_GENERATION` | 关 | 设为 `1` 时恢复 ZCode 自带的会话标题生成（每个 interactive 会话首轮后用会话模型额外调一次）；默认关闭，`session/new` 传 `titleGenerationEnabled: false`。请求级 `_meta.zcode.titleGenerationEnabled` 优先 |

### Provider 配置路径兼容

启动 ZCode 时会自动探测内置和个人 provider 配置。当前桌面安装布局中的 `resources/config/provider/zcode-builtin.json` 会被自动识别并注入 ZCode 子进程；显式设置 `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE` / `ZCODE_PERSONAL_PROVIDER_CONFIG_FILE` 时优先使用显式值。不修改 ZCode 安装目录，也不写入系统环境变量。

## 会话信息（历史回放与会话列表）

### 能力声明（`initialize`）

`initialize` 响应：

- `agentInfo`：`{ name: 'zcode-acp', title: 'ZCode', version: '0.2.3' }`。
- `agentCapabilities.loadSession: true`：声明支持 ACP v1 标准的加载会话能力。
- `agentCapabilities.promptCapabilities`：`{ image: false, audio: false, embeddedContext: false }`——仅基线 `text` / `resource_link`（及 `resource` 内嵌文本），多模态未验证、不宣告。
- `agentCapabilities.mcpCapabilities`：`{ http: true, sse: false }`。
- `agentCapabilities.sessionCapabilities`：
  - `list: {}` → 标准 ACP `session/list`（见下）。
  - `resume: {}` → `session/resume`；`close: {}` → `session/close`。
  - `additionalDirectories: {}` → `session/new` / `session/load` / `session/resume` 的 `additionalDirectories` 透传。
  - `systemPrompt: {}` → `session/new` / `session/load` / `session/resume` 的 `systemPrompt`，仅 `append` 模式（语义见「标准 ACP 方法、事件推送与能力边界」）。
  - `fork: {}` / `rewind: {}` → unstable ACP `session/fork` / `session/rewind`，基于每轮完成的 cursor 与 ZCode `session/fork`（见「ACP cursors」）。`cursor_update` 只发给声明 `clientCapabilities.session.cursors` 的客户端，`session_rewound` 只发给声明 `clientCapabilities.session.rewind` 的客户端。
  - **未宣告** `delete` / `title`：ZCode app-server 协议无重命名/删除会话 API（对应方法显式返回 `-32601`，见「已知缺口」）。
- 顶层 `_meta`：`{ zcode: { sessionListSupported: true, extensionVersion: 1, extensions: {...}, unavailable: {...} } }`：
  - `extensions`：`zcode/*` 扩展方法清单（方法名 → `{ available: true, zcodeMethod }`；`zcode/listSessions` 兼容保留；派生方法 `zcode/sessionTodos` 为 `{ available: true, derivedFrom: 'session/read', note }`），与实现和下方「ZCode 原生扩展方法」表一致。
  - `unavailable`：ZCode app-server 协议不存在的原生方法及原因（`todo/*`、`session/setTitle`、`session/delete`、`session/archive`），不伪造实现；`session/rewind` 不在其中（已基于 fork 实现）。文案不绑定具体 ZCode 版本。

### 历史回放（`session/load`；`session/resume` 默认不回放）

- **ACP v1 语义**：按 ACP 规范，`session/load` 通过 `session/update` 在响应前回放整段历史；`session/resume` 是「恢复会话上下文但不返回历史消息」（`ResumeSessionRequest`："Resumes an existing session without returning previous messages (unlike `session/load`)"）。因此 zcode-acp **只对 `session/load` 调用 ZCode `session/read` 并回放历史**；`session/resume` 默认不回放任何 `session/update`，只恢复会话上下文并返回 `configOptions`。
- **显式扩展开关（偏离 ACP 规范的 opt-in）**：若宿主确实依赖 resume 同时回放历史，可显式请求 `session/resume` 的 `params._meta.zcode.replayHistory = true`，或设置环境变量 `ZCODE_ACP_RESUME_REPLAY=1`；启用后 resume 与 load 的路径/映射完全一致（在响应前回放）。不启用时行为严格符合 ACP v1。按规范需要历史的宿主应改走 `session/load`。
- 两条方法恢复路径相同（仅在是否回放上有上述区别）：ZCode `session/resume` 成功 → `session/subscribe` 订阅实时事件 →（`session/load` 或显式 opt-in 时）调用 ZCode `session/read { sessionId }` 读取快照 → 在向 ACP 返回响应**之前**，按时间顺序通过 `session/update` 通知回放快照 `messages`。
- 回放映射（文本只取 `parts[].text`，不读取 `info.metadata.inputIntent` 等副本字段，避免重复）：

  | ZCode 快照 | ACP `session/update` |
  |---|---|
  | 可见用户消息（`role: user`）的 `parts[type=text]` | `user_message_chunk`，`content: { type: 'text', text }`，附 `messageId` |
  | 可见助手消息（`role: assistant`）的 `parts[type=text]` | `agent_message_chunk`，`content: { type: 'text', text }`，附 `messageId` |
  | 助手消息的 `parts[type=tool]`（`callId` / `tool` / `state.input` / `state.output` / `state.status` / `state.title` / 可选 `state.error`） | 先 `tool_call`（`toolCallId: callId`、`title: state.title ?? tool`、`name: tool`、`kind`、`status: 'pending'`、`rawInput: state.input`），再 `tool_call_update`（`status`: `completed` / `failed` / `in_progress`、`rawOutput`、`content` 为 `state.output` 或 `state.error` 的文本） |

- 跳过范围：`semantics.uiVisibility` / `transcriptVisibility` 为 `hidden`、`visibility: model-only` 或 `synthetic: true` 的运行时注入消息（`system_reminder`、`todo_reminder`、`background_notification` 等），以及语义 `kind` 非 `user_prompt` / `assistant_response` 的消息；`reasoning`、`step-start`、`step-finish`、`file`、`timeline`、`compaction` 等 part 不回放。各隐藏信号互相独立（任一命中即跳过）。
- `messages` 为空时不发送任何 `session/update`。`session/read` 或回放抛错只记日志（只记计数，不记录消息正文），不阻塞 ACP 响应。
- 说明：`session/load` 按 ACP Loading Sessions 约定在响应前发出历史通知；宿主若在收到响应前丢弃部分通知（例如部分 Cindy 版本对非白名单 `user_message_chunk` / `agent_message_chunk` 的缓冲策略），回放是否展示取决于宿主的消费时机。响应之后的实时更新不受影响。

### 标准 ACP `session/list`

- 请求 `{ cwd?, cursor? }`：
  - `cwd` 为绝对路径过滤，映射为 ZCode `session/list` 的 `workspace: { workspacePath: cwd, workspaceKey: cwd }`；非字符串/空串返回 `-32602`。
  - 不支持游标分页（ZCode `session/list` 无 `nextCursor`/`total`）；非空 `cursor` 返回 `-32602`，不会静默忽略。
- 响应 `{ sessions: SessionInfo[] }`，逐条映射自 ZCode `session/list`（复用 `pickSessionSummary` 白名单，`traceId`、`titleSource` 等未知字段不透传）：
  - `sessionId` ← `sessionId`；`cwd` ← `workspace.workspacePath`（缺少工作区路径的条目无法满足 ACP 必填 `cwd`，跳过并记录计数，不伪造）；`title?` ← `title`；`updatedAt?` ← `updatedAt`（ZCode 返回毫秒时间戳 number，转为 ISO 8601 string；`zcode/listSessions` 兼容保留原始 number）。
- **50 条上限**：沿用 ZCode 默认（未传 `limit` 最多 50 条，标准 ACP `session/list` 请求无 `limit` 字段）。
- 既有扩展方法 `zcode/listSessions` 保持兼容、字段更宽（见下）。

### 扩展方法 `zcode/listSessions`

- 请求：`zcode/listSessions`，`params` 可省略或为 `{ workspace?, sessionIds?, limit? }`：
  - `workspace`：白名单字段 `workspacePath`（必填）、`workspaceKey`（可省略；缺省时按 ZCode 规则补为 `workspaceIdentity || workspacePath`）、`workspaceIdentity?`、`remoteSessionId?`。仅传 `workspacePath` 会自动补齐 `workspaceKey`，避免触发 ZCode strict schema 的 `-32602`；缺少 `workspacePath` 时返回明确错误。
  - `sessionIds`：字符串数组（忽略空串，最多透传 64 个）；`limit`：正整数。其余字段与未知字段忽略。
- 响应：`{ sessions: [...] }`，每条只保留白名单字段：`sessionId`、`title`、`status`、`mode`、`sessionKind`、`workspace`（仅 `workspaceKey`、`workspacePath`、`workspaceIdentity`、`remoteSessionId`）、`createdAt`、`updatedAt`。ZCode 原始返回中的 `traceId`、`titleSource` 等未知字段（含 `workspace` 内额外字段）与顶层额外字段均不透传。
- **50 条上限**：ZCode 0.18.4 的 `session/list` 在未传 `limit` 时默认最多返回 50 条，响应只有 `sessions` 数组、**没有 total/nextCursor**，不能翻页；需要更多或指定范围时请显式传 `limit` 或 `sessionIds`（`sessionIds` 单次最多 64 个）。
- 其余 `zcode/*` 原生扩展方法（fork/compact/messages/events/usage/usageStats/subagents/goal/todos/cancelBackgroundTask/mcp*/provider*）见「ZCode 原生扩展方法（zcode/*）」。

### 测试跳过语义（SKIP）

真实调用测试（`test-cindy-acp.mjs` 的真实 Bash / 模型切换段与 `test-mcp-live.mjs`）中，`session/prompt` 或 `session/set_config_option` 失败且错误文本（不区分大小写）表明模型不可用时——含 `insufficient` / `balance` / `quota` / `402` / `rate limit` / `余额不足`，或网络/连接失败与模型级错误（如 `ECONNREFUSED`、`Cannot connect to API`、`network_error`、`ModelNotFound`、`model_request_failed` 等）——会从 model configOption 的 `options` 依序换下一个未试过的模型（`session/set_config_option`）后重试，最多尝试 5 个模型。全部失败时输出醒目的 `SKIP: no usable model (...)` 并跳过该真实调用断言（计为跳过，不计为失败）。

防挂死约束（`test-cindy-acp.mjs`、`test-mcp-live.mjs` 与 `test-session-live.mjs` 一致）：

- **单次尝试 90 秒超时**：每个模型的单次 `session/prompt` / `session/set_config_option` 尝试都用 `Promise.race` 限时 90 秒；超时即放弃该模型并进入下一个，不会无限等待挂住的 provider。
- **切换前终止未结束的 turn**：失败/超时后、切换下一个模型之前，先发送 `session/cancel` 终止上一个未完成的 turn 并短暂等待原请求收尾；否则重试的 `session/prompt` 永远等不到 turn 完成。
- **真实调用段整体预算 6 分钟**：所有真实调用段（真实 Bash、跨进程 resume、真实模型切换、MCP 联调两个阶段、会话信息联调）共享 6 分钟预算；预算耗尽时输出醒目的 `SKIP: model fallback budget exceeded` 并跳过该段（算跳过，不 FAIL）。`test-mcp-live.mjs` / `test-session-live.mjs` 的进程级硬超时放宽到 7 分钟，确保预算 SKIP 先于硬超时触发。
- **按 provider 降级与跳过生图模型**：余额不足、限流、鉴权、连接失败、超时等错误视为该 provider（同一端点/账号，model value 首个 `/` 前的 providerId 相同）整体不可用，后续候选会跳过该 provider 的其余模型；每个候选仍计入最多 5 个模型的上限。名称/值含 `image` 或 `生图` 的生图模型不参与纯文本 prompt 的候选轮换，避免把 5 个模型名额耗在同一坏端点上（例如不可达的本地代理含多个模型，而其后的可用 provider 永远轮不到）。`runWithModelFallback`（prompt 重试）与 `switchModelWithFallback`（模型切换回退）共用该判定。
- `test-cindy-acp.mjs` 的假 CLI 段、`listZCodeModels` 与注册表解析器单测不涉及真实模型调用，不受上述 SKIP 影响。

## 标准 ACP 方法、事件推送与能力边界（0.2.2）

### 方法映射

| ACP 方法 | 状态 | ZCode 协议映射 / 说明 |
|---|---|---|
| `initialize` | ✅ | 能力声明见「会话信息 › 能力声明」 |
| `session/new` | ✅ | `session/create`（`cwd` → `workspace`，模式默认 `build` 或 `ZCODE_ACP_MODE`；`additionalDirectories` 透传；`systemPrompt` 见下）；`_meta.zcode.toolAllowlist` / `toolDenylist` 透传（见「工具名单」）；默认传 `titleGenerationEnabled: false`（见「标题生成」）；响应含 `modes` 与 `configOptions` |
| `session/load` | ✅ | `session/resume` + `session/subscribe` + `session/read` 历史回放（回放结束按历史轮次补发 `cursor_update`）；响应含 `modes` 与 `configOptions` |
| `session/resume` | ✅ | `session/resume` + `session/subscribe`（默认不回放，opt-in 见「历史回放」）；响应含 `modes` 与 `configOptions` |
| `session/list` | ✅ | `session/list`（白名单映射；见「标准 ACP `session/list`」） |
| `session/fork` | ✅ unstable | `{sessionId, cursorId?, cwd?}` → ZCode `session/fork`，target 为 cursor 对应轮次的 assistant 消息（ZCode fork **包含**该消息）；无 `cursorId` 时取最新 cursor；无可用 cursor / 未知 cursor / turn 进行中 → `-32602`。返回新 `sessionId` 与其 `modes`/`configOptions`；新会话不继承 cursor；请求中的 `additionalDirectories`/`mcpServers`/`systemPrompt`/`configOptions` 不生效（ZCode fork 继承源会话设置） |
| `session/rewind` | ✅ unstable | `{sessionId, cursorId}`；ZCode 无 rewind RPC，实现为在 cursor 处 fork：**ACP sessionId 不变**，ZCode 原生 id 换成 fork 出的新 id；先取消进行中的 turn；响应前推送 `session_rewound {cursorId}`（仅对声明 `session.rewind` 的客户端）；cursor 之后的 cursor 失效（再引用 → `-32602`）；回退到最新 cursor 为 no-op。**不恢复工作区文件**以外的差异见下文「文件语义」 |
| `session/set_mode` | ✅ | `{sessionId, modeId}` → `session/setMode {sessionId, mode}`；`modeId` 取 `modes.availableModes` 的 id（`default` / `acceptEdits` / `auto` / `plan`）；未知 `modeId` 返回 `-32602`，未知会话返回 `-32002`；响应 `{}`（`SetSessionModeResponse`），随后推送 `current_mode_update` 与 `config_option_update` |
| `session/set_config_option` | ✅ | `model` → `session/setModel`；`mode` → `session/setMode`（保留的 mode 配置项分支，value 必须经 `MODE_OPTIONS` 白名单校验，拒绝 `yolo`/`bypassPermissions` 等未宣告别名与未知字符串）；`thought_level` → `session/setThoughtLevel`（value 必须为当前会话 `thoughtLevels` 中的字符串）。非法值均 `-32602` 且不触达 ZCode。响应带最新 `configOptions`，随后推送 `config_option_update`（模式变化时另推 `current_mode_update`） |
| `session/prompt` | ✅ | `session/send`（每次携带唯一 `inputId` 作为 turn 代际标识）；同会话已有进行中 turn 时直接返回 `-32603`（`data: { reason: 'turn_in_progress', sessionId }`），不覆盖 pending、也不排队；需等待完成或先 `session/cancel` |
| `session/cancel` | ✅ | `session/stop`，立即以 `{ stopReason: 'cancelled' }` 结束本地挂起请求，并把该 turn 的 turnId/inputId 记为 stale：迟到/旧的终态与流式事件按代际丢弃。取消后立即发起新 `session/prompt` 时，若真实 ZCode 的旧 turn 尚在收尾（`session/stop` 需先 await 目标暂停再 abort，`activeAbortController` 在其 finally 才清空），`session/send` 会短暂返回 `-32010`（"A prompt is already running for this session"）；zcode-acp 在取消后 30s 窗口内以同一 content/inputId 按 `50/100/150/250/400/600/800/1000ms` 重试（约 3.35s 有界），耗尽后原样返回错误 |
| `session/close` | ✅ | 清理会话状态与刷新定时器；挂起 turn 按取消处理（`session/stop`）→ `session/close` |
| `session/set_title` | ❌ | 未宣告能力 `sessionCapabilities.title`；显式返回 `-32601` 并说明 ZCode 无重命名 API |
| `session/delete` | ❌ | 未宣告能力 `sessionCapabilities.delete`；显式返回 `-32601` 并说明 ZCode 无删除 API |
| `zcode/listSessions`（扩展） | ✅ | 兼容保留（见上） |
| `zcode/*` 扩展方法（`forkSession` / `compactSession` / `generateText` / `sessionMessages` / `sessionEvents` / `sessionUsage` / `usageStats` / `sessionSubagents` / `sessionGoal` / `sessionTodos` / `cancelBackgroundTask` / `mcpList` / `mcpReadResource` / `mcpTrust` / `providerRefreshRegistry` / `providerTestModelConnectivity` / `providerUpdateAccountConfig`） | ✅ | 映射 ZCode 原生方法（`zcode/sessionTodos` 为 `session/read` 快照派生）；严格参数白名单、错误码透传，详见「ZCode 原生扩展方法（zcode/*）」 |
| ACP 标准 unstable-only：`session/archive`、`session/unarchive`、`session/status`、`session/options`、`providers/*`、`mcp/message` | ❌ | 未作为 ACP 标准方法实现（ZCode 无 archive/status/options/mcp-message 原生方法；`session/fork` 与 `session/rewind` 已实现，见上表） |

### 输入参数：`_meta.zcode` 工具名单、标题生成与 AGENTS.md

- **工具名单**：`session/new` / `session/load` / `session/resume` 可带 `_meta.zcode.toolAllowlist` 与 `_meta.zcode.toolDenylist`（非空字符串数组，各 ≤256 项，自动去重；同名不得同时出现在两表，否则 `-32602`）。原样透传给 ZCode `session/create` / `session/resume`：白名单之外的工具对模型**不可见**（`TOOL_NOT_FOUND`），比 `plan` 模式更硬——`plan` 只改权限判定，白名单改工具集。ZCode 在 create 与 resume 都校验，宿主若在 `session/new` 设置了名单，**`session/load`/`resume` 时需重复携带**，否则限制不再生效。典型用法：只读/审查 worker 传 `['Read','Glob','Grep']`。`_meta` 是 ACP 扩展区，未知键被忽略。
- **标题生成**：ZCode 默认在每个 interactive 会话首轮结束后（首条输入 ≥10 字符时）用**会话模型**额外调一次模型生成标题。zcode-acp 默认传 `titleGenerationEnabled: false` 关闭它（ACP 宿主自己命名会话；省掉每个长任务会话的一次模型调用，标题退回首条输入截断 `first_input`）。恢复方式：环境变量 `ZCODE_ACP_TITLE_GENERATION=1`，或单次请求 `_meta.zcode.titleGenerationEnabled: true`（请求级优先于环境变量）。该字段仅 `session/new` 有效（`session/resume` schema 无此字段）。
- **AGENTS.md 100KB**：ZCode 读取工作目录与 `~/.zcode` 的 `AGENTS.md` 并在 **102400 字节**处**静默截断**，超限部分不加载且无任何提示。zcode-acp 不写这些文件（`systemPrompt` 走 prompt 前缀，见下节），只在 `session/new` / 带 `cwd` 的 `session/load`/`resume` 时检测：超限则写一条 `warning` 到 `~/.zcode-acp/cindy-acp.log`（含路径与字节数），**不阻断**会话创建。ACP `session/prompt` 不受此限制（那是桌面端输入框的校验，不在 app-server 协议层）。

### ACP cursors：`session/fork` 与 `session/rewind`（unstable）

- **能力声明**：`agentCapabilities.sessionCapabilities.fork: {}` 与 `rewind: {}`。客户端侧需声明 `clientCapabilities.session.cursors: {}` 才会收到 `cursor_update`，声明 `clientCapabilities.session.rewind: {}` 才会收到 `session_rewound`；未声明时 cursor 列表仍在服务端维护，带 `cursorId` 的 fork/rewind 照常可用。
- **cursor 粒度**：每个**完成的 turn** 产生一个 cursor，锚在该轮最后一条 assistant 消息之后：`{ sessionUpdate: 'cursor_update', cursorId: 'cur-N', anchor: { type: 'agent_message', messageId, position: 'after' }, capabilities: { fork: {}, rewind: {} } }`。`cursorId` 在会话内单调递增（rewind 不重置），`messageId` 为 ZCode 原生消息 id。`session/load` 回放历史后同样按历史轮次补发 cursor，因此旧会话也能 fork/rewind 到任意历史轮次。失败/取消的 turn 若已有 assistant 消息也会产生 cursor。
- **语义**：fork 到 cursor = 复制该轮（含）及之前的历史为新会话；rewind 到 cursor = 删除该轮之后的历史。要"撤销第 N 轮"，rewind 到第 N-1 轮的 cursor；第 1 轮之前没有 cursor，无法 rewind 到空会话。
- **id 映射**：rewind 后 ACP `sessionId` 不变，zcode-acp 在入口把入站 `sessionId` 转成当前 ZCode 原生 id，在出口（`session/update`、`session/request_permission`、`elicitation/create`）转回 ACP id。**副作用**：每次 rewind 都在 ZCode 存储里留下一个新的原生会话（fork 结果），`session/list` 会同时列出它们；ACP `session/close` 只关闭当前原生会话。
- **文件语义差异（未实测）**：ACP 规定 rewind "不恢复文件"。Orca 的 ZCode 适配 PR（stablyai/orca#41727）报告 ZCode 的 fork 会从 checkpoint 恢复工作区文件到 fork 点——若属实，zcode-acp 的 rewind **可能回滚工作区改动**，比 ACP 定义更强。zcode-acp 侧的联调未覆盖文件操作，此行为**未经本项目验证**；依赖"回退对话但保留文件"的宿主请在 rewind 前自行提交。
- **真实联调**：两轮对话（记 7、记 9）后 rewind 到第 1 轮，再问"记了哪些数字"，模型只答 `7`；fork 到第 1 轮的新会话 `session/load` 只回放第 1 轮。

### 输入参数：`systemPrompt` 与 `additionalDirectories`

- `additionalDirectories`：校验为非空字符串数组、每项为绝对路径、最多 256 项，原样透传给 ZCode `session/create` 与 `session/resume`（`session/load` 走 resume 路径）；非法值返回 `-32602`。`session/list` 未输出 `SessionInfo.additionalDirectories`（ZCode 列表结果不携带该字段）。
- `systemPrompt`：ZCode `session/create` / `session/resume` 的 strict schema **没有** `systemPrompt` 字段（直接转发会 `-32602`）。zcode-acp 只宣告 `append` 模式（`sessionCapabilities.systemPrompt: {}`）：
  - 校验 `{ mode: 'append', content: [{ type: 'text', text }] }`；`override` 等未知模式、非 `text` block、空内容返回 `-32602`。
  - 语义为**模拟**：将 `content` 的 `text` 块按换行拼接，作为该次 `session/new` / `session/resume` / `session/load` 之后**首次 `session/prompt` 的前缀**（与用户文本以 `\n\n` 连接）发送给 ZCode，不是模型级系统指令。`session/send` 失败时保留待用，成功一次后不再重复注入；同一进程内再次 `resume` / `load` 并携带 `systemPrompt` 时，会在该次恢复后的首个 prompt 再次注入。
- 多模态：`promptCapabilities.image / audio / embeddedContext` 保持 `false`。ZCode `session/send` 的 `attachments` 是自由 record（静态分析显示支持 image/pdf 等），但未做端到端验证，按「不宣告未验证能力」原则不开放；`session/prompt` 仅提取 `text`、`resource_link` 与 `resource.resource.text`。

### 反向请求：`interaction/requestUserInput` → `elicitation/create`

- 仅当 ACP 客户端 `initialize` 时宣告 `clientCapabilities.elicitation.form` 后才下发 `elicitation/create`：
  - 请求 `{ sessionId, mode: 'form', message, requestedSchema, toolCallId?, _meta?: { zcode: { requestId?, toolName? } } }`。
  - `message` 取 `prompt`，缺省取首个问题文本或 `'ZCode requests your input.'`。
  - `questions[]` → `requestedSchema`（`type: 'object'`）：
    - 属性 key 为问题文本（重复时追加 ` (2)` 等；ZCode 侧按问题文本回填答案）。
    - `header` → `title`；存在 `header` 时问题文本写入 `description`。
    - 单选项 → `type: 'string'` + `oneOf: [{ const: value, title: label, description?, _meta?: { zcode: { preview } } }]`。ZCode 0.18.4 的 MCP elicitation（A3t）会把普通 string/number/integer 字段包装成哨兵单选项 `{ value: '__zcode_free_text__', label: 'Type your answer' }`，而 b3i 会丢弃该哨兵值；zcode-acp 会过滤该值，不将其暴露为 `oneOf` 枚举，对应属性降级为无 `oneOf` 的自由文本 `type: 'string'`（若真实选项与哨兵并存则保留真实选项）。
    - `multiSelect: true` → `type: 'array'` + `items: { anyOf: [...] }`。
    - 无选项（或选项仅含哨兵）→ 自由文本 `type: 'string'`；`required` 包含全部问题 key。
  - 回答映射回 ZCode：ACP 客户端返回扁平 `content`（按 requestedSchema 属性 key）；zcode-acp 按 ZCode 消费约定包装为 `{ answers: { ...扁平键 }, answer_0..answer_N, answer? }`（`answer_i` 对应问题顺序，`answer` 仅单字段时附带；额外按原始问题文本回填 `answers[questionText]`）——真实 ZCode 的 AskUserQuestion（xel/Cel/Eel）、ExitPlanMode 审批（Tel/Iel）与 MCP elicitation（b3i/_3i）只读取 `content.answers[问题文本]` / `answer_N` / `answer`，扁平键会被忽略。回答值中的 boolean/number 标量（含数组内的标量元素）会先转成字符串（`true`/`false`、有限数字 `String(value)`），以满足 ZCode y3i/b3i 只接受字符串（或字符串数组）的约束；MCP `requestedSchema` 的 integer/number/boolean 字段因此可由 ACP 客户端按原生类型回答，并由 ZCode 按 schema 类型还原。`decline` / `cancel` 原样；未识别 action → `{ action: 'decline', reason }`。
  - 降级：无 `questions` 但带 `schema.requestedSchema`（如 MCP elicitation）时将其作为 `requestedSchema` 透传（回答同样做标量字符串化）；否则生成单字段 `answer` 文本表单。
- 客户端未宣告 `elicitation.form`：**不挂起、不下发 elicitation**，向 ZCode 返回结构化错误 `{ code: -32601, message: '…clientCapabilities.elicitation.form', data: { reason: 'elicitation_unsupported', requestId } }`。
- 未实现 URL 模式（ZCode 请求无 URL 语义）。

### `session/update` 事件推送

| 触发源（ZCode） | ACP `session/update` | 说明 |
|---|---|---|
| `model.streaming` `text_delta` / `reasoning_delta` / `tool_call` | `agent_message_chunk` / `agent_thought_chunk` / `tool_call` | 既有行为 |
| `tool.updated` | `tool_call` / `tool_call_update`（含 `rawInput` / `rawOutput`） | `scheduled`/`started` → `in_progress`；`progress` → `in_progress`（`outputPreview`/tail 作 content 预览）；`result` → `completed`/`failed`；`error` → `failed`（`error` 文本 + `rawOutput`） |
| 快照 `slashCommands` | `available_commands_update`（`availableCommands: [{ name, description, input?: { hint: inputHint } }]`） | 初始快照（`session/new` 在响应后；`session/resume` / `session/load` 在响应前）与刷新变化时推送；列表变为空时清空 |
| 快照 `todos` / `todoGroups` | `plan`（`entries: [{ content, priority, status }]`） | 优先 `todos`，为空则扁平化 `todoGroups[].todos`；状态/优先级规范化到 ACP 枚举 |
| 快照 `runtime.contextUsage { used, size, cost? }` 或 `projection.contextUsed / contextWindow` | `usage_update`（`used`, `size`, `cost?: { amount, currency }`） | 值变化时推送 |
| 快照 `session.title / updatedAt / status`；事件 `session.titleUpdated` | `session_info_update`（`title?`, `updatedAt?`, `_meta?: { zcode: { status } }`） | ACP `SessionInfoUpdate` 无 status 字段，status 仅通过 `_meta.zcode.status` 附带；ZCode 毫秒时间戳 number 转为 ISO 8601 string |
| `set_config_option` / `set_mode` 后；快照模型/模式/思考等级变化；`state.updated` | `config_option_update`（完整 `configOptions`），模式变化时另推 `current_mode_update` | 与响应中 `configOptions` 保持同步 |
| `state.updated` 通知、`session.updated` 事件、`turn.completed` / `turn.failed` | 触发防抖（80ms、单飞合并）`session/read { sessionId, contentProfile: 'index' }` 刷新快照，再按上表按差异推送 | 无 ACP 对应物；`state.updated` 仅对已知会话生效；快照缺字段不覆盖已有值 |

刷新与推送均按差异去重（首次为空/缺字段的快照不推送）；日志只记计数与元数据，不记录消息正文。

`plan` 模式：真实 ZCode 以「底层 base mode + `planEnabled`」执行 plan，快照不携带 `planEnabled`（`session.mode` 仍为 base mode，如 `build`），所以 `session/set_mode` / `session/set_config_option(mode)` 的显式请求值是 `current_mode_update` / `config_option_update` 的权威来源；`session.updated` 事件载荷中的 `mode` / `planEnabled`（带 `previousMode` / `previousPlanEnabled`）用于同步 plan 的进入/退出；后续快照刷新在 plan 生效时不会用 base mode 覆盖已生效的 plan。

### 错误码约定

- `-32602`：参数非法（缺失/未知 `modeId`、非法 `additionalDirectories` / `systemPrompt`、非法 `cursor`、非法模型 value、未知 `configId`）。
- `-32002`：未知会话（`session/set_mode`、`session/set_config_option`、`session/prompt` 等）；`session/resume` / `session/load` 上游失败沿用 `-32002`。
- `-32603`：同会话已有进行中的 turn（`data.reason = 'turn_in_progress'`）、上游执行失败、通用内部错误。
- `-32000`：ACP 协议保留给「需要登录/认证」(auth required)；zcode-acp 不再用该码表示通用错误，避免宿主把额度不足等错误误判为登录失效。
- `-32601`：未实现方法；`session/set_title` / `session/delete` 返回带原因的 `-32601`；客户端未宣告 `elicitation.form` 时对 `requestUserInput` 的错误亦为 `-32601`（带 `data.reason`）。
- ZCode 侧错误信息（如 `ModelNotFound`）透传在 message 中。
- `zcode/*` 扩展方法的错误透传规则：ZCode 数值错误码（如 `-32602` / `-32004` / `-32009` / `-32010` / `-32031` / `-32018` / `-32019`）保留原 `code` / `message` / `data`；字符串错误码（如 `ModelNotFound`）返回 `-32603` + 原始格式化 message（含 code）+ `data.zcodeCode`。参数校验失败统一 `-32602`，未登记的扩展方法名 `-32601`。

## ZCode 原生扩展方法（zcode/*）

`initialize` 的 `_meta.zcode.extensions` 列出全部扩展方法（`extensions[method] = { available: true, zcodeMethod }`；派生方法为 `{ available: true, derivedFrom: 'session/read', note }`）；`_meta.zcode.unavailable` 列出 ZCode Protocol 0.18.4 不存在的原生方法（`todo/*`、`session/setTitle`、`session/delete`、`session/rewind`、`session/archive`），不伪造实现。

### 通用约定

- **方法名与返回**：`zcode/<camelCase>`，请求/响应为标准 JSON-RPC 2.0（单行 NDJSON），`params` 为对象或省略；成功返回 `{ jsonrpc: '2.0', id, result }`，失败返回 `{ jsonrpc: '2.0', id, error: { code, message, data? } }`。
- **严格参数白名单**：每个方法按对应 ZCode `.strict()` schema 逐字段校验；未知字段、缺失必填字段、类型/枚举/范围不符一律在转发前返回 `-32602`（不把未知字段发给 ZCode）。`_meta` 不属于任何扩展方法的参数，传入按未知字段拒绝。`zcode/listSessions` 为兼容保留其历史行为（忽略未知字段）。
- **错误透传**：ZCode 返回的错误原样透传——数值错误码保留 `code` / `message` / `data`；字符串错误码（如 `ModelNotFound`、`InvalidModelRequest`）不是合法 JSON-RPC 数值码，返回 `{ code: -32603, message: 'ModelNotFound: …', data: { zcodeCode: 'ModelNotFound' } }`。
- **返回白名单**：结果按下方字段表重建，ZCode 返回的未知字段一律丢弃。`zcode/forkSession`、`zcode/compactSession`、`zcode/sessionGoal` 的原始结果含完整 `snapshot`，这里**不透传 snapshot**（控制响应体积并避免顺带输出历史消息正文）；需要新会话/会话状态时用标准 `session/load` / `session/resume` 或 `zcode/sessionMessages` / `zcode/sessionTodos`。
- **敏感数据不落日志**：扩展方法参数不写入日志；校验错误只提字段名/枚举，不回显 `url`、`headers`、`env`、`oauth.clientSecret`、MCP `instance.token`、provider 配置内容；ZCode 错误日志只记错误码，不记错误正文。
- 所有扩展方法先等待 `runtime/capabilities` 握手完成再转发；未登记的 `zcode/*` 方法名按 `-32601 method not found` 处理。

### 扩展方法表

| 扩展方法 | ZCode 方法 | 请求参数（严格白名单） | 返回字段（白名单） |
|---|---|---|---|
| `zcode/listSessions` | `session/list` | `{ workspace?, sessionIds?, limit? }`（见「扩展方法 `zcode/listSessions`」，兼容保留：忽略未知字段） | `{ sessions: [...] }`（白名单字段见上） |
| `zcode/forkSession` | `session/fork` | `{ sessionId, target?, expectedRevision? }`；`target` 为 `{kind:'turn',turnIndex}` / `{kind:'message',messageId}` / `{kind:'checkpoint',checkpointId}` / `{kind:'latestCheckpoint'}`（缺省 `latestCheckpoint`）；`expectedRevision` 非负整数 | `{ forkedSessionId, parentSessionId?, targetMessageId?, targetCheckpointId?, response }`（`snapshot` 省略） |
| `zcode/compactSession` | `session/compact` | `{ sessionId, inputId?, instructions?, expectedRevision? }` | `{ response, compact?: { state, inputId?, operationId? } }`（`snapshot` 省略；`state`: `accepted` / `already_running`） |
| `zcode/generateText` | `workspace/generateText` | `{ sessionId, workspacePath?, workspaceKey?, model?, reasoningLevel?, querySource?, operationId?, maxOutputTokens?, prompt? \| messages? }`；`prompt` 与 `messages` **二选一**（否则 `-32602`）；`model` 为 `providerId/modelId`（与 model 配置项 value 同格式），缺省取会话当前模型；`reasoningLevel` 缺省从会话模型目录补齐（ZCode 对该方法**所有模型**都要求 `reasoningLevel`，缺失会被拒）；`messages` 仅接受 `system`/`user`/`assistant` + 文本 `content`（≤256 条，不含 tool 消息/toolCalls）；`workspacePath` 缺省取会话 cwd | `{ text, finishReason?, usage?: { inputTokens, outputTokens, totalTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens } }`。**无会话的单次模型调用**：消耗 token、不创建会话、zcode-acp 自身从不主动调用；适合标题/摘要等辅助任务。`sessionId` 须为已打开会话（`-32002`） |
| `zcode/sessionMessages` | `session/messages` | `{ sessionId, afterMessageId?, limit?, direction? }`；`limit` 正整数，`direction` 为 `forward` / `backward` | `{ messages: [{ info, parts }] }`（内层按 ZCode `Nut`（`info` + `parts`）原样透传，ZCode schema 已 strict） |
| `zcode/sessionEvents` | `session/events` | `{ sessionId, afterSeq?, limit? }`；`afterSeq` 非负整数，`limit` 正整数 | `{ events: [{ eventId, sessionId, turnId?, seq, traceId?, timestamp, deliveryKind?, type, payload }] }` |
| `zcode/sessionUsage` | `session/usage` | `{ sessionId }` | `{ sessionId, totalTokens, inputTokens, outputTokens, reasoningTokens, cacheCreationTokens, cacheReadTokens, modelRequestCount, modelErrorCount, inputBaselineBySource }` |
| `zcode/usageStats` | `usage/stats` | `{ range, timeZone? }`；`range` 为 `all` / `7d` / `30d` | `{ range, generatedAt, timeZone, source, summary, heatmap, dailyModelUsage, models, tools }`（ZCode `qdt` schema；`usage/stats` 是独立于 `session/usage` 的聚合统计接口） |
| `zcode/sessionSubagents` | `session/subagents` | `{ sessionId, endedCursor?, endedLimit? }`；`endedLimit` 1..100（缺省 20） | `{ revision, childSessionIds, running: [...], ended: { total, items: [...], nextCursor? } }`；条目字段 `childSessionId, agentId?, toolCallId?, subagentType, title, summary?, startedAt?, endedAt?, status` |
| `zcode/sessionGoal` | `session/goal` | `{ sessionId, action, inputId?, objective?, expectedRevision? }`；`action` 为 `show` / `set` / `replace` / `pause` / `resume` / `clear` | `{ response, startedTurn? }`（`snapshot` 省略；`action:'show'` 的目标文本在 `response`） |
| `zcode/sessionTodos` | **派生**：`session/read { sessionId, contentProfile: 'index' }` | `{ sessionId }` | `{ sessionId, todos: [{content,status,priority}], todoGroups: [{id,source,goalIteration?,targetId?,startedAt?,updatedAt?,todos:[...]}] }`。ZCode 0.18.4 无 `todo/*` 方法，todos/todoGroups 取自真实快照（非伪造） |
| `zcode/cancelBackgroundTask` | `session/cancelBackgroundTask` | `{ sessionId, taskId }` | `{ cancelled, reason?, status, taskId, snapshot? }`；`snapshot` 白名单字段 `taskId, toolCallId?, toolName?, taskKind?, blocked?, blockedReason?, cancellable?, cancelRequestedAt?, command?, description?, status, pid?, startedAt?, completedAt?, outputPath?, stderrPersistedOutputPath?, stdoutPersistedOutputPath?, outputBytes?, outputTruncated?, outputTail?, stderrBytes?, stderrTail?, stdoutBytes?, stdoutTail?, terminalId?` |
| `zcode/mcpList` | `mcp/list` | `{ workspace, mcpServers?, mode? }`：`workspace` 严格 `{workspacePath, workspaceKey?, workspaceIdentity?, remoteSessionId?}`（`workspacePath` 必填，`workspaceKey` 缺省取 `workspaceIdentity`，否则取 `workspacePath`）；`mcpServers[]` 按 ZCode `Qve`：stdio 条目省略 `type` 且必填 `name, command, args, env`（另有 `scope?, cwd?, isolation?, protocolVersion?, alwaysLoad?, timeoutMs?`）；http/sse 条目 `type` 为 `http` 或 `sse` 且必填 `name, url, headers`（另有 `scope?, oauth?, isolation?, protocolVersion?, alwaysLoad?, timeoutMs?`）；`env`/`headers` 项严格 `{name, value}`；`oauth` 严格 `client_credentials{clientId,clientSecret,clientName?,scope?}` / `authorization_code{clientId?,clientSecret?,clientName?,redirectPath?,scope?}`；`mode`: `connect` / `status`（缺省 `connect`） | `{ statuses: { [serverName]: { status, transport, toolCount, updatedAt, error?, failureKind?, serverRequestId?, protocolEra?, workspaceTrust?: {declarationDigest, sourcePaths, display, trusted, configuredEnabled, transport}, authorization?: {type, authorizationUrl, startedAt} } } }` |
| `zcode/mcpReadResource` | `mcp/readResource` | `{ instance, workspace, sessionId, pluginId, serverName, uri }`；`instance` 严格 `{runtimeId, generation, appIdentity, token}`（`generation` 正整数、`appIdentity` 64 位小写 hex、`token` 非空）；`uri` ≤ 2048 字符；`workspace` 同上 | `{ contents: [{ uri, mimeType?, text?, blob?, _meta? }] }` |
| `zcode/mcpTrust` | `workspace/mcp/trust` | `{ workspace, serverName, declarationDigest, trusted }`；`declarationDigest` 为 64 位小写 hex；`trusted` boolean | `{ accepted, reasonCode? }`（`reasonCode`: `workspace_mcp_declaration_changed` / `workspace_mcp_trust_unavailable`） |
| `zcode/providerRefreshRegistry` | `provider/refreshRegistry` | `{ reason }`（非空字符串） | `{ refreshed }` |
| `zcode/providerTestModelConnectivity` | `provider/testModelConnectivity` | `{ workspace, selection }`；`selection` 严格 `{providerId, modelId, options?: {reasoningLevel?}}` | `{ success }` |
| `zcode/providerUpdateAccountConfig` | `provider/updateAccountConfig` | `{ revision, basedOnZCodeBuiltinRevision, providers, states }`；`revision` / `basedOnZCodeBuiltinRevision` 非空字符串；`providers` 为对象（自由 record 原样透传）；`states` 每项严格 `{availability, entitled, unavailableReason?, current?, connectionKey?, effectiveAt?}`（`availability`: `available`/`pending`/`unavailable`/`unknown`；`entitled` boolean；`unavailableReason`: `not-authenticated`/`not-connected`/`credential-failed`/`not-entitled`；`current` boolean；`connectionKey` string；`effectiveAt` 有限数字） | `{ receivedRevision, providerCount, status }`（`status`: `received` / `unchanged`） |

### 可用性说明（ZCode 0.18.4 与 0.21.1 已核实）

- 上表除 `zcode/sessionTodos` 外均直接映射 ZCode 原生方法；`zcode/sessionTodos` 是唯一派生实现（ZCode 无 `todo/*` 方法，读取 `session/read` 快照中的真实 `todos` / `todoGroups`）。
- `provider/*` 三个扩展在 ZCode 的 provider runtime 未配置时由 ZCode 返回 `-32018`（updateAccountConfig）/ `-32019`（refreshRegistry），按数值错误码原样透传；是否可用取决于本机 ZCode 运行时配置。
- `zcode/forkSession` 的 `-32009`（state revision 不符）、`-32010`（prompt 运行中不可 fork/compact）、`session/goal` pause 等业务错误均按数值错误码原样透传。
- `zcode/generateText` 是 0.21.1 核实的新增映射；ZCode 对该方法所有模型都强制 `reasoningLevel`，由会话模型目录自动补齐，客户端无需知道合法值。
- `_meta.zcode.unavailable` 与「已知缺口」列出的 `todo/*`、`session/setTitle`、`session/delete`、`session/archive` 在 ZCode app-server 协议中不存在（0.18.4 与 0.21.1 均核实），未实现、不伪造成功。`session/rewind` 不在此列：它已基于 `session/fork` 实现（见「ACP cursors」）。ZCode 的 `runtime/capabilities` 只返回 feature flags、不返回方法清单，因此这份缺席清单是人工维护的记录，ZCode 大版本升级后需重新核实。

## ZCode Protocol 速查

- 传输：stdio，**一行一个 JSON**（NDJSON）；请求 `{id, method, params}`，响应 `{id, result|error}`，通知 `{method, params}`，无 `jsonrpc` 字段。
- 握手 `runtime/capabilities` → `session/create`（快照含 `settings.model.available` / `settings.thoughtLevel.available`）→ `session/subscribe` → `session/send` → `session/stop`。
- 切换：`session/setModel {sessionId, model:{providerId, modelId, options?:{reasoningLevel?}}}`、`session/setThoughtLevel`、`session/setMode`（均返回完整新快照；`setModel` 响应的 `settings.model.available` 被裁剪为仅含当前模型）。
- 事件 `session/event`：`turn.started/completed`、`model.streaming`（text_delta/reasoning_delta/tool_call）、`tool.updated`。
- 必须应答的反向请求：`session/requestRuntimePreferences`、`interaction/requestOfficialMcpAuthHeaders`、`session/readReplyLanguage`。

## 宿主适配：Cindy 插件

`cindy-plugin/` 把同一个 ACP server 包装成 Cindy 本地插件：

- `ghost.json`：manifest（`harnesses[].protocol: "acp"`，入口即根目录 `zcode-acp.cjs`，`settingsHtml: "settings.html"`）。
- `main.js`：检测本机 ZCode 并 `PUT /harnesses` 发布可用性与 `models` 列表（`listZCodeModels` 经一次性探测会话从真实快照读取，≤200 条，过滤 disabled；模型列表随条目发布，Cindy 模型选择器才能列出 ZCode 模型）；同时把设置页 `/kv` 的 `defaultModel` 同步给 worker。
- `worker.cjs`：Cindy Node worker，提供 `detect` / `listModels` / `setDefaultModel`；`setDefaultModel` 写入 `~/.zcode-acp/settings.json`（可用 `ZCODE_ACP_SETTINGS_FILE` 覆盖路径）。
- `settings.html` / `settings.js` / `settings.css`：插件详情页自定义设置区——从 `GET /harnesses` 读取 ZCode 模型列表，从 `/kv` 读写 `defaultModel`；保存后通过 BroadcastChannel 通知逻辑页同步到 worker。`zcode-acp.cjs` 在 `session/new` 时读取该设置并在会话创建后通过 `session/setModel` 应用为默认模型（带目标模型 reasoningLevel；模型不可用时记录日志并回退 ZCode 默认模型）。优先级：任务里显式选择的模型 > 插件设置页默认模型 > ZCode 默认模型。
- 打包：`npm run pack:cindy`（核心三文件与包装文件在包内同层扁平布局，`require('./...')` 与仓库根一致），生成 `zcode-acp-<version>.cindy`，拖入 Cindy 窗口或「插件 → 从文件安装」。
- **MCP 协作桥**：Cindy 下发的 `mcpServers`（`cindy_orca` / `orca_worker_bridge`，HTTP 类型）原样白名单转发，ZCode 因此可担任 Cindy 多 Agent 协作的 worker。
- **模型选择契约**：`configOptions` 的 `value` 编码为 `providerId/modelId`（按首个 `/` 分割往返）；存在 provider 分组时 `options` 按 SDK `SessionConfigSelectGroup[]`（`{group, name, options}`）输出，否则扁平 `SessionConfigSelectOption[]`（`group` 不再出现在扁平选项中）；快照无当前模型（`settings.model.current` 可选）时省略整个 model 配置项以保证 `currentValue` 必填；切换经 `session/set_config_option`，`options.reasoningLevel` 取目标模型 `reasoning.defaultLevel ?? levels[0]`；`thought_level` 随模型级联重建；`disabledReason` 非空的模型一律滤除；非法 value 返回 `-32602`，ZCode 侧错误（如 `ModelNotFound`）原样透传。

## 测试

| 命令 | 内容 |
|---|---|
| `npm run test:cindy` | 端到端回归：MCP 白名单转发、模型选择与级联、`listZCodeModels`、权限转发、工具调用、跨进程 resume、标准 `session/list`、`session/set_mode`、`session/update` 事件跟进、`requestUserInput` → `elicitation/create`（含 MCP 哨兵字段与标量字符串化）、`additionalDirectories`/`systemPrompt`、并发 prompt 保护与取消后 `-32010` 重试（延迟 stop 假 CLI）+ **真实 ZCode 联调**（模型切换、echo 工具，id 全部取自真实列表） |
| `npm run test:mcp:live` | 真实 ZCode + 本地 stdio/HTTP MCP 全链路联调（需模型可用） |
| `npm run demo` / `npm run demo:sdk` | 对根主入口的手写 / 官方 SDK 客户端冒烟 |
| `npm run pack:cindy` | 打包 Cindy 插件 |
| `node pack-cindy.mjs --verify <file.cindy>` | 校验 `.cindy` 包：解析 central directory、逐条目 inflate 并做 CRC32 / 长度校验，输出 `VERIFY OK <n> files` 与 SHA-256；任何不匹配 exit 1 |

## 已知缺口

- 每个 ACP 进程只起一个 app-server；多会话复用同一个 app-server。
- `tool_call` / `tool_call_update` 在流式工具事件与 `session/load` 历史回放中均带 `rawInput` / `rawOutput`（与 ACP v1 schema 一致；早期版本「未带」的表述已过时）。
- `session/set_title`、`session/delete`：ZCode app-server 协议无重命名/删除会话方法（0.18.4 与 0.21.1 均核实；仅桌面端 `appControl/*` 与 v4 gateway 有，不属于 stdio 协议），未宣告能力，显式返回 `-32601`。
- unstable ACP 方法 `session/fork` 与 `session/rewind` 已实现（见「ACP cursors」），其边界：fork 不应用请求中的 `additionalDirectories`/`mcpServers`/`systemPrompt`/`configOptions`（ZCode fork 继承源会话）；rewind 不能回到第 1 轮之前；每次 rewind 在 ZCode 存储里留下一个新的原生会话，`session/list` 会同时列出；rewind 是否回滚工作区文件**未实测**。unstable ACP 方法 `session/archive` / `unarchive`、`session/status`、`session/options`、`providers/*`、`mcp/message` 未作为 ACP 标准方法实现（ZCode 无对应原生方法；ZCode 原生 `provider/*` 等通过 `zcode/*` 扩展暴露）。
- `systemPrompt` 为首次 prompt 前缀模拟（仅 `append`、非真实系统指令；`override` 返回 `-32602`），语义详见「标准 ACP 方法、事件推送与能力边界」。
- `promptCapabilities.image / audio / embeddedContext` 保持 `false`：ZCode `session/send` 的 `attachments` 自由 record 尚未端到端验证，不宣告未验证能力；`prompt` 中除 `text` / `resource_link` / `resource` 内嵌文本外的 block 被忽略。
- `session/list` 不支持分页：ZCode 默认最多 50 条且无 `nextCursor`；显式 `cursor` 返回 `-32602`；`SessionInfo.additionalDirectories` 未输出。
- `interaction/requestUserInput` → `elicitation/create` 仅在客户端宣告 `elicitation.form` 时可用；未宣告返回结构化错误；URL 模式未实现；真实 ZCode 运行时未专项验证（假 CLI 回归覆盖，含 A3t 的 `__zcode_free_text__` 哨兵过滤与 MCP `requestedSchema` 标量回答字符串化）。
- 同会话并发 `session/prompt` 直接拒绝（`-32603`）而非排队；每个 prompt 携带唯一 `inputId` 与 turnId 代际标识，`session/cancel`/`close` 后旧 turn 的迟到终态与流式事件按代际丢弃；取消后立即发新 prompt 若命中真实 ZCode 旧 turn 收尾窗口（`session/send` 返回 `-32010`）会以同一 content/inputId 短暂重试（约 3.35s 有界），耗尽或非该窗口错误则原样返回（延迟 stop 的假 CLI 覆盖该窗口）；`session/resume`/`session/load` 重复同一 sessionId 时替换事件处理器并清理旧 pending/刷新定时器，不会重复推送。
- 事件推送（`available_commands_update` / `plan` / `usage_update` / `session_info_update` / `config_option_update` / `current_mode_update`）已由假 CLI 回归覆盖；真实 ZCode 0.18.4 仅做快照/事件字段静态对照，未做专项端到端回归。
- `plan` 模式：真实 ZCode 以 base mode + `planEnabled` 运行，快照不携带 `planEnabled`（`session.mode` 仍为 base mode，仅 `session.updated` 的 SessionModeChanged 载荷携带），zcode-acp 以 `session/set_mode` 的显式请求值与 `session.updated` 事件维护 plan，刷新快照不会覆盖生效中的 plan；对进程启动前已处于 plan 的会话首次 `resume`/`load`，快照只能反映 base mode，需等到下一次模式事件或显式 `session/set_mode` 才识别为 plan。
- `session/load` 在响应前回放快照历史（`session/resume` 默认不回放，偏离规范的 opt-in 开关见上）：仅回放可见对话的文本与工具调用 part；`reasoning`、`file`、`timeline`、`compaction` 等 part 与运行时注入的隐藏消息不回放（详见「会话信息」小节）。
- 扩展方法 `zcode/listSessions` 与全部 `zcode/*` 扩展（`forkSession`、`compactSession`、`generateText`、`sessionMessages`、`sessionEvents`、`sessionUsage`、`usageStats`、`sessionSubagents`、`sessionGoal`、`sessionTodos`、`cancelBackgroundTask`、`mcpList`、`mcpReadResource`、`mcpTrust`、`providerRefreshRegistry`、`providerTestModelConnectivity`、`providerUpdateAccountConfig`）均为 zcode-acp 自有扩展（由 `_meta.zcode.extensions` 声明），不是 ACP 标准方法；标准 `session/list`、`session/fork`、`session/rewind` 已另行提供。
- 扩展方法 `zcode/sessionTodos` 为快照派生（ZCode 0.18.4 无 `todo/*` 方法，读取 `session/read` 快照的 `todos`/`todoGroups`）；`zcode/forkSession` / `compactSession` / `sessionGoal` 不透传结果里的完整 `snapshot`；`zcode/sessionMessages` / `sessionEvents` 的内层消息/事件按 ZCode `Nut`/`g4r` schema 原样透传。
- 扩展方法的新参数校验在转发前执行（未知/缺失/类型不符 → `-32602`）；与 `zcode/listSessions` 的兼容行为不同，新扩展不接受未知字段/`_meta`。`provider/*` 在 ZCode provider runtime 未配置时透传 ZCode 的 `-32018`/`-32019`；`zcode/forkSession`/`compactSession` 等业务错误（`-32009`/`-32010`/`-32031` 等）同样原样透传。
- 扩展方法尚未由真实 ZCode 联调验证（`test:cindy` / `test:session:live` 由测试阶段覆盖）；`zcode/mcpList` 的 stdio 条目按 ZCode strict schema 必须省略 `type` 且提供 `args`/`env`，http/sse 条目必须提供 `headers`；`zcode/mcpReadResource` 的 `instance.token`、`zcode/mcpList` 的 `headers`/`env`/`oauth.clientSecret`、`zcode/providerUpdateAccountConfig` 的 `providers` 内容只透传给 ZCode，不写日志、不回显在错误信息中。
- MCP：客户端非空清单优先转发；空/缺省时默认 `mcpServers: []`（`ZCODE_ACP_MCP=1` 则省略）；该 ZCode 版本 `[]` 与省略字段语义相同，**不保证关闭本机 MCP**。

## Orca 接入现状

- Orca 当前版本的插件贡献点里，`agentHarnesses`（把新 agent 当数据声明）还是 **Planned**，不能直接加自定义 ACP agent。
- 可行路径：发布到 ACP Registry，或 fork Orca 加一个 `zcode-acp` launch spec。

## 文件

- `zcode-acp.cjs`：主入口，ACP v1 ↔ ZCode Protocol 翻译层（会话/流式/工具/权限/MCP/模型 + `zcode/*` 原生扩展方法）。
- `resolve-zcode.cjs`：ZCode 安装探测（标准位置 + 注册表兜底）、app-server 启动、provider 路径兼容、`listZCodeModels` 探测。
- `model-value.cjs`：模型 value 编码/解析（`providerId/modelId`）。
- `client.mjs` / `sdk-client.mjs`：手写 / 官方 SDK 自测 client。
- `cindy-plugin/`：Cindy 宿主包装（`ghost.json`、`main.js`、`worker.cjs`、`locales/`、`assets/`）。`assets/icon.png` 为 H2 Bubble Cat 浅色主题 512×512 图标（manifest `icon` 指向它），`assets/icon-dark.png` 为深色主题版本，`assets/icon*.svg` 为矢量源文件。
- `test-cindy-acp.mjs` / `test-mcp-live.mjs` / `test-session-live.mjs`：端到端回归 / 真实 MCP 联调 / 会话信息联调。
- `pack-cindy.mjs`：零依赖 `.cindy` 打包脚本，附带 `--verify <file>` 完整性校验模式。
- `probe-app-server.mjs` / `probe-session.mjs`：协议探针，保留作参考。

## 参考

- ACP：<https://agentclientprotocol.com>
- Orca ACP 适配参考：`stablyai/orca` 的 `src/main/acp/`、`src/main/dsh/dsh-acp-launch-spec.ts`
