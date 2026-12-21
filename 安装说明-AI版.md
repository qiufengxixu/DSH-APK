# DSH Remote 安装说明 · AI 版

> **这是给 AI 助手看的执行清单**（命令、校验、验收、排障、回滚）。普通用户请直接看 [安装说明](安装说明.md)。
>
> 适用对象：App（`dsh-remote-<版本>.apk`，Android 8.0+，arm64-v8a）与 Host 插件（`dsh-remote-harness-<版本>.tgz`）。实际版本号以 Releases 最新一版和 `dsh-remote/plugin/package.json` 为准。

## 1. 执行约定

- 动用户电脑前先说明要做什么；**重启 DSH、改防火墙、安装软件**这几步先征得同意。
- 不要索取、记录或打印用户的密码、模型 API Key、设备令牌；配对码/二维码只提示用户自己查看。
- 一次只做一步，做完核对结果再下一步；改配置前先备份（`install.mjs` 会自动把 `cordis.patch.yml` 备份为 `.bak`）。
- 下面命令默认在解压后的项目根目录执行；`dsh-remote/` 指仓库里的同名目录。
- 安装方式二选一，**不要同时保留** npm 安装（DSH 插件页）和脚本安装（`install.mjs`）的同名条目。

## 2. 环境前置

- 电脑上的 DSH 已安装、能正常对话（模型与 Key 由用户自己配置）。
- 电脑有 Node.js（`node -v` 可用，运行插件脚本用）。
- 默认 DSH 数据目录：`%USERPROFILE%\.dsh`（Windows）或 `~/.dsh`（macOS/Linux），也可用环境变量 `DSH_HOME` 指定；默认 profile 为 `desktop`，默认端口 `8790`。
- 手机 Android 8.0+；手机和电脑在同一 Wi-Fi，或已装好 Tailscale 并登录同一 tailnet。

## 3. 下载、校验与解压（Releases 附件）

从仓库 Releases 最新一版下载三项：`dsh-remote-<版本>.apk`、`dsh-remote-harness-<版本>.tgz`、`SHA256SUMS.txt`（以页面上的实际文件名为准）。

```powershell
# Windows：核对 SHA-256（应与 SHA256SUMS.txt 中两行一致）
certutil -hashfile dsh-remote-<版本>.apk SHA256
certutil -hashfile dsh-remote-harness-<版本>.tgz SHA256
```

```bash
# macOS / Linux
shasum -a 256 -c SHA256SUMS.txt   # 文件与 SHA256SUMS.txt 放同一目录
```

解压插件包（tgz 内顶层是 `package/`，解压后得到 `dsh-remote-plugin/` 目录，即下文 `plugin/`）：

```bash
mkdir -p dsh-remote-plugin
tar -xzf dsh-remote-harness-<版本>.tgz -C dsh-remote-plugin --strip-components=1
```

## 4. 安装插件

> 插件 0.3.50 起默认开启自动更新：运行期间每 6 小时检查 GitHub Releases，发现新版自动下载、按 SHA256SUMS.txt 校验并写回当前插件目录（重启 DSH 生效）。`config.autoUpdate: false` 可关闭；`/v1/health` 与 `/v1/host` 的 `update` 字段可查看状态。

**方式 A（普通用户推荐）：** DSH 桌面端 →「插件 → 添加插件 → 安装第三方插件」→ 输入 `dsh-remote-harness`（npm 官方源）或用下载的 `.tgz` 完整路径 → 安装后**重启 DSH**。Electron 管理的 `desktop` profile 用这个入口。

**方式 B（脚本安装，用于源码/离线包）：**

```bash
node plugin/scripts/install.mjs --dry-run          # 预演，只打印计划，不写入
node plugin/scripts/install.mjs --yes              # 应用：复制到 <DSH_HOME>/plugins/dsh-remote 并给 profile 插入一条配置
# 可选参数：--home <dir>  --profile <name>（默认 desktop）  --port <n>（默认 8790）
```

装完提示用户**重启 DSH** 生效。注意目标 profile 里不要再有同名的 npm 插件条目。

## 5. 重载验证

重启 DSH 后逐项确认：

```bash
curl http://127.0.0.1:8790/v1/health        # 期望 "ok": true、pluginVersion 与所装插件版本一致
node plugin/scripts/pair-cli.mjs --json      # 读取 <DSH_HOME>/plugins/dsh-remote/pairing.json
```

- `pair-cli` 报找不到 `pairing.json`：插件还没成功启动过（检查 DSH 是否重启、端口是否被占）。
- 本机配对页：`http://127.0.0.1:8790/pair`（仅本机可访问）。
- 只向用户展示配对码/二维码；不要把完整 token 贴出来。

## 6. 防火墙（TCP 8790）

手机要连电脑的插件监听端口，所以入站放行 TCP 8790；**只放行可信网段**，不要对公网开放此端口。Windows 管理员 PowerShell 示例（网段按实际 Wi-Fi 修改）：

