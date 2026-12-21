# DSH Remote 移动协议 v1（草案，实现契约）

> 状态：**v1 冻结**（2026-11-11）。插件端与 App 端都按本文件实现；任何变更先改本文件并通知两端。
> 传输：局域网 / Tailscale HTTP/1.1 + JSON + SSE（Server-Sent Events），无外部运行时依赖。

## 0. 术语

- **Host**：运行 DeepSeek Harness 的电脑；插件 `dsh-remote` 以 Cordis 插件形式跑在 DSH 主进程内。
- **App**：手机端 React Native（Expo）应用，包名 `dev.dsh.remote`。
- **Device**：完成配对的一个 App 实例，持有长期 bearer token。
- **Session**：DSH 会话（`~/.dsh/sessions` 中的一份会话日志），由 Host 端 Agent 驱动。
- **Subscription**：App 对某个 session 打开的实时跟随流，服务端基于 DSH `sessionController.follow()` 实现。

## 1. 发现与配对

### 1.1 Host 启动

插件在 Host 上监听 `0.0.0.0:<port>`（默认 **8790**，可用配置 `port` 覆盖）。监听成功后：

1. 写 `<DSH_HOME>/plugins/dsh-remote/pairing.json`：`{ hostId, hostName, protocol: 1, port, addresses: [...], tailscaleUrl, pairingCode, pairingExpiresAt, updatedAt }`（不含 device token）。
2. 生成 `<DSH_HOME>/plugins/dsh-remote/pairing.png`（二维码）与 `pairing.txt`（便于 CLI 查看/复制）。
3. 通过 `ctx.logger.info` 打印：`dsh remote: http://<tailscale-or-lan-ip>:8790 (pair code 123456)`。
4. 在 loopback 提供配对页：`http://127.0.0.1:8790/pair`（只允许 loopback 访问；显示二维码/验证码/设备列表）。

### 1.2 二维码负载

URI scheme，便于 App 扫码直接解析：

```
dshremote://pair?u=http%3A%2F%2F192.168.1.23%3A8790&c=123456&h=<hostId>&n=<hostName>
```

- `u`：Host 基地址（URL 编码），App 之后再拼 `/v1/...`。检测到 Tailscale IPv4 时优先使用，否则使用局域网地址。
- `alt`：可选备用基地址；Tailscale 为主地址时携带可识别的物理局域网地址，主地址连接失败后尝试。不再写入旧公网隧道地址。
- `c`：一次性配对码（6 位数字，TTL 10 分钟，配对成功即轮换）。
- `h`：hostId（稳定 UUID，用于识别同一台电脑）。
- `n`：可选，Host 显示名。

### 1.3 配对接口

`POST /v1/pair`（无需认证）

```json
{ "code": "123456", "deviceId": "optional-client-generated-uuid", "deviceName": "Pixel 9", "platform": "android", "appVersion": "0.1.0" }
```

成功 `200`：

```json
{
  "protocol": 1,
  "token": "<64-hex device token>",
  "deviceId": "<uuid>",
  "host": { "id": "<hostId>", "name": "DESKTOP-XXX", "platform": "win32", "dshVersion": "0.2.2-rc.1", "pluginVersion": "0.1.0" }
}
```

失败：`401 pairing-invalid` / `429 pairing-locked`（连续 5 次失败锁定 5 分钟）。

### 1.4 鉴权

除 `GET /v1/health`、`POST /v1/pair`、`GET /pair` 外，所有接口要求：

```
Authorization: Bearer <token>
```

SSE 与图片/附件下载额外允许 `?token=<token>`（EventSource 无法自定义 header）。token 持久化在 Host 的 `<DSH_HOME>/plugins/dsh-remote/devices.json`（只存 SHA-256）。

失败统一 `401 unauthorized`。

## 2. 通用约定

- Content-Type：`application/json; charset=utf-8`。
- 时间：毫秒 Unix 时间戳（number）。
- 错误响应：

```json
{ "error": { "code": "session-not-found", "message": "human readable", "details": {} } }
```

错误码：`invalid-argument`、`unauthorized`、`pairing-invalid`、`pairing-locked`、`protocol-unsupported`、`session-not-found`、`session-unavailable`、`stream-unavailable`、`approval-gone`、`rate-limited`、`internal`。
- 幂等：`POST .../prompt` 带客户端生成的 `requestId`（uuid），重复请求返回同样 accepted，不重复入队。

## 3. 接口

### 3.1 `GET /v1/health`

无需认证。

`tailscaleUrl` 为自动发现的电脑 Tailscale 根地址，未检测到时为 `null`；`/v1/host` 和配对响应的 `host` 同样提供此字段。旧 `publicUrl`、`tunnel` 已移除，协议版本仍为 1，客户端应继续容忍可选字段。

```json
{ "ok": true, "name": "dsh-remote", "protocol": 1, "pluginVersion": "0.1.0", "dshVersion": "0.2.2-rc.1", "hostId": "...", "pairingRequired": true, "time": 1763000000000 }
```

插件 0.3.35 起，`/v1/health` 与 `/v1/host` 还带一个可选的 `compatibility` 字段（旧插件没有，客户端应容忍缺省）：`{ ok, dshVersion, modelCatalog, issues: [{ id, severity, message }] }`。它是插件启动时对 DSH 进程内接口的自检结果；`ok:false` 时 `issues` 会点名缺失/改名的接口（例如 `sessionController.list`、`models.catalog`，`severity` 为 `error` 或 `warning`），便于 DSH 升级后直接定位兼容问题。

### 3.2 `GET /v1/host`

```json
{
  "hostId": "...", "name": "DESKTOP", "platform": "win32", "dshVersion": "0.2.2-rc.1", "pluginVersion": "0.1.0",
  "protocol": 1,
  "capabilities": { "assistantStream": true, "approvals": true, "models": true, "problemQuestions": false, "attachments": false, "images": true, "panels": true, "workbuddy": true },
  "defaultCwd": "D:\\Code\\demo",
  "compatibility": { "ok": true, "dshVersion": "0.3.0-rc.2", "modelCatalog": "modelController.catalog", "issues": [] },
  "devices": [ { "deviceId": "...", "name": "Pixel 9", "platform": "android", "createdAt": 1763000000000, "lastSeenAt": 1763000000000, "current": true } ]
}
```

