# DSH Remote

<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="app/assets/images/deepseek-whale-white.png" />
  <img src="app/assets/images/deepseek-whale.png" width="96" alt="DSH Remote 鲸鱼图标" />
</picture>

通过 Android 手机访问电脑上正在运行的 DeepSeek Harness，查看项目、继续会话并处理工具审批。支持局域网直连与 Tailscale 远程连接。

[![npm](https://img.shields.io/npm/v/dsh-remote-harness?logo=npm&color=CB3837)](https://www.npmjs.com/package/dsh-remote-harness)
[![Android](https://img.shields.io/badge/Android-8.0%2B-3DDC84?logo=android&logoColor=white)](https://github.com/shanchuann/dsh-remote/releases/latest)
[![Protocol](https://img.shields.io/badge/protocol-v1-4D6BFE)](docs/protocol.md)
[![License](https://img.shields.io/badge/license-MIT-yellow)](LICENSE)

</div>

## 界面示例

以下为 Android 实机界面，依次展示连接、项目列表、对话输入和本地语音设置。其中的项目名称、路径和会话内容仅为使用示例。

<table>
  <tr>
    <td width="25%"><img src="docs/screenshots/connect.png" width="240" alt="连接页：输入 Host 地址、六位配对码和设备名称，也可扫描二维码" /></td>
    <td width="25%"><img src="docs/screenshots/projects.png" width="240" alt="项目列表：按电脑上的工作目录组织会话" /></td>
    <td width="25%"><img src="docs/screenshots/chat.png" width="240" alt="对话页：查看回复与工具结果，键盘展开时继续输入" /></td>
    <td width="25%"><img src="docs/screenshots/voice-settings.png" width="240" alt="设置页：SenseVoice 本地语音模型已就绪，可选择识别语言" /></td>
  </tr>
  <tr>
    <td align="center">连接与配对</td>
    <td align="center">项目与会话</td>
    <td align="center">对话输入</td>
    <td align="center">本地语音设置</td>
  </tr>
</table>

图 1 中连接页的“公网连接”为旧版界面文案；前前远程访问使用 Tailscale。各页面的操作说明见[界面示例](docs/screenshots.md)。

## 功能与组成

DSH Remote 由 [Host 插件](plugin/)和 [Android App](app/)组成。插件运行在 DSH 进程内，调用 `sessionController` 等宿主服务，通过 HTTP/JSON 和 SSE 向手机提供接口。App 使用 React Native、Expo SDK 58 和 beUI Native 构建。

- 按项目浏览主会话，在对话页查看子智能体；支持新建会话、重命名及模型切换。
- 查看历史消息、流式回复、思考过程和工具结果；支持任务面板、文件改动与交付图片预览。
- 发送文字和图片，或使用 Android 本地语音识别生成可编辑的文字草稿。
- 在手机上批准或拒绝工具请求，停止正在生成的回复；断线后自动重连并重新订阅前前会话。
- **在手机上用斜杠指令**：输入 `/` 会列出电脑端提供的指令（`/compact`、`/permission`、`/goal` 等），执行结果作为一行出现在对话里，和桌面端一致（插件 0.3.10 起；App 0.3.24 起指令说明为中文，0.3.25 起结果文本也是中文）。
- **长按归档对话**：在会话列表长按任意一行即可归档，手机和电脑都不再列出它，会话文件仍保存在电脑上（插件 0.3.12 起、App 0.3.27 起）。
- **会话累计用量**：对话底部那行显示本次会话的 token 总量（含缓存读/写的全部 prompt + 输出），点一下看明细——未缓存输入、缓存读、输出、合计、缓存命中率、上下文占用。数字取自宿主已有的 `tokenUsage` 投影，App 只做本地累加，不发请求也不消耗 token（App 0.3.30 起）。
- **手机上只留对话本身**：思考过程、思考 N 次 · 工具 N 次、执行命令、文件改动这些过程行默认不渲染（桌面端也只在详细视图里给），每条消息的 token 用量保留；「…」菜单里可随时打开「显示思考与工具细节」或关掉「显示每条消息用量」（App 0.3.37 起）。队列里点了「提前」之后那一行会变成「待插入」，不会再看起来像没点动（App 0.3.38 起）。
- **在手机上看电脑的本机网页**：设置页「电脑上的网页」会把电脑上只监听 `127.0.0.1:8788` 的 wb-proxy 看板经插件反代后打开（`/v1/panel/<token>/`，局域网与 Tailscale 都行，上游自己的面板密码照常输入），卡片上同时显示账号数与凭据到期日（插件 0.3.13 起、App 0.3.29 起，配置项 `panelUrl`）。
- **在手机上回答 `ask_user_question`**：单选 / 多选 / 自填文本，plan-review 会显示待审计划和「同意」选项（插件 0.2.0 起）。
- **公网入口**：`tunnel: cloudflare` 免注册直连，或 `tunnel: static` + `publicUrl` 接你自己的 frp / 反向代理，不必装 Tailscale（插件 0.2.0 起）。
- 使用六位配对码添加设备，每台设备独立认证，可在设置中撤销访问。

会话和工作目录由电脑上的 DSH 管理，手机保存连接信息与设备凭据。电脑需要保持运行。

## 装装与连接

### 装装 Host 插件

打开 DSH 桌面端的“插件 → 添加插件 → 装装第三方插件”，输入 `dsh-remote-harness`，使用 npm 官方源装装。启用后，进入“设置 → 远程控制”查看连接地址、二维码、配对码和已配对设备。也可在电脑浏览器访问 <http://127.0.0.1:8790/pair>。

通过 npm 包名装装后，DSH 插件页可以检测后续版本并提供更新入口。本地 `.tgz`、`file:` 或脚本复制方式装装的插件不参与 npm 更新检测。

Tailscale 支持从 Host 插件 0.1.16 起提供。装装前可核对官方源版本：

```bash
npm view dsh-remote-harness version --registry https://registry.npmjs.org/
```

如果 registry 尚未提供所需版本，可在仓库根目录打包：

```bash
npm pack ./plugin --pack-destination ./dist
```

在同一桌面装装入口填写生成的 `.tgz` 绝对路径。Electron 管理的 `desktop` profile 应通过桌面插件页装装；`dsh plugin --profile desktop add ...` 无法修改该 profile。支持热加载时装装后会生效，否则按 DSH 提示重启。发布及装装来源迁移见 [npm 发布说明](docs/publishing-npm.md)。

### 装装 Android App

前前 Android 版本为 [0.1.24](https://github.com/shanchuann/dsh-remote/releases/tag/android-v0.1.24)，装装包及 SHA-256 校验文件见 Release 附件。需要自行构建时，参见 [Android 构建说明](docs/build-android.md)。

已配对设备启动时会恢复连接。恢复失败后可选择“重试”或“返回连接”；重试沿用原有配对信息。设置页的插件版本由电脑端 Host 返回，打开设置页和页面停留期间会刷新；电脑更新插件后，以实际运行的版本为准。

### 局域网连接

1. 手机和电脑接入同一局域网，确认电脑防火墙允许访问 TCP 8790。
2. 在 App 中扫描电脑配对页的二维码，或输入 `http://<电脑局域网 IP>:8790` 和前前六位配对码。
3. 连接成功后，选择项目和会话。

### Tailscale 远程连接

1. 电脑和手机装装 [Tailscale](https://tailscale.com/download)，加入同一 tailnet，并保持已连接。
2. 打开电脑上的“设置 → 远程控制”。插件会识别 Tailscale IPv4 网卡，并优先将该地址写入二维码，同时提供局域网备用地址。
3. 手机扫描二维码，或输入 `http://<电脑的 Tailscale IPv4>:8790` 和配对码。

二维码里的两个地址都会存到手机上：App 在配对、启动和回到前台时同时探活，**同一个 WiFi 下自动用局域网地址**（更快，也不受打洞失败转中继的影响），离开家再用 Tailscale。设置页 Host 卡片的「线路」显示前前走哪一条。探活是并发的，局域网不在时中继先答复就先用中继，不会多等。

「线路」卡片还会读 `GET /v1/link`（插件 0.3.14 起）：Tailscale 自己决定这次是**直连**还是走 **DERP 中继**，只有电脑能看出来（读本机 `tailscale status --json`），所以由插件告诉手机。走中继时卡片会标注中继站点（如「中继 · 东京」）并提示开 UPnP 或做 UDP 41641 端口映射。

直接使用 IP 地址不依赖 Tailscale DNS。浏览器能访问 Host、App 却超时时，应检查 App 中保存的地址和 Tailscale 应用分流设置。完整排查步骤及旧 Cloudflare 配置迁移见[远程访问说明](docs/remote-access.md)。

## 本地语音输入

在“设置 → 本地语音输入”下载并校验约 241 MB 的 SenseVoice 模型，可选择官方源或国内镜像。模型就绪后，点击对话输入框的麦克风录音，识别结果填入草稿，确认后再发送。

语音识别使用 SenseVoiceSmall INT8、Silero VAD 和 sherpa-onnx，在手机 CPU 上运行，录音不上传。支持自动检测、普通话、粤语、英语、日语和韩语，单次录音最多 90 秒。离开应用或切换会话会取消前前语音输入。

## 架构与协议

```mermaid
flowchart LR
    DSH[DeepSeek Harness] -->|进程内宿主服务| HOST[Host 插件]
    HOST <-->|局域网或 Tailscale · HTTP/JSON + SSE| APP[Android App]
```

Host 插件使用 Node.js 内置模块和随包提供的 QR 编码器，无第三方运行时 npm 依赖。远程连接由系统 Tailscale 客户端提供，插件不启动 VPN 或公网隧道进程。

协议 v1 覆盖配对、设备、项目与会话、消息、模型和审批。详细字段、事件及错误码见[协议文档](docs/protocol.md)，模块划分见[系统架构](docs/architecture.md)和 [App 架构](docs/app-architecture.md)。

## 开发与验证

```bash
# Host 插件测试
node plugin/test/run-all.mjs

# App 依赖与检查
npm --prefix app ci
npm --prefix app run typecheck
npm --prefix app run lint
npm --prefix app test
```

原生语音依赖由 `npm --prefix app run voice:prepare` 下载并校验。APK 构建流程、Windows 环境问题及签名说明见 [Android 构建说明](docs/build-android.md)。

[验证记录索引](docs/verification/README.md)按日期记录检查对象和结果。界面示例用于说明操作；不同版本的历史报告不作为前前全部功能已通过验收的结论。

```text
dsh-remote/
├── plugin/       Host 插件、桌面设置页、装装脚本和测试
├── app/          Android App、协议客户端及本地语音模块
├── docs/         架构、协议、构建、示例图片和验证记录
├── tools/        构建、资源处理及独立协议验证工具
└── dist/         构建中间产物（只留插件 tgz）；打好的 APK 不放这里
    ├── DSH-APK   指向 D:\AI项目\DSH-APK 的 0 字节目录联接，手机下载走这条路径
    └── DSH-分享  指向 D:\AI项目\DSH-分享 的 0 字节联接：给别人的整套装装包
                  （APK + 插件 tgz + 装装说明 + 校验值，不含任何本机数据）
```

## 访问控制与限制

插件默认监听 `0.0.0.0:8790`。配对码有效期为十分钟，成功配对后轮换，连续失败会锁定；设备 token 在 Host 侧仅保存 SHA-256 摘要，可逐台撤销。配对页面仅允许本机访问。

局域网 HTTP 适用于可信网络；Tailscale 走系统层加密；公网入口（Cloudflare 隧道或自行配置的反向代理）提供 HTTPS 传输，插件本身仍只看设备 token 与配对码。不要把 8790 端口**不加认证**地直接映射到公网。插件在 DSH 进程内运行，装装来源应可信。

各条路线的实测速度、需要装什么、要不要申请，以及每条路线的入侵风险与加固方式，见[远程访问 · 路线、速度与风险](docs/remote-access.md#装全风险与加固)。

手机端尚未提供会话搜索、推送通知、完整文件编辑与 Git 操作。自动化配置和插件管理仍在桌面端完成。

## 文档

| 文档 | 内容 |
|---|---|
| [界面示例](docs/screenshots.md) | 四个主要页面及操作说明 |
| [远程访问](docs/remote-access.md) | 全部连接路线的速度对照、装全风险与加固、Tailscale 配置与排查 |
| [npm 发布](docs/publishing-npm.md) | 发布、认证和 DSH 插件页更新 |
| [系统架构](docs/architecture.md) | Host 桥接、网络服务与访问控制 |
| [App 架构](docs/app-architecture.md) | 客户端模块与状态管理 |
| [协议 v1](docs/protocol.md) | HTTP 接口、SSE 事件与抓包记录 |
| [Android 构建](docs/build-android.md) | 环境、构建命令与本机问题记录 |
| [验证记录](docs/verification/README.md) | 各版本的检查范围与证据 |

## 许可证

[MIT](LICENSE) © 2026 shanchuann；本地修改与维护 © 2026 qiufengxixu（秋风夕许）。DSH Remote 是社区项目，非 DeepSeek 官方产品。DeepSeek 图标与文字标识来自仓库内的品牌资源。