```powershell
New-NetFirewallRule -DisplayName "DSH Remote 8790 (LAN)" -Direction Inbound -Protocol TCP -LocalPort 8790 -RemoteAddress 192.168.1.0/24 -Action Allow
```

macOS/Linux 同理放行同一网段的 TCP 8790；Tailscale 线路需允许 tailnet 内访问 8790。不要绑定 `127.0.0.1`（否则手机不可达）。

## 7. 配对（人工步骤，AI 不要代点「允许」）

1. 用户打开电脑 DSH「设置 → 远程控制」或 `http://127.0.0.1:8790/pair`，看到二维码与 6 位配对码（默认 10 分钟有效）。
2. 手机 App 扫码，或手动填 `http://<电脑地址>:8790` + 6 位配对码（Host 地址只填到端口，不带 `/pair` 或 `/v1/health`）。
3. 手机显示 6 位核对码，**由用户本人在电脑端弹窗/设置页点「允许」**。
4. 配对成功后配对码自动轮换；每台设备有独立令牌，电脑端只保存 SHA-256 摘要，可单独撤销。

## 8. 线路 A / B / C

- **A · 局域网直连（同 Wi-Fi 优先）**：地址 `http://<电脑局域网 IP>:8790`。
  失败处理：确认手机与电脑同一个 Wi-Fi（不是访客网络/AP 隔离）；核对防火墙网段规则；电脑 IP 变了就重新看图/重新配对。
- **B · 樱花 frp 公网入口（不同网络优先）**：frpc 用 TCP 隧道指向 `127.0.0.1:8790`，开启自动 HTTPS；在插件配置里用 `tunnel: static` + `publicUrl: <你的公网地址>`（插件只把地址写进二维码，不启动进程）。`tunnel: cloudflare` 也可用，但地址每次重启会变。不要直接用路由器把 8790 端口映射到公网。
- **C · Tailscale（备选）**：电脑和手机装 Tailscale 并登录同一 tailnet；插件自动识别 `100.64.0.0/10` 地址；手机用 `http://<电脑 Tailscale IPv4>:8790`（`tailscale ip -4` 查看）。若浏览器能开而 App 超时，检查 App 里保存的地址与 Tailscale 分流。

App 默认按「局域网 → 公网 → Tailscale」顺序尝试；只配一条也能用。公网/隧道失败时，先看手机浏览器能否打开 `http://<地址>:8790/v1/health`。

## 9. 验收清单

- [ ] `GET /v1/health` 返回 `ok:true`、`pluginVersion` 与所装插件版本一致
- [ ] 插件出现在 DSH 插件列表/设置页，重启后仍生效
- [ ] 手机扫码或配对码连接成功，电脑端确认过
- [ ] 手机能看到项目和会话，打开对话有历史消息
- [ ] 手机发一条消息能收到流式回复
- [ ] 防火墙只允许可信网段访问 8790（或仅通过 Tailscale/隧道访问）
- [ ] App 与插件是同一个 Releases 里的最新版

## 10. 排障

| 现象 | 排查 |
|---|---|
| 插件没生效 | 是否重启了 DSH；profile 里是否有重复的 dsh-remote 条目；`install.mjs --dry-run` 的计划是否正确 |
| 本机 `/v1/health` 打不开 | 插件没启动或端口被占：Windows `netstat -ano \| findstr 8790`，macOS/Linux `lsof -i :8790`；换端口用 `--port` |
| 配对码错误/过期 | 配对码 10 分钟过期，配对成功即轮换；重新看电脑页面；连续输错会短暂锁定 |
| 扫码后连不上 | 二维码里的地址手机是否可达（不要在手机用 `127.0.0.1`）；同一 Wi-Fi；防火墙规则；必要时重新配对 |
| 离开家就离线 | 需要公网入口（樱花 frp）或 Tailscale，见第 8 节 |
| App 提示版本/能力缺失 | 核对 App 与插件是否为 Releases 最新一版；旧插件不会显示新功能 |
| 语音不可用 | 手机 App 内「设置 → 本地语音输入」下载约 241 MB 模型 |

## 11. 卸载 / 回滚

```bash
node plugin/scripts/uninstall.mjs --dry-run     # 预演
node plugin/scripts/uninstall.mjs --yes         # 移除脚本安装与 profile 条目
node plugin/scripts/uninstall.mjs --yes --keep-files   # 只移除 profile 条目，保留设备/配对数据
```

如果是用 DSH 插件页装的，就在插件页卸载后重启 DSH。防火墙规则可删除：

```powershell
Remove-NetFirewallRule -DisplayName "DSH Remote 8790 (LAN)"
```

没有本地旧版本备份时，回滚只能从源码重新构建（见 [Android 构建说明](dsh-remote/docs/build-android.md)），或者把问题修在下一版。