### 3.3 会话列表

`GET /v1/sessions?limit=30&cursor=<opaque>`

```json
{
  "items": [{
    "sessionId": "session-...",
    "title": "修复登录 bug",
    "createdAt": 1763000000000,   // 冷会话可能为 0（Host 列表未携带创建时间）
    "updatedAt": 1763000005000,
    "cwd": "D:\\Code\\demo",
    "running": true,
    "active": true,
    "blank": false,
    "agentAvailable": true,
    "model": { "provider": "opencode-go", "model": "deepseek-v4.1-flash", "reasoningEffort": "high" },
    "lastMessage": null,          // 当前实现未计算（可空）；App 必须容错
    "parentSessionId": null,
    "origin": null,
    "agentPreset": "standard"
  }],
  "nextCursor": null
}
```

映射：DSH `sessionController.list()` 的行；`title` 取行内 projection title 或 `session/title` 事件；`lastMessage` 为最佳努力的最近一条用户/助手文本摘要（Host 端截断到 200 字符）。

插件 0.1.9 起，宿主提供 `workspaceRegistry` 时，每行还包含 `workspaceId`、`workspaceTitle`、`workspacePath`。项目成员关系以宿主注册表为准，`workspaceId: null` 表示电脑端“未分组”，不能仅凭相同 `cwd` 推断归属。不支持该服务的旧宿主省略这些字段。

插件 0.1.10 起，同一响应还包含 `workspaces: [{ id, title, path }]`，它是按桌面顺序返回的完整项目清单，不受会话 `limit` 或 `cursor` 限制，包含没有主对话的项目。手机必须依次读取全部会话分页，再将主对话按真实 ID 放入项目；不能从第一页的目录反推项目数量。清单为 `[]` 表示没有注册项目，缺少该字段才使用旧版兼容分组。有未分组的主对话时另显示“未分组”，其数量不计入注册项目数。

### 3.4 新建会话

`POST /v1/sessions`

```json
{ "cwd": "D:\\Code\\demo", "agentPreset": "standard" }
```

在已注册项目内新建时，使用 `{ "workspaceId": "...", "agentPreset": "standard" }`；`workspaceId` 与 `cwd` 互斥。兼容旧手机的 `cwd` 请求会先通过宿主 `workspaceRegistry.resolveByPath()` 解析已有项目，再以项目 ID 创建，确保电脑端归组；未注册目录继续作为未分组会话创建，不自动注册新项目。

**两者都不给时（插件 0.3.12+）**：插件不再把 `{}` 直接透传（DSH 会拿进程 cwd——也就是 profile 目录——当会话目录，于是每条手机新建的对话都变成一条常驻「未分组 · 未命名对话」）。现在会挑「最近一次对话所在的项目」，没有对话时用注册表里的第一个项目；宿主没有 Workspaces 服务时仍发空请求，保持旧行为。

→ `{ "sessionId": "session-...", "agentPreset": "standard" }`

### 3.5 会话详情（一次性快照）

`GET /v1/sessions/:id`

```json
{
  "sessionId": "...",
  "title": "...",
  "header": { "id": "...", "createdAt": 0, "cwd": "...", "agentPreset": "standard" },
  "state": { "active": true, "running": true, "queue": [], "pendingInput": [] },
  "projections": { "modelSelection": { "next": { "provider": "x", "model": "y" } } }
}
```

### 3.6 历史分页

`GET /v1/sessions/:id/history?beforeSeq=<n>&maxMessages=100`

```json
{ "records": [ { "type": "event", "event": { "type": "user/message", "seq": 12, "time": 1763000000000, "data": {} } } ], "cursor": 3, "hasMore": true }
```

- 记录顺序：**按 seq 升序**。
- `cursor` 是本次页面的**包含式**边界（DSH `events` 语义）；继续向前翻页时传 `beforeSeq = cursor - 1`。
- `event.data` 是 DSH 原始事件数据（见 §5）。

### 3.7 打开实时跟随流（App 进入聊天页时调用）

`POST /v1/sessions/:id/open`

```json
{ "maxMessages": 60, "turnWindow": { "minMessages": 40, "minTurns": 1 }, "assistantStream": true }
```

→ `{ "subscriptionId": "sub_...", "sessionId": "..." }`

随后在 `GET /v1/events` SSE 连接上收到：
1. `session.snapshot`（完整开场快照，含历史记录）
2. 之后持续：`session.event`、`session.assistant`、`session.state` …
3. 断开/重连后由 App 重新 `open`（服务端会重新发快照；不做增量回放）。同一 App 对同一 session 重复 open 会替换旧订阅。

`POST /v1/sessions/:id/close` → `{ "closed": true }`（幂等）。

**会话累计用量**：快照里的 `projections.values.tokenUsage` 是宿主按整份日志累计的用量（`uncachedInputTokens` / `outputTokens` / `cacheReadTokens` / `cacheWriteTokens`），`projections.asOfSeq` 是它覆盖到的 seq。之后到达的助手消息各自带 `usage`（`inputTokens` 为未缓存输入，`totalTokens` = 全部 prompt + 输出），App 把 `seq > asOfSeq` 的部分加到基线上，就得到"此刻"的会话总数——纯本地算术，不需要任何新接口，也不产生模型调用。App 0.3.30+ 在底栏显示「会话 X tok」，点一下弹明细（未缓存输入 / 缓存读 / 输出 / 合计 / 缓存命中 / 上下文占用）。

### 3.8 发送消息

`POST /v1/sessions/:id/prompt`

```json
{
  "requestId": "uuid",
  "mode": "queue",
  "content": [ { "type": "text", "text": "帮我看看这个报错" } ],
  "clientTimeZone": "Asia/Shanghai"
}
```

