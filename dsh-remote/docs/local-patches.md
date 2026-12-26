# 本地改动：问答面板 + 公网入口（2026-11-23）

这份文档记录我们在 upstream `shanchuann/dsh-remote` 之上做的两处功能补齐，以及它们的构建方式。上游未合入，所以改动以补丁形式保存在仓库里。

## 0. 发布清单（每个版本都做，用户不再提醒）

用户 2026-12-02 明确说过：以后不用每次提醒「同步分享文件夹」，这件事要自己记住。**任何一版交付，下面七步全部做完才算发布完**：

> 沟通规则（用户 2026-12-12）：「**这种 bug 就直接说是 bug，不然我看不懂**」。查出来是代码
> 缺陷（不是模式/口径/操作问题）时，第一句就写「这是个 bug」，再解释原因和修法。

1. 新 APK 复制到 `D:\AI项目\DSH-APK\`；**不再保留上一版**（用户 2026-12-10：「之前的备份不用了」——`版本备份\` 里现在只剩 `说明.md`，回滚只能从源码重打）。`_stage\` 只留当前插件 tgz。插件换版时同理：`dsh-remote\dist\` **只留本机 profile 正在用的那个 tgz**，`node_modules\.dsh-remote-harness-<ver>.bak` **只留上一版**（包体见 `版本备份\说明.md`）。
2. 更新 `D:\AI项目\DSH-APK\SHA256SUMS.txt`：新哈希 + 这一版做了什么。
3. 更新 `D:\AI项目\DSH-APK\说明.txt`：版本号、这一版改了什么、回滚目录（版本备份\ 里那 3 个）。
4. **同步 `DSH-分享\`**（2026-12-05 用户要求恢复）：换 APK、删旧 APK、**更新 `DSH-分享\SHA256SUMS.txt`**、**把 `说明.txt` 覆盖成 `DSH-分享\安装说明.txt`**。安装说明里的连法推荐必须保持：**同一局域网 → 局域网直连；不在同一局域网 → 樱花 frp；Tailscale 只作备选**，同时保留「只配一条也能用」的选择空间（0.4.13 起文档按「连接方式怎么选 / 基础安装 / 可选线路 A·B·C / 验收 / 常见问题 / 卸载」组织）。
5. 本文档追加一节（编号接着往下，当前 14.196）。
6. 用 `present` 把 APK 交给用户（不贴网页链接）。
7. 交付前自检：两份 `SHA256SUMS.txt` 都能对上、`说明.txt`/`安装说明.txt` 无 BOM（用 UTF-8 无 BOM 写，别用 `Set-Content`）。

## 1. 手机回答 `ask_user_question`

### 上游缺口

插件把 `problemQuestions` 硬编码为 `false`，App 里也没有任何代码消费问答事件，于是 DSH 在桌面上弹出选项时，手机端完全看不到。

### 实现（插件侧）

| 文件 | 改动 |
|---|---|
| `plugin/src/dsh/bridge.mjs` | 在 agent 上下文上挂 `user-questions/request` waterfall 监听（`{ prepend: true }`，旧 cordis 不支持 options 时退回普通注册）；把请求整理成 `QuestionBatch` 交给手机；`answerQuestion()` 把答案还原成 `{ answers: [{ id, selected, custom? }] }`；`normalizeQuestionAnswers()` 校验选项标签、多选、重复 id |
| `plugin/src/net/service.mjs` | `GET /v1/questions`、`POST /v1/questions/:id`、SSE `question.request` / `question.resolved`、`pendingQuestions` 镜像 |
| `plugin/src/net/server.mjs` | 两条路由；`question-gone → 410` |
| `plugin/src/net/errors.mjs` | `question-gone` 状态码 |

语义（0.2.3 起改成「两端同时在线、先答先赢」）：

- 插件收到 `user-questions/request` 时**同时**做两件事：调 `next()` 让 DSH 的桌面卡片照常出现，并把批次推给手机。
- 两边谁先答，谁的结果就交给工具；另一边立刻收到 `question.resolved` 把卡片撤掉。
- **插件不再设超时**（`expiresAt: null`）：只要没人回答，卡片一直在，想什么时候答都行。手机点「不答」= `{declined:true}`，批次交回桌面继续有效。
- 真正的上限来自调用方：`ask_user_question` 默认 `timeout: 120`（DSH 自己的计时器），要无限等待必须传 `timeout: -1`。超时/取消/会话结束时插件广播 `cancelled`，手机卡片撤掉，桌面端保持原样。
- 桌面端若始终没有回答者（浏览器没开），手机就是唯一出口，插件会一直等下去。

### 实现（App 侧）

- `app/src/lib/questions.ts`：`mapQuestionsToCard()` / `buildAnswerPayload()` 纯函数
- `app/src/lib/{types,client,store}.ts`：事件注册、REST 调用、按会话保存待答批次
- `app/src/components/chat/question-sheet.tsx`：复用仓库里原本没人用的 `ApprovalCard`（单选、多选、自填、分页都现成）
- `app/src/app/session/[id].tsx`：插在审批卡片之前，跟着已经测量过的 footer 一起顶起消息列表

### 契约

见 `docs/protocol.md` §3.11。要点：题目字段是 DSH 的 `AskUserQuestionItem`（`question` 而不是 `title`，`detail` 只在 plan-review 出现），答案是**选项标签**。

## 2. 不依赖 Tailscale 的公网入口

### 上游缺口

0.1.16 起插件删掉了 Cloudflare 支持，跨网络只剩 Tailscale；用户在移动数据下必须先装 Tailscale 并登录。

### 实现

| 文件 | 改动 |
|---|---|
| `plugin/src/net/tunnel.mjs` | 新增 `PublicTunnel`：`static` 模式只用配置里的 URL；`cloudflare` 模式自己拉起 quick tunnel（首次自动下载 cloudflared，支持 `DSH_REMOTE_CLOUDFLARED` 覆盖与 `cloudflaredAutoDownload: false`） |
| `plugin/src/pairing/files.mjs` | `pairingEndpoints(port, interfaces, publicUrl)`：公网地址排第一，局域网/Tailscale 退化为 `alt` |
| `plugin/src/net/app.mjs` | 启动时异步拉起隧道，URL 到手后重写二维码；`tunnelState()` / `restartTunnel()` |
| `plugin/src/net/service.mjs` | `publicUrl` + `tunnel` 写进 `/v1/health`、`/v1/host`、配对响应 |
| `plugin/src/pairing/page.mjs`、`plugin/client/index.js` | 配对页与 DSH 设置页展示公网入口 |

关键设计：

- **http2 固定**：`cloudflared tunnel --protocol http2`。QUIC（UDP 7844）在国内经常被掐，进程活着但连接全断，Cloudflare 会回收临时域名，手机看到 **1016**。
- **健康自愈**：每 45 秒读 cloudflared 自己的 `/ready`，连续两次失败就重启隧道（换新地址），补上上游「只监听进程退出」的盲点。
- **安全**：隧道从 127.0.0.1 连进来，单看 socket 地址会把整个互联网当成桌面。`isLocalHostHeader()` 额外要求 `/pair` 的 `Host` 是 loopback 或内网地址，否则 403 —— 配对码不会从隧道漏出去。

### 配置

```yaml
- id: dsh-remote
  name: dsh-remote-harness
  config:
    port: 8790
    tunnel: cloudflare        # 或 static + publicUrl
```

## 3. 构建 APK（纯 JS 改动）

原生依赖没变，所以不需要 Android SDK，直接把新 bundle 打进官方 APK：

```powershell
cd app
npm ci
$env:TMP = "$pwd\..\.build\tmp"; $env:TEMP = $env:TMP   # 必须：默认 %TEMP% 下 hermesc 会 permission denied
npx expo export --platform android --output-dir dist-export --clear

cd ..
powershell -NoProfile -ExecutionPolicy Bypass -File tools/dev/patch-apk.ps1 `
  -BaseApk D:\dsh-remote-0.1.24-release.apk `
  -Bundle (Get-ChildItem app\dist-export\_expo\static\js\android\*.hbc).FullName `
  -OutApk dist\dsh-remote-0.2.2-question.apk `
  -Version 0.4.82 -ManifestVersion 0.4.82 -ManifestVersionFrom 0.4.81 `
  -ManifestVersionCode 180 -KeepAbis arm64-v8a
```

`tools/dev/patch-apk.ps1` 做的事：替换 `assets/index.android.bundle`（STORED）→ 改配置与清单里
的版本 → zipalign → 用 uber-apk-signer 的 debug keystore 重新签名 → 校验 bundle 长度与 v2
签名块。**每版都必须传 `-ManifestVersionCode`（比上一版大 1，和配置里的 versionCode 对齐）**
—— 否则 Android 看到的还是「同版本号重装」（0.4.82 之前的每一个版本都是这样，见 §14.141）。

三点注意：

1. **签名不同**：我们用的是本机 debug keystore，和作者本地那份不是同一张证书，所以手机上如果装过官方 0.1.24，必须先卸载再装。
2. **每次改 JS 都要重跑**：只需 `expo export` + patch，不用 Gradle。
3. **不能新增位图/字体等原生资源**（2026-12-12 踩过，见 §14.144）：APK 里 `assets/` 只有
   bundle / app.config / dexopt / mlkit 模型，**没有任何 JS 图片资源**（作者的图编在 `res/`
   的混淆名下，JS 按资源表解析）。新加的 png 进了 `dist-export/assets/` 却没进 APK，
   运行时 `Image` 就是空白。需要新图形时用 `react-native-svg` 画路径（`icons.tsx` 里
   `WhaleIcon` 就是例子），或者复用 APK 里已有的图。

## 4. 热加载（实测）

DSH 的 profile 插件**不需要重启**就能换版本：`dsh plugin --profile desktop remove` 会让 loader 卸载插件，
再 `add` 一次就重新加载新代码。升级已安装插件时单纯 `add` 新版本**不会**触发重载，必须 remove + add，
或者重启 DSH。

`.tools/phone-sim.mjs` 是按 App 的协议写的手机模拟器（SSE + `POST /v1/questions/:id`），用来在没有真机时
验证问答链路：脚本挂上 SSE 之后，DSH 里任何 `ask_user_question` 都会被插件交给它回答。

## 5. 性能：首屏从 20 秒降到 1–2 秒

实测（`session-e8f1c833…`，253 条事件的真实会话，经 Tailscale 东京中继）：

| | 之前 | 之后 |
|---|---|---|
| 打开会话推送的记录 | 253 条 | **30 条** |
| 单次快照 | 576 KB，**而且推了两遍**（1.14 MB） | 45–65 KB，只推一次 |
| 翻页历史 | 100 条 / 259 KB | **30 条 / 13 KB**（gzip 后上线大小） |

三处改动：

1. `service.mjs#sendSnapshot` 只发最近 `snapshotMessages`（默认 30）条并把 `hasMore` 置真；顺带修掉「记录数变化 → 判定成新快照 → 又发一遍」的重复推送。
2. `service.history` 把每页上限钳到同一个窗口（默认 30），App 请求 100 也只给 30。
3. `http-util.mjs#sendJson` 对 ≥1 KB 的 JSON 加 gzip（`Accept-Encoding` 协商）：历史包 76 KB JSON → 13 KB 上线。

配置项：`snapshotMessages: 30`（5–200，可调）。

## 6. App 侧：节点面板、默认折叠、并行打开（0.3.0-nodes）

| 改动 | 文件 | 说明 |
|---|---|---|
| 「节点」右侧抽屉 | `app/src/lib/transcript-nodes.ts`（纯映射）、`app/src/components/chat/node-panel.tsx` | 列出每条消息 / 思考 / 工具调用 / 待审批 / 待回答；点一行滚到那条并闪一下高亮。工具调用复用 `format.ts` 的 `toolLabel`/`toolTarget` |
| 滚动定位 | `message-list.tsx`（`focusItem`）、`beautiful/transcript-groups.ts`（`findRowForItem`） | 把转录项映射到 FlatList 行号，`scrollToIndex({viewPosition:0.5})`；行还没测量过就先按平均行高跳过去再重试（最多 3 次） |
| 默认折叠 | `beautiful/tool-chips.tsx` | 工具调用默认只留一行摘要，运行中自动展开、结束后自动收起；一个 run 折叠时显示「N 次工具调用 · N 失败」；思考过程原本就是默认折叠 |
| 并行打开 | `store.ts` | `getSession` 与 `openSession` 用 `Promise.allSettled` 并发，任一失败只报错不丢另一半，问答刷新仍只在打开成功后进行 |

构建：`npx expo export --platform android` → `tools/dev/patch-apk.ps1`（详见第 3 节）。
本轮没有原生改动，签名不变，可直接覆盖安装。

## 7. 斜杠指令（0.3.10）

桌面端输入 `/compact`、`/permission`、`/goal` 时，DSH 在宿主本地执行，**不经过模型**；而手机原先只能发 prompt，`/compact` 会被当成普通文本交给模型，等于什么都没做。这一轮把指令链路补齐，并把结果渲进对话。

| 改动 | 文件 | 说明 |
|---|---|---|
| 指令目录 | `bridge.mjs#commandCatalog`、`service.commands`、`GET /v1/sessions/:id/commands` | DSH 的 `commands.list(agent)` 是 agent 作用域的（参数是 Agent 对象，不是 sessionId），所以先用 `agents.get(sessionId)` 取活的 Agent；会话未激活回 `409 session-unavailable` |
| 指令执行 | `bridge.mjs#runCommand`、`service.runCommand`、`POST /v1/sessions/:id/command` | `commands.execute(agent, line, [], signal)`；返回 `undefined` 即语法/名称未命中 → `{matched:false}`（宿主此时什么都没记录） |
| 结果展示 | `transcript.ts`（新增 `command` 项）、`components/chat/command-row.tsx` | `command/run` 与 `command/done` 按 `commandId` 合并成一行（`/compact` + 结果文本 + 成功/失败图标）；这两类事件不在任何 turn 内，之前被 reducer 直接丢弃 |
| 输入提示 | `lib/commands.ts`（纯函数）、`components/chat/composer.tsx` | 输入 `/` 时在输入框上方列出匹配的指令（名称 + 说明 + 参数提示），点一行填入草稿；只有「单行 + 首 token 命中目录」才算指令，`/usr/bin/xxx` 之类仍然是普通消息 |
| 发送分流 | `store.ts#sendPrompt` | 命中目录的 `/…` 走 `runCommand`，不再创建乐观气泡、不进队列；未命中则照常当 prompt 发出去（和桌面端一致） |
| 文案中文化 | `lib/commands.ts#commandCopy`、`localizeCommandOutcome`、`components/chat/command-row.tsx` | 宿主目录里的 `description`/`hint` 是英文（`Compact older conversation history`），App 用一张只覆盖 DSH 自带 6 条指令的对照表换成中文、把参数折进同一行（手机上再摆一列 `[<objective>|clear|pause]` 只会挤成一团）；不认识的指令回落宿主原文，将来 DSH 新增指令也不会被旧译文挡住。**结果行**同样翻译：固定句（`No compactable history yet.`、`Plan mode off.`、`Session log download requested.`、`Compaction is unavailable …` 等）走整句对照表，带参数的（`Compacted 12 history items (~900 tokens).`、`preset …`、`current preset … (available: …)`、`/goal` 的 `Status/Objective/Rounds/Activation/Commands` 状态块）走正则；DSH 文档把这些称为「稳定消息、可直接展示」，所以按原文精确匹配是安全的，**匹配不到的一律原样返回**（别的插件的报错、栈信息不会被吞） |

宿主侧的两处行为值得记住：`command/done.kind` 只有 `success` 算成功（`/compact` 在回合进行中会回 busy 的失败文本）；`args` 只在指令声明 `recordInput` 时出现，`/compact` 没有。

构建：`npx expo export --platform android` → `tools/dev/patch-apk.ps1`（详见第 3 节）。本轮同样没有原生改动。

文案中文化在 **App 侧**做，不在插件里：`description` 是宿主的显示文案，翻译它属于客户端；这样改文案只要换 APK，不必重启 DSH，也不会在插件里维护一份会过期的 DSH 词表。构建 0.3.24/0.3.25 时直接以上一版 APK 为底（`-BaseApk dist\dsh-remote-0.3.24.apk -ManifestVersionFrom 0.3.24 -ManifestVersion 0.3.25`），省掉重新下载官方包。

译文所用的英文原文是从 **DSH 自己的 asar 里**核对的（`app.asar` 内各 `dsh-command-*` 包会把这些字符串连同「什么情况看到哪句」列成表），再加上真机实测：在会话里逐条跑 `/compact`、`/permission`（含未知预设）、`/goal`（创建/查看/改名/暂停/恢复/清除）、`/plan`、`/plan off`、`/feedback`、`/export`，把 18 条真实输出全部收齐后逐一对照，避免自己编一句「不像宿主」的中文。

**坑**：`expo export` 会调 `hermesc.exe` 在 `%TEMP%` 下写 `.hbc`，本机子进程在 `%TEMP%` 里被拒绝写入（`permission denied`，exit 6），把 `TEMP`/`TMP` 指到工作目录内再跑即可。

## 8. 任务进度面板：只在运行中出现（0.3.23）

真机反馈：「任务进度 0/11、自动展开、明明做完了还是 0，而且一出现就卡」。三个原因叠在一起：

| 原因 | 现象 | 修法 |
|---|---|---|
| DSH 的 `todo/*` 投影在回合结束后仍然保留（宿主不清） | 板子挂在已完成会话的输入框上方，读起来像「还在跑」 | `session/[id].tsx` 只在 `running` 时渲染 `TaskPanel`；`message-list.tsx` 继续不在正文里重复渲染 todo |
| 面板与自身高度互相牵制：`taskPanelMaxHeight(viewport, header, controls)` 里的 `controls` 就是包含面板的 footer 高度 | 面板越高 → 上限越小 → 面板变矮 → 上限变大：逐帧来回测量，10 个胶囊时整页卡死 | `chat-layout.ts` 改成只吃 `(viewport, header)`，`controlsHeight` 状态与 onLayout 一起删掉 |
| 每个胶囊 4 次 `useResolveClassNames`，且 `TaskPanel`/`TaskRows` 未 memo | 流式每帧把 11 行全部重渲染 | 颜色在一次 `TaskRows` 里解析并下传，`TaskPanel`/`TaskRows`/`TaskCapsule` 全部 `memo` |

结论：板子是**运行中的进度指示**，结束时整块消失（计划本身仍留在会话历史里，只是不在输入框上方冒充实时状态）。

## 9. 归档对话 + 新建对话落到真实项目（插件 0.3.12 / App 0.3.27）

真机反馈：「又出现了未命名和未分组对话」。查下来有两层原因：

1. 那两条具体记录是**自检时用 API 建的草稿**（`POST /v1/sessions` 不带 workspace/cwd，于是 cwd 落到 DSH 进程目录、`workspaceId: null`，标题为空），一条还被上一轮的 rename 用错编码写成了 `????(??)`。
2. 更根本的是：App 底部「新建会话」走 `createSession()` 时会带上 `host.defaultCwd`，而那是 **DSH 的进程工作目录（`~/.dsh/profiles/desktop`）**，不是任何已注册项目 —— 于是**每一条手机新建的对话从出生就是「未分组」，第一条消息之前则是「未命名对话」**，而且没有任何入口能清掉。

| 改动 | 位置 | 说明 |
|---|---|---|
| 新建对话落项目 | `bridge.createSession`（0.3.12） | 不给 `workspaceId`/`cwd` 时，挑「最近一次对话所在的项目」；没有对话时用注册表第一个项目；跳过未分组会话和子智能体会话；宿主没有 Workspaces 服务时保持空请求 |
| App 不再传默认目录 | `store.createSession` | `options ?? {}` —— `host.defaultCwd` 是进程目录而不是项目，传它等于主动造未分组草稿 |
| 归档接口 | `bridge.mjs#archiveSession`、`service.archive`、`POST /v1/sessions/:id/archive` | 调宿主 `workspaceController.archiveSession({ sessionId })`。服务名按 `workspaceController` / `workspaces` / `workspaceRegistry` 依次探测，宿主换了组合方式也不会炸 |
| 语义选择 | 同上 | **不传 `stopActivity`**：有正在跑的工作时宿主回 `workspace/session-active`，插件翻成 409 并提示「先停止再归档」，而不是悄悄把回合停掉 |
| 能力位 | `hostInfo().capabilities.archiveSessions` | 老插件没有该接口时 App 不显示归档入口 |
| App 入口 | `sessions.tsx`（长按会话行 → 确认框）、`store.archiveSession` | 归档成功后立刻从列表里删掉该行，再后台刷新一次 |

为什么是「归档」而不是「删除」：DSH 的会话删除只存在于 ACP 客户端协议（`session/delete`），Web/Host 侧对外暴露的是归档——它把对话从所有分组界面隐藏，文件与历史都还在，误点了也能在电脑端找回。

**坑**：用 PowerShell `Set-Content -Encoding utf8` 改 `package.json` 会写入 BOM，`JSON.parse` 直接报 `Unexpected token '﻿'`，插件的 `test/helpers/plugin-version.mjs` 会在加载阶段炸掉。改 JSON 一律用 node 的 `fs.writeFileSync(..., 'utf8')`。

## 10. 手机看 WorkBuddy 看板（插件 0.3.13 / App 0.3.28）

需求：手机上要能直接看电脑上的 WorkBuddy 用量看板。看板是 `wb-proxy`（`D:\YingWenRuanJian\workbuddy2api-hub-v1.9.0`）在 `127.0.0.1:8788` 上提供的单页应用，手机连不到这个回环口。

| 方案 | 结论 |
|---|---|
| 让 wb-proxy 用 `--lan` 监听 `0.0.0.0` | 要改用户的启动方式；厂商在 LAN 模式下强制要求 API key；且只在局域网有效，Tailscale/远程就没了 |
| 插件反代 `/v1/panel`（**选中**） | 一个入口、复用设备 token、局域网与 Tailscale 都通、上游一行不改 |
| App 内嵌 WebView | 需要 `react-native-webview` 原生模块；本机没有 Android SDK / JDK 21 / Gradle 缓存，要先装工具链再重编原生包（`build-android.md` 记着 MAX_PATH 与 bundle 任务崩溃两个坑），本轮没做 |

| 改动 | 位置 | 说明 |
|---|---|---|
| 反代路由 | `plugin/src/net/server.mjs`、`net/panel.mjs` | `GET\|POST\|… /v1/panel/:token/<path>`，新增 `method: "*"` 与 `pathToken: true`（token 放在路径里，因为被代理页面自己发请求时带不了 `Authorization`） |
| 根绝对路径 | `panelShimSource` | 看板里全是 `fetch('/panel/status')`、`window.open('/dashboard?tab=logs')` 这类根绝对路径，直接反代会 404。HTML 响应在 `<meta charset>` 之后注入一段 shim，把这些路径补上前缀（fetch / XHR / EventSource / `window.open` / `<a>` / `<form>`） |
| 上游不可达 | `fail()` | 回 502 + 中文说明页，而不是协议 JSON —— 这个地址是给人用浏览器打开的 |
| 配置 | `config.panelUrl` | 默认 `http://127.0.0.1:8788`；设 `false` 或空串即关闭 |
| 能力位 | `capabilities.panels` | 没配置时不显示入口 |
| App 入口 | `settings.tsx`「电脑上的网页 → WorkBuddy 用量看板 · 打开」 | 走 `Linking.openURL`（系统浏览器）；`client.panelUrl()` 负责拼 `/v1/panel/<token>/` |

面板密码：看板自己有登录闸门（`/panel/status` 的 `panel_password_required`），插件**不代填、不缓存**。第一次打开要输一次 wb-proxy 的面板密码；浏览器按标签页保存 session，同一标签页里不用重复输。

要真内嵌的话：装 Android SDK + JDK 21 → `npx expo install react-native-webview` → 重编原生包；插件侧不用再改。

产物与验证：`dsh-remote-harness-0.3.13.tgz`（142,628 B，SHA-256 `5233A861…`）、`dsh-remote-0.3.29.apk`（142,855,849 B，config 0.3.29 / versionCode 31，SHA-256 `D363CDA1…`）。插件 146/146、App 311/311、`tsc --noEmit` 0、`expo lint` 0；`.probe/panel-live.mjs` 对着真实 wb-proxy 跑通（shim 落在 `<meta charset>` 之后，`/panel/status`、`/health` 原样回包）；随后用「配对临时设备 → 读 `/v1/panel/<token>/health` 与 `/panel/status` → 撤销设备」在**运行中的插件**上验证了 App 那两条请求（200 + 上游 JSON，`/usage` 仍 401 密码闸门）。

**卡片空白踩的坑**：第一版把「标题 + 说明」和 `AppButton` 放在同一个 `flex-row` 里，而 `AppButton` 内部是 `className={'w-full ' + className}`（它的定位就是整行按钮），结果文字列被挤成 0 宽、渲染出一大片空白。结论：`AppButton` 不要放进 `flex-row` 跟文字抢宽度，需要整行按钮就单独一行；需要小按钮就用 `Button size="sm"`。

**卡片上顺带显示的数字**：只读上游两个**免密码**接口（`/health`、`/panel/status`），走同一条 `/v1/panel` 反代，插件不用再加路由：账号数/就绪数、区域、凭据到期日、面板密码是否仍是默认。要读用量/额度就得存面板密码，用户选择了不存。文案在 `app/src/lib/panel.ts`（`panelStatusRows`），单测覆盖。

**安装方式（重要）**：本轮只把 tgz 解出来的文件覆盖进 `node_modules\dsh-remote-harness`，**没有运行任何包管理器**；`~\.dsh\profiles\desktop\package.json` 里那行 `file:…0.3.12.tgz` 依赖没动。这样启动组合（`cordis.patch.yml` + `dsh.profile.bundles`）一字未改，规避了上次 `npm install` 弄坏 pnpm 依赖树、DSH 起不来的事故。代价是：下次在 profile 里跑 pnpm/npm 会把插件退回 0.3.12，届时记得同步改那一行依赖。

## 11. 会话累计 token（App 0.3.30）

需求：「有没有自动统计某个会话的全部 token 使用额度？」——原来的底栏只有**最后一轮**的 `tok/s`、缓存命中率、本轮输出，外加一个叫「累计」但其实是**那一轮** input+output 的数字，容易误解成整场会话。

结论：**数据早就到手了，只是没显示**。DSH 自己把整份日志的用量折成 `tokenUsage` 投影，快照里随 `projections.values.tokenUsage` 下发：

```json
{ "uncachedInputTokens": 5335043, "outputTokens": 931945, "cacheReadTokens": 483774208, "cacheWriteTokens": 0 }
```

`projections.asOfSeq` 说明这份累计覆盖到哪个 seq；之后的助手消息自带 `usage`（实测样本：`{ "inputTokens": 1731, "outputTokens": 256, "totalTokens": 267459, "cacheReadTokens": 265472 }`，注意 `totalTokens` = 未缓存输入 + 缓存读 + 输出）。所以 App 只需把 `seq > asOfSeq` 的部分加到基线。

| 改动 | 位置 | 说明 |
|---|---|---|
| 基线捕获 | `store.applySnapshot` | 读 `projections.values.tokenUsage` / `contextPressure` 与 `asOfSeq`，存进 `current.usageBase` / `current.contextUsage`；重连快照会换成更新的基线 |
| 增量求和 | `lib/session-usage.ts` | 基线 + 后续助手消息；没有基线（老宿主）时退化为「已加载部分的合计」，是下界而不是错数；有基线但缺 `asOfSeq` 时只用基线，避免重复计数 |
| 口径 | 同上 | `billedInputTokens = uncached + cacheRead + cacheWrite`、`合计 = billedInput + output`、缓存命中 = `cacheRead / billedInput`，与桌面端 `billedInputTokens`／`cacheHitPercent` 一致 |
| 显示 | `run-stats-bar.tsx` | 底栏新增「会话 490M tok」，**取代**原来的「累计」（两个总数并排会像同一件事）。仍是单行不换高，避免顶掉 composer 布局；点一下 `Alert` 出明细 |
| 成本 | — | **零请求、零模型调用**：所有数字都来自已收到的快照与事件流 |

产物与验证：`dsh-remote-0.3.30.apk`（142,864,041 B，config 0.3.30 / versionCode 32，SHA-256 `B6CA5233…`）。App 319/319、`tsc --noEmit` 0、`expo lint` 0；并用临时配对设备读真实会话核对了投影键与逐消息 `usage` 键，读完撤销设备。

## 12. 大文件存不进手机（App ≤0.3.30 的 OOM，0.3.31 修）

真机现象：点文件卡片的「保存」直接失败——

```
写入文件失败：Call to function 'FileSystemFile.base64' has been rejected.
→ java.lang.OutOfMemoryError: Failed to allocate a 142864056 byte allocation
  with 100663296 free bytes ...
```

也就是 142 MB 的 APK 被整个读进 JS 变成 ≈190 MB 的 base64 字符串，当场爆内存。

根因：`downloads.ts` 的 SAF 分支（用户在设置里挑过下载目录）是「先下到缓存 → `temp.base64()` → `write(base64)`」。小文件没事，大文件必然 OOM。另一条「分享」分支走 `File.downloadFileAsync`，是原生流式下载，不受影响——所以只有挑了目录的人会踩到。

修法（0.3.31）：超过 16 MB 改用 `File.open(FileMode.ReadOnly/WriteOnly)` 的 `readBytes`/`writeBytes` 按 2 MB 分块搬运（`FileMode.ReadWrite` 不支持 `content://`，单向模式可以），进度也改成按字节上报；16 MB 以下仍走 base64，省一次句柄往返。

| 改动 | 位置 |
|---|---|
| 阈值与分块拷贝 | `app/src/lib/downloads.ts`：`SAF_BASE64_LIMIT`、`COPY_CHUNK_BYTES`、`copyThroughHandles` |
| 单测 | `downloads.test.mjs`：40 MB 假文件断言走句柄（`['r','w']`）、20 个 2 MB 分片、字节数守恒、没有 base64 写入 |

**装不上包的死锁**：修 bug 的包本身也要装到手机上，而手机存不下这个包。为此加了 `tools/dev/serve-dist.mjs`：

```bash
node tools/dev/serve-dist.mjs --port 8799 --root dist
# 手机浏览器打开 http://<电脑局域网IP>:8799/dsh-remote-0.3.31.apk
```

浏览器下载不经过 App 那条 base64 路，直接落到系统 Downloads，装完即可。另一条临时方案：把「下载 → 保存方式」改成「分享」，那条路本来就是流式的。

## 13. 长对话变卡（App 0.3.32）

反馈：「app 在加载了前面的对话内容之后会变卡」。量化后是两件事：

1. **流式输出每帧都在重建整条列表管线。** 流式文本原来塞在 `items` 里（`finishTranscript` 往数组末尾追加一行），于是一个 delta 就让 `items` 换身份 → `filter` + `groupTurnActivity` 全量重算（O(已加载行数)）+ FlatList `data` 变化 → 所有挂载行重新做 memo 比较。加载的历史越多，每帧越贵。
2. **FlatList 的 prop 每帧都是新身份**（`keyExtractor`、`contentContainerStyle`、`scrollIndicatorInsets`、`maintainVisibleContentPosition` 都是内联对象，`renderItem` 是内联箭头函数），父组件每渲染一次就让所有已挂载 cell 重渲染。

| 改动 | 位置 |
|---|---|
| 流式行独立渲染 | `transcript.buildStreamingRow`：把「正在流的文字」做成单独一行，交给 `MessageList` 的 `ListHeaderComponent` 渲染（inverted 列表 → 视觉最上方），不再进 `items` |
| 列表管线只随事件变 | `app/session/[id].tsx`：`items = projectTranscript(events, null, …)`，流式不再触发 `items`／分组／`data` 变化 |
| 稳定 prop 身份 | `message-list.tsx`：`renderRow`、`keyExtractor` 改 `useCallback`；`contentContainerStyle`、`scrollIndicatorInsets`、`maintainVisibleContentPosition` 改 `useMemo` |
| 挂载量 | `windowSize` 9 → 7 |

实测（同一套纯函数，1800 行历史，一个 delta）：

| | 每帧 |
|---|---|
| 改前 | 0.401 ms |
| 改后 | 0.028 ms |

14.2×。Hermes 比 Node 慢，真机收益更大；改后每帧也不再产生 ~1800 个临时对象的 GC 压力。

有意的行为差异：流式回复现在显示在「宿主还没回显的乐观消息」**上方**——这本来就是聊天软件的常规顺序（你刚发的新消息永远在最下面）。

验证：App 324/324（新增 4 个 `buildStreamingRow` 单测）、`tsc --noEmit` 0、`expo lint` 0。

### 13.1 真正的元凶：每来一条事件就把整份日志重折一遍（0.3.33）

上一轮改完用户说「还是卡，加载前文就卡」，于是把「一条新事件」的完整代价量出来：

| 事件总数 | `buildTranscript` 全量重折 |
|---|---|
| 400 | 0.50 ms |
| 1500 | 1.04 ms |
| 4000 | **3.19 ms** |

（Node；Hermes 大约还要慢 2–4 倍。）`createTranscriptProjector` 原来只按「数组身份没变」做缓存：新事件一进来数组就是新身份，于是**整份日志从头 fold 一遍**。一个回合有 5–10 条事件（tool/call、tool/result、step/end…），加载的前文越多，每条事件越贵——正好对上「加载前文之后就卡」。

改法：把 `prepareTranscript` 的中间状态（items、toolIndex、approvalIndex、commandIndex、todoIndex、confirmedRequests、lastTime、stepStartedAt、lastAssistantIndex、lastSeq）收进 `TranscriptFold`，做成可续折的：

- 新数组是旧数组 + 尾部（元素身份相同）→ 只折尾部；
- 翻页加载更早的历史是**前插**，或尾部出现 `seq <= lastSeq` 的乱序重投 → 退回全量重折（正确性优先）；
- 单测断言：续折结果与全量折完全一致、已折历史不再被读取（Proxy 计数）、行对象身份保持。

实测（4000 事件、每次追加一条）：

| | 每条事件 |
|---|---|
| 改前 | 3.19 ms |
| 改后 | **0.012 ms** |

266×，而且从 O(n) 变成 O(1)：加载再多前文也不会变慢。

验证：App 326/326（新增 2 个续折等价性单测）、`tsc --noEmit` 0、`expo lint` 0。

## 14. 插话被拒、但消息其实已经进去了（App 0.3.35）

真机现象：点队列里的「提前」插话，App 弹红条「请求参数不合法（当前这一轮已经不能插话了）」，可电脑端那条消息**已经进入这一轮**了。

DSH 的规则（`updateQueue` 里对 `agent.inbox` 的处理）是：

```js
if (action.kind === 'steer' && (target !== 'next-turn' || agent.status !== 'running')) {
  throw new RemoteError('session/steer-unavailable', 'current turn no longer accepts steering', { itemId });
}
```

也就是「这条消息的目标已经是下一步」或「这一轮已经结束」时才拒绝显式 steer —— 前者恰恰表示**它会照常被注入**，不需要 steer。DSH 自己的桌面客户端对这两类错误是静默吞掉的：

```js
if (action.kind === 'steer' && (code === 'session/steer-unavailable' || code === 'session/queue-item-not-found')) return;
```

App 之前把它当普通失败弹红条，是 App 的问题。改法（纯 App）：

| 改动 | 位置 | 说明 |
|---|---|---|
| 拒绝后重新对账 | `store.steerQueued` | 命中 `isSteerUnavailable` 就 `refreshQueue()`，再按宿主队列里这条的真实状态给提示：行没了 = 「已并入当前这一轮」；仍在且 `target: next-step` = 「已排进下一步，会自动插入」；仍在且 `next-turn` = 「这一轮正在收尾，消息留在排队中」。三种都不报错 |
| 判定 | `errors.isSteerUnavailable` | `invalid-argument` + 文案含「不能插话 / no longer accepts steering / steer-unavailable」（插件目前翻成 invalid-argument，下次插件发版可换成专有 code） |
| 过程行默认隐藏 | `transcript-groups.chatRows`、`message-list.tsx`、`[id].tsx` | 「思考过程」「思考 N 次 · 工具 N 次」「执行命令」「文件改动」这些过程行默认不显示（桌面端只在详细视图里给）；「…」菜单新增「显示思考与工具细节」可开回来了 |
| 用量行 | `message-actions.tsx`、`[id].tsx` | 每条消息的「用量 X tok」**保持默认显示**（读者要的），菜单里给了「显示每条消息用量」可以关掉 |

验证：App 331/331（新增 3 个插话对账单测、1 个 `chatRows` 单测）、`tsc --noEmit` 0、`expo lint` 0。

### 14.1 0.3.38：插话后队列行要看得出来，思考过程不许自己展开

两个真机现象：

1. 点了「提前」，toast 一闪而过，队列里那条**还在**，右边按钮还是「提前」——看起来像没生效。
2. 「思考过程」先自己展开，等正文开始到了又自己收起。

原因和改法：

| 现象 | 根因 | 改法 |
|---|---|---|
| 插话后看起来没变 | DSH 接受 steer 后**不一定删行**：它把这条的 `target` 翻成 `next-step`，宿主自己在下一个 step 注入。App 只是把返回的队列原样画回来，于是行长得和之前一模一样 | `lib/queue.ts` 新增 `queueItemSteered` / `QUEUE_STEERED_LABEL`；`queue-strip.tsx` 对 `next-step` 的行用「待插入」替换「提前」按钮，行体也不可再点（✕ 仍可撤）；`store.steerQueued` 成功分支按返回队列给「已提前，下一步就插入」或「已插入当前这一轮」，不再是笼统的「已插进当前这一轮」 |
| 思考过程自行展开再收起 | `thinking-state.tsx` 是 `open = manualOpen ?? active`，流式思考时 `active` 为真所以自动展开，正文一到 `active` 变假就自动收起。0.3.37 只藏了 activity 行，**回答里的 reasoning 和流式行没管**，所以照旧出现 | `transcript-groups.chatRows` 在 `showProcess` 为假时走 `withoutReasoning`：纯思考的一步整条丢掉（否则会剩一个空白气泡），带答案的只摘掉 `reasoning`；流式行不在 `chatRows` 里，另加 `displayStreamingRow` 走同一规则——只有思考没有正文时返回 `undefined`，让打字点点回来 |

也就是说：「显示思考与工具细节」关着时，思考块在手机上**根本不渲染**，不会再有展开动画；要看就把它打开。

验证：App 337/337（新增 3 个 `chatRows`/`displayStreamingRow` 单测、1 个 `queueItemSteered` 单测、2 个 steer 成功分支单测）、`tsc --noEmit` 0、`expo lint` 0；APK 0.3.38（142,876,329 B），`assets/index.android.bundle` 里能搜到 `待插入`/`已提前，下一步就插入` 的 UTF-16 字面量。

成品只留最新一份，放在 `D:\AI项目\DSH-APK`（`dsh-remote-0.3.38.apk` + `dsh-remote-harness-0.3.13.tgz` + `SHA256SUMS.txt` + `说明.txt`），C 盘不存 APK。旧的 0.3.37 APK、0.3.10 tgz 和 `tools/verify/.apk-extract`（140.9 MB 解包缓存）已清掉，需要回滚时从源码重打。`dist/` 只留插件 tgz：**0.3.12 那份别删**，本机 desktop profile 的 `package.json` 用它做 `file:` 依赖。

**手机怎么下到 D: 里的 APK（坑）**：`/v1/sessions/:id/file` 先走 DSH 的 `workspaceFiles`，小文件即使直接给 `D:\…\SHA256SUMS.txt` 也返回 200；但 100 MB 级的大文件会被 DSH 的读取器判 `too-large`，插件回落到 `bridge.openFileStream`，那条路只做**词法**前缀检查（`path.resolve` 不解析符号链接），要求路径落在会话工作目录里，直接给 D: 绝对路径就 403 `文件不在会话工作目录里，不能下载`。所以在工作区里留了一个**目录联接**：

```text
C:\…\default-workspace\dsh-remote\dist\DSH-APK  --(junction)-->  D:\AI项目\DSH-APK
```

0 字节占用，手机从联接路径下载即走 `openFileStream` 正常流式（2026-11-27 实测 40 MB 探针：联接路径 200 / 41,943,040 字节；同样的探针走 D: 绝对路径 403）。别把它改成普通复制，那等于又把 136 MB 放回 C 盘。

### 14.2 0.3.39：同一个 WiFi 就走局域网，连不上再退回 Tailscale

用户问：手机和电脑在同一个 WiFi 下，是不是直接走局域网更快？能不能自动检测？

会更快。同一局域网里 Tailscale 虽然也常常打洞成直连，但要过一层 WireGuard（加密 + MTU 1280），打洞失败转 DERP 中继时延迟会从个位数毫秒变成几十上百毫秒、带宽掉到个位数 MB/s；公网隧道最慢。聊天是几百字节的小包，两者差别肉眼看不出来；下载 136 MB 的 APK 差别很大。

问题在于 App 之前**根本没得选**：`pairingEndpoints` 把二维码里的 `u` 给了 Tailscale（有公网入口时给公网），`alt` 才给局域网，而 App 只用 `u`，只有连不上才退到 `alt`。所以人在家里、手机就在电脑旁边，链路照旧走 Tailscale。

改法（纯 App，插件不用动）：

| 改动 | 位置 | 说明 |
|---|---|---|
| 地址竞速 | 新增 `lib/origin-race.ts` | `raceOrigins` 并发请求每个地址的 `/v1/health`（公开接口，不需要 token），先答的赢；档位顺序 LAN > 本机 > Tailscale > 公网，**局域网一答就立刻定**，其余情况最多再等 60 ms 宽限，让稍慢几毫秒的局域网也能翻盘 |
| 三个入口都接上 | `store.connect` / `store.restore` / `store.resume` | 配对成功后、启动恢复时、回到前台时各竞速一次；选中的地址成为 `baseUrl`，另一个留作 `altBaseUrl`。只有「档位更近」才换（局域网换掉中继可以，两个局域网地址互抢不行）；正在跑的一轮不换，免得切断实时流 |
| 断了能自救 | `store.resume` 的 catch | 前台 `health` 失败时，如果另一个地址答得上就直接切过去并重开当前会话，不再只弹一条红字 |
| 下载别被反向优化 | `download-route.preferAlt` | `alt` 现在可能是中继：原来的 `rewriteToAlt` 会把下载**改写到中继**上去，正好反了。现在只有 `alt` 档位比 `base` 更近才探活，局域网做 base 时一次请求都不发 |
| 看得见 | `settings.tsx` Host 卡片 | 新增「线路」（局域网直连 / 远程（Tailscale）/ 公网）与「备用地址」 |

**会不会拖慢非局域网**：不会。只有一个地址时直接返回，**一个请求都不发**；两个地址且局域网红着时，局域网先答，立刻定，0 额外等待；局域网红不上时它在后台慢慢超时（1.5 s），中继那一路先答就先定，只多 60 ms，而且只发生在连接/回前台这一次。两边都不通时本来也是失败。

验证：App 353/353（新增 11 个 `origin-race` 单测、4 个 store 集成单测：配对时选局域网 / 恢复时选局域网 / 回前台把中继换回局域网 / 仍会在传输失败后退到备用地址；1 个下载反向保护 + 1 个「本地档位与 `classifyOrigin` 逐对比对」防漂移单测）、`tsc --noEmit` 0、`expo lint` 0；APK 0.3.39（142,888,617 B，SHA-256 `FD699775…33022`），`assets/index.android.bundle` 里能搜到 `局域网直连`/`备用地址`/`远程（Tailscale）` 的 UTF-16 字面量。

**JS-only 重打 APK 的三个坑**（这次全踩了一遍，下次直接照做）：

1. `-ManifestVersionFrom` 要写**上一版打完之后的**版本号（这次是 `0.3.38`，不是 `app.json` 里的 `0.1.24`），否则报 `expected exactly one UTF-16 '0.1.24' … found 0`。
2. `-OutApk` 不能放在带中文的目录里：uber-apk-signer 调 zipalign 时把 `D:\AI项目\…` 变成 `D:\AI???\…`，报 `Unable to open … as zip archive`。先打到 `D:\dsh-apk-stage\` 这类纯 ASCII 路径，再拷进交付目录。
3. 别覆盖 `TEMP`/`TMP`（之前为了省 C 盘空间设过 `app\.build\tmp`）：uber-apk-signer 会把 `win-zipalign_33_0_2.exe` 解到 TEMP 里再执行，那条路径下起不来，报 `could not execute zipalign`。C 盘占用靠最后删 `tools/verify/.apk-extract`（147.8 MB）和交付目录不放 C 盘来省。

**留给隧道上线时的坑**：`pairingEndpoints` 在「有公网入口」时把 `altUrl` 给了 Tailscale（`publicEntry === undefined ? … : tailscale ?? lan`），局域网地址就**丢了**，二维码里只剩两个槽。等 `dsh.account1.eu.org` 通了要一起改：要么让 `alt` 固定给局域网，要么在 `dshremote://` 里再加一个 `alt2` 并在 `lib/pairing.ts` 里解析，否则「在家也走公网」。那时候是插件改动，要发 0.3.14 并重启 DSH。

### 14.3 0.3.40 + 插件 0.3.14：看清「直连还是中继」，顺便把打包泄露的本机路径擦掉

用户问：手机上能不能看到当前 Tailscale 是直连还是走中继？顺便把设置页的信息补全。查下来发现两件事，一件是新功能，一件是隐患：

| 现象 | 根因 |
|---|---|
| App 只知道地址，不知道这次走的是直连还是 DERP | 直连/中继是 Tailscale 自己的状态，只有电脑上 `tailscale status --json` 能看出来（`CurAddr` 有值是直连，只有 `Relay` 是中继）；插件之前没暴露 |
| 打出来的 APK 里带着 `C:\Users\PC\…` | `expo export` 在 TEMP 里编译，Hermes 把入口文件的**绝对路径**写进 bytecode（JS 栈帧里显示的文件名）。TEMP 指到项目内时，这个路径就带了用户名 |

改法：

| 改动 | 位置 | 说明 |
|---|---|---|
| 新端点 | `plugin/src/net/link.mjs`（新）+ `server.mjs` 的 `/v1/link` | `execFile tailscale status --json`，按 `TailscaleIPs` 匹配调用方 socket 地址，返回 `via / direct / endpoint / relay / relayName / peer`；5 s 缓存、单飞、失败也缓存（没有 Tailscale 的机器不会每次请求都起进程） |
| 找不到 CLI 也不报错 | 同上 | 返回 200 + `tailscaleAvailable:false` + `error: not-installed|timeout|exec-failed`；局域网请求直接短路，**一次进程都不起** |
| 能力位 | `service.mjs` | `capabilities.link`（0.3.14 起）。旧 App 忽略它；旧插件没有 `/v1/link`（404），新 App 只是不显示这些行 |
| App 文案 | `app/src/lib/link.ts`（新，纯函数） | `routeSummary` 给「局域网直连 / 远程（Tailscale 直连）/ 远程（中继 · 东京）/ 公网」；`linkRows` 出行序：线路、实测延迟、地址、备用地址、对端设备、中继站点、直连端点、路径探测 |
| 设置页 | `settings.tsx` | 新增「线路」卡片；走中继时卡片底部提示开 UPnP 或做 UDP 41641 映射 |
| 延迟显示 | `store.originMs` | 竞速测到的毫秒数写进 connection，卡片显示「实测延迟 23 ms」 |
| 打包去痕 | `tools/dev/sanitize-bundle.mjs`（新） | 把 hbc 里 `X:\Users\<name>\…\index.js` **等长**替换成 `C:\dsh-remote-bundle\…\index.js`（同长度纯 ASCII，其它偏移一个字节都不动） |

真机口径（2026-11-28，手机当时离线）：`GET /v1/link` 对 `100.64.0.10` 返回 `direct:false, relay:tok, relayName:东京, peer:{name:"某安卓手机", online:false}`，耗时 47 ms；对 `192.168.10.40` 直接判 `via:lan` 且不调用 CLI。

**四个坑**：

1. `tailscale status --json` 顶层字段是 `Self` / `Peer`（大写）。第一版按 `self` / `peers` 读，peer 永远是 `null`，表现为「读得到但还是显示未知」。现在两种拼写都认。
2. `hermesc` 只在 TEMP 位于项目内时编译成功：默认 TEMP（`C:\Users\PC\…`）、`D:\build-tmp`、`C:\tmp\expo` 全部 `exit code 6`，换成 `app\.build\tmp` 立刻成功。所以 TEMP 只能留在项目里，用户名路径再用 `sanitize-bundle.mjs` 擦掉。
3. `robocopy /MIR` 会跳过「大小和时间都相同」的文件：npm 打的 tgz 里所有文件时间戳是同一个固定值，`package.json` 从 `0.3.13` 改 `0.3.14` 又刚好同长度，结果装进 profile 的还是旧版本。改用 `Copy-Item -Force`。
4. 插件更新必须重启 DSH：`plugin_manager` 的 `set_plugin` 报 `profile reload requires the root Include entry`（只能整体重载），文件换好了但内存里还是旧代码，`/v1/health` 依旧 `0.3.13`、`/v1/link` 依旧 404。

验证：插件 157/157（新增 11 个 `link.mjs` 单测 + 1 个 route/能力位测试）、App 360/360（新增 7 个 `link.ts` 文案单测 + 1 个「本地档位与 `classifyOrigin` 逐对比对」）、`tsc --noEmit` 0、`expo lint` 0；APK 0.3.40（142,892,713 B，SHA-256 `871A7495…BC8E6`），`assets/app.config` 版本 0.3.40；插件 0.3.14（146,169 B，SHA-256 `C3549751…F4DE6`）。

**给朋友的整套安装包**：`D:\AI项目\DSH-分享`（项目里用 `dist\DSH-分享` 这个 0 字节联接访问），里面是 `dsh-remote-0.3.41.apk` + `dsh-remote-harness-0.3.15.tgz` + `安装说明.txt`（从装插件、放行 8790、装 App、配对，到 Tailscale 与常见问题）+ `SHA256SUMS.txt`。审计过：插件包（34 个文件）与 APK 里的 `assets/index.android.bundle` 都不含 `PC` / `C:\Users` / `192.168.31` / `100.100.163` / 本机 hostId / 交付目录路径。

**朋友用的是官方 DSH，没有 WorkBuddy 看板（0.3.15 + App 0.3.41 补的）**：插件默认 `panelUrl` 是 `http://127.0.0.1:8788`，以前只要配置里有值就报 `capabilities.panels: true`，于是在没有 wb-proxy 的机器上「电脑上的网页」这张卡片点开必然是 502「看板没有响应」——还得让人去改 YAML。改成探活：

| 改动 | 位置 | 说明 |
|---|---|---|
| 探活 | `panel.mjs` 新增 `probe()` / `reachable()` | 启动时一次 GET（带 `x-dsh-remote-probe` 头，2.5 s 超时）；之后任何 upstream 请求成功或失败都会更新两个时间戳，所以看板后启动、或中途挂掉都能自己纠正 |
| 能力位 | `service.hostDescriptor` | `panels = panelUrl 有配置 && reachable() !== false`（还没探过时按可用处理，探完立刻纠正） |
| App | `settings.tsx`、`store.refreshPanel` | `panels` 不为真时整张卡片不渲染，`refreshPanel` 也不再发请求（否则每 15 s 一次注定 502 的空跑） |

验证：插件 160/160（新增 3 个探活与能力位用例；测试里的假上游忽略探针请求，所以原有断言不受影响）、App 360/360、`tsc --noEmit` 0、`expo lint` 0；APK 0.3.41（142,888,617 B，SHA-256 `6114BBB1…D5315`，config 0.3.41 / versionCode 43）、插件 0.3.15（147,054 B，SHA-256 `2665E6D8…17554`）。朋友包同步换成这两个版本，`安装说明.txt` 里原来那条「看板没响应就去改 panelUrl」换成了「这张卡会自动隐藏，不用配」。

### 14.4 0.3.42 + 插件 0.3.16：官方账号和 WorkBuddy 反代分两张卡

用户要的是「设置里把官方账号和 WorkBuddy 反代一起显示，没登录就显示没有」。这两样在数据上完全无关：官方账号是 DSH 自己登录的 DeepSeek 账号（`deepseekAccount` 服务），WorkBuddy 是电脑上另一个 HTTP 看板（`panelUrl` 代理）。所以做成两张卡，各自都能"没有"。

| 改动 | 位置 | 说明 |
|---|---|---|
| 账号读取 | `plugin/src/net/account.mjs`（新）+ `GET /v1/account` | `ctx.get("deepseekAccount")` 懒取服务：`getState()` 看本地有没有凭据（不联网），有才继续 `getProfile()` / `getBalance()`；两个查询各自 8 s 超时、失败互不影响（`profile-failed` / `balance-timeout`），整体 30 s 缓存 + 单飞 |
| 没登录不是错误 | 同上 | `getState().status !== "credential-stored"` 直接返回 `signedIn:false` 且**不发起任何平台请求**；服务不存在时 `available:false`，同样是 200 |
| 能力位 | `service.hostDescriptor` | `account = accountProbe.available()`（服务在就有，不看登录状态） |
| App 文案 | `app/src/lib/account.ts`（新，纯函数） | `accountRows` 给「已登录/未登录/没有账号服务/读取中」+ 名称、账号、余额、赠送余额（`¥12.34 · $3.00`）；`accountHint` 用一句话解释缺的是什么、要不要管 |
| 设置页 | `settings.tsx` | 新增「官方账号」卡；原「电脑上的网页」改名「WorkBuddy 反代（看板）」，两张卡相邻 |
| 刷新 | `store.refreshAccount` | 进设置页时和 `refreshLink` 一起并行拉；`capabilities.account` 为假时不发请求 |

验证：插件 167/167（新增 7 个账号用例：未登录不联网、名称/余额、profile 失败但余额还在、余额超时、缓存、401/能力位）、App 365/365（新增 5 个 `account.ts` 文案用例）、`tsc --noEmit` 0、`expo lint` 0；APK 0.3.43（142,892,713 B，SHA-256 `CD2CCD78…5EC20`，config 0.3.43 / versionCode 45）、插件 0.3.16（148,853 B，SHA-256 `20AB34BB…C271`）。0.3.42 装出来发现一个问题并已修：老插件（< 0.3.16）没有 `/v1/account`，卡片会永远停在「读取中」，所以「官方账号」现在也要 `capabilities.account` 为真才渲染，0.3.43 起不再出现这种半死状态。

**朋友包改成 AI 执行版**：`D:\AI项目\DSH-分享\安装说明.txt` 重写成 runbook —— 每步「检查 / 动作 / 期望输出 / 失败处理」，给了可直接粘的命令（`Get-FileHash` 校验、`tar -xzf` 解压、`node package/scripts/install.mjs --yes` 安装、`New-NetFirewallRule` 放行、`/v1/health` 验收、`netstat` 查端口），并写清"只有人能做的几步"（装 App、装 Tailscale、扫码、关 WiFi 测试）和边界（不许开公网、不许动模型/Key、不许删 .bak）。他的 AI 读完就能自己跑。

第一版 runbook 把 Tailscale 写成两行"可选"提示，等于没有——用户问「你的说明会让朋友的 AI 知道要装 Tailscale、会教我朋友在手机上装吗」，答案是不会。已补成完整的第 9 步（9.1~9.8）：先用 `Get-Command tailscale` / `Test-Path` 判断是否已装，再给两种装法（`winget install --id Tailscale.Tailscale -e`（实测本机 winget 里就是这个名字）、没有 winget 就下 `https://pkgs.tailscale.com/stable/tailscale-setup-latest-amd64.msi` 静默装（HEAD 实测 200 / 38.8 MB）），`tailscale up` 打印的登录网址原样交给人工去点，装完用 `/v1/health` 里的 `tailscaleUrl` 校验插件是否已经看到 100.x，手机端写明应用商店、同一账号、Android 的 VPN 开关要常驻，并强调**必须重新扫一次二维码**（App 只存扫码那一刻的地址；旧配对记录可以之后撤销），最后用"关 WiFi 只用流量"验收。

顺带修了防火墙那条：原来的 runbook 只写 `-Profile Private`，但这台机器实测「以太网 = Public、Tailscale 网卡 = Private」，只开 Private 会让局域网连不上。现在统一用 `-Profile Any` 并在文档里写清原因（只开 8790 一个端口，除 health/pair 外都要设备 token）；第 9.5 步还会检查网卡分类，必要时用 `Set-NetFirewallRule` 改回 Any。

### 14.5 0.3.44：APK 从 136 MB 瘦到 72 MB（只留 arm64）

用户问「APK 这么大正常吗，基础是别人的包，会不会有我们用不到的东西」。量下来确实有一半是白带的：

| 部分 | 大小 | 结论 |
|---|---|---|
| `lib/x86_64/`（34 个 .so） | **67.4 MB** | 只给 x86_64 模拟器用，真机一律 arm64-v8a → **全部删除** |
| `lib/arm64-v8a/` | 61.6 MB | 留。其中 `libonnxruntime.so` 22.2 MB + `libsherpa-onnx-*` 8.9 MB = 本地语音那 31 MB；`libbarhopper_v3.so` 4.9 MB 是扫码用的 ML Kit；其余 ~26 MB 是 React Native / Hermes / Expo / Reanimated |
| `classes.dex` | 9.0 MB（压缩后 4.1） | R8/混淆要重编译，本机没 Android SDK，不动 |
| `assets/` | 6.6 MB（JS bundle 5.7） | Hermes 字节码本身，不动 |
| `resources.arsc` + `res/` | 2.6 MB | 多语言资源，`aapt2 optimize` 才能压，没 SDK，不动 |
| `META-INF/` | 0.3 MB | 签名 |

改法：`tools/dev/patch-apk.ps1` 新增 `-KeepAbis`，在 bundle 替换之后、签名之前把 `lib/<abi>/` 里不在名单中的条目删掉（`lib/` 是 STORED，删多少省多少）：

```powershell
powershell -File tools/dev/patch-apk.ps1 -BaseApk <上一版> -Bundle <hbc> -OutApk <out> `
  -Version 0.3.44 -ManifestVersion 0.3.44 -ManifestVersionFrom 0.3.43 -KeepAbis arm64-v8a
```

结果：`142,892,713 B → 75,170,906 B`（-47%），entries 1356 → 1322（正好 34 个 x86_64 条目），`lib/` 只剩 arm64-v8a 61,557,640 B，dex / bundle / resources.arsc 一个字节没动，v2 签名照旧（uber-apk-signer 的 zipalign 会重新对齐 STORED 的 .so）。SHA-256 `14B79788…A32FD`。

**没做的三个选项**（都写清了代价，将来要省空间再看）：
1. 语音栈 31 MB：只有放弃本地语音（SenseVoice + VAD）才省，功能会少一块，不做。
2. ML Kit 扫码 4.9 MB：换纯 Java 的扫码实现能省，但要改原生依赖、重新 Gradle 编译，本机没有 Android SDK。
3. `.so` 改成压缩 + 清单里 `extractNativeLibs=true`：能再省 ~25 MB，但要同时改二进制 AXML 与打包方式，弄错的表现是"装得上、一启动就崩"，而这里没有真机自动化测试兜底，不做。

要在 x86_64 模拟器里跑（`tools/verify/run-emulator-check.mjs`），打包时去掉 `-KeepAbis` 生成全 ABI 包即可。

### 14.6 插件 0.3.17：手机列表再也不显示空的「未命名对话」

用户第三次问「怎么又有一个未命名对话」。查磁盘确认了来源：`~/.dsh/sessions` 下有两个**只有一行 header** 的空会话，`records=1`，没有任何消息：

```json
{"type":"session","version":4,"id":"session-f8dc1d83…","createdAt":1795789629785,"cwd":"D:\\workspace\\demo-project\\export","isSeeded":false,"delegationDepth":0,"agentPreset":"standard"}
{"type":"session","version":4,"id":"session-0570fb75…","createdAt":1795797330507,"cwd":"C:\\Users\\PC\\Documents\\deepseek-harness\\default-workspace","isSeeded":false,"delegationDepth":0,"agentPreset":"standard"}
```

也就是说：**点「新建会话」的那一刻 DSH 就已经建了真会话**（不是 App 造的假行），用户没打字就退出，就留下一条空会话。DSH 的行里带 `blank: true`，而 `bridge.listSessions` 原来的过滤是「blank 且超过 24 小时才隐藏」——所以每次新建、退出，都会在「未分组」里挂一条「未命名对话」挂满一天。这就是"反复出现"的原因。

改法：`plugin/src/dsh/bridge.mjs` 的列表过滤改成 `row.blank !== true` 直接丢掉（手机端永远不列空草稿；App 走「新建会话」是拿 id 直接进会话页，不需要列表里那一行）。顺手删掉了因此不再使用的 `const now`。桌面端 DSH 仍会保留这些空草稿，那是上游行为，不影响手机。

验证：插件 168/168（新增 1 个用例：新鲜 blank、30 天的 blank 都不出现，`blank:false` 和没有 blank 字段的老会话保留）、`app` 无改动所以不用重打 APK。插件 0.3.17（148,899 B，SHA-256 `EB2F5BF4…0739D`），交付目录与朋友包已同步。

### 14.7 0.3.45：会话改成"发第一条消息才建"、设置加「退出应用」、电脑没开也能进

三件事一起做：

| 需求 | 改法 |
|---|---|
| 空草稿不要再出现 | `sessions.tsx` 的「新建会话」不再 POST，而是跳到 `/session/new`；`session/[id].tsx` 识别 `new` 为草稿（不 openSession、不 closeSession），**第一条消息发出时**才 `createSession → openSession → router.replace(真 id) → sendPrompt`。没发消息就退出 = 主机上什么都没建 |
| 设置里要有退出 | 设置 → 连接 新增「退出应用」（仅 Android，`BackHandler.exitApp()`，带确认）。和「断开连接」区分：后者只清 token |
| 电脑没开也要能进 | 新增 `lib/offline-cache.ts`：每次 `refreshSessions` 成功把 host + 会话列表（≤80 行）写进 AsyncStorage；`restore()` 失败（非 401）时读回来填进 store，并置 `offlineSince`。`index.tsx` 发现 `sessions.length > 0` 就照常进 `/sessions`，列表上方一条 `ConnectionBanner`「电脑端没开或连不上 · 下面是 X 的缓存」。SSE 自己重连，电脑一开就自动恢复 |

坑：store 新增了 `./offline-cache` 这个运行时依赖，而测试用 `sourceLoader` 手动解析模块——它直接 `require('@react-native-async-storage/async-storage')` 会崩，`reliability.test.mjs` / `send-prompt.test.mjs` 里补了内存版 AsyncStorage 垫片（`storage` Map），顺带让"缓存回退"可以真测。

验证：App 366/366（新增 1 个「主机不通时用缓存列表打开并置 offlineSince」用例）、`tsc --noEmit` 0、`expo lint` 0；APK 0.3.45（75,175,002 B，SHA-256 `E6351F53…8BAED`，config 0.3.45 / versionCode 47，仍只含 arm64-v8a）。插件没动，还是 0.3.17。

### 14.8 0.3.46：设置页有自己的返回键，危险按钮改成两步确认

两件小事，都是"防手滑"：

| 改动 | 说明 |
|---|---|
| 设置页返回键 | `_layout.tsx` 全局 `headerShown: false`，所以只有自绘 header 的页面才有返回入口；聊天页有（`BackIcon` + `onBack`），项目页是根页面不需要，只有设置页漏了。现在用 `ScreenTitle` 的 `left` 插槽放了一个 44×44 的返回圆钮，`router.canGoBack() ? back() : replace('/sessions')` |
| 三个危险按钮两步确认 | `confirmDanger()`：第一次弹窗说明后果，点确认后再弹一次"再确认一次 / 确定"才执行。作用于「重新配对」「断开连接」「退出应用」——项目页的齿轮就在屏幕右上角，滚动时很容易误触 |

验证：App 366/366、`tsc --noEmit` 0、`expo lint` 0；APK 0.3.46（75,179,098 B，SHA-256 `2AF8ACD6…F3EE6`，config 0.3.46 / versionCode 48，只含 arm64-v8a）。插件没动（0.3.17）。

**同步规则（用户 2026-11-28 要求）**：交付目录 `D:\AI项目\DSH-APK` 每次发版都更新；**分享目录 `D:\AI项目\DSH-分享` 不再自动跟随**，等用户明确说"同步"再拷 APK 并改 `SHA256SUMS.txt` / `安装说明.txt`。0.3.46 这次是用户点名要的同步，已对上（App 0.3.46 + 插件 0.3.17）。

### 14.9 2026-11-28：下载 403 复盘（不是功能坏了，是给了 D: 绝对路径）

用户点 `dsh-remote-0.3.46.apk` 报 403。插件 `error.log` 里一行就够：

```
GET /v1/sessions/session-e8f1…/file?format=bytes&path=D%3A%5CAI%E9%A1%B9%E7%9B%AE%5CDSH-APK%5Cdsh-remote-0.3.46.apk
403 forbidden 文件不在会话工作目录里，不能下载
```

`path` 是 `D:\AI项目\DSH-APK\…`——我上一条消息里的文件卡片直接给了绝对路径。`bridge.openFileStream` 只允许**会话工作目录内**的路径，D: 那个目录是靠 `dist\DSH-APK` 这条目录联接挂进来的，所以只有走联接的相对路径（`dsh-remote/dist/DSH-APK/…`）才在目录里。

实测（临时配对设备 → 两个路径各拉一次 → 撤销设备）：

| path | 结果 |
|---|---|
| `dsh-remote/dist/DSH-APK/dsh-remote-0.3.46.apk` | **200，75,179,098 B**（与文件大小一致） |
| `D:\AI项目\DSH-APK\dsh-remote-0.3.46.apk` | **403**（91 B 错误体） |

**规矩（以后都照这个）**：聊天里给下载链接、`present()` 里给文件，一律用**联接相对路径**（`dsh-remote/dist/DSH-APK/…`），不要用 `D:\AI项目\…` 绝对路径。另外 app 的下载失败提示只显示 `response has status: 403`，没把服务端的「文件不在会话工作目录里」带出来，是因为 `download-file` 那条路没解析错误 JSON——想让提示更准可以在 App 侧补（要重打 APK）。

顺手记一条可选项：如果希望 D: 绝对路径也能下，可以给插件加一个 `allowReadPaths` 白名单（配置里列出允许的根目录，`openFileStream` 除了 cwd 也认这些），代价是插件改版 + 重启 DSH，并且把"只能读工作目录"这条边界放宽一点。

**朋友包同步（用户要求"分享版本不能出现这种问题"）**：`D:\AI项目\DSH-分享` 当时已经是 App 0.3.46 + 插件 0.3.17（与交付目录哈希一致），所以只补了文档——`安装说明.txt` 加了两处：第 8 步开头写明「APK 直接传手机，不要在 App 里点下载」，常见现象表新增「下载报 403 / 文件不在会话工作目录里」的识别与处理。说明书里的版本号仍是 0.3.46 / 0.3.17，`SHA256SUMS.txt` 只覆盖两个二进制，哈希没变所以不用改。

### 14.10 插件 0.3.18：下载白名单 allowReadPaths（根治 403）

用户要求根治"下载 403"。根因不是大小，而是**路径**：`openFileStream`（大文件唯一能走的流式通道）只认会话工作目录。

| 改动 | 位置 | 说明 |
|---|---|---|
| 配置项 | `state/config.mjs` | `allowReadPaths`：绝对路径数组，`resolvePath` 归一化、去重；写相对路径直接报配置错误 |
| 判定 | `bridge.mjs` `openFileStream` | 允许集合 = 会话 cwd + `readRoots`；`isInsideDirectory` 大小写不敏感、按分隔符比较（`C:\a` 不会匹配 `C:\ab`）；拒绝时的文案改成「文件不在允许的下载目录里…可在插件配置 allowReadPaths 里放行」 |
| 透传 | `app.mjs` / `index.mjs` | `runtime.readRoots = config.allowReadPaths` → `new DshBridge({ readRoots })` |

顺带查清一个旧认知错误：**小文件其实一直能从任意路径读**——`readFile` 走 DSH 自己的 `workspaceFiles`，它不检查目录（实测 `C:\Windows\win.ini` 200）；403 只发生在大文件回落到 `openFileStream` 这条路上。所以"小文件能下、大文件 403"是两条不同通道造成的。

验证：插件 173/173（新增 5 个用例：白名单目录可下、未列入的目录禁止、`C:\a` 不匹配 `C:\ab`、没有配置时行为不变、相对路径仍按 cwd 解析，另有配置归一化/校验用例）、`plugin-entry` 的默认对象断言补了 `allowReadPaths: []`。

**本机配置已写**：`cordis.patch.yml` 的 dsh-remote 段加了
```yaml
    allowReadPaths:
      - 'D:\'
```
但 **DSH 的 patch 层只在启动时读一次**：插件代码是热加载的（`/v1/health` 已经报 0.3.18），配置不是——改完之后再测 `D:\AI项目\…` 仍然 403。所以这一项要**重启 DSH** 才生效。重启后同一路径应返回 200 / 75,179,098 B。

同步：交付目录与分享目录都换成插件 0.3.18（`35835C61…7E05`，149,544 B），App 仍是 0.3.46（未重打，纯插件改动）；两份 `SHA256SUMS.txt`、`说明.txt`、`安装说明.txt`（含 403 那一条改成白名单说法）都已更新。

### 14.11 插件 0.3.19：readFile 也受白名单管（补掉"小文件随便读"的洞）

0.3.18 只把 `openFileStream`（大文件的流式通道）关进了白名单，实测发现另一条通道完全没管：

```
GET /v1/sessions/<id>/file?format=bytes&path=C:\Users\PC\.dsh\.credentials.yaml
-> 200  3,904 B      ← 你的 API Key 文件
```

原因在 0.3.18 就查清了：`readFile` 把活交给 DSH 的 `workspaceFiles`，而它**不看目录**（`C:\Windows\win.ini` 也 200）。小文件走这条，大文件才走流式，于是出现了"小文件能下、大文件 403"的怪象。

改法：抽出 `assertReadablePath(row, path)` + `allowedReadRoots(root)`，让 `readFile` 在**询问 DSH 之前**先按同一套规则（会话 cwd + `allowReadPaths`）判定，`openFileStream` 复用同一个 helper。两条通道从此一个规则、一个提示文案。

验证：插件 174/174（新增「readFile 同一套白名单」用例：cwd 内放行、白名单目录放行、白名单外与 `C:\Windows\win.ini` 直接 `forbidden`，且**没有触达** `workspaceFiles`）。

同步：交付目录与分享目录换成 `dsh-remote-harness-0.3.19.tgz`（149,811 B，SHA-256 `CB0AECB3…9260D`），App 未重打（仍是 0.3.46）；两份 `SHA256SUMS.txt`、`说明.txt`、`安装说明.txt` 均已更新。

注意：写这份记录时运行中的插件还停在 0.3.18（磁盘已是 0.3.19，这次没触发自动热重载），**要重启 DSH 才生效**；生效后 `~/.dsh/.credentials.yaml` 应返回 403。

### 14.12 0.3.47：电脑没开时不再卡在启动页

用户实测：电脑关着打开 App，一直停在「正在恢复连接…」，进不去。原因在超时叠加：

| 环节 | 原来的等待 |
|---|---|
| `openClient` 里每个地址的 `health()` | `DEFAULT_TIMEOUT_MS = 30_000`，GET 还会重试一次 → **60 s/地址**，而配对存了两个地址 → 最多 **120 s** |
| 启动页 | 只有转圈，没有出口 |

于是"失败了会读缓存"那段代码要等两分钟才轮到。

改法（三处，App 侧）：

| 改动 | 位置 | 说明 |
|---|---|---|
| 整段恢复限时 | `lib/deadline.ts`（新，纯函数）+ `store.restore` | `withDeadline(openClient(...), 8000)`；超时抛 `DeadlineError`，catch 里转成 `ApiError(0,'timeout','电脑没有响应')`，照常走离线缓存分支 |
| 每次探测更短 | `store.openClient` | `new RemoteClient({ timeoutMs: 4000, retryDelayMs: 300 })`，配合 8 s 总时限 |
| 启动页给出路 | `index.tsx` | 3.5 s 后出现「连不上？手动输入地址」；点它直接进配对表单，不再只能干等 |

效果：电脑没开 → 最多 3.5 s 出现出口、8 s 内落到缓存列表（有缓存）或「连接未恢复」页（没缓存）。

验证：App 370/370（新增 4 个 `deadline` 单测：慢 promise 被切断、快 promise 透传、异常原样透传、定时器不残留）、`tsc --noEmit` 0、`expo lint` 0；APK 0.3.47（75,179,098 B，SHA-256 `B6E56236…0CDA3`，config 0.3.47 / versionCode 49，只含 arm64-v8a）。插件未改（0.3.19）。

按用户要求，这次**只更新交付目录 `DSH-APK`**，分享目录保持 0.3.46 + 插件 0.3.19，等他说同步再动。

### 14.13 0.3.48：启动直接进项目页，「正在恢复连接」改成页面上的提示

用户纠正了我上一版的做法：不要启动页 + 出口按钮，要**一进 App 就是项目页**，连接状态以提示的形式出现在页面上；超时后加载上一次的项目快照；设置页「线路」里再显示一个「连接超时」。

改法：

| 改动 | 位置 | 说明 |
|---|---|---|
| 不再等连接 | `index.tsx` | 只要本地有配对（`loadConnectionMeta()`），立刻 `router.replace('/sessions')`，`restore()` 在后台跑；只有**没配对过**才停在表单页。启动页只剩读 AsyncStorage 那一瞬（`正在打开…`） |
| 列表占位 | `store.restore` | 开始恢复时 `sessionsLoading = state.sessions.length === 0`（空列表显示骨架屏而不是"还没有会话"），失败时置 false |
| 页面提示 | `sessions.tsx` | 已有两处：`offlineSince` 显示「电脑端没开或连不上 · 下面是 X 的缓存」；连接中断时 `ConnectionBanner` 显示「正在连接电脑上的 DSH…」/「连接已断开…」 |
| 线路卡片 | `lib/link.ts` + `settings.tsx` | 新增首行「状态」：`正在连接电脑…` / `连接超时（电脑没开或网络不通）` / `认证失效，需要重新配对` / `未连接`；连接正常时不显示这一行 |
| 时限保留 | `store.openClient` / `restore` | 4 s/次探测 + 8 s 总时限（0.3.47 加的），所以提示最多挂 8 秒就会切到缓存 |

`connectionStateLabel()` 按错误文案分类：含「超时/timeout/没有响应」→ 连接超时；含「认证/token/配对」→ 认证失效；其余原样显示。

验证：App 371/371（新增「状态行」单测：连接中/超时/认证失效/其它错误/未连接/已连接六种）、`tsc --noEmit` 0、`expo lint` 0；APK 0.3.48（75,179,098 B，SHA-256 `47A3FB61…6F5`，config 0.3.48 / versionCode 50，只含 arm64-v8a）。插件未改（0.3.19）。分享目录按规矩没动（仍是 0.3.46）。

### 14.14 0.3.49：提示语缩短 + 「连不上要重启 App」的根因修掉

用户的三个反馈：

| 反馈 | 根因 | 改法 |
|---|---|---|
| 提示太长被截断 | 离线横幅是"标签 + （错误详情）"拼出来的：`连接已断开，正在自动重连…（电脑端没开或连不上 · 下面是 12 小时前的缓存）`，一行放不下 | `ConnectionBanner` 支持 `label` 覆盖；离线时只显示 `离线 · 上次同步 12 小时前`；各状态文案缩短为 `正在连接…` / `已断开，自动重连中` / `尚未连接`；有自定义 label 时不再拼接错误详情 |
| 连不上有时要重启 App | **`restore()` 失败后 `client` 是 null**，SSE 的重连循环没东西可重连，于是只能靠回到前台（`resume()`）或重启 | `sessions.tsx` 增加重试循环：`status === 'error' && baseUrl 存在 && 不是认证失效` 时，5 s 起、每次 ×1.8、封顶 30 s 调 `restore()`；两层横幅都加了「重试」按钮（列表页调 `restore()`，聊天页调 `resume()`） |
| 输入框提示太长 | `给 DSH 发消息…（输入 / 查看指令）` | `发消息…（/ 指令）`；运行中改 `运行中 · 排队发送`；默认 `发消息…` |

验证：App 371/371、`tsc --noEmit` 0、`expo lint` 0；APK 0.3.49（75,179,098 B，SHA-256 `B76D931D…961B`，config 0.3.49 / versionCode 51，只含 arm64-v8a）。插件未改（0.3.19）。

**分享目录已按用户要求同步**：`D:\AI项目\DSH-分享` 换成 App 0.3.49 + 插件 0.3.19，两个 txt 同步改：`SHA256SUMS.txt` 重写（`B76D931D…961B` / `CB0AECB3…9260D`），`安装说明.txt` 里 3 处 APK 文件名与校验命令改到 0.3.49（插件名保持 0.3.19）。旧的 `dsh-remote-0.3.46.apk` 已删。两目录同名文件哈希逐一交叉核对一致。

### 14.15 0.3.50 + 插件 0.3.20：电脑上挂着的选项，手机什么时候打开都能答

起因：用户半小时前在电脑上看到一个带「选项」的窗口，手机上什么都没有，怀疑是等太久自动关掉了。**不是超时**：插件的 `questionTimeoutMs` 默认 `0`（永不撤回），DSH 自己的超时也没触发（那轮到现在还是「运行中」，说明提示仍挂着没被回答）。手机上找不到入口，是三个真问题叠在一起：

| 现象 | 根因 | 改法 |
|---|---|---|
| 列表里看不出哪个对话卡住了 | 问答卡片、审批卡片只在会话页渲染；项目页只有「运行中」 | `sessions.tsx` 加黄色胶囊：会话行「待你回答」/「待确认」，项目头「待你回答」；数据直接来自全局 `questions`/`approvals`（问题优先——待答问题会挡住工具执行） |
| 手机没连着时问题直接交给电脑，之后再也拉不到 | `answerQuestionRequest` 开头有 `if (!hasMobileClients()) return next();`：没手机就完全不接管，`pendingQuestions` 里没有条目 | 删掉这条早退：两边同时拿到、先答者赢；条目一直留在 `pendingQuestions` 里，`GET /v1/questions` 随时列得出来 |
| 审批更糟：手机连着也要先压 90 秒才给电脑弹窗 | `answerApprovalRequest` 是「扣住请求等手机，超时才调 `next()`」，不是竞速 | 改成与提问同构的并发竞速：`next()` 立刻调用（电脑弹窗立即出现），手机同时可答；桌面获胜时补发 `approval.resolved` 让手机收卡片；超时只撤手机这一份，决定仍归桌面 |
| 电脑答了，手机卡片不收 | 审批的「桌面获胜」路径没有广播 | 新增 `emitApprovalResolved()`，`settle()` 作为唯一出口，任何一方获胜都广播一次（原 `answerApproval` 里那次广播已删，避免重复） |
| 错过的审批永久看不到 | App 从不调用 `GET /v1/approvals`，审批只有实时事件 | 新增 `refreshPrompts()`：并发拉 `/v1/questions` + `/v1/approvals`，用 `reconcilePrompts()` 合并（请求期间 SSE 新到的保留，宿主已不再列的剔除）；打开会话、回到前台、列表页连上都调 |

两个必须一起做的防护：

1. **早退删掉后要防「桌面 answerer 抛错 + 没手机」把一轮挂死**：捕获 `next()` 的同步异常，`!hasMobileClients()` 时原样抛回给 waterfall（有手机时则可以等手机答）。
2. **挂起条目要有上限**：`maxPendingPrompts`（默认 32），超了从最早的丢弃手机副本并广播 `cancelled`。被丢弃的条目只是手机不能答，desktop 的 promise 仍会 settle，不会挂住那一轮。

测试口径的变化：`refreshQuestions()` 从「只合并当前会话」改为全局（列表要跨会话打标记），`reliability.test.mjs` 里 `state.questions` 的期望由 `['qst_sync']` 改为 `['qst_sync','qst_other']`；新增 `approval-bridge.test.mjs`（5 例）与提问侧 3 例（无手机也留在列表、上限淘汰、桌面抛错不挂死）。

验证：插件 **180/180**、App **372/372**、`tsc --noEmit` 0、`expo lint` 0。APK **0.3.50**（75,183,194 B，SHA-256 `48458979…661E7`，config 0.3.50 / versionCode 52，只含 arm64-v8a，bundle 5,717,886 B）；插件 **0.3.20**（150,653 B，SHA-256 `2B7E5AE1…F35FD`）。

**这一版插件需要重启 DSH 才生效**（本轮唯一要人动手的地方）：0.3.20 已覆盖进 `node_modules\dsh-remote-harness`，但热加载没轮到它——`/v1/health` 仍报 `0.3.19`，`plugin_manager` 的 `set_plugin` 对 profile 级 bundle 直接报 `profile reload requires the root Include entry`（只在 patch 文件里改了没应用）。profile 的 `file:` 依赖已同步改指向 `dist\dsh-remote-harness-0.3.20.tgz`，重启后不会再退回旧版。分享目录**未动**（按用户要求，等明确说同步）。

### 14.16 0.3.51 + 插件 0.3.21：手机上答完，电脑那张卡片必须消失；下载的文件名不能被描述占据

用户两条反馈，根因都不在"逻辑没写"，而在"归属"和"命名"：

| 现象 | 根因 | 改法 |
|---|---|---|
| 手机上答完，电脑的选项卡片还留着 | 0.3.20 让两端**同时**拿到请求并竞速。但 DSH 客户端的卡片只能由**它自己回答**才关闭：`ui-user-questions` 的 `answerQuestion` 把卡片挂在 `card.trackRequest(completed.promise)` 上，而 `reconcile()` 删除卡片的条件是 `!rows.has(key) && !card.hasRequest() && !card.pending.hasWaterfall()` —— 卡片自己的请求还没结束，就永远不会被回收。手机上作答走的是插件在 host 侧的 promise，客户端那张卡的 promise 依然 pending，于是残留 | 放弃竞速，改成**归属制**：`hasForegroundClient()` 为真时由手机独占（`next()` 完全不调用，桌面根本没有卡片可残留），否则立刻 `next()` 交给桌面；持有期间每 5 s 轮询一次前台，锁屏/退到后台/开关 App 都会把请求交还给桌面（并广播 `question.resolved` 让手机收卡片） |
| 从「交付文件」卡片保存，文件名变成卡片的描述文字 | `deliverables.tsx` 里 `const name = file.label ?? basename(path)`，而 `label` 是给人看的描述（`DSH Remote App 0.3.50（arm64-v8a，75.2MB）——覆盖安装即可…`）。从文件查看器保存走的是另一条路径，所以名字是对的——同一个文件两个名字 | 新增 `fileNameFromPath()`，保存名一律取路径最后一段；卡片标题显示文件名、描述放到下面一行。`workspace-changes.tsx` 同一类问题（`file.display` 当文件名）一并改掉 |

新增 `POST /v1/presence`（App 每次切前台/后台各报一次，前台每 30 s 心跳一次，服务端 TTL 90 s），`capabilities` 不变。服务端 `foregroundClientCount()` 供 bridge 判定归属；设备撤销时清掉它的 presence。

验证：插件 **181/181**（新增 presence 路由用例；提问/审批两组用例按归属制重写）、App **373/373**（新增 `fileNameFromPath` 用例）、`tsc --noEmit` 0、`expo lint` 0。APK **0.3.51**（75,187,290 B，SHA-256 `64FC7770…BA036`，config 0.3.51 / versionCode 53，只含 arm64-v8a，bundle 5,722,393 B）；插件 **0.3.21**（151,174 B，SHA-256 `F467121A…D114CE`）。

**0.3.21 同样需要重启 DSH 才生效**（profile 级插件不能热切换，见 14.15）。另外记一笔教训：上一轮为了让插件热加载去调 DSH 的 `plugin_manager.set_plugin`，它在 `cordis.patch.yml` 里写下 `disabled: true` 却 `application: failed`，用户重启后插件直接不加载、8790 不起——**profile 级 bundle 不要用 set_plugin 切换，宁可让用户重启**。

### 14.17 插件 0.3.22：归属制被否，回到「两边同时收到、谁先答算谁的」

用户在真机上用过 0.3.21 的归属制后否掉了它：他要的是两边都收到，手机先答就让电脑那张卡片失效、卡片他自己关。所以 `bridge.mjs` 退回 0.3.20 的并发竞速（`next()` 立刻调用 + 手机并行作答 + 桌面获胜时广播 `approval.resolved` / `question.resolved`），App 侧 0.3.51 的改名修复保留，presence 只保留"记录"能力（`POST /v1/presence` + `foregroundClientCount()`，不再参与归属判断，`index.mjs` 也不再传 `hasForegroundClient`）。

留存的已知限制（写进 §15）：手机先答时，电脑那张卡片要人工关掉；之后再在电脑上点，因为请求已经 settle，不会覆盖手机答案。

验证：插件 **180/180**（提问/审批两组用例回到竞速口径，presence 路由用例保留）、App **373/373**（0.3.51 未改，不需要重打）。插件 **0.3.22**（151,250 B，SHA-256 `6B4C7E20…60DEB`）；APK 仍是 **0.3.51**（`64FC7770…BA036`）。**分享目录已按用户要求同步**：`D:\AI项目\DSH-分享` 换成 App 0.3.51 + 插件 0.3.22，`SHA256SUMS.txt` 重写、`安装说明.txt` 里 3 处 APK 文件名与 3 处插件名已改（0 残留），两目录同名文件哈希逐一核对一致。

### 14.18 App 0.3.52：「回到最新」明明在最底下还一直显示

| 现象 | 根因 | 改法 |
|---|---|---|
| 会话已经滑到底部，底部仍浮着「回到最新」，而且新内容越堆越多 | 列表是 `inverted` + `maintainVisibleContentPosition={minIndexForVisible:0}`，插入新行/单元变高都会让 `contentOffset.y` 自己变大。旧逻辑 `onScroll` 里 `next = y <= 56`，把这种**布局导致的位移**当成用户滑走，于是 `following=false` 永久停掉自动跟随，新内容就停在可视区下面 → 提示常亮 | 新增 `lib/scroll-follow.ts` 的 `followUpdate()`：**只有手指**（`onScrollBeginDrag`/`onMomentumScrollBegin`）能把 `following` 关掉；靠近底部一律恢复跟随；非拖动引起的位置变化不但不关跟随，还把视图拉回 `offset 0`。`onMomentumScrollEnd` 按最终位置再判一次 |

验证：App **377/377**（新增 `scroll-follow` 四组用例：布局位移跟回、只有手指能滑走、靠近底部恢复、阈值边界）、`tsc --noEmit` 0、`expo lint` 0。APK **0.3.52**（75,187,290 B，SHA-256 `27E57E78…DFB5`，config 0.3.52 / versionCode 54，bundle 5,720,842 B）。插件未改（仍是 0.3.22）。分享目录**未同步**（按用户规则等明确说同步，现为 0.3.51 + 0.3.22）。

### 14.19 0.3.53 被否决 → 0.3.54：每页仍是 100 条，用「分块传输」防超时

先按用户要求把 0.3.53 整套回退到 0.3.52（源码逐文件改回、交付目录换回 0.3.52、哈希核对）。用户随后明确两条边界：**输入框预览可以做**，但**每页消息量不允许减少**，并让我找别的防超时办法。于是 0.3.54：

| 问题 | 0.3.53 的做法（被否决） | 0.3.54 的做法 |
|---|---|---|
| 加载更早偶发超时 | 每页 100 → 30 条 | **一次仍取 100 条**，但拆成 3 块请求：`OLDER_CHUNK_MESSAGES = 34` → 34 + 34 + 32。单次载荷从约 2 MB 降到约 0.6 MB（实测 `session-a2660d2b`：2.07 MB / 1121 ms → 0.59 MB / 332 ms），抖动窗口小得多 |
| 中途失败 | 整页丢弃 + 红横幅 | 已拿到的块**先合并显示**，`cursor` 推进到最旧一条，下次点从断点继续；只有**第一块**就失败才报错（沿用原来的 `current.error`，没有新增字段） |
| 单请求超时 | 75 s | `HISTORY_TIMEOUT_MS = 60 s`，只对 history 这一条请求生效（`request/send` 增加可选 `timeoutMs`） |
| 输入框预览 | 44×44 缩略图 + 全屏 Modal | 保留同样的做法：缩略图可点开全屏（`Image.getSize` 取像素尺寸、`base64Bytes` 算体积、显示格式），预览里可直接移除 |

验证：App **379/379**（新增：一次点击按 `[34,34,32]` 分块且 `beforeSeq` 依次为 `[399,365,331]`、末块后 cursor=300；中途失败只保留首块不报错；首块失败才报错）、`tsc --noEmit` 0、`expo lint` 0。APK **0.3.54**（75,191,386 B，SHA-256 `51FB1DA2…49F8`，config 0.3.54 / versionCode 55，bundle 5,728,356 B）。插件未改（0.3.22），**不需要重启 DSH**。分享目录未同步（等用户说；现为 0.3.52 + 0.3.22）。
### 14.20 App 0.3.55：下载时显示速度

原来进度卡片只有文件名、线路、进度条和百分比（`lib/download-progress.ts` 只存 `fraction`）。加速率要把**字节计数**带上，因此：

| 位置 | 改动 |
|---|---|
| `lib/downloads.ts` | `onProgress(fraction, bytes?)`：`progressReporter` 把 `{ written, total }` 一起给出（`totalBytes = -1` 表示服务端没给 Content-Length，此时只给 `written`）；SAF 本地拷贝 `copyThroughHandles` 也按块报 `{ written, total }` |
| `lib/download-progress.ts` | 新增 `measureSpeed(samples)`（纯函数）+ `DownloadSample`：每次回调记一条 `{at, bytes}`，只保留最近 `SPEED_WINDOW_MS = 1200 ms`、最少要 `SPEED_MIN_SPAN_MS = 250 ms` 的跨度才算得出；速率做 `0.6·旧 + 0.4·新` 平滑，`startDownload` 清空，避免上一次的速度残留 |
| `components/chat/download-action.tsx` | 卡片右侧把百分比和速率上下排（`formatSpeed`），无障碍文案也带上速率 |
| `lib/download-files.ts` | 新增 `formatBytes` / `formatSpeed`（`820 KB/s`、`1.2 MB/s`、`≥1 GB` 显示 GB） |

降级行为：拿不到字节数的通道（例如某些 SAF 直写路径）只不显示速率，进度条照旧。

验证：App **382/382**（新增：`measureSpeed` 的跨度/回退判定、卡片从字节计数学到 ≈1 MB/s、无字节数时只有进度）、`tsc --noEmit` 0、`expo lint` 0。APK **0.3.55**（75,191,386 B，SHA-256 `EC8B6624…8477`，config 0.3.55 / versionCode 56，bundle 5,728,538 B）。插件未改（0.3.22），**不需要重启 DSH**。分享目录未同步（等用户说；现为 0.3.52 + 0.3.22）。



### 14.21 0.3.56 + 插件 0.3.23：大文件断点续传（HTTP Range）

用户在外面只能走中继，300 ms RTT + 丢包让 75 MB 的 APK 下不完；而插件不支持 `Range`、App 用的是 `File.downloadFileAsync`，断了就从头再来。

| 位置 | 改动 |
|---|---|
| 插件 `src/net/range.mjs`（新） | `parseByteRange(header, size)`：只认单个 `bytes=` 范围，返回 `{start,end}` / `'invalid'` / `undefined`。后缀范围 `bytes=-N` 也支持；多段范围、未知单位、越界一律 `'invalid'` —— **不能因为解析不了就悄悄回整份文件**，那会把续传变成重下 |
| 插件 `src/net/server.mjs` | `GET /v1/sessions/:id/file` 三个分支都接 Range：流式（`createReadStream(path,{start,end})` → 206）、内存缓冲（`subarray` → 206）、越界 → 416 + `content-range: bytes */size`；200 响应补 `accept-ranges: bytes` |
| App `src/lib/download-resume.ts`（新） | `resumePlan({have,status,contentRange,contentLength})` 纯函数：206→从 `have` 续、200→（主机忽略了 Range）截断重下、416→已完整、缺尺寸时不给 `total` 以免进度变 NaN |
| App `src/lib/downloads.ts` | `downloadToCache` 改成流式：用 `expo/fetch`（唯一带流式 body 的 fetch）读 `response.body`，按 `FileMode.Append` 写进缓存里的 `dsh-download-part-<url hash>`；断了保留该文件，最多重试 3 次（间隔 0.6/1.2 s），下次自动 `Range: bytes=N-`。取消则删掉；成功才删。分享面板那条路径改成直接写进最终文件（`downloadToCache(input, options, target)`），不再依赖 `move()` |

兼容退路很重要：Node 测试环境和没有 `expo/fetch` 的运行时，`streamFetch()` 返回 undefined、`File` 也可能没有 `open()`，此时退回 `File.downloadFileAsync`（不能续传但能存），所以 `downloads.test.mjs` 里那些「下载一次」「取消删文件」的断言仍然成立。

验证：插件 **189/189**（新增 `range.test.mjs` 5 例 + `file-range.test.mjs` 4 例：200 带 `accept-ranges`、`bytes=400-` → 206 且 `content-range: bytes 400-999/1000`、闭区间精确、越界/多段/错单位 → 416）；App **387/387**（新增 `download-resume.test.ts` 5 例）；`tsc --noEmit` 0、`expo lint` 0。APK **0.3.56**（75,203,674 B，SHA-256 `D6B39E75…30A9`，config 0.3.56 / versionCode 57，bundle 5,737,832 B）；插件 **0.3.23**（152,250 B，SHA-256 `E1A7AC1E…5EA3`）。**插件需要重启 DSH 才生效**。



### 14.22 App 0.3.57：往上滑「拉不动」、不再锁定最下面（14.18 那版的过度修正）

14.18 为了修「回到最新常亮」，把**所有非手势的位移都拉回 0**。结果手势开始时 `dragging` 在 `onScrollEndDrag` 就被清成 false（惯性还在跑），这中间来的一个 `onScroll` 就被判成"布局漂移"→ 立刻 `scrollToOffset(0)`，用户手感就是**往上滑被拽回去、拉不动**；同时 `following` 在拖拽期间被置 false，于是又**不锁定最下面**了。

| 位置 | 改法 |
|---|---|
| `lib/scroll-follow.ts` | 拆成两个纯函数：`followAfterScroll(state, {settle})` 只决定"是否跟随"（≤56px 一定跟；手势中一定不跟；非手势时保持不变），`shouldSnapBack(state)` 只在 **非手势** 且 `following` 时才为真 |
| `components/chat/message-list.tsx` | 手势窗口 = `onScrollBeginDrag` → `onMomentumScrollEnd`；`onScrollEndDrag` 只挂一个 200 ms 兜底定时器（惯性真正开始时被 `onMomentumScrollBegin` 取消），窗口内**绝不回拉**。松手/惯性结束时用 `settle: true` 按最终位置判一次跟随。`jumpToLatest()` 会清掉手势状态与定时器 |

验证：App **389/389**（`scroll-follow` 6 例重写：布局位移跟随并回拉、手势中不跟随也不回拉、已离开者不受后续布局影响、靠近底部恢复、松手按最终位置判定、阈值边界）、`tsc --noEmit` 0、`expo lint` 0。APK **0.3.57**（75,203,674 B，SHA-256 `18B47832…65E0`，config 0.3.57 / versionCode 58，bundle 5,740,487 B）。插件未改（0.3.23），**不需要重启 DSH**。

顺带把「浏览器能下、App 不能下」的疑问查清了：浏览器那条走 Cloudflare 边缘（实测 1.64 MB/s），App 那条走 Tailscale 东京中继（PC→DERP 280–300 ms），差的是**路径**不是代码。



### 14.23 连接路线、速度实测与风险清单（2026-11-30）

把「手机怎么连上电脑」一次性查清楚，结论落进 `docs/remote-access.md`（README 入口同步指向它）。

| 实测项 | 结果 |
|---|---|
| 家宽上行（Cloudflare 边缘，同一文件） | 8 MB / 6.04 s = **1.32 MB/s**；同一文件走 Tailscale 东京中继只有几十 KB/s |
| `tailscale ping` 手机（DERP tok） | 412–449 ms 常态，抖动到 1.1 / 2.1 / 2.8 s，15 次里 1 次超时 |
| 本机 → 东京 / 香港 DERP（TCP 443） | 333 / 378 ms，抖动到 **1332 / 1356 ms**，3 次里 1 次连不上 |
| 本机 → 阿里云 | 9 ms（国内正常，说明慢在国际段） |
| 手机当前 Tailscale 端点 | `192.168.10.109` → 在家是直连，所以在家本来就快 |

**关键发现：局域网直连从来没通过。** 以太网被 Windows 识别成「公用网络」，`Get-NetFirewallRule` 里既没有 `DeepSeek Harness.exe` 的入站规则、也没有 8790 的端口规则，入站一律被拒。在家能用是因为 Tailscale 给自己的虚拟网卡装了放行规则，同一局域网内它自己走直连。

放行命令必须带 `-RemoteAddress` 限网段，否则笔记本在咖啡厅 Wi-Fi 上会对整网开放：

```powershell
New-NetFirewallRule -DisplayName "DSH Remote 8790" -Direction Inbound -Protocol TCP -LocalPort 8790 -RemoteAddress 192.168.10.0/24 -Action Allow -Profile Any
```

**排除与合规结论：**

- **Radmin VPN**：只有 Windows 端，Android 没有官方 App，不可用。
- **樱花 frp**：国内节点用 TCP 隧道跑明文 HTTP，官方[建站条件表](https://doc.natfrp.com/faq/site-inaccessible.html#site-requirement)标 **×**；而「应用的 HTTP API（国内节点）」在[自动 HTTPS](https://doc.natfrp.com/frpc/auto-https.html) 里标 **必须**。TLS 需要 App 信任的证书，官方用免费 `nyat.app` 子域 + 服务端下发证书解决 → **不需要自有域名、不需要备案，但要实名￥1**，免费档 10 Mibps + 5 GiB/月；插件侧 `tunnel: static` + `publicUrl` 即可接。

**风险结论**（详见 `docs/remote-access.md#安全风险与加固`）：公网 IP + 端口转发最危险（明文暴露，叠加 `allowReadPaths: ['D:\']` 等于整盘可读）；Cloudflare 隧道 TLS 在边缘终止（明文对 Cloudflare 可见）；樱花在本地 frpc 终止（中继只见密文），但 `nyat.app` 的证书与 DNS 都在服务商手里；Tailscale 的真实边界是账号而非传输；`pairingRequired` 不能关，配对码 6 位 / 10 分钟 / 错 5 次锁 5 分钟。

**后续动作（2026-11-30）：**

- `allowReadPaths` 从 `D:\` 收窄为**只剩** `D:\AI项目\DSH-APK`（只改 profile 补丁层，**下次重启 DSH 才生效**；会话工作目录始终可读）。
- 朋友包并入交付目录：`D:\AI项目\DSH-分享` → `D:\AI项目\DSH-APK\DSH-分享`（4 个文件哈希逐一核对一致，旧目录已删，`dist\DSH-分享` 联接重新指向新路径）。以后同步朋友包改这个路径。
- 路线表移除「公网 IP + 端口转发」，安全风险表同步删掉该行，只在开头留一句排除说明。
- 防火墙那条**决定不加**：在家走 Tailscale 已经是局域网直连（`curAddr=192.168.10.109`），放行 8790 只是"万一 Tailscale 挂了"的备用线路，不影响当前速度。

约定：路线表以后跟着实测走，改完顺手同步 `docs/remote-access.md` 与 README 入口。

### 14.24 App 0.3.58：排队消息真正插入后「待插入」不消失

现象（2026-12-01 00:22，会话 `session-a074e858`）：手机在运行中排队一条消息并「提前」，电脑端已经把它当作用户消息显示，手机端却一直停在「排队中 1 条 / 待插入」，聊天里也没有自己那条。

会话日志（`session.v4.jsonl.zstd` 是多帧 zstd，必须逐帧解码才能读全，单帧只解出 195 字节的会话头）里的三段事件说明了原因：

| seq | 事件 | 含义 |
|---|---|---|
| 7511 | `agent/inbox/spliced` target `next-turn` | 消息进队列 |
| 7513 | `agent/inbox/spliced` target `next-step` | 点了「提前」，绑定到下一步 |
| 7518 | `user/message` surfaceOp=append | 主机真正插入并写进会话（距 7513 约 7 分钟，要等这一轮走到下一步） |

| 位置 | 改法 |
|---|---|
| `lib/queue.ts` | 新增 `dropQueueItem(items, itemId)`：命中才换新数组，否则返回原引用，无关消息不触发排队条重渲染 |
| `lib/store.ts` | `applySessionEvent` 里 `user/message` 先取 `data.id`（退回 `source.rpcId`），在同一个 set 里删掉对应排队行；`turn/end` **和** `user/message` 之后都 `refreshQueue()`，不再只等整轮结束 |

排队行和消息 id 能对上，是因为插件 `queueSnapshot()` 拿 `inbox` 里 message.id 当 `itemId`，`user/message` 复用同一个 id；`queue.test.ts` 加了用例（含"没有匹配时返回同一个数组"）。

App **390/390**、`tsc --noEmit` 0、`expo lint` 0。APK **0.3.58**（75,207,770 B，SHA-256 `C1BEFB1D…8956`，config 0.3.58 / versionCode 59，bundle 5,741,316 B）；插件未改仍是 0.3.23，**不需要重启 DSH**。上一版 0.3.57 留在 `D:\dsh-apk-stage`。

未复现的部分：为什么手机连 `user/message` 都没渲染。把真实事件喂给 `buildTranscript()` 能正常产出用户气泡，说明渲染侧没问题，怀疑那一刻手机的订阅流没收到或 `current.sessionId` 不匹配。`refreshQueue()` 是兜底：即使该事件丢了，下一次刷新也会把排队行清掉。若重开会话仍看不到那条消息，说明是投递问题，需要按 `session.event` 逐帧抓一次。

### 14.25 App 0.3.59：记住所有地址并自动择优（修「主地址连不上只显示离线」）

场景（2026-12-01 14:40）：手机在家的 Wi-Fi 里，把 Tailscale 关掉后 App 一直显示「离线」，点「重试」也回不来；同一时刻手机浏览器能打开 `http://192.168.10.40:8790/v1/health`。

根因不在探测逻辑（`restore()` 本来就会并发测两条地址），而在**只有两条地址，且失败后只试一条**：`resume()` 的 catch 里只挑一个 `other` 试一次，配对/恢复时又只合并 `baseUrl + altBaseUrl`。地址一旦多起来（局域网 + Tailscale + 公网隧道），两条根本装不下。

| 位置 | 改法 |
|---|---|
| `lib/origin-race.ts` | 新增纯函数 `mergeOrigins(known, learned)`：已有列表在前、新学到的追加、大小写与尾斜杠去重 |
| `lib/types.ts` | `ConnectionState.origins`、`StoredConnectionMeta.origins`、`HostInfo/Health.publicUrl` |
| `lib/config.ts` | 读元数据时把老的 `baseUrl/altBaseUrl` 折进 `origins`，旧安装升级不丢地址 |
| `lib/store.ts` | `knownOrigins()` 统一取列表；`restore/connect/switchOrigin` 把主机自报的 `tailscaleUrl`、`publicUrl` 并进列表并持久化；`resume()` 失败时**逐个**试剩余地址，不再只试一个 |
| `lib/link.ts` + `settings.tsx` | 连接卡片显示「地址 + 备用地址（N 条）」，把自动换线这件事摆到明面上 |

主机自报地址这一条很关键：以后加了隧道或 Tailscale 地址变了，App 不用重新配对就能学到新路。

验证：App **393/393**（origin-race 加 `mergeOrigins` 4 例、link-rows 加多地址 2 例）、`tsc --noEmit` 0、`expo lint` 0。APK **0.3.59**（75,203,674 B，SHA-256 `D1E222B6…151A`，config 0.3.59 / versionCode 60，bundle 5,740,609 B）；插件未改，**不用重启 DSH**。

同时记录 L2 的实测进展：给 8790 加了**限网段**的入站规则（`-RemoteAddress 192.168.10.0/24`），手机浏览器随即能打开；不加规则时手机一定超时（这台机器的以太网被识别成「公用网络」，且没有任何 8790 放行规则）。Cloudflare 快速隧道此刻建不出来（`quick tunnel provisioning failed with status 429`，限流），W2 的 App 侧实测待补。

### 14.26 插件 0.3.24 + App 0.3.60：主机自己上报局域网地址

14.25 让 App 记住了所有地址，但它能学到的只有主机主动报的 `tailscaleUrl` / `publicUrl`——局域网地址只写在二维码里。于是「按 Tailscale 配对、在家关掉 Tailscale」的人，列表里根本没有局域网那条，重试也换不过去。用户明确要求这条修法**不许把任何固定 IP 写进插件或 App**（这些包要发给别人用），所以只能由主机在运行时读自己的网卡。

| 位置 | 改法 |
|---|---|
| `plugin/src/pairing/files.mjs` | 新增 `lanUrls(port, interfaces)`：复用 `lanAddresses()`，只保留 RFC1918（192.168/10/172.16-31），排除 Tailscale / Radmin / 虚拟机网桥 |
| `plugin/src/net/service.mjs` | `hostPayload()` 与 `pairingHostPayload()` 增加 `lanUrls`，仅回给**已认证设备**；`/v1/health` 是公开路由，故意不带（隧道访问者看不到内网地址） |
| `plugin/src/net/app.mjs` | `service.lanUrlsProvider = () => lanUrls(state.port, interfaces)`，每次请求现读 |
| `app/src/lib/types.ts` | `HostInfo.lanUrls?: string[]` |
| `app/src/lib/store.ts` | `restore()` 与 `connect()` 合并 `host.lanUrls`，和 Tailscale/公网地址一样进列表 |

地址全部来自 `os.networkInterfaces()` 的当次结果，插件里唯一的常量是 `127.0.0.1`（loopback 兜底）。别人把插件装到自己电脑上，报的是他自己那台机器的地址。

验证：插件 **189/189**（`/v1/host` 断言 `lanUrls` 是数组且都是 RFC1918）、App **393/393**、`tsc --noEmit` 0、`expo lint` 0。App **0.3.60**（75,207,770 B，SHA-256 `5A65A275…75F1`，config 0.3.60 / versionCode 61，bundle 5,743,258 B）；插件 **0.3.24**（152,552 B，SHA-256 `6390E03E…832D`）。**插件变了，要重启一次 DSH**；App 覆盖安装即可。

### 14.27 App 0.3.61：「线路」卡片按地址类型分行

用户看不懂「地址 / 备用地址（N 条）」，要求直接写清楚每条是什么地址。

| 位置 | 改法 |
|---|---|
| `lib/link.ts` | 新增 `originKindLabel()`（本机 / 局域网 / Tailscale / 公网）；`linkRows()` 改成一条地址一行，当前那条带「（当前）」，同类多条加序号（局域网地址 2） |
| `lib/__tests__/link-rows.test.ts` | 三处旧断言（「地址」「备用地址」）改到新标签，并新增「三类地址分行」「同类编号」两例 |

验证：App **393/393**、`tsc --noEmit` 0、`expo lint` 0。APK **0.3.61**（75,203,674 B，SHA-256 `F3DA520A…884E`，config 0.3.61 / versionCode 62，bundle 5,740,754 B）。插件仍是 0.3.24，**要重启 DSH 才生效**。

### 14.28 App 0.3.62：交付文件里一个保存，两个都变「保存中」

现象：一张「交付文件」卡片里有两个文件，点其中一个保存，**两行都显示「保存中…」**，另一个按钮也点不动。

根因在 `components/chat/deliverables.tsx`：整个卡片只调用了一次 `useSaveDownload()`，把它那一个 `busy` 传给了 **每一行** 的 `SaveButton`。`busy` 本身是 `useState`（每个 hook 实例独立），所以问题不在状态共享，而在**只有一个实例**。

| 位置 | 改法 |
|---|---|
| `components/chat/deliverables.tsx` | 拆出 `DeliverableRow` 组件，每行自己调用 `useSaveDownload()`，`busy` 天然按行独立；顺带确认 `workspace-changes.tsx`（`FileDiff` 本来就每文件一个组件）和 `session-files.tsx`（每图一个组件）没有同样的问题 |

并发保存本身是允许的：`startDownload()` 不拒绝第二次，进度卡片显示最新的那条，`finishDownload(id)` 按 id 判断，不会把别人的卡片清掉。

验证：App **393/393**、`tsc --noEmit` 0、`expo lint` 0。APK **0.3.62**（75,207,770 B，SHA-256 `8E4649B1…CC92`，config 0.3.62 / versionCode 63，bundle 5,741,750 B）。插件仍是 0.3.24。

### 14.29 事故：用 PowerShell 改 JSON 写进 BOM，DSH 起不来

2026-12-01 15:34，DSH 启动即报 `Unexpected token '\uFEFF', "\uFEFF{\n \"name\"..." is not valid JSON`，崩在 `readProfileManifest`（`dsh-app-boot/lib/index.js:1697` 的 `JSON.parse`），应用直接拒绝启动。

| 环节 | 事实 |
|---|---|
| 我做了什么 | 改插件版本和 profile 依赖时用了 `Set-Content -Encoding utf8` + `-NoNewline` |
| 为什么会坏 | Windows PowerShell 5.1 的 `-Encoding utf8` **写的是带 BOM 的 UTF-8**；`JSON.parse` 不认 BOM，第一个 token 就是 `\uFEFF` |
| 坏在哪个文件 | `C:\Users\PC\.dsh\profiles\desktop\package.json`（profile manifest）。插件自己的 `package.json` 也中了，但 Node 的 `require` 会剥 BOM，所以没当场爆 |
| 怎么恢复的 | 用户用别的 AI 把 BOM 去掉（同目录留下 `package.json.bak-bom-20261201-153607` 作为痕迹） |

**硬规则（写进日常，不再犯）：**

1. **JSON / YAML / 任何结构化配置，禁止用 PowerShell 的 `Set-Content`/`Add-Content` 改写**。要么用 `edit` 工具做局部替换，要么交给 Python（`Path.write_bytes(text.encode("utf-8"))`），要么用 `[IO.File]::WriteAllText($p, $t, [Text.UTF8Encoding]::new($false))`。
2. 写完必须**立刻验证**：JSON 用 `json.load` / `JSON.parse` 解析一遍，YAML 用 `yaml.parse`；不要只看命令返回码。
3. 改动 profile 的 `package.json`、`cordis.patch.yml` 这类“起不来就没救”的文件前，先确认能不能一眼回滚。

事故后复核（2026-12-01 15:50 之后）：

| 检查 | 结果 |
|---|---|
| `plugin/package.json` | 已去 BOM，`json.load` 通过，version 0.3.24 |
| `profiles/desktop/package.json` | 无 BOM，内容正确（依赖指向 0.3.24 的 tgz） |
| 全仓库/profile 扫 BOM（跳过 node_modules） | 只剩用户留下的 `package.json.bak-bom-*` |
| 插件 tgz | 重新打包：`package/package.json` 无 BOM，36 个文件；SHA-256 `1D0A54E9…68B8`（152,551 B），旧包 `6390E03E…` 作废 |
| 插件功能 | `/v1/host`（带 token）返回 `lanUrls: http://192.168.10.40:8790`；`/v1/health`（公开）**不含** `lanUrls`，符合设计 |
| 运行版本 | `GET /v1/health` → `pluginVersion: 0.3.24`（重启后已生效） |
| APK 0.3.62 | 75,207,770 B，SHA-256 `8E4649B1…CC92`，1322 个条目，`assets/index.android.bundle` 5,741,750 B，与 `SHA256SUMS.txt` 一致 |

### 14.30 App 0.3.63：樱花 frp 每日签到入口；W3 成为第一条可用的出门线路

**樱花 frp 打通了。** 用户按 14.23 的合规路径配好：TCP 隧道（浙江电信节点，远程端口 29191）→「自动 HTTPS」= 自动 → 绑 `dev.u00000.nyat.app` → 启动器拉起。frpc 日志显示 `已从服务器为 dev.u00000.nyat.app 加载证书 [CN = *.u00000.nyat.app]`。

| 验证 | 结果 |
|---|---|
| 电脑 `curl https://dev.u00000.nyat.app:29191/v1/health` | **200**，冷启 1.23 s（含 DNS+TLS），热连 **0.19 s** |
| 证书 | `CN = *.u00000.nyat.app`，有效期到 2027-03-01，系统信任 |
| 手机**移动数据**下配对 | **成功** —— 前三条路（Cloudflare 隧道 / 打洞 / 直连）都在这一步失败过 |

对比 Cloudflare 快速隧道：同样是 HTTPS 出站，但 `*.trycloudflare.com` 在这张流量卡上被污染了系统 DNS（浏览器靠 DoH 能开，App 走系统 DNS 就超时，主机日志里一条 `POST /v1/pair` 都没有）。国内节点 + `nyat.app` 没有这个问题，所以 W3 取代 W2 成为"出门"的主选。

| 位置 | 改动 |
|---|---|
| `app/src/app/settings.tsx` | 新增「樱花 frp」卡片：「每日签到领流量」按钮，`Linking.openURL('https://www.natfrp.com/user/')` 跳系统浏览器。刻意不代管账号、不内嵌 WebView——签到要登录，凭据不该经过 App。免费档每月 5 GiB，签到是唯一的免费增量 |

验证：App **393/393**、`tsc --noEmit` 0、`expo lint` 0。APK **0.3.63**（75,207,770 B，SHA-256 `90260182…43A2`，config 0.3.63 / versionCode 64，bundle 5,742,415 B）。插件未改，不用重启。

**构建暂存目录搬家（用户要求）**：`D:\dsh-apk-stage`、`D:\dsh-plugin-stage` 已删除，改到 `D:\AI项目\_stage`，`D:\` 根目录不再留任何东西。注意 `patch-apk.ps1` 在中文路径下偶发 `uber-apk-signer` 失败（第一次跑挂了、重跑就好），失败时会在输出目录留下 `.patch-*` 临时夹，要手动清。

### 14.31 App 0.3.64：设备不再重复计数；输入框草稿会保存

用户报了两件事：

> 「不小心把设置里已配对的其他设备给删了，后来才反应过来那是其他连接方式的配对……已配对设备应该是一个设备一行，不是一个设备好几个。」
> 「输入框里输入的东西，退出之后会自动清除，再点进对话要重新输入，能不能退出后保存。」

**① 设备重复的根因**：`deviceId` 存在连接元数据里（`dshremote_connection_v1`），而「重新配对」会 `clearConnectionMeta()` 把它一起抹掉；`connect()` 于是 `meta?.deviceId ?? randomUuid()` 生成新 id，主机 `devices.pair()` 按新 id 建档 —— **每换一种连接方式就多一台"设备"**，删其中一行看起来就像删掉了一条连接方式。

| 位置 | 改法 |
|---|---|
| `lib/config.ts` | 新增 `loadDeviceId()` / `saveDeviceId()`，用独立键 `dshremote_device_v1` 保存，不随连接元数据一起被清 |
| `lib/store.ts` | `connect()` 取 `loadDeviceId() \|\| meta.deviceId \|\| randomUuid()`，成功后写回；`restore()` 也把 `meta.deviceId` 回填，保证以后重配对复用同一个 id |

主机侧 `devices.pair({ deviceId })` 对已存在的 id 是「重新发 key」，所以之后不管换几条路配对，设备列表永远一行。

**② 草稿保存**：新增 `lib/drafts.ts`（AsyncStorage，键 `dshremote_draft_v1:<sessionId>`，上限 8000 字，空草稿直接删键）。会话页把输入状态换成 `{ sessionId, text }` 对——切换会话时字段自然为空，不用在 effect 里 `setState`（`react-hooks/set-state-in-effect` 会拦），恢复的草稿也不可能落到别的会话上。停止输入 250 ms 后落盘，发送成功时 `clearDraft()`。

验证：App **398/398**（新增 `drafts.test.mjs` 5 例）、`tsc --noEmit` 0、`expo lint` 0。APK **0.3.64**（75,211,866 B，SHA-256 `FBFD1AD7…12B4`，config 0.3.64 / versionCode 65，bundle 5,748,685 B）。插件未改，不用重启。

**构建踩坑补充**：`patch-apk.ps1` 在 `D:\AI项目\_stage`（中文路径）下**第一次调用必然报 `uber-apk-signer failed with exit code 1`，重跑一次就成功**——已连续两次复现，以后直接重试，不用查。

### 14.32 App 0.3.65：回到 Wi-Fi 自动切局域网（择优轮询）

用户实测：樱花下载 **1.2 MB/s**（贴着免费档 10 Mibps 的上限，正常）；但「开着樱花走进家门、连上 Wi-Fi 后不会自动切回局域网，要重开 App」。

原因：切地址只发生在 `connect` / `restore` / `resume`（回前台）三处，而连上 Wi-Fi **不触发 AppState 变化**；要监听网络切换得有原生模块（`expo-network` / `netinfo`），这个项目是纯 JS 补包，加不了原生依赖。

| 位置 | 改法 |
|---|---|
| `lib/store.ts` | 新增 origin watchdog：连上后每 **15 秒**跑一次 `reconsiderOrigin()`，只在「已知地址里存在比当前更快的一类」（`originRank` 更小，即 LAN < overlay < public）时才真正去 `raceOrigins`；赢了就 `switchOrigin`。当前已经在局域网（rank 0）时直接返回，**在家完全不查、不耗流量**；正在跑回合时不切，避免切断流 |
| 同上 | `detachClient()` 里 `clearInterval`，并用 `unref()` 让 node 测试不会被这个定时器挂住（第一版忘了，测试进程卡死 10 分钟才发现） |

验证：App **398/398**、`tsc --noEmit` 0、`expo lint` 0。APK **0.3.65**（75,215,962 B，SHA-256 `A39F02B8…1D03`，config 0.3.65 / versionCode 66，bundle 5,752,432 B）。插件未改。

### 14.33 App 0.3.66：择优轮询 15 s → 10 s

用户嫌 15 秒久，改成 **10 秒**（`ORIGIN_WATCH_MS`）。代价是出门时每分钟多几个 `GET /v1/health`（每个约 300 B），在家仍然是零请求。

验证：App **398/398**、`tsc --noEmit` 0、`expo lint` 0。APK **0.3.66**（75,215,962 B，SHA-256 `74E68635…6BD9`，config 0.3.66 / versionCode 67，bundle 5,750,451 B）。插件未改。

### 14.34 App 0.3.67：Cloudflare 隧道下对话不再卡死（实时通道被缓冲时的轮询兜底）

用户要求把 Cloudflare 隧道做成可用线路，先做分层实测（脚本是一次性的，放在 `D:\AI项目\_stage`，未入库）：

1. **隧道通不通**：手机流量打开 `https://<quick-tunnel>/v1/health` → 200；`/_cf_probe` 的 404 落在主机 `error.log`（`2026-12-01T10:16:30.484Z`），说明 DNS/TLS/HTTP 全程通。对照组 `https://www.cloudflare.com/cdn-cgi/trace` → `fl=466f177`。
2. **协议层**：用 `tools/verify/protocol-client.mjs` 走隧道跑一遍 App 的请求序列，全部 200：`/v1/host` 2478 ms、`/v1/sessions` 634 ms、`/v1/sessions/:id` 757 ms、`POST /open` 992 ms、`/file`（Range 4 MB）6.88 s = 0.55 MB/s。8 MB 对比：樱花 **1.38 MB/s**，Cloudflare **0.25 / 0.76 MB/s**（两次，很不稳定）。
3. **真正的坑是 SSE**：本机回环 6 ms 收到 16 KB 首包；走隧道时**响应头 1.4 s 就到、正文 18~20 秒一个字节都没有**。
4. 用一台实验室服务（`/plain`、`/pad4k`、`/pad256`、`/big256`）把规则逼出来：

| 模式 | 隧道下的结果 |
|---|---|
| `plain` 每 2 s 一个小事件 | **0 字节 / 0 事件** |
| `pad4k` 4 KB 填充 + 每 2 s 事件 | **0 字节** |
| `pad256` 256 KB 填充 + 每 2 s 事件 | 填充**一次全到**（1.99 s，262144 B），之后**再无一字节** |
| `big256` 每个事件 256 KB | **正常**（1,179,648 B / 5 事件） |

结论：Cloudflare 隧道按 **256 KiB 的整块**转发响应体——块填满才吐、响应体结束才吐。所以任何"永不结束的小块流"（SSE）都过不去；把填充加到 256 KB 只让第一块出去，后续照样断。`--protocol quic` 与 `http2` 表现一致（quic 落 lax01、http2 落 lax13）。换成自己的域名（命名隧道）走同一套传输，预计同样被缓冲。

这同时暴露了协议层的一个脆弱点：`POST /v1/sessions/:id/open` 只回 `{subscriptionId, sessionId}`，**对话内容只从 SSE 的 `session.snapshot` 帧下发**，而 App 的 `loading` 只有收到那一帧才置 false——实时通道一被缓冲，页面就永远转圈，既不报错也没兜底。

**修法：不改传输，改降级**（App 端 `src/lib/store.ts`）：

- `fillFromHistory()`：`openSession` / `reopenAfterReconnect` 成功后若 `loading` 仍为 true（快照没到），等 1.2 s 再用 `GET /v1/sessions/:id/history?maxMessages=100` 填内容并置 `loading=false`。正常链路快照几十毫秒就到，不会多发请求。
- `startStreamWatch()`：会话打开后若**一帧都没收到**（`liveFrames === 0`）且已过 5 s，每 1.8 s 轮询 `/history` 尾巴（`applyHistoryTail` 只并 events，不动 projections），每第 4 次顺带刷 `/v1/sessions/:id` 的 running/active 和审批/队列。**判据是"帧计数"而不是"静默时长"**——否则空闲会话（只有 15 s 心跳）会被误判成坏了。
- 每次轮询都是**会结束**的响应，所以块缓冲型代理也会放行。

验证：App **400/400**（新增 `stream-fallback.test.mjs` 2 例）、`tsc --noEmit` 0、`expo lint` 0。APK **0.3.67**（75,224,154 B，SHA-256 `03FC0144…5065`，config 0.3.67 / versionCode 68，bundle 5,759,575 B）。插件未改，**不用重启 DSH**。

**代价**：Cloudflare 下实时性降到约 2 秒粒度，assistant 逐字流不可见（只在该条消息落库后出现）；局域网 / 樱花 / Tailscale 完全不受影响（收到任何一帧就不轮询）。

### 14.35 App 0.3.68：文件删了，对话里的「已下载」不刷新

用户实测：把已下载的文件删掉之后，对话里那张文件卡片还写着「已下载」，过一会才变回「保存」。

根因：`lib/use-downloads.ts` 只在两个时机检查"文件还在不在"——首读（`refreshDownloaded()`，启动或卡片挂载时）和打开「设置 → 已下载」时（`loadPrunedDownloadHistory()`）。卡片自己只查记录表（`findDownloadRecord`），**从不看磁盘**。所以文件在 App 之外被删（文件管理、清理工具、另一块屏上的删除）时，记录还在，卡片就一直说「已下载」，等下一次刷新才纠正——就是那"一会"。

修法：`findDownloaded()` 查到记录后再做一次存在性检查（`downloadFileExists(record.path)`，一次 stat），文件不在就立刻当未下载返回，并把该 id 记进 `missingFiles`，避免同一屏反复 stat；`refreshDownloaded(force)` 与 `setDownloadedRecords()` 都清空这个集合。**隐藏只是内存行为**：把记录从持久化列表里真正删掉仍然是「设置 → 已下载」的职责，所以一次挂载时的竞态（比如用户在系统界面刚删完、外置存储瞬间不可读）不会把记录永久删掉。

验证：App **401/401**（`use-downloads.test.mjs` 新增 1 例：文件在 App 之外消失后，下一次查询就翻回「保存」，且持久化列表仍是 2 条）。APK **0.3.68**（75,224,154 B，SHA-256 `ECAA8696…E66C`，config 0.3.68 / versionCode 69，bundle 5,759,871 B）。插件未改，**不用重启 DSH**。

另记一条 Cloudflare 的实测：手机流量下下载只有 **约 30 KB/s**（我 PC 侧同一条隧道是 0.25–1.3 MB/s），所以这条路只适合发文字，不适合传文件；大文件请切回樱花或局域网（App 的下载本来就会优先探测局域网地址）。

### 14.36 App 0.3.70：设置页重排（该版底部署名已于 2026-12-21 移除）

三件事一起做。

**设置页重排**：原来是 9 张各自带大标题的卡片（线路 / Host / 已配对设备 / 官方账号 / WorkBuddy 反代 / 樱花 frp / 连接 / 关于 + 下载两块），一屏全是标题。现在按 5 组收：连接（线路 + 这台电脑 + 已配对设备）、账户（官方账号 + 用量看板）、文件（下载目录 + 已下载）、其他（语音 + 樱花 frp）、关于（版本/协议/安全提示），组标题只在组上出现一次（`GroupLabel`）；「Host」的 7 行压成 4 行「这台电脑」（名称·平台 / DSH·插件 / 协议·App / 默认目录）；「关于」里的“DSH Remote 移动协议”改成“移动协议”。

**关于「第三方标志」的更正**：0.3.69 一度把 App 里的 DeepSeek 图形（连接页/空对话的鲸鱼标、启动图、桌面图标、`wordmark.tsx`）当成"别人的署名"换成了自绘的「DSH」牌。用户指出**这些是产品本身的图标，不是个人署名**，0.3.70 全部恢复：图片与矢量从上游仓库按原字节取回（raw.githubusercontent 与 ghproxy 各补了一部分），`index.tsx` / `empty-chat.tsx` 的 `require()` 与 `app.json` 的暗色启动图都改回原引用，桌面图标与启动图则直接以 0.3.68 的 APK 作基底重打包（`res/sK.webp` 恢复成原来的 10963 B）。**教训：产品图标 ≠ 作者署名，改之前先问。**

**桌面图标与启动图**（这段方法留着，以后要换自己的标还用得上）：它们是编译期资源（`res/` 里被 R8 改名成 `d2.webp`、`sK.webp`、`42.png` 之类），JS 补包改不了。定位办法：把仓库里已知的图缩到 9×8 做 dHash，与 APK 里每个方图比对，一次就能认出成串的资源——启动器图标 5 档 WebP（48/72/96/144/192）与启动图 5 档 PNG（288/432/576/864/1152）。`patch-apk.ps1` 因此保留了可选的 `-IconDir`（按"文件名=条目名"替换 `res/` 下的图），**注意 `ZipArchive` 的 Update 模式只追加，必须先 `Delete()` 再 `CreateEntry()`**，否则 archive 里出现同名双条目，apksig 直接报 `Multiple ZIP entries with the same name` 拒绝签名。0.3.70 没有传 `-IconDir`，所以图标与启动图保持原样。

**署名（已于 2026-12-21 移除）**：原 `components/common/attribution.tsx` 负责在「设置 → 关于」卡片末尾显示一行署名；按用户要求，该组件文件、设置页的引用与显示已全部删除，App 内不再显示个人署名。

验证：App **401/401**、`tsc --noEmit` 0、`expo lint` 0。APK **0.3.70**（75,224,154 B，SHA-256 `1AF95CB3…3672`，config 0.3.70 / versionCode 70，bundle 5,761,162 B，条目 1322，`res/sK.webp` 恢复为原始 10963 B）。插件未改，**不用重启 DSH**。

### 14.37 App 0.3.75：外观三项（背景图 / 毛玻璃 / 主题色）

用户要的三件事，一次做完：从相册选图当背景、背景模糊可调、主题色可换。全都落在「设置 → 其他 → 外观」一张卡里（其他组内新增，语音下面、连接操作上面，五组和顺序没动）。

**为什么没用 expo-blur**：`expo-blur` 其实已经在包里（`composer.tsx`、`chat-header.tsx` 都在用 `BlurView` + `dimezisBlurViewSdk31Plus`），但整屏背景要用它，就得把壁纸做成 `BlurTargetView` 再把一整层 `BlurView` 盖在所有页面下：每帧重采样，滚动时一直在算，而且它模糊的是"背后"，和"背景自己糊、上面的卡片清楚"是两套分层。改成用户建议的静态方案：`<Image blurRadius>`（Android 走 Fresco 的原生 blur，`libimagepipeline.so` + `libnative-filters.so` 都在 0.3.74 的包里，不用加任何原生依赖）+ 一层主题底色遮罩。解码时糊一次，之后滚动是零成本。

**落点**：

- `lib/appearance.ts`（纯逻辑，不 import RN，可直接跑 node 测试）：设置归一化（坏数据逐字段回落默认）、`blurRadiusFor`（0–100 → 0–60）、`scrimColorFor`（按主题底色生成 rgba，100% 也只到 0.9）、`accentFor`（自定义色在暗色模式按品牌蓝的方式提亮 15%）、`onPrimaryFor`（按 WCAG 相对亮度 0.3 阈值决定按钮上的字是黑是白）、10 个色板与 `#rrggbb` 解析。
- `lib/appearance-store.ts`：zustand + AsyncStorage（键 `dshremote_appearance_v1`，和 drafts/downloads 一个写法）；壁纸用 `expo-file-system` 的 `File.copy` 复制到 `Paths.document/appearance/background.<ext>`，**只留最新一张**；启动时 `hydrateAppearance()` 校验文件还在（被清数据/重装过就退回默认背景，不显示破图）。
- `components/common/screen-backdrop.tsx`：壁纸 + 遮罩，`pointerEvents="none"` 绝对定位。
- `components/common/screen.tsx`：`ScreenFrame` 里加一层 backdrop（连接页 / 会话列表 / 设置页自动生效），并把**有壁纸时**的 `SectionCard` 换成 `bg-surface/85`，让毛玻璃透出来又不影响文字对比；没设壁纸时字节级等于原来。
- `app/session/[id].tsx`：聊天页根 View 加同一个 backdrop。标题栏保持不透明——它本来就带 `BlurView` 渐隐遮罩，改成半透明反而会出现一条硬边。
- `components/appearance/*`：设置卡片 + 自绘滑块。

**主题色是真·运行时生效**，不是"只改几个容器"：先确认了 uniwind 的能力——`Uniwind.updateCSSVariables(theme, {'--color-primary': …})` 会写进 `UniwindStore.vars[theme]` 并 `notify([StyleDependency.Variables])`，任何用了 CSS 变量的样式（生成代码里是 `vars["--color-primary"]`，`addMetaToStylesTemplate` 会把 `Variables` 加进 dependencies）都会重算：className 走 `useStyle`、`useResolveClassNames` 各自订阅了 dependencies。两个坑记一下：① 变量表在 `global.css` 模块被 require 时由 `Uniwind.__reinit` 建起来（**会覆盖已写入的值**），所以写入必须放在挂载后的 effect 里；② 主题切换（`useUniwind().theme`）后再写一次，dev 下样式重编译也会走到这里。

**滑块是自己画的**：交付流程只能换 JS 包，装不了 `@react-native-community/slider`。`PercentSlider` 用 `PanResponder` + `accessibilityRole="adjustable"`（TalkBack 的增减动作也接了）。**松手才写值**：拖动时只更新滑块自己的数字，因为改 `blurRadius` 会让图片重新解码+重新模糊，一次 AsyncStorage 写也不该每像素来一次。

**没动的**：桌面图标、启动图、连接页/空对话的鲸鱼标（用 entry 级 diff 验证：`res/` 下全部字节相同，整个包只有 `AndroidManifest.xml`、`assets/app.config`、`assets/index.android.bundle` 和三个签名文件变了）；署名仍只在关于卡片末尾；设置页仍是 5 组。

验证：App **414/414**（新增 `appearance.test.ts` 13 例：坏数据回落、百分比钳制、模糊/遮罩换算、色板合法性、暗色提亮、按钮字色对比度、CSS 变量载荷）。`tsc --noEmit` 0、`expo lint` 0。APK **0.3.75**（75,252,826 B，SHA-256 `4B705422…24BE6`，config 0.3.75 / versionCode 75，bundle 5,788,385 B）。插件未改，**不用重启 DSH**。

### 14.38 App 0.3.76：下载进度条「走两遍」

用户报：进度条冲满之后，还会**快速地再走一遍**。

**根因**（先在测试里复现出来才动代码）：存到「设置 → 文件 → 下载位置」里自选的文件夹时，一次保存是**两段**过同一批字节 ——

1. `saveIntoDirectory` 先把文件下到缓存（`downloadToCache`），这一段报 0 → 100%；
2. 再把缓存里的字节拷进 SAF 文档（`copyThroughHandles`，每 2 MB 一块），这一段又报 0 → 100%。

两段都用同一个 `options.onProgress`，所以卡片上看到的就是「冲满 → 回到 5% → 再爬一遍」。第二段是本地磁盘拷贝，75 MB 只要一秒左右，所以"快"。用假文件系统跑 `saveDownload`（40 MB > `SAF_BASE64_LIMIT` 16 MB）录到的原始序列是：

```
0.5, 0.05, 0.1, 0.15, … 0.95, 1, 1        ← 0.5 是下载，后面整段是拷贝
```

**修法**：两段共用一条进度条，不各占一条。

- `downloads.ts` 新增 `WRITE_PHASE_START = 0.85` 与 `phaseProgress(onProgress, from, to, withBytes)`：传输段映射到 0–85%，写入段映射到 85–100%。修后同一条下载的序列变成 `0.425, 0.857 … 1`（单调）。
- 写入段**不再上报字节数**（`withBytes = false`）：那一段的速度是磁盘速度，报上去会把卡片上的传输速度换成一个荒唐的数字。`onProgress(id, fraction, undefined)` 本来就不动 `bytesPerSecond`，所以卡片保留最后测到的网络速度。
- 新增 `SaveDownloadOptions.onStage` + `download-progress.ts` 的 `setDownloadStage(id, stage)`：进入写入段时卡片把速度换成「写入中」，`ActiveDownload.stage` 随 `startDownload` 归零。
- `download-progress.ts` 顺手加了一条**只进不退**：同一条下载里 `fraction = max(旧值, 新值)`。这挡的是另一类"跳回 0"——`totalBytes = -1`（服务器没给 Content-Length）时 `progressFraction` 会返回 0，一次这样的回调就能把条打回原点。代价是：服务器无视 Range 真的从 0 重传时，条会停在原处等追上来（罕见，而且比"看着像重下了一遍"更不吓人）。

**只影响自选文件夹**：默认「应用目录 + 系统分享」只有一段（下载完直接调 `onProgress(1)`），本来就不会走两遍 —— 这也是为什么这个 bug 只在设过下载文件夹的手机上出现。

验证：App **417/417**（`downloads.test.mjs` 补 3 条断言：拷贝段不倒退、拷贝段落进 85–100%、`onStage('write')` 只在写入前报一次；`download-progress.test.ts` 新增「只进不退」和「stage 不重复触发」两例）。`tsc --noEmit` 0、`expo lint` 0。APK **0.3.76**（75,252,826 B，SHA-256 `8BE465D8…4DC9`，config 0.3.76 / versionCode 76，bundle 5,789,363 B，entry diff 仍只有 manifest / app.config / bundle / 签名四项变化 → 图标与启动图未动）。插件未改，**不用重启 DSH**。

### 14.39 App 0.3.77：外观补齐（取景 / 底板透明 / 字体增强 / 上一张）+ 文案精简 + 每页 200

用户一轮提了六件事，全做了。

**1）设置页解释文案精简**。上一版 0.3.75 那张「外观」卡里我写了三段长解释，加上原来「连接」「用量看板」「樱花 frp」的说明，一屏全是小字。这次统一压到一句：`连接` 的中继说明砍掉 UPnP / 端口映射那段（改成「正在走中继（X），延迟会变高；回到同一 WiFi 会自动改走局域网」）；`用量看板` → 「电脑上看板的入口，首次打开要输面板密码」；`樱花 frp` → 「每天签到领免费流量。免费档每月 5 GiB、限速 10 Mibps」；下载位置 → 「选好文件夹就直接存进去；没选时先存应用目录，再走系统分享」；语音 → 「离线识别，录音不出手机。约 241 MB」。

**2）樱花 frp 额度**：用户记的是 10 GiB。查了官网定价页（https://www.natfrp.com/ ）：普通用户 = 隧道限速 **10 Mibps**、隧道 2 条、**每月流量 5 GiB**，「每日签到可获取免费流量」；白银 VIP 才是 5 + 158 GiB。所以 App 里的 5 GiB 是对的，10 那个数字应该是和限速 10 Mibps 记混了。文案保持 5 GiB。

**3）「一块一块的小方块」能透明了**。指的是 `bg-white` 写死的两块底板：连接页 `BrandMark` 的 22px 圆角方、空对话欢迎页的 80px 方（DeepSeek 鲸鱼标下面的白底），它们不跟主题走，设了壁纸也永远是一块白。做法：新增 `markTileColorFor(transparency)`，两块底板改成 `backgroundColor: rgba(255,255,255, α)`，和新的「底板透明」滑杆联动（**鲸鱼标本身没动**，只动了它下面的底板）。同一个滑杆写 `--color-surface`，于是全 App 64 处 `bg-surface`（卡片、气泡、小胶囊）一起变透明 —— 一个变量管全部，不用逐个改组件。

**4）字体增强**。「全透明之后文字看不清」用 `--color-foreground` / `--color-muted` / `--color-border` 解决：开的时候浅色模式压到纯黑 + `#3f3f3f`、深色模式纯白 + `#d4d4d4`，边框也加深。**坑**：uniwind 的变量只能覆盖不能删除，所以「关掉」时必须把主题默认值写回去（`#262626` / `#767676` / `#f2f2f2` / `#9a9a9a`），否则上一次的增强色会永远赖在变量表里 —— 这个 bug 写的时候就发现并修了，测试里也钉了一条。

**5）背景取景可选**。以前是 `resizeMode="cover"` 死居中。现在存 `aspect`（选图时用 picker 返回的宽高算）+ `focusX/focusY`（0–1），`coverLayout()` 算出「铺满」后的尺寸和偏移，外层 `overflow: hidden` 裁掉多余部分；取景点 0.5/0.5 就是原来的居中。设置页给了一个 200dp 高的拖动窗口（`CropPicker`，PanResponder），拖动改焦点、松手才落盘，旁边一个「居中」复原。两个细节：拖动窗口的形状不是屏幕形状，所以**某个轴上没有余量时就不接受该轴的拖动**，否则会把真实背景甩到看不见的边角；`coverLayout` 在无余量时返回整数 0（不是 `-0`），免得出现 0.0001 的缝。

**6）上一张背景**。文件名固定成 `background.jpg` / `previous.jpg`（换了扩展名就没法用改名来实现换图/恢复，而解码器本来就按内容判断格式）。换图时先把当前文件搬到 `previous.jpg`（旧的 previous 先删，只留一份）；「恢复」是三步改名交换，完成后重新量一次宽高；「删除上一张」只删 App 目录里的那份。**相册原图从头到尾只被读、没被写或删过** —— 用户特别强调过这一点，UI 上也写了「相册里的原图不会被动」。

**7）「加载更早」150 → 200**：`store.ts` 的 `OLDER_PAGE_MESSAGES` 改成 200，仍按 `OLDER_CHUNK_MESSAGES = 50` 分 4 块拉（一次 200 条的 JSON 走中继会超时，分块是老结论）。

验证：App **422/422**（`appearance.test.ts` 重写并扩到 18 例：新字段归一化、`coverLayout` 的居中/边缘/竖图、`surfaceAlphaFor` 方向、`字体增强` 关闭时写回默认、`rgba` 钳制；`reliability.test.mjs` 的分页断言改成 4 块 [50,50,50,50]、cursor 200）。`tsc --noEmit` 0、`expo lint` 0。APK **0.3.77**（75,269,210 B，SHA-256 `A4342DB7…A81F`，config 0.3.77 / versionCode 77，bundle 5,802,717 B，entry diff 仍只有 manifest / app.config / bundle / 签名四项 → 图标与启动图未动）。插件未改，**不用重启 DSH**。

### 14.40 App 0.3.78：透明做完整（剩余白块 / 描边 / 竖屏取景 / 滑杆拉到 0）

0.3.77 交付后用户实测的四条反馈，逐条修。

**1）「底板透明」反向，改成「底板不透明」**。其他滑杆都是往左变小（模糊、遮罩），只有这根是往左变「更透」，方向反着。字段从 `surface`（透明度）改成 `surfaceOpacity`（不透明度），`surfaceAlphaFor(opacity)` 直接 `opacity/100`，默认 85（等于 0.3.77 的观感）。**老记录要迁移**：0.3.77 存的 `surface: 15` 表示「15 % 透明」，现在读到要翻成 85 % 不透明，`normalizeAppearance` 里做了 `100 - surface` 的兼容，测试钉了三组（15→85、0→100、100→0）。

**2）剩下的白色块**。0.3.77 只让 `bg-surface` 跟滑杆走，但 App 里还有一批**不透明的 `bg-background`**：聊天页标题栏、模型选择/子智能体/提问/审批/文件面板、菜单、回到最新气泡、工具结果面板、输入框底板、composer 的垫层（写死的 `rgba(250,250,250,0.9)`）。浅色模式下它们就是纯白方块。做法：这些**容器**统一换成 `bg-surface`（15 处 class + composer 改成读 `surfaceColorFor()`），标题栏下面那条渐隐也跟着从 `bg-background` 改读 `bg-surface`，否则栏体和渐隐会差一个色。**页面底色（`ScreenFrame` / 路由根）仍用 `bg-background`**——它本来就在壁纸下面，改了只会把窗口背景透出来。

**3）字体增强加描边**。RN 没有真正的文字描边，用 `textShadowRadius` + 零偏移当描边使。难点是**全局生效**：逐个组件加 `textShadow` 不现实（245 处 `<Text>`）。查了 uniwind 的 metro 解析器——它会把**应用代码**里的 `react-native` 重定向到 `uniwind/components`（自带 `useStyle` 的包装组件）。于是新建 `src/primitives/text.tsx`：从 `react-native` 拿到的已经是 uniwind 包装过的 Text，`className` 照样能解析，主色/斜体/省略号等 props 全部透传；只有开了「字体增强」才追加一个 `textShadow*` 样式（浅色模式白色光晕、深色模式黑色光晕，取自 `textOutlineColorFor`）。再写一次性 codemod 把 66 个文件的 `Text` 导入改到该原语。顺带把 `--color-muted` 从 `#3f3f3f`/`#d4d4d4` 提到 `#1c1c1c`/`#ececec`——用户说的「有些字本身就是灰色的」指的就是它。

**4）取景窗口按设备分辨率**。之前是固定 200dp 高、宽度撑满卡片，横竖比和手机屏幕相反。现在 `useWindowDimensions()` 取屏幕宽高，窗口高度固定 280dp、宽度 = `280 × (屏宽/屏高)`，即**和屏幕同比例**（竖屏就是竖的），窗口里也直接画上当前模糊值，所见即所得。

**5）滑杆拉不到 0**。`PercentSlider` 原来在 move 事件里读 `event.nativeEvent.locationX`；Android 上移动事件的这个值是相对**按下时的目标视图**算的，手指移到视图左外侧就不可靠，于是「往左拖到头」会弹回。改成 grant 时用 `pageX - locationX` 算出轨道左边缘的绝对坐标，move 时用 `gestureState.moveX - origin`，两头都能稳定到 0 / 100。右拉本来就没问题，和用户观察一致。

**6）编辑时能看出效果**。`SectionCard` 加了 `surfaceClassName`，「外观」那张卡用 `bg-surface/55`，调滑杆时卡片是半透的，背景效果就在眼前。

验证：App **423/423**（`appearance.test.ts` 19 例：新增老记录迁移、不透明方向、描边配色；其余全部跟着改名）。`tsc --noEmit` 0、`expo lint` 0。codemod 改完 tsc + lint 一次过（先备份了 `src` 到 `.scratch`，验证完已删）。APK **0.3.78**（75,273,306 B，SHA-256 `620B58F2…BF8F`，config 0.3.78 / versionCode 78，bundle 5,806,791 B，entry diff 仍只有 manifest / app.config / bundle / 签名四项 → 图标与启动图未动）。插件未改，**不用重启 DSH**。

### 14.41 App 0.3.79：悬在内容上面的那层改成磨砂玻璃

0.3.78 把标题栏/输入框/提示条统统改成半透明的 `bg-surface`，用户截图一看就崩了：**这些板子是盖在消息列表上面的**，半透明等于把底下的字一起透出来 —— 顶部标题栏和正文叠在一起、输入框下面压着「下载中 99.9%」「用量 859 tok」、`/` 命令提示又压着另一层。半透明在此处是错的，**应该是玻璃**：先糊掉背后的内容，再压一层很淡的底色。

**做法**：新增 `components/common/frosted-plate.tsx`。

- `BlurTargetContext`：聊天页本来就有 `BlurTargetView`（标题栏和输入框一直在用它做模糊），现在把这个 ref 放到 context 里，任何后代都能取到。
- `FrostedPlate`：`BlurView`（`dimezisBlurViewSdk31Plus`，Android 31+ / iOS）+ 一层 `plateTintFor()` 的底色 + 内容，`{...rest}` 透传 ViewProps（accessibility、onLayout、pointerEvents 都要用）。
- **底色比卡片淡得多**：`plateTintFor(opacity, dark, blurred)` 在有模糊时是 `0.1 + 0.3 × 不透明度`（默认 85 % → 0.355），所以玻璃永远是玻璃；**没有模糊目标或系统不支持时退回满不透明度**（`blurred=false`），否则玻璃会漏字。`BLUR_SUPPORTED` 用 `Platform.Version >= 31` 判断 —— Android 11 及以下用 `BlurView` 是画不出东西的，这条兜底必须有。

**换了哪些地方**：`chat-header`（标题栏，顺带把它那条渐隐里重复的 BlurView 删掉，改成从玻璃底色渐变，减少一个原生模糊层）、`composer`（输入框底 + `/` 命令提示列表）、`download-action`（下载进度卡）、`message-list` 与 `message-scroller` 的「回到最新」气泡。BlurView 的 `tint` 从 `light`/`dark` 改成 `default` —— 原来那个 tint 自己会加一层白，这也是用户觉得「输入框还是白的」的原因之一。

**行内代码的灰条**：`markdown.tsx` 里 `span.code` 用的是 `bg-border`，而 0.3.78 的字体增强把 `--color-border` 从 6 % 提到 16 % 黑 —— 长标识符（`useWindowDimensions()`、`gestureState.moveX - origin`）就变成一条条很重的灰带。改成 `bg-foreground/8`：8 % 的文字色，和边框脱钩，增强开关也不会再把它变重。

验证：App **424/424**（新增 `plateTintFor` 一条：玻璃 0.1–0.4 与无模糊时回落到满不透明）。`tsc --noEmit` 0、`expo lint` 0。APK **0.3.79**（75,273,306 B，SHA-256 `8681BD76…9301`，config 0.3.79 / versionCode 79，bundle 5,808,497 B，entry diff 仍只有 manifest / app.config / bundle / 签名四项）。插件未改，**不用重启 DSH**。

### 14.42 App 0.3.80：把 0.3.79 的模糊方案整个撤掉，改成「壁纸开窗」

0.3.79 交付后用户两条反馈：**背景图没了**（标题栏/输入框变成一片灰），**往上滑会自己退出**。

**为什么错**：0.3.79 用 `BlurView` 做磨砂，判断错了两件事。① 视觉上：我给玻璃加的底色是 `0.1 + 0.3 × 不透明度` 的主题色 —— 浅色模式下就是一层灰罩，把壁纸盖住了，用户要的「只展示背景图」没实现。② 稳定性上：聊天页一下多了五层 `BlurView`（标题栏、输入框、命令提示、下载卡、回到最新气泡），每层都是一块全屏 GPU 缓冲、每帧重采样；上滑时气泡挂载/卸载，等于反复申请释放。**OOM / 原生层崩溃 → App 直接退出**，和用户描述一致。

**新做法：不开窗模糊，开真窗。** 新增 `components/common/wallpaper-plate.tsx`（替换掉 `frosted-plate.tsx`）：

- 板子用 `measureInWindow` 量到自己在窗口里的位置 `(x, y)`；
- 然后用**和背景完全相同的几何**（`coverLayout` 算出的 `crop`）把同一张壁纸画到自己身上，偏移 `(crop.left - x, crop.top - y)`，外面 `overflow: hidden`；
- 再盖一层和背景同一参数的遮罩（`scrimColorFor`）。

结果：这块板子和它背后那部分背景**像素级对齐**，看起来就是"透过内容看到壁纸"；因为画的是一张不透明图，底下的正文一个字也透不上来。**没有 BlurView，没有任何原生模块**，只有一个 `<Image>`。

几个实现要点：

- 图片尺寸特意取 `crop.width × crop.height`（和 `ScreenBackdrop` 完全一致），Fresco 的缓存键才会命中同一张已解码/已模糊的位图 —— 五块板子共享一份内存，不会各自解码一遍。这也是敢在每个气泡上都开窗的前提。
- 键盘弹起会把输入框顶上去，`measureInWindow` 的值会变；`WallpaperPlate` 收一个 `remeasure` 依赖，composer 传 `keyboardVisible`，键盘一动就重新量。
- 没设壁纸 / 还没量到位置时，退回 `surfaceColorFor()` 的实心板 —— 任何情况下都不会漏字。
- 顺手删掉标题栏那条渐隐（MaskedView + BlurView + LinearGradient）：板子现在是背景的一部分，再压一条灰色渐变就会在照片上留一道灰带。标题栏边界就按窗口硬边来。

**同时**：`plateTintFor` 与 `BlurTargetContext` 一并删除（不再有人用），聊天页的 `BlurTargetContext.Provider` 也拆了。现在整个 App 里**一个 `BlurView` 都没有**。

验证：App **423/423**（删掉 1 条 plateTint 测试）。`tsc --noEmit` 0、`expo lint` 0。APK **0.3.80**（75,273,306 B，SHA-256 `0FF80372…D05C`，config 0.3.80 / versionCode 80，bundle 5,806,481 B，entry diff 仍只有 manifest / app.config / bundle / 签名四项）。插件未改，**不用重启 DSH**。

### 14.43 App 0.3.81：取景惯性、开窗跟随、行内代码去灰底、我的消息淡蓝、滑杆要按住圆点

用户六条反馈，逐条修。

**1）取景「手停下还在滑」。** `CropPicker` 的 move 把 `gestureState.dx`（**从按下算起的总位移**）减到「上一帧的焦点」上，于是每个 move 事件都把整段拖拽重新加一次 —— 越拖越快，且事件不停就一直漂。改成按下时记住起点 `startRef`，move 时 `start = startRef - dx / 余量`。顺带把「太快」也解决了：原来相当于 N 倍速，现在是 1:1。

**2）开窗的背景不跟随位置。** `WallpaperPlate` 之前只在 `onLayout` 里量一次 `measureInWindow` —— 键盘弹起会把输入框顶上去、任务面板会把「回到最新」顶上去，这些都不改变控件自身的 layout，所以窗口一直显示第一次截到的那块。改成 `onLayout` + 每 400 ms 复量一次（值没变时 setState 直接返回，不触发重绘），并保留 composer 的 `remeasure={keyboardVisible}` 作为即时触发。

**3）行内代码的灰底。** 上一版改成 `bg-foreground/8` 仍然是一条条灰块（尤其开了字体增强之后）。这次干脆**去掉背景**，只留 `font-mono` —— 等宽字体本身就能看出是代码，不再打断行。

**4）「方框是纯蓝色」。** 指的是**自己发的消息气泡**：`variant="solid"` 一直是 `bg-primary` + `text-on-primary`，设了壁纸之后它是全屏唯一一块不透明的纯色。改成 `bg-primary/20` + `border-primary/25` + 前景色文字：还是"我的"，但不再是一块蓝板。

**5）滑杆太容易误触。** 原来 `onStartShouldSetPanResponder` 永远返回 true，手指划过滑条本体就改数值，设置页也没法顺畅滚。改成**只有落点在圆点周围 24 dp 内**才开始拖（`onStartShouldSetPanResponder` 里算圆点位置），`onMoveShouldSetPanResponder` 一律 false —— 空白轨道交还给 ScrollView。TalkBack 的增减动作不受影响。

**6）「遮罩浓度」和「底板不透明」是不是冲突。** 功能上不冲突（一个管照片上的那层底色，一个管卡片有多实），但名字确实容易混。于是改名 + 写清楚：`背景遮罩`（只压暗照片，卡片不受影响）、`底板不透明`（只影响卡片/输入框/标题栏，不影响照片）。

验证：App **423/423**、`tsc --noEmit` 0、`expo lint` 0。APK **0.3.81**（75,273,306 B，SHA-256 `D9784D1C…BE74`，config 0.3.81 / versionCode 81，bundle 5,807,670 B，entry diff 仍只有 manifest / app.config / bundle / 签名四项）。插件未改，**不用重启 DSH**。

### 14.44 App 0.3.82：淡色调按钮、开窗跟手、对话行不再叠底板

**1）「新建会话」「发送」也是纯蓝。** 上一版只改了消息气泡。这次给 `Button` 加了一个 `tonal` 变体（`bg-primary/20` + `bg-primary/25` 边 + `text-primary`），`新建会话` 用它；输入框的发送/停止圆钮从 `bg-primary` 改成 `bg-primary/20`，里面的图标颜色从 `text-on-primary`（白）改成 `text-primary`（这个文件里「排队发送」按钮早就是这种淡色调，现在统一了）。

**2）开窗背景不跟手。** 3 个动作：
- 复量间隔 400 ms → **150 ms**；
- 挂 `Keyboard.addListener('keyboardDidShow' / 'keyboardDidHide')`，键盘一收一放立刻量；
- 新增 `fixed` 属性，标题栏位置永远不变，不再参与轮询（少一路测量）。

关于用户提的「预先把可能位置的背景截好」：切图几何（`coverLayout`）本来就是预算好的，每次只是取一个偏移量；真正花时间的是 `measureInWindow` 的往返。所以方向是「量得更勤 + 在已知事件上立刻量」，而不是预先截一堆图（那会占内存，而且位置组合是无限的）。要真正做到逐帧贴合，得把偏移做成跟着键盘动画走的 `useAnimatedStyle`，那是下一步可选项。

**3）对话行比项目文件夹更白。** 不是配色问题，是**叠了两层**：项目卡片本身 `bg-surface`，展开后的对话列表容器**又**写了一个 `bg-surface`。底板在 0.3.78 之后是半透明的，两层叠起来 0.85 × 0.85 ≈ 0.98，几乎变回实心 —— 所以对话行比文件夹亮。删掉内层那个填充即可（外层卡片已经把底色画好了）。

验证：App **423/423**、`tsc --noEmit` 0、`expo lint` 0。APK **0.3.82**（75,273,306 B，SHA-256 `972FB918…30A9`，config 0.3.82 / versionCode 82，bundle 5,807,922 B，entry diff 仍只有 manifest / app.config / bundle / 签名四项）。插件未改，**不用重启 DSH**。

### 14.45 App 0.3.84：换图/删图失效、模糊曲线、取景窗即预览

**1）「换背景图换不了，删掉旧图也不删」。** 根因是我在 0.3.78 为了简化「上一张」的逻辑，把文件名固定成 `background.jpg` / `previous.jpg`：**每张新图都写同一个路径 → URI 没变 → React 认为没变化、Fresco 直接用缓存里的旧位图**。所以点「换一张」以后界面毫无动静（图其实是拷进去了）。「删除」那边同理：`previous.jpg` 被删掉但地址还在缓存里，看起来像没删。

改法：**每张背景一个独立文件名**（`wp-<时间戳36进制>.jpg`），换图必然换 URI：
- `saveWallpaper`：写入新文件 → 把「正在用的那张」记成 `previousWallpaper`（不再搬文件）→ `pruneWallpapers()` 只留这两张，其它全删；
- `restorePreviousWallpaper`：**只交换两个 URI**，不搬文件（原来那套三步改名 + 临时文件最容易出错）；
- `deletePreviousWallpaper`：删那个文件、清字段；
- `clearWallpaper`：删当前文件、清字段；
- `hydrate`：按设置里引用的两张做一次清理，把 0.3.77–0.3.83 留下的 `background.*`/`previous.*`/`swap.jpg` 孤儿文件收掉。

**2）模糊过了一半就没变化。** `MAX_BLUR_RADIUS` 原来是 60，而 Fresco 的 blur 会按半径先降采样再模糊 —— 半径到了屏幕宽度的百分之几以后画面就饱和了，30→60 看起来几乎一样（用户观察完全正确）。上限降到 **32**，曲线改成 `32 × (pct)^1.25`：0→0、25%→6、50%→13、75%→22、100%→32，每四分之一都有 6–9px 的差距。测试里钉了「每档至少差 4px」和「上限 ≤ 36」。

**3）「背景应该直接就是取景，为什么要单独弄一个横条」。** 说得对：那张 108dp 高的横向缩略图和下面的取景窗重复。删掉缩略图，**取景窗就是唯一的预览**，并且把遮罩也画进去（原来只有模糊），所以窗里看到的就是桌面上的实际效果。没设壁纸时给一行提示「选好之后这里会变成可以拖动取景的窗口」。

验证：App **423/423**、`tsc --noEmit` 0、`expo lint` 0。APK **0.3.84**（75,273,306 B，SHA-256 `23E6F483…4D06`，config 0.3.84 / versionCode 84，bundle 5,809,133 B，entry diff 仍只有 manifest / app.config / bundle / 签名四项）。插件未改，**不用重启 DSH**。分享包（APK / 安装说明 / SHA256SUMS）已同步本版。

### 14.46 App 0.3.85：开窗逐帧跟随 + 「用过的背景」历史条

**1）「再快一点，快到我反应不过来」。** 0.3.84 是「150 ms 轮询 + 键盘事件时 420 ms 逐帧」。这次改成**真正的自适应帧循环**：

- 只要测到位置变了（或某个触发到来），就 `requestAnimationFrame` 一帧量一次，一直跟着走；
- 连续 8 帧（约 130 ms）没变化才停；
- 停下来之后由 400 ms 的看门狗每隔一次量一眼（**空闲成本 = 2.5 次/秒/块**，几乎为零）；
- 偏移仍然写进 Reanimated 的 shared value，位移**不经过 React 渲染**，直接在 UI 线程改 transform。

所以键盘滑上来的那 300 ms 里，窗口是每帧对齐的；静止时不再有任何无谓开销。这是这套结构（`measureInWindow` 往返 + transform）能做到的上限。

**2）「上一张背景的删除和恢复还是不能用」+ 用户提的新交互。** 用户的建议更好，直接照做：把单张「上一张」换成**用过的背景历史条**——点一下切过去，长按右上角出现删除角标。

存储跟着换掉：`AppearanceSettings.previousWallpaper?: string` → `history: string[]`（最多 6 张，新的在前）。

- `withHistory()` / `withoutHistory()`：纯函数，去重 + 截断，测试覆盖；
- `selectWallpaper(uri)`：换成历史里的某张 —— 只交换 `wallpaper` / `history` 两个字段，**不搬文件**；
- `deleteWallpaperFromHistory(uri)`：删文件 + 从列表移除（当前正在用的那张不在这里删）；
- `saveWallpaper`：新图 → 旧图进历史头部 → `pruneWallpapers()` 只留「当前 + 历史」；
- 老数据迁移：读到 `previousWallpaper` 就 `withHistory(stored, previous)`，无缝升级；
- `hydrate`：历史里文件已不存在的条目丢掉，再清一遍孤儿文件。

改成「按 URI 走」也顺手解决了上一版没查干净的那个「点了没反应」——不再有 `move()` 和临时文件，状态里存的就是最终地址。

验证：App **424/424**（新增「历史去重/截断/删除」与「老字段迁移」两例）。`tsc --noEmit` 0、`expo lint` 0。APK **0.3.85**（75,277,402 B，SHA-256 `17B0075B…F1E8`，config 0.3.85 / versionCode 85，bundle 5,812,063 B，entry diff 仍只有 manifest / app.config / bundle / 签名四项）。插件未改，**不用重启 DSH**。分享包（APK / 安装说明 / SHA256SUMS）已同步本版。

### 14.47 App 0.3.86：「加载更早」的 200 条其实没生效

用户怀疑「加载 200 条和以前没区别」。查下来**是对的**，问题不在常量：

```ts
// 0.3.77–0.3.85
for (let asked = 0; asked < OLDER_PAGE_MESSAGES && more; asked += OLDER_CHUNK_MESSAGES)
```

这个循环把预算**按请求次数**数：200 / 50 = 4 次。它默认"每次请求都会老老实实返回 50 条消息"。但一页是**按消息对齐**的（DSH 的 `events()` 文档：`Stop at a Turn start after both minima, unless maxMessages or history exhaustion wins`），主机完全可能返回更短的一页；一旦 `hasMore` 为 false 或这一页没带来新事件，循环就结束 —— **150 和 200 走的是同一段代码，结果一样**。

改成**按真正收到的消息条数**做预算：

- `countMessageEvents()`（`state-updates.ts`，纯函数、有单测）只数 `user/message` 与 `assistant/message`，不数 delta / tool 事件；
- 循环条件变成 `got < OLDER_PAGE_MESSAGES`，每次仍只要 ≤50 条；
- 上限 `OLDER_MAX_REQUESTS = 8`，另外「连续两页一条消息都没有」也停 —— 防止把整个会话往回翻。

新增两条测试：一条复现「主机每页只回 20 条」时仍然拿到足够多的消息（以前会停在第一页），一条单测 `countMessageEvents` 只数消息不数事件。

验证：App **427/427**、`tsc --noEmit` 0、`expo lint` 0。APK **0.3.86**（75,277,402 B，SHA-256 `E40CE3D1…AAD9`，config 0.3.86 / versionCode 86，bundle 5,812,504 B，entry diff 仍只有 manifest / app.config / bundle / 签名四项）。插件未改，**不用重启 DSH**。分享包（APK / 安装说明 / SHA256SUMS）已同步本版。

### 14.48 App 0.3.87：每张背景记住取景 + 取景可放大 + 删除角标会收起

**1）历史背景不记得取景。** `focusX/focusY` 原来是**全局**字段，切图时被重置到 0.5/0.5，所以每换一张都要重新框。改成：

- `crops: Record<uri, { x, y, zoom }>` —— 每张图自己的框法；
- `selectWallpaper`：进来时读 `cropFor(crops, uri)`（没有就居中），**离开时把当前这张的框法写回 map**；
- `setWallpaperCrop({x,y,zoom})`：拖动/缩放结束时同时更新「实时字段」和「这张图的存档」；
- `hydrate` 里把已经不在「当前 + 历史」里的 key 删掉；`deleteWallpaperFromHistory` / `clearWallpaper` 也顺手删。

顺手修掉一处旧的不一致：`selectWallpaper` 之前把 focus 重置为居中，现在按记忆值恢复。

**2）取景要能放大。** `coverLayout()` 增加 `zoom`（1–3）：`scale = max(cw/aspect, ch) * zoom`，焦点仍是同一点，所以放大后画面中心不变；拖动余量用放大后的 `width/height - container` 算，所以 3× 下拖动速度**仍然是 1:1**，不是变得飞快。取景窗下面加了一根「放大」滑杆（`MIN_ZOOM`–`MAX_ZOOM` 映射到 0–100），拖动和缩放都走 `setWallpaperCrop`。

**3）长按的删除角标一直挂着。** 之前只有「删除」和「再长按」会清掉 `armed`。现在：
- 点别的缩略图 → 只取消（不会顺手切图）；
- 点卡片的任何其它地方 → 整张卡外面包了一层 responder，`onStartShouldSetResponder` 只在 `armed` 有值时接管一次触摸，`onResponderRelease` 收起角标。

验证：App **428/428**（新增 zoom 的几何不变量与「每张图各记各的框法」两例）。`tsc --noEmit` 0、`expo lint` 0。APK **0.3.87**（75,281,498 B，SHA-256 `35E2118A…F8C0`，config 0.3.87 / versionCode 87，bundle 5,816,799 B，entry diff 仍只有 manifest / app.config / bundle / 签名四项）。插件未改，**不用重启 DSH**。分享包（APK / 安装说明 / SHA256SUMS）已同步本版。

### 14.49 App 0.3.88：取景窗支持双指捏合放大

用户要的是**双指捏合**，不是滑杆。滑杆保留（精确到 0.1×、也是对 TalkBack 友好的兜底），捏合成为主要方式。

**为什么不引 gesture-handler**：项目里装的是 `react-native-gesture-handler@3.3.0`，它的 `Gesture.Pan()` 在 v3 已标 deprecated、推荐换成 hook 形式（`usePanGesture` 等），而这套新 API 在本机没有真机可验。取景窗本来就用 `PanResponder`，而 `PanResponder` 的 move 事件带完整的 `nativeEvent.touches`，双指距离直接在 JS 里算 —— 零新依赖、零新 API 风险，所以走这条路。

实现要点：

- **以手指中点为锚**：新增纯函数 `zoomAround({container, aspect, crop, focalX, focalY, zoom})`。先用 `coverLayout` 拿到 pinch 开始时的布局，算出焦点下的图片坐标 `u = (focalX - left) / width`，再反解新的 `focusX = (u × 新宽 - focalX) / (新宽 - 容器宽)`。这样手指下的那块画面原地不动。
- **状态都从手势起点算**：`pinchRef` 存开始时的距离与 crop，`zoom = 起点zoom × (当前距离 / 起点距离)`，不做累乘（和 0.3.81 那个"越拖越快"是同一类坑）。
- **单指/双指切换不跳**：捏合中途松开一根手指时，把当时的 `gesture.dx/dy` 记成新的 pan 零点（`panBase`），否则画面会按整段捏合的位移弹一下。
- 松手才落盘（`setWallpaperCrop`），拖动和缩放过程中只更新本地 draft。

验证：App **429/429**（新增 `zoomAround` 一条：中心放大保持居中、偏心放大时手指下的图片点不动、超范围夹到 3×、无余量轴上不跳）。`tsc --noEmit` 0、`expo lint` 0。APK **0.3.88**（75,285,594 B，SHA-256 `E2A6D1C4…D067`，config 0.3.88 / versionCode 88，bundle 5,819,123 B，entry diff 仍只有 manifest / app.config / bundle / 签名四项）。插件未改，**不用重启 DSH**。分享包（APK / 安装说明 / SHA256SUMS）已同步本版。

### 14.50 App 0.3.90 + 插件 0.3.25：排队消息可编辑、外观全实时、加载更早报数

**1）队列里的插话不能改（桌面端能）。** 桌面端改的是 DSH 的 `session.updateQueue`，它的 action 是三种：`{kind:'edit', content:[{type:'text',text}]}` / `{kind:'remove'}` / `{kind:'steer'}`（在 `app.asar` 里能读到这个 zod schema，`editor` 只在桌面端调用）。我们的插件 0.3.24 只转发了 steer/remove，所以 App 侧根本没有入口。

改法：
- **插件 0.3.25**：`service.updateQueue` 接受 `action:"edit"` + `text`（trim 后非空、上限 8000），`bridge.updateQueue(sessionId, itemId, 'edit', text)` 拼成 DSH 要的 `content:[{type:'text',text}]`；steer/remove 不变。
- **App**：`client.updateQueue(id, itemId, action, text?)` 增加 edit；store 加 `editQueued(itemId, text)`（失败回滚到原队列并把错误挂到 `current.error`）；队列行的**行体点按 = 编辑**（「提前」按钮仍然 steer，✕ 仍然撤下），点开是一个带多行输入框的 Modal，带图片的条目会提前告知「只保留文字」。

**2）外观要实时。** 之前 `PercentSlider` 只在松手时回调，所以滑杆要等手指抬起背景才变。加了 `onChange`（每帧都回调）+ `previewAppearance()`（只 `setState`、不落盘），模糊 / 遮罩 / 底板不透明三根滑杆都接上了；松手仍然走 `updateAppearance` 落盘。取景窗那部分上一版已经是实时（`previewWallpaperCrop`）。

**3）「加载更早」到底加载了多少。** 光靠感觉判断不了，所以加载完成后弹一条：「已加载 N 条更早的消息」（`countMessageEvents` 数出来的），空结果时提示「没有更早的消息了」。测试里钉了这条文案。

**4）待办（todos）为什么 App 改不了。** 查了 DSH 的实现：todos 是 `todo/write` **事件**的投影（`todoWriteDefinition` 只 match `event.type==='todo/write'`），没有 `updateTodo` / `todos/update` 之类的会话接口。也就是说桌面端并不存在"直接改待办"的 API —— 那些勾选/改字都是让 agent 调 `todowrite` 工具、写出一条新事件。App 侧没有等价手段（伪造 agent 事件不在协议里），所以没做；要做只能是「把要求发给 agent 让它改」，等于聊天。

验证：App **429/429**、插件 **189/189**、`tsc --noEmit` 0、`expo lint` 0。APK **0.3.90**（75,289,690 B，SHA-256 `A51B0ACA…0BF6`，config 0.3.90 / versionCode 90，bundle 5,823,900 B）；插件 **0.3.25**（152,774 B，SHA-256 `911F48C9…A299`，36 个文件）。**插件有改动，装完必须重载插件或重启 DSH。** 分享包（APK / 插件 / 安装说明 / SHA256SUMS）已同步本版。

### 14.51 App 0.3.91：背景开关、右上角小圆、标题栏按钮"开窗"、节点面板变亮

**1）「恢复默认背景」→ 背景开关。** 新增 `backgroundEnabled`（默认 true）：

- `applyTheme()` 在关掉时写**有效值**（surface 不透明 = 100、字体增强关闭），存的值一个都不动；
- `ScreenBackdrop` / `WallpaperPlate` 关掉时直接不画；
- 设置页关掉后隐藏取景窗与四根滑杆，但「用过的背景」和「添加背景」还在；
- 「添加背景」或从历史里选一张 → 自动把开关打开（选图就是想用它）。

所以是「切换状态」而不是「清空」：关掉立刻回到纯色界面，再打开原样恢复。

**2）「换一张」→「添加背景」**；同时把「恢复默认背景」这颗按钮拿掉（开关取代了它）。

**3）每页右上角一个小圆。** 新组件 `BackgroundToggle`（36dp 圆按钮 + 16dp 圆点：实心=有背景、空心=纯色），没有文字。放在 `ScreenTitle`（会话列表 / 设置）与 `ChatHeader`（聊天页）里 —— 这三页就是全部主页面。

**4）标题栏按钮「开窗」。** 聊天页标题栏的**返回、子智能体、节点、⋯** 都包进 `WallpaperPlate`，和输入框同一套；以前它们是透明按钮，照片和底下的字都会透上来。

**5）节点面板太黑。** 遮罩从 `bg-black/45` → `bg-black/15`。

**6）设置里的「下载」还是蓝的。** 那是「本地语音输入」的下载按钮：`variant` 在未下载时是 `primary`（实心品牌蓝）。改成 `tonal`（淡蓝底 + 蓝字），和 0.3.82 定下的按钮风格一致。

验证：App **429/429**、`tsc --noEmit` 0、`expo lint` 0。APK **0.3.91**（75,289,690 B，SHA-256 `5D703E13…4A76`，config 0.3.91 / versionCode 91，bundle 5,826,060 B，entry diff 仍只有 manifest / app.config / bundle / 签名四项）。插件未改（0.3.25 已在本机热重载生效），**不用重启 DSH**。分享包（APK / 插件 / 安装说明 / SHA256SUMS）已同步本版。

### 14.52 App 0.3.92：关背景也要有实心板、覆盖层全部不透明、初次加载 200 条

**1）关掉背景开关后「字叠字」。** 0.3.91 让 `WallpaperPlate` 在开关关闭时直接 `return null`，标题栏和输入框因此失去底色——比开着更糟。改成：**开关关掉时画实心底色**（`surfaceColorFor(100)`），只有 `ScreenBackdrop`（整屏壁纸）消失。也就是说「开窗」和「实心板」是同一个组件的两种状态，任何情况下都不会漏字。

**2）系统性排查所有"盖在文字上的二次窗口"**（不再靠用户撞见）：

| 类型 | 位置 | 处理 |
|---|---|---|
| 菜单 | `menu.tsx` MenuContent | `bg-surface` → `bg-background`（不透明） |
| 面板 | `model-picker` / `subagent-sheet` / `question-sheet` / `approval-sheet` / `session-files` / `node-panel` | 同上 |
| 浮动提示 | `notice-toast` / `error-toast` / `queue-strip` 的编辑框 | 同上 |
| 输入框那一整条 | `composer` 的 footer（含排队条、用量行、语音条） | 整条包进 `WallpaperPlate` |

判断标准写下来给以后用：**在滚动内容之上、会移动/弹出、且自身不占文档流的，一律不透明（`bg-background`）；正文里的卡片保持 `bg-surface`（跟着底板不透明度走）**。

**3）纯色按钮扫一遍。** 引用卡片里的「Open source」（`bg-primary`）与连接横幅里的「重新配对 / 重试」（`bg-primary`）改成 `bg-primary/20`（淡色调），和 0.3.82 之后的按钮一致。

**4）初次加载只有 100 条。** 用户一直觉得「200 条没生效」的真正原因在这里：`loadOlderHistory` 改成按消息数算了，但**打开会话的那次历史读取仍然是 `maxMessages: 100`**。现在两处都是 `INITIAL_PAGE_MESSAGES = 200` / `OLDER_PAGE_MESSAGES = 200`。

**5）「已加载 N 条」提示去掉**（它本来就是排查用的），测试里那条断言一并删除。

**6）下载速度头一秒实时。** `measureSpeed` 分出两段：缓冲窗口还没满（< 1 s）时直接用**最新两次采样**算瞬时速度，并且刷新节流放宽到 120 ms；满一秒后才切回窗口平均 + 平滑。

**7）设置图标与背景圆点齐平。** `ScreenTitle` 里把 `{right}` 和 `<BackgroundToggle />` 放进同一个 `flex-row items-center gap-2`。

> 事故记录：给 composer 的 footer 加底板时，我用 `lastIndexOf` 算插入点算错了，把整份文件写成了两遍（前 289 行 + 从第 1 行偏移处开始的完整副本）。因为文件里两份内容都在，按「第二份 + 补回被截断的首行 `import { ty`」原样恢复，`tsc` 一次过。**教训：改这种大文件只用 edit 工具做定点替换，不要用 index 切片拼接。**

验证：App **429/429**、`tsc --noEmit` 0、`expo lint` 0。APK **0.3.92**（75,289,690 B，SHA-256 `EEA0E2F2…53EE`，config 0.3.92 / versionCode 92，bundle 5,826,746 B，entry diff 仍只有 manifest / app.config / bundle / 签名四项）。插件未改，**不用重启 DSH**。分享包已同步本版。

### 14.53 App 0.3.93：二级窗口回到"开窗"、下载速度立刻显示、节点面板补全全部节点

**1）0.3.92 把二级窗口做成不透明是过头了。** 开着背景时它们变成死白的板子，用户要的是「和输入框一样开窗」。所以改成统一做法：**容器去底色 + `overflow-hidden`，第一个子节点放 `<WallpaperPlate pointerEvents="none" style={StyleSheet.absoluteFill} />`**。这样它透的是背景图、不透底下的字；背景开关关掉时 plate 自己退回实心（14.52 那条保证），不会漏字。

覆盖到：`menu`（所有下拉）、`model-picker`、`subagent-sheet`、`question-sheet`、`approval-sheet`、`session-files`、`node-panel`、`queue-strip` 的编辑框、`notice-toast`、`error-toast`。

**2）下载速度"依旧没有一开始就显示"** —— 真凶是 `SPEED_MIN_SPAN_MS = 400` 卡在两条分支的最前面：哪怕瞬时分支只想要两次采样，也得等 400ms。现在瞬时分支单独用 `SPEED_FRESH_MIN_SPAN_MS = 100`，窗口平均分支才要求 400ms；测试改成三段（60ms 不出数 / 100ms 出瞬时值 / 满窗口出平均）。

**3）节点面板只有已加载的节点。** 原因是 `buildTurnNodes(items)` 只认当前 transcript 里的消息。现在打开面板时自动往回翻页（`NODE_FILL_PAGES = 10`，每页 200 条），到会话头或翻满就停，顶部显示「正在补全更早的节点…」。这样长会话也能看到全部节点。

**4）顺手记录踩坑**：`src/app/session/[id].tsx` 里 `export default function SessionScreen` 被我脚本里的 `replace('function SessionScreen(')` 从中间切开，`tsc` 立刻报 `TS1109`，用 edit 工具修好。另外 PowerShell 里 `node -e "…"` 带引号和 `\"` 的内容几乎必炸——这轮又浪费了几分钟，**以后一律写 `.scratch/*.js` 再 `node` 执行**（这条已经写进 §0 的习惯里，但仍复发，记在此提醒自己）。

验证：App **429/429**、`tsc --noEmit` 0、`expo lint` 0。APK **0.3.93**（75,293,786 B，SHA-256 `43BDA86E…37EA`，config 0.3.93 / versionCode 93，bundle 5,829,257 B）。插件未改，不用重启 DSH。分享包已同步。

### 14.54 App 0.3.94：下载框首帧不闪纯色、首屏真的是 200 条

**1）下载框第一瞬间是纯色。** `WallpaperPlate` 在 `ready` 之前只画"颜色层"，而 0.3.92 把那一层定成了不透明（为了关背景时不漏字）。卡片是**后来才挂载**的（点下载才出现），所以它必然先渲染一帧纯色再变窗口。改成分三种情况：

| 情况 | 现在画什么 |
|---|---|
| 有壁纸 + 开关开 + 已就位 | 背景图 + 遮罩（窗口） |
| 有壁纸 + 开关开 + **还没就位** | **什么都不画**（透明），等测量完成 |
| 没壁纸 / 开关关 | 不透明底色 |

只影响"还没测量到"的那一两帧，其它情况行为和 0.3.92 一致。

**2）首屏 200 条：真正的原因是 `open`，不是 `history`。** 0.3.92 我只改了 `loadOlderHistory` 与那条 `history({maxMessages})`，但首屏内容来自 `POST /v1/sessions/:id/open` 的分页参数，默认是 `maxMessages: 60` + `turnWindow: {minMessages: 40, minTurns: 1}`，DSH 的页又按轮对齐 —— 所以只会回最后一轮。现在：

```ts
active.openSession(id, {
  maxMessages: INITIAL_PAGE_MESSAGES,                        // 200
  turnWindow: { minMessages: INITIAL_PAGE_MESSAGES - 40, minTurns: 1 },
});
```

测试里加了 `opening a session asks for the same 200 messages as one tap`，钉住 `maxMessages === 200` 且 `minMessages < maxMessages`（DSH 的 schema 要求如此）。

验证：App **430/430**、`tsc --noEmit` 0、`expo lint` 0。APK **0.3.94**（75,293,786 B，SHA-256 `B38BF3BA…B9E7`，config 0.3.94 / versionCode 94，bundle 5,829,311 B）。插件未改。分享包已同步。

> 附带：Tailscale 的开机自启。自启是两处——用户级启动项 `C:\ProgramData\…\StartUp\Tailscale.lnk`（托盘）和**服务 `Tailscale`（AUTO_START）**。前者通过 `HKCU\…\Explorer\StartupApproved\StartupFolder` 写入 12 字节 `03 00 …`（等同「设置 → 启动」里关掉）即可，不需要管理员；后者改启动类型要管理员，当前会话未提权，留待用户确认后走 UAC。

### 14.55 App 0.3.95：首屏 200 条，这次是量出来的（open 只管最后一轮）

前两次都在猜。这次用**临时配对一台设备**，直接打真实接口量了一遍，结论很干脆：

| 请求 | 返回的消息条数 |
|---|---|
| `POST /open` `{maxMessages:60, turnWindow:{minMessages:40,minTurns:1}}` | **8**（user 2 / assistant 6） |
| `POST /open` `{maxMessages:200, turnWindow:{minMessages:160,minTurns:1}}` | **8**（一模一样） |
| `POST /open` `{maxMessages:200}`（不带 turnWindow） | **8** |
| `GET /history?maxMessages=50` | **50**（hasMore=true，685 KB） |
| `GET /history?maxMessages=200` | **100**（hasMore=true，1.44 MB） |

两条硬事实：

1. **`open` 的 maxMessages/turnWindow 对首屏毫无影响** —— 不管要多少，snapshot 只给「最后一轮」，这就是用户看到「只有最后一个问题的输出」的原因。
2. **history 单次上限 100 条**：插件里 `maxMessages = Math.min(requested, snapshotRecordLimit)`，而 `snapshotRecordLimit` 默认 100（配置可到 500）。所以想要 200 必须翻至少两页 —— 正是 `loadOlderHistory` 一直在做的事。

修法：`applySnapshot()` 落地后，如果当前 transcript 的消息数 < `INITIAL_PAGE_MESSAGES(200)` 且 `hasMore !== false`，就后台跑一次 `loadOlderHistory()`（它按 50/页 翻到 200 条）。加了测试 `a fresh session tops the transcript up to 200 messages by itself`，断言后台恰好发 4 次 50 条请求。

`openSession()` 里那份 200 / 160 的参数保留（对现在的 DSH 无效，但对以后的版本无害），注释改成实测结论，不再声称它决定首屏。

**顺带修好的连接故障**：今天开机后 8790 没监听。原因是我昨天用 `plugin_manager set_plugin` 试热重载，DSH 报 `profile reload requires the root Include entry`（运行时改不了），**但已经把 `disabled: true` 写进了 profile 配置**；当时进程里还在跑旧插件所以看不出，重启后才生效。已删掉该行并重启 DSH，实测 `0.0.0.0:8790` 监听、`pluginVersion=0.3.25`。**教训：这个插件不能用插件管理器开关，只能改 `cordis.patch.yml` + 重启。**

诊断用的临时设备（`diag-inspect`）已经从 `devices.json` 删除，token 文件与临时脚本也清掉了；用户自己的「Android 手机」设备仍在。

验证：App **431/431**、`tsc --noEmit` 0、`expo lint` 0。APK **0.3.95**（75,293,786 B，SHA-256 `CBA125AA…8304`，config 0.3.95 / versionCode 95，bundle 5,829,440 B）。分享包已同步。

### 14.56 插件 0.3.26 + App 0.3.96：把「首屏 200 条」搬回 host 侧解决

用户问「这两个问题能不能从根源上改」。能 —— 根源都在我们自己的插件里，不在手机上：

**1）`open` 的 snapshot 只有最后一轮 → 插件自己把它补满。**
实测（14.55 那张表）不管 open 要多少，snapshot 只回 8 条。与其让手机连发四趟请求，不如在 host 侧补：`service.#sendSnapshot()` 现在先 `await this.bridge.history(sessionId, { maxMessages: snapshotFillMessages })`，把结果 `mergeRecordLists()` 到快照里再推给设备。**一次推送、一趟网络**，而且这些调用是进程内的，不占设备带宽。

- 新配置 `snapshotFillMessages`（默认 200，0 = 关闭）。
- 补过的快照不再套 `snapshotRecordLimit` 的裁剪，否则刚补的会被裁回去；没补的仍按老规矩裁。
- `#sendSnapshot` 由同步改成 `void this.#fillAndSendSnapshot(...)`，失败只记 debug 日志、退回原快照。

**2）`history` 单次 100 条上限 → 插件内部翻页。**
`service.history()` 原来 `Math.min(requested, this.snapshotRecordLimit)` 把请求夹到 100；现在只夹到 `MAX_HISTORY_MAX`（500），`bridge.history()` 收到 200 就**在进程内按 100 一页翻两次再合并**（`beforeSeq` 用本页最小 seq − 1 续翻，`hasMore` 取最后一页）。设备端一次请求拿到 200。

**App 侧跟着简化**：`OLDER_CHUNK_MESSAGES` 50 → 200（一次请求），「加载更早」和首屏补齐都只发一趟。旧插件仍能用：它返回 100 条，循环按**实际收到的条数**计数，会继续问第二次（这是 0.3.86 就有的逻辑，测试里保留了「短页不算结束」那条用例）。

测试：App **431/431**（三条 chunk 相关用例按新行为改写：单次 200、短页继续、断链保留已到页），插件 **189/189**，两边 `node --check` 通过。

**验证方式也自动化了**：`_stage\restart-and-verify.ps1` 会重启 DSH、等 8790、用启动后新生成的配对码临时配一台设备、量两件事（`history?maxMessages=200` 的条数、`open` 快照的条数）、再删掉那台临时设备，结果写 `_stage\verify-0.3.26.log`。这样「有没有真的 200 条」不再靠感觉。

### 14.57 事故：0.3.96 打开对话就卡死（重试风暴），0.3.97 热修

**现象**：用户升级到 0.3.96 后，打开任意对话白屏、所有按键失效、退不出去。

**证据**：插件 `error.log` 里 05:46:45→05:47:01 有 **20 条** `GET /history?...&maxMessages=200` 全部 500，间隔 50–150 ms。是请求风暴，不是渲染慢。

**两个 bug 叠在一起**：

1. **插件 0.3.26 的 `bridge.history()` 用了 `this.snapshotRecordLimit`** —— 那个字段在 **service** 上，bridge 上没有 → `Math.min(want, undefined)` = `NaN` → DSH 回 `maxMessages must be a positive safe integer` → 每次 `/history` 都 500。
2. **App 0.3.96 的"首屏自动补齐"没有一次性保护**：`applySnapshot()` 每次都判断「不足 200 条就补」，而连接层在遇到错误时会重连，重连又来一帧快照，于是**每次快照都发一轮 /history**，每轮都 500 —— 循环下去把 JS 线程占满，UI 就此假死。

**修法**：

- 插件 0.3.27：chunk 改成固定 100（不再读那个不存在的字段）。
- App 0.3.97：加 `autoFillSessionId` 一次性闸门 —— 每个会话**只补一次**，并且 `current.error !== undefined` 时**绝不重试**；`openSession()` 里重置，下次进入会话再给一次机会。
- 新增测试 `a failing fill is not retried into a storm`：模拟宿主连续 500 + 5 次重连快照，断言 `/history` 只被调用 **1** 次。

**教训（写进 §0 的习惯）**：给「自动补数据」加任何触发点，必须先想清楚它失败时会不会被重连/重渲染再次触发；一次性闸门 + 失败即止是默认要求，不是可选项。

验证：App **432/432**、插件 **189/189**、`tsc` 0、`lint` 0。APK **0.3.97**（75,293,786 B，SHA-256 `E47E8032…38F1`）；插件 **0.3.27**（154,149 B，SHA-256 `9B540229…FB77`）。

### 14.58 真凶：`turnWindow` 让 open 回了 547 条 / 4.5 MB（0.3.98 修）

0.3.97 只治了"重试风暴"，卡死没解决 —— 因为卡死的主因不是那 20 次 500，而是**打开会话那一帧本身就太大了**。

**实测对比（同一个会话，临时配对一台设备直接打接口）**：

| open 的请求体 | 回给手机的 snapshot |
|---|---|
| `{"maxMessages":200,"assistantStream":true}` | **26 条 / 276 KB** |
| `{"maxMessages":200,"turnWindow":{"minMessages":160,"minTurns":1},"assistantStream":true}` | **547 条 / 4.5 MB** |

DSH 的 `turnWindow` 不是我原先以为的"下限约束"，它会**顺着轮次边界往回走**，越界收得比 `maxMessages` 大得多。手机拿到 4.5 MB 的 records 之后要 JSON 解析 + 逐条投影 + 渲染，JS 线程直接占满 → 白屏、按键全死、退不出去。

**修法**：`openSession()` 改回**不带任何分页参数**（宿主默认的小页，先出画面）；首屏 200 条交给 `applySnapshot()` 里那次一次性 `/history`（0.3.97 已有闸门，失败即止）。测试改成 `opening a session keeps the first page small`，断言 `open` 不带 options —— 以后谁再加 turnWindow 都会红。

**同时确认插件已生效**（热重载，不用重启）：`GET /history?maxMessages=200` 现在回 **395 条 / 2.9 MB**（395 > 200 是因为分页粒度：内部按 100 条一页取、取到总量够了才停，最后一页会超出）。这也说明 0.3.26 的 NaN 已经修好。

验证：App **432/432**、`tsc` 0、`lint` 0。APK **0.3.98**（75,293,786 B，SHA-256 `AE653C50…0FDF`）；插件 **0.3.27**（154,149 B，`9B540229…FB77`）。

### 14.59 分页回到用户要的那套：每次 200 条、4×50 分批（0.3.99 + 插件 0.3.28）

用户问「你到底是怎么做的」，这里把两次数值偏差的来历写清楚，免得以后再犯：

| 现象 | 起因 | 状态 |
|---|---|---|
| open 回来 **547 条 / 4.5 MB** | 0.3.94 我给 open 加了 `turnWindow {minMessages:160}`，以为它是下限，实际会让 DSH 顺着轮次边界往回走 | 0.3.98 起彻底移除 |
| `/history?maxMessages=200` 回来 **395 条** | 插件的合并循环是「先加整页再看总量」，最后一页整页塞进来 | 插件 0.3.28 起按消息数**精确裁剪** |

**现在的实现（与用户要求一一对应）**：

- **首次进会话**：`open` 只用宿主默认的小页（几十条）先出画面；随后后台按 200 条补齐。
- **每次「加载更早」**：200 条，**切成 4 批 × 50 条**（`OLDER_CHUNK_MESSAGES = 50`），每批约 0.8 MB。
- **失败处理**：已到达的那批保留、下次从断点继续；自动补齐有一次性闸门，失败绝不重试。

**插件的裁剪规则**（`trimToBudget`）：从末尾往前数到第 `budget` 条消息，再把起点往前挪到**最近的一条 `user/message`** —— 这样不会把一轮问答切成两半，代价是最多多带一个提问（也就是用户说的「可以多取」）。每次请求只取「还差多少」（`want - countMessages(collected)`），所以不再出现整页超发。

**实测（解析 JSON 精确计数，不是字符串匹配）**：

```
maxMessages=50  → 50 条消息
maxMessages=200 → 200 条消息（约 3 MB —— 这条会话工具事件多）
```

> 附带教训：我第一次「验」出 172 / 489 条，是因为用字符串匹配数 `user/message`，把工具参数里的同样字样也算进去了。**量这种东西必须解析 JSON 数 records。**

验证：App **432/432**（分块断言改回 `[50,50,50,50]`）、插件 **189/189**、`tsc` 0、`lint` 0。APK **0.3.99**（75,293,786 B，SHA-256 `009DCA3C…5B92`）；插件 **0.3.28**（154,449 B，`3BD46CD8…34F3`）。

### 14.60 App 0.4.00：设置页文案重写并压短

设置页里有一批解释是几个版本前写的，早就和实际行为不符了。这一版只改文案，不动逻辑。

**过时的说法（改掉）**：

| 位置 | 旧 | 新 |
|---|---|---|
| 连接卡片脚注 | 局域网优先，连不上自动走 Tailscale。 | 局域网优先；不在同一网络时走樱花 frp。 |
| 关于 · 连接方式 | 局域网优先，其次 Tailscale / 公网 | 局域网优先，其次樱花 frp |
| 关于 · 安全提示 | 明文 HTTP 仅用于局域网，请勿在公共网络使用。 | 局域网内为明文 HTTP；跨网走樱花 frp（HTTPS）。 |
| 用量看板 | 电脑上看板的入口，首次打开要输面板密码。 | 电脑端看板，用浏览器打开。 |

**压短的（原句太长）**：

- 账号卡的三段解释各压成一句：`这台电脑没有加载账号插件。` / `电脑上的 DSH 未登录账号，不影响使用。` / `余额未取到，下拉刷新重试。` / `只读，不会上传 Key。`
- 樱花 frp：`签到领流量。免费档 5 GiB/月、10 Mibps。` + `浏览器打开，需登录樱花账号。`
- 外观：`关掉回到纯色界面，设置都保留。`、遮罩 `只压暗照片。`、底板 `只影响卡片和输入框，往左更透。`、字体增强 `底板很透时打开，文字更清楚。`
- 语音：去掉体积数字；下载：两句合成一句，iOS 那句压短；取景：`拖动移位，双指捏合放大（1×–3×）。`
- 删除提示：`将删除「…」并移出列表；文件已不在时只移出记录。`、`只清列表，已保存的文件不删。`

**版本号**：`0.3.99` 之后不能写 `0.3.100` —— `tools/dev/patch-apk.ps1` 要求 versionName 与上一版**等长**（它按长度原地替换 AXML 里的字符串）。因此进位到 **0.4.00**（同为 6 字符）。

验证：App **432/432**、`tsc` 0、`lint` 0。APK **0.4.00**（75,293,786 B，SHA-256 `B2D9DD1C…04CC`）；插件 **0.3.29**（154,449 B，`43ECB417…A05A`，就是 14.56 那条"立刻发快照 + 关掉 host 侧补齐"）。分享包已同步。

### 14.61 App 0.4.01：关于卡片逐条写清四种连接方式

用户问「连接方式里除了局域网樱花好像还有别的吧」。查 `lib/origin-race.ts` 的分类和排序：

| 类别 | 判定 | 说明 |
|---|---|---|
| `lan` | 私有网段 IPv4 | 同一 WiFi，明文 HTTP |
| `loopback` | `localhost` / `127.*` | 电脑本机，调试用 |
| `overlay` | `*.ts.net` 或 `100.64.0.0/10` | Tailscale，直连或 DERP 中继 |
| `public` | 其余 | 樱花 frp（HTTPS），也含任何公网地址 |

排序是 `KIND_RANK = { lan: 0, loopback: 1, overlay: 2, public: 3 }` —— 也就是说 **Tailscale 排在樱花 frp 之前**，我上一版文案写反了（写成"其次樱花"）。现在关于卡片逐条列出，并按真实顺序排：

```
局域网直连  同一 WiFi，明文 HTTP
Tailscale   自己的 tailnet，直连或中继
樱花 frp     跨网备用，HTTPS 隧道
本机        电脑上 127.0.0.1（调试用）
按上面顺序自动选，连上就停；都在同一网络时不会出网。
```

连接卡片脚注也改成「按顺序自动选：局域网 → Tailscale → 樱花 frp。」（中继时仍显示中继名）。

顺带回答版本号的问题：`versionName`（0.3.x / 0.4.x）是我每次发版手写的，和功能大小无关；Android 真正用来判新旧的是 **`versionCode`**，由 `tools/dev/patch-apk.ps1` 每次构建自动 +1（这次是 101）。`0.3.99` 之后之所以跳到 `0.4.00`，是因为那个脚本按**字符串等长**原地替换 AXML 里的 versionName（必须 6 字符），`0.3.100` 是 7 字符写不进去。

验证：App **432/432**、`tsc` 0、`lint` 0。APK **0.4.01**（75,293,786 B，SHA-256 `E760CFB4…947B`）；插件仍是 **0.3.29**。分享包已同步。

### 14.62 App 0.4.02：主题色 14 色按色相排两行；取景放大实测确认 3×

**主题色**：原来 10 个颜色是随手排的（品牌蓝在第一位）。现在按色相红→紫重排并扩到 14 个，用色相递进验证过（测试里算了 HSL 的 hue）：

```
砖红 暖橘 琥珀 明黄 草绿 松绿 青绿 | 湖蓝 深海蓝 靛蓝 紫罗兰 丁香紫 玫紫 玫红
```

布局从 `flex-wrap` 改成**两行显式网格**（`slice(0,7)` / `slice(7)`，每行 `justify-between`）——这样不管屏幕多宽都正好两行、铺满卡片，不会在窄屏掉成三行。测试 `every swatch is a usable accent, ordered red to violet` 断言：14 个、包含品牌色、每行 hue 严格递增、每个都能承载白字。

**取景放大的上限**：用户怀疑不止 3×。查了整条链路 —— `MAX_ZOOM = 3`，`clampZoom()` 夹在 `[1,3]`，`zoomAround()` 返回前再夹一次，`previewWallpaperCrop()` 也夹。用纯函数直接量：

```
zoom 1 : 420 x 280
zoom 3 : 1260 x 840      ratio 3.000 / 3.000
```

**结论：确实是 3×，没有 bug。** 之所以"感觉更大"，是因为取景窗只有 280dp 高，而它模拟的是整屏 —— 把 3× 应用到全屏背景上，露出的那一小块看起来放得更多。要改上限只需动 `MAX_ZOOM` 一个常数（并同步文案 `1×–3×`），已告知用户可选。

验证：App **432/432**、`tsc` 0、`lint` 0。APK **0.4.02**（75,293,786 B，SHA-256 `C06D9A65…77A2`）；插件仍 0.3.29。分享包（APK / 插件 / 安装说明 / 两份校验值）已同步并核验通过。

### 14.63 App 0.4.03：取景窗显示整张照片，白框标出手机可见范围

用户要的是 QQ 换头像那种选区：**整张照片都在、框外压暗**，而不是只看裁好的那一块（他现在看到的取景窗本身就是手机比例，框外的内容根本画不出来）。

**改法**（`crop-picker.tsx` 重写渲染层，手势与数据模型不动）：

- 舞台 `STAGE_HEIGHT = 300dp`，宽度铺满卡片；里面按屏幕比例算一个**选区白框**（窄而高，1080×2340 的手机约 127×276）。
- 照片按**和手机一模一样的算法**摆放：`coverLayout(selection.width, selection.height, aspect, focus, zoom)`，再整体平移到白框位置（`left = selection.left - crop.left`）。所以白框里看到的就是手机上看到的，1:1 可信。
- 白框外四条压暗带（`bg-black/55`）分别盖在上/下/左/右，超出舞台的部分由 `overflow-hidden` 裁掉 —— 和 QQ 一致。
- 白框内单独铺一层 `scrimColorFor(scrim)`，这样"背景遮罩"的效果在框内就能预览；白框描了 2px 白边。
- 手势坐标换到选区坐标系：拖动用 `overX = crop.width - selection.width`，捏合的焦点减去 `selection.left/top` 再交给 `zoomAround` —— 数学和原来完全一致。
- 文案改成「白框内才是手机上显示的部分；拖动移位，双指捏合放大（1×–3×）。」

验证：App **432/432**、`tsc` 0、`lint` 0。APK **0.4.03**（75,297,882 B，SHA-256 `D11BCC61…B6DD`）；插件仍 0.3.29。分享文件夹（APK / 插件 / 安装说明 / 两份校验值）已同步并核验。

### 14.64 App 0.4.04：取景框外不再是黑底、拖动跟手、加图片不再卡

**1）取景窗的黑色空块。** 0.4.03 里舞台底色是黑的，当照片在那个缩放下的宽度小于舞台时（手机比例的竖图，1× 时正好等于白框宽度），左右就露出黑边。改法：舞台底层铺**同一张照片**（`resizeMode="cover"` 铺满舞台、`blurRadiusFor(100)` 模糊、再叠 45% 黑），白框内仍然是**和手机完全一致**的那一份渲染（`coverLayout(白框) × zoom`，裁剪到白框）。既没有黑块，白框内的预览也依旧 1:1 可信。

**2）拖动方向反了。** 图像位置是 `left = selection.left - crop.left`，而 `crop.left` 随 `focusX` 增大而增大 —— 也就是说 `focusX` 变大时图片往右走。手势却写成 `focusX - dx/overX`，于是手指往右拖、图片往左跑。改成 `focusX + dx/overX`、`focusY + dy/overY`。

**3）加图片卡几秒。** `launchImageLibraryAsync` 带 `base64: true`，等于让原生把整张照片解码 + 重新编码成一个几 MB 的 base64 字符串再跨桥送进 JS —— 主线程被堵住。改成：

- 选图时 `base64: false`（只拿本地 `uri` 和 `fileSize`），**瞬间完成**；
- 缩略图和预览直接用本地 `uri`（`previewUri()`），不再构造 `data:` URI；
- **发送时**才用 `expo-file-system/legacy` 的 `readAsStringAsync(uri, { encoding: 'base64' })` 读一次，并且顺手再做 5MB 校验；读到一半禁用发送按钮（`preparing`）。

> 事故记录：改这一处时我用 PowerShell 的 `Get-Content -Raw` + `WriteAllText` 回写 `composer.tsx`，那个 shell 把 UTF-8 当 GBK 读，整份文件的中文变成了乱码、还有若干引号被吃掉。恢复办法：GBK 解码表反查（把乱码字符映射回 GBK 字节 → 得到原始 UTF-8 字节 → 重新解码），14 行里丢掉的字（`—`、`…`、`≤`、`开始`、`语音` 等）逐行手工补回，`tsc` 一次通过。**教训：任何文件回写都必须用 edit/write 工具或 node 的 fs，绝不用 shell 的 Get-Content/Set-Content。**

验证：App **432/432**、`tsc` 0、`lint` 0。APK **0.4.04**（75,322,458 B，SHA-256 `D29D6212…BFF8`）；插件仍 0.3.29。分享文件夹已同步并核验。

### 14.65 App 0.4.05：取景窗回退到「手机比例窗口」版本（用户要求）

0.4.03 把取景窗改成「大舞台 + 白框 + 框外压暗」，0.4.04 又去修黑底和拖动方向，用户觉得越改越偏，要求回退。已把 `crop-picker.tsx` 恢复成 0.4.02 的实现：

- 窗口本身就是手机比例（`WINDOW_HEIGHT = 280`，宽度按屏幕比例算），窗口里看到的就是手机上显示的；
- 图像用 `left: crop.left / top: crop.top`（`coverLayout` 返回的是负偏移，所以焦点越大图越往左）—— 这套坐标系下拖动用 `focusX - dx / overX` 才是**跟手**的，和 0.4.02 一致；
- 保留 0.4.04 里**加图片不再卡**的改动（选图 `base64: false`，发送时读一次）。

结论记一笔：**"框外压暗" 这个需求在当前数据模型下必须先解决"框内容 = 手机可见区域"的映射问题**，否则要么出现黑边、要么预览与实际不符。想再做的话，正确做法是把取景状态改成"以舞台为容器的相对取景"，再让手机端用同一相对参数渲染，而不是继续在现有 `coverLayout(容器)` 上打补丁。

验证：App **432/432**、`tsc` 0、`lint` 0。APK **0.4.05**（75,322,458 B，SHA-256 `3C5674F8…FD86`）；插件仍 0.3.29。分享文件夹已同步并核验。

### 14.66 App 0.4.06：取景窗＝QQ 换头像式选区（整张照片 + 白框 + 框外压暗）

0.4.03 / 0.4.04 两次失败（黑边、拖动反向）之后，用户给了明确做法，这一版照做：

**核心：框里不放第二套 `coverLayout`，而是把手机端那份整体缩到框上。**

```ts
const s     = frame.width / screenWidth;          // 手机像素 → 窗口像素
const phone = coverLayout({ containerWidth: screenWidth, containerHeight: screenHeight,
                            aspect, focusX, focusY, zoom });
const image = { left: frame.left + phone.left * s, top: frame.top + phone.top * s,
                width: phone.width * s, height: phone.height * s };
```

`frame` 就是手机屏幕缩到舞台上的矩形（宽高比严格等于屏幕），所以白框内与手机所见
**恒等**，框外就是照片多出来的部分。0.4.03 之所以出黑边/对不上，是因为它在舞台坐标系里
另算了一套 `coverLayout`：那描述的是"以舞台为容器"的另一种裁切，和手机端的
`coverLayout(屏幕)` 不是同一个画面。这次不再靠近似。

| 文件 | 改动 |
|---|---|
| `app/src/lib/appearance.ts` | 新增纯函数 `cropStageLayout()`（+`CropStageLayout` 类型、`CROP_FRAME_RATIO = 0.68`、`CROP_FRAME_MAX_WIDTH = 0.62`）：算白框、`scale`、手机端 `phone`、舞台里的 `image`、两轴 `overhang`。渲染层因此不再持有任何几何公式 |
| `app/src/components/appearance/crop-picker.tsx` | 重写渲染：舞台 `STAGE_HEIGHT = 340`，白框＝68% 舞台高（横屏/平板再压到舞台宽 62% 以内）；五层从下到上＝①同一张照片模糊+压暗铺满舞台（某轴没有多余像素时兜底，不再有黑块）②`cropStageLayout().image` 的清晰照片 ③白框外四条压暗带 `rgba(0,0,0,.55)` ④框内 `scrimColorFor(scrim)` 预览背景遮罩 ⑤2px 白框 |
| `app/src/lib/__tests__/appearance.test.ts` | 新增一条纯函数测试：框左上角↔phone 左上角的换算自洽 + 白框必须是屏幕比例 + 框内覆盖 + 16:9/9:16 两轴 overhang + 放大后仍成立 + 横屏白框不超舞台 + 未知比例时两轴都为 0（走模糊底板） |

手势全部换算回手机坐标再算（舞台只负责显示）：

```
拖动： dxPhone = dx / s
       focusX = clampUnit(start.x - dxPhone / (phone.width  - screenWidth))
       focusY = clampUnit(start.y - dyPhone / (phone.height - screenHeight))
双指： focalPhone = ((midX - frame.left) / s, (midY - frame.top) / s)
       zoomAround({ 屏幕尺寸, crop: 起点crop, focalX, focalY, zoom: 起点zoom × 距离比 })
```

`coverLayout` 的 `left/top` 随 focus 增大而更负，所以拖动必须**减**才跟手。0.4.04 当时
反着改成正号、把图往反方向推，是因为它在错误的坐标系里补符号；这次坐标系对了，符号
自然对。`zoomAround` 自带 `MIN_ZOOM=1 … MAX_ZOOM=3` 夹取和锚点保持，没动。

**验证**（除单测外，另在 RN 之外按真实 `cropStageLayout()` 的输出画了一遍，1080×2340 屏幕、
328×340 舞台、16:9 与 9:16 各 1× / 2×）：

| 用例 | 白框 | scale | overhang（手机像素） | 框内 vs 手机渲染平均差 |
|---|---|---|---|---|
| 16:9 @1× | 106.7×231.2 | 0.0988 | 3080 × 0 | 0.39 / 255 |
| 16:9 @2× | 106.7×231.2 | 0.0988 | 7240 × 2340 | 0.26 / 255 |
| 9:16 @1× | 106.7×231.2 | 0.0988 | 236 × 0 | 0.19 / 255 |
| 9:16 @2.5× | 106.7×231.2 | 0.0988 | 2211 × 3510 | 0.34 / 255 |

差值只剩重采样噪声 ⇒「框内 = 手机所见」成立。9:16 @1× 横向只有 236 像素富余（22%），
所以框外左右只是窄窄一条；16:9 横向富余 3080 像素，舞台会裁掉一部分 —— 和 QQ 一样，
极宽的照片本来就装不进一屏。

数据模型没动：`crops` 里仍是 `{x, y, zoom}`，手机的 `ScreenBackdrop` / `WallpaperPlate`
一行没改，换回旧背景的取景自然不会跑偏。

验证：App **433/433**、`tsc` 0、`lint` 0。APK **0.4.06**（75,322,458 B，SHA-256
`16E7C7AD…6142`，config versionCode **104**）；插件仍 0.3.29。与 0.4.05 的 entry 差异
只有 `assets/index.android.bundle`（5,857,264 → 5,859,573 B）。分享包（APK / 插件 /
安装说明 / 两份校验值）已同步并核验；回滚包 0.4.05、0.4.02 放在 `版本备份\`。

### 14.67 App 0.4.07：取景窗不再有空档；下载前显示文件大小

**1）取景窗那圈黑色。** 0.4.06 的舞台是写死的 328×340，而照片 1× 的矩形通常只有
130×231（竖图）或 328×231（横图被卡片裁掉一部分）—— 比舞台小出来的地方就是那圈
"黑边"。它其实是同一张照片的模糊底板再压 45% 黑，但对着深色照片就是黑的，而且白占
一块高度。

改法：**舞台按照片定尺寸，照片 1× 的矩形就是舞台**。

- `cropStageLayout()` 的入参从 `stageWidth / stageHeight` 改成 `availableWidth /
  maxHeight`，返回值多一个 `stage`；舞台宽 = `min(卡片宽, 照片1×宽)`，高 =
  `min(340, 照片1×高)`，白框仍是 `maxHeight × 68 %`（横屏再压到卡片宽 62 % 以内）。
- 于是 1× 时照片正好铺满舞台（横图超出的部分被卡片裁掉，那本来也是照片），放大只会
  把照片推出舞台 —— 任何缩放下四周都没有空档。
- 模糊+压暗的底板降级成兜底：只在把照片拖到边上、露出一条细缝时看得到。
- 白框在 1× 时正好顶到舞台的上下边缘，这不是巧合：1× 时手机可见范围就是照片的整高。

**2）下载前看到文件大小。** 新增 `app/src/lib/file-size.ts`：

- host 自己的 `/v1/sessions/:id/file?…&format=bytes` 支持 Range，所以发
  `Range: bytes=0-0`，从 `content-range: bytes 0-0/<total>` 读总数，**只传 1 个字节**
  （本地 123456 字节的桩服务实测：回 206，实际传 1 字节）。
- 第三方 https 链接只发 `HEAD`：不知道对方怎么处理 Range，普通 GET 会把整个文件拉
  下来只为读一个头。
- 拿不到就是 `undefined`，界面什么都不显示（绝不用 0 KB 冒充大小）；失败不缓存，
  成功按「URL + 是否带 token」缓存，卡片重渲染不会重复问。
- `useFileSize()`（`download-action.tsx`）复用 `toInput()` 把卡片上的路径翻译成 URL
  （局域网/公网、token 规则都一致），交付文件卡片和文件预览头部各问一次；本地路径
  只走 `range`，外部链接只走 `head`。

验证：`tsc` 0、`lint` 0、测试 **437/437**（新增 `file-size.test.ts` 4 条：range 头、
200 的 content-length、206 没有总数时不许瞎猜、空 URL 不发请求）。取景窗布局仍用真实
`cropStageLayout()` 在 RN 之外重画核对（框内 vs 手机渲染平均差 0.19–0.50 / 255），
16:9 与 9:16 各 1×、2× / 2.5× 四周均无空档。APK **0.4.07**
（75,330,650 B，SHA-256 `44BE02DE…69E5`，config versionCode **105**）；与 0.4.06 的
entry 差异只有 `assets/index.android.bundle`。插件仍 0.3.29，分享包已同步并核验。

### 14.68 App 0.4.08：取景窗收窄，框外的空档不再是黑块；文件大小显示到「打开文件」

**1）那圈黑色的根子：空档是数学必然，只能压小。** 白框＝手机屏幕，照片按
`coverLayout(屏幕)` 铺；当 `focusX = 1` 时手机看的是照片的最右边，照片右边缘正好落在
白框右边缘，**白框右边到舞台边缘的那一段必然没有像素**。舞台比白框宽多少，拖到边上
就空多少 —— 0.4.07 的舞台是整张卡片宽（328），白框只有 106，于是空了 111dp，看上去
就是一大块黑色。

所以这一版不再追求「完全没有」，而是把空档压到最小、且不再是黑色：

- 舞台宽度封顶 **白框 + `CROP_STAGE_PEEK × 2`（48dp × 2）**：1080×2340 的屏、328dp
  的卡片上，舞台从 328 收到 202.7，拖到边上只剩 48dp（原来 111dp）；
- 舞台高度仍是白框高（0.4.07 已去掉的竖直方向空档保持为 0）；
- 底板（同一张照片模糊铺满舞台）的压暗从 **45 % 降到 30 %**，那 48dp 现在是一条
  模糊照片的窄边，而不是黑色方块；
- 白框外压暗（55 %）不变，「框外＝照片多出来的部分」的观感保留。

竖图（9:16）本来照片 1× 就只有 130dp 宽，舞台就是 130，空档 11.7dp，基本看不到。

**2）文件大小这次放到「点进文件」里。** 0.4.07 只在交付文件卡片上标了大小，用户
要的是打开文件就能看到。这一版：

- 文件预览页头（`session-files.tsx` 的 Modal）在文件名下面显示大小（11px），
  打开就请求一次；
- 交付文件卡片照旧在名字下面显示「12.3 MB · 说明」；
- 探测方式没变：host 端点 `Range: bytes=0-0`（只传 1 字节），外部链接 HEAD，
  问不到就不显示。

验证：`tsc` 0、`lint` 0、测试 **437/437**；取景窗布局用真实 `cropStageLayout()`
在 RN 之外重画核对（框内 vs 手机渲染平均差 0.19–0.39 / 255），16:9 与 9:16 各
1× / 2× / 2.5× 的舞台－白框差值与预期一致（48 / 48 / 11.7 / 11.7 dp）。APK **0.4.08**
（75,330,650 B，SHA-256 `ACF13761…78E6`，config versionCode **106**）；与 0.4.07 的
entry 差异只有 `assets/index.android.bundle`（5,864,388 → 5,864,496 B）。插件仍
0.3.29，分享包已同步并核验。

### 14.69 App 0.4.09：取景窗＝整张照片 + 中间一个手机比例的白框

用户第三次描述后定的做法，原话：「图片全部展示，单独画个框固定在中间，框的比例为手机
屏幕比例，在框里部分的图片颜色正常，在框外的图片颜色调暗即可」。

前几版一直想「窗口比白框大一点、留出框外那一圈」，但白框就是手机屏幕，`focus` 拖到边上
时照片边缘必然落在白框边上，窗口比白框宽出来的部分就一定是空的 —— 0.4.06 是 111dp 的
黑块，0.4.08 压到 48dp 的窄边，用户仍然看得见。这一版换模型：

- **窗口＝照片本身**：`cropStageLayout()` 先用 `coverLayout(屏幕, zoom 1)` 取照片 1× 的
  矩形，等比缩到卡片里（形状＝照片形状），这就是 stage；
- **白框＝手机屏幕**，按同一 `scale` 画在 stage 上（宽高比严格等于屏幕），位置由取景决定；
- **照片永远铺满窗口**，放置规则一句话：*能滑就滑，滑到头由白框接手* ——

  ```
  offset   = -phone.left * scale          // 手机取景在照片里的起点
  图片左   = clamp((窗口 - 白框)/2 - offset, 窗口 - 照片, 0)
  白框左   = 图片左 + offset
  ```

  1× 时照片正好等于窗口，「图片左」只能是 0，于是白框在照片上移动；放大后照片比窗口大，
  照片跟手滑动、白框居中。两个轴各自独立判断，竖直方向同理。
- 于是**任何比例、任何取景、任何缩放下窗口都不会露空**（测试里 6 种比例 × 4 个 x × 3 个 y
  × 3 个 zoom 全量断言：照片四边都不进窗口、白框不越界、白框形状＝屏幕）。
- 删掉了模糊底板，以及 `CROP_STAGE_PEEK / CROP_FRAME_RATIO / CROP_FRAME_MAX_WIDTH`
  三个只为「留边」存在的常数。
- 拖动方向：照片有富余时照片跟手（减号）；1× 时照片滑不动，白框跟手（加号）。双指仍以
  两指中点为锚（焦点换算成 `(mid - image.left) / scale` 的手机像素），上限 3×。
- 文件预览页头把大小写成「大小 12.3 MB」（11px），打开文件就能看到。

验证：`tsc` 0、`lint` 0、测试 **437/437**；预览图用真实 `cropStageLayout()` 在 RN 之外
重画（16:9 / 9:16 × 1× / 2× / 2.5×），窗口内无空档，框内 vs 手机渲染平均差
0.28–1.24 / 255（只剩重采样噪声）。APK **0.4.09**（75,330,650 B，SHA-256
`3CAC31FF…02C6`，config versionCode **107**）；与 0.4.08 的 entry 差异只有
`assets/index.android.bundle`（5,864,496 → 5,864,298 B）。插件仍 0.3.29，分享包已同步并核验。

### 14.70 App 0.4.10：白框不动、照片在框后移动；聊天图片放大并可双指缩放

用户第四次描述后定的做法，原话：「选区方框不动，而不是图片不动，背景不要黑边，直接显示
正常的设置底面」。

**1）取景窗。** 0.4.09 让照片铺满窗口、由白框去动，方向搞反了。这一版：

- `cropStageLayout()`：窗口＝照片 1× 的矩形（等比缩到卡片，形状＝照片形状）；白框＝手机
  屏幕，**固定画在窗口正中**；照片按 `image.left = frame.left + phone.left * scale` 摆在
  框后，**不夹取**。
- 于是拖动就是照片在框后滑动（减号，1:1 跟手）；照片拖到头时超出部分被窗口裁掉，另一侧
  露出来的就是设置页自己的底色 —— 没有模糊底板、没有黑底、没有圆角边框。
- 框外压暗（55 %）改成只画在照片范围内：四条带的矩形取自「照片可见区域 ∩ 白框外」，所以
  不会给页面刷出一块暗色。
- 双指仍以中点为锚（`(mid - image.left) / scale` 换成手机像素）、1×–3×。

**2）聊天图片。** 原来 `RemoteImage` 固定 `height: 220` + `contain`，竖图被压成 124 宽的
小缩略图。改成按图片自身宽高比铺满聊天宽度：高 = 宽度 / 比例，夹在 140–460dp 之间
（`onLoad` 拿 `nativeEvent.source` 的宽高，不用额外请求）。

**3）全屏大图 + 缩放。** 新增 `app/src/components/common/image-viewer.tsx`：点图片进全屏
`Modal`，双指捏合 1×–4×、放大后单指拖动、关闭按钮。RN 的 `ScrollView` 只有 iOS 支持
`maximumZoomScale`，Android 上不生效，所以用 `PanResponder` 自己算；缩放/位移直接写在
样式里（只有一张图，重渲染足够快）。字号全部用白色（黑底上主题色在浅色模式会看不见）。

验证：`tsc` 0、`lint` 0、测试 **437/437**（取景窗测试改成「白框永远居中 + 映射 = 手机所见 +
照片不被夹取」的全量断言：6 种比例 × 4 个 x × 3 个 y × 3 个 zoom）。APK **0.4.10**
（75,334,746 B，SHA-256 `BACA599F…237A`，config versionCode **108**）；与 0.4.09 的 entry
差异只有 `assets/index.android.bundle`（5,864,298 → 5,870,047 B）。插件仍 0.3.29，分享包
已同步并核验。

### 14.71 App 0.4.11：框外照片「压暗 + 半透明」；输入框/消息里的图片放大并可缩放

**1）框外半透明。** 用户要「框外的图片除了暗色，同时要半透明」。一份图做不到两种透明度，
所以取景窗里画两份同一张图：

- 底层：整张照片 `opacity: 0.5` + 四条 45 % 黑的压暗带 → 框外是「暗 + 透出设置页底色」，
  不再像一块贴上去的暗板；
- 上层：一个 `overflow: hidden` 的 View 裁到白框大小，里面是同一张图、**不透明**，位置
  `left: image.left - frame.left` / `top: image.top - frame.top`，所以框里仍是手机上的原色；
  再盖「背景遮罩」预览和 2px 白边。

两份图用同一个 `uri`，Fresco 走同一份解码缓存，不会多占一张位图。

**2）输入框里加的图片。** 之前只改了聊天正文里的 `RemoteImage`，输入框的预览（`composer.tsx`
自己的 Modal）还是 `width: 100 %, height: 62 %` 的普通 `<Image>`，看着小、也不能放大。改成
`ZoomableImage`：宽 = 屏宽 − 32、高 ≈ 屏高 × 0.68，双指 1×–4×，下面照样有文件名 / 尺寸 /
移除 / 关闭。

**3）消息里发出去的图片。** `user-message-row.tsx` 原来固定 `208×160` + `cover`，等于把照片
裁成一张小卡片，也点不开。改成宽 240、高按原比例（120–340，`contain`），外面套 `Pressable`
→ 全屏 `ImageViewer`（双指 1×–4×、放大后单指拖动）。

验证：`tsc` 0、`lint` 0、测试 **437/437**。APK **0.4.11**（75,334,746 B，SHA-256
`74B9C4B1…DD3A`，config versionCode **109**）；与 0.4.10 的 entry 差异只有
`assets/index.android.bundle`（5,870,047 → 5,871,643 B）。插件仍 0.3.29，分享包已同步并核验。

### 14.72 App 0.4.12：输入框图片预览≈整屏、捏合真正生效；取景只在白框内可拖

**1）捏合为什么没反应。** 0.4.11 的 `ZoomableImage` 把手势状态放在 React state 里，并用
`useMemo` 依赖这些 state 去创建 `PanResponder`。于是每次 `setPicture()` 都重建一个新的
PanResponder —— 正在进行的捏合被重置，表现就是「怎么捏都不动」。这一版把实时缩放/位移放进
一个普通对象 `ZoomView`（类实例，不属于 React state）：

- `PanResponder` 只用 `useState(() => …)` 创建**一次**，整个手势期间不重建；
- 缩放/位移通过 `ZoomView` 的方法直接写 `Animated.Value`，手势期间组件不重渲染；
- 捏合中途抬起一根手指时，`panTo()` 会把起点重置到当前画面，剩下的拖动不会跳。

**2）输入框图片预览太小。** 之前只是把原来的 `62%` 高度换成 `68%`，而且可捏合的区域只有
图片那一块，黑色留白上的手指根本不进 responder。现在预览改成接近整屏：顶栏（文件名/关闭）
+ 图片区（宽 = 屏宽，高 = 屏高 − 顶栏 − 底栏）+ 底栏（尺寸 / 双指提示 / 移除 / 关闭），
捏合在图片区的任何位置都有效。

**3）取景窗只在白框里可拖。** 用户要求「手不放到方框选区内是无法移动背景的」。在
`onPanResponderGrant` 里用 `locationX/Y` 判断触点是否落在 `frame` 的矩形内，不在框内就把
`dragAllowed` 置假，`onPanResponderMove` 直接返回 —— 按在框外那圈压暗+半透明的照片上
不会移动取景，也不会误触发捏合。

验证：`tsc` 0、`lint` 0、测试 **437/437**。APK **0.4.12**（75,338,842 B，SHA-256
`5C3A7D2B…C6FE`，config versionCode **110**）；与 0.4.11 的 entry 差异只有
`assets/index.android.bundle`（5,871,643 → 5,873,332 B）。插件仍 0.3.29，分享包已同步并核验。

### 14.73 App 0.4.13：大图预览改用 RNGH，双指捏合终于生效（附两次失败的教训）

同一件事改了三版才成，教训值得记下来：

| 版本 | 做法 | 结果 |
|---|---|---|
| 0.4.11 | `PanResponder` + React state，`useMemo` 依赖这些 state 建响应者 | 每次移动都重建 PanResponder，捏合被重置 —— 捏不动 |
| 0.4.12 | `PanResponder` 只建一次 + 普通对象存实时值 + Animated 写样式 | 手势对象稳定了，但 `Modal` 里的多点触控依旧收不到 —— 还是捏不动 |
| **0.4.13** | **`react-native-gesture-handler` 的 `Gesture.Pinch()` / `Gesture.Pan()` / `Gesture.Tap()` + Reanimated 共享值；弹窗统一走 `primitives/overlay.tsx`（自带 `GestureHandlerRootView`）** | 双指 1×–4×、双击放大、放大后拖动，全部正常 |

结论：**RN 自带的手势系统（PanResponder）在 Modal 里做多点捏合不可靠**。这个 App 本来
就依赖 RNGH（message-bubble 的滑动回复、ApprovalCard 的翻页、menu 都在用），大图预览也
应该用它；另外 Android 的 `Modal` 是一个独立窗口，里面的手势必须有自己的
`GestureHandlerRootView`，`Overlay` 原语就是为此封装的。

实现要点（`components/common/image-viewer.tsx`）：

- `ZoomableImage`：`scale/x/y` 用 `useSharedValue`，`Gesture.Pinch().onUpdate` 里按
  `fromScale * event.scale` 夹到 `[1, 4]`；`Gesture.Pan().maxPointers(1)` 只在放大后平移，
  位移夹在 `±(width|height × (scale − 1) / 2)`；`Gesture.Tap().numberOfTaps(2)` 双击
  1× ↔ 2.5×；`Gesture.Simultaneous(pinch, pan, doubleTap)` 一起交给 `GestureDetector`，
  样式用 `useAnimatedStyle`。
- 输入框预览（`composer.tsx`）：`Modal` 换成 `Overlay`，图片区≈整屏（宽 = 屏宽，
  高 = 屏高 − 顶栏 − 底栏），留白区域也能捏合；底部加「双指捏合或双击放大」提示。
- 消息图片（`user-message-row.tsx`）、文件预览（`session-files.tsx`）里的 `RemoteImage`
  共用同一个 `ImageViewer`。

验证：`tsc` 0、`lint` 0、测试 **437/437**。APK **0.4.13**（75,338,842 B，SHA-256
`E790933C…8435`，config versionCode **111**）；与 0.4.12 的 entry 差异只有
`assets/index.android.bundle`（5,873,332 → 5,875,761 B）。插件仍 0.3.29，分享包已同步并核验。

**附：`DSH-分享\安装说明.txt` 改成「人看前半、AI 看后半」**（2026-12-03，不发版）。
开头先说怎么读，然后一分为二：

- **第一部分 · 给人看**（按用户指定的顺序）：一、整体流程（四步）；
  二、插件放到哪个文件夹（`%USERPROFILE%\.dsh\plugins\dsh-remote`，附一行命令，
  不用校验）；三、手机装 App；四、选一种连接方式（推荐 ① 同 Wi-Fi 局域网直连、
  ② 不同网 樱花 frp；Tailscale / 自有域名 / 本机只作简要介绍）；五、让手机连上电脑
  （打开 `/pair` 扫码，附防火墙那一条）；六、App 设置页里的 WorkBuddy 看板与
  樱花 frp 每日签到；七、常见小问题。
- **第二部分 · 给 AI 看**（约 130 行）：执行约定、环境前置、校验与解压、安装（预演 /
  `--yes` / `--port`）、重载验证、防火墙理由、配对与人工步骤、线路 A/B/C 的细节与失败
  处理、验收清单、排障、卸载回滚。

推荐措辞保持 §0 的要求（同网 → 局域网直连；不同网 → 樱花 frp；Tailscale 只作备选），
并写明「只配一条也能用，配了多条 App 按 局域网 → Tailscale → 樱花 frp 自动挑」。
同步更新了根目录 `说明.txt` 里对这份 runbook 的描述，以及 §0 第 4 步里过时的行号引用。

**2026-12-03 本机配置调整（不发版）**：用户的要求是「在哪个会话，就只允许下载那个会话
项目的文件」。原来的 `allowReadPaths: ['D:\AI项目\DSH-APK']` 是**全局**的 —— 任何会话
都能读 DSH-APK，而在 DSH-APK 的会话里本来就有会话 cwd 覆盖，属于多余放宽，已从
`~/.dsh/profiles/desktop/cordis.patch.yml` 的 dsh-remote 段删掉（插件代码仍然支持该
配置项，默认空数组，以后要跨项目取文件再加回来）。**改动要重启 DSH 才生效。**

### 14.74 App 0.4.14：聊天里换模型（输入框右侧按钮）+ 空输入框提示不再滚动

模型切换本来就有：会话页 ⋯ → 切换模型 → `ModelPicker` → `POST /v1/sessions/:id/model`，
列表来自 `GET /v1/models`。问题是入口太深、界面上也看不到当前模型。用户要求改成电脑端那样
显眼：**输入框右侧、发送键左边一个按钮，点开从下往上弹列表**，右上角菜单里的入口去掉。

- `prompt-input.tsx`：新增 `onOpenModel` / `modelName` 两个 prop；在 field 和发送键之间
  渲染一个 36pt 圆按钮（新图标 `ModelIcon` = feather 的 `cpu`）。`trailingWidth` 加上
  `BUTTON + ROW_GAP`，并把间距改成按按钮数量算的 `gaps` —— 否则镜像测量宽度会把输入框
  算宽，按钮会被挤出胶囊。展开成卡片时按钮放到工具栏（`spacer` 之后、排队/发送之前）。
- `composer.tsx`：透传 `onOpenModelPicker` / `modelName`。
- `session/[id].tsx`：传 `onOpenModelPicker={() => setPickerOpen(true)}` 和
  `modelName={modelChipLabel(groups, selection)}`；⋯ 菜单删掉「切换模型」和那条分隔线。
- 数据链路没动：列表 = 宿主的 `modelCatalog`（和电脑端下拉框同一份），选择 =
  `sessionController.selectModel`（电脑端那个会话的模型跟着变，走 `model/selection`）。
- **空输入框提示**：TextInput 原来用的是原生 `placeholder`，Android 多行输入框里的 hint
  会跟着内容滚动（截图里能看到它往上跑）。改成组件自绘的绝对定位 `Text`（`styles.placeholder`
  早就定义好、只是没有渲染），并去掉原生 `placeholder`，现在它固定在输入框中间。

验证：`tsc` 0、`lint` 0、测试 **437/437**。APK **0.4.14**（75,342,938 B，SHA-256
`9B6477B0…5B6D`，config versionCode **112**）；与 0.4.13 的 entry 差异只有
`assets/index.android.bundle`（5,876,603 B）。插件仍 0.3.29，分享包已同步并核验。
（备注：这次 `expo export` 第一次跑挂了，退出码 0xC0000005；加 `--clear` 重跑正常。）

### 14.75 App 0.4.15 + 插件 0.3.30：模型窗口补齐「推理等级」和「启用智能体团队协作」

用户在模型窗口里发现比电脑端少了两个：推理等级、启用智能体团队协作。摸清宿主的两个 API
后一起补上。

**1）推理等级（只改 App）。** 宿主 `session/modelCatalog` 返回的每个模型带
`reasoning: { efforts: [{id,name,description}], defaultEffort? }`（在 asar 里核对了 zod
schema）。改动：

- `models.ts`：`ModelChoice` 增加 `reasoning`，`readChoice` 解析 `entry.reasoning`；
- `model-picker.tsx`：选中模型后在其下渲染「推理等级」单选区（`defaultEffort` 未写死时
  多一个「默认」= 不带 reasoningEffort）；再加团队开关行；
- `session/[id].tsx`：`selectModel` 不再关窗（留在窗口里继续选等级/团队），新增
  `selectReasoning`；`selectModel` 已支持透传 `reasoningEffort`。

**2）启用智能体团队协作（App + 插件）。** 桌面端走的是宿主服务
`agentTeams.setEnabled(agent, enabled)`（`@deepseek-ai/dsh-agent-team`，`/team on|off`
命令已在 0.2.1-rc.3 移除，只剩菜单）。App 之前没有入口：

- 插件 0.3.30：`bridge.teamMode` / `bridge.setTeamMode`（`ctx.get('agentTeams')`，
  用 `liveAgent(sessionId)` 解析 Agent，`TEAM_LEAD_REQUIRED` 翻译成中文错误）；
  `service` + `server` 加 `GET/POST /v1/sessions/:id/team`。
- App：`client.teamMode/setTeamMode`；`CurrentSessionState.teamEnabled`；
  `store` 读 `agentTeam.enabled` 投影 + `team/mode` 事件，新增 `loadTeamMode` /
  `setTeamMode`；开关行在 `teamEnabled !== undefined` 时才显示（旧插件/无 Team 包则隐藏）。

验证：App `tsc` 0、`lint` 0、测试 **440/440**（新增推理等级解析、team 投影 helper）；
插件 **194/194**（新增 `bridge-team` 5 例）。APK **0.4.15**（75,347,034 B，SHA-256
`753114A2…BB3BF`，versionCode **113**）；插件 **0.3.30**（155,276 B，SHA-256
`64AB2A5B…F5176`）。**推理等级装 APK 即生效；团队协作需要插件 0.3.30 + 重启 DSH。**
已把 0.3.30 覆盖进 `profiles/desktop/node_modules\dsh-remote-harness` 并把 profile 的
`file:` 依赖指到 `dist\dsh-remote-harness-0.3.30.tgz`，重启即可。分享包已同步并核验。

### 14.76 App 0.4.16 + 插件 0.3.31：供应商顺序、思考过程折叠属实、图片上限放宽

用户提了三件事，结论两改一解释。

**1）供应商顺序（改了）。** 桌面端规则见 DSH 文档：「两个入口均按提供方分组，
DeepSeek 账号排第一，DeepSeek 排第二，第三方提供方保持目录原有顺序」。实测宿主
`GET /v1/models` 顺序确实是 `deepseek-account | workbuddy | our-free-model`（连取三次
一致，来自 `llm.listProviders()` 的顺序）。手机端旧版按目录原顺序渲染，出现
WorkBuddy 与 Our Free Model 对调。修法：
- `models.ts` 新增 `sortGroups` / `groupRank`：DeepSeek 账号 → DeepSeek → 其余保持
  目录顺序（稳定排序）；配了单测。
- 打开模型窗口不再只在 `!models` 时加载，而是每次都 `loadModels()`，供应商调整后
  手机立刻跟上（旧目录只会在内存里，不会被 `models` 缓存挡住）。

**2）「那么多思考过程」（不用改，已折叠）。** 用真实会话日志跑了一遍渲染管线：
176 个 transcript item → `chatRows({showProcess:true})` 只剩 **4 个 activity 行**，
`standalone thinking rows: 0`。也就是说一个回合里所有「思考 + 工具」已经合并成一条
「思考 N 次 · 工具 N 次」的折叠条；截图里的 4 个「思考过程」是该条**展开后**的成员
（`ActivityGroup` 的 `renderMember` → `ThinkingState`），顶部的折叠条被截图裁掉了。
如果希望展开后也只显示一条合并的「思考过程」，那是另一个交互设计，等用户定。

**3）图片 4 张 / 5MB（是插件自定的，已放宽）。** DSH 自己的默认值在 asar 里是
`maxImageBytes = 50MB`、`maxImagesPerMessage = 20`、`maxMessageImageBytes = 200MB`；
4 张 / 5MB 来自我们插件 `service.mjs` 的 `MAX_IMAGES / MAX_IMAGE_BYTES`。改成
**12 张 / 20MB / 合计 64MB**，并把 `PROMPT_BODY_LIMIT` 从 12MB 提到 **96MB**（base64
约膨胀 1/3）；App 的 composer 同步（`MAX_IMAGES`、`MAX_IMAGE_BYTES`、新增合计上限，
文案改成「最多 12 张，单张 ≤ 20MB」）。prompt 校验新增 `counters.imageBytes` 与
「合计超 64MB」的 400；`prompt.test.mjs` 的用例跟着改成 13 张 / 20MB。

验证：App `tsc` 0、`lint` 0、测试 **441/441**；插件 **194/194**。APK **0.4.16**
（75,347,034 B，SHA-256 `41FD6765…9F32E`，versionCode **114**）；插件 **0.3.31**
（155,403 B，SHA-256 `0C8B7D91…D872C`）。团队端点已在运行中的插件上实测：
`GET /v1/sessions/<id>/team` → `{"available":true,"enabled":false}`。

### 14.77 App 0.4.17：展开活动块后只留一条「思考过程 · N 段」

14.76 我按「整轮已经折叠成一条」回答，用户两次补截图：先是**折叠状态**下 7 条等距的
「思考过程」（没有折叠条、中间没有工具行），再是**展开状态**下每条下面只有一条竖线、
正文是空的。逐项核对：

- `MessageList` 的 switch 没有 `thinking` 分支，顶层 thinking 行渲染 `null`，
  所以它们只能是活动块展开后的成员；
- `ActivityGroup` 展开后每个 thinking 成员就是一条 `ThinkingState`（`min-h-12 + mb-2`
  ≈ 56dp），折叠条本身在 66 个成员的块里会被滚出屏幕；
- 展开后正文为空，说明这些成员行的 `reasoning` 是空串 —— 「空白思考也占一行」。

改动（`beautiful/transcript-groups.ts` + `activity-group.tsx` + `thinking-state.tsx`）：
- 新增纯函数 `activityViews(run)`：整块只产出一条 thinking view —— 这轮所有思考段按
  `\n\n` 顺序拼接、段数进标题；工具段仍走 `ToolChips`，顺序不变；`reasoning.trim()`
  为空且不在流式的思考**不占行**。两个单测覆盖「合成一条」和「空白不占行」。
- `ActivityGroup` 渲染 `activityViews`，`ThinkingState` 新增可选 `count`，多段时标题
  显示「思考过程 · N 段」。

验证：App `tsc` 0、`lint` 0、测试 **443/443**；APK **0.4.17**（75,351,130 B，SHA-256
`ACA29A63…223D`，versionCode **115**，bundle 5,884,792 B）。插件仍 0.3.31，分享包已同步。

### 14.78 App 0.4.18：一轮回复只有一条「思考过程」（真正和电脑端一样）

14.77 我按「展开后的排版」去合并连续思考，用户第三次纠正：**电脑端一轮回复只有一条
思考过程，不管模型想了几次**；他要的是这个，折叠/展开、空正文都不是重点。

症结在数据结构上：DSH 每个模型步骤各发一条 `assistant/message`（reasoning + 可能为空
的 text），App 把它们当成独立行，于是「想 7 次 = 7 条思考过程」。电脑端是把整轮渲染成
「一条思考块 + 一条回答」。

改动（`beautiful/transcript-groups.ts`、`assistant-message.tsx`）：
- 新增纯函数 `mergeTurnReasoning(items)`：在「用户消息 / 回合分隔 / 其他非 assistant、
  非 tool 行」之间的一轮里，收集所有 assistant 步骤的 `reasoning`，按顺序 `\n\n` 拼成
  一份，落到**第一条纯思考步骤**上（这样它留在活动块里，标题的「思考 N 次」仍然准；
  整轮没有纯思考步骤时落到第一条有正文的回答上）；其余步骤的 reasoning 清空，只剩壳的
  空步骤直接不渲染。
- `chatRows` 在 `showProcess: true` 时先跑 `mergeTurnReasoning`，再分组。
- `AssistantMessage` 只在 reasoning 非空白时才画思考块（空白不再出现空标题）。
- 新单测：3 段思考 + 工具 + 带 reasoning 的回答 → 活动块里 exactly 1 条思考、正文按
  顺序拼好、回答行不再带 reasoning。真实会话日志复核：638 条事件里 2 个活动块，
  每个只有 1 条思考视图。

验证：App `tsc` 0、`lint` 0、测试 **444/444**；APK **0.4.18**（75,351,130 B，SHA-256
`7B8EF270…812A`，versionCode **116**，bundle 5,886,459 B）。插件仍 0.3.31，分享包已同步。

### 14.79 App 0.4.19：合并后的「思考过程」贴在回答正上方

0.4.18 上线后用户反馈「思考过程彻底没了，只有回答」。用真实会话日志复核（600 条事件）：

- 合并本身生效：活动块里确实只剩 1 条思考视图，23k–44k 字符；
- 但 **0.4.18 把这条思考放进了活动块**（第一段纯思考步骤上），而回答在页面底部，
  折叠条和思考块都在上方滚出屏幕，看起来就像「没有了」；
- 还有一个顺序 bug：早期版本 `mergeTurnReasoning` 先 push 工具行、flush 时才 push
  assistant，导致顺序错乱；已改成两遍扫描（先定决策、再按原顺序输出）。

0.4.19 的规则（和电脑端一致）：
- 一轮（到下一个用户消息 / 回合分隔 / 指令回执为止）里，所有步骤的 reasoning 按顺序
  `\n\n` 拼成一份，落到**最后一条有正文的步骤**上 —— 也就是最终回答，所以这条
  「思考过程」就显示在回答正上方；纯思考步骤的壳不再单独留行。
- 没有正文的轮次（还在想）仍留在活动块里，同样只有一条。
- 文件改动卡、交付卡片不再切断一轮（它们只是同一轮的产物）。
- `activityViews` 的整块合并保留，用于「只有思考、还没回答」的情况。

验证：App `tsc` 0、`lint` 0、测试 **444/444**；真实日志复核：回答行 `reasoning` 23k/44k
字符、活动块只剩工具。APK **0.4.19**（75,351,130 B，SHA-256 `CD58CE01…1431`，
versionCode **117**，bundle 5,886,796 B）。插件仍 0.3.31，分享包已同步。

### 14.80 App 0.4.20：过程区改成电脑端的样子（「已完成，用时 X」+ 步骤列表）

用户贴了电脑端整轮的样子：回答下方一条「已完成，用时 5 分 5 秒」，展开后是
「执行了命令，修改了文件，已写入文件等」＋逐条步骤：
`上下文注入 · time-context`、`思考 · After 0.4.18, …`、`运行命令 · …`、
`写入 · path +N -M`、`编辑 · path`。要求手机照这个做。

之前 14.77–14.79 一直在「怎么合并思考」上打转（合并成一条、贴在回答上方），
都不对路：电脑端根本不合并成一大块，而是**每步一行**，只是整轮包在一条可折叠的
摘要行里。

改动：
- `beautiful/activity-group.tsx` 重写：标题从「思考 N 次 · 工具 N 次」改成
  `进行中` / `已完成，用时 X 分 Y 秒`（时长由成员自身的 `time` 首尾算出，
  与电脑端显示的 5 分 5 秒对得上）；展开后按原顺序渲染每一步。
- 新增 `beautiful/thinking-step.tsx`：一行「思考 · 第一行（截断 72 字）」，点开是
  这段的全文。取代原来的「思考过程」大块。
- 工具步骤继续用 `ToolChips`（`toolLabel` + `toolTarget`，即「运行命令 · …」
  「写入 · path +N -M」这类），和电脑端一行一个调用一致。
- 删掉 14.78/14.79 的 `mergeTurnReasoning` / `activityViews`（合并思路作废），
  `chatRows` 恢复为不合并；`AssistantMessage` 仍只在 reasoning 非空白时画块。
- 单测：删掉合并相关 3 条，恢复「reasoning-only 步骤进活动块」的原预期。

验证：App `tsc` 0、`lint` 0、测试 **441/441**。真实日志：活动块 思考 10 次 / 工具 32 次 /
用时 230 秒，首行预览正常。APK **0.4.20**（75,351,130 B，SHA-256 `A89330BF…D816`，
versionCode **118**，bundle 5,887,061 B）。构建时 `expo export` 又崩了一次
（0xC0000005），重跑即成功 —— 这是第二次，和缓存有关。

### 14.81 App 0.4.21：「显示思考与工具细节」默认开启并记住选择

用户截图里整屏只有回答、没有任何过程行，问「是不是你改了什么给隐藏了」。核对后发现：
`session/[id].tsx` 里 `showProcess` 一直是 `useState(false)` —— **纯组件状态、不落盘**，
所以每次装新版（进程重启）都回到关闭，过程行（思考、工具）整段被 `chatRows` 过滤掉。
之前几轮「思考没了」也有它的份：用户那次是重新装了 APK。

改动：
- 新增 `lib/view-prefs.ts`：AsyncStorage `dshremote_view_v1` 存 `{ showProcess, showTurns }`，
  默认 `{ showProcess: true, showTurns: false }`（电脑端也是默认能看到过程摘要）。
- `session/[id].tsx`：两个开关的初值取默认值，进页面时 `loadViewPrefs()` 覆盖；
  `changeShowProcess` / `changeShowTurns` 先改状态再 `saveViewPrefs`，失败静默。
- 菜单项绑定新的 handler。

验证：App `tsc` 0、`lint` 0、测试 **441/441**。APK **0.4.21**（75,355,226 B，SHA-256
`6116365D…D1D46`，versionCode **119**，bundle 5,889,962 B）。插件仍 0.3.31，分享包已同步。

### 14.82 App 0.4.22：一轮一个过程块、文件改动并入、展开才加载、思考时自动展开

用户三点要求：① 截图里一轮出现两条「已完成，用时」，要并成一条；② 过程块默认不加载
里面的内容，展开再加载（省流量）；③ 文件改动卡片也并进过程块，同样展开才加载；
④ 另外：模型正在产出的思考要自动展开，写完自动收起（之前 `manualOpen ?? false` 永远
不自动开）。

改动：
- `groupTurnActivity`：不再让「有正文的回答行」结束一轮 —— 只有新的用户消息、回合分隔、
  指令回执才 flush；过程成员收集到「本轮第一个过程行的位置」插入（splice），块后仍按
  原顺序排临时回答。于是一轮只有一个 activity。
- 文件改动：`ActivityMember` 增加 `ChangeRow`（`kind: 'changes'`），`isActivityMember`
  收进来；`activitySummary` 跳过它、`memberLive` 视为不活跃；`ActivityGroup` 渲染成
  `WorkspaceChanges`。
- 延迟加载：`ActivityGroup` 只在 `open` 为真时挂 `Disclosure` 与成员 —— 收起状态下不建
  行、也不触发 `WorkspaceChanges` 的 `/changes` 请求。
- 自动展开：`open = manualOpen ?? (revealed || streaming)`，`ThinkingStep` 内
  `open = manualOpen ?? active`，所以生成中展开、写完收起。
- 单测：把「回答把一轮切成两块」改成「一轮一块、回答排后」；新增「文件改动在块里」。

验证：App `tsc` 0、`lint` 0、测试 **442/442**。真实日志复核：4 轮 → 4 个 activity，
每个块末尾带 `changes`。APK **0.4.22**（75,355,226 B，SHA-256 `BAFA1850…394C`，
versionCode **120**，bundle 5,890,458 B）。插件仍 0.3.31，分享包已同步。

### 14.83 App 0.4.23：思考停 1.5 秒就自动收起

0.4.22 的自动展开用「这个 assistant 行是否还在 streaming」判断收起，可有的提供方
（workbuddy 网关）是**整段正文一次性回来的**：思考阶段结束后 `item.text` 仍然是空，
`streaming` 一路为真，于是「正在思考」一直张着，直到整轮消息落地才收 —— 用户看到的就是
「等加载完才自动收起」。

改动：
- 新增 `hooks/use-quiet.ts`：`useQuiet(text, 1500)` —— 文本 1.5 s 没变化就返回 true，
  一变回来立刻 false（`useEffect` + `setTimeout`，卸载时清掉）。
- `AssistantMessage`：`live = streaming && text 为空 && !quiet`，也就是**思考安静下来
  就收起**，不用等整轮结束；正文一到同样收起。`ReasoningBlock` 内部仍是
  `open = manualOpen ?? active`，手动点过以手动为准。

验证：App `tsc` 0、`lint` 0（测试未变，442/442）。APK **0.4.23**（75,355,226 B，
SHA-256 `BCFD48CC…2D6D`，versionCode **121**，bundle 5,891,274 B）。
**分享目录这次没同步**（用户说先别同步，等确认效果）。

### 14.84 App 0.4.24：这一轮跑过工具就不再显示「正在思考」

0.4.23 的 1.5 s 静默判据对「思考—工具—思考」连着来的模型不够：思考间隔太短，
quiet 永远不会变真，块一直张着。

再加一条确定性判据（`message-list.tsx`）：`items` 最后一条是工具调用时，把 live 行的
`streaming` 置 false —— 也就是说这一轮已经开始干活，那句「正在思考」不再算数，立刻收起；
下一段思考到达时再自动展开（好在这一轮的新思考会以新的 live 内容回来）。两条判据任一
满足即收起。

验证：App `tsc` 0、`lint` 0、测试 442/442。APK **0.4.24**（75,355,226 B，SHA-256
`9C39B1CA…B742`，versionCode **122**，bundle 5,891,519 B）。分享目录仍未同步（按用户
要求先不动）。

### 14.85 App 0.4.25：生成中不输出思考；结束后一条「已完成」，展开时思考在前、懒加载

14.83/14.84 两个「静默/工具」判据都没根治：这个模型是「思考—工具—再思考」连着来，
live 行一直在往前推，用户看到的就是那块一直张着。用户给了更简单的方案：
**最开始不输出，结束后再给，展开才加载**。

改动：
- `displayStreamingRow`：不再把 reasoning 留在 live 行 —— 有正文时去掉思考，只有思考
  时返回 undefined（交给打字点）。所以生成过程中屏幕上没有「正在思考」块。
- `ActivityGroup`：`open = manualOpen ?? revealed`，不再因「正在思考」自动展开；子节点
  依旧只在 open 时挂载（不点开 = 不建行、不请求 `/changes`）。
- 展开后的顺序：`orderedMembers()` 把所有 thinking 排到最前，工具与文件改动按原顺序跟在
  后面（用户要求「思考放前面」）。
- `ThinkingStep`：`open = manualOpen ?? false`（块里的每条都先收起，点这条才看全文）。
- 测试：live 行两条断言改成「任何模式下都不带 reasoning」。

验证：App `tsc` 0、`lint` 0、测试 **442/442**。APK **0.4.25**（75,355,226 B，SHA-256
`8C7D19E4…BDDE`，versionCode **123**，bundle 5,891,549 B）。分享目录仍未同步。

### 14.86 App 0.4.26：下载对话（离线档案）

需求（用户原话整理）：对话页右上角 ⋯ 里能「下载一整个对话的内容」，只存对话本身、不含附件；
快照（此刻）与持续下载两种，都能停止和删除；电脑离线时手机仍能打开已下载的对话正常阅读；
项目卡片里能一次下载整个项目的所有对话（带进度、可取消）。图片在档案里用一行占位。

**存储**（`app/src/lib/archives.ts` + `archive-format.ts`）

- 文件：`Paths.document/archives/<sessionId>.jsonl`，一行一个事件（`JSON.stringify(event)`）。
  文件名只保留 `[A-Za-z0-9._-]`，发生替换时补 6 位 FNV 短哈希防碰撞（真实 id 不受影响）。
- 索引：AsyncStorage 单键 `dshremote_archives_v1`，扁平 map：`{sessionId: {title, projectId,
  mode, savedAt, lastSeq, bytes, events}}`；另加 5 个运行必需字段：`firstSeq` / `updatedAt` /
  `truncated` / `file` / `hostId?`。
- 写入串行（一条 Promise 队列）：SSE 事件、状态帧、回前台补齐、15 s 兜底可能同时来，
  并发 `append` 会写出交错的行。追加永远「一整批完整行 + append:true」。
- 快照先写 `.part`，再 `move(target, {overwrite:true})`，最后写索引；取消只删 `.part`。
  **不做「先删旧文件再移动」**：移动失败会把旧档案白丢（这条是踩出来的，见 archives.test.mjs
  「a failed snapshot leaves the previous archive and index untouched」）。
- 脱敏：`image`/`image_url`/`input_image` 块整块换成 `{type:'text',text:'[图片]'}`；
  `data`/`base64`/`dataUrl` 等键上的内联 base64（>1 KB、base64 字符集）兜底丢弃。
  `data.stream` **保留**：transcript 用它算每条消息用量和步骤开始时间，删了离线回放会不一样。
- 上限：单会话 8 MB、全部 200 MB（`planAppend` 算「还能放几行」，放不下的整行丢弃）；
  满了标 `truncated` 并停止持续，界面提示「档案已截断」。

**下载**（`app/src/lib/archive-sync.ts` + store）

- 快照：`/history` 从最新页开始，`beforeSeq = cursor - 1` 一路往前翻到最早；按 seq 升序写。
  进度按 seq 估算（宿主不告诉总数）：`1 - oldest/newest`，封顶 95%，写盘阶段显示「正在保存…」。
- 持续：先跑一次快照，成功后把索引 `mode` 改 `follow`。之后三条来源：
  ① 本机正在订阅这条会话时的 `session.event`（零成本）；
  ② 全局 `session.status` 的 `running=false` 帧 → 延迟 1.2 s 补一次 `/history` 增量；
  ③ 15 s 轮转兜底 + 回到前台 `resume()` 里的全量补齐 + 打开会话时补一次。
  **为什么不能只靠 SSE**：插件的 `session.event` 只发给订阅了这个会话的设备
  （`plugin/src/net/service.mjs` `#onFollowFrame` → `#sendFrame(record, …)`），全局广播的只有
  `session.added/removed/status` 和审批/问答。归档不会为了它去 `POST /open`。
- 增量：协议没有 `afterSeq`，所以从最新页往回翻到「最早 seq ≤ lastSeq + 1」为止；
  翻满 20 页还没接上就 `gap:true`，提示「档案可能缺少一段，建议重新下载快照」。

**离线回放**（`app/src/lib/use-archive.ts` + `session/[id].tsx`）

- 判定：`connection.status !== 'connected'` 且（`status === 'error'` 或本次启动来自离线缓存），
  并且内存里没有这条会话的实时内容。**「读到一半电脑关机」继续显示内存里的事件**（比档案新），
  只多一条断线横幅；离开再进来才走档案。
- 渲染：`buildTranscript(档案事件)` → 同一个 `MessageList`，所以滚动、折叠、过程行、
  「节点」抽屉在离线下都照常工作。
- 顶部 `ArchiveBanner`：「离线档案 · 保存于 2026-12-04 20:30」+「重试连接」；第二行给
  条数 / 模式 / 已截断 / 只读。输入框禁用并提示「电脑未连接（离线档案，只读）」；
  没下载过则空态「这个对话没有离线档案」。
- 备注：`formatDateTime()` 加在 `lib/format.ts`。

**菜单与列表**（`session/[id].tsx`、`sessions.tsx`）

- 会话页 ⋯：`离线档案 · 保存于 … · N 条`（MenuLabel）/ 下载对话（快照）（已有档案先弹覆盖确认）/
  持续下载 ⇄ 停止持续下载 / 删除已下载。
- 项目卡 ⋯：下载整个项目的对话（x/y 进度 + 取消）/ 删除这个项目的离线档案 / 在此项目新建对话。
  项目归属直接用列表已经按 workspaceId 分好的 `item.sessions`，不再按路径猜。
- 会话行：已下载的加「已下载」小角标（断网时一眼看出哪条能点开）。

**关于「后台也追加」**：这是纯 JS 构建（不加原生依赖、不跑 prebuild），没有前台服务，
App 不可见后系统会挂起 JS，物理上做不到真正的后台写盘。所以持续模式是
「回到 App 1–2 秒内补齐 + 前台 15 s 轮转 + 回合结束即补」；验收口径「重开 App 能看见新回复」成立。
用户 2026-12-04 确认接受这个方案。

**测试**：新增 3 个文件共 48 条 —— `archive-format.test.ts`（21：脱敏无 base64、JSONL 容错、
seq 去重、8 MB/200 MB 截断、文件名与索引校验）、`archive-sync.test.ts`（13：快照分页顺序与
`beforeSeq` 语义、字节上限保留最新、取消、增量缺口）、`archives.test.mjs`（14：文件+索引读写、
并发追加去重、删除干净、写失败回退）。另给 `load-source.mjs` 加了 `stubExpoFileSystem()`：
store 现在经 `lib/archives` 引用 expo-file-system，Node 下加载不了真的包（原来三个 store
测试只 stub 了 AsyncStorage/client/config）。

验证：App 测试 **490/490**、`tsc` 0、`lint` 0。APK **0.4.26**（75,428,954 B，SHA-256
`EE766D14…8849B2`，versionCode **124**，bundle 5,963,587 B）。插件仍 **0.3.31**（本功能只用
现有 `/history`，协议未变）。分享目录本版未同步（按用户要求）。

### 14.87 App 0.4.27：进度浮层改成壁纸板；持续下载在会话消失时自动停止

用户反馈两件事：①「下载对话」的进度条弹窗**后面会透出对话文字**，希望像其它二级窗口
一样只显示背景；② 手机和电脑都重启之后，「持续下载」还会不会继续。

**① 背景**：`ArchiveProgressOverlay` / `ArchiveProjectProgress` 原来用 `bg-surface`
（半透明色），后面的正文会透上来。改成 `WallpaperPlate`（和「保存文件」卡片、提示条
同一块板子）：它按自身窗口位置重画**同一张壁纸**，等于在页面上开一个窗；没开壁纸/没设
壁纸时退回实色 `surfaceColorFor(100)`。这条是仓库既有的约定（`wallpaper-plate.tsx`
开头的注释），不是新发明。会话页顶部那条 `ArchiveBanner` 仍是页面内的普通卡，不动。

**② 重启后还在吗**：在。`mode:'follow'` 只存在手机 AsyncStorage 的索引里，事件存在
`Paths.document/archives/*.jsonl`，两者都不随 App/电脑重启改变；代码里没有任何地方
在启动时改 `mode`（`writeArchiveSnapshot` 还特意保留 follow，不降级）。重开 App 的链路：
`restore()` 先把索引读进内存 → 连上宿主时 `attachClient` 的**首次 `open`** 会对所有
follow 档案跑一次 `archiveCatchUp()`（14.86 里没有这一条，这次补上，否则要等 15 s 轮转）
→ 之后 `resume()`（回前台）、`session.status` 的 running=false、15 s 兜底继续兜。
所以重启后最多「回到 App 的 1–2 秒内」档案就是最新的。

真正会停止的只有四种情况：用户点「停止持续下载」/「删除已下载」、档案触及 8 MB 或
200 MB 上限、换了电脑（session id 对不上）、以及**电脑上那个会话已经不存在**。
最后一种以前会每 15 s 空问一次 `/history`（404 被静默吞掉）；这次加了处理：
`catchUpArchive` 收到 `session-not-found` 就把 `mode` 改回 `snapshot`，并提示
「电脑上这个对话已不存在，已停止持续下载」，已下载的档案留着当离线副本。

验证：App 测试 **490/490**、`tsc` 0、`lint` 0。APK **0.4.27**（75,428,954 B，SHA-256
`312C5C9E…A95F7A`，versionCode **125**，bundle 5,964,872 B）。插件仍 **0.3.31**。
分享目录仍未同步（按用户要求）。

### 14.88 App 0.4.28：断网时红条反复弹、已下载的对话点进去是空的

用户实测（0.4.27，电脑故意不连）报了两件事，截图里同时出现「正在连接…」的横幅和
「无法连接 Host，请检查局域网或 Tailscale 连接（网络请求失败）」的红条。

**① 红条反复出现 / 关不掉**。三个来源叠在一起：

- `refreshSessions()` 的失败被写进 `sessionsError`，而它**只有下一次成功刷新才会被清掉**；
  断网期间每次自动重试都会再写一遍。
- 列表页的 `ErrorBanner` 同时渲染了 `connection.error` 之外的 `sessionsError`，
  而它的 `onDismiss` 只清 `createError`（本地 state），所以点「关」没有反应。
- 聊天页的 `ErrorToast` 用的是 `sessionError ?? connection.error`：断网时每次自动重试
  失败都会重设 `connection.error`，toast 7 秒自动消失后又被弹回来 —— 这就是「反复弹出」。

修法：`setConnectionError()` 顺手清掉 `sessionsError`（连接都没了，列表错误没有意义）；
列表页的红条只在 `connected` 时渲染，两个按钮都走 `actions.clearError()`；
聊天页的 toast 在断网时不再显示连接错误（顶部横幅已经说明了）。

**② 断网点开已下载的对话是空的**。根因在 `session/[id].tsx` 的回放开关：

```ts
const offline = !connected && (connection.status === "error" || offlineSince !== undefined);
```
断网重试循环里状态是 `connecting`（正在试）和 `error`（试完失败）交替的，截图那一刻正好是
`connecting`，而 `offlineSince` 在「本次运行曾经连上过」之后是 `undefined`（成功刷新会清掉它），
于是 `offline = false` → 既不走回放（没读档案），也不开实时会话（没连上）→ 屏幕上是空聊天页。

修法：判据改成「**只要没连上就先读档案**」，不再依赖瞬时状态：

```ts
const archiveMode = !connected && !isDraft && !liveLoaded;   // liveLoaded = 内存里已有这条会话的事件
```
还没确定连不上（`connecting`）而档案也没读到时显示骨架屏，不下「没有离线档案」的结论；
只有 `error / idle / 离线缓存启动` 才说「这个对话没有离线档案」。这样：
档案存在 → 立刻显示（哪怕正在重连）；连上 → 自动换回实时；
确实没下载过 → 明确提示，而不是一个空聊天页。

顺带补了一条测试（`archives.test.mjs`）：把一份真实形状的对话（提问 → 思考+工具调用 →
工具结果 → 回答）写进档案再读回来，直接喂 `buildTranscript()`，断言 user / assistant /
tool 三类行都在、正文一致 —— 以后再动脱敏或落盘，也不会出现「档案有数据但渲染成空」。

验证：App 测试 **491/491**、`tsc` 0、`lint` 0。APK **0.4.28**（75,428,954 B，SHA-256
`E887EF29…56F84C`，versionCode **126**，bundle 5,964,966 B）。插件仍 **0.3.31**。
分享目录仍未同步（按用户要求）。

### 14.89 App 0.4.29：快照只补新的；「已下载」分两态带大小；项目级持续下载；设置里的档案统计

用户一口气提了六件事，逐条落：

**① 再点「下载快照」是不是覆盖？能不能只存新的。**
以前是整段重下。现在 `runArchiveSync()`：索引里已有档案（且没被截断）→
`incrementArchive()` 只拉 `seq > lastSeq`（`maxPages: 60` 给足离线几天的预算）；
翻页预算内接不上（`gap`）才退回整段重下，并提示「档案缺了一段，正在重新下载完整对话」。
菜单里已有档案时第一项自动变成「下载新内容」，另加「重新下载完整对话」——
后者是**唯一**的覆盖入口，带确认。项目级同样走这条路。

**② 快照后有新内容仍写「已下载」会误导。**
新增 `ArchiveEntry.hostUpdatedAt` = 档案里最新事件的 `time`（**宿主时钟**）。
角标用 `isArchiveStale(entry, row.updatedAt)` 比较，2 秒容差，两边都是宿主时间，
所以手机时钟快慢无所谓。命中时角标变成黄色「有新内容 · 1.2 MB」，追上后回到
「已下载 · 1.2 MB」。持续模式没追上时同样显示「有新内容」。
配套一个防死循环的细节：补齐时如果一条都没下到（宿主把会话行 `updatedAt` 标得比
最后一条事件稍晚），`confirmArchiveFresh()` 把水位线推到会话行的 `updatedAt` ——
否则角标会永远显示有新内容，点「下载新内容」又永远下不到东西。

**③ 项目级持续下载。** `archiveDownloadProject(rows, label, 'follow')`：逐个补齐后把
每个档案 `mode` 改成 `follow`；菜单加「持续下载整个项目」。

**④ 写上下载大小。** 会话行角标 `已下载 · 1.2 MB`；项目卡片统计行
`3 个对话 · 已下载 3.4 MB`；项目菜单标签 `离线档案 · 3/5 个对话 · 3.4 MB`。

**⑤ 设置里的下载统计。** `components/chat/archive-settings.tsx` 挂在原有「下载」卡片里：
`N 个对话 · X MB / 上限 200 MB`、保存位置、`导出全部`、`清空全部`、截断计数。
导出走 `exportArchives(directory)`：把原始 `.jsonl` 一个个复制到用户选的文件夹
（SAF `createFile` + `write`，和下载文件同一条路径）。清空走 `deleteAllArchives()`。

**⑥ 保存位置能不能自己设置。** 结论：**不提供更改**，理由写进了设置页文案 ——
离线档案要「断网立刻读」+「持续追加」，只有 App 私有目录（`Paths.document/archives/`）
能同时保证；自选文件夹是 SAF 的 `content://` 树，追加写与随机读在部分机型上不可靠，
写坏就是「下载了却打不开」。所以如实显示位置，并给「导出全部」当备份。
（默认路径：`/data/user/0/dev.dsh.remote/files/archives/`，卸载 App 即删。）

测试：`archive-format.test.ts` 25 条（+4：staleness / 角标文案 / `time` 提取 /
`hostUpdatedAt` 与 `uri` 的索引归一化）、`archives.test.mjs` 19 条（+4：快照写
`hostUpdatedAt`、追加推进水位线、导出到自选文件夹、清空全部）。App 测试 **499/499**、
`tsc` 0、`lint` 0。

验证：APK **0.4.29**（75,449,434 B，SHA-256 `16DF19A6…F254E0`，versionCode **127**，
bundle 5,984,776 B）。插件仍 **0.3.31**。分享目录仍未同步（按用户要求）。

### 14.90 App 0.4.30：下载线路写具体名称；「有新内容」改用实时 seq 判定；搬家后自动认新局域网地址

**① 「远程」这两个字。** 下载卡片上的标签来自 `resolveDownloadRoute()`，原来只有
`'lan' | 'remote'` 两种，且**只有探测到备用地址时才显示**。改成直接写用户能对上的
连接方式：`'lan' | 'tailscale' | 'public'` → 「局域网 / Tailscale / 公网」，并且只要
是宿主文件的下载就一定标出来（没得选也照样说走的是哪条）。分类函数
`classifyRoute()` 是纯函数，和 `origin-race` 的 `classifyOrigin` 同一套网段规则
（10/8、172.16/12、192.168/16、169.254、fc00::/7、.local → 局域网；100.64/10、*.ts.net
→ Tailscale；其余 → 公网）。测试里锁了这 13 个地址，另加了「172.32 不算内网」这种边界。

**② 「有新内容」为什么没出现。** 两个独立原因，都修了：

- 0.4.29 之前下载的档案没有 `hostUpdatedAt` 字段（那是 0.4.29 才加的），
  `isArchiveStale()` 只能返回 false → 永远「已下载」。新增
  `backfillArchiveHostTimes()`：启动时读一次这些档案的最后事件时间补进索引
  （文件里每行都带宿主 `time`，不用联网），只补缺字段的条目、只跑一次。
- 更关键的是**实时性**：正开着这条会话时来了新消息，`sessions` 里的 `updatedAt`
  要等下一次列表刷新才变，时间戳判据在那段时间是瞎的。新增 `archiveBehind`：
  SSE 的 `session.event` 带 seq，`seq > entry.lastSeq` 就立刻把这条会话标成
  「有新内容」（只存 true，一条会话最多重渲染一次）；补齐成功后清掉。
  判据合并成 `behind || isArchiveStale(...)`，会话列表角标、项目统计、聊天菜单
  三处都用同一个。
  注意：持续模式下新内容会被自动追上，所以仍显示「已下载」——这是正确的，
  不是 bug。

**③ 搬家之后的局域网地址。** 插件在**启动时**读一次网卡（`const interfaces = settings.interfaces`），
所以换网络/搬家后要重启 DSH（或重载插件）才会重新上报；手机侧原来只有冷启动的
`restore()` 会把 `host.lanUrls` 并进 `origins`，`resume()`（回前台）和设置里的
「刷新主机」都不会 —— 搬家后就一直停在旧地址上。新增 `learnHostOrigins(host)`：
`resume()` 与 `refreshHost()` 成功后都把宿主自报的 `tailscaleUrl / publicUrl / lanUrls`
并进 `origins`（同时写回本地 meta），所以只要手机能从任意一条路连上并读一次 host，
新局域网地址就自动学到，**不需要重新配对**。

测试：`download-route.test.ts` 11 条（+1：`classifyRoute` 覆盖局域网/Tailscale/公网；
另外 4 处旧断言从 `'remote'` 改成具体类型）。App 测试 **500/500**、`tsc` 0、`lint` 0。

验证：APK **0.4.30**（75,457,626 B，SHA-256 `D1DB4134…86A92`，versionCode **128**，
bundle 5,991,152 B）。插件仍 **0.3.31**。分享目录仍未同步（按用户要求）。

### 14.91 App 0.4.31：设置 → 连接 里的「地址探测」

用户搬完家后 App 一直走樱花 frp，问他为什么。查下来是**电脑侧的防火墙规则还绑在旧网段**
（详见 14.90 的结尾与这条下面的「实测记录」）：`DSH Remote 8790 (LAN)` 的 RemoteIP 是
`192.168.10.0/24`（旧家），新家是 `192.168.20.0/24`，而以太网被 Windows 归为「公用网络」，
默认入站全拦 —— 手机探测局域网必然超时，App 只能退回公网。插件上报的地址其实是对的
（配对页里能看到 `http://192.168.20.4:8790`），frp 从 `127.0.0.1` 进来所以一直通。

App 这边做的是「让这类问题一眼可见」：

- `lib/link-probe.ts`（纯函数 + 注入 fetch）：`probeAddress()` 打一次 `/v1/health`，
  1.5 秒预算（AbortController），返回 `{ok, ms, kind, error:'timeout'|'network'}`；
  `probeAddresses()` 并行、按去重后的尾斜杠归一去重；`probeResultLabel()` 给
  「✓ 38 ms / ✗ 超时（1.5 秒）/ ✗ 连不上」。
- `components/common/address-probe.tsx`：挂在设置 → 连接 那张卡片里（`linkRows` 下面），
  每个已知地址一行，按 局域网 → Tailscale → 公网 排序，正在用的标「使用中」；
  局域网不通且别的地址通时，直接给最常见的三个原因（防火墙、AP 隔离、连错 Wi-Fi）。
  进页面自动测一次（放 `setTimeout(0)` 里跑，避免 effect 内同步 setState 的那条 lint 规则），
  另有「重新探测」。
- 地址来源：`connection.baseUrl / altBaseUrl / origins`（包含 0.4.30 学到的 `lanUrls`），
  用 `useMemo` 合成一个稳定数组，避免每次渲染重新探测。

测试：`link-probe.test.ts` 7 条（通 / 4xx-5xx / 抛错 / 超时 / 去重与并行 / 文案 /
地址显示）。App 测试 **507/507**、`tsc` 0、`lint` 0。

验证：APK **0.4.31**（75,465,818 B，SHA-256 `F59BD3EE…E46A32`，versionCode **129**，
bundle 5,999,692 B）。插件仍 **0.3.31**。分享目录仍未同步（按用户要求）。

**实测记录（2026-12-04，用户搬家后）**
- 电脑：以太网 `192.168.20.4`，`0.0.0.0:8790` 监听；插件配对页列出
  `http://192.168.20.4:8790` ✓。
- 防火墙：只有一条入站规则 `DSH Remote 8790 (LAN)`，TCP 8790、Allow、三个配置文件都启用，
  但 **RemoteIP = 192.168.10.0/24**（旧网段）→ 新网段的包被默认策略丢弃。
- 修法（管理员）：`Set-NetFirewallRule -DisplayName "DSH Remote 8790 (LAN)" -RemoteAddress 192.168.20.0/24`
  —— `Set-` 是**替换**远程地址列表，旧网段随之消失；想两个网段都留要显式传数组。
  更省心的等价写法是 `-RemoteAddress LocalSubnet`：只允许「和电脑同一子网」的设备，
  搬家自动适配，也不放进公网。
- 验收：手机浏览器打开 `http://192.168.20.4:8790/v1/health` 应返回 JSON；随后 App 的
  「地址探测」里局域网应为「✓ 几十 ms」，「线路」变回「局域网直连」。

### 14.92 App 0.4.32：地址不再越攒越多；探测改简单；自定义线路顺序

用户装完 0.4.31 后给了三张截图式反馈：① 为什么有两个局域网地址（旧的 192.168.10.40
和已被换掉的 Cloudflare 临时域名）；② 探测那一块太啰嗦（「实测延迟」单独一行、
一大段原因说明）；③ 想要「自定义线路顺序 / 只用某条 / 只对这次或永久 / 恢复默认」。

**① 旧地址清理。** 根因是 `mergeOrigins()` 只增不减：每次学到的地址都留着，
换几次网络之后清单里就攒着历史。现在 `learnHostOrigins(host, confirmed)` 的规则是
**「正在用的 + 刚探测通的（confirmed）+ 宿主当前自报的」** 三者取并集，其余丢弃：

- `restore()`：`all = [opened.baseUrl, ...choice.attempts.ok, host.tailscaleUrl,
  host.publicUrl, ...host.lanUrls]`；配对那一步额外保留 `target` / `altBaseUrl`
  （刚验证过的那两条），否则「较慢的那条当备用」这条既有行为会退化。
- `resume()`：把这次竞速里通的地址作为 confirmed 传进去。
- `refreshHost()`（设置里的「刷新」）：不带 confirmed，纯粹以宿主自报为准 —— 旧地址在这一步消失。
- `switchOrigin()`：保留 `opened.baseUrl + previous.baseUrl`（切换前正在用的那条刚证明能通）。

**② 探测变简单。** `linkRows()` 删掉「实测延迟」一行（延迟改由每条地址承担），
`AddressProbe` 的每行改成 `局域网 192.168.20.4:8790（49 ms）`，不通就整行
`text-destructive` 并写 `（超时）` / `（连不上）`；删掉「探测于…」和那段原因说明。

**③ 自定义线路顺序（新功能）。**

- `lib/line-prefs.ts`：`LinePrefs { order: LineKind[] }`（`lan | tailscale | public`），
  `normalizeLinePrefs()` 容错、`raceByPrefs()` 按顺序**逐条线路串行**探测、
  不在 order 里的线路完全不探测（= 只用某条）。为什么不并行：底层 `raceOrigins`
  会在「最好的一类」应答后提前收工，表达不了任意顺序。串行的代价最多 2.4 秒，
  而这个场景本来就要等超时。
- 存储：`dshremote_lines_v1`；`saveLinePrefs()` 永久、`clearLinePrefs()` 复原。
  「只对这次有效」= 只写内存并把永久设置清掉（否则下次启动会把旧的捡回来）。
- store：`linePrefs` / `linePrefsSaved` 两个状态 + `setLinePrefs(prefs, save)` /
  `resetLinePrefs()`；`chooseOrigin()` 在默认顺序时仍走原来的并行竞速，改过顺序才走
  `raceByPrefs`；`fallbackOrigin()`（备用地址）也按用户顺序挑；`resume()` /
  `reconsiderOrigin()` 里的「只切到更好的类别」判断在自定义顺序下改为「以用户排序为准」，
  否则把公网排第一时永远切不过去。改完立即 `resume()` 一次，让当前连接按新顺序重选。
- UI：`components/common/line-prefs-sheet.tsx`（勾选 + ↑↓ + 两个保存按钮 + 恢复默认）；
  设置 → 连接 的 footer 变成 `<当前顺序> [自定义]`，并把「仅本次 / 已保存」标出来。

测试：`line-prefs.test.mjs` 9 条（归一化/标签/默认顺序/自定义顺序/只用某条/前一条不通
落到下一条/全不通/去重/持久化与坏数据）。`link-rows.test.ts` 跟着删掉延迟行断言。
App 测试 **516/516**、`tsc` 0、`lint` 0。

验证：APK **0.4.32**（75,482,202 B，SHA-256 `9138B9B2…DC938F`，versionCode **130**，
bundle 6,017,610 B）。插件仍 **0.3.31**。分享目录仍未同步（按用户要求）。

### 14.93 App 0.4.33：地址只留「永久且可用」的；探测列表按速度排

14.92 的清理规则被用户纠正了：他要的不是「只留宿主上报的三类」，而是**永久性且可用的留下，
临时或已失效的清掉**。按截图里的四条地址逐条对：

| 地址 | 用户的意思 | 现在 |
|---|---|---|
| `192.168.10.40`（旧家的局域网） | 搬家后作废了，删 | 丢弃（不在宿主上报的 lanUrls 里） |
| `*.trycloudflare.com`（临时测试隧道） | 临时的、已用不了，删 | 丢弃（临时域名且宿主不再上报） |
| `100.100.163.121`（Tailscale） | 没开软件而已，**留作备选** | 保留（设备级地址） |
| `dev.u00000.nyat.app`（樱花 frp） | 永久在用 | 保留（宿主上报） |

实现：`origin-race.ts` 新增两个纯函数 ——

- `isEphemeralOrigin(url)`：识别一次性隧道域名（`*.trycloudflare.com`、`*.ngrok-free.app`、
  `*.ngrok.io`、`*.ngrok.app`、`*.lhr.life`、`*.localhost.run`）。
- `pruneOrigins({ baseUrl, advertised, confirmed, previous })`：
  保留「正在用的 + 宿主上报的 + 刚验证通的 + 旧 **Tailscale** 地址」，其余丢弃。
  Tailscale 之所以单独放行：它绑的是设备身份，电脑暂时没开 Tailscale 也是有效备选
  （用户明确要求留）。临时隧道域名即使曾经 confirmed，只要宿主不再上报也会在下一次
  刷新时消失 —— 只有「宿主此刻正在用它」才保留。

替换掉 14.92 里四处「uniqueOrigins([...])」的直接拼装：`restore()` / 配对 /
`switchOrigin()` / `learnHostOrigins()`（resume、刷新主机都走它）。

**排序**：`link-probe.ts` 新增 `sortProbeResults()`，规则照用户原话「速度快的在前面、
同一类放一起」：

1. 先按**每类里最快的那个**给类别排位（局域网 49 ms 排在公网 289 ms 前面）；
2. 同类聚在一起；
3. 组内按速度升序，连不上的排在本组最后（如果整类都不通，按类别名稳定排序，
   `Infinity - Infinity = NaN` 那个坑单独处理了）。

测试：`origin-race.test.ts` +5（临时域名识别 / 四条地址的完整剪枝 / Tailscale 不在上报里
也保留 / 宿主在用临时隧道时保留 / 刚确认的地址保留）；`link-probe.test.ts` +4
（按类别最快排 / 更快的类别整体靠前 / 组内按速度 / 全不通时稳定排序）。
App 测试 **525/525**、`tsc` 0、`lint` 0。

验证：APK **0.4.33**（75,486,298 B，SHA-256 `481EF2F2…6CCB64`，versionCode **131**，
bundle 6,020,102 B）。插件仍 **0.3.31**。分享目录仍未同步（按用户要求）。

### 14.94 App 0.4.34：探测并回地址行；恢复「顺序 + 自定义」一行；项目级停止/重下；菜单不再误触

用户一次提了五件事：

**① 探测结果别单占一块。** 删掉 `AddressProbe` 组件（连同「地址探测」标题、重新探测按钮、
「探测于…」），改成 `components/common/link-address-list.tsx`：仍用 `linkRows()` 生成行，
地址行的最右多一列固定宽（76pt）放 `（91 ms）` / 红色的 `（超时）`，整行按速度排序
（沿用 14.93 的分组规则），非地址行（对端设备 / 直连端点 / 中继）保持原顺序。
重新探测挂在设置页顶部的「刷新」上（`probeToken` +1），进页面也会自动测一次。

**②「按顺序自动选：…」那一行不见了。** 原因：`AppButton` 内部固定带 `w-full`，放进
`flex-row` 会把前面 `flex-1` 的文字挤成 0 宽。改用 `Button`（自然宽度）并把外层
`w-full flex-row justify-between`，文字回到左边、「自定义」落到最右。

**③ 二级窗口背景。** 新增的「线路顺序」弹层当初用了 `bg-background`（实色白），改成
`WallpaperPlate`（和输入框、菜单、模型选择一样：铺壁纸、挡住后面的字）。
顺手把这个约定写进 **`app/AGENTS.md`（UI rules 第一条）** 和
**`docs/app-architecture.md` 的「界面约定」**，以后不用再提醒；同时把「文案要写具体
连接方式」也写进去了。

**④ 项目级「持续下载」之后没有停止 / 重新下载。** 项目菜单补齐：
- 「停止持续下载」→ 新 action `archiveStopFollowMany(ids)`：把该项目里 `mode==='follow'`
  的档案逐条转回 `snapshot`，弹窗报改了几条；
- 「重新下载整个项目」→ `archiveDownloadProject(rows, label, mode, { full: true })`，
  带覆盖确认（整段重下）。
两项都按 `item.sessions` 里当前的档案状态决定是否可点。

**⑤ 菜单长按后滑动会误触发。** 菜单原本是「点一下」**或**「按住滑到某项再松手」两种选法
（`Gesture.Exclusive(Pan(minDistance 4), Tap)`），手机上长按着滑动是瞄准/滚动的自然动作，
一松手就选中了。改成只认 `Gesture.Tap`（自带位移阈值，手指移动超过阈值就判失败），
所有菜单一起修好。

测试：纯逻辑部分沿用现有 525 条（`link-address-list` / 菜单手势是 UI，无法在 node 里跑）；
`tsc` 0、`lint` 0、测试 **525/525**。

验证：APK **0.4.34**（75,486,298 B，SHA-256 `0E105A84…AA2CA5`，versionCode **132**，
bundle 6,022,280 B）。插件仍 **0.3.31**。分享目录仍未同步（按用户要求）。

### 14.95 App 0.4.35：项目菜单与对话一致；地址行加宽；按钮只认「点一下」

**① 项目级「持续下载」要能原地变成「停止持续下载」。** 14.94 里我做成了并列两条，
用户要求照对话里的写法：同一个位置、两态切换。现在项目菜单按 `followingCount > 0`
渲染「停止持续下载」，否则渲染「持续下载整个项目」，顺序也与对话一致：
下载 → 重新下载 → 持续/停止 → 删除。`stopProjectFollow()` 依旧走
`archiveStopFollowMany()`，只是入口合并成一个位置。

**② 地址行显示不全。** 三个原因：标签太长（「局域网地址（当前）」）、地址字号偏大、
右侧括号列 76pt 太宽。改成：

- 标签改为短名（`shortLabel()`：去掉「地址」二字）→「局域网（当前）/ 公网 / Tailscale」，
  固定 `w-[84px]`；
- 地址 `flex-1 text-right text-[12px]`，字号小一档，一行能显示更长的域名；
- 括号列收窄到 `w-[58px] text-[11px]`，右对齐贴边；
- 行间距 `gap-2`。

**③ 「按钮只认点一下」。** 排查了整个 App：所有按钮 / 菜单项本来就是 Pressable（点一下
才触发，且没有一处要求长按）。唯一「按住滑动再松手」的交互是菜单的
`Gesture.Exclusive(Pan(minDistance 4), Tap)`，14.94 已经改成只认 Tap。
剩下的长按都是**刻意的功能**、作用在行/气泡而不是按钮上，因此保留：长按会话归档、
长按消息出操作、长按「已下载」卡片重下、外观页长按删除自定义图片。相关手势
（`approval-card` 的滑动、`message-bubble` 的滑动、`image-viewer` 的缩放手势）都是
「滑动本身即操作」，不是按钮误触。

验证：`tsc` 0、`lint` 0、测试 **525/525**（本轮只改 UI 布局与菜单结构）。
APK **0.4.35**（75,486,298 B，SHA-256 `6F4D6B88…24C1473`，versionCode **133**，
bundle 6,022,573 B）。插件仍 **0.3.31**。分享目录仍未同步（按用户要求）。

### 14.96 App 0.4.36：地址列表固定顺序（方案 A）、探测中提示并到「线路」行、宽度调整

上一轮用户提了四条，说「明天再弄」；这条一次做完。方案 A 是当时列给他选的三案里的
推荐案（类别固定、组内按速度、整组不通的沉底），他回「继续」即按 A 落地。

**① 显示顺序固定（`sortProbeResults(results, kinds?)`）。**

- 类别顺序固定：`['lan', 'overlay', 'public', 'loopback']`；设置里的「线路顺序」
  自定义过就用他的（`linePrefs.order.map(originKindForLine)` 传进来）；
- 同类聚在一起，组内按上次测速从快到慢；
- **整组都不通的类别沉到最后一组**（不与通着的类别抢位置），互相之间仍按类别顺序；
- 组内不通的按地址排序，保证稳定。

对比 0.4.33 的「哪类最快哪类整组置顶」：那样网络稍一变三行就整体翻动，看着乱。
测试也按新规则改写了（`a category with nothing reachable sinks below every working one`
复现用户当时的网络：局域网通 / 公网通 / Tailscale 没开 → 局域网、公网、Tailscale）。

**②「正在探测…」不再单独占一行。** 探测中状态从"结果为空时渲染一行"改成
「线路」那行的最右一列写「探测中…」，测完自动消失。顺带把 `busy` 从
`useState` 里的同步 `setState` 改成**由签名推导**（`settled !== key`），
避开 `react-hooks/set-state-in-effect` 那条规则。

**③ 名字与地址的宽度。**

- 名字列 84 → 92pt、「局域网地址（当前）」经 `shortLabel()` 变成「局域网（当前）」，
  12px 下 7 个全角字符正好放得下；
- 地址字号 13 → 12px、占满剩余宽度 → `dev.u00000.nyat.app:29191`（26 字符）能整行显示；
- 括号列 76 → 52pt、字号 11px、行内 `gap` 收窄到 1.5，地址结尾到「（77 ms）」
  之间只剩 6pt。

测试：`link-probe.test.ts` 13 条（方案 A 的类别固定 / 整组沉底 / 组内失败位置 /
自定义类别顺序）。App 测试 **527/527**、`tsc` 0、`lint` 0。

验证：APK **0.4.36**（75,486,298 B，SHA-256 `45051ABE…2B4756`，versionCode **134**，
bundle 6,022,735 B）。插件仍 **0.3.31**。分享目录仍未同步（按用户要求）。

### 14.97 App 0.4.37：线路名写具体（樱花 frp）、默认顺序把公网提到 Tailscale 前、未知线路兜底

用户 2026-12-05：「公网不要，直接写具体的连接方式，比如说我现在的公网是樱花frp」；
「你的连接顺序是按速度排的吗，应该是樱花frp速度比tailscale快吧」；
「我们目前只有三种连接方式，但是要把其他的都考虑进去，不能其他方式出现的时候有问题」。

**① 具体名字（`lib/link-label.ts` 新增）。** 分类（lan / overlay / public）只负责选路，
显示名单独一套：

| 域名特征 | 显示 |
|---|---|
| `*.nyat.app`、`*.natfrp.com/.net/.cn`、`*.freefrp.net` | 樱花 frp |
| `*.trycloudflare.com` | Cloudflare 隧道 |
| `*.ngrok-free.app`、`*.ngrok.io`、`*.ngrok.app` | ngrok |
| `*.cpolar.top/.cn/.io` | cpolar |
| `*.lhr.life`、`*.localhost.run` | localhost.run |
| `*.natapp.cc/.cn/.io` | natapp |
| 其它 | 公网（**不猜**） |

`publicLineName(url)` / `originLineName(kind, url)` 是纯函数，node 直接测。接入处：
`link.ts` 的 `routeSummary`（线路行）与 `originKindLabel`（每个地址行）、
`line-prefs` 的 `lineKindLabel/linePrefsLabel`（设置底部与「线路顺序」弹层）、
`download-route` 的 `label`（下载卡片上的线路标签）。

顺带把地址行的「地址」二字去掉了（「局域网（当前）」而不是「局域网地址（当前）」），
给地址让出宽度 —— 和 14.96 的宽度调整配套。

**② 默认连接顺序：局域网 → 公网 → Tailscale。** 原来的 `lan → tailscale → public`
在外网时有个实际代价：Tailscale 没开的话，先白等 1.2 秒探测，再落到公网。
公网入口（樱花 frp / 隧道）有固定域名、手机随时能连，所以排到第二位。
想反过来仍可在「自定义」里把 Tailscale 拖到前面。**选路从来不是按测速排序**：
它按类别顺序逐条线路探测，同一类别内才按速度（这也是 14.92 `raceByPrefs` 的语义）。

**③ 其它连接方式的兜底。** 未知域名只会得到「公网」；大小写、尾斜杠、端口、
IPv6（`[fd00::1]`）、`*.ts.net`、`100.64/10`、`.local`、裸主机名都覆盖到了；
`nyat.app.example.com` 这种"看起来像"的域名不会被误判成樱花 frp（正则锚在结尾）。

测试：新增 `link-label.test.ts` 6 条（樱花 frp 三种后缀 / 另四家服务 / 未知域名 /
所有 kind / 畸形地址不崩 / 相似域名不误判）；`link-rows.test.ts` 与
`line-prefs.test.mjs` 的文案断言跟着更新。App 测试 **534/534**、`tsc` 0、`lint` 0。

验证：APK **0.4.37**（75,490,394 B，SHA-256 `1F64F0BA…471AF6`，versionCode **135**，
bundle 6,025,379 B）。插件仍 **0.3.31**。分享目录仍未同步（按用户要求）。

### 14.98 App 0.4.38：修「地址行延迟不显示 + 地址被截断」

0.4.37 截图反馈：三行地址都没有 `（… ms）`，`dev.u00000.nyat.app:29191` 还被截成
`dev.u00000.nyat.app:29...`。

**根因是一条连锁反应。** 14.97 为了给地址让宽度，把 `linkRows()` 的地址行标签从
「局域网地址（当前）」改成了「樱花 frp·当前」—— 但 `link-address-list.tsx` 判断
"这是不是地址行"用的是 `label.includes('地址')`。标签一改名，这个判断对所有行都
为 false，于是：

- 地址行走的是普通两列布局（名字 auto 宽 + 地址 `flex-shrink`）→ 地址被挤掉；
- 探测结果那一列根本没渲染 → 延迟/超时全都空着。

**修法**：`LinkRow` 增加显式字段 `address?: boolean`，`linkRows()` 在地址行上置 true；
界面只认这个字段，和文案彻底解耦，以后改名字不会再连锁出问题。

**宽度重排**（也顺手解决截断）：

| 列 | 之前 | 现在 |
|---|---|---|
| 名字 | 104pt / 11px，`（当前）` | 100pt / 11px，**`·当前`**（省 2 个全角字符） |
| 地址 | flex-1 / 12px | flex-1 / 12px（可用宽度约 170pt，26 字符域名放得下） |
| 延迟 | 54pt | 46pt / 11px，贴最右 |

`·当前` 让「Tailscale·当前」（9 拉丁 + 4 全角 ≈ 98pt）也能放进 100pt 的名字列。
测试跟着更新：`link-rows.test.ts` 断言 `·当前` 与 `address: true`。

验证：App 测试 **534/534**、`tsc` 0、`lint` 0。APK **0.4.38**（75,490,394 B，
SHA-256 `9CF860DB…ABEC71`，versionCode **136**，bundle 6,025,271 B）。
插件仍 **0.3.31**。分享目录仍未同步（按用户要求）。

### 14.99 App 0.4.39：断网时 Tailscale 那行消失、结果列被截、「超时/连不上」为什么不一样

用户截图（电脑关着）：地址列表只剩「局域网·当前」和「樱花 frp」两行，Tailscale 整行
不见了；「樱花 frp」的结果显示成 `（连不…`；状态行也被截。三个独立原因：

**① Tailscale 行为什么消失。** 两处：

- `restore()` 开头 `set(connection: { baseUrl, altBaseUrl, … })` **没有写 `origins`**，
  于是冷启动（电脑没开 → 走 catch 分支）时 `connection.origins` 还是初始的 `undefined`，
  卡片只能列出「当前 + 备用」两条。现在启动时就写入 `origins: known`（meta 里记住的全集）。
- 电脑关着时 `/v1/host` 读不到，`host` 用离线缓存里的那一份 —— 但卡片只读
  `connection.origins`。现在把 `host.lanUrls / tailscaleUrl / publicUrl`（缓存值）也并进
  列表，电脑上次上报过的地址就不会因为关机而消失。
  注：如果某个地址在 0.4.33 之前的版本里已经被清掉，只有等 Tailscale 再开一次才会重新学到。

**② 结果列被截。** 「（连不上）」是 5 个全角字符 ≈ 55pt，而列宽只有 46pt。
列宽 46 → 62pt，地址字号 12 → 11.5px（26 字符域名仍放得下），名字列 100 → 96pt。
另外把非地址行（状态 / 对端设备 / 中继站点）的值允许两行，长句子不再截断。

**③「超时」和「连不上」为什么不一样。** 这是**有意的区分**，不是随机：

| 结果 | 含义 | 常见原因 |
|---|---|---|
| （超时） | 1.5 秒内没有任何回应 | 包被丢弃：防火墙没放行、对端关机、链路不可达 |
| （连不上） | 立刻被拒绝 / 解析失败 | 端口没开、域名已失效、DNS 失败 |

**④ 顺手修的误导**：没连上时「线路」原本还写「局域网直连」（那是上次用的地址），
现在 `routeSummary()` 在 `status === 'error' | 'idle'` 时直接返回「未连接」。

验证：App 测试 **534/534**、`tsc` 0、`lint` 0。APK **0.4.39**（75,490,394 B，
SHA-256 `45F0040C…B2EEE24`，versionCode **137**，bundle 6,025,770 B）。
插件仍 **0.3.31**。分享目录仍未同步（按用户要求）。

### 14.100 App 0.4.40：探测失败统一写「（超时）」、结果列回到 46pt

用户 2026-12-05：连接失败不要分「超时 / 连不上」，统一写超时；结果列也改回 46pt。

- `link-address-list.tsx`：结果列不再看 `probe.error`，只要 `ok === false` 就写
  `（超时）`（红色）；
- `link-probe.ts` 的 `probeResultLabel()` 同步统一（内部仍保留
  `error: 'timeout' | 'network'`，只是界面不再展示两种说法）；
- 结果列 62 → 46pt（`（超时）` 4 个全角字符 ≈ 44pt 正好放下），地址列多回 16pt；
  名字列保持 96pt、地址 11.5px。

验证：App 测试 **534/534**、`tsc` 0、`lint` 0（`link-probe.test.ts` 里
「连不上」的断言改成统一文案）。APK **0.4.40**（75,490,394 B，
SHA-256 `AA84BF6D…B1F365`，versionCode **138**，bundle 6,025,724 B）。
插件仍 **0.3.31**。分享目录仍未同步（按用户要求）。

### 14.101 App 0.4.41：结果列 46 → 64pt，三位数延迟显示全

0.4.40 把结果列收回到 46pt 是为了「（超时）」；但连着电脑正常时显示的是
「（113 ms）」—— 7 个字符 ≈ 58pt，塞进 46pt 就被截成 `（113 m…`（用户截图）。

修法：结果列 46 → 64pt，名字列 96 → 92pt 补偿，**地址列宽度不变**（约 160pt，
`dev.u00000.nyat.app:29191` 仍整行显示）。数字格式仍是「（113 ms）」，右对齐贴边。

验证：App 测试 **534/534**、`tsc` 0、`lint` 0。APK **0.4.41**（75,490,394 B，
SHA-256 `E9C0F109…49FE76`，versionCode **139**，bundle 6,025,694 B）。
插件仍 **0.3.31**。分享目录仍未同步（按用户要求）。

### 14.102 App 0.4.42：延迟「每次开 App 只测一次」+ 「重新探测」+ 视觉右对齐

用户 2026-12-05：延迟不要每次进设置都测，开 App 测一次就够；测完在原来「探测中…」
的位置放一个「重新探测」按钮；「重新探测 / 延迟括号 / 自定义」要按**视觉**右边缘对齐。

**① 一次启动只测一次。** `link-probe.ts` 加了一个进程级缓存：

- `probeOnce(urls)`：按「地址集合」签名缓存结果，重复调用直接返回缓存；
- `cachedProbe(signature)` / `forgetProbe(signature)` / `resetProbeSession()`。

`link-address-list.tsx` 进页面时先查缓存，命中就不发请求；地址集合变了（学到新地址）
签名不同，会自动测一次。设置页顶部「刷新」不再触发测速（删掉了 `probeToken` 那套）。

**② 「重新探测」按钮。** 测完后「线路」行最右变成可点文字（主色）；点它先
`forgetProbe()` 再 `attempt + 1`，触发一次新探测。探测期间那里仍显示「探测中…」，
不额外占行。

**③ 视觉右对齐。** 右对齐的是**字宽**，而全角 `）` 的墨迹在字框中间，右边天然空出
约半个字符 —— 看起来比上面的「重新探测」、下面的「自定义」往左缩。处理：

- 结果 / 「探测中…」加 `marginRight: -3`，把墨迹推到同一条竖线；
- 「自定义」从 `Button`（自带 `px-3` 内边距，文字内缩 12pt）换成无内边距的
  `Pressable + Text`；
- 「重新探测」本来就是无内边距的 Pressable。

效果图（按真实列宽/字号由 PIL 绘制，不是真机截图）：
`.build/preview-link-list.png`。

验证：App 测试 **534/534**、`tsc` 0、`lint` 0。APK **0.4.42**（75,494,490 B，
SHA-256 `1BB93ADB…009A71`，versionCode **140**，bundle 6,027,827 B）。
插件仍 **0.3.31**。分享目录仍未同步（按用户要求）。

### 14.103 App 0.4.43：电脑本地图片在手机上看不到（`\.` 被吃）、草稿带图、档案上限可改

用户 2026-12-05 一次提四件：右侧对齐还差一点、聊天里的图片显示「图片暂不可用」、
输入框草稿只存文字、下载上限 200 MB 想自己改。

**① 「图片暂不可用」的真因：不是取不到，是路径被改坏了。**

插件日志里能直接看到请求：

```
GET /v1/sessions/…/file?format=bytes&path=D:\AI项目\DSH-APK\dsh-remote.build\preview-link-list.png
```

`dsh-remote\.build` 少了一个反斜杠。原因是 Markdown：CommonMark 把 `\.` 当转义，
`marked` 解出来的 href 里就变成 `.`。于是手机拿一个不存在的路径去电脑取文件 → 404。

修法（`components/chat/markdown-parse.ts`）：图片目的地**像本地路径**时
（`X:\…`、`\\…`、`/…`、`file:`）改用 token 的**原始文本**，不走转义后的 href；
web URL / data URI 仍然用解析值。顺带覆盖 `\(`、`\[`、`\*` 等同类转义。

**② 草稿连图片一起保存。** 图片状态从 `Composer` 提到会话页（`images` +
`onImagesChange`），和文字一样延迟 250 ms 写入（`dshremote_draft_images_v1:<id>`）。
选中的图片先复制到 `Paths.document/drafts/`（选择器给的 uri 在缓存里，重启可能就没了），
草稿里只记稳定路径；发送成功或手动移除时删文件。读回时丢掉文件已不存在的。

**③ 总量上限可改。** 新增 `lib/archive-limit.ts`：

- `normalizeArchiveLimit()`：50 MB ～ 8 GB，越界回默认（200 MB）；
- `saveArchiveTotalLimit()` / `loadArchiveTotalLimit()` / `archiveTotalLimit()`（同步读缓存）；
- `formatArchiveLimit()`：「200 MB」/「1 GB」。

`planAppend` 的四处调用都传 `totalLimit: archiveTotalLimit()`；设置页的
「离线档案」区块多了五个档位（100 MB / 200 MB / 500 MB / 1 GB / 2 GB）可选。
单条 8 MB 不开放：那是工程判断，放开只会让一条对话吃光总量。

**④ 右侧再补 3pt。** 0.4.42 的 -3 不够，改 -6（全角括号墨迹居中于字框）。

**⑤ 顺带回答**：下载对话**不含图片**，档案里是 `[图片]` 占位（14.86 的设计，
避免 8 MB 上限被几张照片吃光）。需要连图存的话是另一个特性。

测试：新增 `archive-limit.test.mjs`（7 条）、markdown 图片路径 3 条、草稿图片 2 条。
App 测试 **546/546**、`tsc` 0、`lint` 0。APK **0.4.43**（75,506,778 B，
SHA-256 `059C1DFC…A5F6C`，versionCode **141**，bundle 6,040,482 B）。
插件仍 **0.3.31**。分享目录仍未同步（按用户要求）。

### 14.104 App 0.4.44：离线档案开始存图片、单条上限可调、值列真右对齐、草稿图片清扫

用户 2026-12-05：「单条对话放开，添加下载图片的功能，除了发来的文件不下载，剩下的都下载」;
「延迟的数字有点不对齐，同样三位数不等宽」;「左侧的地址可以往右移，和局域网直连也往右移动，
做右对齐」;「确认一下保存的图片草稿会不会自动清理」。

**① 档案存图片（文件不存）。** `scrubEventForArchive` 的策略从「图片→`[图片]`」改成：

| 内容 | 处理 |
|---|---|
| 图片块（`image` / `image_url` / `input_image` …） | **整块保留**，含 base64 |
| 内联 `data:image/…` 字符串 | 小于上限保留，否则占位 |
| 文件块（`file` / `document` / `attachment` …） | 换成 `{ type:'text', text:'[文件] 名字' }` |
| 其它二进制键（非图片） | 仍然丢弃 |

新增 `ARCHIVE_IMAGE_LIMIT = 4 MB`（base64 字符数）：单张超过就退回
「文件名（图片太大，未保存）」，避免一张截图吃掉整个档案。离线回放里
`RemoteImage` 本来就会把 `{type:'image', data}` 渲染成 data URI，所以不需要新的 UI 分支。

**② 单条上限可调。** `archive-limit.ts` 增加会话级上限（键
`dshremote_archive_session_limit_v1`，档位 8/16/32/64 MB，范围 8 MB～512 MB），
`planAppend` 的四处调用同时传 `sessionLimit`。设置页「离线档案」区块多一行
「单条对话上限」。

**③ 值列右对齐 + 等宽数字。** 真正的原因不是 padding：`<Text className="flex-1 text-right">`
在 Android 上没撑开，于是「标签靠左、值浮在中间、延迟贴右」散成三段。改成
`<View className="flex-1 items-end"><Text className="text-right">`，值就贴到延迟列左边了；
延迟加 `fontVariant: ['tabular-nums']`，113 / 274 / 999 三位数字宽度一致。

**④ 草稿图片一定会清理。** 发送成功、手动移除时立刻删文件；`_layout.tsx` 启动再调
`pruneOrphanDraftImages(listReferencedDraftImageUris())`，把草稿目录里没人引用的文件
删掉（读不出引用表时不动，避免误删）。

测试：`archive-format.test.ts` 改写 2 条 + 新增 3 条（图片保留 / 超大图片降级 /
文件只留名字），`archive-limit.test.mjs` 增加 2 条会话上限。App 测试 **550/550**、
`tsc` 0、`lint` 0。APK **0.4.44**（75,510,874 B，SHA-256 `8461AC3F…95D71B`，
versionCode **142**，bundle 6,047,395 B）。插件仍 **0.3.31**。
分享目录仍未同步（按用户要求）。

### 14.105 App 0.4.45：单条上限彻底放开、图片不再限大小、草稿不动源图、设置精简

用户 2026-12-05：「单条对话上限直接放开，放到最大，图片下载全收集不限制」；
「草稿图片删除不能删除图片源文件，如果是被你复制到其他地方的可以」；
「设置页的下载里面东西太多了，怎么改简单点，总量上限也变成按钮点开后弹出二级菜单选择。
介绍最好一行即可」。

**① 单条对话不设上限。** `planAppend` 的 `sessionLimit` 默认值从 8 MB 改成
`Number.POSITIVE_INFINITY`；`fitNewestLines` 的兜底预算同样放开；四处调用不再传
`sessionLimit`；`archive-limit.ts` 里的会话级 API 整段删除（死代码）。
快照的下载预算改成「剩余的总量空间」：`archiveTotalLimit() - 其它档案已用`。

**② 图片不限大小。** 去掉 `keepImageBlock` 里的 4 MB 判断，`ARCHIVE_IMAGE_LIMIT`
保留为 `+Infinity` 只作为将来调节点。文件/附件仍然只留「[文件] 名字」。

**③ 草稿只删自己复制的副本。** `isDraftImageUri()` 原来是 `uri.includes('/drafts/')`，
路径里恰好带 `drafts` 的源图会被误删。改成**严格前缀比对**
`Paths.document/drafts/`：只有复制进这个目录的副本才允许删；复制失败退回原 uri 的，
永远不删。启动清扫也只遍历这个目录。

**④ 设置 → 下载 精简。** 从「5 个胶囊 + 4 个胶囊 + 三行说明」压成：

```
离线档案      3 个对话 · 1.2 MB
总量上限      [200 MB ▾]     ← 点开是菜单，选中项打勾
保存位置      App 自己的目录
存在 App 自己的目录，卸载即删；想留一份可以导出。
[导出全部] [清空全部]
```

删掉「单条对话上限」整行（已放开）。说明从 3 行压成 1 行。

测试：`archive-format.test.ts` 的「超大图片降级」改成「多大都保留」、满档案的
理由从 `session-limit` 改成 `total-limit`；`archives.test.mjs` 的 8 MB 截断测试
改成「旧 8 MB 上限不再截断」；删掉 2 条会话上限测试。App 测试 **548/548**、
`tsc` 0、`lint` 0。APK **0.4.45**（75,510,874 B，SHA-256 `154F5C19…A2BAA8`，
versionCode **143**，bundle 6,044,426 B）。插件仍 **0.3.31**。
分享目录仍未同步（按用户要求）。

### 14.106 App 0.4.46：地址贴紧「（」、下载卡片并排、列表标草稿

用户 2026-12-05：地址离「（」还有距离；下载位置两个按钮要一左一右一行；保存位置写成一行、
下面的解释重复了；有草稿的对话要在外面能看出来。

**① 地址与括号之间的空档：uniwind 的 flex 没生效。** 前面两版试过在 `Text` 上加
`flex-1`、在包一层的 `View` 上加 `flex-1 items-end`，真机上值列都没撑开 —— 地址只能
跟着文字宽度走，剩下的空白就落在「（」左边。这次整行改成 **inline style**
（`flexDirection: 'row'` + 值列 `{ flex: 1, alignItems: 'flex-end' }`），不经过 uniwind
转换，实测布局正确；行内 `gap` 也从 6 收到 4。

**② 下载位置并排。** 「选择文件夹」「恢复默认」从上下两个全宽按钮改成
`flex-row` + 两个 `flex-1`，各占一半。

**③ 保存位置一行、不重复。** 原来 `ARCHIVE_LOCATION_LABEL` 是
「App 私有目录（archives/，卸载 App 会删除）」，写不下会换行；下面又有一句
「存在 App 自己的目录，卸载即删…」。现在行里只写「App 私有目录」，解释只剩
「卸载 App 会一起删除；想留一份可以导出。」

**④ 草稿角标。** `drafts.ts` 新增 `listDraftSessionIds()`（扫
`dshremote_draft_v1:*` 与 `dshremote_draft_images_v1:*` 两组键）；store 新增
`draftIds` 状态 + `refreshDrafts()`；会话列表 `useFocusEffect` 每次回到列表重读一次，
有草稿的行在「已下载」角标旁边多一个灰色「草稿」角标。

测试：新增 `listDraftSessionIds` 用例（文字/图片/去重/清空）。App 测试 **549/549**、
`tsc` 0、`lint` 0。APK **0.4.46**（75,510,874 B，SHA-256 `28C2E050…3C9B7B`，
versionCode **144**，bundle 6,046,399 B）。插件仍 **0.3.31**。
分享目录仍未同步（按用户要求）。

### 14.107 App 0.4.47：项目文件夹也标「草稿 n」；备份瘦身；恢复同步分享目录

用户 2026-12-05：「草稿也要显示在外面的项目文件夹，而不是只显示在对话层面」；
「删除此前多余的备份，我看你每个版本都备份了一下」；「同步分享文件夹和相关说明以及校验文件」。

**① 项目层草稿角标。** `draftPill(count)` 带上条数：项目行在「待你回答 / 运行中」角标
后面再显示一个「草稿 n」（`item.sessions` 里有多少条会话在 `draftIds` 里）。
折叠状态下也能看出这个文件夹里还有几条没发出去。会话行仍然是单个「草稿」。

**② 备份瘦身。** 之前每版都往 `版本备份\` 和 `_stage\` 各存一份，攒了
**42 + 28 个** APK（约 3 GB）。现在：

- `版本备份\` 只留最近 3 个（0.4.46 / 0.4.45 / 0.4.44），删掉 40 个；
- `_stage\` 只留上一版（0.4.46），删掉 28 个；
- 根目录只放当前这一版（0.4.47）。

发布清单（§0 第 1 步）也改成这套保留策略，并写进文档 —— 以后不再无限堆积。

**③ 恢复同步 `DSH-分享\`。** 0.4.26–0.4.46 期间用户说「分享目录别动」，所以一直是
0.4.25。这次用户要求同步：清掉 0.4.25 的 APK，放入 0.4.47 APK、插件 tgz、
`SHA256SUMS.txt`，并把 `说明.txt` 覆盖成 `安装说明.txt`。§0 第 4 步同步改写。

验证：App 测试 **549/549**、`tsc` 0、`lint` 0。APK **0.4.47**（75,510,874 B，
SHA-256 `2103E51C…B3833E15`，versionCode **145**，bundle 6,046,706 B）。
插件仍 **0.3.31**。分享目录已同步（校验值与根目录一致）。

### 14.108 App 0.4.48：新对话选不了模型（选了被丢掉）

用户 2026-12-06：「新对话不能选模型，只能用默认的，非新对话可以改模型」。

**根因**：`store.selectModel()` 的第一行是

```ts
const sessionId = get().current.sessionId;
if (!sessionId) return;   // 新对话还没有会话 → 整个选择被丢弃
```

新对话（`DRAFT_SESSION_ID`）在发出第一条消息前**不存在 sessionId**（`openSession`
被 `isDraft` 挡住了），所以点模型等于没点。而界面显示的是
`model ?? defaultSelection(models)` —— `current.model` 也是空的，于是永远显示默认。

**修法**（纯 App 侧，插件不用动）：

- store 新增 `draftModel?: ModelSelection`；`selectModel` 在没有 sessionId 时
  写进它并返回；
- 会话页：`selection = model ?? (isDraft ? draftModel : undefined) ?? defaultSelection(models)`，
  新对话的模型选择因此能正确显示、也能再改推理等级（`selectReasoning` 也走同一条路）；
- `send()` 的新建分支：`openSession(created)` 之后、`sendPrompt` 之前
  `await actions.selectModel(draftModel)` —— 第一条消息就用选中的模型；
- 选择是粘性的：下次开新对话仍是上次选的（不用每次重选），已有会话各自独立。

测试：新增 `draft-model.test.mjs` 3 条（无会话时只记住、有会话时写给宿主、
草稿选择不污染已开会话）。App 测试 **552/552**、`tsc` 0、`lint` 0。
APK **0.4.48**（75,510,874 B，SHA-256 `701B3022…AF79114E`，versionCode **146**，
bundle 6,047,050 B）。插件仍 **0.3.31**。分享目录已同步。

### 14.109 App 0.4.49：离线档案「下载全部 / 持续下载全部」+ 电脑上已消失档案的提示与清理

用户 2026-12-07：「给设置-离线档案的右边添加一个下载所有会话和持续下载所有会话的按钮，
确保能正常使用」；「如果已下载的会话被我归档了，或者一整个项目文件被我删了，
那他会自动删除吗」。

**① 两个按钮。** store 新增 `archiveDownloadAll(mode, options)`：把**当前会话列表**
当成一个叫「全部对话」的项目，直接复用 `archiveDownloadProject` 的那套流程
（逐会话 `runArchiveSync`、跳过空会话、可取消、`archiveJob` 出 x/y）。
设置页在「离线档案」统计行下面放一行两键：

- 「下载全部」：已有档案只补新内容（和项目级一致，省流量）；
- 「持续下载全部」：先弹确认（说明会在回到前台时补下），确认后全部转 follow；
  已经在持续时同一个位置变成「停止持续下载全部」（走 `archiveStopFollowMany`）；
- 下载中在同一块显示 `正在下载「全部对话」 3/12 · 标题` 和「取消」；
- 断线、正在跑别的任务、列表为空时按钮是禁用的；完成后弹一条汇总
  （完成 / 跳过空会话 / 失败 / 已取消）。

**② 归档或删项目不会自动删档案。** 现状（回答用户问题）：

| 情况 | App 现在的行为 |
|---|---|
| 对话在电脑上被归档 / 项目被删 | 手机上的离线档案**保留**，不自动删 |
| 那条档案是「持续下载」 | 下一次补增量收到 `session-not-found` → 自动停止持续，档案留着 |
| 列表里 | 因为电脑不再返回这个会话，列表里也就不显示它了（只能从设置里看到统计） |

这次补的是**可见性和手动清理**：设置页会算出「档案里有、电脑会话列表里没有」的
（仅在已连接、列表已加载、列表非空时判断，避免把"还没拉到列表"误判成删除），
显示「N 个档案对应的对话在电脑上已经找不到了（被归档或项目被删）」+「清理」，
点了才 `archiveDeleteMany`。

没做自动删除，是因为离线档案本身就是"电脑不在也能看"的副本，自动删掉等于
把用户唯一的离线内容抹了；要「电脑一删手机也删」的开关，等用户明确要求再加。

验证：App 测试 **552/552**、`tsc` 0、`lint` 0。APK **0.4.49**（75,519,066 B，
SHA-256 `465E67AF…8F8804F6`，versionCode **147**，bundle 6,053,842 B）。
插件仍 **0.3.31**。分享目录已同步。

### 14.110 App 0.4.50：离线档案的「全部」收进二级窗口；持续下载全部变成总开关

用户 2026-12-07：三个问题——①「下载全部 / 持续下载全部」要放到「离线档案」右侧的二级窗口里；
②「我目前有一个持续下载的对话，设置页就显示停止持续下载，这样对吗？应该是全部对话都被
设置成持续下载才要变成停止吧」；③设置页的「持续下载全部」应该包含项目文件夹的持续下载，
并且**自动对新的对话也生效**；另外「保存位置」那行把 App 私有目录放左、总量上限放右，
省一行。

**① 二级窗口。** 「离线档案」行变成 `离线档案 | 统计 | [全部 ▾]`，`全部` 是一个
MenuTrigger，点开才有「下载全部对话」/「持续下载全部对话」（或「停止持续下载全部」）。
原来的两个整宽按钮删掉，省两行。

**② 「停止」的判断改成看总开关。** 新增开关状态 `archiveFollowAll`（持久化在
`dshremote_archive_follow_all_v1`，`lib/archive-follow.ts`）。菜单里是否显示「停止」
只看这个开关，不再看"有几条在持续"——一条在持续并不代表全部。

**③ 总开关语义（含新对话）。** `setArchiveFollowAll(true)`：先把当前所有会话
`archiveDownloadAll('follow')`，再置标志；`scheduleAutoFollow()` 会在
`refreshSessions()` 成功、SSE `listChanged(added)`、以及开关刚打开这三处被调用，
把**还没有档案**的会话（含各项目文件夹里的、以及以后新建的）自动排进
`runArchiveSync(..., { mode: 'follow' })`，并用 `autoFollowInFlight` 防重复。
关闭时 `archiveStopFollowMany(所有 follow)`，档案保留。标志跨重启记住。

**④ 并成一行。** 「保存位置 App 私有目录」和「总量上限 [2 GB ▾]」放进同一行
（左组 + 右组），少了原来单独一行的「总量上限」。

测试：新增 `archive-follow.test.mjs` 4 条（默认关 / 存取往返 / 读回上次的值 / 存储故障
时回退到关 + 开关只认自己）。App 测试 **556/556**、`tsc` 0、`lint` 0。
APK **0.4.50**（75,523,162 B，SHA-256 `2E614516…45AE18CA`，versionCode **148**，
bundle 6,059,026 B）。插件仍 **0.3.31**。分享目录已同步。

### 14.111 App 0.4.51：项目级持续下载也管新会话；设置页两行右边缘对齐

用户 2026-12-07：①「不止设置里面的持续下载对所有新会话自动生效，包括项目文件夹层面的
持续下载项目也对该项目文件夹的新会话自动生效」；②把「1 个对话 · 3.7 MB」往左移，
和下面「App 私有目录」右对齐。

**① 项目级开关（`lib/archive-follow.ts` 扩展）。**

- `followedProjectIds()` / `isProjectFollowed(id)` / `loadFollowedProjects()` /
  `saveFollowedProject(id, enabled)`：项目 id 存在
  `dshremote_archive_follow_projects_v1`（JSON 数组），跨重启记住；
- `projects.ts` 导出 `sessionProjectId(row)`：和 `groupSessionProjects()` 用同一套 id
  （`workspace:<id>` 或 `projectPath(cwd)`），避免两边算出来的键对不上；
- store：`followProjects` 状态 + `archiveSetProjectFollow(projectId, name, rows, enabled)`
  —— 打开时置标志并 `archiveDownloadProject(..., 'follow')`，关闭时清标志并
  `archiveStopFollowMany`；
- `scheduleAutoFollow()` 的准入条件从「全局开关」扩成
  「全局开关 **或** 该会话所属项目开了开关」，所以项目里新建的对话也会自动开始存；
- 会话列表项目菜单：`持续下载整个项目` / `停止持续下载` 都走这个 action，
  「停止」的显示条件加上 `followProjects[project.id]`。

**② 设置页对齐。** 「离线档案」和「保存位置」两行都用**左组固定 180pt + 右组 flex**
的内部布局，值在左组里右对齐 —— 于是统计文字的右边缘和「App 私有目录」落在同一竖线，
「全部 ▾」和「总量上限 [2 GB ▾]」各自贴右边缘。

**③ 顺带**：画了一张说明图（`.build/preview-orphan-archive.png`），解释对话被归档 /
项目被删之后 App 会怎么提示、要点哪里，回答用户「画个图我看看」。

验证：App 测试 **556/556**、`tsc` 0、`lint` 0。APK **0.4.51**（75,531,354 B，
SHA-256 `DAC3375D…C3AE93DE`，versionCode **149**，bundle 6,064,903 B）。
插件仍 **0.3.31**。分享目录已同步。

### 14.112 App 0.4.53 + 插件 0.3.32：WorkBuddy 看板改名，网关检测搬进设置页

**0.4.53 修正**：0.4.52 首版卡片标题被 `SectionCard` 的 `uppercase` 整体转成
`WORKBUDDY`；0.4.53 给 `SectionCard` 加 `titleClassName`，WorkBuddy 卡片传空串，
只保留 W/B 两个大写。网关检测逻辑不变。

用户 2026-12-07：①「用量看板」改名「WorkBuddy 看板」；②把
`D:\DSH WorkBuddy网关检测.exe` 的检测能力并进 App；③看板里直接看到结果，不是
"用浏览器打开看板"；④检测项、时机、历史先确认。确认结果：**5 项**（网关在线 /
模型目录 / 面板登录 / 账号列表 / 模型可用）、**只手动**、**只留当前一次**、
App 给密码输入框且**插件不保存任何密码**。

**先查清 exe 是什么（没有猜）**

- PyInstaller onefile，Python 3.12.14，7,963,509 B，SHA-256
  `9EF3C346…C681F2`；入口 `check-model.py`，`--json` 可机器读。
- 它其实是模型可用性巡检，不是 ping/DNS/TLS 诊断：`GET /v1/models`（5 s）、
  `POST /panel/login`（8 s）、`GET /accounts?realm=all`（8 s），再按账号算每个
  模型的 `usable/total` 和最早恢复；`--probe` 才会真发 1 token（60 s）。
- 三个坑：`/v1/models` 失败是静默回落；面板不可用时读 `accounts/*.json`，
  实测网关端口关掉仍会输出 `any_ready=true`；`/accounts` 需要面板密码，exe 把
  密码明文存在 `%APPDATA%\workbuddy2api-hub\check-model.config.json`。
- 因此 App 端**不照搬离线回退**：网关失败必须红，不能拿旧文件冒充通过。

**插件 0.3.32**

| 文件 | 改动 |
|---|---|
| `plugin/src/net/workbuddy.mjs` | 新增 `checkWorkBuddy({baseUrl,password,now})`：`/health` 2.5 s、`/v1/models` 5 s、`/panel/login` 8 s、`/accounts` 8 s；错误分类到拒绝/超时/解析/证书/401/429/HTTP/JSON；账号规则与 exe 对齐（`enabled`、`tokenExpired`/`needRelogin`、`cooldownFor`/`restrictedFor`/`breakerFor`/`degradeFor`、`modelCooldowns[].expiresAt`）；返回 5 行 `items` 和 `summary`，`ok:null` = 跳过 |
| `plugin/src/net/service.mjs` | `workbuddyCheck(body)`：`POST /v1/workbuddy/check`，body `{password?}`；密码只活在这次请求；`panelUrl` 未配置 → 503 `feature-unavailable`；`capabilities.workbuddy` 仅在面板配置且 `reachable()===true` 或 `everReached()===true` 时为 true |
| `plugin/src/net/server.mjs` | 新增路由，64 KB body 上限；访问日志只记 method/path，不记 body |
| `plugin/src/net/panel.mjs` | 新增 `everReached()`：面板曾经应答过就保留卡片，普通 DSH 不会多出卡片；wb-proxy 停掉后仍可点「重新检测」看失败原因 |

响应只含汇总，不含账号 token、昵称、uid 或密码。登录失败不拼接上游响应体，
防止上游把密码回显进 App；所有探测请求都 `redirect: "manual"`，避免 307/308
把登录 POST 的密码体重放到别的地址。`/health` 遇到网络级失败（拒绝/超时/证书）
时其余四项直接标「网关不通，已跳过」，2.5 s 返回；HTTP 500/格式错仍继续探测。

**App 0.4.52/0.4.53**

| 文件 | 改动 |
|---|---|
| `app/src/lib/types.ts` | `Capabilities.workbuddy`、`WorkBuddyCheckItem/Summary/Check` |
| `app/src/lib/client.ts` | `workbuddyCheck(password?)` → `POST /v1/workbuddy/check`，30 s 上限；空密码发 `{}`；该 POST 不在重试白名单（避免重复登录/重复传密码） |
| `app/src/lib/store.ts` | `checkWorkBuddy(password?)`，不把密码放进 store |
| `app/src/lib/workbuddy.ts` | 5 行固定标签、ok/fail/skip、`detail · 123 ms`、`检测于 HH:MM`、`全部通过 / 公开检查通过 / 有未通过项` |
| `app/src/app/settings.tsx` | 卡片改名「WorkBuddy 看板」；保留原有账号/凭据/面板密码行；新增「网关检测」：密码输入框（`secureTextEntry`、`autoComplete=off`、`importantForAutofill=no`）、「检测网关/重新检测」、检测中、检测于、每行 ✓/✗/— + 等宽数字；只在 `capabilities.workbuddy` 时出现；离线写「需要连接电脑才能检测」；旧插件无块 |

卡片标题不再继承 `SectionCard` 的 `uppercase`（`titleClassName=""`），所以只保留
`WorkBuddy` 的 W/B 两个大写，不会显示成 `WORKBUDDY`。

仅手动：不在进入设置时自动打网关；不存历史。密码只留在设置页组件内存里，
离开页面即清空。

**验证与产物**

- 插件 **207/207**（新增 13 个 `workbuddy.test.mjs` 用例：公开检查、完整登录、
  401、accounts 格式、models 500、models 500 但账号可用、/health 500 仍继续、
  0 账号、拒连、能力位、普通 DSH、面板停掉后保留）。
- App **564/564**（新增 8 个：5 行映射、未知 id、跳过不显示 ms、检测时间、
  整体文案、client 密码只在 body 且空密码发 `{}`）。
- `tsc --noEmit` 0、`expo lint` 0。
- 真机前实测：对真实 wb-proxy 跑 `checkWorkBuddy`，5 行全绿，24/24 模型、
  7/7 账号、约 408 ms；密码未出现在响应或日志。
- APK **0.4.53**（75,535,450 B，SHA-256 `5DA630D5…B6B9A`，config 0.4.53 /
  versionCode **151**，bundle 6,071,568 B，只含 arm64-v8a）。
- 插件 **0.3.32**（161,636 B，SHA-256 `0E12C85E…CCF65`）。
- 交付目录：根只留 0.4.53 + 0.3.32；`版本备份\` 只留 0.4.50/0.4.51/0.4.52；
  `_stage\` 只留 0.4.52 + 0.3.31；`DSH-分享\` 已同步且两份哈希逐一核对一致。
- **插件变了，电脑端要重启一次 DSH。** 重启前先确认 wb-proxy 正在 8788 上运行：
  插件启动时 probe 成功才会 advertise `capabilities.workbuddy`，卡片才会出现检测块。

### 14.113 App 0.4.54 + 插件 0.3.33：网关检测改成二级页，补模型/账号明细，下载线路标签去底色

用户 2026-12-07：①网关检测做成二级页面；②和「打开看板」放同一行，打开看板在左、
网关检测进入按钮在右；③页面里要明确写出哪个模型、哪个账号不可用；④下载进度条的
「局域网」网络标签在有背景时是纯色的，违反「有背景时不允许纯色图案」的规则。

**App 0.4.54**

| 文件 | 改动 |
|---|---|
| `app/src/app/workbuddy-check.tsx` | 新增二级页：密码、手动检测、5 行探针结果、模型明细；返回键；离线/旧插件都有明确文案 |
| `app/src/app/settings.tsx` | WorkBuddy 卡片底部改成一行两个按钮：左「打开看板」，右「网关检测」（`ChevronRightIcon`）；旧的页内检测块删掉 |
| `app/src/app/_layout.tsx` | 注册 `workbuddy-check` 路由 |
| `app/src/lib/workbuddy.ts` | 新增 `workbuddyDuration` / `workbuddyModelStatus` / `workbuddyAccountText`；模型/账号明细的文案纯函数 |
| `app/src/components/chat/download-action.tsx` | 「局域网 / Tailscale / 公网」标签从 `bg-background` 纯色底改成 `border border-border` 描边；取消按钮按下态改 `active:opacity-60`，不再盖纯色 |

二级页的模型明细按问题优先排序：

- 模型行：`deepseek-v4.1-flash`、`6/7 个账号可用 · 可用（部分账号限流） · 4 小时 25 分后恢复`；
- 账号行：昵称（没有昵称用 uid 前 8 位）+ 原因 + 恢复时间；
- 原因覆盖 `已禁用 / 凭证过期 / 账号冷却 / 风控限制 / 熔断 / 降级 / 模型限流`；
- 不可用模型标 ✗，部分账号限流的可用模型标 ✓，但账号行仍是红字；
- 没有密码时提示「输入面板密码并重新检测，才能看到每个模型的账号明细」。

**插件 0.3.33**

`POST /v1/workbuddy/check` 的响应新增：

```json
"models": [
  {
    "model": "deepseek-v4.1-flash",
    "ready": true,
    "usable": 6,
    "total": 7,
    "status": "可用",
    "until": 1796629960,
    "remaining": 15935,
    "detail": [
      { "name": "account1@example.com", "status": "模型限流", "until": 1796629960, "remaining": 15935 }
    ]
  }
]
```

- `analyseModel` 逐账号算 `accountBlock`：硬阻断（禁用/凭证过期）无恢复时间；全局 gate
  （`cooldownFor` / `restrictedFor` / `breakerFor` / `degradeFor`）和模型级
  `modelCooldowns[].expiresAt` 取最晚恢复时间；多个原因用 ` / ` 连接。
- 模型按「不可用 → 可用但有账号问题 → 全部可用」排序，问题排前面。
- `remaining` 四舍五入到秒；账号名优先 `nickname`，否则 uid 前 8 位；不返回 token。
- 密码仍按请求传入，不写盘、不缓存、不写日志。

**验证与产物**

- 插件 **208/208**（新增 1 个「无可用账号时逐账号列出原因」用例）。
- App **568/568**（新增 4 个 `workbuddy` 文案/版本用例：时长、模型状态、账号原因、
  `workbuddyHasModelDetails` 的 0.3.32/0.3.33/0.4.0/1.0.0/未知）。
- `tsc --noEmit` 0、`expo lint` 0。
- 真实 wb-proxy 实测：24 个模型、24 可用；`deepseek-v4.1-flash` 6/7，1 个账号
  `模型限流`，页面能看到具体账号、原因和剩余时间。
- **0.4.55**：插件低于 0.3.33 时，明细区直接写「电脑端插件是 0.3.xx，模型明细需要
  0.3.33；请在电脑上重启一次 DSH」，不再只显示「这次没有拿到模型明细」。
- APK **0.4.55**（75,543,642 B，SHA-256 `38B4C024…1F5F2C`，config 0.4.55 /
  versionCode **153**，bundle 6,078,413 B，只含 arm64-v8a）。
- 插件 **0.3.33**（162,413 B，SHA-256 `641988BE…5A857`）。
- 交付目录：根只留 0.4.55 + 0.3.33；`版本备份\` 只留 0.4.52/0.4.53/0.4.54；
  `_stage\` 只留 0.4.54 + 0.3.33；`DSH-分享\` 已同步且两份哈希逐一核对一致。
- **插件变了，电脑端要重启一次 DSH。** 重启前先确认 wb-proxy 正在 8788 上运行：
  插件启动时 probe 成功才会 advertise `capabilities.workbuddy`。

### 14.114 App 0.4.56：网关检测的长文案不再被截断；下载进度条写具体连接方式

用户 2026-12-07（截图反馈）：①「网关状态」最后一行（模型可用）末尾被 `…` 吃掉；
②「模型明细」的账号行左右并排，左边邮箱被截成 `account2@example.c…`、右边
「模型限流 · 23 小时 15 分后恢复」被折成两半；③下载进度条上的连接方式要写具体，
和设置页已有的「局域网直连 / 樱花 frp」一致。

**① 行内文案不再截断。** `workbuddy-check.tsx` 的 `CheckRow`：值列从
`flex-shrink` 改成 `flex-1`（占满剩余宽度），并去掉 `numberOfLines={2}` ——
「24/24 个模型可用；3 个账号限流；最快 4 小时 14 分后恢复 · 1520 ms」现在按内容换行。

**② 账号明细改成两行式。** 原来一行里左右两列各带 `numberOfLines`，两边都放不下：

```
account2@example.c…        模型限流 · 23 小时 15 分后恢
                                       复
```

现在：

```
account2@example.com
模型限流 · 23 小时 15 分后恢复
```

`ModelRow` 的 detail 改成纵向 `gap-0.5` 两行，账号名与原因都不设行数上限，
邮箱、uid、原因、恢复时间全部完整。

**③ 下载进度条写具体连接方式。** `download-route.ts` 的 `routeName('lan')`
从「局域网」改成「局域网直连」；`download-action.tsx` 的兜底 `routeLabel` 同步。
公网本来就走 `publicLineName()`，所以显示「樱花 frp / Cloudflare 隧道 / ngrok…」，
认不出来才是「公网」。无障碍朗读也用同一个具体名字。

验证：App **568/568**（`download-route` 两处 `label` 断言改到「局域网直连」）、
`tsc --noEmit` 0、`expo lint` 0。APK **0.4.56**（75,543,642 B，SHA-256
`7158EE6C…3EB298`，config 0.4.56 / versionCode **154**，bundle 6,078,286 B，
只含 arm64-v8a）。插件未改（仍是 0.3.33，本机 profile 已装，重启 DSH 生效）。
`版本备份\` = 0.4.53/0.4.54/0.4.55；`_stage\` = 0.4.55 + 0.3.33；`DSH-分享\` 已同步。

### 14.115 App 0.4.57：选中文字不再变黑块；检测结果与检测时间记住；密码框提示缩短

用户 2026-12-07：①公网认不出来就写「公网」即可（这句只是对话里的措辞，App 本来
就只显示「公网」，没有改动）；②输入框里选中文字后整段变黑；③「面板密码（仅本次
检测）」提示看着歪；④上次检测结果没保存，希望保留并显示检测时间。

**① 选中文字变黑（全 App 的输入框）。** `components/input/input.tsx` 与
`components/prompt-input/prompt-input.tsx` 都把 `selectionColor` 设成了
`foreground` —— 近黑色、且不透明。Android 用这个颜色画选中矩形，等于在文字上盖
一块实心黑条，选中内容整段看不见。现在两处都改成主题色的半透明底：

```ts
const { color: selectionTint } = useResolveClassNames('text-primary');
const selectionColor = rgba(typeof selectionTint === 'string' ? selectionTint : '#4f7cff', 0.3);
```

`cursorColor` 仍是前景色（一根细线，不影响可读性）。

**② 记住上次检测。** 新增 `lib/workbuddy-cache.ts`：

- 键 `dshremote_workbuddy_check_v1`；只存 `WorkBuddyCheck`（**不含密码、不含 token**）。
- `parseStoredWorkBuddyCheck()` 把读回来的东西当不可信数据：`items` 里 id/ok 不合法
  的行丢掉，`detail` 不是数组就清空，没有 `checkedAt` 或 `items` 为空就当没有缓存；
  坏 JSON、读失败都退回 `undefined`，不会让页面崩。
- 页面进入时 `loadWorkBuddyCheck()` 渲染上次结果，并标
  「这是上次的结果（12-07 11:44），不是现在；点「重新检测」取最新。」；每次检测成功
  后 `saveWorkBuddyCheck()`。
- 设置页卡片底部多一行「上次检测 12-07 11:44（只在本机保存结果，不保存密码）」。
- `workbuddyCheckedAtLabel()`：当天只写 `11:44`，隔天的旧结果写 `12-07 11:44`
  （缓存可能是几天前的，只写时分会误导）。

**③ 提示文字。** 密码框 placeholder 从「面板密码（仅本次检测）」缩成「面板密码」，
「仅本次检测」的意思由下面那行说明承担（全角括号在 16px 下视觉重心偏低，看起来像
没对齐）。

验证：App **574/574**（新增 `workbuddy-cache.test.mjs` 6 例：存取往返、清空、
坏数据、混合垃圾行、缺时间戳；`workbuddy.test.ts` 加 1 例隔天时间），
`tsc --noEmit` 0、`expo lint` 0。APK **0.4.57**（75,551,834 B，SHA-256
`96BA7D4F…8DA4A`，config 0.4.57 / versionCode **155**，bundle 6,085,590 B，
只含 arm64-v8a）。插件未改（0.3.33）。`版本备份\` = 0.4.54/0.4.55/0.4.56；
`_stage\` = 0.4.56 + 0.3.33；`DSH-分享\` 已同步。

### 14.116 App 0.4.58：检测时间写年月日；限流写恢复时刻；模型行去掉重复的时间；密码框文字归中

用户 2026-12-07：①检测时间要写完整年月日；②「模型限流」除了多久恢复还要写恢复的
具体时刻（月日时分）；③模型行已经写了恢复时间，下面每个账号又写一遍，模型行那条
多余，去掉；④密码提示「歪」指的是**上下**没在输入框正中，要往下挪一点。

**① 检测时间。** `workbuddyCheckedAtLabel()` 不再分「当天/隔天」，一律
`YYYY-MM-DD HH:mm`（本地时区）。缓存可能是几天前的，只写时分看不出来。
设置页那行「上次检测 2026-12-07 11:44」、页面里「检测于 …」「这是上次的结果（…）」
三处共用同一个函数。

**② 恢复的具体时刻。** 新增 `workbuddyUntilLabel(until)`：`until` 是设备给的 epoch 秒，
渲染成 `12-08 10:59`。`workbuddyAccountText()` 变成：

```
模型限流 · 23 小时 15 分后恢复（12-08 10:59）
已禁用
```

只有时刻、没有剩余秒数时也写 `模型限流（12-07 11:44）`。

**③ 模型行去重。** `ModelRow` 删掉 `· N 小时后恢复`，只留
`4/7 个账号可用 · 可用（部分账号限流）`；恢复时间只出现在下面每个账号那一行。

**④ 输入框文字上下居中。** `components/input/input.tsx` 的 `styles.input` 在 Android
加 `paddingTop: 4`：`includeFontPadding: false` 之后中文字形（尤其带全角括号时）
会略高于内容区中线，4dp 上内边距让文字在内容区里再往下约 2dp，回到视觉正中。
iOS / Web 不受影响。

验证：App **575/575**（`workbuddy` 用例改成断言完整日期与 `（12-07 11:44）` 时刻，
新增 `workbuddyUntilLabel` 断言）、`tsc --noEmit` 0、`expo lint` 0。
APK **0.4.58**（75,551,834 B，SHA-256 `DBEC8732…D43CC0`，config 0.4.58 /
versionCode **156**，bundle 6,086,105 B，只含 arm64-v8a）。插件未改（0.3.33）。
`版本备份\` = 0.4.55/0.4.56/0.4.57；`_stage\` = 0.4.57 + 0.3.33；`DSH-分享\` 已同步。

### 14.117 App 0.4.59：删掉多余提示；检测时间只留一处

用户 2026-12-07（截图）：①「这是上次的结果（…），不是现在；点「重新检测」取最新。」
整行多余，删；②设置页 WorkBuddy 看板底部那行空着，把检测时间写进去，一行。

- `workbuddy-check.tsx`：删掉 `restored` 那行说明。检测时间只留在「检测」卡片里
  （「上次检测于 2026-12-07 12:05」/「检测于 …」），「网关状态」底部只留
  「全部通过 / 有未通过项」，不再重复时间。
- `settings.tsx`：正文下面那行「上次检测 …（只在本机保存结果，不保存密码）」删掉，
  卡片 footer 改成一行：有结果时 `上次检测 2026-12-07 12:05`，没有才是
  「电脑端看板与网关检测。」。

顺带修掉一个测试的抖动：`origin-race.test.ts` 的「a LAN answer outside the window」
把 LAN 延迟从 60 ms 放到 250 ms（grace 仍是 10 ms）。整套 575 个用例并行跑时，
几十毫秒的定时器抖动会把这个用例翻掉，和被测逻辑无关。

验证：App **575/575**、`tsc --noEmit` 0、`expo lint` 0。APK **0.4.59**
（75,551,834 B，SHA-256 `725AEADD…AE932E`，config 0.4.59 / versionCode **157**，
bundle 6,085,764 B，只含 arm64-v8a）。插件未改（0.3.33）。`版本备份\` =
0.4.56/0.4.57/0.4.58；`_stage\` = 0.4.58 + 0.3.33；`DSH-分享\` 已同步。

### 14.118 App 0.4.60：消息「引用」；网关状态底部那行删掉

用户 2026-12-07：①网关状态最下面「全部通过」多余（每项后面都有 ✓）；②网页端选中
文本有「引用」，手机端没有，要加上。

**① 删掉「全部通过 / 有未通过项」。** `workbuddy-check.tsx` 的「网关状态」卡片去掉
footer，成功失败只看每行的 ✓ / ✗ 和颜色。

**② 引用。** 手机端其实早就有原生那半边：`modules/dsh-voice` 的
`MessageSelectionView` 会往系统选择菜单里加「复制 / 引用 / 全选」，JS 侧是
`components/chat/message-actions.tsx` 的 `QuotableMessage`。之前只有助手消息包了它：

- `user-message-row.tsx`：自己的消息也包上 `QuotableMessage`，选中同样能引用。
- `message-actions.tsx`：操作行新增「引用这条消息」（`QuoteIcon`），代码块或长文
  不好拖选时一键引用整段。
- `lib/quote.ts`（新）：`quoteBlock()` / `appendQuote()` 纯函数。每行加 `> `，引用里
  的空行写成 `>`；已有草稿保留，和引用之间空一行，末尾补一行空行好接着写；
  空白引用不改草稿。`session/[id].tsx` 的 `quoteMessage` 改用它。

验证：App **582/582**（新增 `quote.test.ts` 7 例：逐行前缀、引用内空行、CRLF 与行尾
空格、空草稿、已有草稿、空引用不改、连续两次引用），`tsc --noEmit` 0、
`expo lint` 0。APK **0.4.60**（75,551,834 B，SHA-256 `1C4DD972…D132E6`，
config 0.4.60 / versionCode **158**，bundle 6,086,723 B，只含 arm64-v8a）。
插件未改（0.3.33）。`版本备份\` = 0.4.57/0.4.58/0.4.59；`_stage\` = 0.4.59 + 0.3.33；
`DSH-分享\` 已同步。

### 14.119 App 0.4.61：找到「选中文本 → 引用」不出现的真正原因（原生开关名不匹配）

用户 2026-12-07（截图）：长按选中文字，浮出来的只有手机自带的「搜索 / 翻译 / 全选 /
复制」，没有「引用」。

**根因（纯 JS 可修）。** 打包进 APK 的那份 Kotlin 是：

```kotlin
View(MessageSelectionView::class) {
  Events("onQuote")
  Prop("enabled") { view, enabled -> view.setQuoteEnabled(enabled) }
}
```

而 `MessageSelectionView.onPrepareActionMode` 用 `quoteEnabled` 控制「引用」那一项的
`isVisible`。仓库里后来把 prop 名改成了 `enabled`，但 **APK 里那份 Kotlin 认的是
`quoteEnabled`**（dex 里能查到这个字符串）；JS 只传 `enabled`，开关永远打不开，
于是菜单只剩复制 / 全选 + 系统自己追加的翻译、搜索。

修法在 JS：`QuotableMessage` 同时传 `enabled` 和 `quoteEnabled`，哪一份原生代码都能
打开「引用」：

```tsx
<NativeSelection enabled={active} quoteEnabled={active} onQuote={...}>
```

**顺带。** 引用是往输入框追加一段，长对话里输入框可能在屏幕外，点了像没反应 ——
`actions.notify('已引用到输入框')` 复用队列操作那条轻提示（`NoticeToast`）。

验证：App **582/582**、`tsc --noEmit` 0、`expo lint` 0。APK **0.4.61**
（75,551,834 B，SHA-256 `6BE9DB86…3D2131`，config 0.4.61 / versionCode **159**，
bundle 6,087,002 B，只含 arm64-v8a）。插件未改（0.3.33）。`版本备份\` =
0.4.58/0.4.59/0.4.60；`_stage\` = 0.4.60 + 0.3.33；`DSH-分享\` 已同步。

### 14.120 2026-12-07 交付目录整理：删掉 1.87 GB 旧构建产物，备份规则写进 `版本备份\说明.md`

用户 2026-12-07：同步交付目录与分享目录里的 `说明`/`校验文件`，删掉多余的备份版本，
并把备份规则说清楚。

- 两份同步：`说明.txt` ↔ `DSH-分享\安装说明.txt`、`SHA256SUMS.txt` ↔ `DSH-分享\SHA256SUMS.txt`
  逐字节一致（`196305E5…AD655` / `9D54FEE4…2A06D`），APK 与 tgz 两份哈希一致。
- 删掉 `dsh-remote\dist\` 里的历史产物：26 个 APK（0.4.26–0.4.51）+ 16 个旧 tgz
  （0.3.12–0.3.32），**约 1.87 GB**。这里注一个坑：`C:\Users\…\Documents\deepseek-harness\default-workspace\dsh-remote`
  是指向 `D:\AI项目\DSH-APK\dsh-remote` 的目录联接，所以「Documents 里那个 dist」就是仓库自己的
  `dist\`，别当成两处清理。现在只剩 `.gitkeep`、当前 profile 依赖的 `0.3.33.tgz` 和新的
  `SHA256SUMS.txt`。
- 插件目录备份 `.dsh-remote-harness-0.3.13/0.3.24/0.3.31.bak` 删除，只留上一版 `0.3.32.bak`。
- `版本备份\说明.md` 重写：旧版还在写「当前 0.4.25 / 插件 0.3.31」，和现实差了 30 多版，
  现在只写**规则**（交付 1 份 / 回滚 3 个 / 底包 1 对 / 旧构建不留）+ 当前 3 个备份的哈希 + 回滚步骤。

规则本身也补进 §0 第 1 步，避免以后只记得「3 个 APK」却把 dist 又堆回去。

### 14.121 App 0.4.62：表格里的文字选不中（漏了 `selectable`）

用户 2026-12-09：回答里的表格选不中文字，也就没法引用。

`components/chat/markdown.tsx` 的表格分支是手写的：表头 `<Text>` 和数据格 `<Text>`
都没写 `selectable`，所以只有普通段落 / 标题 / 引用块 / 列表能长按选中。补上之后，
表格同样能调出「复制 / 引用 / 全选」，`QuotableMessage` 的原生绑定也能找到这些
TextView，所以表格里的引用也一起好了。

顺带补了两处同类遗漏（都是正文，只是不在 markdown 里）：

- `tool-result.tsx` 的 `ToolResultOutput`（工具输出的 monospace 那段）；
- `command-row.tsx` 的指令返回文本。

**守住规则。** `markdown.test.mjs` 新增一例：扫 `markdown.tsx` 源码，每个
`<InlineSpans>` 往上最近的 `<Text` 必须带 `selectable`，否则测试失败并列出所在行。
以后新增块类型（比如脚注、定义列表）漏写会立刻被发现，而不是等用户反馈。

验证：App **583/583**、`tsc --noEmit` 0、`expo lint` 0。APK **0.4.62**
（75,551,834 B，SHA-256 `CA803CD5…E51F43`，config 0.4.62 / versionCode **160**，
bundle 6,087,040 B，只含 arm64-v8a）。插件未改（0.3.33）。`版本备份\` =
0.4.59/0.4.60/0.4.61；`_stage\` = 0.4.61 + 0.3.33；`DSH-分享\` 已同步。

### 14.122 App 0.4.63：下载进度条的连接方式用短名

用户 2026-12-09：问「所有连接方式的下载显示分别是什么」，并觉得有的太长。

0.4.56 起进度条用的是设置页那套全名，**卡片只有 320dp**，还要放文件名、进度、速率和
「取消」，「局域网直连」「Cloudflare 隧道」「localhost.run」明显挤（文件名被压到只剩
一两个字）。现在 `lib/download-route.ts` 加 `shortRouteLabel(route, fullLabel)`：

| 线路 | 设置页（全名） | 进度条（短名） |
|---|---|---|
| 同一 Wi-Fi | 局域网直连 | **局域网** |
| Tailscale | Tailscale | Tailscale |
| 樱花 frp | 樱花 frp | 樱花 frp |
| Cloudflare 隧道 | Cloudflare 隧道 | **CF 隧道** |
| localhost.run | localhost.run | **localhost** |
| ngrok / cpolar / natapp | 同名 | 同名 |
| 认不出的公网 | 公网 | 公网 |

认不出的一律照抄全名，不猜、不缩写成看不懂的东西。无障碍朗读也用短名（`routeText`），
读出来和眼睛看到的一致。

验证：App **584/584**（`download-route.test.ts` 新增 1 例覆盖七种情况，含「认不出就照抄」），
`tsc --noEmit` 0、`expo lint` 0。APK **0.4.63**（75,551,834 B，SHA-256
`888BD5EE…6F83A9`，config 0.4.63 / versionCode **161**，bundle 6,087,299 B，
只含 arm64-v8a）。插件未改（0.3.33）。`版本备份\` = 0.4.60/0.4.61/0.4.62；
`_stage\` = 0.4.62 + 0.3.33；`DSH-分享\` 已同步。

### 14.123 App 0.4.64：「自动删除无效会话」开关（离线档案）

用户 2026-12-09：设置里「持续下载全部对话」下面加一个「自动删除无效会话」，勾选后
自动删掉电脑上已经没有的对话，不用用户点「清理」。

**UI。** 「离线档案」右边「全部 ▾」的菜单里，`持续下载全部对话` 下面多一个
`MenuCheckboxItem`「自动删除无效会话」（`closeOnSelect={false}`，勾完菜单不关）。
勾上后正文提示改成「已开启「自动删除无效会话」…」，手动那行「N 个档案对应的对话
在电脑上已经找不到了 + 清理」不再出现。

**判定（保守，三重闸门）。** 新增 `lib/archive-orphans.ts` 的纯函数：

```ts
orphanArchiveIds({ archiveIds, sessions, connected, loading })
// 未连接 / 正在拉列表 / 列表为空 → 一律返回 []（不能把「还没拿到数据」当成「已删除」）
// 否则 = 有档案、但会话列表里没有这个 id
```

**触发时机。** store 里 `pruneOrphanArchives()`：

- `refreshSessions()` 成功之后（覆盖启动、下拉刷新、SSE 触发的刷新）；
- `refreshArchives()`（进设置页）之后；
- 刚打开开关时立刻跑一次。

`archiveJob` 正在跑时直接跳过，避免边下边删同一条。删完用 `archiveNotice()` 报
「已自动清理 N 个失效档案（对话在电脑上已不存在）」。

**开关持久化。** `lib/archive-follow.ts` 加 `archiveAutoDeleteOrphans()` /
`load…` / `save…`，键 `dshremote_archive_auto_orphans_v1`，默认关；和「持续下载全部」
各存各的，互不影响（测试里专门验了这一条）。

**顺带修。** `store.ts` 里 `archiveSetProjectFollow` 的注释被一个游离的 CR 拆成了两行
（`rows` 变成了 `ows`），编译不受影响但读起来像坏文件，已修回一行。

验证：App **592/592**（新增 `archive-orphans.test.mjs` 4 例：正常的孤儿、断网/加载中/
空列表都不动、列表里的不算、脏 id 忽略；`archive-auto-orphans.test.mjs` 4 例：默认关与
往返、读回、坏存储回退、与「持续下载全部」互不干扰），`tsc --noEmit` 0、`expo lint` 0。
APK **0.4.64**（75,555,930 B，SHA-256 `A69065C1…8B0C3A`，config 0.4.64 /
versionCode **162**，bundle 6,092,231 B，只含 arm64-v8a）。插件未改（0.3.33）。
`版本备份\` = 0.4.61/0.4.62/0.4.63；`_stage\` = 0.4.63 + 0.3.33；`DSH-分享\` 已同步。

### 14.124 App 0.4.65：勾选框摆出来、进已下载的对话先读本地档案、「待插入」变「已插入」

用户 2026-12-10（同一条消息里的四件事，外加一张截图）：

> 「这个自动删除无效会话最好还是弄一个比较明显的勾选框，不然注意不到。然后对于已下载的
> 会话，能不能做到进入后检测，如果无新内容或者新内容已经下载好了，那直接加载下载内容以
> 优化进入速度。可不可以这么做，如果可以就弄一下，如果并不会优化进入速度就算了。」

> 「还有离线存档多少个对话多少内存，显示不全，优化一下显示。22.5 后面还有那么多位置，
> 完全可以用上」

> 「已插入的对话提示应该是已插入，可是这边显示的还是待插入，而且电脑端那边已经显示我这边的
> 插入对话了，app 这边还没更新，更新有点慢」

**① 勾选框从菜单搬进卡片。** `chat/archive-settings.tsx`：`MenuCheckboxItem` 删掉，改成
卡片正文里一行 `Pressable`（`accessibilityRole="checkbox"`）：左边 20pt 方框（`border-2`
+ `rounded-md`，勾上时 `border-primary bg-primary` 叠 `CheckIcon`，颜色取
`useResolveClassNames('text-on-primary')`，深浅色主题各自可读），右边「自动删除无效会话」
+ 一行小字说明。判定逻辑一个字没改（仍是 `archive-orphans.ts` 的三重闸门）。

**② 优先本地档案。** 新增 `lib/archive-seed.ts` 的纯函数：

```ts
shouldSeedArchive({ entry, rowUpdatedAt, behind, archiveHostId, currentHostId })
// 全部满足才铺：有档案、events > 0、没被 SSE 标记「有新内容」、
// hostUpdatedAt 与 rowUpdatedAt **两个宿主时钟都已知**、档案不旧、同一台电脑
```

`store.ts` 的 `openSession()` 在 `set({ loading: true })` 之后 `void seedArchiveEvents(...)`：
读索引 → 判据 → `readArchive()`（`lib/archives`，本地 JSONL）→
`mergeEventLists(current.events, 档案事件)`（宿主事件优先）→ 写回 `current.events` +
`filterPendingByEvents`。**`loading` 保持 true**：它表示「宿主的快照还没到」，所以兜底
`fillFromHistory`、流式更新、审批、队列一切照旧；`applySnapshot` 的
`cursor: historyBoundary(events, snapshot.cursor)` 会自动落到档案最早那条 seq 上，
「加载更早」照常往回翻。宿主的快照先到（快路径）就直接放弃，不白合并一次。

为什么这条路快：实测这条对话的一页是 1.38 MB / 669 条，局域网直连往返 100+ ms、
樱花 frp 更慢；本地档案是一次文件读 + 一次 `JSON.parse` 循环。

**③ 「待插入」→「已插入」。** `lib/queue.ts` 新增 `QUEUE_INSERTED_LABEL`、
`LandedUser`、`insertedQueueItems(items, landed, previous)`、`queueItemInserted()`。
两条判据：先按 `itemId === data.id`（插件拿 inbox 的 `message.id` 当 itemId），认不出再按
**文字 + 时间**——注入那一刻的 `user/message` 有时只有 `source.rpcId`，两个 id 对不上，
消息已经在对话里、队列行还挂着「待插入」直到 turn/end，这就是用户说的「更新有点慢」。
`store.current` 多一个 `queueInserted: string[]`（`types.ts`），在 `applySessionEvent`
（user/message）、`refreshQueue()`、`applySessionState`（turn 帧整份换队列）三处收敛，
宿主摘掉的行标记自动作废。`chat/queue-strip.tsx`：命中的行写「已插入」、变淡、
**不再给「提前 / 改 / 撤下」**（已经进对话了，没什么可改可撤）。

**④ 统计不再截断。** 「离线档案」和「保存位置」两行原来都是 `width: 180` 的左组，
「3 个对话 · 22.5 MB」正好差几个字被省略号吃掉，右边却空着一大片。改成
`标签 + flex-1 右对齐的值 + 控件`，值贴着「全部 ▾」/「总量上限」，整行都用上。

验证：App **608/608**（新增 `archive-seed.test.mjs` 8 例：够条件、没档案、空档案、
有新内容、SSE 标记、缺任一宿主时钟、几百毫秒时钟差、跨电脑；
`queue-inserted.test.mjs` 8 例：按 id、按文字兜底、文字相同但时间更早不算、
空白差异、只标命中那一行、宿主还挂着时标记保留、宿主摘掉后标记作废、读取函数），
`tsc --noEmit` 0、`expo lint` 0。
APK **0.4.65**（75,564,122 B，SHA-256 `5C1796DA…413D2A`，config 0.4.65 /
versionCode **163**，bundle 6,098,623 B，只含 arm64-v8a）。插件未改（0.3.33）。
`版本备份\` = 0.4.62/0.4.63/0.4.64；`_stage\` = 0.4.64 + 0.3.33；`DSH-分享\` 已同步。

### 14.125 App 0.4.66：勾选框回二级面板、手机显示电脑端报错、队列改听 `agent/inbox/spliced`

用户 2026-12-10：

> 「我说了把自动删除无效会话做到二级面板里面去，你为什么要单独拿出来？」
> 「然后 app 无法显示电脑端报错，你可以做吗」
> 「待插入问题依然存在」

**① 勾选框回「全部 ▾」面板（修正 0.4.64/0.4.65 的来回）。**
0.4.64 把它做成 `MenuCheckboxItem` 塞进面板，用户说「注意不到」；0.4.65 我理解成
「挪到卡片正文」，那是多余的改动。这版按用户的原话：**留在面板里**，但换成新的
`MenuCheckRow`（`components/menu/menu.tsx`）：20pt 带 2pt 边框的方框挪到文字左边，
勾上整块变 `bg-primary` + 白勾（`text-on-primary` 解析出的颜色），`description`
写清勾上会发生什么，面板宽度 210 → 260 给描述留位置。`ItemBody` 因此新增
`leading`（优先于 `icon`）。`MenuCheckRow` 走的是和 `MenuItem`/`MenuCheckboxItem`
同一套 `useSlot` 注册，所以滑过时的高亮、`accessibilityRole="checkbox"`、读屏都一致。
卡片正文里那一份删掉。

**② 手机显示电脑端报错。** 先查真实日志（`~/.dsh/sessions` 里的
`session.v4.jsonl.zstd` 是按帧追加的 zstd，写了个按 RFC 8878 帧头切分 + 逐帧解码的
小工具才读出来）确认载体只有两类，且都不是 `error` 这种类型：

```json
{"type":"turn/end","data":{"turn":10,"reason":{"kind":"error","error":{"message":"429: {\"message\":\"…\",\"code\":429}","code":"RATE_LIMIT"}}}}
{"type":"llm/retry","data":{"retryId":"…","retry":2,"maxRetries":5,"delayMs":907,"failure":{"message":"429: …","code":"RATE_LIMIT"}}}
```

统计：`turn/end` 的 `reason.kind` 有 completed 1093 / error 120 / aborted 26 /
interrupted 3 / forked 1 / blocked 1；`llm/retry`（+`llm/retry-started`）296 次。
App 的 `transcript.ts` 以前把这两个类型走到 `default: break`，所以手机上什么都看不到。

新增 `lib/notice.ts`：`humanizeFailure()` 剥掉 `429: ` 前缀、解析外层 JSON、再取内层
`msg`（WorkBuddy 的中文原文就在那层），压空白、超 240 字截断；`failureParts()`；
`retryNotice()`；`turnEndNotice()`。`transcript.ts` 新增 item 类型
`{ kind: "notice", tone, title, detail?, code?, time }`、fold 状态 `retryIndex`
（同一个 `retryId` 的 5 次尝试共用一行，就地更新），并给 `turn/end` 补上
「这一轮失败 / 被拦下 / 被中断」——`completed`/`forked`/用户自己按的 `aborted`
不显示。渲染在 `components/chat/notice-row.tsx`（细边框一行，左侧警示图标，错误码跟在
标题后面，细节可选中复制），`message-list.tsx` 的 `renderItem` 与 `sameItem` 各补一条。

**③ 「待插入」改听宿主事件。** 0.4.65 猜的是「手机上出现这条消息就标已插入」，
但宿主**摘除 inbox 项**和**注入消息**之间有空窗，重读 REST 还能读到那一行，于是会停到
这一轮结束（用户的第二次反馈）。日志里其实有权威事件：

```json
{"type":"agent/inbox/spliced","data":{"target":"next-step","start":0,"removedCount":1,"inserted":[]}}
```

即「这一组里的第 `start` 条拿掉 `removedCount` 条、再插进 `inserted`」。新增
`lib/queue.ts` 的 `spliceQueueItems()` / `inboxQueueItem()`（读法照抄插件
`queueSnapshot()`：`message.id` + 文字块 + 图片块数 + `time`），`store.applySessionEvent`
里 `agent/inbox/spliced` 直接就地改队列——消息被注入时那一行当场消失；
`start` 越界就收到末尾（中途才打开会话时不丢新消息）。0.4.65 的「已插入」保留为
空窗里的兜底。

验证：App **625/625**（新增 `notice.test.ts` 9 例：HTTP 前缀+外层 JSON 剥离、纯文本、
坏 JSON 尾巴、截断、`failureParts`、`retryId` 共用一行、缺 `maxRetries`、失败轮、
completed/forked 不显示、用户停止不算错、blocked/interrupted；
`queue-splice.test.mjs` 8 例：注入后消失、插入成行、next-turn 在前、`start` 越界、
`removedCount` 超量、非 splice 负载、图片计数与文字拼接、脏插入丢弃），
`tsc --noEmit` 0、`expo lint` 0。顺手修了 `transcript.ts` 里 4 处游离 CR（把
`case "turn/end": {` 和下一行拆成了两半，和 0.4.64 修 `store.ts` 那次是同一类问题）。
APK **0.4.66**（75,572,314 B，SHA-256 `F0DBE80D…A06C37`，config 0.4.66 /
versionCode **164**，bundle 6,107,242 B，只含 arm64-v8a）。插件未改（0.3.33）。
`版本备份\` = 0.4.63/0.4.64/0.4.65；`_stage\` = 0.4.65 + 0.3.33；`DSH-分享\` 已同步。

**④ 别让刚消失的行复活。** 宿主摘 inbox 项和 `GET /queue` 返回之间有时间差，
重读一次会把刚消失的排队行又读回来。`store` 里加了 `inboxConsumed`：`spliced`
里没了的 id 记进这个集合，之后 `refreshQueue()` 与 turn 帧的队列都按它过滤；
换会话时清空。这样「插入 → 行消失」是单向的，不会再闪回一行「已插入」。

### 14.126 App 0.4.67：说明行删掉、两行对齐、排队行去掉「改」、「待插入」改成「下一步插入」

用户 2026-12-10 三条：

> 「自动删除无效会话的解释改短点，以后这类解释都改短点，我甚至觉得这里没必要加解释，
> 已经说的很清楚了。」
> 「离线存档右边的字和保存位置右边的字，做一下对齐好看一点，现在看着上下有点不对齐」
> 「你这个改提前，和待插入问题还是存在，还有为什么提前前面要加个改」

**① 说明行删掉。** `MenuCheckRow` 支持 `description`，但这个选项不再传——标签已经
说清。顺手把这条写进 `app/AGENTS.md` 的 UI rules：**解释文案默认不写**；真要写就
一行、≤ 20 字，不写「已开启…」这种复述当前状态的话。以后新增选项按这个来。

**② 两行右侧对齐。** 「离线档案」那行只有「全部 ▾」，「保存位置」那行是
「总量上限 + [2 GB ▾]」，两行各自让出自然宽度，值的右边缘就差了「总量上限」这几个字
（截图里差约 19pt）。改法：在 `保存位置` 那行的右侧块上 `onLayout` 量出它的宽度
（全卡片最宽的一组），存进 `rail`，「离线档案」行的右侧块用同一个宽度并
`alignItems: 'flex-end'` → 两行的值右边缘落在同一条竖线上。量出来之前按自然宽度显示，
一帧后对齐；宽度跟着系统字号变，不用写死 pt。

**③ 排队行去掉「改」。** 那是给「点这一行可以改」的静态提示，看着像个点了没反应的
按钮。删掉；点行本身仍然打开编辑窗口（只是不再写字）。

**④ 「待插入」→「下一步插入」。** 这一条先查了日志才改文案。把当前会话的
`session.v4.jsonl.zstd` 按帧解开，看同一批消息的完整时序（这台机器，2026-12-10）：

```
08:58:21 spliced next-turn start=0 inserted=1   bd5ef4bc   ← 排进队列（有「提前」）
08:58:26 spliced next-turn start=0 removed=1                ← 从下一条队列移出
08:58:26 spliced next-step start=0 inserted=1   bd5ef4bc   ← 绑到「下一步」
08:58:49 spliced next-step start=0 removed=1                ← 真正注入
08:58:49 user/message id=bd5ef4bc                            ← 对话里出现
```

也就是说 `next-step` 这一行会**真的等 23 秒**（等当前这一步跑完）。App 显示的是实话，
读起来却像「已经插进去了、显示没跟上」——用户连着两次当它是 bug。所以 0.4.66 的事件
修正保留（注入那一刻行消失），文案改成「下一步插入」，说清它在等什么。`queue.test.ts`
里那条断言跟着改。

验证：App **625/625**、`tsc --noEmit` 0、`expo lint` 0。
APK **0.4.67**（75,572,314 B，SHA-256 `895B8775…9DFD`，config 0.4.67 /
versionCode **165**，bundle 6,107,513 B，只含 arm64-v8a）。插件未改（0.3.33）。
`版本备份\` = 0.4.64/0.4.65/0.4.66；`_stage\` = 0.4.66 + 0.3.33；`DSH-分享\` 已同步。

### 14.127 App 0.4.68：报错写出「原因」（纯本地归类）；两行值改左对齐

用户 2026-12-10：

> 「圈起来这块改左对齐吧，总量上限改成上限，然后圈起来的地方右边就有空间了，就可以显示全了」
> 「然后你这边能识别到模型报错是什么原因吗，不花费 token 那种，如果可以直接做进 app 里，
> 这样 app 就能看到报错原因了」

**① 0.4.67 的对齐方案是错的。** 我按「右边缘对齐」做了 `rail`（量出「总量上限 + 芯片」
的宽度，两行共用），结果把值挤得更窄：「16 个对话 · 185.…」被省略号吃掉，
「总量上限」还和值叠在一起。这版按用户说的改：**值左对齐**、去掉 rail、去掉
`onLayout`。「离线档案」和「保存位置」都是四个字，值自然从同一条竖线开始；
「总量上限」缩成「上限」，让「保存位置」那行也多出约 26pt。中间空出来的位置全给文字，
所以统计不再被截断。

**② 报错原因（本地规则，不花 token）。** `lib/notice.ts` 新增：

```ts
failureReason(failure, nowMs): { label, recovery? }
recoverySeconds(text, nowMs) -> 秒      // retry_after / resumes in Ns / retry in Ns / 「将在 … 重置」
recoveryLabel(seconds) -> 「约 10 小时后恢复」
```

归类顺序（先认最常见的）：限流（429 / RATE_LIMIT / cooling / 频率限制）→ 余额不足 →
Key 无效或没有权限 → 没有权限 → 模型不存在 → 请求超时（TIMEOUT / timeout）→
网络不通（TRANSPORT / econn / socket / certificate）→ 服务端故障（SERVER / 5xx）→
返回了空内容（EMPTY_RESPONSE）→ 上下文超长 → 被内容策略拦下 → 未识别的错误。

渲染成：`⚠ 这一轮失败 · 限流，约 10 小时后恢复 · RATE_LIMIT`。最终失败才写恢复时间
（用户这时要判断「等还是换模型」）；`llm/retry` 那行只写原因，不写恢复时间——重试在
几秒后，写「10 小时后」会误导。数据全部来自本地事件里的 `code` 与 `failure.message`，
不额外请求、不调用模型，所以「不花费 token」。

验证：App **630/630**（`notice.test.ts` 从 9 例加到 14 例：`retry_after` 算出 10 小时、
中文「将在 … 重置」也认、九种原因各一条、最终失败带恢复时间、重试行不带），
`tsc --noEmit` 0、`expo lint` 0。
APK **0.4.68**（75,576,410 B，SHA-256 `658CA310…DCC8A`，config 0.4.68 /
versionCode **166**，bundle 6,111,600 B，只含 arm64-v8a）。插件未改（0.3.33）。
`版本备份\` = 0.4.65/0.4.66/0.4.67；`_stage\` = 0.4.67 + 0.3.33；`DSH-分享\` 已同步。

### 14.128 App 0.4.69：报错行两处说法统一（重试行也写恢复时间）

用户 2026-12-10 读了我上一版的说法没看懂：「重试那一行只写原因，不写恢复时间」
——他担心改错了位置（「你不会把模型检测里面的改了吧」）。

两件事：

1. **确认没改错位置。** 这一轮只碰了 9 个文件，全在对话与设置下载卡片里：
   `lib/notice.ts`、`lib/transcript.ts`、`lib/queue.ts`、`lib/queue-strip.tsx`、
   `components/chat/notice-row.tsx`、`components/chat/message-list.tsx`、
   `components/chat/archive-settings.tsx`、两个测试文件。`workbuddy*.ts`、
   `workbuddy-check.tsx`、`settings.tsx`、`panel.ts` 的最后修改时间仍是 2026-12-07，
   网关检测（WorkBuddy 看板）一个字没动。
2. **把区别去掉。** 原本 `llm/retry`（模型在重试，还没最终失败）只写原因、`turn/end`
   的 error 才写恢复时间；两种说法反而让人看不懂。现在两处都用
   `reasonText()`：`限流，约 10 小时后恢复`，`notice.test.ts` 里那条断言改成
   「重试行和失败行写同一句原因」。

验证：App **630/630**、`tsc --noEmit` 0、`expo lint` 0。
APK **0.4.69**（75,576,410 B，SHA-256 `80AA034B…49A750`，config 0.4.69 /
versionCode **167**，bundle 6,111,616 B，只含 arm64-v8a）。插件未改（0.3.33）。
`版本备份\` = 0.4.66/0.4.67/0.4.68；`_stage\` = 0.4.68 + 0.3.33；`DSH-分享\` 已同步。

### 14.129 App 0.4.70：离线档案上限可以自定义（0.05–32 GB），档位加到 8 GB

用户 2026-12-10：

> 「你的 apk 对话保存上限，能不能改成自定义的，而不是设置的，或者，把上限再拉高，
> 2g 我觉得还是太少了」

先把现状说清：**单条对话没有单独的存储上限**（0.4.45 起 `planAppend` 不再传单条上限），
`byteBudget` 就是「总量还剩多少」（`store.ts`：`archiveTotalLimit() - 已用`）。
所以长对话被「已截断」的真正原因是总量只有 2 GB 可选。

改法（`lib/archive-limit.ts` + `chat/archive-settings.tsx`）：

- 档位 100/200/500/1024/2048 → **200/500/1024/2048/4096/8192 MB**；
- 菜单最下面加 **「自定义…」**，打开一个小窗口（`WallpaperPlate` + `Modal`，和改排队消息
  那个同一个样式）：填 GB 数，可带小数（`3.5`、`3,5 GB` 都认），范围 **0.05–32 GB**，
  越界/乱填时保存按钮保持不可用（不会悄悄改成默认值）；
- 新增纯函数 `isArchiveLimitBytes` / `archiveLimitFromGbInput` / `archiveLimitGbText`，
  存储仍是 `dshremote_archive_limit_v1`（字节），启动读一次；
- 上限 `ARCHIVE_LIMIT_MAX_MB` 8192 → **32768**。

验证：App **635/635**（`archive-limit.test.mjs` 从 7 例加到 12 例：新档位、
GB 文本→字节、越界拒绝而不是夹回、窗口回填不带多余小数、自定义值存读往返），
`tsc --noEmit` 0、`expo lint` 0。
APK **0.4.70**（75,580,506 B，SHA-256 `3A85277A…951D167`，config 0.4.70 /
versionCode **168**，bundle 6,115,053 B，只含 arm64-v8a）。插件未改（0.3.33）。
`版本备份\` = 0.4.67/0.4.68/0.4.69；`_stage\` = 0.4.69 + 0.3.33；`DSH-分享\` 已同步。

### 14.130 App 0.4.71：上限 16/32 GB 两档、自定义不封顶、「无上限」真的贯通到底（顺手修了两个 bug）

用户 2026-12-10：

> 「选项再多一个 16g 和 32g，自定义有没有上限，我需要用户写多大就存多大，然后最后加一个
> 无上限的选项，你顺便验证一下软件能不能实现真正的无上限，不然到时候用户选了可是实际上
> 用不了就不行了」

**① 档位与自定义。** `ARCHIVE_LIMIT_CHOICES_MB` = 200/500/1024/2048/4096/8192/**16384**/**32768**；
`archiveLimitFromGbInput()` 只拦「认不出」和「< 50 MB」，上限改成
`Number.MAX_SAFE_INTEGER` 字节（≈8 PB，JS 数字的精确边界，不是产品限制）。

**② 「无上限」= `Infinity`，逐个闸门验证（不是写个 999）：**

| 闸门 | 位置 | Infinity 下 |
|---|---|---|
| 追加时的总量 | `planAppend` → `totalRoom = Math.max(0, Infinity - others)` | 全部通过（新增测试：3×500 KB 全收，`truncated: false`） |
| 快照字节预算 | `store.ts` `byteBudget = Infinity - 已用` | 无限（测试：`byteBudget: Infinity`） |
| 单次快照翻页 | `SNAPSHOT_MAX_PAGES = 120` | 选无上限时传 `maxPages: Infinity`（测试：150 页 / 1500 条整段收完） |
| 存储 | `String(Infinity)` = `"Infinity"`，`Number("Infinity")` = `Infinity` | 存得进读得回（测试：保存 → 重启读回 → 显示「无上限」） |
| 界面 | `formatArchiveLimit(Infinity)` | 「无上限」；自定义窗口留空不预填 |

**③ 验证过程里真的抓出两个 bug（都是有用户才看得见的那种）：**

1. `fetchSnapshot` 的字节判断是 `bytes >= budget`。`budget = Infinity` 时
   `Infinity >= Infinity` 为 **true** → 第一页就被判超限、整份快照空。改成
   `Number.isFinite(budget) && bytes >= budget`。
2. 翻到 `maxPages` 上限时**不标 `truncated`**：150 页的会话会静静只存前 120 页，
   界面还显示「已下载」，用户以为整段都在。现在用 `more` 标记「还有更早的内容没翻」，
   命中页数上限时置 `truncated: true`（测试：120 页上限下 `truncated: true`）。

验证：App **641/641**（新增 `archive-limit` 3 例：16/32 GB 档位、>32 GB 也收、
Infinity 存读往返；`archive-format` 2 例：Infinity 下 planAppend 全收、fitNewestLines 全留；
`archive-sync` 2 例：无上限放开页数上限、有上限时标截断），`tsc --noEmit` 0、`expo lint` 0。
APK **0.4.71**（75,580,506 B，SHA-256 `892CB015…12AF20`，config 0.4.71 /
versionCode **169**，bundle 6,115,831 B，只含 arm64-v8a）。插件未改（0.3.33）。
`版本备份\` = 0.4.68/0.4.69/0.4.70；`_stage\` = 0.4.70 + 0.3.33；`DSH-分享\` 已同步。

### 14.131 App 0.4.72：菜单顺序、自定义输入框、恢复默认的二次确认

用户 2026-12-10：

> 「无上限的位置我觉得放到 32g 后面更好点，自定义上线输入框里面不用写提示词，
> 自定义上线输入框里面的内容貌似可以上下移动，你再看看。所有的恢复默认和清空全部
> 这类按钮都要加一个二次确认避免误触」

1. **菜单顺序**：档位（含 16/32 GB）→ **无上限** → **自定义…**。自定义挪到最后一项。
2. **输入框**：删掉下面那行「最少 50 MB，上不封顶」的提示（按「解释文案默认不写」）。
3. **文字上下漂**：`TextInput` 原来只有 `py-2`，Android 上字体会跟着光标上下移。改成
   `height: 44` + `paddingVertical: 0` + `textAlignVertical: 'center'` +
   `includeFontPadding: false` + `multiline={false}`，光标固定在中间。
4. **二次确认**（都是红色 destructive + 左边取消）：新增三处 ——
   - 设置 → 下载 →「恢复默认」（忘记选好的文件夹，已存文件不受影响）；
   - 设置 → 外观 →「恢复默认颜色」；
   - 设置 → 连接 →「自定义线路顺序」窗口里的「恢复默认」。
   「清空全部」（离线档案）与「清空记录」（已下载）原来就有确认，这次逐个核对过；
   逐条「删除」、长按删背景（两级手势）也已经是防误触的。

验证：App **641/641**、`tsc --noEmit` 0、`expo lint` 0。
APK **0.4.72**（75,580,506 B，SHA-256 `45071C51…121C96`，config 0.4.72 /
versionCode **170**，bundle 6,116,332 B，只含 arm64-v8a）。插件未改（0.3.33）。
`版本备份\` = 0.4.69/0.4.70/0.4.71；`_stage\` = 0.4.71 + 0.3.33；`DSH-分享\` 已同步。

### 14.132 App 0.4.73：去掉 16 GB / 32 GB 两档；清理旧版本备份（省 288 MB）

用户 2026-12-10：

> 「16g 和 32g 选项还是删了吧，感觉没什么必要。用户默认还是 200mb，选择后再按用户
> 选择或者自定义的来」
> 「记得改相关的文件，然后把旧版本的备份可以清除了」

**① 档位回到六个。** `ARCHIVE_LIMIT_CHOICES_MB` = 200/500/1024/2048/4096/8192 MB
（16 GB、32 GB 删掉）。默认仍是 `ARCHIVE_TOTAL_LIMIT = 200 MB`；存过值就以存的为准
（`dshremote_archive_limit_v1`），要更大就用「自定义…」或「无上限」。
`archive-limit.test.mjs` 里那条断言跟着改：档位只到 8 GB，但 64 GB 这类自定义值照样
`normalize` 得进去。

**② 备份规则从 3 个改成 1 个。** 删掉 `版本备份\` 里的 0.4.69/0.4.70/0.4.71 和
`_stage\` 里的旧 APK，共 **288.3 MB**；只留上一版 0.4.72 供回滚。规则同步写进
`版本备份\说明.md` 与 §0 第 1 步，以后每版只滚动一个。

验证：App **641/641**、`tsc --noEmit` 0、`expo lint` 0。
APK **0.4.73**（75,580,506 B，SHA-256 `7B08624D…DD4C00`，config 0.4.73 /
versionCode **171**，bundle 6,116,316 B，只含 arm64-v8a）。插件未改（0.3.33）。
`版本备份\` = 0.4.72；`_stage\` = 0.3.33 tgz；`DSH-分享\` 已同步（两份哈希复核）。

### 14.133 App 0.4.74：上限调到比占用小——先确认再删；上限成为总占用的硬上限

用户 2026-12-10：

> 「如果我之前选择的存储上限为 2g，然后我的占用有 1g，后面如果我再次选择存储上限
> 选到了 500mb，那么软件会怎么处理，是弹出提示还是直接删」
> 「先弹出确认，等用户确认后再进行删除，然后关于删除的问题，包括以后遇到上限到顶
> 需要删除的时候，是怎么个删除法比较合适你觉得」

**① 改上限不再静默。** `chooseBytes()` 与 `saveCustom()` 走同一条路：新上限低于现有占用
（`archives` 合计字节）时不直接保存，先把删除名单摆出来 ——「删除 N 个离线档案？新上限
500 MB，现在已用 1.0 GB。将删掉最久没动的 N 个（620 MB），删完剩 400 MB。」左「取消」、
右红色「删除」。点删除才调 `archivePruneTo()`，删完再 `saveArchiveTotalLimit()`；取消则
上限和档案都不变。删在前、存上限在后：删失败就保留旧上限，不会「删了却没生效」。

**② 删法（`lib/archive-prune.ts`，纯逻辑，9 条测试）。** 四条规则：

1. `updatedAt` 最小的先删 —— 那是手机上最久没被写过的档案（每次快照/追加都会推进它）；
2. 同一毫秒先删**大的** —— 一次腾得够多，少删几个对话；
3. 删到**上限的 90%**（`pruneTarget`）就停：刚好压到上限的话，下一次追加立刻又撞截断；
4. `keep` 里的永不删（给「正在看的会话」预留），目标比总量大时一份都不删。

删**整份**，不截首部：截首部要重写整个文件、`firstSeq` 语义也会变，收益不值这个复杂度。

**③ 上限变成总占用的硬上限（真 bug）。** `planAppend` 的 `currentBytes` 曾被传成「本会话
已有的字节」，于是余量算成「上限 − **其它**档案」，总量能超出上限一整份档案（1 GB 上限
能被撑到 2 GB；只剩一个档案时它甚至永远撞不到上限）。三条追加路径
（`appendArchiveItems`、`incrementArchive`、`appendArchiveEntries`）现在一律
`currentBytes: 0` + `totalBytes: 总占用` → 余量 = 上限 − 总占用；快照路径本来就该扣掉将被
覆盖的旧字节，保持不变。两个输入的含义写进了 `planAppend` 的注释，免得再被改回去。

**④ 超限时给一条路。** 设置 → 下载 → 离线档案：占用 > 上限时多一行
「超出上限 520 MB，新的内容不会再存」+「清理」，`清理` 复用同一套确认框与删法。

**⑤ 两句过时文案。** 「离线档案已满（200 MB）」「单条对话超过 8 MB」是上限可调之前写死的；
现在报 `formatArchiveLimit(archiveTotalLimit())`（`markArchiveTruncated` 与新增的
`archiveFullNotice` 统一）。另一处：余量为 0 时 `fetchSnapshot` 会先拉回一整页再裁成 0 条，
界面显示「这个对话还没有内容」——`runFullSnapshot` 现在先判 `budget <= 0` 直接报满。

验证：App **650/650**（新增 `archive-prune.test.mjs` 9 条：90% 目标、最旧先删、同刻删大的、
`keep` 不删、删不干净时 `enough:false`、坏候选不抛错），`tsc --noEmit` 0、`expo lint` 0。
APK **0.4.74**（75,588,698 B，SHA-256 `5CBDCA81…F6704C`，config 0.4.74 /
versionCode **172**，bundle 6,121,994 B，只含 arm64-v8a）。插件未改（0.3.33）。
`版本备份\` = 0.4.73（0.4.72 已删）；`_stage\` = 0.3.33 tgz；`DSH-分享\` 已同步
（两份哈希复核、两份说明逐字节一致、均无 BOM）。

### 14.134 App 0.4.75：改上限 / 满仓都不自动删（删除权交给用户）

用户 2026-12-10（看过 0.4.74 之后）：

> 「关于上限满了，还是不要自动删了吧，把删除权给用户，包括把上限改小碰到已经超过
> 上限的情况，也是把删除权留给用户，上限满了只是不下载新的而已。」

改动很小，是把 0.4.74 那套「改上限 → 弹确认 → 删完再存上限」拆掉：

1. `chooseBytes()` / `saveCustom()` 只做一件事：存上限、刷新显示。调到比现有占用小也
   照存 —— 不弹窗、不动档案；
2. 「超出上限 520 MB，新的内容不会再存」+「清理」这一行保留，它是**唯一**入口，而且点
   下去还要再确认一次（名单 + 腾出/剩余），不点就什么都不发生；
3. `archivePruneTo()` 只由「清理」调用，`lib/archive-prune.ts` 的删法不变（最久没动先删、
   同刻删大的、删到上限 90%）；
4. 满仓语义没变：`planAppend` 放不下 → 标 `truncated`、停持续、提示「离线档案已满
   （实际上限）」，已有内容一条不动。

验证：App **650/650**、`tsc --noEmit` 0、`expo lint` 0。
APK **0.4.75**（75,584,602 B，SHA-256 `70A3BB96…B0DED1`，config 0.4.75 /
versionCode **173**，bundle 6,121,262 B，只含 arm64-v8a）。插件未改（0.3.33）。
`版本备份\` = 0.4.74（0.4.73 已删）；`_stage\` = 0.3.33 tgz；`DSH-分享\` 已同步。

### 14.135 App 0.4.76：清理改成「按文件夹自己勾」，底部实时算已选/剩余

用户 2026-12-10：

> 「清理应该也要让用户自己选清理什么对话，而不是软件给用户决定，对话的分类就按
> 文件夹来，就跟正常看文件夹对话是一样的，勾选的清除即可，也要有个自动计算，
> 让用户能看见清除勾选了多少内存，清除这些内容剩下的总共有多少内存，你做完截图后
> 自己看看效果」

0.4.74/0.4.75 的「软件自己按最久没动挑几个删」被整体换成用户挑选，`lib/archive-prune.ts`
与其 9 条测试一并删掉（不再有「软件替用户决定」的代码）。

**① 新页面 `app/archive-cleanup.tsx`**（`_layout.tsx` 里注册 `archive-cleanup`）：

- 顶部沿用 `ScreenFrame` + `ScreenTitle`：标题「清理离线档案」，副标题「已用 925 MB ·
  上限 400 MB」；
- 主体按文件夹列卡片，**和会话列表同一批分组**：`lib/archive-cleanup.ts` 直接复用
  `projects.ts` 的 `groupSessionProjects()`，所以项目 id、顺序、名字都一致；
- 文件夹行：勾选框（= 全选/取消这一组，勾了几条显示半选横杠）、文件夹图标（展开/合上）、
  名字、`N 个 · 620 MB`、chevron；点名字折叠/展开；
- 对话行：勾选框 + 标题 + 体积（`tabular-nums`），组内按体积从大到小；
- 只列**有档案**的对话；电脑上已找不到的档案单独一组「电脑上已找不到」放最后；
- 底部固定两行：`已选 4 个 · 710 MB` / `删完剩 215 MB`（超上限变红），下面是
  `删除 N 个`（0 个时灰色、文案「勾选要删的对话」）。点它仍要过一次 `Alert` 确认。

**② 合计是纯函数**：`cleanupTotals(groups, selected)` → `{count, bytes, total, remaining}`，
`groupFullySelected` / `groupPartiallySelected` 决定文件夹那个框的三种状态。

**③ 勾选框抽成共用件**：`components/common/check-box.tsx`（20pt、border-2、勾上 primary
实心 + 白勾，新增 `mixed` 半选横杠），`menu.tsx` 里原来那个私有 `CheckBox` 删掉改为引用，
两处尺寸颜色从此只有一个来源。

**④ 入口**：设置里「超出上限」那行的「清理」改为 `router.push('/archive-cleanup')`；
「全部 ▾」菜单加一条「清理离线档案…」（没超上限也能进）；`archivePruneTo()` 动作与
「删到 90%」的逻辑一起删除。

**⑤ 顺手对齐**：文件夹那个勾选框不加 `p-1`，热区靠 `hitSlop`，于是它和下面每行左边的
方框落在同一条竖线上（差 4dp 会看得出来）。

验证：App **648/648**（新增 `archive-cleanup.test.mjs` 7 条：分组沿用会话列表、空组跳过、
组内按体积排、失效档案单独一组不混入、`cleanupTotals` 三条、文件夹三种勾选状态、坏档案
条目忽略），`tsc --noEmit` 0、`expo lint` 0。
APK **0.4.76**（75,592,794 B，SHA-256 `17B23729…042AAB`，config 0.4.76 /
versionCode **174**，bundle 6,129,097 B，只含 arm64-v8a）。插件未改（0.3.33）。
`版本备份\` = 0.4.75（0.4.74 已删）；`_stage\` = 0.3.33 tgz；`DSH-分享\` 已同步。

界面效果图（不是真机截图：这台机器没有 Android SDK / 模拟器，也没有 react-native-web，
所以用 `.build/preview-cleanup.py` 按 theme.css 的颜色 + 真实 dp + 真实文案画 1:1 预览，
并用真字体量过每一行宽度）：`.build/preview-cleanup.png`（勾了 4 个）、
`.build/preview-cleanup-empty.png`（一个都没勾）。两页均无文字溢出。

### 14.136 App 0.4.77：勾选/开关/单选的纯色块全部改成描边 + 染色；「所有页面适配背景」写进 AGENTS.md

用户 2026-12-10：

> 「不是说不允许纯色的东西了吗，为什么离线档案的自动删除无效会话的勾选和清理离线档案
> 页面的勾选都是纯色的，你再检查检查还有没有什么纯色的没改的，然后所有页面适配背景
> 这条看看有没有在项目文件夹的记忆里面，没有就补上」

**① 整个仓库扫了一遍 `bg-*`**，把「≥ 20pt 的实心色块」全部换成描边 + 15% 染色，
勾/点用 `text-primary`：

| 位置 | 改成 |
|---|---|
| `components/common/check-box.tsx`（菜单「自动删除无效会话」、清理页、线路顺序弹层共用） | `border-primary` + `bg-primary/15` + primary 勾；半选横杠也用 primary |
| `components/checkbox/checkbox.tsx`（beUI 多选，审批卡片用） | `activeFill` → `bg-primary/20`，边框色改 resolve `bg-primary`，勾色 `text-on-primary` → `text-primary` |
| `components/appearance/toggle.tsx`（外观的两个开关） | 轨道 `border-primary bg-primary/15`（关：`border-border-strong bg-foreground/5`），滑块仍是实心圆点 |
| `components/common/background-toggle.tsx`（每个页面右上角） | 实心 16pt 圆 → 描边圆 + 中间 `size-1.5` primary 点 |
| `chat/beautiful/task-rows.tsx`（任务清单已完成/已取消的 24pt 圆） | `border-success bg-success/15` / `border-muted bg-muted/15`，勾/叉同色 |
| `chat/beautiful/approval-card.tsx`（单选圈） | 选中 `border-primary bg-primary/15` + `size-1.5` primary 点 |

**② 保留的实心（写进规则，便于以后判断）**：按钮本体（`AppButton`/beUI `Button`）、
≤ 8pt 的状态圆点、控件自己的滑块/手柄（≤ 20pt 圆）、细进度条填充（≤ 2pt）、
`black/xx` 遮罩与全屏图片查看器 —— 这些不是「往壁纸上盖贴纸」。

**③ 页面背景**：`app/*` 里只有 `pair.tsx`（深链中转页）例外 —— 它只做跳转，空白页
直接铺 `bg-background`，那一瞬间不跟壁纸。现在补上 `ScreenBackdrop`；其余页面本来都走
`ScreenFrame`（`session/[id].tsx` 自带 `ScreenBackdrop`，因为有自测头/脚）。

**④ AGENTS.md（项目记忆）** 加了三条 `UI rules`：
- **Every screen sits on the wallpaper**：每个路由必须用 `ScreenFrame` 当外壳，不许自己铺
  `bg-background` / 图片 / 纯色；
- **No solid colour patches over the wallpaper**：选中一律描边 + `/15` 染色，
  勾选框统一用 `components/common/check-box.tsx`，开关/进度轨道同理，并列出允许的实心；
- 共享勾选框这条与原来那条 `WallpaperPlate` 规则并列，二级窗口的规则不变。

验证：App **648/648**、`tsc --noEmit` 0、`expo lint` 0。
APK **0.4.77**（75,596,890 B，SHA-256 `6D0C6610…3CAE323`，config 0.4.77 /
versionCode **175**，bundle 6,130,191 B，只含 arm64-v8a）。插件未改（0.3.33）。
`版本备份\` = 0.4.76（0.4.75 已删）；`_stage\` = 0.3.33 tgz；`DSH-分享\` 已同步。
界面效果图 `.build/preview-cleanup.png` 已按新样式重画（描边 + 淡蓝底），无文字溢出。

### 14.137 App 0.4.78：会话行的角标改到第二行，对话名不再被挤掉

用户 2026-12-10（附一张会话列表截图）：

> 「还有一个问题，像这种提示太多的会挤掉前面的对话名，能不能把提示过多的时候改成两行，
> 这样有地方放」

截图里三个角标（待你回答 / 已下载 · 17.1 MB / 运行中）和标题抢宽度，标题只剩一个「新」，
时间「9 分钟前」被压成竖排。原因是会话行是**一行 flex**：

```
[图标 16] [flex-1 标题+时间] [待你回答] [已下载…] [运行中] [箭头 14]
```

`flex-1` 让标题先让步，三个角标一共 ~240dp，在 393dp 宽的机器上把中间挤到只剩几十 dp。

改成：中间列 = 标题（`numberOfLines={2}`）+ **第二行**「时间 + 角标」，
第二行 `flex-row flex-wrap`：

```
[图标] 新功能：离线档案删到上限以内            >
       9 分钟前  [待你回答] [已下载 · 17.1 MB] [运行中]
```

- 393dp 宽：时间 52 + 三个角标 ~240 + 间距 ~24 ≈ 316dp，一行放得下；360dp 的机器上
  「运行中」会自动落到第三行，标题始终不被压缩；
- 没有角标的对话仍只有「标题 + 时间」两行，和以前完全一样；
- 文件夹标题行只有「待你回答 / 运行中」二选一 + 草稿，最多两个角标，保持原样。

`.build/preview-session-row.py` 画了之前/之后对比图（`.build/preview-session-row.png`），
用真字体量过：新布局无溢出。

AGENTS.md 顺手加了一条 `Badges never steal the title's line`：时间 + 角标放第二行、
`flex-wrap`，标题整行只属于标题；新的列表行照这个来。

验证：App **648/648**、`tsc --noEmit` 0、`expo lint` 0。
APK **0.4.78**（75,596,890 B，SHA-256 `091208D8…122B26`，config 0.4.78 /
versionCode **176**，bundle 6,130,769 B，只含 arm64-v8a）。插件未改（0.3.33）。
`版本备份\` = 0.4.77（0.4.76 已删）；`_stage\` = 0.3.33 tgz；`DSH-分享\` 已同步。

> 用户随后说「不用截图了」：以后默认不画 `.build/preview-*.png`，布局用 typecheck /
> lint / 测试 + 代码里的 dp 数值核对就够了。这条已写进 `app/AGENTS.md`
> （Don't produce UI mock screenshots unless asked）。

### 14.138 App 0.4.79：自己发的消息有时是空气泡（重进会话才有字）

用户 2026-12-10（截图 + 「为什么会出现我这边对话框没显示内容的情况，但是重新进一次
会话就正常了」）：气泡大小是对的（里面该有 3 行字的高度），但一个字都看不见，重新进一次
会话就正常。

**① 先证明数据侧没问题。** 把那条会话的日志解开跑一遍真实的 `buildTranscript`：

```powershell
node .build/decode-session.mjs <session.v4.jsonl.zstd> .build\session.jsonl   # 多 frame zstd 拼接
node .build\check-transcript.mjs .build\session.jsonl                        # 用 app 的 load-source 跑真代码
```

20:26:12 / 20:27:10 两条 `user/message` 在 transcript 里分别是 140 / 36 个字，`images=null`
——数据、去重、投影都正常。所以是**渲染**丢的，不是事件丢的。

**② 渲染路径只有一处是自己发的消息独有的：** `QuotableMessage` 的原生选择视图
（`requireNativeView('DshVoice')` → `MessageSelectionView`，为「选中→引用」提供系统
菜单）。它写死了 `style={{ width: '100%' }}`：

- 助手消息的父容器宽度是确定的（整列），百分比正常解析 → 一直没问题；
- 自己发的气泡是「按内容撑开 + `max-w-[86%]`」，百分比宽度在这里绕回内容宽度本身，
  Yoga 第一趟可能解析成 0 宽；原生 `FrameLayout` 于是把子 `TextView` 裁掉 ——
  高度还是按文字算出来的，所以只剩一个空壳。重新进会话会重新测量一次，就成了
  「重进就好」。

**③ 改法：** 去掉那个 `width: '100%'`，让原生视图按内容测量（宽度本来就由气泡的
`max-w` 约束）。`enabled` / `quoteEnabled` 两个 prop 不动，「引用」照旧。

如果之后还复现，下一步是彻底不让自己的消息走原生选择视图（退回系统自带的选择菜单，
引用改由「引用这条消息」按钮提供）。

验证：App **648/648**、`tsc --noEmit` 0、`expo lint` 0。
APK **0.4.79**（75,596,890 B，SHA-256 `70DE7B87…409295`，config 0.4.79 /
versionCode **177**，bundle 6,130,753 B，只含 arm64-v8a）。插件未改（0.3.33）。
`版本备份\` = 0.4.78（0.4.77 已删）；`_stage\` = 0.3.33 tgz；`DSH-分享\` 已同步。

排查脚本留在 `.build/`：`decode-session.mjs`（多 frame zstd → JSONL）、
`inspect-user-events.mjs`（按时间窗口列 user/assistant 事件）、`check-transcript.mjs`
（用真实事件跑 `buildTranscript`）。

### 14.139 App 0.4.80：离线档案只存「看得见的东西」（22 MB → 0.15 MB）

用户 2026-12-10（先问了三块各占多少，看到数字之后）：

> 「正常的对话反而是隐藏起来的部分比图片都占内存，那能不能把 app 改为不下载隐藏的部分…
> 这种类型的（文件/附件）还是不下载，这样行不行」

**① 先量清楚。** 解开真实会话跑 App 自己的投影（`.build/hidden-shown.mjs`）：

| | 这个对话（DSH-APK） | AI剪辑 |
|---|---|---|
| 默认看得见的文字 | 0.10 MB（你 5,404 字 + 我 50,296 字） | 0.09 MB |
| 思考过程 | 4.84 MB（22%） | 3.93 MB |
| 工具调用 / 输出 | 11.08 MB（51%） | 8.01 MB |
| 从不显示的内部数据 | 5.82 MB（注入上下文、流式副本、`dt`、事件外壳） | 4.33 MB |
| 合计 | 21.84 MB | 16.37 MB |

**② 改法：`trimEventForArchive()`（`lib/archive-format.ts`，纯函数，在脱敏之前跑）。**
档案里只保留：

- `user/message` —— 且只要 `source.kind === 'user'`（用户自己打的字）；每轮注入的
  `runtime-context` / `time-context` 不存；
- `assistant/message` —— 只留 `message.content` 里的 `text` / 图片块，
  `reasoning` / `tool-call` 整块丢掉，`data.stream` 也丢掉；**只有工具调用、没有正文的
  那一步连事件都不存**；
- `turn/start` / `turn/end` —— 很小，但离线回放要靠它们画每轮分隔与耗时。
- 其它（`tool/*`、`command/*`、`job/*`、`step/*`、`request/header`、approval、todo…）
  一律不存。文件 / 附件仍然只留一行 `[文件] 名字`（用户 2026-12-05 的规则不变）。

**③ 实测效果**（同一批事件重新过一遍新口径）：

| | 改前 | 改后 |
|---|---|---|
| 这个对话 | 21.84 MB（9935 条事件） | **0.15 MB（166 条）** |
| AI剪辑 | 16.37 MB（6281 条） | **0.18 MB（197 条）** |

**④ 代价（写清楚）**：离线回放里不再有思考块和工具卡片 —— 打开「显示思考与工具细节」
也看不到了，要看这些得上电脑。旧档案不变（还带着），新下的才瘦。

**⑤ 还没做的一步**：图片目前只存附件引用（0.01 MB），断网看不到图；要让离线看图
得把 `/v1/attachments/:id` 的字节取下来内联进档案（加上 base64 膨胀后这个对话约
0.15 + 3.9 ≈ 4 MB）。这一步要新开一条网络路径 + 真机验证，留到下一个对话做。

验证：App **649/649**（`archive-format` 重写/新增 3 条：软件丝/工具/流式副本不进档案、
只有工具调用的一步整条不存、注入上下文与工具事件不存而 turn 边界保留；`archives`
的回放测试改成「砍完还能渲染成聊天记录」），`tsc --noEmit` 0、`expo lint` 0。
APK **0.4.80**（75,596,890 B，SHA-256 `DAD731BE…2B5CBC`，config 0.4.80 /
versionCode **178**，bundle 6,132,465 B，只含 arm64-v8a）。插件未改（0.3.33）。
`版本备份\` = 0.4.79（0.4.78 已删）；`_stage\` = 0.3.33 tgz；`DSH-分享\` 已同步。

### 14.140 App 0.4.81：离线档案把「消息里实际显示的图片」下载进来（断网也能看图）

§14.139 的「⑤ 还没做的一步」就是这一版：0.4.80 把看不见的东西砍掉之后，图片只剩一条
`attachmentId` 引用（0.01 MB），断网打开档案看到的是「图片暂不可用」。

**① 只取正文里的图，而且只在「这一批事件真的会进档案」时取。**
`archiveImageIds(events)`（`lib/archive-format.ts`，纯函数）先把每条事件过一遍
`trimEventForArchive()`，再从**留下来的**正文里挑 image 块：所以工具输出里的截图、
思考里的图**结构上不可能**被下载（它们连事件都不进档案），文件 / 附件也照旧只留
`[文件] 名字`。块里已经自带 `data` 的（同步事件偶尔会带）跳过。两种真实形状都认：
块上的 `attachmentId`、以及手机附图事件用的 `attachment.attachmentId`。

**② 取字节单独一个文件。** `lib/archive-images.ts`：

| 函数 / 类型 | 作用 |
|---|---|
| `attachmentUrl(baseUrl, id)` | `baseUrl + /v1/attachments/ + encodeURIComponent(id)`，和 `user-message-row.tsx` 拼的一样（`sha256:` 的冒号必须 encode） |
| `attachmentReader({ baseUrl, token, transfer? })` | 一张图 → `{data, mediaType}`；走 `File.downloadFileAsync`（原生下载）+ `file.base64()`，临时文件在 `Paths.cache/archive-images/`，读完即删。`transfer` 是可注入的缝，node 测试不需要原生模块 |
| `fetchArchiveImages(ids, read, { cache, signal, concurrency })` | 去重、限并发（3）、单张容错、可取消；结果写回调用方给的 `cache` |
| `sniffImageMediaType(base64)` | PNG / JPEG / GIF / WEBP 头（块里没写 mediaType 时兜底，认错类型图就不显示） |

为什么不用 `fetch()` + `arrayBuffer()`：那要把几 MB 的字节串搬进 JS 堆再自己编码；
原生下载 + 原生 base64 只是**借用了「保存到手机」那条已经验证过的原生接口**，目的地和
界面都不共用 —— 下载目标是 `Paths.cache/archive-images/` 的临时文件，读完 `base64()` 立刻删，
真正的字节进对话的离线档案 `Paths.document/archives/<sessionId>.jsonl`。所以这几张图
**不进**设置里选的下载位置、不进分享面板、不写下载历史、不弹保存进度条、也不出现在
「已下载」列表里；它们只算档案字节（受同一个总量上限管）。

**③ 字节要真的计进「账」。** `toArchiveLines(events, images)` 才把 base64 放进 image 块的
`data` 字段（裸 base64，渲染层自己加 `data:` 前缀），于是这一行的 `bytes` 就是真实
落盘字节。`archive-sync.ts` 的两个入口都多了一个 `images?: ArchiveImageResolver`：

- `fetchSnapshot`：**每翻一页**就把这一页的图取回来再量字节，`byteBudget` 才不会被图片
  悄悄撑破；最后一页合并后重算一次（同一个 cache，不会重下）。
- `fetchIncrement`：增量补齐新出现的图（点「下载新内容」走这条）。
- store 的实时追加（`follow` 模式下 SSE 事件顺手入档）也走同一个 resolver。

取图失败 / 宿主上已删 → 那一张只有引用（界面照旧「图片暂不可用」），整份档案不受影响。

**④ 顺手修掉一个自己引入的顺序问题。** 实时追加现在要等网络（取图），两个事件批次并发
时后到的可能先落盘，`appendArchiveEntries` 会按 `seq <= lastSeq` 把先到的那条当成旧内容
丢掉 —— 用户刚发的截图就没了。所以一条会话的实时追加改成按到达顺序排队
（`archiveAppendChains`），取图也在队里。`tsc`/测试都没法发现这个，靠读代码发现。

**⑤ 实测**（`node .build/archive-images-check.mjs .build/session-dsh-apk.jsonl [--inline]`，
真实 9,935 条事件的会话）：

| | 0.4.80（只有引用） | 0.4.81（图片内联） |
|---|---|---|
| 档案行数 | 166 | 166 |
| 正文里的图 | 16 张 / 3.74 MB（都是用户消息） | 16 张全部下载 |
| 档案字节 | 0.15 MB（159,169 B） | **5.14 MB（5,393,292 B）** |
| 回放里带图的消息 | 13 条，带字节的 **0** 条 | 13 条，带字节的 **13** 条 |

也就是说 base64 膨胀与估算一致（0.15 + 5 ≈ 5.1 MB）；`planAppend` 的总量上限、
「已截断」标记、清理页的占用数字全部照旧生效（图片字节就是档案字节）。代价写清楚：
**长对话的档案会明显变大**（一张 400 KB 的截图约 0.5 MB），要省空间就在清理页删。

验证：App **664/664**（新增 15 条：`archive-format` 2 条——只挑会进档案的图/去重/已有字节
跳过、内联后文件仍只有占位；`archive-images` 8 条——URL 编码、类型嗅探、去重、cache
命中、单张失败、取消、并发上限；`archive-sync` 4 条——快照内联并计字节、图片超预算仍
截断、取图失败不拖垮档案、增量也取图；`archives` 1 条——写盘后 `buildTranscript` 能拿到
`images[0].data`，断网回放真的看图），`tsc --noEmit` 0、`expo lint` 0。
APK **0.4.81**（75,609,178 B，SHA-256 `684387E9…6DD2D`，config 0.4.81 /
versionCode **179**，bundle 6,145,247 B，entries 1322，只含 arm64-v8a；底包用的是
0.4.80 + `-ManifestVersionFrom 0.4.80`，bundle 在 APK 里与导出的 `.hbc` 逐字节一致）。
插件未改（0.3.33）。`版本备份\` = 0.4.80（0.4.79 已删）；`_stage\` = 0.3.33 tgz；
`DSH-分享\` 已同步（APK / 安装说明 / SHA256SUMS，两份校验值都对上）。
没有界面改动 —— 这回连 `.build/preview-*.png` 都没画（用户 2026-12-10：「不用截图了」）。

### 14.141 App 0.4.82：上限调大以后「已截断」不再永久；安装包 versionCode 真的跟着涨

用户 2026-12-10 报了两件事，第二件事顺带把第一件也带出来了：

> 「我设置的内存上限是4g，但是实际上下到196.8mb后就不继续下载了，是不是实际上
> 根本没改过来存储上限」
> 「这种临时的修补方式是没啥效果的，大不了我重装apk」（要求直接把 versionCode 改对）

**① 「已截断」是永久的 —— 这才是「改了上限也不动」的原因。**
上限本身没读错：`archiveTotalLimit()` 一直是用户设的 4 GB。坏在 `truncated` 这个标记：
`markArchiveTruncated()` 在旧上限（200 MB）下把档案标成 `truncated: true` + `mode: 'snapshot'`，
之后 `appendArchiveItems()`、`catchUpArchive()`、`archiveCatchUp()`、兜底扫描全都
**先看这个标记再看上限**，于是调大上限一点用都没有。196.8 MB 正是旧 200 MB 上限的
残留（最后一批放不下就停在那儿）。

改法（新纯函数 `archiveTruncationLifted(entry, totalBytes, limit)`，`lib/archive-format.ts`）：

| 位置 | 行为 |
|---|---|
| `hydrateArchives()` | 读完索引就撤掉「现在放得下」的截断标记（开 App / 进设置页都走这里） |
| `appendArchiveItems()` / `catchUpArchive()` | 见到 `truncated` 再看一眼上限，放得下就先撤标记再继续 |
| `actions.setArchiveLimit(bytes)`（新） | 设置页改上限走这个 action：调大时撤标记，**持续下载还开着**的档案自动接回持续并补新内容（只补 `seq > lastSeq`，不整段重下） |

设置页 `archive-settings.tsx` 的 `chooseBytes()` 改成调这个 action（以前直接写存储）。
想补回当时被丢掉的历史，仍然是那条对话菜单里的「重新下载完整对话」。

**② versionCode 一直停在 24（真·根源，早该修）。**
`patch-apk.ps1` 每版只改 **Expo 配置**里的 versionCode（178 → 179 …），Android 读的是
**清单**里的 `android:versionCode`，而它从作者 0.1.24 那个壳继承下来之后就是 24、从没动过。
后果：每版在系统看来都是「同版本号重装」——有的 ROM 直接拒装（用户这次先遇到的是下载
不完整，但换机/换 ROM 迟早踩），装过更高 versionCode 的包时更是降级安装、必定失败。

改法：`patch-apk.ps1` 新增 `-ManifestVersionCode <int>`，把 AXML 里那条 INT 属性的
4 个字节原地换掉（不移动任何偏移，签名随后重做）。字节级解析放在
`tools/dev/bump-axml-version-code.mjs`（node），脚本只负责把改好的字节写回 APK：

- 在字符串池里找 `versionCode` 的下标；
- 按属性记录 `[ns][name][rawValue=0xFFFFFFFF][size=8][res0=0][type=0x10][data]` 找唯一一处
  （`name` 是 `android:versionCode`，所以 ns 是 android 命名空间的下标、不是 0xFFFFFFFF，
  这一点和 `versionName` 的 UTF-16 字符串替换完全不同）；
- 只允许往大改（Android 拒绝降级），改完打印 `versionCode: 24 -> 180`。

**踩到的坑（写进脚本注释，别再踩）**：PowerShell 5.1 把无 BOM 的 `.ps1` 当 ANSI 读，
脚本里放中文注释会被解成乱码，个别乱码字符会让「注释吃掉下一行代码」——第一次跑就
表现为 `$poolType` 莫名是空、第二次是 `$inXml` 为空。现在 `patch-apk.ps1` **保持纯 ASCII**，
新增逻辑的中文解释一律留在文档和 `.mjs` 里。

验证：App **666/666**（新增 2 条：`archive-format` 的 `archiveTruncationLifted` 全表；
`reliability` 里按用户现场造一份「196.8 MB + truncated」的档案，断言 200 MB 时仍截断、
调到 4 GB 后标记被撤掉而字节/模式不变），`tsc --noEmit` 0、`expo lint` 0。
APK **0.4.82**（75,617,370 B，SHA-256 `CE7B750D…11CCF7`，**清单 versionCode 180** /
versionName 0.4.82，config 0.4.82 / versionCode 180，bundle 6,152,179 B，entries 1322，
只含 arm64-v8a；与 0.4.81 的清单只差 versionName 末位 + versionCode 两个字节；签名仍是
`A8552AC1…DC952`，和之前所有版本同一张证书）。插件未改（0.3.33）。
`版本备份\` = 0.4.81（0.4.80 已删）；`_stage\` = 0.3.33 tgz；`DSH-分享\` 已同步。
**注意**：从 0.4.82 退回 0.4.81 是降级安装，Android 会拒绝；回滚得先卸载（会删私有目录
里的档案，先导出）。没有界面改动，也没画效果图。

**⑥ 口径陷阱：算「全部下载」的体积，集合必须是 App 会列出的那些会话（2026-12-10 犯过一次）。**

我按 `~/.dsh/sessions/**/session.v4.jsonl.zstd` 扫了磁盘上**全部 77 个**会话，算出「含图 159.95 MB」；
用户清空重下后手机上只有 **58.8 MB**。差出来的全是**已归档**的对话 —— App 列不出来，自然也下不到。
正确的集合是：

```
App 列表 = DSH workspace 里的 sessionIds − archivedSessionIds
         （~/.dsh/storages/workspace.json 的 tables.workspaces / global.archivedSessionIds；
           插件 plugin/src/dsh/bridge.mjs 的 listSessions 也是这么过滤的）
```

按这个口径重算：**18 个会话（17 个有内容）/ 88 张图 / 41.60 MB 原图 → 档案 58.84 MB**
（文字只有 2.04 MB，其余 56.8 MB 全是图片 base64）—— 和用户看到的 58.8 对上。

顺带记两条别再混的口径：

- **附件目录 ≠ 对话里的图**。`~/.dsh/attachments/v1/objects` 有 858 个文件 / 504.87 MB，其中
  只有 213 张（113.20 MB）出现在「看得见的正文」里；534 个只在隐藏部分（工具输出等，314 MB）；
  112 个从没被任何事件引用（77.67 MB，多数是 2026-12-03 那批「上传了但消息被删/改」）。
  档案只该下第一类。
- 脚本别拿错：`.build/archive-total-listed.mjs` 是**正确口径**（App 列表）；
  `.build/archive-total.mjs` 是**全盘口径**（把归档也算上，只能用于「假设连归档都下了」的对比）。

原则：**报数之前先确认「我算的集合」和「用户能看到的集合」是同一个**；磁盘 ≠ App 列表。

**⑦ 跟着这次对账做的两件收尾（2026-12-10）。**

- **口径写进文档**（上面 ⑥），并把两套脚本都留着：`.build/archive-total-listed.mjs`（App 列表，
  正确口径）/ `.build/archive-total.mjs`（全盘，只能当假设用）/ `.build/image-audit.mjs`
  （引用 vs 附件目录）/ `.build/clean-orphan-attachments.mjs`（查/删没被引用的附件）。
- **清理没用的图片**：`~/.dsh/attachments/v1/objects` 里 112 个「任何会话/草稿/配置都没引用」
  的文件已删（77.67 MB，清单留在 `.build/cleaned-orphan-attachments.txt`），附件从
  858 个 / 504.87 MB 降到 **746 个 / 427.20 MB**。`.build` 里 5 张旧界面预览图也删了
  （用户 2026-12-10：不用截图）。
- **不再保留回滚包**：用户说「之前的备份不用了」，`版本备份\` 只剩 `说明.md`；§0 第 1 步、
  `说明.txt`、两份 `SHA256SUMS.txt` 的措辞都已改。

### 14.142 App 0.4.83：修 bug ——「清空全部 → 下载全部」把「持续下载」弄丢

用户 2026-12-12（截图：AI剪辑项目里一条对话 33 分钟前、角标「有新内容 · 12 KB」一直不更新）：

> 「这个对话之前都是正常的，在我选择全部清空然后选全部重新下载之后，我刚才跟这个会话
> 继续说了些东西，就出现这种有没下载的情况了」

> 「也就是说这是一个bug是吧，那修了吧，顺便看看项目文件夹一级的全部下载有没有这个bug」

**① 确认是 bug，根因一句话：** 「要不要持续」只记在档案的 `mode` 上，而「清空全部」把档案
（连同这个状态）一起删了；「下载全部」走的是 **snapshot**（一次性存），所以新建的档案
不是 follow。总开关 `dshremote_archive_follow_all_v1` 是另一个键、还亮着，于是
**开关说持续、实际一条都不持续** —— 用户再聊，手机上只显示「有新内容」，不自动补。

原来的 `scheduleAutoFollow()` 又明确跳过「已经有档案」的对话（注释：怕覆盖用户单独停掉的
那条），所以这批快照档案永远不会被转回持续。**项目级「下载整个项目的对话」是同一条路径
（`archiveDownloadProject`），同一个 bug**，一并修。

**② 改法：把判断从「档案上记的 mode」改成「看开关」。**

| 位置 | 改动 |
|---|---|
| `lib/archive-follow.ts` | 新增纯函数 `shouldFollowArchive({ followAll, projectFollowed, stopped?, force? })`：开关开着就算持续；用户单独停过（`followStopped`）才不跟；用户手动点「持续下载」传 `force` 可盖掉「停过」 |
| `lib/store.ts` | 新增 `applyFollowIfWanted(sessionId, { projectId, force })`，在**每条会建档案的路径**结束后调用：单条「下载对话」、`archiveDownloadProject`（「下载全部」/「下载整个项目」都走它）、「重新下载完整对话」；`scheduleAutoFollow()` 也会把「已有的快照档案」补成持续（跳过 `followStopped`） |
| `lib/archive-format.ts` | `ArchiveEntry` 加 `followStopped?: boolean`（索引里跨重启记住） |
| `lib/archives.ts` | `patchArchiveEntry()` 允许改 `followStopped`；`followStopped: false` 会在读回时被丢掉，不留垃圾值 |
| store 的「停止持续下载」 | 单条停止时记 `followStopped: true`；批量停（关总开关 / 关项目）不记，免得以后重新打开开关时被旧标记挡住 |

`force` 的用处：用户点「持续下载」/「持续下载整个项目」时，即使这条以前被单独停过也照跟
（那是明确意图）。总开关「打开」走的也是 `archiveDownloadAll('follow')`，所以重新打开会
把所有档案（含此前停过的）都转成持续。

**③ 现在的行为矩阵：**

| 情况 | 结果 |
|---|---|
| 总开关/项目持续 开着，点「下载全部」或单条下载 | 建出来的档案就是持续 |
| 全都关着，点下载 | 还是快照（不偷偷跟随） |
| 以前单独「停止持续下载」过的那条 | 列表刷新/重新下载都不会把它转回持续 |
| 点「持续下载」/「持续下载整个项目」 | 立即持续，清掉「停过」标记 |

**④ 用户不用装新版也能自救**（写进了 `说明.txt`）：长按那条对话 →「持续下载」；或
设置 → 下载 → 离线档案 →「持续下载全部」关掉再打开一次（会顺手把现有档案全部转成持续）。

**⑤ 沟通规则记一条**：用户 2026-12-12 明确说「**下次这种 bug 就直接说是 bug，不然我看不懂**」。
以后查出是代码缺陷、而不是模式/口径/操作问题时，第一句就写「这是个 bug」，再解释。

验证：App **670/670**（新增 4 条：`shouldFollowArchive` 的判定表；`archive-follow` 里三个
store 级回归 —— 开关开着下载出来是持续 / 开关关着仍是快照 / `followStopped` 的那条不被
转回去，为了这条还给测试加了一个会记账的假文件系统），`tsc --noEmit` 0、`expo lint` 0。
APK **0.4.83**（75,621,466 B，SHA-256 `8D506993…785569`，清单 versionCode **181** /
versionName 0.4.83，config 0.4.83 / versionCode 181，bundle 6,154,740 B，entries 1322，
只含 arm64-v8a；签名仍是 `A8552AC1…DC952`）。插件未改（0.3.33）。
按新规则**不再留回滚包**：0.4.82 已从交付目录删掉，`版本备份\` 仍只有 `说明.md`；
`DSH-分享\` 已同步（APK / 安装说明 / SHA256SUMS，两份校验值一致）。没有界面改动，没画效果图。

### 14.143 App 0.4.84：主页「项目」前面加 DSH 鲸鱼图标（主题色）

用户 2026-12-12：「把主页的『项目』两个字前面加上 dsh 的图标吧，我看看好不好看，
注意适应背景」→ 看了四种搭配后选 **C（34dp + 主题色）**。

**① 图标怎么来的：不新增资源、不加底板。** 用已有的 `assets/images/deepseek-whale.png`
（640²，纯黑 + 透明底，只有 15 种颜色），**`tintColor` 上色**：

- 壁纸/深色主题/主题色怎么换，它都跟着 `text-primary` 走 —— 不需要为每种主题准备一套图；
- 没有 `bg-surface` 底板，所以不会在壁纸上糊一块实心方块（AGENTS 那条「No solid colour
  patches over the wallpaper」）；
- 透明底 + 单色，缩到 34dp 也不糊。

**② 排版：`ScreenTitle` 多一个可选 `titleIcon`，只在传了它的页面生效。**

```tsx
// components/common/screen.tsx
{titleIcon === undefined ? (
  <Text className="text-[26px] font-semibold leading-8 text-foreground">{title}</Text>
) : (
  <View className="flex-row items-center gap-2">
    {titleIcon}
    <Text className="shrink text-[26px] font-semibold leading-8 text-foreground">{title}</Text>
  </View>
)}
```

设置页 / 清理页 / WorkBuddy 页都不传 `titleIcon`，排版一个像素没动。主页只加了一行：

```tsx
// app/sessions.tsx
<ScreenTitle title="项目"
  titleIcon={<WhaleIcon size={34} color={primaryColor} />} … />
```

**③ 为什么是 34dp**：标题 26px / 行高 32；鲸鱼图 640×471 有上下留白（宽度占满），
34dp 的框里鲸鱼约 34×25dp，跟标题的视觉高度齐平。28dp 细节会糊、40dp 比标题还大。

预览图（PIL 画的，不是真机截图；用户这次要求看效果）：
`.build/preview-header-icon.py` → `.build/preview-header-icon.png`，四种搭配：
A 34dp 同色 / B 28dp 同色 / C 34dp 主题色（选用）/ E 40dp 同色，壁纸那几行用
模糊色块 + 主题色薄纱模拟 设置 → 外观 的壁纸层。

验证：App **670/670**、`tsc --noEmit` 0、`expo lint` 0。
APK **0.4.84**（75,621,466 B，SHA-256 `8F2459CA…9023BD`，清单 versionCode **182** /
versionName 0.4.84，config 0.4.84 / versionCode 182，bundle 6,155,501 B，entries 1322，
只含 arm64-v8a；签名仍是 `A8552AC1…DC952`）。插件未改（0.3.33）。
按新规则不留回滚包（0.4.83 已从交付目录删掉），`DSH-分享\` 已同步。

### 14.144 App 0.4.85：修 bug —— 0.4.84 的鲸鱼图标看不见（新加的位图进不了 APK）

用户 2026-12-12（截图：主页「项目」前面空白）：

> 「为什么我这里没有图标」

**这是 bug，而且是我出包方式的根本限制。** 0.4.84 的图标贴的是新加的
`assets/images/deepseek-whale.png`，用 `Image` + `tintColor`。但 0.4.85 之前我们的出包
只做一件事：**替换 APK 里的 `assets/index.android.bundle`**。裸 APK 里 `assets/` 只有
7 个条目（bundle、app.config、dexopt、mlkit 模型），**一张 JS 图片资源都没有** ——
原作者把图片编进了 `res/`（混淆名），JS 侧是按资源表解析的。新加的 png 不在那个表里，
`resolveAssetSource` 拿不到 → `Image` 渲染空白。

验证（0.4.84 的包）：

```
APK assets 条目: 7（assets/index.android.bundle / app.config / dexopt ×2 / mlkit ×3）
dist-export/assets 里 29 个资源（含新鲸鱼 5a61828c…），APK 里一个都没有
```

**改法：用矢量路径，不依赖任何图片文件。** `react-native-svg` 本来就在原生里（
`icons.tsx` 的 material 图标一直在用它），把 `deepseek.svg` 的 `d`（1985 字符）搬进
`WhaleIcon`，`<Path fill={color}>` 上色：

```tsx
export function WhaleIcon({ size = 24, color }: CommonIconProps) {
  return <Svg width={size} height={size} viewBox="0 0 24 24" accessible={false}>
    <Path d={WHALE_PATH} fill={color ?? FALLBACK} />
  </Svg>;
}
```

- 路径是从仓库根目录的 `deepseek.svg` 里抓的，`node .build/check-whale-path.mjs`
  会逐字比对（1985 = 1985，一致），防止拼接错字；
- 打包产物里能搜到路径、搜不到旧 png 的 hash（`5a61828c…` → False），所以这次一定画得出来；
- 位置/尺寸/颜色不变：34dp、`text-primary`。

**写进 §3 的硬约束**（下次别再犯）：**JS-only 打补丁不能新增位图/字体等原生资源** ——
需要新图形就用 `react-native-svg` 画（或复用 APK 里已有的图）。要真加图片，得在
`patch-apk.ps1` 里额外把导出的资源按 hash 写进 APK 的 `assets/`，那是另一件事。

验证：App **670/670**、`tsc --noEmit` 0、`expo lint` 0。
APK **0.4.85**（75,621,466 B，SHA-256 `80EE6AF4…DE30A8`，清单 versionCode **183** /
versionName 0.4.85，config 0.4.85 / versionCode 183，bundle 6,157,151 B，entries 1322，
只含 arm64-v8a；签名仍是 `A8552AC1…DC952`）。插件未改（0.3.33）。
不留回滚包（0.4.84 已从交付目录删掉），`DSH-分享\` 已同步。

### 14.145 App 0.4.86：主页「项目」和设置页标题对齐（鲸鱼进返回键那一列）

用户 2026-12-12（两张截图并排）：

> 「把设置和项目两个字对齐一下，这两页不对齐看着怪怪的，项目前面的图标随着字移动，
> 你先做出效果截图别着急打包」

**① 先量清楚差在哪。** `ScreenTitle` 是 `flex-row items-center gap-3 px-4`，左侧
`left` 槽之后才是标题列：

| 页 | 左边那一列 | 标题起笔 |
|---|---|---|
| 设置 / 清理 | 返回键 40dp 按钮（`h-10 w-10`） | 16 + 40 + 12 = **68dp** |
| 项目（0.4.85） | 鲸鱼 34dp 直接塞在标题行里 | 16 + 34 + 8 = **58dp** |

差 10dp —— 两页的标题、副标题整体错开，所以「看着怪」。

**② 方案是先出效果图给用户挑的（不打包）。** PIL 画了：
（Ⅰ）横向两版：鲸鱼贴字 8dp / 放进 40dp 槽；
（Ⅱ）纵向两版：图标中心对齐「标题行」32dp / 对齐「标题+副标题整体」44dp。

用户先说我给的 A/B「一样」——他说得对，两版只差 7dp，整图上根本看不出，是我该给放大
对比（`.build/preview-title-align-zoom.png`）。他重新描述了两种**垂直**基准，我按他的
定义重画（`.build/preview-title-baseline.png`，绿线=标题行中心 32、蓝线=两行整体中心 44），
他选了 **B**：「图标和设置页的返回按钮也对齐了」。

**③ 实现：不改 `ScreenTitle` 的结构，直接用它的 `left` 槽。**

```tsx
// app/sessions.tsx
<ScreenTitle title="项目"
  left={
    <View className="h-10 w-10 items-center justify-center">
      <WhaleIcon size={34} color={primaryColor} />
    </View>
  } … />
```

- 40dp 的槽 + `items-center`：鲸鱼横向 19–53dp，标题起笔 **68dp**，和设置页同一根线；
- 外层行的 `items-center` 让这一列垂直居中于「标题+副标题」两行整体（**44dp**）——
  设置页的返回键本来就是这个位置，两页左边那一列因此完全一致；
- 之前给 `ScreenTitle` 加的 `titleIcon` 只为 A 服务，已经**去掉**（少一个可选参数），
  现在两页共用同一个 `left` 槽。`WhaleIcon` 仍是 0.4.85 的矢量路径。

验证：App **670/670**、`tsc --noEmit` 0、`expo lint` 0。
APK **0.4.86**（75,621,466 B，SHA-256 `279C3C1F…844B6F47`，清单 versionCode **184** /
versionName 0.4.86，config 0.4.86 / versionCode 184，bundle 6,157,101 B，entries 1322，
只含 arm64-v8a；签名仍是 `A8552AC1…DC952`）。插件未改（0.3.33）。
不留回滚包（0.4.85 已从交付目录删掉），`DSH-分享\` 已同步。

### 14.146 App 0.4.87：修 bug —— 切后台回来，新消息只剩空气泡（原生选择视图重新 attach 后文字被裁）

用户 2026-12-13（截图：一条浅蓝气泡，高度对、里面一个字都没有，重进会话才有字）：

> 「我手机端停留在对话页面，然后切后台，去看别的东西，然后电脑上发了新的要求，手机端
> 再切回来，只有一个蓝色的方框，要重进对话才会有我发发的方框里面的内容」

**这是 bug，也是 §14.138 那个「空气泡」的复发**（同一个原生测量毛病，换了触发点）。

**① 定位到具体是哪一层。** 从截图能排除两层：

- **行级动画不是它**：`Message` 的 `animateIn` 只做整行 `opacity/scale`，而同一行的
  时间戳「21:57」是清楚的 → 行是不透明的；
- **气泡底色（RN 画的）正常**，缺的只有文字；文字外面套的是
  `QuotableMessage` → 原生 `MessageSelectionView`（安卓 FrameLayout，Kotlin 只给里面的
  可选中 TextView 挂自定义菜单，见 `app/modules/dsh-voice/.../MessageSelectionView.kt`）。

所以是这层原生视图**从后台回来、重新 attach 到窗口之后，子 TextView 的宽度停在 0**：
高度还是按文字算出来的，于是「框在、字被裁」。0.4.79 修的是**首次**测量（去掉
`width: '100%'`）；这次的触发点是**重新 attach**，所以那个修改挡不住。

**② 为什么只能改 JS。** 原生代码改不了 —— 出包方式是「只替换 APK 里的 JS 包」，没有
Android SDK、不能重编 Kotlin。所以改成在**回到前台时把这一层重新挂载**：

```tsx
// components/chat/message-actions.tsx
const [epoch, setEpoch] = useState(0);
useEffect(() => {
  const subscription = AppState.addEventListener('change', (state) => {
    if (state === 'active') setEpoch((value) => value + 1);
  });
  return () => subscription.remove();
}, []);
…
<NativeSelection key={epoch} …>
```

等于替用户点了一次「重进会话」：容器和里面的 Text 都重新测量。里面没有任何动画，
肉眼看不出来；「长按选中 → 复制 / 引用 / 全选」照旧（`enabled` / `quoteEnabled` 不变）。

**③ 如果还复现**，下一步就是 §14.138 里写的兜底：**自己发的消息不再走原生选择视图**
（退回系统自带选择菜单），引用改由消息操作行的「引用这条消息」提供 —— 那会丢掉
「选中片段后引用」这一个入口，所以先不动。

验证：App **670/670**、`tsc --noEmit` 0、`expo lint` 0（这次是原生测量问题，JS 单测
覆盖不到，真机看效果）。
APK **0.4.87**（75,621,466 B，SHA-256 `AC9E1F15…A17607`，清单 versionCode **185** /
versionName 0.4.87，config 0.4.87 / versionCode 185，bundle 6,157,583 B，entries 1322，
只含 arm64-v8a；签名仍是 `A8552AC1…DC952`）。插件未改（0.3.33）。
不留回滚包（0.4.86 已从交付目录删掉），`DSH-分享\` 已同步。

### 14.147 App 0.4.88：再修「切后台回来空气泡」——0.4.87 的判断是错的

用户 2026-12-13（0.4.87 装上后同样的路径复现，截图里还是一条浅蓝空框）：

> 「bug 依然存在，你确定是你说的那个问题吗」

**① 承认判断错了。** §14.146 认定是「原生选择视图（FrameLayout）重新 attach 后把
子 TextView 裁成 0 宽」，于是回到前台把那一层重新挂载 —— **实测无效**。要么重新挂载
的时机在窗口恢复之前，要么这一层根本不是元凶。两次都错在「只改一个可疑点、凭推理」。

**② 这次不再挑一个变量，直接把这条路径上所有能让字看不见的东西都去掉。**

| 层 | 原来 | 现在 |
|---|---|---|
| 文字外壳 | `QuotableMessage` → 原生 `MessageSelectionView`（FrameLayout） | **自己发的消息直接用普通 `Text`**（和时间戳同一类节点；那一层从来没出过问题） |
| 文字属性 | `selectable`（安卓 `setTextIsSelectable`，会挂上 Editor/Spannable） | 去掉 |
| 行入场 | `opacity 0 → 1` 的 spring，可能被后台暂停 | 回到前台时**直接落到终点**（`progress.value = 1`），只可能更亮 |

代码：`components/chat/user-message-row.tsx`（去掉 wrapper 与 selectable）、
`components/message/message.tsx`（`AppState` 保险）。助手消息不动：仍走原生选择视图，
长按复制/引用照旧。

**③ 代价写清楚。** 自己发的消息**不能再长按选中/引用**了。要保留这个能力，下一步是给
自己的气泡加一个「复制 / 引用」小按钮（和助手的 `MessageActions` 同一个 `onQuote`），
这次先保证「字一定看得见」。

验证：App **670/670**、`tsc --noEmit` 0、`expo lint` 0（原生渲染问题，单测覆盖不到）。
APK **0.4.88**（75,621,466 B，SHA-256 `F73484AF…ECD390`，清单 versionCode **186** /
versionName 0.4.88，config 0.4.88 / versionCode 186，bundle 6,157,746 B，entries 1322，
只含 arm64-v8a；签名仍是 `A8552AC1…DC952`）。插件未改（0.3.33）。
不留回滚包（0.4.87 已从交付目录删掉），`DSH-分享\` 已同步。

**④ 实测（用户 2026-12-13 装 0.4.88 后）：复现不出来了。**
用户按原路径连发几条「复现用」消息（对话页 → 切后台 → 电脑发 → 回前台），报告
「好像这次的版本没有这个 bug 了」。所以 0.4.88 的两处改动算治住了 —— 大概率是
**第 ① 条（自己发的消息不再走原生选择视图 / selectable）**，因为 0.4.87 只重建了那个
原生实例却没解决，说明问题出在「可选中 TextView」本身，而不是某一个坏实例。

- **仍然保留** 第 ③ 条的入场动画保险：它只可能让文字更亮，成本为零。
- **代价仍在**：自己发的消息不能长按选中/引用。下一步可以给气泡旁加「复制 / 引用」
  小按钮（纯 RN，不碰原生选择视图），把这两项能力补回来 —— 等用户点头。
- 再次复发的排查入口已经备好：`.build/device-test.ps1`（adb 装包/截图/切后台）+
  `.build/inject-user-message.mjs`（用插件接口以「另一台设备」身份往指定会话发消息，
  复现「电脑发消息」那一下，测完自动撤销临时设备）。

### 14.148 App 0.4.89：空气泡改成「行级重建」，把长按选中/引用还回来

用户 2026-12-13（对 0.4.88 的取舍明确否决）：

> 「你的意思是，如果这个版本没问题，以后就没办法复制我自己发的文字了？你就不能只改这个
> bug 而不失去原来的功能吗，我不同意单独加一个复制按钮之类的修改方案」

**① 先纠正我的错。** 0.4.88 把「原生选择视图 + selectable」整套去掉，确实治住了空框，
但代价是**自己发的消息不能长按选中/引用** —— 这是拿功能换稳定，用户不接受，撤回。

**② 这次的做法：保留全部功能，改「在哪一级重建」。** 已知事实：

- 「重进一次会话」一定好 → 说明**重建这一行**能解决；
- 0.4.87 只重建了行里那层原生视图，没用 → 说明坏的状态在**行/气泡这一级**（或者需要
  连气泡一起重新测量），只重建内层不够；
- 0.4.88 去掉原生视图后好了 → 说明问题确实和「可选中 TextView」有关，但不必牺牲它。

于是加 `hooks/use-foreground-epoch.ts`：每次回到前台 +1。`message-list.tsx` 把它传给
`TranscriptRow`，并且：

```tsx
// 只对「自己发的消息」换 key → 整行重建（等价于重进会话，但只重建这几行）
<UserMessageRow key={item.id + ":" + epoch} disableAnimation={epoch > 0} … />
```

- 重建时 `disableAnimation` 关掉入场动画（`Message animateIn={!disableAnimation}`），
  所以不会整屏闪一下；
- 只重建自己发的消息行（出问题的只有这一类），助手消息、流式行、滚动位置都不动；
- `QuotableMessage` 回到 0.4.87 之前的样子：`selectable` + 原生选择菜单（复制 / 引用 /
  全选）全在。

**③ 还没验证的一步（写清楚）。** 我这边仍然连不上手机（`adb devices` 为空、无线 5555
拒连、没有模拟器），所以这一版**没有真机自测**。之所以敢交：它复现的是「重进会话」
这个已经被用户验证有效的动作，只是缩小了范围；而且功能一个没少。

- 若这次不再空框 → 这条 bug 结案，保留本做法；
- 若还空 → 那就证明坏的是「可选中 TextView」本身，接下来要么换实现（只读 TextInput
  之类，得真机调），要么接受取舍 —— 但不再拿「去掉功能」当默认方案。

验证（本地能做的部分）：App **670/670**、`tsc --noEmit` 0、`expo lint` 0。
APK **0.4.89**（75,621,466 B，SHA-256 `C946B514…FAD6DE91`，清单 versionCode **187** /
versionName 0.4.89，config 0.4.89 / versionCode 187，bundle 6,158,262 B，entries 1322，
只含 arm64-v8a；签名仍是 `A8552AC1…DC952`）。插件未改（0.3.33）。
不留回滚包（0.4.88 已删），`DSH-分享\` 已同步。

### 14.149 App 0.4.90：下载时切后台不再「直接失败」——断点自动续上

用户 2026-12-13：「下载文件后，切软件到后台会直接中断」。

**① 先查代码里有没有人掐它。** 没有：

- `downloads.ts` 的 `signal` 只由进度卡上的「取消」接（`cancelActiveDownload`）；
- `use-downloads.ts` 的 AppState 监听只做「回前台重读已下载列表」；
- `download-progress.ts` 的 `cancel` 只是按钮回调；
- 插件侧也没有「presence 变 idle / SSE 断开就掐 HTTP」的代码（`server.mjs` 的文件路由是
  `res.end(slice)`，不看 presence）。

所以中断来自**系统**：Android（尤其 MIUI 一类 ROM）会在 App 切后台时冻结进程、给 socket
降速甚至掐断连接。App 没有前台服务（JS-only 出包也加不了原生服务），JS 拦不住这个行为。

**② 能做的：让中断「无感可恢复」。** 文件的部分字节本来就留在 cache 的 `.part` 里，
`resumePlan()`（`lib/download-resume.ts`）也支持 `Range` 续传 —— 缺的只是「自动再发起一次」。

- 新纯函数 `shouldAutoResume({ code, wentBackground, attempts, cancelledByUser })`：
  只有「这次保存期间切过后台」+「网络类失败」+「还没自动续满 `AUTO_RESUME_LIMIT`(2) 次」
  才自动续；用户自己取消、写盘失败、一直待在前台的失败一律不续（照常报错）。
- `useSaveDownload`（`components/chat/download-action.tsx`）：
  - 保存期间挂一个 AppState 监听，记下 `wentBackground`；
  - 失败时若该续：**不弹「保存失败」**，把请求存进 `pendingResume`（连同已续次数）；
  - 回到前台（或组件重新挂上时）自动再调一次 `save(request)` —— 从 `.part` 的字节继续，
    走 `Range: bytes=N-`，不重头下；
  - 续上了照常弹「已保存」；续满两次仍失败才报错。
- 单测：`download-resume.test.ts` 新增一条判定表（网络失败/切后台/取消/写盘/超次数）。

**③ 说明白它的边界**：这不会让下载「在后台继续跑」——系统该掐还是掐；它做的是
「回来后自动从断点续上」。要真正后台持续下载，需要原生前台服务（改原生、重新 Gradle
编译），当前出包方式做不到。

验证：App **671/671**（+1 条 `shouldAutoResume` 判定表）、`tsc --noEmit` 0、`expo lint` 0。
**真机未自测**（这台电脑仍然没有手机连接，见 §14.148）。
APK **0.4.90**（75,625,562 B，SHA-256 `E2824CB3…4F4582DC`，清单 versionCode **188** /
versionName 0.4.90，config 0.4.90 / versionCode 188，bundle 6,160,035 B，entries 1322，
只含 arm64-v8a；签名仍是 `A8552AC1…DC952`）。插件未改（0.3.33）。
不留回滚包（0.4.89 已删），`DSH-分享\` 已同步。

### 14.150 插件 0.3.34：DSH 0.3.0-rc.2 升级后「打开 App 就报 Host 内部错误」+ 子智能体历史 500

用户 2026-12-16（截图）：「最近打开底下显示一个内部错误什么意思」—— 手机底部 toast：
`Host 内部错误（model catalog failed: this.controller.modelCatalog is not a function）`。

**这是个 bug：插件在调 DSH 已经挪走的接口。** 本机 DSH 桌面版在 2026-12-14 更新到
**0.3.0-rc.2**（`resources/app.asar/dsh/package.json`）：

- `sessionController.modelCatalog()` 被删除（`dsh-api-session-controller/lib/index.js` 里
  已搜不到方法）；模型目录搬到设置域的同级服务
  `modelController.catalog()`（`dsh-api-settings-controller/src/models.ts`），返回结构不变。
- 插件 0.3.33 的 `bridge.modelCatalog()` 仍只调 `this.controller.modelCatalog()`，于是每次
  App 打开请求 `GET /v1/models` 都抛 TypeError，被路由包成 HTTP 500 / 手机底部「内部错误」。
- 同一升级还改了子会话地址：`SessionAddress` 多了
  `{ kind:'subagent', parentSessionId, childSessionId, mode }`，对子智能体仍发旧的
  `{ kind:'session' }` 会被 `validateAddress` 拒成 500
  `subagent Sessions require their durable parent address`
  （`dsh-api-session-controller/src/history.ts:72-76`）。当时插件日志里已有 15 个
  子智能体会话的 75 条 history 500，只是手机端这条错误不如模型 toast 显眼。

**修法（只改插件，App 0.4.90 不用重装）**

- `plugin/src/dsh/bridge.mjs#modelCatalog`：优先取 `ctx.get('modelController').catalog()`；
  老宿主没有该服务时回退 `sessionController.modelCatalog()`。
- 新增 `subagentMode()`、`supportsSubagentAddresses()`、`sessionAddress()`：
  - 版本 ≥ 0.3（`detectDshVersion()`）或存在 `modelController.catalog` 时，对
    `origin === 'subagent'` 且带 `parentSessionId` 的会话使用
    `{ kind:'subagent', parentSessionId, childSessionId, mode }`；mode 优先取列表里的
    `projections.values.subagent`，没有则读一次 `controller.projections({ sessionId })`，
    取不到则用 `unknown`（交给 DSH 报真实诊断）；地址按 sessionId 缓存。
  - 普通会话和旧宿主继续用 `{ kind:'session' }`，旧地址形状不受影响。
  - `history()` 与 `openFollow()` 都改用该地址；`inspect` 旧回退路径取
    `address.childSessionId || address.sessionId`。
- `plugin/package.json` → **0.3.34**；新增 `test/bridge-dsh03.test.mjs` 6 例
  （新模型服务优先 / 老方法回退 / 子智能体 history 地址 + 缓存 / 列表投影提示 /
  普通会话与旧宿主保持旧地址 / 子智能体 follow 地址）。

**验证**

- 插件测试 **214/214**（基线 208 + 新增 6），`node --test` 全绿。
- 真宿主（不是假宿主）实测：把 0.3.34 覆盖进 `profiles/desktop/node_modules/dsh-remote-harness`
  后，用 `plugin_manager set_plugin(include:dsh-remote, enabled:true)` 热加载；
  `GET /v1/health` → `pluginVersion:"0.3.34", dshVersion:"0.3.0-rc.2"`。
  用临时设备（测完已撤销）实测：
  - `GET /v1/models` → **200**，3 组：`deepseek-account:2, workbuddy:8, workbuddy-intl:5`；
  - 15/15 个子智能体会话 `GET /v1/sessions/:id/history?maxMessages=3` → **200**；
  - 一个子智能体会话 `POST /open` → 200，SSE 收到 `session.snapshot`（25 条，cursor 745）；
  - 插件 `error.log` 自 12:50 热加载后无新的 500。
- 仍**没有真机 UI 自测**（`adb devices` 为空，手机仍连不上）；协议层已由真宿主上的临时设备
  和 SSE 客户端覆盖。

**产物与部署**

- 插件 **0.3.34**：`dsh-remote-harness-0.3.34.tgz`，163,421 B，SHA-256
  `B12009A49E2F5172E17466C75F098948D8B646C53E88918D7FF3A31560732741`。
- App 未改，仍 **0.4.90**；交付根目录只换插件 tgz（旧 0.3.33 已删）。
- 本机 profile 已同步：`node_modules/dsh-remote-harness` 覆盖为 0.3.34，
  `profiles/desktop/package.json` 的 `file:` 依赖与 `pnpm-lock.yaml` 均改指
  `dsh-remote-harness-0.3.34.tgz`；`.dsh-remote-harness-0.3.33.bak` 为上一版备份，
  旧的 0.3.32 `.bak` 已删（按“只留上一版”规则）。
- `dsh-remote/dist`、根目录、`_stage`、`DSH-分享` 四处只留当前 0.3.34 tgz；
  两份 `SHA256SUMS.txt`、`说明.txt` / `安装说明.txt` 与 `版本备份/说明.md` 已同步。

### 14.151 插件 0.3.35：DSH 接口自检 + 项目规则「能彻底解决且不难就彻底解决」

用户 2026-12-16：①「以后 DSH 再更新，能明确告诉你是哪个接口变了，而不是只弹一句
internal error」——加接口自检；②给项目加一条规则：以后遇到问题，能彻底解决且彻底
解决方法不会很难的，就尽量彻底解决。

**接口自检（插件 0.3.35）**

- `bridge.checkCompatibility()` / `compatibilityInfo()`：启动时检查实际服务方法，而不是
  写死版本表，返回 `{ ok, dshVersion, modelCatalog, issues: [{ id, severity, message }] }`。
  - 必需：`sessionController` 的 `list/create/prompt/cancel/rename/follow`，以及
    `events/page/inspect` 至少一个历史读取方法；缺一个就是 `error`，并点名
    `sessionController.<method>`。
  - 模型目录：`modelController.catalog()` 或旧 `sessionController.modelCatalog()` 至少
    一个可用，否则 `models.catalog` error；可用时同时记录当前走的是哪条路径。
  - 可选：`selectModel/state/projections/updateQueue/fork` 缺失只记为 `warning`（旧版
    DSH 没有这些方法时不至于把整个宿主判成坏掉）。
- `init()` 把检查结果写进启动日志（有 error 时 `warn` 用中文列出接口名）；`hostInfo()`
  带 `compatibility`；`GET /v1/health` 和 `GET /v1/host` 的响应新增可选的
  `compatibility` 字段（`healthPayload` / `hostPayload` 透传）。
- 失败可读化：
  - `bridge.modelCatalog()` 在两条路都没有时抛 `feature-unavailable`（503），消息写明
    `modelController.catalog() 与 sessionController.modelCatalog() 都没有`，不再抛
    TypeError 被包成 500 internal；
  - `service.#call` 遇到 `is not a function` / `Cannot read propert…` 的 TypeError 且
    自检有 error 时，改成 `feature-unavailable` 并附上自检里的接口名和中文说明
    （例如 `sessionController.list`）。
- 测试：新增 `bridge-dsh03` 3 例（新/旧模型接口记录、缺模型目录变明确报错、缺必需方法
  点名且可选方法只 warning）和 `routes` 2 例（health/host 透传 compatibility；缺 DSH
  方法变 503 feature-unavailable）。插件 **219/219** 全绿（基线 214 + 5）。

**项目规则**

- 新建根目录 `AGENTS.md` 与 `dsh-remote/AGENTS.md`，写入：
  > 能彻底解决且不难，就彻底解决。遇到 bug 或兼容性问题先查根因；彻底修复成本不高时，
  > 修根因、补回归测试和必要的自检，不要只隐藏报错、只压表面症状或留下明知不完整的
  > 绕过方案。若需要大幅重构、改原生代码，或成本/风险明显偏高，先说明取舍和临时方案，
  > 再按用户决定执行。
- 同时指向 `docs/local-patches.md` §0（发布与沟通约定）和 `app/AGENTS.md`（App UI 规则）。

**产物与生效状态**

- 插件 **0.3.35**：`dsh-remote-harness-0.3.35.tgz`，164,958 B，SHA-256
  `7A94C66F5E9A3611C5064CDD7672756C6813C039AC7D8FA3E34B1005910631FB`。
- App 未改，仍 **0.4.90**（不用重装）。
- 本机 profile 的 `node_modules/dsh-remote-harness`、`package.json` file 依赖、
  `pnpm-lock.yaml` 已换成 0.3.35；上一版备份为 `.dsh-remote-harness-0.3.34.bak`
  （更旧的 `.bak` 已删）。`dsh-remote/dist`、根目录、`_stage`、`DSH-分享` 只留 0.3.35。
- **本机热加载这次没有成功**：`plugin_manager set_plugin(include:dsh-remote)` 返回
  `operation-error: HMR transactions cannot be nested`（用子智能体在新上下文重试也
  一样）。当前进程仍运行 0.3.34，**重启 DSH 后才会加载 0.3.35**；代码层验证由
  219/219 自动化测试覆盖，真宿主 0.3.35 的 `/v1/health.compatibility` 待重启后实测。

### 14.152 App 0.4.91：离线档案里的「交付文件」卡片消失（不是文件没下载）

用户 2026-12-16：「你之前发我的文件都不显示在聊天记录里面了，是因为我下载的记录
本身没下载那些文件导致的吗」。

**这是个 bug，不是文件没下载导致的。** 交付文件卡片由 DSH 事件
`deliverables/presented` 画出（`transcript.ts:940` 读 `data.files[].path/description`）；
本机真实会话日志里已核对：这个事件只有文件路径 + 说明，没有文件内容，且 DSH 0.3
正常写入（如 seq 5069、5448 两条）。在线聊天能显示，是因为实时历史带了这条事件。

- 离线档案 `archive-format.ts` 的 `KEPT_EVENT_TYPES` 原来只有
  `user/message`、`assistant/message`、`turn/start`、`turn/end`，把所有其它事件
  （包括 `deliverables/presented`）都过滤掉，所以下载后的对话里**整张「交付文件」卡片
  消失**。这不是「没下载文件内容」造成的；文件内容按用户之前的要求本来就不进档案。
- 修法：把 `deliverables/presented` 加进 `KEPT_EVENT_TYPES` 并更新注释；事件本身只有
  路径和说明，体积很小，`scrubValue` 仍会清掉二进制键，不影响「文件内容不下载」的口径。
- 单测：`archive-format.test.ts` 新增「交付文件事件保留，离线也能看到文件卡片」
  （`scrubEventForArchive` + `toArchiveLines` + `parseArchiveText` 往返保留 path/description）。
- 注意：**旧的已下载档案不会自己长出卡片**，需要装 0.4.91 后对那个对话执行
  「离线档案 → 重新下载完整对话」；「下载新内容」只取新 seq，不会补回旧事件。
  离线时卡片只显示文件名/说明，保存或打开文件仍需电脑在线（文件内容仍不在档案里）。
- 验证：App **672/672**（+1 条归档事件测试）、`tsc --noEmit` 0、`expo lint` 0。
  真机未自测（没有手机连接），真宿主事件形状已从当前会话日志核对。

**产物**

- APK **0.4.91**：75,625,562 B，SHA-256
  `8D2B8B0C8F2A36335021EBDFED93F53DB3CCDFB1C4AD20A70AFBF917F23D611C`，
  清单 versionCode **189** / versionName 0.4.91，config 0.4.91 / versionCode 189，
  bundle 6,160,035 B，entries 1322，只含 arm64-v8a，证书仍是 `A8552AC1…DC952`。
- 插件仍 **0.3.35**（0.4.91 只改 App 归档过滤）。`dsh-remote/dist`、根目录、`_stage`、
  `DSH-分享` 只留 0.4.91 APK + 0.3.35 tgz；两份 `SHA256SUMS.txt`、`说明.txt` /
  `安装说明.txt` 与 `版本备份/说明.md` 已同步。

### 14.153 App 0.4.92：自动续传下载 APK 又出现「文件不完整」/ 假成功

用户 2026-12-16：「我刚才在下载 apk 的时候又出现下载不完整的情况了」。

**这是个 bug，0.4.90 的断点续传有几处没有保证「收到完整文件才算成功」。**

- `downloadAttempt` 原生路径只在**开始**读取 `have = fileSize(partial)`；原生下载写了一半
  后抛错/返回，回退到流式续传时 `have` 仍是 0：
  - 不发 `Range`，请求整份文件；
  - `resumePlan(have:0,status:200)` → `truncate:false`；
  - `FileMode.Append` 把整份文件追加到已有半截文件后面 → 文件变成「半截 + 整份」；
  - 后续重试再用这个超长文件做 `Range`，又可能被 416 当成功。
- 流式循环结束后**从不校验**实际字节数和 `Content-Range/Content-Length` 的总数；
  `reader.read()` 悄悄提前 `done` 就直接 `onProgress(1)` + 保存成功 → 真·文件不完整。
- 原生 `File.downloadFileAsync` 若「成功」但只写了一半，也没有任何总大小对比。
- `resumePlan(416)` 只要 `have > 0` 就认为完整（不比较 `content-range` 的 total）；
  `416` + `have:0` 甚至也返回 `complete:true`（空文件当成功）。HTTP 非 2xx 也没检查。

**修法（App 侧，plugin 不改）**

- `downloads.ts` 下载前用 host 文件端点的一字节 Range 取 `expected` 总大小（只对带
  `Authorization` 的宿主文件；第三方链接仍按响应头能拿到的长度校验）。
- 原生路径：下载后核对 `size` 与 `expected`；短了保留已写字节并抛 `network`（外层重试会
  `Range` 续），长了删掉重下；异常回退流式前**重新读取** `have = fileSize(partial)`，
  按真实字节发 `Range: bytes=<have>-`。
- 流式路径：检查 HTTP 状态；`plan.restart`（416 不匹配 / 206 起点不对 / 其它状态）删除
  半截文件重试；流式循环结束、无 body 分支和 416 complete 分支都按 `plan.total ?? expected`
  调 `sizeVerdict`，`short` 抛错保留断点、`long` 删除重试；全部通过才 `onProgress(1)`。
- `resumePlan`：416 只在 `have === content-range total` 时 complete；206 校验 range.start
  与 `have` 一致、`have <= total`，否则 `restart`；未知状态 `restart`；新增纯函数
  `sizeVerdict(actual, expected)`。
- `saveIntoDirectory` 复制到 SAF 后再核对目标文件大小。
- 测试：`download-resume.test.ts` 更新/新增（416 仅 total 匹配才 complete、206 错起点
  restart、sizeVerdict 判定）；新增 `download-integrity.test.mjs` 2 例：原生下载只写
  400/1000 后「成功」→ 流式必须带 `Range: bytes=400-` 补齐；流式先只给 300 字节就
  done → 必须按真实 700 字节续传成功。App **675/675**、`tsc --noEmit` 0、`expo lint` 0。
  真机未自测（没有手机连接）；下载器逻辑由真实 `downloads.ts` + 假 expo-fs/fetch 覆盖。

**产物**

- APK **0.4.92**：75,629,658 B，SHA-256
  `E32FFB017483C1DBCFEB328CD906F9C1EF80E1A94E6FE4D2231CB35A630F5454`，
  清单 versionCode **190** / versionName 0.4.92，config 0.4.92 / versionCode 190，
  bundle 6,164,504 B，entries 1322，只含 arm64-v8a，证书仍是 `A8552AC1…DC952`。
- 插件仍 **0.3.35**（本轮只改 App）。`dsh-remote/dist`、根目录、`_stage`、`DSH-分享`
  只留 0.4.92 APK + 0.3.35 tgz；两份 `SHA256SUMS.txt`、`说明.txt` / `安装说明.txt`
  与 `版本备份/说明.md` 已同步。

### 14.154 App 0.4.93：底栏显示会话上下文使用百分比（对齐电脑端）

用户 2026-12-17：「电脑端底下有一个会话上下文使用百分比，能不能给 app 也加上」。

电脑端 `dsh-client-ui-conversation/src/client/skeleton/ContextMeter.tsx` 的读数规则在
`context-occupancy.ts`：

- `usedTokens = projectedTokens ?? pressureTokens`（下一轮请求的预估优先于上次
  provider 样本）；
- `percent = Math.min(100, Math.round(usedTokens / contextWindow * 100))`；
- 分子或 `contextWindow` 缺一个就不显示，不猜。

App 原来已经随快照存了 `contextPressure`（`current.contextUsage`），但只在点底栏
弹出的「会话用量」明细里用 `pressureTokens` 显示「上下文占用 X / Y（Z%）」，
底栏本身没有百分比，而且忽略了 `projectedTokens`。

**改动**

| 文件 | 改动 |
|---|---|
| `app/src/lib/session-usage.ts` | 新增 `ContextUsage`（含 `projectedTokens`）、`contextOccupancy()`、`formatContextPercent()`；`readContextUsage()` 校验 `projectedTokens`；`sessionUsageRows()` 的「上下文占用」改走同一 occupancy（优先 projected），与电脑端口径一致 |
| `app/src/lib/run-stats.ts` | `formatRunStats(stats, sessionTokens?, contextPercent?)` 在「会话 … tok」和「任务 …」之间插入「上下文 64%」；没有 contextWindow 时省略 |
| `app/src/components/chat/run-stats-bar.tsx` | 新增可选 `contextPercent` prop，透传给 `formatRunStats` |
| `app/src/app/session/[id].tsx` | `formatContextPercent(contextUsage)` 后传入 `RunStatsBar`；离线档案回放时不传（档案没有存该投影，避免显示别的会话的旧值） |
| `app/src/lib/store.ts` | 新增 `refreshContextUsage(sessionId?)`：`GET /v1/sessions/:id` 读 `projections.values.contextPressure`，只更新 `current.contextUsage`；`turn/end` 时触发一次（静默失败，不打断消息流）；离线轮询 `getSession` 也更新它 |
| `app/src/lib/types.ts` | `current.contextUsage` 增加 `projectedTokens?` |
| 测试 | `session-usage.test.ts` 新增「projected 优先 / 四舍五入 / 封顶 100% / 缺字段不显示」；`run-stats.test.ts` 新增底栏插入位置用例 |

**验证**

- 真宿主 `GET /v1/sessions/<当前会话>` 读到
  `{"pressureTokens":641285,"projectedTokens":643456,"contextWindow":1000000}`（临时设备
  读完已撤销），按电脑端口径四舍五入为 **64%**，App 底栏会显示「上下文 64%」。
- App **677/677**（新增 2 例）、`tsc --noEmit` 0、`expo lint` 0；未上真机（没有手机连接）。

**产物**

- APK **0.4.93**：75,633,754 B，SHA-256
  `7CA0769FDBFBCE3605AC26E7D5AC0A56DF908FE2C4774E5837D67FB6F6731616`，
  清单 versionCode **191** / versionName 0.4.93，config 0.4.93 / versionCode 191，
  bundle 6,167,118 B，entries 1322，只含 arm64-v8a，证书仍是 `A8552AC1…DC952`。
- 插件仍 **0.3.35**（本轮只改 App）。`dsh-remote/dist`、根目录、`_stage`、`DSH-分享`
  只留 0.4.93 APK + 0.3.35 tgz；两份 `SHA256SUMS.txt`、`说明.txt` / `安装说明.txt`
  与 `版本备份/说明.md` 已同步。

### 14.155 App 0.4.94：上下文百分比改成电脑端的圆环 + 百分比

用户 2026-12-17 发来电脑端截图要求照做：电脑端底栏最右不是文字「上下文 64%」，
而是 **14dp 小圆环 + 百分比（截图里是 `66%`）**，左侧是 `41 轮 954 步 · 135 tok/s`、
`374M tok · 缓存命中 99%`。0.4.93 的文本版用户未安装，但按发布规则版本仍向前递增。

- `run-stats.ts`：`formatRunStats(stats, sessionTokens?)` 恢复为原来的两项，不再把
  「上下文」插进文本（否则会和右侧圆环重复）。
- `run-stats-bar.tsx`：新增内部 `ContextMeter`（`react-native-svg` 的 `<Svg>` / `<Circle>`）：
  viewBox 14×14、半径 5.5、描边 2、`rotate(-90)`、`strokeDasharray=[周长*percent/100, 周长]`、
  圆头；轨道 `text-border-strong`、进度 `text-muted`，右侧 11px `tabular-nums` 百分比，
  不铺实心底色。底栏改为横向：左侧原 stats 文本 `flex-1` 单行省略，右侧 `shrink-0`
  圆环+百分比；无文字但有百分比时也显示（右侧对齐）。无障碍标签带上「上下文已用 N%」。
  prop 从字符串 `contextPercent?: string` 改成数值 `contextPercent?: number`。
- `session/[id].tsx`：改用 `contextOccupancy(contextUsage)?.percent` 传数值；
  离线档案回放仍传 `undefined`（档案没存 contextPressure）。
- 口径/刷新未变：`projectedTokens ?? pressureTokens / contextWindow`，四舍五入封顶
  100%；每轮 `turn/end` 调 `refreshContextUsage` 刷新。`session-usage.ts` 的
  `contextOccupancy` / `formatContextPercent` / 明细行沿用 0.4.93。
- 测试：删掉 0.4.93 的「文本插在会话和任务之间」用例（已不适用）；保留
  `contextOccupancy` / `formatContextPercent` 用例。App **676/676**、`tsc --noEmit` 0、
  `expo lint` 0；真机未自测（没有手机连接）。

**产物**

- APK **0.4.94**：75,633,754 B，SHA-256
  `D358A61014CF9D6C92D77CFA5BC1E84F6AA2242CEF23B84D22106D86EB5D9B69`，
  清单 versionCode **192** / versionName 0.4.94，config 0.4.94 / versionCode 192，
  bundle 6,167,972 B，entries 1322，只含 arm64-v8a，证书仍是 `A8552AC1…DC952`。
- 插件仍 **0.3.35**（本轮只改 App）。`dsh-remote/dist`、根目录、`_stage`、`DSH-分享`
  只留 0.4.94 APK + 0.3.35 tgz；两份 `SHA256SUMS.txt`、`说明.txt` / `安装说明.txt`
  与 `版本备份/说明.md` 已同步。

### 14.156 App 0.4.95：修 bug ——「会话用量」二级窗口没做壁纸适配

用户 2026-12-17 截图：壁纸开着时点底栏，弹出的是系统白底 Alert「会话用量」，
问「你这个二级窗口是不是忘记做背景适配了」。

**这是个 bug。** `session/[id].tsx#showUsage` 用的是 `Alert.alert('会话用量', ...)`；
原生 Alert 无法透出壁纸，违反 `app/AGENTS.md`「二级窗口必须用 `WallpaperPlate`、
不得纯色底」的规则。截图里同时能看到 0.4.94 的底栏圆环 + 70% 已生效。

**修法（只改 App）**

- 新增 `components/chat/usage-sheet.tsx`：与模型/子智能体面板一致的底部 sheet
  （`Modal` + 背景 `bg-black/45` + `WallpaperPlate` + 圆角顶部 + 拖动把手）。
  标题「会话用量」、关闭 X、明细行（label 左 / value 右、行间细 `border-b`，
  不铺任何实心底）、底部描边「好」按钮；点背景/返回键也能关。
- `components/chat/index.ts` 导出 `UsageSheet`。
- `session/[id].tsx`：`usageRows` 用 `sessionUsageRows(sessionUsage, contextUsage)` 缓存；
  `showUsage` 改为 `setUsageOpen(true)`，删除 `Alert.alert('会话用量', ...)`；在
  `ModelPicker` 后渲染 `<UsageSheet>`。0.4.94 的圆环/口径/每轮刷新逻辑未动。
- 范围说明：这次只替换「会话用量」这个内容型二级窗口；App 里其余系统确认/报错
  Alert（删除确认、保存失败等）仍走原生样式，若要统一壁纸风格需另做一套确认面板。
- 回归测试：新增 `usage-sheet.test.mjs`，扫描源码断言 `session/[id].tsx` 不再用
  `Alert.alert('会话用量'`、存在 `<UsageSheet`，且 `usage-sheet.tsx` 含
  `WallpaperPlate`、不含 `bg-background`。App **677/677**、`tsc --noEmit` 0、
  `expo lint` 0；真机未自测（没有手机连接）。

**产物**

- APK **0.4.95**：75,633,754 B，SHA-256
  `49A455325A15CCD51F755C4FBD580534E46430299E37C13752D5AC1299B529D3`，
  清单 versionCode **193** / versionName 0.4.95，config 0.4.95 / versionCode 193，
  bundle 6,170,137 B，entries 1322，只含 arm64-v8a，证书仍是 `A8552AC1…DC952`。
- 插件仍 **0.3.35**（本轮只改 App）。`dsh-remote/dist`、根目录、`_stage`、`DSH-分享`
  只留 0.4.95 APK + 0.3.35 tgz；两份 `SHA256SUMS.txt`、`说明.txt` / `安装说明.txt`
  与 `版本备份/说明.md` 已同步。

### 14.157 App 0.4.96：剩余系统 Alert 全部换成壁纸二级窗口

用户 2026-12-17：「把剩下的二级窗口都做背景适配」，承接 0.4.95 只在
「会话用量」一处替换原生 Alert，App 里其余 69 处 `Alert.alert`（删除/归档/
重新下载确认、保存成功失败、权限与图片错误、语音、导出/清理、设置危险确认等）
仍是系统白底弹窗。

**做法**

- 新增 `app/src/lib/app-alert.ts`：导出同名 `Alert.alert(title, message, buttons,
  options)`，完全是原来的调用签名；内部 FIFO 队列、默认按钮「好」、保留
  `cancel` / `destructive` / `default` 样式；`dismissAlert(id, button)` 先切到下一条
  再 `setTimeout(0)` 执行 `onPress`（两步确认的第二个 `Alert.alert` 自然排到队尾），
  `onDismiss` 与回调异常都被吞掉，不影响后续对话框。
- 新增 `app/src/components/common/alert-host.tsx`：`AlertHost` 用
  `useSyncExternalStore` 订阅队列，`Overlay` 承载，居中 `WallpaperPlate` 卡片
  （宽 `min(屏宽-48, 360)`，圆角 3xl）；标题 + 可滚动正文（`selectable`）+
  底部描边按钮（2 个并排，其余竖排；destructive 红字、cancel muted 字、默认
  primary 字）；点背景或返回键关闭（`cancelable: false` 时禁用）。不铺实心底。
- `app/src/app/_layout.tsx` 在 `Stack` 后挂 `<AlertHost />`。
- 14 个文件把 `Alert` 的 import 从 `react-native` 换成 `lib/app-alert`（调用点
  一字不改）：`app/session/[id].tsx`、`app/archive-cleanup.tsx`、`app/sessions.tsx`、
  `app/settings.tsx`、`components/appearance/appearance-settings.tsx`、
  `components/chat/archive-settings.tsx`、`composer.tsx`、`download-action.tsx`、
  `download-history.tsx`、`download-settings.tsx`、`message-actions.tsx`、
  `session-files.tsx`、`voice-settings.tsx`、`components/common/line-prefs-sheet.tsx`。
- 回归测试：新增 `app-alert.test.ts`：队列/默认「好」/按钮回调测试，以及源码扫描
  断言所有 `Alert.alert` 调用文件都导入了 `app-alert`、没有从 `react-native` 导入
  `Alert`，且根布局含 `<AlertHost`。App **679/679**（677 + 2）、`tsc --noEmit` 0、
  `expo lint` 0；真机未自测（没有手机连接）。

**产物**

- APK **0.4.96**：75,637,850 B，SHA-256
  `C45027D557F9551EB965E11A33DEAA4D20EC4406277E9045D51B1A9E0A217738`，
  清单 versionCode **194** / versionName 0.4.96，config 0.4.96 / versionCode 194，
  bundle 6,174,496 B，entries 1322，只含 arm64-v8a，证书仍是 `A8552AC1…DC952`。
- 插件仍 **0.3.35**（本轮只改 App）。`dsh-remote/dist`、根目录、`_stage`、`DSH-分享`
  只留 0.4.96 APK + 0.3.35 tgz；两份 `SHA256SUMS.txt`、`说明.txt` / `安装说明.txt`
  与 `版本备份/说明.md` 已同步。

### 14.158 App 0.4.97：修 bug —— 退出 App 再回来，自己发的新消息又变空气泡

用户 2026-12-17（截图：两条自己发的浅蓝气泡，21:22 / 21:53，里面没有字）：
「那个在对话页面退出 app 再回来我发的新信息不显示的 bug 好像又回来了」。

**这是 0.4.87 / 0.4.89 同一类 bug，前两次没修到根。** 0.4.89 的做法是回前台给
自己消息行换 key 重建，但原生选择视图（`QuotableMessage` → `MessageSelectionView`，
为了长按选中后多出「引用」）仍然**直接包在按内容撑开的气泡里的可选中 TextView 外面**。
重进/重建只是重新走一遍同样的宽度关系，回到前台重新 attach 后仍可能把 TextView 量成
0 宽，于是气泡高度正常、文字不见。0.4.88 曾把原生选择视图和 `selectable` 整套去掉，
用户实测不再复现 —— 也印证问题与这层选择视图有关。

**这次的根因修法：把选择视图从「气泡内」移到「整行外」。**

- `user-message-row.tsx`：`<QuotableMessage enabled style={{ alignSelf: 'stretch' }}>`
  现在包住整个 `<Message>`（宽度由列表行决定，不再由内容宽度撑开）；气泡里的
  `<MessageBubbleText selectable>` 原样保留。`MessageSelectionView.bindTextActions()`
  本来就会递归找所有可选中 TextView，所以「长按选中 → 复制 / 引用 / 全选」仍照旧；
  气泡本身也不再被原生 FrameLayout 夹着量宽度。
- `message-actions.tsx`：`QuotableMessage` 新增可选 `style`，传给 `NativeSelection`
  （无原生选择视图的平台传给兜底 `View`）；助手消息不传 style，行为不变。
- `message-list.tsx`：去掉 `RowHighlight key={epoch}`（它之前会把所有行都重建），
  只保留 `UserMessageRow key={item.id + ":" + epoch}` —— 只重建自己发的消息行。
- `use-foreground-epoch.ts`：回到前台时立即 +1 之后，再在 500ms 后补一次 +1（清理
  定时器）。`AppState` 的 active 可能早于窗口真正恢复；延迟那次让选择视图在窗口稳定
  后再重建一次。两次都只影响自己的消息行。
- 回归测试：新增 `user-message-row.test.mjs`，扫描源码断言选择视图包整行（在
  `<Message>` 外）、气泡里仍是 `MessageBubbleText selectable`、`message-list` 不再用
  `<RowHighlight key={epoch}` 而 user 行 key 带 epoch。App **680/680**、`tsc --noEmit` 0、
  `expo lint` 0。
- **真机仍未自测**（没有手机连接）。这次动的是布局结构而不是再赌重建时机；仍需要
  用户按原路径验证。若还复现，下一步就要彻底放弃原生选择视图（改用只读 TextInput /
  其他选中方案），那会影响交互，需先和用户确认。

**产物**

- APK **0.4.97**：75,637,850 B，SHA-256
  `4F32F371300BF36B9BD56D50A764FECA6F0806445CA4A0432639EE8D17932914`，
  清单 versionCode **195** / versionName 0.4.97，config 0.4.97 / versionCode 195，
  bundle 6,174,800 B，entries 1322，只含 arm64-v8a，证书仍是 `A8552AC1…DC952`。
- 插件仍 **0.3.35**（本轮只改 App）。`dsh-remote/dist`、根目录、`_stage`、`DSH-分享`
  只留 0.4.97 APK + 0.3.35 tgz；两份 `SHA256SUMS.txt`、`说明.txt` / `安装说明.txt`
  与 `版本备份/说明.md` 已同步。

### 14.159 App 0.4.98：会话用量窗口改回屏幕中间的壁纸方框

用户 2026-12-17 23:44：「我手机连上了你可以测试一下，然后会话用量的二级窗口能不能
改成之前的中间一个方框显示，别改成底部显示」。

**会话用量窗口**：0.4.95 的 `UsageSheet` 是底部 sheet；这次改回屏幕中间：

- `usage-sheet.tsx`：`Modal` + `bg-black/45` 遮罩 + `flex-1 items-center justify-center`
  容器；`WallpaperPlate` 卡片宽 `min(屏宽-48, 360)`、`rounded-3xl`，标题「会话用量」、
  细分割线、可滚动明细（label 左 / value 右）、底部描边「好」按钮；无拖动把手、
  无 `rounded-t-3xl`、无 `justify-end`。点背景/返回键仍可关闭，不铺实心底。
- `usage-sheet.test.mjs` 增加「居中、不是底部」的源码断言。
- App **680/680**、`tsc --noEmit` 0、`expo lint` 0。

**真机测试：目前被 ADB 卡住。** 手机确实在通过局域网连插件（TCP 192.168.20.4:8790 ←
192.168.20.3:50760），但电脑上：

- `adb devices -l` 为空（USB PnP 里没有 Android/ADB 设备，只有摄像头/系统固件）；
- `adb connect 192.168.20.2/3/4/5:5555` 全部拒绝/超时；扫描 192.168.20.3 的 TCP 端口
  只开 25/110/143，没有无线调试端口；
- 因此这次**还没法装包、截屏、切后台复现**。需要用户在手机上打开「开发者选项 →
  USB 调试」并授权，或打开「无线调试」把 IP:端口 + 配对码发来（USB 连接时也要在手机
  上点「允许 USB 调试」）。在此之前 0.4.97 的空气泡修法、0.4.98 的居中窗口都只有
  自动化测试/源码检查，没有真机结果。

**产物**

- APK **0.4.98**：75,637,850 B，SHA-256
  `32393622A87A41C36F43A593211141A7A1E2B86337B0A5456B0F5A5EF5D3E753`，
  清单 versionCode **196** / versionName 0.4.98，config 0.4.98 / versionCode 196，
  bundle 6,174,945 B，entries 1322，只含 arm64-v8a，证书仍是 `A8552AC1…DC952`。
- 插件仍 **0.3.35**（本轮只改 App）。`dsh-remote/dist`、根目录、`_stage`、`DSH-分享`
  只留 0.4.98 APK + 0.3.35 tgz；两份 `SHA256SUMS.txt`、`说明.txt` / `安装说明.txt`
  与 `版本备份/说明.md` 已同步。

### 14.160 App 0.4.99：持续下载不等回合结束，提前收已发消息和已输出正文

用户 2026-12-18：「优化一下app的会话自动下载……不能把已经出现的新内容提前下了吗，
比如我这边发东西到会话，一定要等处理完再下载，不能先把我发的和已经输出的东西先下载吗」。

**为什么以前都要等回合结束**

- DSH 的 `assistant/message` 等 durable 事件要等一段模型输出结束才写会话日志；在那之前，
  屏幕上已经出现的文字只在 `agent/assistant-stream` 的 chunk 帧里。
- 以前只有当前打开的那条会话有本机订阅，`session.event` 顺手逐条入档；其它会话的持续下载
  只靠全局 `session.status(running=false)` 和 15 s 兜底扫描，所以看起来都是任务结束才下。
- 顺手查出一个 bug：`scheduleAutoFollow()` 给新建会话第一次
  `runArchiveSync(mode:'follow')` 后没有把档案转成 follow（`writeArchiveSnapshot` 只沿用
  旧 mode，新档案默认就是 snapshot），所以「持续下载全部」对之后新建的会话只存一次快照，
  下一轮不再更新。已在同一个 `.then` 里补 `applyFollowIfWanted(..., force:true)`。

**改法（只改 App，插件仍 0.3.35）**

| 文件 | 改动 |
|---|---|
| `app/src/lib/archive-live.ts` | 新增纯逻辑：`applyLiveFrame` 累积可见正文（思考块不进档案）、`liveFromSnapshot` 恢复订阅时的 in-flight baseline、`liveArchiveIsStale` 按 `startedAfterSeq` 判断最终事件是否已到、`archiveLiveEvent` 生成供离线回放用的合成 `assistant/message`（seq = 最后一条已存事件 + 0.5），以及旁路文件校验。 |
| `app/src/lib/archives.ts` | `.jsonl` 旁路文件 `<file>.live.json`：`readArchive` 在 follow 档案、且旁路未过期时追加合成事件；`includeLive:false` 供在线垫第一屏（避免和实时流重复）；`writeArchiveLive` 只在 follow 且未截断时写，正文为空就删；`clearArchiveLive` / 删除档案时一起清 `.live.json` 和 `.part`。索引里的 `events/bytes/lastSeq` 仍只算真实事件，容量账本不变。 |
| `app/src/lib/store.ts` | ① 后台订阅：持续、正在跑、且不是当前页的会话调用 `openSession(id, {maxMessages:1, turnWindow:{minMessages:1,minTurns:1}, assistantStream:true})`；状态帧、列表刷新、开关变化、前后台、断线 hello 都会对齐；`status` running=false 收订阅；hello 清理被杀死进程遗留的订阅。② 立即入档：`status` running=true 先 `scheduleArchiveCatchUp(...,250)`；`snapshot` 的 records 也按 seq 追进档案（后台订阅打开时补断档）。③ 逐字正文：所有 `assistant` 帧（当前会话 + 后台订阅）都进 `applyLiveFrame`，每 350 ms 合并写 `.live.json`；最终 `assistant/message`/`assistant/attempt`/`turn/start`/`turn/end` 到达后按水位判定过期并清掉；`status` running=false 不删旁路，免得最终事件还在路上就把已经输出的文字丢掉。④ 各删除/停止/截断/清空路径同步清内存状态和旁路。 |
| `app/src/lib/store.ts`（顺带修的两个点） | `applySnapshot()` 只在 `snapshot.sessionId === current.sessionId` 时才自动补「加载更早」；以前后台订阅的 snapshot 可能触发当前会话的多余历史请求。`applySessionEvent()` 的队列/上下文刷新也只在当前会话触发，后台事件不再多打请求。 |
| 测试 | 新增 `archive-live.test.ts` 8 条；`archives.test.mjs` 3 条（提前写旁路、最终事件判过期、snapshot 模式不写）；`reliability.test.mjs` 3 条（后台订阅、当前/快照不重复订阅、hello 清理遗留）＋1 条用内存文件系统确认 frame → `.live.json` → durable 事件清掉的接线。 |

**行为口径**

- App 连着电脑时，持续下载的会话只要还没结束：用户发的消息和已经写完的中间输出立即进档；
  正在逐字输出的正文约每 0.35 秒写一次旁路，手机上其它页面不用等整轮结束。
- 断网/退出 App 后，离线档案能读到已经输出的部分；最终 assistant 事件或 turn 事件到达后
  旁路自动失效，不会和正式消息重复。
- 聊天软件的后台冻结无法绕开：App 被系统挂起时收不到 SSE 帧，回到前台会补一次增量；
  这条限制没变。

**验证**

- App **695/695**、`tsc --noEmit` 0、`expo lint` 0。
- 真宿主 0.3.0-rc.2 / 插件 0.3.35 实测（`POST /v1/sessions/:id/open`，参数和 App 后台订阅
  相同）：订阅正在跑的会话能收到 `session.event`（user/message、assistant/message、
  tool/call…）和 `session.assistant` 的逐字 chunk。
- ADB 仍看不到手机（`adb devices -l` 为空），所以没有真机安装/截屏结果。

**产物**

- APK **0.4.99**：75,658,330 B，SHA-256
  `AE14DD05175DE47E75730B0BC3E454145AC9440E256AB0F9FA1AC82DC2F35964`，
  清单 versionCode **198** / versionName 0.4.99，config 0.4.99 / versionCode 198，
  bundle 6,193,376 B，entries 1322，只含 arm64-v8a，证书 `A8552AC1…DC952`。
- 插件仍 **0.3.35**（本轮只改 App）。`dsh-remote/dist`、根目录、`_stage`、`DSH-分享`
  只留 0.4.99 APK + 0.3.35 tgz；两份 `SHA256SUMS.txt`、`说明.txt` / `安装说明.txt`
  与 `版本备份/说明.md` 已同步。

### 14.161 App 0.5.00：修 bug —— 只剩一排操作图标、上面没有消息

用户 2026-12-19 截图（`session-9f31fcf0-c114-40cb-8b81-e0527e2d785f`
「词工双端卡顿排查与优化」）：「看看这种一堆图标但是没有东西是什么情况」。

**根因（这是 bug）**

- 实测这个会话 12:45:09 / 12:45:23 / 12:45:41 的 `assistant/message`：
  text 块分别只有 `"  "` / `" "` / `"  "`，旁边是 `reasoning` 和 `tool-call` 块。
- 离线档案按档案规则不存 reasoning / tool-call，但 `archive-format.trimBlocks` 当初只查
  `text.length === 0`，两个空格留下了；存档事件于是变成「只有 `"  "` 正文」的
  `assistant/message`。
- `transcript.buildTranscript` 又按 `if (parts.text || …)` 判断，空格算有内容；
  `chatRows` 的 `withoutReasoning` 只有在 reasoning 非空时才按 `text.trim()` 丢整条，
  档案事件没有 reasoning，于是留了下来；`showProcess:true` 时 `isThinkingOnly` 也要求
  reasoning 非空，同样不处理它。最后 `AssistantMessage` 渲染空白文本、`MessageActions`
  的 `if (!item.text)` 又因为空格是 truthy 而照画：一排复制/引用/赞踩/分支/用量/时间，
  上面什么也没有。
- 用实际会话 dump 走 `scrubEventForArchive → buildTranscript → chatRows` 可稳定复现
  这三条空白栏，与截图一一对得上。实时原始事件本来会被过程块吃掉；会露出来的是
  本地档案铺屏 / 旧档案里的这种记录。
- 截图上面两个 `text` 代码块是另一回事：模型把那串 `<thinking>…</thinking>` 写进了
  **text 通道**，又带前导空格，Markdown 当 indented code block 显示；它们是真实内容，
  不是空消息。

**改法**

| 文件 | 改动 |
|---|---|
| `app/src/lib/transcript.ts` | 助手消息先把「去空白后为空」的 text / reasoning 归一成空串，再决定是否生成 assistant item；工具调用照常处理（只有工具的那一步本来就不该有消息气泡）。 |
| `app/src/components/chat/beautiful/transcript-groups.ts` | 抽 `hasAssistantBody`；`isThinkingOnly` 复用它；`withoutReasoning` 对没有正文/图片的 assistant 一律丢，不管有没有 reasoning；`chatRows` 先滤掉既无正文/图片、也无 reasoning 的 assistant 项。 |
| `app/src/components/chat/assistant-message.tsx`、`message-actions.tsx` | 正文和操作条都按 `trim()` 判空，旧档案里已经生成的空白 assistant 项也不会再画图标。 |
| `app/src/lib/archive-format.ts` | `trimBlocks` 丢弃去空白后为空的 text 块，新档案不再保存这种只有空格的消息。 |
| 测试 | `transcript.test.ts` 1 条、`beautiful-transcript.test.ts` 1 条、`archive-format.test.ts` 原条目追加「空格正文 + reasoning + tool-call 不存档」断言。 |

**验证**

- App **697/697**、`tsc --noEmit` 0、`expo lint` 0。
- 用真实会话 dump 重跑档案回放，12:45 的三条空白操作栏已消失（存档侧同样不再保留）。
- ADB 现在有 `emulator-5554`（x86_64 / Android 13）；本包是 arm64-only，
  `adb install` 报 `INSTALL_FAILED_NO_MATCHING_ABIS`，真机/模拟器 UI 复测仍做不了。

**产物**

- APK **0.5.00**：75,658,330 B，SHA-256
  `325B6DE34237214917F5199BA0A60DF81F79FF4832E02665225970ADC8C33222`，
  清单 versionCode **199** / versionName 0.5.00，config 0.5.00 / versionCode 199，
  bundle 6,193,730 B，entries 1322，只含 arm64-v8a，证书 `A8552AC1…DC952`。
- 插件仍 **0.3.35**（本轮只改 App）。`dsh-remote/dist`、根目录、`_stage`、`DSH-分享`
  只留 0.5.00 APK + 0.3.35 tgz；两份 `SHA256SUMS.txt`、`说明.txt` / `安装说明.txt`
  与 `版本备份/说明.md` 已同步。

### 14.162 App 0.5.01：修 bug —— 有「有新内容」角标却不自动下载

用户 2026-12-19 15:29 截图（项目「词工」· 会话「词工双端卡顿排查与优化」显示
「3 分钟前 · 有新内容 · 103 KB · 运行中」）：「为什么 app 明明识别到了但是不自动
下载新内容呢」。

**根因（这是 bug）**

1. **项目级持续下载的键对不上。** `followProjects` 里存的是 `projects.sessionProjectId(row)`
   的形状（`workspace:<workspaceId>` 或 `projectPath(cwd)`），但
   `applyFollowIfWanted(sessionId, { projectId: row.workspaceId })` 拿到的是**原始
   workspaceId**，又直接查 `isProjectFollowed(workspaceId)`，永远查不到。结果：
   - 「持续下载整个项目」开着时，已有快照档案在刷新/重下后不会转回 follow
     （只有用户点开项目开关那次走 `force:true` 才会转）；
   - 升级前建的、或重下/清空后重建的档案会停在 snapshot：App 用时间戳照样显示
     「有新内容」，但 `reconcileArchiveLiveFollows` 只给 mode=follow 的会话开后台
     订阅，所以永远不自动下。
2. **断线/插件重启后后台订阅假活。** `archiveLiveSubs` 只记在 App 内存；SSE reconnect
   的 `hello.subscriptions` 是服务器真实清单。以前 hello 只关掉「没用的」，不会把
   「本地以为开着、服务器已经没了」的后台订阅摘掉，`reconcile` 便继续跳过它。
   DSH/插件重启或断线期间上游结束后，App 收不到任何事件却一直以为自己还在追更。
3. **对齐时机不全。** `scheduleAutoFollow()` 只在刷新列表/新增会话/点开关时跑；
   启动时 `followAll`/项目关注表异步读完、或会话后来开跑，都不会再对齐已有快照。

**改法（只改 App，插件仍 0.3.35）**

| 文件 | 改动 |
|---|---|
| `app/src/lib/store.ts` | `applyFollowIfWanted` 增加 `projectKey`，同时接受键本身和 `workspace:<id>` 两种写法；所有调用点传 `sessionProjectId(row)`（`scheduleAutoFollow`、单条下载/重下、项目下载）。`archiveDownloadProject` 选项支持 `projectKey`；项目页调用传 `project.id`。 |
| `app/src/lib/store.ts` | `restore()` 读完 `archiveFollowAll` / `followedProjects` 后立刻 `scheduleAutoFollow()` + `reconcileArchiveLiveFollows()`；收到 `status(running=true)` 也先 `scheduleAutoFollow()`，让刚开跑的会话/旧快照及时转持续并补一次增量。 |
| `app/src/lib/store.ts` | `hello` 用服务器的 `subscriptions` 重建本地后台订阅账本：服务器没有的本地条目删掉（随后 `reconcile` 会重开），服务器有且仍该追的保留/认领，多余的关掉。 |
| `app/src/app/sessions.tsx` | 项目页「下载整个项目 / 重新下载整个项目」传 `projectKey: project.id`。 |
| 测试 | `reliability.test.mjs` +2：仅存 raw workspaceId 的已关注项目快照会转 follow；hello 空订阅清单会重开丢失的后台订阅。 |

**口径**

- 「有新内容」角标只说明档案落后；**会话菜单里写的是「持续下载」**（不是「停止持续下载」）
  时仍是快照，不会自动下，需要点一次；写「停止持续下载」或项目开着持续下载才会自动跟。
- 0.5.01 起，已关注项目的旧快照在启动/刷新/开跑时会自动转持续并补增量；后台订阅丢了
  也会在 hello 对账后自动重开。

**验证**

- App **699/699**、`tsc --noEmit` 0、`expo lint` 0。
- ADB 当前没有手机（只有此前 x86_64 模拟器也连不上 arm64 包），本轮没有真机 UI 复测；
  逻辑由 store/reliability 单测覆盖。

**产物**

- APK **0.5.01**：75,658,330 B，SHA-256
  `8BF57E0C913BC57C62EAE4014E04DD1281EA010A0118475753C2FC1C1959E81C`，
  清单 versionCode **200** / versionName 0.5.01，config 0.5.01 / versionCode 200，
  bundle 6,194,513 B，entries 1322，只含 arm64-v8a，证书 `A8552AC1…DC952`。
- 插件仍 **0.3.35**（本轮只改 App）。`dsh-remote/dist`、根目录、`_stage`、`DSH-分享`
  只留 0.5.01 APK + 0.3.35 tgz；两份 `SHA256SUMS.txt`、`说明.txt` / `安装说明.txt`
  与 `版本备份/说明.md` 已同步。

### 14.163 App 0.5.02 + 插件 0.3.36：网关检测读取账号积分，模型明细默认折叠

用户 2026-12-20：把 WorkBuddy 网关各账号的积分情况（剩余多少、临期多久、什么时候
到期）接进 App 的网关检测；每次更新检测时自动查一遍，写在模型明细下面。模型明细
默认把可用模型合并显示总数，展开后看具体，不可用的直接展开，避免一屏几十行。

**插件 0.3.36**

| 文件 | 改动 |
|---|---|
| `plugin/src/net/workbuddy.mjs` | 面板登录、`/accounts` 成功后再逐个账号请求 `GET /accounts/credits/detail?uid=…&refresh=1`（带 `X-Panel-Token`，单账号 10 s 超时，最多 3 个并发）；响应新增 `credits`：`name/remain/size/used/updatedAt/packages[]`。只保留 `remain>0` 且未过期的包；`no_expiry` 的包 `expiresAt:null`，其余把网关的本地时间 `YYYY-MM-DD HH:MM:SS` 换算成 epoch 秒。单个账号失败只写该行 `error`，不影响模型检测；公开模式/账号列表失败时不带 `credits`。 |
| `plugin/test/workbuddy.test.mjs` | 假网关新增 `/accounts/credits/detail`；断言密码模式下 7 个账号逐个请求、`refresh=1`、token 头正确；新增「单账号刷新失败只影响该行」「零剩余/已过期/过去时间的包不发送」两例。插件 **221/221**。 |

**App 0.5.02**

| 文件 | 改动 |
|---|---|
| `app/src/lib/types.ts` | 新增 `WorkBuddyCreditPackage` / `WorkBuddyCreditDetail`；`WorkBuddyCheck.credits?`。 |
| `app/src/lib/client.ts` | `WORKBUDDY_TIMEOUT_MS` 30 s → 60 s（积分刷新比原来多一段，但仍保留超时）。 |
| `app/src/lib/workbuddy-cache.ts` | 缓存解析补上 `credits`（逐字段当不可信数据，丢掉坏行/坏包）；旧缓存没有 `credits` 仍然能读。 |
| `app/src/lib/workbuddy.ts` | 新增 `workbuddyHasCreditDetails`（0.3.36+）、`workbuddyCreditNumber`、`workbuddyCreditExpiryLabel`、`workbuddyCreditAccountText`、`workbuddyCreditSummary`；版本比较抽成 `versionAtLeast`。到期倒计时以 `checkedAt` 为基准，缓存结果不会因隔天打开而变成另一套天数。 |
| `app/src/app/workbuddy-check.tsx` | 模型明细拆成「不可用」和「可用」：不可用模型直接展开；可用模型合并成一行「可用模型 N + 箭头」，点开才列具体，汇总行写出部分账号限流的可用模型数。模型明细下方新增「账号积分」卡：总剩余、30 天内到期、每个账号的剩余和最近到期包（`MM-DD HH:mm（N 天后）`）；刷新失败显示该行原因。卡片只在插件 0.3.36+ 或缓存里已有 `credits` 时出现。 |
| 测试 | `workbuddy.test.ts` +5（版本门槛、数字格式、到期标签、账号行合并同到期包、汇总）；新增 `workbuddy-screen.test.mjs` 2 条（可用合并/不可用展开的源码断言、积分卡在模型明细之后）；`workbuddy-cache.test.mjs` 往返与坏数据补 `credits`。App **706/706**、`tsc --noEmit` 0、`expo lint` 0。 |

**真网关探测**

- 用新插件代码直接对真实 wb-proxy（`127.0.0.1:8788`）跑 `checkWorkBuddy`：
  7 个账号、25 个模型，5.8 s；7 个账号积分全部刷新成功（例如当时合计剩余
  9,093.55，30 天内到期 6,915.16）。数据会随使用变化，这里只作为链路验证。
- 真机 UI 仍未复测：ADB 只有 x86_64 模拟器，装不了 arm64-only 包；布局按
  `workbuddy-check.tsx` 的 11/14px 字号和两行式账号行核对。

**产物**

- APK **0.5.02**：75,666,522 B，SHA-256
  `E292BE22E967DBA47A862EE004FCDDA9DC4A8327A21DF0AC49DB723E91949A49`，
  清单 versionCode **201** / versionName 0.5.02，config 0.5.02 / versionCode 201，
  bundle 6,202,853 B，entries 1322，只含 arm64-v8a，证书仍是 `A8552AC1…DC952`。
- 插件 **0.3.36**：`dsh-remote-harness-0.3.36.tgz`，166,458 B，SHA-256
  `E9DF164AEDBC53D7AE22A804946517F0B02B9A5B65373A2D4B8AA83C1AC41720`。
  本机 profile 的 `package.json`、`pnpm-lock.yaml`、`node_modules/dsh-remote-harness`
  已换成 0.3.36；上一版备份为 `.dsh-remote-harness-0.3.35.bak`。**当前 DSH 进程仍
  运行 0.3.35，重启 DSH 后才会加载 0.3.36**；真宿主积分探测待重启后复测。
- `dsh-remote/dist`、根目录、`_stage`、`DSH-分享` 只留 0.5.02 APK + 0.3.36 tgz；
  两份 `SHA256SUMS.txt`、`说明.txt` / `安装说明.txt` 与 `版本备份/说明.md` 已同步。

### 14.164 App 0.5.03 + 插件 0.3.37：模型两版计数、积分排版与排序

用户 2026-12-20 晚：

1. 模型明细的展开放到「共多少个模型」那一行最右边，不再单独占一行；同一行还要写
   国内版多少模型、国际版多少模型（写总数即可）。
2. 账号积分的汇总（账号数/剩余积分 和 30 天内到期）并成一行；账号下面的最近到期
   数字加「分」，到期时间写年份；不同账号的金额宽度不一样，日期列由 App 自行对齐。
3. 账号积分最右边加排序：国内/国外、到期时间、积分多少；正序/倒序各是一个选项。
   默认国内在前、国外在后，算正序。
4. 设置页「重启 DSH」只做评估，不实现（当天只做前三项）。

**插件 0.3.37**

| 文件 | 改动 |
|---|---|
| `plugin/src/net/workbuddy.mjs` | `/v1/models` 改为并行读取 `?realm=cn` 与 `?realm=intl`（各 5 s），返回 `entries[]`（每项带 `realm`）、两版数量 `counts` 和失败版本；一版失败时另一版照常返回。`summary` 新增 `modelsCn/modelsIntl/modelRealmErrors`，`models` 总数为两版条目数（同名模型在两版里各算一行）。模型可用性行按严重度→国内/国际→模型名排序并带 `realm`。积分行补 `realm`。 |
| `plugin/test/workbuddy.test.mjs` | 假网关按 realm 返回模型目录；断言两版计数、模型行 realm、同名模型跨版分行；新增「国际版目录失败仍保留国内版」「同名模型两版各一行」两例。插件 **223/223**。 |

**App 0.5.03**

| 文件 | 改动 |
|---|---|
| `app/src/lib/types.ts`、`workbuddy-cache.ts` | 模型行/积分行新增 `realm`；`WorkBuddySummary` 新增 `modelsCn/modelsIntl/modelRealmErrors`；缓存解析保留 `realm`（旧缓存没有也能读）。 |
| `app/src/lib/workbuddy.ts` | 新增 `workbuddyRealmLabel`、`workbuddyCreditLine`、`workbuddyCreditSort`、`WorkBuddyCreditSort*`、默认排序常量；到期时间格式改为 `YYYY-MM-DD HH:mm（N 天后）`；账号行金额带「分」；排序失败账号始终最后、无到期包在到期时间排序里始终最后（倒序也不翻到前面）。 |
| `app/src/components/common/screen.tsx` | `SectionCard` 新增可选 `right`，标题行改为可放右侧控件；旧调用不受影响。 |
| `app/src/app/workbuddy-check.tsx` | 模型明细把展开控件并入「共 N 个模型（国内版 X · 国际版 Y）」行最右；可用模型不再单独一行，展开后列具体；不可用模型仍直接展开。积分汇总合成一行（`7 个账号 · 剩余 … 分 · 30 天内到期 … 分`）；账号行改为「标签 + 固定宽度右对齐金额列 + 日期列」，日期列对齐。账号积分标题右侧加「排序」菜单（两版、到期时间、积分多少；正序/倒序），默认国内前国外后正序。 |
| 测试 | `workbuddy.test.ts` 新增排序/两版标签/到期年份/金额单位/`workbuddyCreditLine` 断言；`workbuddy-screen.test.mjs` 改为断言展开在计数行、积分日期列/排序接线。App **708/708**、`tsc --noEmit` 0、`expo lint` 0。 |

**真网关探测**

- 新插件代码直接对真实 wb-proxy（`127.0.0.1:8788`）跑 `checkWorkBuddy`：63 个模型
  （国内版 25 / 国际版 38），63/63 可用；7 个账号积分都带 `realm`，默认排序先出 4 个
  国内账号再出 3 个国际账号。
- 真机 UI 仍未复测：ADB 只有 x86_64 模拟器，装不了 arm64-only 包；布局按 11px 字号、
  288pt 卡片内容宽度核对：汇总行约 265pt，日期行约 270pt。

**产物**

- APK **0.5.03**：75,670,618 B，SHA-256
  `603A43FA2F01347709B6C8DFA2435A5BA2DEB16B1CCEE4D9F2ACBB05161FDE1D`，
  清单 versionCode **202** / versionName 0.5.03，config 0.5.03 / versionCode 202，
  bundle 6,207,703 B，entries 1322，只含 arm64-v8a，证书仍是 `A8552AC1…DC952`。
- 插件 **0.3.37**：`dsh-remote-harness-0.3.37.tgz`，167,086 B，SHA-256
  `F1A91D52B400A0A2F488E30415DA7A269975B9718C80A705014CD9C69D782792`。
  本机 profile 已换成 0.3.37；上一版备份 `.dsh-remote-harness-0.3.36.bak`。
  **当前 DSH 进程仍在运行 0.3.36，重启后才会加载 0.3.37**。
- `dsh-remote/dist`、根目录、`_stage`、`DSH-分享` 只留 0.5.03 APK + 0.3.37 tgz；
  两份 `SHA256SUMS.txt`、`说明.txt` / `安装说明.txt` 与 `版本备份/说明.md` 已同步。

### 14.165 App 0.5.04：模型明细只留一行，积分金额/日期位置修正

用户 2026-12-20 23: 前两版看出来的排版问题：

1. 模型明细只留一行：「全部可用」或「X 个可用 · Y 个不可用 · Z 个部分限流」直接接在
   「共 N 个模型（国内版 X · 国际版 Y）」后面，不再单独占一行；展开箭头仍在同一行最右。
2. 账号行里「最近到期」和分数之间的固定宽度空格太大：金额改成紧跟标签（`ml-2`），
   日期列用固定 `150px` 宽度放到行右侧、文字仍左对齐；这样金额离标签近，日期整列
   右移，最后一个 `）` 接近右边缘，但日期起点仍对齐。

**App 0.5.04**

| 文件 | 改动 |
|---|---|
| `app/src/app/workbuddy-check.tsx` | 模型明细把 `statusText` 拼进 `countText`，删掉第二行；账号行改成「标签 + 紧跟金额 + `flex-1` 空白 + 固定宽度日期列（`w-[150px] text-left`）」。 |
| 测试 | `workbuddy-screen.test.mjs` 更新为断言 `countText` 包含 `statusText`，并加金额紧跟标签、日期列固定宽左对齐的源码断言。App **708/708**、`tsc --noEmit` 0、`expo lint` 0。 |

**产物**

- APK **0.5.04**：75,674,714 B，SHA-256
  `5A424AEF8477F587211B12B07F5047B04B97CF96F3B915B8202B56C8C8F62F2E`，
  清单 versionCode **203** / versionName 0.5.04，config 0.5.04 / versionCode 203，
  bundle 6,207,982 B，entries 1322，只含 arm64-v8a，证书仍是 `A8552AC1…DC952`。
- 插件仍 **0.3.37**（本轮只改 App）。`dsh-remote/dist`、根目录、`_stage`、`DSH-分享`
  只留 0.5.04 APK + 0.3.37 tgz；两份 `SHA256SUMS.txt`、`说明.txt` / `安装说明.txt` 与
  `版本备份/说明.md` 已同步。

### 14.166 App 0.5.05：账号积分每个账号标注国内版/国际版

用户 2026-12-20：账号积分里的每个账号也要标出国内版还是国际版，括号直接写在账号
右边即可。

**App 0.5.05**

| 文件 | 改动 |
|---|---|
| `app/src/app/workbuddy-check.tsx` | 抽出 `CreditAccountName`：账号名后面跟 `（国内版）/（国际版）`（由 `workbuddyRealmLabel(row.realm)` 得出），标签用 10px、账号名 `flex-1` 可截断；正常行和刷新失败行共用。账号行外层间距从 `gap-3` 改为 `gap-2`，给标签留宽度。 |
| 测试 | `workbuddy-screen.test.mjs` 加 `workbuddyRealmLabel(row.realm)` 与括号标签的源码断言。App **708/708**、`tsc --noEmit` 0、`expo lint` 0。 |

**产物**

- APK **0.5.05**：75,674,714 B，SHA-256
  `CC412349F0A1DB86EF3D8AC551DA986052F91E1EB95508C6124F3D683A03D08C`，
  清单 versionCode **204** / versionName 0.5.05，config 0.5.05 / versionCode 204，
  bundle 6,208,377 B，entries 1322，只含 arm64-v8a，证书仍是 `A8552AC1…DC952`。
- 插件仍 **0.3.37**（本轮只改 App）。`dsh-remote/dist`、根目录、`_stage`、`DSH-分享`
  只留 0.5.05 APK + 0.3.37 tgz；两份 `SHA256SUMS.txt`、`说明.txt` / `安装说明.txt` 与
  `版本备份/说明.md` 已同步。

### 14.167 App 0.5.06：账号标注紧跟名字，日期列不再截断

用户 2026-12-20 截图：账号名后面的（国内版/国际版）被推到行右边，原因是账号名用了
`flex-1`，标签被挤到剩余宽度末尾；另外日期列 150px 太窄，出现「（20 天…」截断。

**App 0.5.06**

| 文件 | 改动 |
|---|---|
| `app/src/app/workbuddy-check.tsx` | `CreditAccountName` 的账号名从 `min-w-0 flex-1` 改成 `min-w-0 shrink`，标签（`shrink-0`）紧跟在名字后面；只有名字太长时才收缩。日期列 `w-[150px]` → `w-[176px]`，保留左对齐和靠右的位置。 |
| 测试 | `workbuddy-screen.test.mjs` 断言账号名 `min-w-0 shrink` 与日期列 `w-[176px]`。App **708/708**、`tsc --noEmit` 0、`expo lint` 0。 |

**产物**

- APK **0.5.06**：75,674,714 B，SHA-256
  `A46EEB94BF4F9790F5036B3AE9A4227D662DC65CCE6036CB9ED5931C9DF09E46`，
  清单 versionCode **205** / versionName 0.5.06，config 0.5.06 / versionCode 205，
  bundle 6,208,464 B，entries 1322，只含 arm64-v8a，证书仍是 `A8552AC1…DC952`。
- 插件仍 **0.3.37**（本轮只改 App）。`dsh-remote/dist`、根目录、`_stage`、`DSH-分享`
  只留 0.5.06 APK + 0.3.37 tgz；两份 `SHA256SUMS.txt`、`说明.txt` / `安装说明.txt` 与
  `版本备份/说明.md` 已同步。

### 14.168 App 0.5.07：日期列往右收一点

用户 2026-12-20 截图：0.5.06 的日期列 176px 不再截断，但整列比 150px 时往左挪得
太多。按截图实测，日期文字约 150px 宽；150px 会截断，176px 留白过多。收窄到
160px：完整日期放得下，日期整体比 0.5.06 往右移 16px，右括号接近右边缘，文字
仍然左对齐。

**App 0.5.07**

| 文件 | 改动 |
|---|---|
| `app/src/app/workbuddy-check.tsx` | 日期列 `w-[176px]` → `w-[160px]`。 |
| 测试 | `workbuddy-screen.test.mjs` 的宽度断言改为 160px。App **708/708**、`tsc --noEmit` 0、`expo lint` 0。 |

**产物**

- APK **0.5.07**：75,674,714 B，SHA-256
  `7017F6892E375496F67A32FE0C25F3D74A84C866F6F76276B13D295BF324CB6E`，
  清单 versionCode **206** / versionName 0.5.07，config 0.5.07 / versionCode 206，
  bundle 6,208,505 B，entries 1322，只含 arm64-v8a，证书仍是 `A8552AC1…DC952`。
- 插件仍 **0.3.37**（本轮只改 App）。`dsh-remote/dist`、根目录、`_stage`、`DSH-分享`
  只留 0.5.07 APK + 0.3.37 tgz；两份 `SHA256SUMS.txt`、`说明.txt` / `安装说明.txt` 与
  `版本备份/说明.md` 已同步。

### 14.169 App 0.5.08：日期列定为 152px

用户 2026-12-20：相比 154px 预览，选择 152px 出包。日期行仍完整显示、左对齐；
152px 比 153/154px 再往右一点，右括号更接近右边缘。

**App 0.5.08**

| 文件 | 改动 |
|---|---|
| `app/src/app/workbuddy-check.tsx` | 日期列 `w-[154px]` → `w-[152px]`。 |
| 测试 | `workbuddy-screen.test.mjs` 的宽度断言改为 152px。App **708/708**、`tsc --noEmit` 0、`expo lint` 0。 |

**产物**

- APK **0.5.08**：75,674,714 B，SHA-256
  `CDDADB618DF16851E426FCEE34461A29CEE55DBF411FB3F3E4BFE3CD71D3C078`，
  清单 versionCode **207** / versionName 0.5.08，config 0.5.08 / versionCode 207，
  bundle 6,208,537 B，entries 1322，只含 arm64-v8a，证书仍是 `A8552AC1…DC952`。
- 插件仍 **0.3.37**（本轮只改 App）。`dsh-remote/dist`、根目录、`_stage`、`DSH-分享`
  只留 0.5.08 APK + 0.3.37 tgz；两份 `SHA256SUMS.txt`、`说明.txt` / `安装说明.txt` 与
  `版本备份/说明.md` 已同步。

### 14.170 App 0.5.09：日期列由 App 实测宽度，自动决定是否往左扩

用户 2026-12-20：不要再用固定宽度猜；让 App 自己测试日期文字会不会因为位置不够被
截断，再按测出来的数据往左移一点。实现：

- `CreditList` 先收集所有有效的到期日期字符串（去重），渲染一份 `opacity:0`、
  `position:absolute`、与可见日期同样 `text-[11px]/leading-4/tabular-nums` 的隐藏
  `Text`，用 `onLayout` 读实际文字宽度。
- 日期列宽 = `Math.max(152, Math.ceil(实测最大宽度))`：152px 是右侧基准；实测更大时
  自动往左扩到刚好容纳，最大那条的右括号到边缘；不超过 152px 时保持 152px。
- 可见日期仍用同一个固定列宽、文字左对齐，所以各行日期起点对齐。

**App 0.5.09**

| 文件 | 改动 |
|---|---|
| `app/src/app/workbuddy-check.tsx` | 新增 `CreditList`：隐藏测量 + `dateWidth` 状态；`CreditRow` 接收 `dateWidth`，日期 `Text` 用 `style={{ width: dateWidth }}` 替代固定 `w-[152px]`。 |
| 测试 | `workbuddy-screen.test.mjs` 断言隐藏测量 `onLayout`、`Math.max(152, Math.ceil(maxWidth))` 与 `width: dateWidth`。App **708/708**、`tsc --noEmit` 0、`expo lint` 0。 |

**产物**

- APK **0.5.09**：75,674,714 B，SHA-256
  `9CBF1FB49EF1EAB93EA4700E0594DC1C130442EC63124D1C8BFCFB25789C27F4`，
  清单 versionCode **208** / versionName 0.5.09，config 0.5.09 / versionCode 208，
  bundle 6,210,192 B，entries 1322，只含 arm64-v8a，证书仍是 `A8552AC1…DC952`。
- 插件仍 **0.3.37**（本轮只改 App）。`dsh-remote/dist`、根目录、`_stage`、`DSH-分享`
  只留 0.5.09 APK + 0.3.37 tgz；两份 `SHA256SUMS.txt`、`说明.txt` / `安装说明.txt` 与
  `版本备份/说明.md` 已同步。

### 14.171 App 0.5.10：日期列去掉 152px 下限

用户 2026-12-20：既然是 App 自己测，就不要限制 152px；实测这些账号的日期宽度后，
统一用能容纳全部日期的最小宽度，再保持左对齐。

**App 0.5.10**

| 文件 | 改动 |
|---|---|
| `app/src/app/workbuddy-check.tsx` | `dateWidth` 从 `Math.max(152, Math.ceil(maxWidth))` 改为 `maxWidth > 0 ? Math.ceil(maxWidth) : 152`：152 只在还没测到宽度时兜底，测到后直接取实测最大值（能放下所有日期的最小统一列宽）。日期列仍左对齐。 |
| 测试 | `workbuddy-screen.test.mjs` 的宽度公式断言同步改为实测取最大值。App **708/708**、`tsc --noEmit` 0、`expo lint` 0。 |

**产物**

- APK **0.5.10**：75,674,714 B，SHA-256
  `5E7ECCB273A9D2408EF8B3682FF66A2F8D669D5D331256B660A4C18FD4768105`，
  清单 versionCode **209** / versionName 0.5.10，config 0.5.10 / versionCode 209，
  bundle 6,210,178 B，entries 1322，只含 arm64-v8a，证书仍是 `A8552AC1…DC952`。
- 插件仍 **0.3.37**（本轮只改 App）。`dsh-remote/dist`、根目录、`_stage`、`DSH-分享`
  只留 0.5.10 APK + 0.3.37 tgz；两份 `SHA256SUMS.txt`、`说明.txt` / `安装说明.txt` 与
  `版本备份/说明.md` 已同步。

### 14.172 App 0.5.11 + 插件 0.3.38：设置里重启 DSH（Windows / macOS / Linux）

用户 2026-12-21：完成昨天第 4 项「设置里加重启 DSH」，macOS 和 Linux 也一起做；要求
不增加单独的文件，只装 App + 插件就能用。

**做法**

- 插件运行在 DSH 自己的进程里，不能从进程内部停掉自己再拉起。所以用同一个 Node /
  Electron 可执行文件、`-e` 内联脚本起一个**脱离宿主**的辅助进程：等 HTTP 响应写完
  （1.5 s）→ 先停 Electron 主进程、再停 host（Desktop），或停自己（CLI/web）→ 等进程
  退出 → 用同一可执行文件和参数重新启动。不写任何文件，也不在电脑上安装额外脚本。
- Desktop 判定：`process.versions.electron` 有值、有 IPC（`process.send`）且
  `ppid > 1`。重启时启动 Electron 可执行文件本身（不带 host 参数），并去掉
  `ELECTRON_RUN_AS_NODE`（否则会以 Node 模式启动）；macOS 用 `.app` 里的可执行文件，
  Linux AppImage 用 `APPIMAGE` 指向的原文件（临时挂载点会随进程消失）。
- CLI/web 判定：其余情况。用 `process.execPath` + 原 `execArgv` + 原 `argv` 重启。
- 辅助进程不杀自己的父进程树以外的任何东西；`pid <= 1` 一律跳过，避免误杀 init。

**插件 0.3.38**

| 文件 | 改动 |
|---|---|
| `plugin/src/net/restart.mjs` | 新增：`planRestart()`（desktop/cli 两套重启计划）、`RESTART_HELPER`（内联辅助脚本）、`createRestartController()`（只起一次 helper，`pending` 期间重复请求不重复启动）。 |
| `plugin/src/net/service.mjs` | `DEFAULT_CAPABILITIES.restart: false`；`hostDescriptor` 里 `restart: controller.available()`；新增 `restartHost()`，不可用时 503 `feature-unavailable`。 |
| `plugin/src/net/server.mjs` | 新增 `POST /v1/host/restart`（需要设备 token）。 |
| `plugin/src/net/app.mjs` | 运行时创建 restart 控制器，测试可注入桩。 |
| 测试 | 新增 `plugin/test/restart.test.mjs` 9 例：Windows/macOS 桌面计划、Linux AppImage、CLI/web 参数、无入口不可重启、只起一次 helper、不可用不启动、路由鉴权/503。插件 **232/232**。 |

**App 0.5.11**

| 文件 | 改动 |
|---|---|
| `app/src/lib/types.ts`、`client.ts`、`store.ts` | 新增 `Capabilities.restart`、`HostRestartResult`、`client.restartHost()`（POST `/v1/host/restart`，15 s，不自动重试）、`actions.restartHost()`。 |
| `app/src/app/settings.tsx` | 「连接操作」卡片新增「重启电脑端 DSH」按钮（只在 `capabilities.restart` 时显示）；二次确认后请求，显示「重启中，等待电脑重新连上…」；连接断开后再连上时提示「电脑端已重新连上」，30 s 兜底恢复按钮。 |
| 测试 | 新增 `host-restart.test.mjs` 2 例（client 请求、设置页接线与确认文案）。App **710/710**、`tsc --noEmit` 0、`expo lint` 0。 |

**本机验证**

- 用真实的辅助脚本做了三组 Windows 实测：① 杀掉普通 dummy 进程并拉起新进程（成功）；
  ② 用 Electron 可执行文件的 Node 模式跑辅助脚本，同样杀掉并拉起（成功）；
  ③ 辅助脚本的父进程就是被杀的进程时，辅助脚本存活并完成重启（成功）。
- 未直接在本机对正在运行的 DSH 调用重启：那会中断当前会话。真宿主上的按钮验证放在
  手动重启 DSH 加载 0.3.38 之后。

**产物**

- APK **0.5.11**：75,678,810 B，SHA-256
  `4DD37208847EB0C38F608F099319A95BD3FF06C48A37C38ED823A4B828648D93`，
  清单 versionCode **210** / versionName 0.5.11，config 0.5.11 / versionCode 210，
  bundle 6,213,150 B，entries 1322，只含 arm64-v8a，证书仍是 `A8552AC1…DC952`。
- 插件 **0.3.38**：`dsh-remote-harness-0.3.38.tgz`，170,332 B，SHA-256
  `1252FB21DF94FDDD5302E90DED76E32A97FBC039DBB9D5606C859911E39BC075`。
  本机 profile 已换成 0.3.38；上一版备份 `.dsh-remote-harness-0.3.37.bak`。
  **当前 DSH 进程仍在运行 0.3.37，需手动重启一次 DSH 后按钮才会出现**。
- `dsh-remote/dist`、根目录、`_stage`、`DSH-分享` 只留 0.5.11 APK + 0.3.38 tgz；
  两份 `SHA256SUMS.txt`、`说明.txt` / `安装说明.txt` 与 `版本备份/说明.md` 已同步。

### 14.173 App 0.5.12 + 插件 0.3.39：连接操作重排，新增「关闭电脑」

用户 2026-12-21：

1. 删掉重启后的「电脑端已重新连上」提示行；无论成功失败都不要这行。
2. 连接操作：第一行「重新配对 + 断开连接」，第二行「重启 DSH + 退出应用」。
3. 第三行新增「用 App 关闭电脑」，也不要提示行。

**插件 0.3.39**

| 文件 | 改动 |
|---|---|
| `plugin/src/net/restart.mjs` | 新增 `planShutdown()`：Windows 用 `%SystemRoot%\System32\shutdown.exe /s /t 0`，macOS 用 `/usr/bin/osascript -e 'tell application "System Events" to shut down'`，Linux 有 systemd 用 `systemctl poweroff`、否则 `shutdown -h now`。复用同一个内联辅助脚本与 `createRestartController()`（`label` 可设）；关机计划 `killPids: []`、`delayMs: 1500`。 |
| `plugin/src/net/service.mjs`、`server.mjs`、`app.mjs` | `DEFAULT_CAPABILITIES.shutdown`；`POST /v1/host/shutdown` 必须带 `{ confirm: true }`（否则 400），不可用 503；运行时创建 shutdown 控制器，测试可注入桩。 |
| 测试 | 新增 `plugin/test/shutdown.test.mjs` 7 例（三平台计划、无 systemd、unsupported、只起一次 helper、路由鉴权/confirm/503）。插件 **239/239**。 |

**App 0.5.12**

| 文件 | 改动 |
|---|---|
| `app/src/lib/types.ts`、`client.ts`、`store.ts` | 新增 `Capabilities.shutdown`、`HostShutdownResult`、`client.shutdownHost()`（POST `/v1/host/shutdown`，body `{ confirm: true }`）、`actions.shutdownHost()`。 |
| `app/src/app/settings.tsx` | 连接操作改成两列按钮：第 1 行「重新配对 / 断开连接」，第 2 行「重启 DSH / 退出应用」，第 3 行「关闭电脑」（`capabilities.shutdown` 时显示，确认后调用）。删除 `restartNote` 及「电脑端已重新连上」提示行；失败走页面顶部 ErrorBanner。 |
| 测试 | `host-restart.test.mjs` 增加 shutdown 请求与三行布局/无提示行断言。App **712/712**、`tsc --noEmit` 0、`expo lint` 0。 |

**说明**

- 关机前仍有一次确认弹窗（防误触）；点按确认后没有任何状态提示行。
- macOS 的 `osascript` 第一次可能需要「系统事件」自动化权限；没有权限时关机命令会失败。

**产物**

- APK **0.5.12**：75,678,810 B，SHA-256
  `90EDAFEE063654240E64EFEAC1C3FDC1EAF7A3291E7E925E349CB561EFF80DA0`，
  清单 versionCode **211** / versionName 0.5.12，config 0.5.12 / versionCode 211，
  bundle 6,215,072 B，entries 1322，只含 arm64-v8a，证书仍是 `A8552AC1…DC952`。
- 插件 **0.3.39**：`dsh-remote-harness-0.3.39.tgz`，171,139 B，SHA-256
  `4EBD8F12662DF350B803D0CF69C5260C1C5DA7D2539FE6295E3D95D62425B740`。
  本机 profile 已换成 0.3.39；上一版备份 `.dsh-remote-harness-0.3.38.bak`。
  **当前 DSH 进程仍在运行 0.3.38，需手动重启一次 DSH 后新按钮才会出现**。
- `dsh-remote/dist`、根目录、`_stage`、`DSH-分享` 只留 0.5.12 APK + 0.3.39 tgz；
  两份 `SHA256SUMS.txt`、`说明.txt` / `安装说明.txt` 与 `版本备份/说明.md` 已同步。

### 14.174 App 0.5.13 + 插件 0.3.40：状态并入连接行，加「重启电脑」

用户 2026-12-21（实测关机正常）：

1. 设置 → 连接 卡片里圈出的「状态 正在连接电脑…」并到上面连接徽标那一行，不再单独占一行。
2. 第三行「关闭电脑」左边加一个「重启电脑」（整机重启）。

**插件 0.3.40**

| 文件 | 改动 |
|---|---|
| `plugin/src/net/restart.mjs` | 关机/重启共用 `planPower(action)`；新增 `planReboot()`：Windows `shutdown.exe /r /t 0`，macOS `osascript ... to restart`，Linux systemd `systemctl reboot` / 否则 `shutdown -r now`。 |
| `plugin/src/net/service.mjs`、`server.mjs`、`app.mjs` | `DEFAULT_CAPABILITIES.reboot`；`POST /v1/host/reboot`（必须 `{ confirm: true }`，否则 400；不可用 503）；运行时创建 reboot 控制器，测试可注入桩。 |
| 测试 | `shutdown.test.mjs` 加 reboot 计划与路由 2 例。插件 **241/241**。 |

**App 0.5.13**

| 文件 | 改动 |
|---|---|
| `app/src/components/common/connection-badge.tsx` | connecting 文案「连接中…」→「正在连接电脑…」，设置页顶部徽标那一行直接显示。 |
| `app/src/lib/link.ts` | `linkRows()` 不再生成「状态」行；删除只给这一行用的 `connectionStateLabel()`。 |
| `app/src/lib/types.ts`、`client.ts`、`store.ts` | 新增 `Capabilities.reboot`、`HostRebootResult`、`client.rebootHost()`、`actions.rebootHost()`。 |
| `app/src/app/settings.tsx` | 连接操作第三行：「重启电脑」在左、「关闭电脑」在右（各自按 capability 显示，确认弹窗后调用）。 |
| 测试 | `link-rows.test.ts` 改为断言各状态下卡片都没有「状态」行；`host-restart.test.mjs` 加 reboot 请求、第三行顺序、徽标文案断言。App **714/714**、`tsc --noEmit` 0、`expo lint` 0。 |

**产物**

- APK **0.5.13**：75,682,906 B，SHA-256
  `58F5E820D74CD7B456FD19FC612138BB09A5C7075DF1A557C5AAA4AB761D111F`，
  清单 versionCode **212** / versionName 0.5.13，config 0.5.13 / versionCode 212，
  bundle 6,216,328 B，entries 1322，只含 arm64-v8a，证书仍是 `A8552AC1…DC952`。
- 插件 **0.3.40**：`dsh-remote-harness-0.3.40.tgz`，171,467 B，SHA-256
  `8CAFED3DD2D916436D8F260BB5B68C5CFBD35AC0522EE5AAB21DC30D7FDCE82B`。
  本机 profile 已换成 0.3.40；上一版备份 `.dsh-remote-harness-0.3.39.bak`。
  **当前 DSH 进程仍在运行 0.3.39，需手动重启一次 DSH 后「重启电脑」才会出现**。
- `dsh-remote/dist`、根目录、`_stage`、`DSH-分享` 只留 0.5.13 APK + 0.3.40 tgz；
  两份 `SHA256SUMS.txt`、`说明.txt` / `安装说明.txt` 与 `版本备份/说明.md` 已同步。

### 14.175 App 0.5.14 + 插件 0.3.41：一个 App 连多台电脑

用户 2026-12-21：

1. 一个 App 可以连接多个电脑端 DSH。
2. 多台电脑同时在线时让用户选一台。
3. 设置里可以选择默认连接的电脑。
4. 两端可以互相给对方改名，改名只存在本地（手机给电脑的别名只存手机；电脑给手机的名字只存电脑的 `devices.json`）。
5. 主页（原「项目」页）的标题改成当前连接电脑的名字。

**App 0.5.14**

| 文件 | 改动 |
|---|---|
| `app/src/lib/hosts.ts` | 多电脑注册表。`upsertHost` 按 hostId 合并；旧版本按地址记、没有 hostId 的记录第一次拿到 hostId 时原地升级 id，同一台电脑不会在列表里出现两次。 |
| `app/src/lib/config.ts` | 按电脑存令牌：`dshremote_token_<sanitized hostId>`（SecureStore；web 存 AsyncStorage `_web`），旧的 `dshremote_token` 保留做迁移回退。 |
| `app/src/lib/offline-cache.ts` | 离线快照记 `hostKey`；读/清只认同一台电脑，旧快照没有标记时仍可用。 |
| `app/src/lib/store.ts` | 初始状态补 `hosts: []`；`probeHost` 不再用 `/v1/health` 的 `name`（那是插件名 "dsh-remote"）覆盖电脑名；`connect()` 成功后写入注册表并保存该电脑令牌，添加电脑失败时不拆现有连接；`restore()` 多电脑流程：默认 → 唯一在线 → 多台在线弹选择 → 都不在线按 默认 / 上次连接 / 最近连接 回退；`switchHost` / `renameHost` / `setDefaultHost` / `removeHost` / `refreshHosts` / `dismissHostChooser`。 |
| `app/src/components/common/host-chooser-sheet.tsx` | 新：「选择电脑」底部弹层（WallpaperPlate）。 |
| `app/src/components/common/host-rename-sheet.tsx` | 新：本机别名输入弹层（留空恢复电脑名）。 |
| `app/src/app/sessions.tsx` | 主页标题与连接徽标用当前电脑显示名（别名优先）；未连接但有电脑时给「选择电脑」按钮；挂选择弹层。 |
| `app/src/app/settings.tsx` | 连接组新增「电脑（N）」卡片：在线点 / 名字 / 地址 / 当前 / 默认；点行切换，菜单「连接 / 设为默认（取消）/ 重命名 / 移除这台电脑」；底部「添加电脑 / 刷新在线」；断开、重新配对的文案改成只影响当前电脑。 |
| `app/src/app/index.tsx` | 支持 `?add=1`（设置页「添加电脑」）：保留已有配对，只显示配对表单；判断「有没有配对」时同时看注册表。 |
| `app/src/components/common/screen.tsx` | 标题单行省略（电脑名可能很长）。 |
| 测试 | 新 `hosts.test.mjs`（9）、`multi-host.test.mjs`（9）；5 个 store 测试的 config 桩补 host token 函数。App **732/732**、`tsc --noEmit` 0、`expo lint` 0。 |

**插件 0.3.41**

| 文件 | 改动 |
|---|---|
| `plugin/src/auth/devices.mjs` | `DeviceStore.rename(deviceId, name)`：写 `devices.json`；空名或未知设备返回 null。 |
| `plugin/src/net/app.mjs` | DSH 设置页同源路由 `POST /dsh-remote/device`（`{deviceId,name}`，必须 `application/json`；405 / 415 / 400 / 404 / 200）。 |
| `plugin/client/index.js` | 「已配对设备」每行加「改名」按钮 → 行内输入 + 保存 / 取消。 |
| `plugin/package.json` | 0.3.41。 |
| 测试 | 新 `device-rename.test.mjs`（2）；`settings-client.test.mjs` 加 1 例。插件 **244/244**。 |

**产物**

- APK **0.5.14**：75,723,866 B，SHA-256
  `13CA5B4770C2C26AE9BE1BECAAD6681711650F09E74D2C605758470A5999792A`，
  清单 versionCode **213** / versionName 0.5.14，config 0.5.14 / versionCode 213，
  bundle 6,260,937 B，entries 1322，只含 arm64-v8a，证书仍是 `A8552AC1…DC952`。
- 插件 **0.3.41**：`dsh-remote-harness-0.3.41.tgz`，173,185 B，SHA-256
  `5857FFBA089E5C0B60BAB3AF8E4DA62AB72208A7385C569E6CA54DD9805675A3`。
  本机 profile 已换成 0.3.41；上一版备份 `.dsh-remote-harness-0.3.40.bak`。
  **当前 DSH 进程仍在运行 0.3.40，需手动重启一次 DSH 后「改名」入口才会出现**。
- `dsh-remote/dist`、根目录、`_stage`、`DSH-分享` 只留 0.5.14 APK + 0.3.41 tgz；
  两份 `SHA256SUMS.txt`、`说明.txt` / `安装说明.txt` 与 `版本备份/说明.md` 已同步。

### 14.176 App 0.5.15：重命名电脑时输入框被键盘盖住

用户 2026-12-21 反馈（截图）：设置 → 电脑 菜单「重命名」，弹出底部输入框后点输入框，
输入法一起，输入框和「保存 / 取消」都被键盘挡住了 —— Android 上 Modal 弹层窗口不跟着
键盘缩放（和对话页 edge-to-edge 窗口同一个原因）。

**App 0.5.15**

| 文件 | 改动 |
|---|---|
| `app/src/components/common/host-rename-sheet.tsx` | 弹层内容外面包一层对话页同一个 `KeyboardAvoider`（react-native-keyboard-controller 的 KeyboardAvoidingView，padding），键盘起来时整块弹层顶到键盘上方；输入框和按钮始终可见。 |

- 只改这一个文件；插件不变（仍是 0.3.41），App 测试 732/732、`tsc --noEmit` 0、`expo lint` 0。

**产物**

- APK **0.5.15**：75,723,866 B，SHA-256
  `1D51905968154911BA3EF9ABE8B699D2F8610EFA3DEDA2BEFBDDB489AF5AF2EF`，
  清单 versionCode **214** / versionName 0.5.15，config 0.5.15 / versionCode 214，
  bundle 6,261,000 B，entries 1322，只含 arm64-v8a，证书仍是 `A8552AC1…DC952`。
- 插件 **0.3.41** 不变；根目录、`DSH-分享`、`_stage`、`dsh-remote/dist` 只留 0.5.15 APK + 0.3.41 tgz；
  两份 `SHA256SUMS.txt`、`说明.txt` / `安装说明.txt` 与 `版本备份/说明.md` 已同步。

### 14.177 App 0.5.16 + 插件 0.3.42：配对二次确认 + 端到端加密

用户 2026-12-21 问两件事：手机连电脑需不需要电脑二次确认（不需要就加上）；手机和电脑
之间通信有没有加密（没有就想办法实现，无论哪种连接方式）。

**现状**：旧版 `POST /v1/pair` 校验 6 位码后直接发 token（电脑不确认）；配对、REST
请求（Bearer token）、SSE（token 在查询串）、附件下载全是明文 HTTP，只有樱花 frp /
Tailscale 自带的传输层和保护。局域网和 frp 都看得见 token 与聊天内容。

**插件 0.3.42**

| 文件 | 改动 |
|---|---|
| `plugin/src/crypto/box.mjs`、`crypto/host-key.mjs` | X25519 + XSalsa20-Poly1305 + HKDF-SHA-512（纯 JS `vendor/tweetnacl/nacl.cjs`，手机/电脑同一套）；电脑长期身份密钥写 `host-key.json`。 |
| `plugin/src/auth/pair-requests.mjs` | 配对请求：`/v1/pair/start` → `/v1/pair/verify`（加密配对码）→ 待电脑确认 → `/v1/pair/status`（加密 token）；2 分钟过期、批准后 60 秒领取、6 位核对码 = sha512(手机公钥‖电脑公钥‖requestId) 前 4 字节 mod 1e6；旧 `/v1/pair` 410。 |
| `plugin/src/net/e2e.mjs`、`server.mjs` | `/v1/handshake`（X25519 + keyHash=SHA-512(token) → 会话密钥 + proof）；`/v1/e2e`（加密信封 `{m,p,q,b}`，严格递增序号防重放）；`/v1/e2e/blob`（分片加密下载，`x-dsh-blob` 前缀 + 分片序号）；SSE 事件包成 `event: e2e`。 |
| `plugin/src/auth/devices.mjs` | 设备记录加 `keyHash`（SHA-512(token)，仅哈希）；`keyRecord()` 给握手用。 |
| `plugin/src/net/app.mjs`、`pairing/files.mjs`、`pairing/page.mjs` | 启动时加载/生成 host key 并写进二维码 `k=`、health、host；设置页同源路由 `/dsh-remote/pair/approve|deny`；`/pair` 本机页面显示待确认请求（核对码 + 允许/拒绝）。 |
| `plugin/client/index.js` | DSH 设置页「配对请求」卡片（设备/平台/IP/核对码 + 允许/拒绝）。 |
| 测试 | 新 `e2e.test.mjs`（6）、`pair.test.mjs` 重写（7，含二次确认/拒绝/锁定/旧接口 410）；`pairDevice` 测试辅助走新流程。插件 **250/250**。 |

**App 0.5.16**

| 文件 | 改动 |
|---|---|
| `app/src/lib/crypto.ts` | 与插件逐字节一致的最小密码学实现（手写 UTF-8/base64url、HKDF、secretbox、blob nonce、核对码）；随机数用 Expo 原生 `expo.uuidv4()`（Android `UUID.randomUUID()` = SecureRandom），否则 WebCrypto。 |
| `app/src/lib/client.ts` | 所有 REST 改走 `/v1/e2e`（真实方法/路径/参数/body 在密文里）；`/v1/handshake` 握手并校 proof；`/v1/e2e/blob` 流式解密；SSE 用 `x-dsh-session` + 解密 `e2e` 事件；会话失效自动重新握手一次；`pair()` 改走 start/verify/status 并校验二维码里钉住的电脑公钥；`health()` 保持公开明文接口。 |
| `app/src/lib/pairing.ts` | 解析/生成二维码参数 `k=`（电脑身份公钥）。 |
| `app/src/lib/secure-session.ts`、`secure-image.ts` | 加密通道登记 + 二进制下载/图片解密工具（下载器、图片加载器不会解密）。 |
| `app/src/lib/downloads.ts`、`file-size.ts`、`archive-images.ts` | 主机文件/附件走加密 blob；大小探测走加密路径并读 `x-dsh-plain-length`。 |
| `app/src/lib/store.ts`、`sse.ts`、`types.ts` | `ConnectInput` 加 hostKey/signal/onPairProgress；`assertE2E`（插件 < 0.3.42 直接提示升级，不降级明文）；记录 deviceId 给握手；SSE 请求头支持。 |
| `app/src/app/index.tsx` | 配对时显示「等待电脑确认」+ 6 位核对码 + 取消按钮。 |
| `app/src/components/chat/user-message-row.tsx`、`session-files.tsx` | 主机图片先解密到缓存再给 `<Image>`。 |
| 面板 | 插件新增 `GET /v1/panel-summary`（加密读看板状态），`panelSummary()` 改用它。 |
| 测试 | 新 `crypto.test.ts`（6）、`e2e-client.test.mjs`（3）、测试辅助 `e2e-host.mjs`；若干 FakeClient/RemoteClient 测试适配新流程。App **741/741**、`tsc --noEmit` 0、`expo lint` 0。 |

**产物**

- APK **0.5.16**：75,813,978 B，SHA-256
  `3BD7251302D2AFFFFCE06C6352ADE80B2210964EB30A49CE28FBA13048552503`，
  清单 versionCode **215** / versionName 0.5.16，config 0.5.16 / versionCode 215，
  bundle 6,349,433 B，entries 1322，只含 arm64-v8a，证书仍是 `A8552AC1…DC952`。
- 插件 **0.3.42**：`dsh-remote-harness-0.3.42.tgz`，197,415 B，SHA-256
  `1A7B9FC0775D77281E87CE097B7D958B235BCCC7EAC83BA8D7EEF5BD53D9B299`。
  本机 profile 已换成 0.3.42；上一版备份 `.dsh-remote-harness-0.3.41.bak`。
  **当前 DSH 进程仍运行旧插件，需手动重启一次 DSH 后配对确认/加密才生效**。
- 根目录、`DSH-分享`、`_stage`、`dsh-remote/dist` 只留 0.5.16 APK + 0.3.42 tgz；
  两份 `SHA256SUMS.txt`、`说明.txt` / `安装说明.txt` 与 `版本备份/说明.md` 已同步。

### 14.178 App 0.5.17 + 插件 0.3.43：更新到加密版后旧配对连不上

用户 2026-12-21 反馈：插件和手机 App 都更新到 0.5.16 / 0.3.42 之后连不上了。

**原因（实查）**：
- `error.log` 里 `/v1/handshake` 先 404（旧插件在跑）→ 重启 DSH 后 401 `repair-required`；
- `devices.json` 里的设备（`我的手机`）只有 `tokenHash`，**没有 `keyHash`** —— 这是 0.3.42
  之前配对的旧记录，手机端算会话密钥要 `SHA-512(token)`，电脑端没有它就握手不了。
- 不是加密算法/互通问题：用 app 侧 `RemoteClient` + 真实插件 runtime 跑了一遍配对 → 握手 →
  `host()` → `listSessions()`（`.build/interop.mjs`），全部通过。

**修复（升级不要求重新配对）**：

| 文件 | 改动 |
|---|---|
| `plugin/src/auth/devices.mjs` | `adoptKeyHash(deviceId, keyHash)`：只给没有 keyHash 的设备补一次 `SHA-512(token)`，已有 keyHash 的不改。 |
| `plugin/src/net/e2e.mjs` | `handshake({ deviceId, pubKey, keyHash? })` 接受调用方补来的 keyHash。 |
| `plugin/src/net/server.mjs` | `POST /v1/handshake`：没有 keyHash 的设备若带 `Authorization: Bearer <token>` 且 token 属于它，就补上 keyHash 再握手；否则仍是 401 `repair-required`。 |
| `app/src/lib/client.ts` | `openSecure()` 收到 `repair-required` 时，带旧 token 再握一次手（这一次沿用旧协议本来就会传 token 的明文 bearer，之后不再发）；成功则建立加密会话，失败照常报错。 |
| `app/src/lib/store.ts` | 401 错误码 `repair-required` 时提示「电脑端已升级加密，请重新配对」。 |
| `app/src/app/index.tsx` | 需要重新配对时直接显示配对表单（以前有连接元数据会自动跳回会话页）。 |
| `app/src/app/sessions.tsx`、`settings.tsx` | 「去配对」改为 `/?add=1`（保留已配对电脑、显示表单），不再死循环；提示用 `connection.error`。 |
| 测试 | 插件新增「旧配对自动迁移」「别人的 token 不能迁移」2 例（**252/252**）；App 新增迁移握手 1 例（**742/742**）、`tsc --noEmit` 0、`expo lint` 0；`.build/interop.mjs` 跨实现验证通过。 |

**产物**

- APK **0.5.17**：75,813,978 B，SHA-256
  `C3B021F3194586358E685282AAB78C2B6A4A4882FA3C68ED5FF7F458EE43EA34`，
  清单 versionCode **216** / versionName 0.5.17，config 0.5.17 / versionCode 216，
  bundle 6,350,964 B，entries 1322，只含 arm64-v8a，证书仍是 `A8552AC1…DC952`。
- 插件 **0.3.43**：`dsh-remote-harness-0.3.43.tgz`，198,166 B，SHA-256
  `753493519E0ED9A643FA77D5A1E9B05405801E80401475B55F1E0CED569DDD7C`。
  本机 profile 已换成 0.3.43；上一版备份 `.dsh-remote-harness-0.3.42.bak`。
  **需手动重启一次 DSH 后迁移逻辑才生效**（重启后再用 0.5.17 连，自动补 keyHash）。
- 根目录、`DSH-分享`、`_stage`、`dsh-remote/dist` 只留 0.5.17 APK + 0.3.43 tgz；
  两份 `SHA256SUMS.txt`、`说明.txt` / `安装说明.txt` 与 `版本备份/说明.md` 已同步。

### 14.179 App 0.5.18：扫码配对时手机上不显示「等待电脑确认」

用户 2026-12-21 反馈：手机端删掉连接后只剩连接页，扫码一直转圈、没有提示；电脑端
还留着旧手机设备。

**原因**：
- 手机端配对其实走到了「等电脑确认」这一步，但 `store.connect` 把进度回调以
  `onPairProgress` 传给 `RemoteClient.pair`，而后者读的是 `onProgress` —— 回调永不
  触发，手机不显示 6 位核对码和提示，只看到按钮转圈。
- 电脑端还留着旧设备是设计如此：在手机上删连接只删本地记录，不会撤销电脑端设备
  （要在 DSH 设置页「已配对设备」里点垃圾桶删除，或重新配对时覆盖同一条记录）。
- 之前 3 次 `pairing-invalid` 是第一次 verify 成功后配对码已轮换、电脑页面上的二维码
  还没刷新（4 秒轮询）就重复扫造成的。

**修复**（只改 App）：

| 文件 | 改动 |
|---|---|
| `app/src/lib/store.ts` | 传给 `RemoteClient.pair` 的回调名改为 `onProgress`。 |
| `app/src/app/index.tsx` | 扫码时把二维码里的 `k=`（电脑公钥）也传给配对校验。 |
| 测试 | `multi-host.test.mjs` 加「connect 把进度回调以 onProgress 传下去」1 例。App **743/743**、`tsc --noEmit` 0、`expo lint` 0。 |

**产物**

- APK **0.5.18**：75,813,978 B，SHA-256
  `F2C2221B66175E35CB43C0B1E160C102076C3AA8CC457D6A907A1E6F588EAFE6`，
  清单 versionCode **217** / versionName 0.5.18，config 0.5.18 / versionCode 217，
  bundle 6,351,023 B，entries 1322，只含 arm64-v8a，证书仍是 `A8552AC1…DC952`。
- 插件 **0.3.43** 不变（tgz 198,166 B，SHA-256 `753493519E0ED9A643FA77D5A1E9B05405801E80401475B55F1E0CED569DDD7C`）。
- 根目录、`DSH-分享`、`_stage`、`dsh-remote/dist` 只留 0.5.18 APK + 0.3.43 tgz；
  两份 `SHA256SUMS.txt`、`说明.txt` / `安装说明.txt` 与 `版本备份/说明.md` 已同步。

### 14.180 插件 0.3.44：配对请求全局弹窗 + 地址列表去掉 Radmin VPN 等虚拟网卡

用户 2026-12-21 两个问题：
1. 设置里的连接方式全能用吗？之前说 Radmin VPN 没有手机 App 根本用不了。
2. 电脑的允许配对一定要弹窗弹出来，不然用户不一定能及时找到允许按钮。

**回答**：连接方式里 局域网直连 / 樱花 frp / Tailscale 都能用（前置条件分别是同一
Wi-Fi+防火墙放行 8790、电脑端 frp + 插件 static publicUrl + 手机只需能访问该 HTTPS
地址、电脑和手机都装 Tailscale）；「本机 127.0.0.1」只给电脑自己调试，手机用不了。
Radmin VPN 确实没有安卓客户端、手机无法加入它的虚拟网段，所以插件不再把它（26.x
网卡地址）列进 Host 地址 / 配对文件；以前 `pairingEndpoints.addresses` 把所有非回环
IPv4 都列出来，数据库里还带着 `203.0.113.96` —— 这是个会误导用户的 bug。

**改动（只改插件，App 0.5.18 不变）**

| 文件 | 改动 |
|---|---|
| `plugin/src/pairing/files.mjs` | `pairingEndpoints` 的 `addresses` 只留 RFC1918 局域网 / 127 回环 / Tailscale / 公网入口；Radmin VPN 等 26.x 不再列出（QR 的 u/alt 选路不变）。 |
| `plugin/src/net/app.mjs` | 新增 DSH 同源 Web 路由 `GET /dsh-remote/pair-requests`（轻量，只返回待确认请求，给全局弹窗轮询）。 |
| `plugin/client/index.js` | 新增 `PairingApprovalModal`，注册到 `shell.overlay`：有配对请求时在 DSH 窗口任何页面弹出模态框（设备名 / 平台 / IP / 6 位核对码 / 允许 / 拒绝，1.5 秒轮询）；设置页卡片保留。 |
| 测试 | 新增 Radmin 26.x 过滤、`shell.overlay` 注册、`/dsh-remote/pair-requests` 路由 3 例。插件 **255/255**。 |

**产物**

- 插件 **0.3.44**：`dsh-remote-harness-0.3.44.tgz`，199,621 B，SHA-256
  `C821FFBEBD1FBAFB0390481EEBBCF8D72905F7CEF479CDA1D49B03E9244CAACF`。
  本机 profile 已换成 0.3.44；上一版备份 `.dsh-remote-harness-0.3.43.bak`。
  **需手动重启一次 DSH 后全局弹窗/地址过滤才生效**。
- APK **0.5.18** 不变（75,813,978 B，SHA-256 `F2C2221B66175E35CB43C0B1E160C102076C3AA8CC457D6A907A1E6F588EAFE6`）。
- 根目录、`DSH-分享`、`_stage`、`dsh-remote/dist` 只留 0.5.18 APK + 0.3.44 tgz；
  两份 `SHA256SUMS.txt`、`说明.txt` / `安装说明.txt` 与 `版本备份/说明.md` 已同步。

### 14.181 App 0.5.19 + 插件 0.3.45：加密后卡顿（响应压缩 + 减少 JS 线程开销）

用户 2026-12-21 反馈 App 有些卡顿，点设置或点会话有时未响应。

**原因**：0.5.16 起所有 REST/SSE 都走端到端加密。原来的 gzip 对密文/Base64 不起
作用，所以大响应（会话列表、会话快照、历史）从「gzip 后十几 KB」变成「明文 JSON
的 1.33 倍 Base64 密文」；手机在 JS 线程上整段 Base64 解码 + secretbox 解密 +
JSON.parse，数据大时会卡住几百毫秒到几秒（点会话打开大快照时最明显）。另外 SSE
每个事件解密后还多做一次 JSON.stringify/parse；一屏多张加密图片会并发解密。

**修复**

| 文件 | 改动 |
|---|---|
| `plugin/src/net/e2e.mjs` | 握手接受 `caps: ["deflate"]`；响应明文超过 512 B 时 `deflateRawSync` 压缩后再加密（首字节 0/1 标记）；不声明 caps 的旧 App 仍收纯 JSON。 |
| `plugin/src/net/server.mjs` | 握手把 `body.caps` 传给 `handshake`。 |
| `app/src/lib/client.ts` | 握手带 `caps: ['deflate']`；`decodeSealedText` 按首字节解压（`fflate.inflateSync`）；SSE 解密后直接 `dispatchSseData`，不再二次 JSON 编解码。 |
| `app/src/lib/crypto.ts` | `b64uDecode` 改为查表 + 预分配 Uint8Array。 |
| `app/src/lib/secure-image.ts` | 加密图片解密最多 2 张并发。 |
| 依赖 | App 新增 `fflate@0.8.2`（纯 JS，无原生模块）。 |
| 测试 | 插件新增压缩协商 1 例（**256/256**）；App 新增 deflate 解码 1 例（**744/744**）、`tsc --noEmit` 0、`expo lint` 0。 |

**产物**

- APK **0.5.19**：75,895,898 B，SHA-256
  `25141017753CF73882E3277B4F940F7EB0C8E705A5F50FEEDC02D8024A05302D`，
  清单 versionCode **218** / versionName 0.5.19，config 0.5.19 / versionCode 218，
  bundle 6,432,739 B，entries 1322，只含 arm64-v8a，证书仍是 `A8552AC1…DC952`。
- 插件 **0.3.45**：`dsh-remote-harness-0.3.45.tgz`，200,065 B，SHA-256
  `694CB4A6672D2251F15CC83E82912A53477E600A3F0195C5143BDFF884A8C596`。
  本机 profile 已换成 0.3.45；上一版备份 `.dsh-remote-harness-0.3.44.bak`。
  **需手动重启一次 DSH 后压缩才生效**。
- 根目录、`DSH-分享`、`_stage`、`dsh-remote/dist` 只留 0.5.19 APK + 0.3.45 tgz；
  两份 `SHA256SUMS.txt`、`说明.txt` / `安装说明.txt` 与 `版本备份/说明.md` 已同步。

### 14.182 App 0.5.20 + 插件 0.3.46：加密文件传输提速（512 KB 分片 + 块队列）

用户 2026-12-21 反馈：对比之前的版本，传输速度明显变慢，是不是加密的缘故。

**原因**：是。文件/图片下载现在必须走手机的 JS 线程解密（原生下载器不会解密），
加密 blob 又是 64 KB 一帧：帧头 + secretbox 每帧一次、手机每帧写一次文件，桥接
次数和 JS 加解密开销都比原来的原生 OkHttp 下载大很多；普通文本响应已在 0.5.19 用
deflate 压缩补偿。

**修复**

| 文件 | 改动 |
|---|---|
| `plugin/src/net/server.mjs` | `/v1/e2e/blob` 的 `BLOB_FRAME_BYTES` 64 KB → 512 KB；附件数据按 512 KB 切片；文件读流 `highWaterMark` 512 KB；长度+密文合并成一次 `res.write`。 |
| `app/src/lib/client.ts` | `decryptingReader` 改用块队列（记录每块偏移，凑够整帧再取），不再每读一块就拼接复制；配合 512 KB 帧，写文件次数少 8 倍。 |
| 测试 | App **744/744**、`tsc --noEmit` 0、`expo lint` 0；插件 **256/256**。 |

**产物**

- APK **0.5.20**：75,899,994 B，SHA-256
  `F0EE7B02FA4BCA251DD9CAFFC478800F2E34C04DB1B05E2CE643799026D2249E`，
  清单 versionCode **219** / versionName 0.5.20，config 0.5.20 / versionCode 219，
  bundle 6,434,094 B，entries 1322，只含 arm64-v8a，证书仍是 `A8552AC1…DC952`。
- 插件 **0.3.46**：`dsh-remote-harness-0.3.46.tgz`，200,253 B，SHA-256
  `4F4F1E952E79BA5E6AC2C97B9EE5D2BFD0A8F93CCD66AEB23B88F71E4DCA2D56`。
  本机 profile 已换成 0.3.46；上一版备份 `.dsh-remote-harness-0.3.45.bak`。
  **需手动重启一次 DSH 后大分片才生效**。
- 根目录、`DSH-分享`、`_stage`、`dsh-remote/dist` 只留 0.5.20 APK + 0.3.46 tgz；
  两份 `SHA256SUMS.txt`、`说明.txt` / `安装说明.txt` 与 `版本备份/说明.md` 已同步。

### 14.183 App 0.5.21：设置页只留一个「已配对设备」列表

用户 2026-12-21 反馈：设置页「电脑」和「已配对设备」重复了 —— 删掉「已配对设备」那张
（电脑端设备列表），只保留手机里配对的电脑列表，并把标题改成「已配对设备」。
另外用户仍觉得卡顿，实查运行中的插件还是 0.3.44（没有重启 DSH，压缩/大分片都没生效），
重启到 0.3.46 后再验证。

**App 0.5.21**

| 文件 | 改动 |
|---|---|
| `app/src/app/settings.tsx` | 「电脑（N）」标题改为「已配对设备（N）」；删除原来的「已配对设备（N）」设备列表卡片（含移除设备按钮）；删除相关的 `devices` / `refreshDevices` 请求 / `removeDevice` / 未用 import；设置页不再每 15 秒拉电脑端设备列表。 |
| 测试 | App **744/744**、`tsc --noEmit` 0、`expo lint` 0。 |

**产物**

- APK **0.5.21**：75,895,898 B，SHA-256
  `588D81A7EF5CEAAC3F98BBE0B2C0C5771441744E46C2F91D7FFC827F4B53BF24`，
  清单 versionCode **220** / versionName 0.5.21，config 0.5.21 / versionCode 220，
  bundle 6,431,161 B，entries 1322，只含 arm64-v8a，证书仍是 `A8552AC1…DC952`。
- 插件 **0.3.46** 不变（200,253 B，SHA-256 `4F4F1E952E79BA5E6AC2C97B9EE5D2BFD0A8F93CCD66AEB23B88F71E4DCA2D56`）。
  **注意：检查时运行中的插件仍是 0.3.44，未重启 DSH（压缩和大分片都还没生效）。**
- 根目录、`DSH-分享`、`_stage`、`dsh-remote/dist` 只留 0.5.21 APK + 0.3.46 tgz；
  两份 `SHA256SUMS.txt`、`说明.txt` / `安装说明.txt` 与 `版本备份/说明.md` 已同步。

### 14.184 App 0.5.22 + 插件 0.3.47：下载变慢/不稳（走回明文、代理分支、反压）

用户 2026-12-21 反馈已更新到 0.5.21+0.3.46 并重启 DSH，仍明显卡顿；下载文件时
速度在几十 KB 和几 MB 之间跳。实查 `/v1/health` 已确认运行的是 0.3.46（压缩/大分片
生效中）。继续看代码发现下载路径有两个真 bug：

1. **主机地址只按 `secure.baseUrl` 判断**。下载前 `resolveDownloadRoute` 会把 URL
   改写到更快的备用地址（例如当前走公网、同一 Wi-Fi 下有局域网地址），改写后
   `isHostV1Url(url, secure.baseUrl)` 为 false → 被当成第三方链接，走回**明文**的
   原生下载器还带 `Authorization: Bearer` 头。错误日志里能看到这些明文 GET
   `/v1/sessions/.../file`。加密通道刚好在重建时也会出现。
2. **/v1/e2e/blob 写响应不看 `res.write()` 返回值**，手机解密慢时 Node 会把整个
   加密文件堆在内存里（还先同步加密一遍），导致电脑端卡顿、突发/停顿。
   另外并发请求同时收到旧会话 401 时，`clearSecure()` 可能把刚换上的新会话清掉。

**改动**

| 文件 | 改动 |
|---|---|
| `app/src/lib/secure-session.ts` | `SecureChannel` 带全部 `origins`；`isHostV1Url` / `splitHostUrl` 按整组 origin 判断并返回命中的 origin；已知主机 origin 断开后仍保留；`hostOriginsFor`。 |
| `app/src/lib/client.ts` | blob 下载显式用 `expo/fetch` 的流式实现（有 `response.body.getReader()`），并支持指定备用 origin 发 POST；只清掉失败请求的那个会话；`RemoteClient` 接收 `origins`。 |
| `app/src/lib/store.ts` | 创建 RemoteClient 时传入 origins；`switchOrigin` 也带上已知 origins。 |
| `app/src/lib/downloads.ts`、`file-size.ts`、`secure-image.ts`、`archive-images.ts` | 主机 URL 按全部 origins 判断；加密通道为空时主机文件不再退回明文，直接提示重试；向命中的 origin 发 blob 请求。 |
| `plugin/src/net/server.mjs` | blob 数据/文件流都检查 `res.write` 的 false 并等 `drain` 再继续（暂停/恢复源文件，socket 关闭时停止）。 |
| 测试 | 新增 `secure-session.test.mjs` 3 例。App **747/747**、`tsc --noEmit` 0、`expo lint` 0；插件 **256/256**。 |

**产物**

- APK **0.5.22**：75,899,994 B，SHA-256
  `49F370DDD98C46507FCE86909665C3515A5764F4F7E993A14433BDE83F77699F`，
  清单 versionCode **221** / versionName 0.5.22，config 0.5.22 / versionCode 221，
  bundle 6,434,066 B，entries 1322，只含 arm64-v8a，证书仍是 `A8552AC1…DC952`。
- 插件 **0.3.47**：`dsh-remote-harness-0.3.47.tgz`，200,701 B，SHA-256
  `D23059CD5EAAB47355DBC99018B4B6650A7E3FB5F7C68626FAF83A354F090ED1`。
  本机 profile 已换成 0.3.47；上一版备份 `.dsh-remote-harness-0.3.46.bak`。需重启 DSH。
- 根目录、`DSH-分享`、`_stage`、`dsh-remote/dist` 只留 0.5.22 APK + 0.3.47 tgz；
  两份 `SHA256SUMS.txt`、`说明.txt` / `安装说明.txt` 与 `版本备份/说明.md` 已同步。

**已知限制**：文件经手机 JS 线程解密（原生下载器不解密），吞吐仍低于加密前的原生
下载；要恢复到原生速度需要新增原生加密模块（本机无 Android SDK，当前发版流程打不了）。

### 14.185 App 0.5.24 + 插件 0.3.48：已下载对话也卡 1–1.5 秒（真机定位）

用户 2026-12-21 用数据线连手机，要求反复测（卡顿不是百分百复现），并指出
「我本身全部对话都下载了，为什么进对话还卡」。这次不再猜加密本身，直接在
真机上插桩量了各段耗时。

**测试方法**：USB adb 中途不稳定，改用手机 Wi-Fi 调试（`adb tcpip 5555`，
实测 `192.168.20.3:5555`）后连续测；中途安装过 0.5.23–0.5.33 的临时探针包
（只写 logcat，不交付）。探针以 `performance.now()` 量同步阶段，用
`dumpsys gfxinfo` 看卡顿帧、`framestats` 看长帧。测试时壁纸处于开启状态会
额外增加每屏重绘，已确认用户原来设置是关闭，后续测量都在关闭状态做。

**量出来的根因**

| 现象 | 真机数据 |
|---|---|
| 进对话/回到前台反复拉 `/history` | 每次 `maxMessages=200`；一页明文 **2.6–5.4 MB**，Base64 80–130 ms、secretbox 177–284 ms、inflate 125–195 ms、手写 UTF-8 **0.34–0.73 s**、JSON.parse 30–36 ms，单次 **约 1–1.5 s** |
| 已下载且最新仍重拉 | `seedArchiveEvents` 只在铺首屏时看了时间水印；`catchUpArchive` 没有 freshness 判断，每次启动、回前台、状态变化都重拉。另有多处触发（hello 冷启动、resume、15 s 兜底、状态帧），同一会话在几秒内反复出现 5 MB 请求 |
| SSE 缓冲无限增长 | 旧 XHR 的 `responseText` 在几分钟内涨到 **6–8 MB**；每个后续帧都要从它尾部切片。改成流式 fetch 后只处理新到的字节 |
| 进对话仍求大快照 | 即使档案最新，`openSession()` 默认仍按 60 条消息 + 一整轮窗口请求，插件再截到 100 条记录；实测一次 snapshot 事件解密 ~52 ms，且会二次触发已挂载行重渲染 |
| 本地档案解析 | 2.9 MB 压缩后的档案读成文本 38–43 ms（等待），同步 `parseArchiveText` 17–22 ms；这部分不是秒级卡顿的主因 |

修复后在真机上重复测（同一台 某安卓手机）：

| 场景 | 帧数据 |
|---|---|
| 修复前，约 300 行旧对话单次进入 | **13/65 卡顿帧（20.0%）**，p95 105 ms，p99 150 ms |
| 修复后，同一旧对话连续 3 次进入 | **25/371 卡顿帧（6.74%）**，p99 69 ms |
| 修复后，连续滚动（5 次快扫 + 回扫） | 4/501 卡顿帧（0.80%），p99 18 ms |
| 对照：进入空对话 | 6/415 卡顿帧（1.45%），p99 14 ms |

剩余 6.7% 来自首屏一次挂载 10 行以上消息的 React commit（探针单次 40–60 ms，
含消息操作行图标/原生选择视图等），不再是网络解码的秒级冻结。要压到接近 0
需继续拆薄单行渲染或延迟非关键操作行，属于更大的 UI 改动，本轮没做。

**改动**

| 文件 | 改动 |
|---|---|
| `app/src/lib/crypto.ts` | 有原生 `TextDecoder` / `TextEncoder` 就使用；手写循环保留作 Hermes 旧环境/Node 回退。2.6–5.5 MB 文本的解码从 0.3–0.7 s 级降到毫秒级 |
| `app/src/lib/archive-format.ts` | 新增 `archiveNeedsIncrement(entry, rowUpdatedAt, behind)`：补档案时**不放宽** 2 秒，会话行时间只要比档案水印晚就确认；缺任一水印或 SSE 报过新内容仍要补。补一次确认后 `confirmArchiveFresh` 推进水印，后续跳过 |
| `app/src/lib/store.ts` | ① `catchUpArchive` 凭上面的判断跳过已最新档案；② 冷启动 hello 先等 `refreshSessions()` 再补档案，避免没有行时间而全量拉；③ resume 也先刷新列表再补；④ 档案最新时先等本地档案铺完，再 `openSession()` 传 `maxMessages:1 / turnWindow:{1,1}` 的小快照 |
| `app/src/lib/archive-sync.ts` | 增量补齐每页 200→20 条消息，最大页数 20→80；整段快照下载仍用 200 条/页 |
| `app/src/lib/sse.ts`、`client.ts` | SSE 增加流式 fetch 传输（手机用 `expo/fetch` 已有流式 body），`XHR` 作为测试/旧环境回退；401/403、重连、空闲看门狗、HTTP 错误语义不变 |
| `app/src/components/chat/message-list.tsx` | 长会话首屏：`initialNumToRender 10→3`、`maxToRenderPerBatch 8→2`、`updateCellsBatchingPeriod 100`、`windowSize 7→3`，每批间隔 100 ms，滚动时按需补行 |
| `app/src/components/chat/message-actions.tsx` | 每行只解析一次主题色（不再每个按钮一个 `useResolveClassNames`）；分支按钮点击时才从 store 读 sessionId/actions，去掉每行 2 个 store 订阅 |
| `plugin/src/net/service.mjs` | `fitNewestRecords()`：历史/快照只保留最新记录，明文 JSON 预算 256 KB；裁剪时旧记录留给后续分页（`hasMore=true`、`cursor` 改为保留部分最早 seq）；单条记录自身超限时仍单独发送，避免丢内容 |
| `tools/dev/patch-apk.ps1` | 新增 `-ConfigVersionCode`：manifest 与 `assets/app.config` 的 versionCode 可以显式对齐（本轮真机探针占用了中间 versionCode，正式包用 235/235） |
| 测试 | 新增 `archiveNeedsIncrement`（未放宽、缺时间、behind）、SSE 流式 fetch、插件 history 预算+至少保留一条等用例。App **749/749**、`tsc --noEmit` 0、`expo lint` 0；插件 **258/258** |

**传输加密范围**：用户再次明确「只要求 App 和电脑之间传输的信息加密，剩下的
不用加密」。本轮没有减少任何传输加密：REST `/v1/e2e`、SSE `e2e` 帧、文件
`/v1/e2e/blob`、图片仍全部 X25519 + XSalsa20-Poly1305；本机离线档案本来就是
明文 JSONL，也没有额外加密。优化的是编解码、分帧/分页、请求时机和 UI 首屏
挂载量。需配套插件 0.3.48 才能在服务端把历史/快照单帧封顶；只装 App 也能
跳过已最新档案的重拉，但旧插件仍可能一次回大页。

**产物**

- APK **0.5.24**：75,904,090 B，SHA-256
  `3C73FB891D810E94916C7682BE9DF250CFBEF2E6D4BD777938C264D29BEEB47A`，
  清单 versionCode **235** / versionName 0.5.24，config 0.5.24 /
  versionCode **235**，bundle 6,439,925 B，entries 1322，只含 arm64-v8a，
  证书仍是 `A8552AC1…DC952`。
- 插件 **0.3.48**：`dsh-remote-harness-0.3.48.tgz`，201,301 B，SHA-256
  `DBCEA4B953A5BD80CBB5675A3F61FF41F02453602B6D7C902C3D7C9B746008EB`。
  本机 desktop profile 已换成 0.3.48，上一版备份 `.dsh-remote-harness-0.3.47.bak`；
  `/v1/health` 已确认运行 `pluginVersion:0.3.48`。
- 真机：同签名覆盖安装 0.5.22 → 0.5.24（phone 上 versionCode 235），打开
  `接手 DSH Remote 项目，继续开发` 正常显示、快进滚动正常；`dumpsys` 和截图
  已核对。临时探针包只用于测量，已从 `.build` 删除，不在交付目录。
- 根目录、`DSH-分享`、`_stage`、`dsh-remote/dist` 只留 0.5.24 APK + 0.3.48 tgz；
  两份 `SHA256SUMS.txt`、`说明.txt` / `安装说明.txt` 与 `版本备份/说明.md` 已同步。

### 14.186 App 0.5.25：移除设置页底部署名（单独打包）

- 按用户要求删除「设置 → 关于」卡片末尾的署名行：删掉
  `app/src/components/common/attribution.tsx`，并移除 `settings.tsx` 里的 import 与显示块；
  全仓库不再出现原署名文案（`local-patches.md` 14.36 的说明也改写为“已移除”）。
- 署名补齐：根目录、`dsh-remote/`、`dsh-remote/plugin/` 的 LICENSE 在上游
  `Copyright (c) 2026 shanchuann` 之后加 `Copyright (c) 2026 qiufengxixu（秋风夕许）`；
  根 README 增加「本地修改与维护」；`dsh-remote/README.md`、`plugin/README.md`
  许可证行、`plugin/package.json`（contributors）、`app/package.json`（author）
  都补上本地修改者署名，上游作者信息全部保留。
- 构建（JS-only 改动，不重编原生）：`expo export --platform android` 生成新 bundle
  （6,430,340 B）→ `tools/dev/patch-apk.ps1` 基于 0.5.24 APK 替换 bundle 并升版本，
  `-KeepAbis arm64-v8a`。
- 验证：App `tsc --noEmit` 0、`expo lint` 0、测试 749/749；插件测试 258/258；
  APK entries 1322、只含 arm64-v8a、证书 `A8552AC1…DC952` 与 0.5.24 相同（可覆盖安装）；
  bundle 内已无原署名文案，也无个人路径。
- 产物：APK **0.5.25**，75,895,898 B，SHA-256
  `9B99B09120F37022C39A64EC93D0B8399AFF21603C77C33122AF7204F28B4BDE`，
  versionCode **236** / versionName 0.5.25，config 0.5.25 / 236。
  插件仍为 **0.3.48**（未改）。已上传 GitHub Release v0.5.25（APK + 插件 tgz +
  SHA256SUMS），README / 安装说明 / 安装说明-AI版 的版本号已同步。

### 14.187 App 0.5.26 + 插件 0.3.49：并发请求乱序被误报成「认证已失效」

用户 2026-12-21 截图：对话仍在运行、实时状态正常，底部却出现红色
「认证已失效，请重新配对」。用户明确没有断连，有时候 App 也会提示断连但实际正常。

**根因（这是 bug）**

- 电脑端 `E2ESessions.openFromPhone()` 原来要求手机请求的
  `x-dsh-seq` **严格大于**上次收到的序号，否则返回空 → 路由层把它当成
  `unauthorized / invalid encrypted request` 回 401。
- 但 App 的普通 REST 请求和图片/文件 blob 请求是并发发的，走不同 HTTP 连接；
  phoneSeq 较小的请求完全可能比更大的请求晚到。于是**设备、token、会话全都有效**，
  电脑却回了 401。
- App 第一轮收到 401 会换新会话重试；并发高时可能再撞一次，旧逻辑最后直接抛
  `ApiError(401, 'unauthorized')` → toast 显示「认证已失效，请重新配对」。
  SSE 仍连着，所以看起来「没断连却要我重新配对」。
- 这和实时流在网络抖动时短暂显示的「正在连接… / 已断开，自动重连中」是两件事；
  后者是 SSE 重连提示，本次只修掉错误归类成认证失效的那条路径。

**修复**

- 插件 `plugin/src/net/e2e.mjs`：允许一定窗口内的乱序到达（1024 个序号），
  用 `recvSeen` 记录每个已接受序号；重复序号、超出窗口的旧序号、篡改密文仍拒绝。
  新增 HTTP 级回归测试：seq 2 先到、seq 1 后到都必须 200；两者重放都 401；
  超出窗口的旧 seq 仍 401。
- App `app/src/lib/client.ts`：
  - 401 且响应是明文 `invalid encrypted request` 时，判定为可恢复的响应乱序，
    在同一会话上用新序号重试（最多 3 次），不换会话、不报重新配对；
  - 只有握手失败（或新握手后明确 `device revoked`）才算真正认证失效；
  - 新握手成功但请求仍不被接受时抛 `encrypted-request-rejected`，不再误报
    「认证已失效，请重新配对」。`types.ts` / `errors.ts` 增加对应本地错误码文案。
  - 新增两条客户端测试：旧插件拒绝乱序时只重试同一会话、不重新握手；
    连续被拒时抛出的是非认证错误且不触发 `unauthorized`。

**验证与产物**

- App `tsc --noEmit` 0、`expo lint` 0、测试 **751/751**；插件测试 **260/260**。
- App **0.5.26**：基于 0.5.25 源码构建，75,895,898 B，versionCode **237**，
  config versionCode 237，SHA-256
  `7CF531549D511AD6B4FE7148ACE26D6D068F25E0EF52463F8F80109F55AC9A6A`。
- 插件 **0.3.49**：201,864 B，SHA-256
  `1F25DD41B973658D2CB16DD1A003B38F302E40043B7F6FF425AE0CD3382456C0`。
  本机 desktop profile 已装并重载，`/v1/health` 已确认 `pluginVersion:0.3.49`；
  上一版插件目录备份为 `.dsh-remote-harness-0.3.48.bak`。
- 本轮手机没有连上 adb，因此 0.5.26 未在真机复测；协议层乱序/重放已由
  Node HTTP 测试和 App 客户端测试覆盖。插件修复已在运行中的电脑端生效。
- 用户在本地执行了 git commit/push（`e470d75`）；未覆盖 GitHub Release，随后由 14.188 的发布脚本补发 v0.5.26。

### 14.188 发布自动化：publish-release.mjs + 文档不再写死版本号

- 新增 `dsh-remote/tools/dev/publish-release.mjs`：自动挑项目根目录里版本号最大的
  `dsh-remote-<版本>.apk`，读 `dsh-remote/plugin/package.json` 的版本找对应的
  `dsh-remote-harness-<版本>.tgz`（不存在时自动 `npm pack`），生成 `SHA256SUMS.txt`，
  再用本机 `git credential fill` 的凭据调用 GitHub API：tag 为 `v<App版本>`，不存在就
  创建 Release，已存在就更新说明；同名附件先删后传，其他版本的旧 APK/插件 tgz 附件也
  会删掉，保证 Release 里只留最新文件。`--dry-run` 只打印计划。
- 文档去版本化：`README.md` / `安装说明.md` / `安装说明-AI版.md` 不再写死“当前版本
  0.5.25 / 插件 0.3.48”等，改为“以 Releases 页面最新一版为准”，文件名写成
  `dsh-remote-<版本>.apk` / `dsh-remote-harness-<版本>.tgz`；`dsh-remote/README.md`
  里过时的 0.1.24 下载句也一并去掉。以后发版不需要再改这些文档。
- 用该脚本发布 **v0.5.26**（App 0.5.26 + 插件 0.3.49）。

### 14.189 插件 0.3.50：插件自动检测更新、自动下载并写回当前安装目录

用户要求：插件自己检测新版本、下载并更新，用户只需重启 DSH；要考虑各人插件安装位置不同。

- 新增 `plugin/src/update/updater.mjs`：
  - 插件目录在运行时由 `import.meta.url`（`PLUGIN_ROOT`）得出，不写死路径；无论是 DSH 插件页装的
    `node_modules/dsh-remote-harness`、`install.mjs` 装的 `<DSH_HOME>/plugins/dsh-remote`，还是手动解压的位置，
    都会更新正在加载的那一份。
  - 每 6 小时检查一次 `https://api.github.com/repos/<updateRepo>/releases/latest`（默认
    `qiufengxixu/dsh-remote-alt`，首次启动延迟 30 秒；上次检查时间存 `<dataDir>/update-check.json`，
    频繁重启也不会反复查）；发现比当前版本新的 `dsh-remote-harness-<版本>.tgz` 就下载。
  - 校验：下载的 tgz 必须与同 Release 的 `SHA256SUMS.txt` 中对应 SHA-256 一致；解压用 Node 内置 zlib
    手写的 tar 解析（拒绝越界路径，支持 pax/GNU 长文件名），再核对包内 `package.json` 的 name 与 version。
  - 更新：只覆盖新包里存在的文件，保留同目录下的运行数据（`pairing.json`、`devices.json`、
    `host-key.json` 等）；写前备份，任一文件写入失败自动回滚并报错（常见原因：目录无写权限）。
  - 写好后状态变为 `restart-required`，当前进程继续用旧模块，**重启 DSH 后生效**。
- 配置（`plugin/src/state/config.mjs`）：新增 `autoUpdate`（默认 `true`，`false` 关闭）与
  `updateRepo`（默认 `qiufengxixu/dsh-remote-alt`）；`plugin/README.md` 配置表已补。
- 状态与展示：`/v1/health`、`/v1/host`、DSH 设置页的 `/dsh-remote/state` 都新增 `update` 字段
  （`enabled / currentVersion / latestVersion / available / state / message / checkedAt / restartRequired`）；
  DSH 设置页页脚（`plugin/client/index.js`）显示“正在检查更新… / 正在下载插件更新… / 已更新到 x，重启 DSH 后生效 /
  插件已是最新 / 更新检查失败，稍后自动重试”。手机 App 暂不展示（只读不认识的字段会被忽略）。
- 入口接线：`createRemoteRuntime` 创建 updater 并挂到 `runtime.updater`；`plugin/src/index.mjs` 在
  `runtime.start()` 成功后调用 `runtime.updater.start()`；`runtime.stop()` 清理定时器。测试里
  `createRemoteRuntime` 不会自动联网，只有真实插件入口才会启动定时检查。
- 版本：`plugin/package.json` 0.3.49 → **0.3.50**。
- 测试：新增 `plugin/test/updater.test.mjs` 7 个用例（更新成功并保留数据文件、校验失败不动原文件、
  同版本不下载、失败只报状态不抛错、开关关闭、tar 越界路径拒绝、版本比较/校验和解析）；插件测试
  **267/267** 通过。
- 发布：`plugin/package.json` 0.3.50 打包进 `dsh-remote-harness-0.3.50.tgz`，由
  `tools/dev/publish-release.mjs` 更新 Release **v0.5.26**（App 0.5.26 + 插件 0.3.50）；发布脚本
  同时改为清掉同一 Release 里旧版本的 APK/插件附件。已用真实 GitHub Release 做端到端验证：
  模拟 0.3.49 的自定义安装目录自动升级到 0.3.50，同目录运行数据 `devices.json` 保留。

### 14.190 App 0.5.27：多电脑数据按电脑分开存 + 默认电脑的打开规则

用户 2026-12-22 要求：

1. 连多台电脑时，设置和其他相关信息必须按电脑分开存，尤其是每个电脑的「下载对话」设置
   （默认不下载，有的设了下载、有的设了持续下载全部），不能混淆；切电脑不能导致下载文件异常。
2. 设了默认电脑：打开 App 就打开它，哪怕连不上；没设默认：打开能连上的电脑；
   多台都在线且没设默认：弹选择页让用户选。

这是一个 bug：多电脑之前所有本机数据都只有一份全局 key / 目录，A 电脑的「持续下载全部」
会带到 B 电脑，A 电脑下载过的同名文件会在 B 电脑显示「已下载」，切电脑时正在跑的下载任务
还可能用上新电脑的加密通道或把记录写到新电脑名下。

- 新增 `app/src/lib/host-scope.ts`：当前电脑作用域（`hostKey`）与按电脑分区的 key 前缀；
  store 在恢复 / 切换 / 断开电脑时同步设置，并暴露 `hostScope` 供设置页重读当前电脑的值。
- 离线档案（`archives.ts`）：索引 `dshremote_archives_v2:<hostKey>`，文件
  `archives/<hostKey>/<sessionId>.jsonl`（旁路 `.live.json` 同目录）；内存索引也按 scope 分桶。
  旧版共用索引按 `entry.hostId` 拆到各自电脑（没有 hostId 的归升级前那台），旧 key 迁移完才删；
  按地址记的旧电脑第一次连上、id 升级成 hostId 时，整台电脑的档案 / 设置一起搬过去。
- 按电脑分开的设置与数据：`archiveFollowAll`、`followProjects`、`archiveAutoDeleteOrphans`、
  `archiveTotalLimit`、离线快照（`dshremote_offline_v2:<hostKey>`）、下载历史
  （`dshremote_downloads_v2:<hostKey>`）、草稿（`dshremote_draft_v2:<hostKey>:<sessionId>`）、
  WorkBuddy 检测结果（`dshremote_workbuddy_check_v2:<hostKey>`）各自一份；旧版全局值一次性迁给
  升级前那台电脑。外观、语音、显示偏好、线路顺序、下载目标文件夹仍是手机级设置（不随电脑变）。
- store：切电脑时取消当前档案任务（避免把上一台的写入带过去），但把当前这台电脑的档案索引、
  对话列表、草稿、下载设置与「已下载」列表留在按电脑分开的内存快照里；切回来时先把上次的
  快照铺上（那台不在线也能看上次的列表和离线档案），再按磁盘/网络刷新。所有异步档案写入都带
  开始时的 `hostKey`，切电脑后的迟到结果不会写进新电脑（`putArchive` / `dropArchive` / 通知都有
  作用域校验）。
- 下载：`saveDownload` 开始时绑定当时的加密通道与 `hostKey`，整次保存（含重试）固定使用它，
  切电脑不会把旧电脑的 URL 判成第三方链接而走明文，也不会把记录记到新电脑名下；
  `use-downloads` 订阅作用域变化，切电脑立刻丢掉内存里的「已下载」列表并从新电脑重读。
- 默认电脑规则（`store.restore`）：默认电脑存在就无条件打开它（离线时显示它自己的离线快照，
  不换成别的在线电脑、不弹选择器）；没有默认才在「唯一在线」时直接打开、「多台在线」时弹选择器；
  都不在线时退回上次连接的那台。
- UI：`archive-settings` / `archive-cleanup` / `download-history` / `settings` 订阅 `hostScope`，
  切电脑后重新读取当前电脑的上限、已下载列表和 WorkBuddy 检测时间。
- 测试：新增 `app/src/lib/__tests__/host-isolation.test.mjs` 7 个用例（设置/上限/档案按电脑隔离、
  下载历史与「已下载」不串、下载中途切电脑仍记在原电脑、默认电脑离线仍打开、无默认时单在线
  直接开/多在线弹选择、切电脑后内存设置互换、切回离线电脑仍显示内存里的列表与档案）；原有
  测试改为新 key/路径。App 测试 **758/758** 通过，`tsc --noEmit`、`expo lint` 均通过。
- 版本：App **0.5.27**（versionCode 238）；插件无改动（仍 0.3.50）。

### 14.191 发布脚本：每次都从当前源码重新打包插件；去掉剩余写死版本号

- `tools/dev/publish-release.mjs`：不再复用项目根目录已有的
  `dsh-remote-harness-<版本>.tgz`，而是每次在临时目录执行
  `npm pack ./dsh-remote/plugin`，再上传这个新包，保证同步命令上传的一定是当前插件源码；
  临时目录在结束/退出时清理。
- `安装说明-AI版.md` 去掉“插件 0.3.50 起默认开启自动更新”里的版本号，改成
  “插件默认开启自动更新”。
- 发布脚本仍自动读取 App 文件名版本与 `plugin/package.json` 的 version 生成 Release 名、
  tag 和附件名；文档里不再写当前版本号。
- 校验文件 `SHA256SUMS.txt` 继续由发布脚本生成并上传到 Release（插件自动更新用它校验）；
  本地根目录的旧 `SHA256SUMS.txt` 已删除，不再维护。

### 14.192 App 0.5.28：App 自己的更新检测（设置里的更新入口 + 启动提示）

用户 2026-12-22 要求：GitHub 项目更新了就提示用户更新，用户可以选不更新，更新入口放在设置里。

- 新增 `app/src/lib/app-update-core.ts`（纯逻辑）：版本号比较、从 `qiufengxixu/dsh-remote-alt`
  的最新 Release 里挑最高版本的 `dsh-remote-<版本>.apk`、请求
  `https://api.github.com/repos/qiufengxixu/dsh-remote-alt/releases/latest`（带 Accept/User-Agent，
  12 秒超时；404/403/其他状态与网络错误都给中文说明）。没有 APK 资产时仍按 tag 提示，
  只是改为打开 Release 页面。
- 新增 `app/src/lib/app-update.ts`（状态 + 持久化）：`dshremote_app_update_v1` 记住上次检查
  结果、上次尝试时间与用户「暂不更新」的版本；自动检查 6 小时最多一次（启动/回前台/打开设置
  时触发），手动检查不受限；同一时间只跑一个请求；失败也记尝试时间避免反复重试，且不覆盖
  上次成功结果；发现比当前版本新的 Release 才算 available；当前版本取自 `appVersion()`
  （被打包脚本改写后的 App 版本）。
- 新增 `app/src/components/common/app-update-prompt.tsx`（挂在 `_layout`）：启动约 1.2 秒后
  与回到前台时自动检查，有新版本弹应用内 Alert（壁纸底板）：「去更新」打开 APK 直链（没有
  APK 就打开 Release 页），「暂不更新」记住该版本不再自动弹；同一版本每次运行只弹一次；
  出了更新的版本会重新提示。
- 设置 → 关于 卡片新增 `AppUpdateSetting`：显示「正在检查… / 已是最新 / 有新版 vX /
  有新版 vX（已忽略）/ 检查失败」，按钮为「检查更新」「去更新」（有新版时）与「暂不更新」
  （未忽略时）。「检查更新」按钮与「更新」标签、状态文字在同一行，固定在最右边；
  有新版时下面才多出「去更新 / 暂不更新」一行。
- 测试：新增 `app/src/lib/__tests__/app-update.test.mjs` 9 个用例（版本比较、Release 解析与
  APK 选择、无 APK 的 Release、GitHub 请求头与错误、持久化/限流/忽略、失败限流、并发合并）。
  App 测试 **767/767** 通过，`tsc --noEmit`、`expo lint` 均通过。
- 仓库改名为 `qiufengxixu/dsh-remote-alt` 后，App 更新检测和插件自动更新都指向新仓库；
  APK 重新打包时**不换版本号**（仍是 0.5.28 / versionCode 239），只换 JS bundle。
- 版本：App **0.5.28**（versionCode 239）；插件无改动（仍 0.3.50）。

### 14.193 传输速度排查 + 下载重试改用同电脑当前加密通道（2026-12-22）

用户反馈「下载速度和传输数据速度又变慢了」，要求查是不是某次更新改错。

- 对照 0.5.25–0.5.28 的改动：没有改 `app/src/lib/client.ts`、`secure-session.ts`、
  `plugin/src/net/server.mjs` / `e2e.mjs` 的传输路径；0.5.27 只改多电脑数据存储，0.5.28 只加
  App 更新检测（一次 GitHub API 请求，6 小时限流）。0.5.20/0.5.22/0.5.24 的优化仍在：
  `/v1/e2e/blob` 512 KB 分片、`res.write` 反压、App 端块队列解密、`expo/fetch` 流式下载、
  REST/SSE 响应的 deflate 压缩、历史/快照单帧 256 KB 上限。
- 排查到的可能外部原因（非最近代码改动）：
  1. 某台电脑上的插件版本低于 0.3.49 时，App 0.5.26+ 遇到乱序加密请求会多几次重试，表现为
     请求/传输变慢；该电脑的插件需要更新到 0.3.49+ 并重启 DSH。本机运行中的插件是 0.3.49
     （源码包已是 0.3.50，需要重启 DSH 才会生效）。
  2. 当前连接线路不同（局域网 / Tailscale / 公网 frp / CF 隧道）速度差别很大；下载卡片上会
     显示实际走的线路。
  3. 某台电脑开着「持续下载全部」时，连接后会在后台补齐离线档案，和正在进行的下载/传输抢带宽。
- 结论：最近几次更新没有改坏加密传输路径；先看具体是哪台电脑、走的哪条线路、插件版本多少，
  再判断是不是环境/后台任务导致。
- 但 0.5.27 的「下载开始时绑定加密通道」留了一个真问题：下载重试时仍用开始那一刻的旧通道，
  同一台电脑的加密会话重建后（重连 / 会话轮换）重试会一直用失效会话，表现为反复重试、
  下载变慢或失败。已修：重试时如果当前电脑还是开始时那一台，就改用这台电脑**当前**的加密
  通道；切到别的电脑时仍只用开始时绑定的那台，不借用新电脑的通道。
- 重新打包 App **0.5.28**（仍是 versionCode 239，不换版本号）：含仓库改名后的更新地址、
  设置里「检查更新」按钮与「更新」同行靠右、以及上面的下载通道重试修复。

### 14.194 国内网络也能检测更新：App 更新检测与插件 0.3.51 都加 GitHub 镜像/页面回退

用户 2026-12-22 问：国内连不上 GitHub 时，设置里的检测更新和电脑端插件还能不能检测到。
实测本机直连 `api.github.com` 返回 403（限流/受限），但 `https://gh-proxy.com/` 代理
API 返回 200，`github.com/.../releases/latest` 与 `expanded_assets` 页面也能直接打开。

- App（`app/src/lib/app-update-core.ts`）：
  - JSON API 候选并行请求：直连 `api.github.com` + 镜像前缀（`gh-proxy.com`、
    `ghproxy.net`、`ghfast.top`、`ghproxy.cc`），谁先成功用谁；通过镜像拿到的 APK / Release
    链接也改写成镜像链接，浏览器里同样能打开。
  - API 全部失败时，抓 `github.com/<repo>/releases/latest` 页面（直连 + 镜像并行），解析
    tag 后再抓 `releases/expanded_assets/<tag>` 找 APK 直链；没有 APK 也至少给出新版本号。
  - 单个请求 8 秒超时；全部失败才报「检查失败」。
- 插件（`plugin/src/update/updater.mjs`）：
  - 新增 `fetchBytesAny`：直接地址失败后依次走镜像前缀（gh-proxy.com / ghproxy.net / ghfast.top）；
    API、SHA256SUMS、tgz 下载都适用。
  - 新增 `fetchReleaseInfo`：API（直连 + 镜像）都失败时抓 Releases 页面 + expanded_assets
    解析插件包链接；校验值仍由本地 SHA-256 比对。
  - 版本：`plugin/package.json` 0.3.50 → **0.3.51**（旧版插件本身没有回退逻辑，需要先手动
    装一次 0.3.51 并重启 DSH，之后才能在国内自动更新）。
- 测试：App 新增 2 例（API 403 走镜像并改写链接、API 不可用走页面解析），**769/769** 通过；
  插件新增 2 例（镜像回退、页面回退），**269/269** 通过；`tsc --noEmit`、`expo lint` 均通过。
- 产物（不换版本号）：
  - App **0.5.28**（versionCode 239）重新打包，SHA-256
    `B0F8737D7D177118E80C304D1D5237131D32C7DA46CC60CBFCB8E7C4276A5B9F`。
  - 插件 **0.3.51**：`dsh-remote-harness-0.3.51.tgz`（207,719 B），SHA-256
    `4678383F4C3195CFDFFF26B7EA6C27AAC413ABAED4ACF204DA08A4ABE29178DB`。
- 本机 desktop profile 已安装并运行插件 0.3.51（`/v1/health` 的 `pluginVersion` 已确认），
  实际调用插件的 `checkNow()` 能通过镜像拿到最新 Release（当前 0.3.50，0.3.51 显示已是最新）。

### 14.195 App 0.5.29：正常更新版本号

用户 2026-12-22：App 版本号正常更新一下（0.5.28 已经发布过，不能继续复用）。

- App **0.5.29**（versionCode **240**）；内容与上一版 0.5.28 的最终构建相同（多电脑数据隔离、
  设置里的更新检测 + 国内镜像回退、下载通道重试修复、仓库名 dsh-remote-alt）。
- APK：`dsh-remote-0.5.29.apk`，75,969,626 B，SHA-256
  `89B36BFE1C9830C00418392CCB79A43149264C982542781AE7ACAA1186E02A7C`；
  清单/config versionName 0.5.29、versionCode 240，entries 1322，v2 签名，
  证书 `A8552AC1…DC952`。
- 插件无改动（仍 0.3.51）。

### 14.196 App 0.5.30：点「暂不更新」后收起整个更新操作行

用户 2026-12-22 反馈：设置页点「暂不更新」后「去更新」还在，应该消失。

- 原因：`AppUpdateSetting` 只隐藏了「暂不更新」按钮，「去更新」的渲染条件仍是
  `available`，所以点了之后还留着。
- 修复：`showUpdate = available && !ignored`；点过「暂不更新」后整行「去更新 / 暂不更新」
  收起，只保留「更新」行里的状态「有新版 vX（已忽略）」和最右边的「检查更新」按钮。
- 插件排查：电脑端插件（`plugin/client/index.js`）没有「去更新 / 暂不更新」按钮，它是自动
  下载并在 DSH 设置页显示状态文字（正在检查/下载/已更新待重启/已是最新/失败），不存在同一
  个问题；插件 0.3.51 不变。
- 版本：App **0.5.30**（versionCode **241**，0.5.29 已发布过）；APK
  `dsh-remote-0.5.30.apk`，75,969,626 B，SHA-256
  `0A0EB40F7143497BDCDC41D7D5DEEF0231856AE4E220E863A0C3DE52A53C1BF6`。
- 测试：App **769/769**、`tsc --noEmit`、`expo lint` 通过。

### 14.197 App 0.5.33：选中即固定、不横跳，离线数据按设备留在 App 里（2026-12-23）

用户反馈：默认设备不在线时手动连另一台，网络一抖就在两台之间反复横跳，
设置被带到选中的设备；切回默认设备后它的下载和快照也不显示了。另有设置页
「无法连接 Host」红框、离线档案跨设备统计和清理页按设备分组的要求。

- 根因 1：`restore()` 每次都按「默认设备」重新选目标，手动选过的设备没有记住。
- 根因 2：切换目标连接失败时，上一台的 `RemoteClient` 仍挂在 store 里；`resume()`
  又拿它当当前电脑用，于是界面作用域是 A、请求却打到 B，设置和快照互相污染。
- 修复：
  - 新增 `dshremote_active_host_v1`：手动切换、自动选中、配对成功都记下这台；
    `restore()` 优先打开它（即使默认设备是另一台、即使它不在线），只有用户再手动
    切/设默认才会改变。
  - 新增 `enterHost()`：切换前先记住旧设备的内存数据、断开旧 client、清界面，
    再铺新设备自己的设置和档案；每次切换带 epoch，迟到的 restore / 切换结果作废。
  - 记录 `clientHostId`：`resume()` / `refreshSessions()` 只认属于当前设备的 client；
    `openStoredHost()` 失败时一定断开旧连接，绝不让旧 client 留下。
  - 断开配对 / 移除设备只删 token，不再删离线快照；离线档案、设置、下载历史、
    下载位置都按设备存在 App 本地（下载位置新增 `dshremote_download_v2:<host>`，
    旧全局值一次性迁移）。
  - 设置页不再渲染 `connection.error` 红框（认证失效的「去配对」仍保留）。
- 离线档案统计：新增 `archiveUsage`（`loadArchiveUsage`），设置页显示
  「X 台设备 · Y 个对话 · Z MB」；清理页按设备分组（含已移除设备），设备 / 文件夹 /
  对话三级勾选，两个设备同 sessionId 也不会串；新增 `archiveDeleteManyInHost`。
- 测试：新增 8 例（选中固定、离线重试不跳默认、失败切换后 resume 不复用旧 client、
  移除配对保留快照/档案、跨设备用量统计、下载位置按设备隔离、清理页多设备分组与
  合计、设备前缀勾选），App **777/777** 通过；`tsc --noEmit`、`expo lint` 通过。
- 补充：添加电脑失败时若已挂上新 client 也会摘掉（避免界面回旧电脑、请求打到新电脑）；
  迟到的 restore 在调用 openStoredHost 前再核对一次 activeHostId，避免误摘新电脑的
  client；0.5.31 / 0.5.32 均未发布，最终重建为 **0.5.33**。
- 版本：App **0.5.33**（versionCode **244**）；APK `dsh-remote-0.5.33.apk`，
  75,990,106 B，SHA-256
  `841310DFAD1E0A1392E73714EAB0566215F56B372676C1240FE2BDE309D406FB`。
    插件无改动（仍 0.3.51）。

### 14.198 App 0.5.34：离线档案统计单行完整显示（2026-12-23）

用户反馈设置页「离线档案」的统计被省略号截断，要求不能多行且信息完整。

- 文案压缩为 `1台·41对话·8.3MB`（去掉「设备」「个」和多余空格，单位之间不留空格）。
- 字号保持 `text-sm`（14px）不变；保留 `numberOfLines={1}`，并加
  `adjustsFontSizeToFit`，窄屏时自动缩小字号，保证不换行也不截断。
- 只改设置页这一行，清理页和其他文案不变。
- 测试：App **777/777**、`tsc --noEmit`、`expo lint` 通过。
- 版本：App **0.5.34**（versionCode **245**）；APK `dsh-remote-0.5.34.apk`，
  75,990,106 B，SHA-256
  `044877C60D66AAC63FA3487A7D8C0381C891C0DECDC17BC0FD1145D1126C4271`。
    插件无改动（仍 0.3.51）。

### 14.199 App 0.5.35：清理入口不再被本机 0 档案锁住；上限按设备独立（2026-12-23）

用户反馈：

- 某一台设备没有下载对话时，设置里「清理离线档案…」是灰的，进不去清理其它设备。
- 「保存上限」应该是每台设备单独设置、只对这台设备生效，不能混用或共用。

修复：

- 「清理离线档案…」不再按当前设备的档案数禁用（永远能进；页面自己处理空状态）。
- 上限本来就按 `dshremote_archive_limit_v2:<host>` 分开存，这次补上 UI 层的隔离：
  `DownloadSettingsSection` 用 `key={hostScope}` 重建 `ArchiveStorageSection`，切设备后
  上限 / 自定义输入等状态不会沿用上一台；标签改为「本机上限」，明确只对当前设备生效。
- 新增 store 级回归测试：h1 设 500 MB → 切 h2 仍是默认 200 MB → h2 设 1 GB →
  切回 h1 仍是 500 MB。App 测试 **778/778**、`tsc --noEmit`、`expo lint` 通过。
- 版本：App **0.5.35**（versionCode **246**）；APK `dsh-remote-0.5.35.apk`，
  75,990,106 B，SHA-256
  `346CEE6AC580EE61BEB934BCD1AFA75F637C7949EA9BB72735B75131709974E3`。
  插件无改动（仍 0.3.51）。

### 14.200 App 0.5.36：去掉首页底部重复的「新建会话」；设置里加「反馈问题」（2026-12-26）

用户提出三个问题：文件夹里的「新增会话」是否真的落在该文件夹？首页底部的「新增会话」是什么逻辑？两者是否重复？

查证：

- 文件夹入口传 `workspaceId`（没有时传 `cwd`，插件先用 `resolveByPath` 解析成已注册的
  workspace），确实建在该项目里，不会落到别的目录。
- **这是个 bug**：`未分组` / `未指定项目` 这两个伪项目既没有 `workspaceId` 也没有 `cwd`，
  却也渲染了「新建对话」，点击时传空目标 → 插件 `preferredWorkspace()` 选「最近一次对话
  所在的项目」，于是点在未分组里、新对话却出现在别的文件夹。
- 首页底部按钮同样传空目标，走的也是 `preferredWorkspace()`（最近一条未归档主会话所属的
  项目，没有会话时取注册表第一个）。既不是「上次目录」也不是「未分组」，本质是替用户猜
  文件夹。
- 每个文件夹已经有两个入口（卡片底部「新建对话」+ ⋯ 菜单「在此项目新建对话」），全局
  按钮只是第三次猜目标，没有独立能力 → 按用户要求去掉。

改动：

| 文件 | 改动 |
|---|---|
| `app/src/app/sessions.tsx` | 删掉列表页底部整栏（全局「新建会话」+「断线中」提示，连接状态顶部已有）；空状态文案改为「在电脑上打开一个项目…」 |
| `app/src/app/sessions.tsx` | 文件夹「新建对话」仍在展开后的列表里，但从最底部移到**最上面**；样式保持原样（整行宽、`min-h-12`、纯文字按钮），只加了和会话行之间的一条分隔线 |
| `app/src/app/sessions.tsx` | 伪项目不渲染入口；⋯ 菜单的「在此项目新建对话」只在有目标时出现 |
| `app/src/lib/projects.ts` | 新增纯函数 `projectCreateTarget()`：workspace 优先、其次 cwd、两者都没有返回 `undefined` |
| `app/src/lib/__tests__/projects.test.ts` | 新增 2 条回归：workspace 优先 / cwd 回退 / 空白视为无目标；未分组与未指定项目无入口、已注册项目保留 workspace id |
| `docs/screenshots.md` | 「底部入口用于新建会话」改为项目卡片上的入口 |

插件侧不变：`preferredWorkspace()` 仍保留，兼容旧版 App 发来的空目标请求。

设置 → 关于 新增「反馈问题」：

- 位置：`关于` 卡片里、更新行下面；左边文字、右边「去反馈」小按钮，点开底部弹层。
- 弹层（`Modal` + `WallpaperPlate`）：标题「反馈问题」，说明「优先按从上到下选择反馈方式」；
  渠道顺序 `FEEDBACK_CHANNELS` = B 站私信（UID 109438741）→ QQ 邮箱（qfxixu@qq.com）→
  GitHub Issues（qiufengxixu/dsh-remote-alt 新建 Issue，标题预填 `[Bug] `）→ 复制诊断信息。
- 点渠道时同时复制对应内容：B 站复制 UID、QQ 邮箱复制邮箱地址、GitHub 复制新建 Issue 的网址；
  行下小字短暂显示「已复制…」，随后恢复。打开链接失败用 `lib/app-alert` 的 Alert 提示。
- 诊断信息（`lib/feedback.ts`）只含 App 版本、电脑插件版本、DSH 版本、手机 Android 版本/机型、
  连接方式；输入里没有 token / 配对码 / 地址，测试里也传了额外字段确认不会被写进文本。
- 新增 `app/src/lib/feedback.ts`、`app/src/components/common/feedback-sheet.tsx`、
  `app/src/lib/__tests__/feedback.test.mjs`（6 条）。

验证：App 测试 **786/786**、`tsc --noEmit`、`expo lint` 通过。

版本：App **0.5.36**（versionCode **247**）；APK `dsh-remote-0.5.36.apk`，
76,002,394 B，SHA-256
`FA274602EBB4647139B51013454C2BED1F48B73041A11EAF0BA4338DDD333511`。
插件无改动（仍 0.3.51）。

### 14.201 App 0.5.37 + 插件 0.3.52：没有项目也没有会话时也能新建；反馈弹层三行统一（2026-12-26）

用户问：没有任何会话时 App 还能不能新建对话？查下来分两种：

- 有项目（workspace）但没有会话：能，项目卡片来自 workspace 目录，展开后最上面就是「新建对话」。
- 连项目也没有：0.5.36 删掉底部全局按钮后就没有入口了（**这是个 bug**）。0.5.35 及以前是靠底部
  全局按钮发空目标，DSH 用进程目录建会话，落在「未分组」——能用，但会造未分组草稿。

修法：

- App 空状态（只在连着、且项目数为 0 时）加回「新建会话」按钮。
- 插件 `bridge.createSession`：没有目标且 `preferredWorkspace()` 为空时，调用 DSH 自己的
  `workspaceController.initializeDefault()`，由 DSH 在 `Documents/deepseek-harness/default-workspace`
  建首次使用的默认项目，再把会话建进去；不满足条件（已有会话等）或宿主没有该接口时退回原来的空目标请求。
- 一个真实项目都没有、只剩「未分组 / 未指定项目」时，伪项目卡片也显示「新建对话」；有真实项目时仍隐藏
  （否则插件会挑最近项目，落错文件夹）。新增纯函数 `projectCanCreate()` + 回归测试。
- 反馈弹层：去掉第一行 B 站私信的推荐高亮（主色描边 + 淡蓝底），三个渠道统一成只有描边。

验证：App **787/787**、插件 **271/271**、`tsc --noEmit`、`expo lint` 通过。

版本：App **0.5.37**（versionCode **248**）；APK `dsh-remote-0.5.37.apk`，
76,002,394 B，SHA-256
`2EA68C5DBDC176F094073A0C26633513D949E3884B1482EC7731AB387DEE1999`。
插件 **0.3.52**：`dsh-remote-harness-0.3.52.tgz`，208,307 B，SHA-256
`C3171582B3E2DF90A68880C7F2BBF1E99A1212C903D6DAEA3A14131CEF20B491`。
本机 profile 已同步到 0.3.52（`.dsh-remote-harness-0.3.51.bak` 为上一版，0.3.48 的旧备份已删），
插件需要重启 DSH 才生效。

## 15. 已知限制

- 中断后重试仍失败时，App 只重试 3 次；缓存里的 `dsh-download-part-*` 会留着等同一 URL 再续（目前没有按时间清理）。
- `403` 的 host 校验依赖 `Host` 头；如果将来接入会重写 Host 的反向代理，需要在 `isLocalHostHeader` 里补白名单。
- SSE 的设备 token 走查询串（上游设计），放在公网 HTTPS 下会进 Cloudflare / 代理日志；建议定期在设置里撤销设备。
- Cloudflare 快速隧道地址每次重启都变，想要固定域名请用 `tunnel: static`。
- `ask_user_question` 的「timed」变体在超时后进入 continued 状态，此时手机的迟到答案会拿到 `410`（上游只允许通过 `userQuestions/answer` 的 RPC 补答，本插件未实现该路径）。
- 「重启电脑端 DSH」在 CLI/web 模式下用 `stdio: 'ignore'` 后台重启（不带终端），交互式 TUI 可能需要自己重新打开终端；Desktop 模式是完整重启应用与 Host。

## 6. 2026-11-23 实测记录

环境：DSH 0.2.1-rc.3（Electron 安装版，profile `desktop`）、Windows 11、插件 0.2.2、`tunnel: cloudflare`。

| 检查 | 结果 |
|---|---|
| 插件加载 | `GET 127.0.0.1:8790/v1/health` → `ok:true`，`pluginVersion:"0.2.2"` |
| 公网入口 | `tunnel.status:"ready"`，`publicUrl:"https://wives-divided-builds-jungle.trycloudflare.com"` |
| 公网可达 | 从外部路径 `GET https://…trycloudflare.com/v1/health` → **200**，返回同一份 JSON |
| 配对页隔离 | `GET https://…/pair` → **403**（Host 头不是本机/内网）；`127.0.0.1:8790/pair` → 200 |
| 设备鉴权 | `GET https://…/v1/host`（无 token）→ **401** |
| 问答链路 | 手机模拟器挂 SSE 后，`ask_user_question`（2 题，含多选）→ 插件推送 `question.request` → 模拟器 `POST /v1/questions/:id` → **200 answered** → 工具返回 `{"answers":[{"id":"q1","selected":["Cloudflare 隧道"]},{"id":"q2","selected":["问答面板","公网入口"]}]}`，全程 < 100 ms |
| 撤销设备 | `DELETE /v1/devices/:id` → `{"removed":true}`，SSE 立即断开 |

未完成的一步：真机安装 APK 并用手机端 UI 走一遍（需要一台安卓手机），协议层已由模拟器覆盖。
