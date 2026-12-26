# DSH Remote · 用手机远程连接 DeepSeek Harness

**在 Android 手机上继续电脑上的 DeepSeek Harness（DSH）会话**：按项目浏览对话、查看流式回复与工具结果、在手机上审批工具请求、回答桌面端的提问，还能用手机本地语音输入。

> 基于社区项目 [shanchuann/dsh-remote](https://github.com/shanchuann/dsh-remote)（MIT）做了本地修改，是 DSH Remote 的一个替代版本（alternative），不是升级版或官方版。DSH Remote 是社区项目，非 DeepSeek 官方产品。本项目是开源项目，采用 **MIT 许可证**（见 [LICENSE](LICENSE)）。

**本地修改与维护**：qiufengxixu（秋风夕许） · GitHub：<https://github.com/qiufengxixu>

**第一次使用？** 直接看 [安装说明](安装说明.md)：从装插件、装 App 到扫码连上电脑，一步步来。

**版本与下载**：安装包（APK / 插件 tgz）和校验值都在本仓库的 **[Releases](https://github.com/qiufengxixu/dsh-remote-alt/releases)** 页面，以最新一版为准。

## 界面示例

| 连接与配对 | 项目与会话 | 对话输入 | 本地语音设置 |
|---|---|---|---|
| ![连接页](dsh-remote/docs/screenshots/connect.png) | ![项目列表](dsh-remote/docs/screenshots/projects.png) | ![对话页](dsh-remote/docs/screenshots/chat.png) | ![语音设置](dsh-remote/docs/screenshots/voice-settings.png) |

（截图中的项目名、路径和会话内容已打码或为示例。）

## 主要功能

**连接**
- 同一局域网直连；不在同一局域网可用公网入口（樱花 frp / Cloudflare 隧道 / 反向代理）或 Tailscale。
- 六位配对码 + 每台设备独立令牌；配对页仅本机可访问。
- 断线自动重连并恢复当前会话；多台电脑分别保存连接信息。

**在手机上处理会话**
- 按电脑上的项目/工作目录浏览主会话，查看子智能体。
- 查看历史消息、流式回复、思考过程、工具结果、任务面板与文件改动。
- 新建会话、重命名、切换模型、发送文字和图片。
- 在手机上批准或拒绝工具请求、停止生成、回答桌面端的 `ask_user_question`（单选 / 多选 / 自填 / 计划审核）。
- 支持电脑端的斜杠指令（`/compact`、`/permission`、`/goal` 等）；长按归档对话；查看会话累计用量。
- 在手机上打开电脑本机运行的网页（经插件反代）。

**语音与效率**
- 手机本地语音输入：SenseVoice 模型离线识别（约 241 MB，录音不上传），支持自动检测、普通话、粤语、英语、日语、韩语。
- 对话离线档案：下载过的会话没网也能看；持续下载自动追新。
- 可查看 WorkBuddy 看板、樱花签到等电脑端服务（需要电脑上已配置）。

**自动更新**
- 插件运行期间每 6 小时检查一次 GitHub Releases：发现新版本会自动下载、校验 SHA-256 后写回当前插件实际所在的目录（无论装在哪个位置），**重启 DSH 即生效**；插件设置页会显示检查/下载/更新状态。可在插件配置里用 `autoUpdate: false` 关闭。

## 快速开始

1. **电脑装插件**：DSH 桌面端 →「插件 → 添加插件 → 安装第三方插件」→ 输入 `dsh-remote-harness` 或选 `.tgz` 文件 → 装好后**重启 DSH**。
2. **手机装 App**：从 Releases 下载最新的 `dsh-remote-<版本>.apk` 并安装（覆盖安装即可，同一签名不用卸载）。
3. **打开远程控制**：电脑 DSH →「设置 → 远程控制」→ 看到二维码和 6 位配对码。
4. **手机扫码连接**：也可以在 App 里手动填 `http://<电脑局域网 IP>:8790` + 配对码；电脑端确认后即可使用。

电脑防火墙需要放行 **TCP 8790**；更细的步骤、不同网络的连接方式与常见问题都写在 [安装说明](安装说明.md)。

## 连接方式怎么选

| 场景 | 推荐方式 | 说明 |
|---|---|---|
| 手机和电脑在同一个 Wi-Fi | 局域网直连 | 最快、不花流量，装好就能用 |
| 不在同一个局域网 | 樱花 frp 公网入口 | 域名固定，手机随时连得上 |
| 其他远程方案 | Tailscale | 两端都装客户端并登录同一账号，作为备选 |

配了多条线路时 App 会自动按「局域网 → 公网 → Tailscale」尝试，也可以自定义顺序。各方案的实测速度、风险与加固见[远程访问说明](dsh-remote/docs/remote-access.md)。

## 安全设计

- 配对码 10 分钟有效，配对成功后自动轮换；连续输错会锁定。
- 手机与电脑之间端到端加密（REST / SSE / 文件 / 图片），配对码与设备令牌加密传输。
- 设备令牌在电脑端只保存 SHA-256 摘要，可逐台撤销、改名。
- 不要把 8790 端口**不加认证**地直接映射到公网；公网入口请使用 HTTPS（隧道或反向代理）。

## 项目结构

```text
.
├── README.md                项目介绍（本文件）
├── 安装说明.md              给第一次使用的人看的安装与连接步骤
├── 安装说明-AI版.md         给 AI 助手看的执行清单（命令 / 校验 / 验收 / 排障）
└── dsh-remote/              项目主目录
    ├── app/                 Android App（React Native / Expo / TypeScript）
    ├── plugin/              Host 插件（运行在 DSH 进程内，Node.js，无第三方运行时依赖）
    ├── tools/               构建、图标资源与协议验证脚本
    ├── docs/                架构、协议、构建、远程访问、验证记录与更新日志
    ├── README.md            详细功能与开发说明
    └── LICENSE              MIT
```

## 文档

| 文档 | 内容 |
|---|---|
| [安装说明](安装说明.md) | 从零安装插件与 App、配对连接、常见问题 |
| [安装说明 · AI 版](安装说明-AI版.md) | 给 AI 助手看的执行清单：命令、校验、验收、排障、卸载回滚 |
| [项目详细说明](dsh-remote/README.md) | 功能清单、连接细节、开发与验证 |
| [界面示例](dsh-remote/docs/screenshots.md) | 主要页面与操作说明 |
| [远程访问](dsh-remote/docs/remote-access.md) | 各连接路线速度、安全风险与加固、Tailscale 配置排查 |
| [协议 v1](dsh-remote/docs/protocol.md) | HTTP 接口、SSE 事件、配对与设备认证 |
| [系统架构](dsh-remote/docs/architecture.md) / [App 架构](dsh-remote/docs/app-architecture.md) | 模块划分与数据流 |
| [Android 构建](dsh-remote/docs/build-android.md) | 构建环境、命令与签名说明 |
| [验证记录](dsh-remote/docs/verification/README.md) | 各版本检查范围与结果 |

## 反馈与联系

遇到问题或有建议，可以通过下面任一方式联系（按推荐顺序）：

1. **B 站私信**：<https://space.bilibili.com/109438741>（UID：109438741）
2. **QQ 邮箱**：<qfxixu@qq.com>
3. **GitHub Issues**：<https://github.com/qiufengxixu/dsh-remote-alt/issues>（提交新问题：<https://github.com/qiufengxixu/dsh-remote-alt/issues/new/choose>，需要 GitHub 账号）

提交 Bug 时请尽量写清楚：

1. 遇到了什么问题、怎么操作会出现（复现步骤）、实际结果和期望结果；
2. App 版本（App「设置 → 关于」里能看到）、电脑插件版本、DSH 版本；
3. 手机型号和 Android 版本；
4. 连接方式：局域网直连 / 樱花 frp / Tailscale；
5. 有报错文字、截图或录屏更好；电脑端插件日志在 `<DSH_HOME>/plugins/dsh-remote/error.log`。

**注意**：无论用哪种方式，都不要发送配对码、设备令牌、模型 API Key、密码等敏感信息；GitHub Issue 是公开的，尤其注意。

提交前建议先看 [安装说明](安装说明.md) 的常见问题，并搜索一下是否已有相同 Issue。

## 开发与测试

```bash
# Host 插件测试
node dsh-remote/plugin/test/run-all.mjs

# App 依赖与检查
npm --prefix dsh-remote/app ci
npm --prefix dsh-remote/app run typecheck
npm --prefix dsh-remote/app run lint
npm --prefix dsh-remote/app test
```

## 仓库说明

- 仓库只保存源码与文档：`node_modules`、`.build`、`dist`、`*.apk`、`*.tgz`、备份目录与缓存都已通过 `.gitignore` 排除。
- 安装包计划通过 GitHub Releases 发布，避免每次发版都把仓库变大。
- 发布新版本：把新构建的 `dsh-remote-<版本>.apk` 和 `dsh-remote-harness-<版本>.tgz` 放到项目根目录后，运行 `node dsh-remote/tools/dev/publish-release.mjs`——会自动识别最新版本、生成 `SHA256SUMS.txt`，创建或更新对应的 GitHub Release 并上传附件（加 `--dry-run` 可先预览）。
- 文档中的邮箱、电脑用户名、内网/Tailscale 地址与设备名已替换为占位符；含旧二维码/配对码的验证截图未纳入仓库。

## 致谢与许可

- 上游项目：[shanchuann/dsh-remote](https://github.com/shanchuann/dsh-remote)，MIT 许可。
- 本项目在其基础上增加了手机端问答、公网入口、语音输入、离线档案等功能，详见 [dsh-remote/docs](dsh-remote/docs) 下的文档。
- 许可证：[MIT](LICENSE)（根目录 `LICENSE`；版权声明：上游部分 © 2026 shanchuann，本地修改部分 © 2026 qiufengxixu）。DSH Remote 是社区项目，非 DeepSeek 官方产品；DeepSeek 图标与文字标识来自项目内的品牌资源。