→ `{ "accepted": true, "requestId": "uuid" }`；`mode` 可为 `queue`（下一轮）或 `steer`（当前轮插话）。

图片（可选，需 `capabilities.images`）：`{ "type": "image", "mediaType": "image/jpeg", "data": "<base64>", "name": "photo.jpg" }`（≤ 5 MB/张，最多 4 张）。

### 3.9 取消 / 重命名 / 选模型

消息操作扩展（插件 0.1.15+）：

- `POST /v1/sessions/:id/fork` `{ "atSeq": 42, "requestId": "uuid" }` → `{ "sessionId": "..." }`。包含指定消息的历史前缀，新对话沿用源项目；同一请求在十分钟内重试不会重复创建分支。
- `GET /v1/sessions/:id/feedback` → `{ "items": [...] }`，返回 DSH 已保存的消息反馈。
- `POST /v1/sessions/:id/feedback` `{ "messageId": "...", "rating": "positive", "ifVersion": null }`。`rating` 支持 `positive`、`negative` 和撤回用的 `null`；已有反馈必须带当前 `version`，版本冲突返回 409 并重新读取。
- Host 的 `capabilities.messageFork`、`capabilities.messageFeedback` 标明可用性。反馈直接使用 DSH `messageFeedback` 服务，不在手机端伪造保存成功。

- `POST /v1/sessions/:id/cancel` → `{ "accepted": true }`
- `POST /v1/sessions/:id/rename` `{ "title": "..." }` → `{ "title": "...", "seq": 42 }`
- `POST /v1/sessions/:id/model` `{ "provider": "...", "model": "...", "reasoningEffort": "high" }` → `{ "selected": { ... } }`
- `GET /v1/models` → DSH 模型目录原样（DSH 0.3+ 调 `modelController.catalog()`，旧宿主调 `sessionController.modelCatalog()`）：`{ default, routableProviders, groups: [{ id, name, models: [...] }], failures: [] }`

### 3.9.1 斜杠指令（插件 0.3.10+）

DSH 的 `/compact`、`/permission`、`/goal` 等指令由宿主在本地执行，**不经过模型**，因此不能用 `/prompt` 发送（那样会把 `/compact` 当成普通文本交给模型）。手机端要先取目录，再单独提交整行：

- `GET /v1/sessions/:id/commands` → `{ items: [{ name, description, hint, acceptsAttachments }] }`

  ```json
  { "items": [
      { "name": "compact", "description": "Compact older conversation history", "hint": null, "acceptsAttachments": false },
      { "name": "permission", "description": "Switch the permission preset (sandbox mode + approval policy)", "hint": "<preset>", "acceptsAttachments": false }
  ] }
  ```

  `name` 不带斜杠；`hint` 是 DSH 为该指令声明的自由输入占位符（无输入为 `null`）。`description`/`hint` 是**宿主原文（英文）**，插件原样转发；App 用 `lib/commands.ts#commandCopy` 把 DSH 自带的 6 条指令换成中文文案（未知指令仍显示宿主原文），因此改文案不需要动插件、也不需要重启 DSH。目录是 agent 作用域的：会话未激活时返回 `409 session-unavailable`，宿主不提供 `commands` 服务时返回 `503 feature-unavailable`。

- `POST /v1/sessions/:id/command` `{ "line": "/compact" }`

  → `{ "matched": true, "executed": true, "commandId": "cmd-...", "result": { "kind": "success", "text": "Compacted 454 history items (~243752 tokens)." } }`

  行必须以 `/` 开头且非空，最长 4000 字符。`matched: false` 表示 DSH 语法或名称未命中（此时宿主什么都没记录），App 应提示「未知指令」而**不要**退回当普通消息发送。`result.kind` 为 `success` 以外的值时是执行失败（例如 `/compact` 在回合进行中返回 busy），文本同样来自宿主。

  指令的可见结果不靠这个响应体：DSH 会在会话里追加 `command/run` 与 `command/done` 两条事件（不在任何 turn 内），客户端通过 SSE 收到后合并成一行渲染（§9.2）。

  ```json
  { "type": "command/run",  "seq": 1510, "data": { "commandId": "cmd-42984973-1", "name": "compact", "args": "", "source": { "kind": "user" } } }
  { "type": "command/done", "seq": 1515, "data": { "commandId": "cmd-42984973-1", "kind": "success", "text": "Compacted 454 history items (~243752 tokens).", "sourceEventSeq": 1512 } }
  ```

  `command/done.kind` 为 `success` 时视为成功，其余（`error` 等）视为失败；`args` 仅在指令记录输入时出现。`text` 是宿主的英文原文（DSH 把它们当作可直接展示的稳定消息），App 用 `lib/commands.ts#localizeCommandOutcome` 把 DSH 自带指令的这些消息译成中文，**匹配不到的原样显示**，所以协议层不承担翻译。


### 3.9.2 归档对话（插件 0.3.11+）

`POST /v1/sessions/:id/archive`（无请求体）→ `{ "archived": true, "archivedSessionIds": [...] }`

归档就是 DSH 自己的「从所有分组界面隐藏」：走宿主 `workspaceController.archiveSession({ sessionId })`，落在项目注册表的 archive 集合里。归档后**手机和电脑都不再列出**这个对话，会话文件仍留在磁盘上（桌面的归档集合可恢复），所以它比「删除」安全，也是手机端清理误建草稿的唯一手段。

- 归档集合是列表可见性的唯一来源：`GET /v1/sessions` 与 `workspaces` 都会剔除其中的 id（插件 0.3.4 起只能读，0.3.11 起可以写）。
- 有正在跑的工作时会拒绝：宿主回 `workspace/session-active`，插件翻成 409 `session-unavailable`（「这个对话还在运行，先停止它再归档」），**不会**顺手停掉回合；未知会话回 404 `session-not-found`。
- `capabilities.archiveSessions` 标明宿主是否有该服务（缺服务时 503 `feature-unavailable`）。

### 3.9.3 本机网页反代（插件 0.3.13+）

`GET|POST|… /v1/panel/:token/<上游路径>` → 原样返回电脑本机某个网页服务的内容。

用途：把只监听 `127.0.0.1` 的网页（默认是 WorkBuddy 的 wb-proxy 看板 `http://127.0.0.1:8788`）开放给已配对的手机，既不用改上游的监听地址，也不用让手机直连电脑的回环口。设备 token 放在**路径**里（被代理的网页发请求时带不了 `Authorization` 头），所以这个前缀本身即凭据，App 不应把它显示在界面上。

- 上游由插件配置 `panelUrl` 决定（默认 `http://127.0.0.1:8788`）；设成 `false` 或空串即关闭，同时 `capabilities.panels` 变为 `false`。
- HTML 响应会在 `<meta charset>` 之后注入一段脚本，把页面里以 `/` 开头的请求路径补上 `/v1/panel/:token` 前缀。上游页面普遍用 `/panel/status`、`/usage` 这类根绝对路径，不加这层就会被解析到插件监听的根上；相对路径（`usage?realm=all`）本来就在前缀下，不改。
- 其余响应按字节流转发（含 `POST` 请求体和查询串）；`Location` 以 `/` 开头时同样补前缀。
- 上游不可达返回 **502 + 中文说明页**（不是协议 JSON）：这个地址是给人在浏览器里打开的。
- 上游自己的登录（例如 wb-proxy 的面板密码）原样保留，插件不代填、不缓存密码。
- 上游的公开状态接口可以直接走这个前缀读：`GET /v1/panel/:token/health`（账号数、区域、凭据到期 `expires_at`，单位秒）与 `GET /v1/panel/:token/panel/status`（是否需要面板密码）。App 设置页那几行数字就是这两条，不经过密码。（App 0.3.29+）

### 3.9.4 WorkBuddy 网关检测（插件 0.3.32+）

`POST /v1/workbuddy/check` `{ "password": "<面板密码，可省略>" }`

Host 在电脑端执行 WorkBuddy 网关检测；手机不运行 `check-model.exe`，也不直连电脑回环口。密码只用于本次请求：插件不写盘、不缓存、不写日志，也不在响应里回显。省略密码时只做公开检查，登录/账号/可用性三行返回 `ok: null`。面板模式下还会逐个刷新账号积分（插件 0.3.36+），结果在 `credits`；插件 0.3.37 起模型目录会同时读取国内版与国际版。

```json
{
  "ok": true,
  "checkedAt": 1796611862602,
  "mode": "panel",
  "items": [
    { "id": "gateway", "name": "网关在线", "ok": true, "ms": 37, "detail": "7 个账号 / 7 就绪 / cn" },
    { "id": "models", "name": "模型目录", "ok": true, "ms": 325, "detail": "63 个模型（国内版 25 / 国际版 38）" },
    { "id": "login", "name": "面板登录", "ok": true, "ms": 42, "detail": "已登录" },
    { "id": "accounts", "name": "账号列表", "ok": true, "ms": 4, "detail": "7 个账号，7 就绪" },
    { "id": "availability", "name": "模型可用", "ok": true, "ms": 0, "detail": "24/24 个模型可用" }
  ],
  "summary": { "models": 63, "modelsReady": 63, "modelsCn": 25, "modelsIntl": 38, "modelRealmErrors": [], "accounts": 7, "accountsReady": 7, "realm": "cn", "cooling": 0, "nextRecovery": null },
  "credits": [
    {
      "name": "190****7739",
      "realm": "cn",
      "remain": 2108.11,
      "size": 2400,
      "used": 291.89,
      "updatedAt": 1797775682,
      "packages": [
        { "name": "Buddy AI个人国内运营裂变包", "remain": 100, "expiresAt": 1798808416 },
        { "name": "Buddy AI个人体验版", "remain": 208.11, "expiresAt": null }
      ]
    }
  ]
}
```

- `capabilities.workbuddy` 为 true 才可调用；`panelUrl` 未配置时 503 `feature-unavailable`。
- `ok: null` 表示跳过（没给密码或上一步失败），不是失败。
- `mode`: `panel`（密码登录成功）或 `public`（只做公开检查）。
- 超时：`/health` 2.5 s、`/v1/models` 5 s（国内/国际两个目录并行）、`/panel/login` 8 s、`/accounts` 8 s、`/accounts/credits/detail` 10 s（最多 3 个账号并发）；失败原因写进 `detail` 或该账号的 `error`（拒绝/超时/证书/401/429/格式）。
- `models`（插件 0.3.33+）逐模型给出可用数、状态和不可用账号；`credits`（0.3.36+）只给**有效且有剩余**的积分包，`expiresAt` 是主机本地时间换算的 epoch 秒，`null` 表示不过期。单个账号刷新失败只写该行的 `error`，不影响模型检测结果。
- 插件 0.3.37 起 `models[]` 带 `realm`（`cn` / `intl`），`summary.modelsCn`/`modelsIntl` 是两版目录的模型数，`summary.modelRealmErrors` 列出读取失败的版本；一个版本失败时另一个版本照常返回。
- 响应不含账号 token、密码或网关内部字段；账号显示名是网关脱敏后的名称，随 `models.detail` 与 `credits` 透传。

### 3.9.5 重启 DSH（可选能力 `restart`，插件 0.3.38+）

`POST /v1/host/restart` `{}` → `{ "ok": true, "pending": false }`

电脑端插件把 DSH 自己停掉再启动：手机只发一个请求，不运行任何脚本，也不需要电脑上额外装文件。

- `capabilities.restart` 为 true 才可调用（插件能识别当前是 DSH Desktop 还是 CLI/web 进程）。
- 宿主先回 200，再由一个脱离宿主的辅助进程在约 1.5 秒后停掉 DSH 并重新启动：Desktop 停 Electron 主进程和 host 子进程后重启应用；CLI/web 用同一个可执行文件、同一组参数重启。macOS 用 `.app` 的可执行文件，Linux AppImage 用 `APPIMAGE` 原文件（不是临时挂载点）。
- 重启期间 App 的 SSE 会断开，按正常重连流程恢复；`pending: true` 表示上一次重启还没执行完，这次不会重复启动。
- 该路由需要设备 token（与其它 `/v1/*` 一样）；拿到已配对设备 token 的手机都能触发重启。
- 旧插件没有这个能力，App 不显示按钮。

`POST /v1/host/shutdown` `{ "confirm": true }` → `{ "ok": true, "pending": false }`（插件 0.3.39+，能力 `shutdown`）

- 关闭**电脑**（不是 DSH）：Windows 用 `shutdown.exe /s /t 0`，macOS 用
  `osascript -e 'tell application "System Events" to shut down'`（第一次可能弹自动化权限），
  Linux 有 systemd 时用 `systemctl poweroff`，否则 `shutdown -h now`。
- 和重启一样，宿主先回 200，再由脱离宿主的辅助进程在约 1.5 秒后执行关机命令。
- 必须带 `{ "confirm": true }`，否则 400 `invalid-argument`；`capabilities.shutdown` 为 true 才可调用。
- 旧插件没有这个能力，App 不显示按钮。

`POST /v1/host/reboot` `{ "confirm": true }` → `{ "ok": true, "pending": false }`（插件 0.3.40+，能力 `reboot`）

- 重启**电脑**（不是 DSH）：Windows `shutdown.exe /r /t 0`，macOS `osascript -e 'tell application "System Events" to restart'`，Linux `systemctl reboot` 或 `shutdown -r now`。
- 与关机相同：先回 200，辅助进程约 1.5 秒后执行；必须带 `{ "confirm": true }`；旧插件不显示按钮。

### 3.10 审批（可选能力）

当 Host 需要用户批准敏感工具调用时：

- REST 列表：`GET /v1/approvals` → `{ items: [Approval] }`
- SSE 推送：`approval.request` / `approval.resolved`
- 回答：`POST /v1/approvals/:approvalId` `{ "decision": "allow" | "reject" }`
  → `{ "resolved": true, "outcome": "allowed" | "rejected" }`；已过期/已由桌面回答 → `410 approval-gone`。

`Approval`：

```json
{ "id": "apr_...", "sessionId": "...", "tool": "pwsh", "callId": "call_...", "reason": "run command", "displayReason": "执行命令：npm install", "requestedAt": 1763000000000, "expiresAt": null }
```

### 3.11 问答（可选能力 `problemQuestions`）

当 Agent 调用 `ask_user_question` 时。Host 侧接的是 DSH 的 `user-questions/request` waterfall：**桌面卡片和手机卡片同时在线**，谁先答谁赢，另一边收到 `question.resolved` 就撤掉卡片。

- REST 列表：`GET /v1/questions` → `{ items: [QuestionBatch] }`
- SSE 推送：`question.request` / `question.resolved`
- 回答：`POST /v1/questions/:questionId`
  `{ "answers": [{ "questionId": "q1", "selected": ["Cloudflare"], "custom": "可选补充" }] }`
  → `{ "resolved": true, "outcome": "answered" }`
- 不答（交回桌面）：`{ "declined": true }` → `"outcome": "declined"`，桌面卡片继续有效
- 已过期 / 已被另一端回答 → `410 question-gone`（App 应静默移除卡片，与 `approval-gone` 同）
- 选项标签必须来自该问题的 `options[].label`；`multiSelect` 为假时最多一个；超出或未知 → `400 invalid-argument`，批次仍可继续回答。

**超时**：插件默认**不设超时**（`expiresAt: null`），问题一直可答，直到有人回答、手机点「不答」、或调用方取消。DSH 自己的 `ask_user_question` 若带了 `timeout` 参数（默认 120s），那个上限仍然生效；要真正无限等待，调用方需显式传 `timeout: -1`。超时/取消时插件广播 `question.resolved`（`outcome: "cancelled"`），手机卡片随之撤掉，桌面端继续持有这次调用。

`QuestionBatch`：

```json
{ "id": "qst_...", "sessionId": "...", "callId": "call_...", "requestedAt": 1763000000000, "expiresAt": 1763010000000,
  "questions": [
    { "id": "q1", "question": "用哪个入口？", "header": "入口", "detail": null,
      "options": [{ "label": "Cloudflare", "description": "免注册，地址会变" }], "multiSelect": false,
      "intent": { "kind": "plan-review", "approve": "用这个" } }
  ] }
```

字段与 DSH 的 `AskUserQuestionItem` 一致：`question` 是题干（不是 `title`），`header` 是短标签，`detail` 只在 plan-review 这类意图上出现，`intent.approve` 指明表示同意的选项标签。答案是**选项标签**，没有 value id；跳过某题就是 `selected: []`。

### 3.12 公网入口（可选能力）

插件可以把同一个监听口发布到公网，手机不需要 Tailscale 或同一 Wi-Fi。三种模式在 `cordis.patch.yml` 里配置：

```yaml
- id: dsh-remote
  config:
    port: 8790
    tunnel: cloudflare      # none | static | cloudflare
    # publicUrl: https://dsh.example.com   # tunnel: static 时必填
```

- `cloudflare`：插件自己拉起 Cloudflare quick tunnel（首次会自动下载约 50 MB 的 `cloudflared` 到数据目录 `bin/`），拿到 `https://<随机名>.trycloudflare.com`。地址每次重启都会变，二维码随之重写。
- `static`：你自己已有 frp / SakuraFrp / nginx 反代，把公网 base URL 填进 `publicUrl`。
- 健康检查：`GET /v1/health` 增加 `publicUrl`（没有则 `null`）与 `tunnel: { mode, status, url, restarts, error }`。
- 二维码/配对页：有公网入口时它以 `u` 写入二维码，局域网或 Tailscale 地址退化为 `alt`。
- 安全：公网入口只是把同一个监听口转发出去，设备 token、配对码、审批照旧生效；不要把 8790 直接映射到公网而不加认证，也不要关掉 `pairingRequired`。

### 3.13 设备管理

- `GET /v1/devices` → `{ items: [{ deviceId, name, platform, createdAt, lastSeenAt, current }] }`
- `DELETE /v1/devices/:deviceId` → `{ "removed": true }`（当前设备可删除自己；删除后 token 立即失效）
- 电脑端给手机改名（DSH 设置页「远程控制」用，同源 Web 路由，不是手机协议）：
  `POST /dsh-remote/device`，body `{ deviceId, name }`，必须 `content-type: application/json`
  → `{ device }`。名字只存在电脑端 `devices.json`（手机端看不到）；空名 400、设备不存在 404。
- 配对确认的 DSH 同源 Web 路由：`GET /dsh-remote/pair-requests` → `{ items: [{ requestId, deviceName, platform, ip, verificationCode, createdAt, expiresAt }] }`（只含已校验配对码、等待确认的请求，给全局弹窗轮询）；`POST /dsh-remote/pair/approve|deny` body `{ requestId }`。

### 3.14 配对确认与端到端加密（插件 0.3.42+ / App 0.5.16+）

配对（全部公开接口，配对请求按 IP 限速）：

1. `POST /v1/pair/start` body `{ pubKey, deviceName, platform, appVersion, deviceId? }`（`pubKey` 是手机临时 X25519 公钥，base64url）
   → `{ protocol, requestId, hostKey, expiresAt }`。电脑端身份公钥 `hostKey` 也会写进二维码参数 `k=`、`/v1/health`、`/v1/host`。
2. `POST /v1/pair/verify` body `{ requestId, data }`（`data` 是用配对密钥加密的 `{ code }`）→ `{ data }`（加密的 `{ ok: true }`）。
   配对密钥 = HKDF(X25519(手机临时私钥, hostKey), salt="dshremote-pair-v1", info="pair|"+requestId)。
   配对码校验失败 401 `pairing-invalid`，5 次后 429 `pairing-locked`。
3. 电脑端（DSH 设置页「远程控制」或本机 `/pair` 页面）显示待确认请求：设备名、平台、IP、6 位核对码
   （`sha512(手机公钥 || 电脑公钥 || requestId)` 前 4 字节 mod 1e6）。用户点「允许 / 拒绝」
   （同源 `POST /dsh-remote/pair/approve|deny`，或本机 `POST /pair/decision`）。
4. `POST /v1/pair/status` body `{ requestId, data }`（加密的 `{}`）→ `{ data }`（加密的 `{ state, token?, deviceId?, protocol? }`）。
   `state`：`pending` / `approved` / `denied`。请求 2 分钟过期，批准后 60 秒内可领取 token。
5. 旧的 `POST /v1/pair` 已关闭：410 `upgrade-required`。

加密通道：

- `POST /v1/handshake` body `{ deviceId, pubKey }` → `{ protocol, sessionId, pubKey, proof, expiresAt }`。
  会话密钥 = HKDF(X25519(手机临时私钥, 电脑临时公钥), salt=SHA-512(token)（电脑只存它的哈希 `keyHash`）, info="dshremote-e2e-v1|"+deviceId)。
  `proof` = HMAC-SHA-512(会话密钥, "host|"+sessionId) 前 32 字节（手机校验电脑确实知道 keyHash）。
  0.3.42 之前配对的设备没有 `keyHash`：不带 token 的握手返回 401 `repair-required`；
  若请求带 `Authorization: Bearer <token>` 且该 token 正是这台设备的，电脑端用
  `SHA-512(token)` 补上 `keyHash` 并正常建立会话（0.3.43 起，旧配对不用重新配对）。
  别人的 token 不会被接受，设备已有 `keyHash` 时也不会被改写。
- 握手 body 可带 `caps: ["deflate"]`（0.3.45+）：电脑端对该会话的加密响应（`/v1/e2e` 与 SSE）明文超过 512 B 时先 raw deflate 压缩，再在明文前加 1 字节标记（0 = 原样 UTF-8 JSON，1 = deflate）；不带 caps 的旧 App 仍收到纯 JSON。
- `POST /v1/e2e`：header `x-dsh-session`、`x-dsh-seq`（递增序号，防重放），body 是 base64url 密文，
  明文 JSON `{ m: 方法, p: 路径, q: 查询串?, b: body? }`。响应是 `{ s: 序号, d: base64url 密文 }`，错误也加密。
- `POST /v1/e2e/blob`：加密的二进制下载（`/v1/attachments/:id`、`/v1/sessions/:id/file`），响应头
  `x-dsh-blob`（16 字节随机前缀）、`x-dsh-plain-length`、`content-range`（明文语义），body 是分帧：
  `[4 字节长度][secretbox(分片)]`，nonce = 前缀(16) || 分片序号(8)，密钥 = HKDF(会话密钥, salt=前缀, info="dshremote-blob-v1")。
  0.3.46 起分片大小从 64 KB 改为 512 KB（只是每帧长度变大，报文格式不变，旧 App 也能解）。
- SSE：`GET /v1/events` 带 header `x-dsh-session`（不再把 token 放查询串）；每个事件发成
  `event: e2e` + `data: {"s":序号,"d":密文}`，明文是 `{ event, data }`。与 REST 响应共用电脑→手机序号。
- 加密算法：X25519（nacl.box）、XSalsa20-Poly1305（nacl.secretbox）、HKDF-SHA-512；24 字节 nonce = 方向字节 + 64 位序号。
- 兼容：旧版 App（明文 bearer token）仍可访问已配对的旧设备；新版 App 一律走加密通道，不降级。
  `/v1/panel/<token>`（系统浏览器打开看板用）和 `/v1/health` 仍为明文。

### 3.12 本地配对页

`GET /pair`（仅 loopback）：HTML 页面，展示二维码（QR 由插件生成，内联 SVG）、6 位配对码、有效期、已配对设备。中英文文案。

## 4. SSE 事件流 `GET /v1/events`

- Headers：`Content-Type: text/event-stream`、`Cache-Control: no-cache`、`Connection: keep-alive`。
- 心跳：每 15s 发送 `event: ping`，`data: {"t":<ms>}`。
- 帧格式（标准 SSE）：

```
id: 42
event: session.event
data: {"subscriptionId":"sub_...","sessionId":"...","event":{...}}

```

- 线程语义：所有事件均带 `subscriptionId`（全局事件如 `session.added` 除外）。
- 连接上限：每设备 1 条 SSE；重复连接会关闭旧连接（`event: connection.replaced`）。
- 事件类型：

| event | data |
|---|---|
| `hello` | `{ protocol, serverTime, hostId, subscriptions: [] }` |
| `session.snapshot` | `{ subscriptionId, sessionId, header, records, hasMore, cursor, projections }` |
| `session.event` | `{ subscriptionId, sessionId, event: SessionEvent }` |
| `session.assistant` | `{ subscriptionId, sessionId, frame: AssistantStreamFrame }` |
| `session.state` | `{ subscriptionId, sessionId, state: { active, running, queue, pendingInput } }` |
| `session.other` | 前向未知的 follow 帧，`{ subscriptionId, sessionId, frame }`，App 可忽略 |
| `subscription.closed` | `{ subscriptionId, sessionId, reason }` |
| `session.added` | `{ row: SessionRow }` |
| `session.removed` | `{ sessionId }` |
| `session.status` | `{ sessionId, running, active }` |
| `approval.request` | Approval |
| `approval.resolved` | `{ id, outcome }` |
| `error` | `{ code, message }`（连接级） |

## 5. 会话事件子集（App 必须渲染）

所有 `records[].event` / `session.event.event` 都是 DSH 原始 `SessionEvent`：`{ type, seq, time, data, surfaceOp?, sourceEventSeqs?, ignorable? }`。

App 渲染以下子集，其他类型忽略（可折叠显示）：

| type | data 关键字段 | App 展示 |
|---|---|---|
| `user/message` | `data = { role:"user", content:[{type:"text",text}|{type:"image",...}], source }` | 用户气泡 |
| `assistant/message` | `data = { message: { role:"assistant", content:[...] }, ... }` | 助手气泡（text/reasoning/tool-call 块） |
| `tool/call` | `{ callId, name, input }`（以实际为准） | 工具调用卡片 |
| `tool/result` | `data = { callId?, message:{ role:"tool", content:[...] }, isError }` | 工具结果（代码/文本/错误） |
| `turn/start` / `turn/end` | 边界数据 | 轮次分隔/停止按钮状态 |
| `session/title` | `{ title }` | 更新标题 |
| `model/selection` | `{ provider, model, reasoningEffort? }` | 顶部模型标签 |
| `working-directory/change` | `{ cwd }` | 顶部路径标签 |
| `compaction/*` | — | “上下文压缩”提示（可忽略） |
| `approval/asked` / `approval/decided` | `{ requestId, tool, outcome? }` | 审批卡片状态 |
| `command/run` | `{ commandId, name, args?, source }` | 指令行（执行中） |
| `command/done` | `{ commandId, kind, text?, sourceEventSeq? }` | 同一行补上结果；`kind` 非 `success` 即失败 |
| `todo/write` | todo 数组 | 可选：任务清单 |

`AssistantStreamFrame`（来自 follow 的 `assistantStream` 帧）：`{ type:"assistant-stream", ... }`，Host 端原样转发；包含 attempt 级 start/chunk/end 帧，chunk 携带增量文本/推理。App 用 `code-block`/`streaming-response` 组件渲染增量，收到 `assistant/message` 事件后用最终消息替换流式内容（按 seq/attempt 对齐）。

> 精确字段以 Host 端真实样本为准：集成时 Lead 会把真实抓包补到 `docs/wire-events.md`。App 端必须对缺失字段容错。

## 6. App 行为要求

1. **连接**：启动时若保存了 token，先 `GET /v1/health` + `GET /v1/host` 校验；失败进入配对页。
2. **重连**：SSE 断开按指数退避（1s/2s/4s… 最大 30s）重连，成功后对当前打开的会话重新 `open`，UI 显示“重连中”状态。
3. **前台/后台**：App 进入后台时保留 SSE 连接；若系统挂起，回到前台必须重新校验并恢复订阅。
4. **乐观消息**：发送后立即显示用户气泡（`pending` 状态），收到 `user/message`（同 `requestId` 或文本匹配）后转正；失败显示重试。
5. **审批**：收到 `approval.request` 时弹出底部审批卡（beUI `approval-card`/`tool-approval`），回答后立即关闭并显示结果。
6. **停止**：`running` 时输入框发送按钮变停止按钮，点击调用 cancel。
7. **安全**：token 存 `expo-secure-store`；明文 HTTP 仅限局域网；设置页显示当前 Host 并支持“断开/重新配对”。

## 7. 版本与兼容

- 协议版本 `1`。服务端在 `hello`/`health` 返回 `protocol`；App 只接受 `1`，否则提示升级。
- 未知 SSE 事件/未知 session 事件类型必须忽略而不是崩溃。
- 未知 JSON 字段必须容忍（向前兼容）。

## 8. 错误与限流（实现提示）

- 单设备请求限流 30 req/s（突发 60），超限 `429 rate-limited`。
- 会话 prompt 在 Host 端是串行队列，`accepted` 只代表入队成功；运行态以 `session.state`/事件为准。
- SSE 连接在 token 失效时发 `error unauthorized` 后关闭。

## 9. 真实宿主验证记录（2026-11-11，DSH 0.2.2-rc.1）

以下字段来自真实桌面版 DSH 宿主（隔离 DSH_HOME）抓包，两端实现以本节为准（与上文冲突时本节胜出）。

### 9.1 AssistantStreamFrame（SSE `session.assistant` 的 frame）

```json
{ "type": "start",   "attemptId": "session-...:1", "revision": 1, "turn": 1, "step": 1, "startedAfterSeq": 13 }
{ "type": "chunk",   "attemptId": "...", "revision": 2, "index": 0, "time": 1794388809188,
  "chunk": { "type": "block-start", "index": 0, "blockType": "text" } }
{ "type": "chunk",   "attemptId": "...", "revision": 3, "index": 1, "time": 1794388809189,
  "chunk": { "type": "text-delta", "index": 0, "text": "PONG" } }
{ "type": "chunk",   "chunk": { "type": "block-end", "index": 0, "block": { "type": "text", "text": "PONG" } } }
{ "type": "chunk",   "chunk": { "type": "usage", "usage": { "inputTokens": 9314, "outputTokens": 4 } } }
{ "type": "end",     "attemptId": "..." }
```

- App 只渲染 `chunk.type === "text-delta"`（追加 `chunk.text`）与 `chunk.type === "block-start"`（新块，可忽略）；其他 chunk 忽略。
- `attemptId` 用于把流式文本归入当前 assistant 气泡；收到 `assistant/message` 事件后用最终消息替换。

### 9.2 需要过滤的注入消息

`user/message` 事件的 `data.source.kind` 取值：

| source.kind | 含义 | App 处理 |
|---|---|---|
| `user` | 真实用户输入（含 `rpcId`） | **显示为用户气泡**，用 `rpcId` 匹配乐观消息 |
| `runtime-context` | 运行时上下文（工作目录/沙箱/审批策略/技能目录等） | 隐藏 |
| 其他（如 `user-question-reply`） | 系统注入 | 隐藏或只显示正文 |

因此 App 的 transcript 只渲染：`user/message` (source.kind === "user")、`assistant/message`、`tool/call`、`tool/result`、可选的 `turn/start|end` 分隔、`session/title`、`approval/asked|decided`、`todo/write`、`command/run|done`。

### 9.3 事件 data 结构（真实样本）

```json
// user/message
{ "content": [{ "type": "text", "text": "帮我看看这个报错" }],
  "source": { "kind": "user", "rpcId": "uuid", "clientTimeZone": "Asia/Shanghai" },
  "role": "user", "id": "uuid" }

// assistant/message
{ "turn": 1, "step": 1,
  "message": { "role": "assistant",
    "content": [{ "type": "text", "text": "PONG" }],
    "source": { "kind": "model", "provider": "opencode-go", "model": "deepseek-v4.1-flash" },
    "id": "uuid" },
  "usage": { "inputTokens": 9314, "outputTokens": 4 },
  "stream": [ ... ] }

// turn/start
{ "turn": 1 }
// turn/end
{ "turn": 1, "reason": { "kind": "completed" } }
// session/title
{ "title": "Exact PONG Reply Request", "messageSeqs": [8], "source": { "kind": "fallback" } }
```

### 9.4 follow 快照形状

```json
{ "type": "snapshot",
  "header": { "version": 4, "id": "session-...", "createdAt": 1794388800904, "cwd": "D:\\...", "isSeeded": false, "agentPreset": "standard" },
  "cursor": 19,
  "records": [ { "type": "event", "event": { "type": "user/message", "seq": 8, "time": ..., "data": {} } } ],
  "hasMore": false,
  "projections": { "asOfSeq": 19, "values": { "title": "...", "modelSelection": { "next": { "provider": "...", "model": "..." } } } },
  "assistantStream": null }
```

### 9.5 会话列表行（Host 侧映射后）

- `title` 来自 `projections.values.title`（LLM/fallback 生成），可能为 null。
- `model` 来自 `projections.values.modelSelection.next ?? lastUsed`。
- `cwd` 来自行 `cwd` 或 `projections.values.workingDirectory`。
- 列表行不含 `createdAt`（返回 0）、不含最近消息文本（`lastMessage` 返回 null）。

### 9.6 Host 端行为（App 依赖）

- `POST /v1/sessions/:id/open` 的 `session.snapshot` 包含 `maxMessages` 范围内的**全部**历史记录（含 system/message、注入的 user/message、request/header 等）；App 必须自行过滤渲染（§9.2）。
- turn 开始时连接会先收到 `session.state {running:true}`，结束后 `session.state {running:false}`（Host 由 turn/start、turn/end 合成）。
- `approval.request` 使用 90s 超时；超时后 Host 回退给桌面端回答者，App 端会收到 `approval.resolved`（outcome 可能为 `rejected`）。

### 9.7 工作流补充（插件 0.1.14 / Android 0.1.13）

- `session.snapshot.assistantStream` 保留 DSH 的 `{revision, activeAttempt?}` 基线；手机重建 `activeAttempt.stream` 中的 `text-chunks`、`reasoning-chunks` 和独立 `chunk`，随后追加实时 delta。避免进入正在输出的会话或重连时漏掉已输出的前半段。
- `tool/result` 的调用标识和错误标记可能位于 `data.message.toolCallId / source.callId / isError`。`tool/ptc-dispatch-start` 和 `tool/ptc-dispatch` 使用 `subCallId`，不得与 PTC 根工具混为同一个结果。保留 `meta` 来源、网页 URL、截断标记及图片块。
- 普通任务来自 `projections.values.todos` 和 `todo/write`；团队任务来自 `projections.values.agentTeam.tasks` 和 `team/task`，按 revision 合并。
- `GET /v1/sessions/:id/changes/:seq` 返回 DSH `workspaceChanges.summary(sessionId, seq)`；附加 `/:index` 返回对应 `diff`。`seq` 为原始 `workspace/changes` 事件序号。快照不存在返回 `{unavailable:true, reason:"snapshot-released"}`。
- `GET /v1/sessions/:id/file?path=...&format=text|bytes` 使用宿主 `workspaceFiles` 服务和会话工作区访问范围。文本预览从第 1 行开始最多 3000 行；原始文件下载限制 32 MiB。接口需要设备认证；图片可用 Authorization 请求头，不在 URL 放令牌。缺失文件 404、权限不足 403、能力不存在 503；原始响应禁缓存并设置 `nosniff`。
- `deliverables/presented` 保留文件路径与说明；回复末尾补充成功写入/编辑的文件链接。绝对路径、相对工作区路径和 `file:` 链接统一经认证文件接口读取，网页链接仍交给系统浏览器。
