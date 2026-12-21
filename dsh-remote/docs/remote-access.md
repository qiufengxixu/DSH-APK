# 远程访问：路线、速度与风险

按「手机和电脑在不在同一个局域网」分两张表，各自按速度从快到慢排。速度是 2026-11-30 在
本机实测或按服务商限速换算（家宽上行约 13 Mbps、手机 4G/5G）；硬件和运营商不同会差很多。

## 同一局域网（手机连的就是家里那个路由器）

三种方式都**不需要公网、不需要申请任何东西**。

| 路线 | 速度 | 延迟 | 需要什么 | 现状 |
|---|---|---|---|---|
| USB 数据线（`adb reverse tcp:8790 tcp:8790`） | 20–40 MB/s | < 1 ms | 数据线 + adb，手机开 USB 调试 | 未验证 |
| 局域网直连 `http://192.168.10.x:8790` | 20–60 MB/s（看 Wi-Fi） | 1–5 ms | 无需软件；**防火墙要放行 8790** | 默认不通，见下 |
| Tailscale 同网直连 `http://100.x:8790` | 20–50 MB/s | 1–5 ms | Tailscale（电脑 + 手机） | 在家默认走这条 |

局域网直连默认不通的原因：Windows 把物理网卡识别成「公用网络」时会拒绝一切入站，而插件监听
的 `DeepSeek Harness.exe` 没有对应的入站放行规则（`Get-NetFirewallRule` 查不到 8790 的规则）。
放行命令（管理员 PowerShell，按实际网段改）：

```powershell
New-NetFirewallRule -DisplayName "DSH Remote 8790" -Direction Inbound -Protocol TCP -LocalPort 8790 -RemoteAddress 192.168.10.0/24 -Action Allow -Profile Any
```

一定要带 `-RemoteAddress` 限成家里网段：不带的话，笔记本带到咖啡厅或酒店 Wi-Fi 时会对整个网络开放。

## 不同网络（移动数据、别人家 Wi-Fi、公司网）

| 路线 | 速度 | 延迟 | 需要什么软件 | 要公网吗 | 要申请吗 |
|---|---|---|---|---|---|
| Tailscale 打洞直连 | 1–10 MB/s | 30–80 ms | Tailscale + 路由器开 UPnP（或 UDP 41641 端口映射） | 不要 | 不用，改路由器设置 |
| Cloudflare 隧道 | **~1.3 MB/s（实测）** | ~100 ms | cloudflared（插件自动下载） | 不要 | 快速隧道免注册 |
| 樱花 frp | **≤1.25 MB/s**（免费档 10 Mibps、5 GiB/月） | **10–25 ms** | SakuraFrp 启动器；插件侧 `tunnel: static` + `publicUrl` | 不要 | 注册 + 实名￥1 + 免费 `nyat.app` 子域 |
| Tailscale 中继（DERP） | **~0.03 MB/s** | 400 ms + 抖动 | Tailscale 两端 | 不要 | 已有账号 |

已排除的两条（不再列进表里）：

- **Radmin VPN**：只有 Windows 端，Android 没有官方 App，不可用（2026-11-30 实测）。
- **公网 IP + 端口转发**：把 8790 直接开到公网，风险最高，不要启用。

在外面想快，顺序是：先开路由器 UPnP 试打洞（免费、不限流量）；打不通再考虑樱花 frp（延迟最低、
地址固定，但 5 GiB/月）或 Cloudflare 隧道（吞吐更高、不限流量，但每次重启换地址）。

## 公网入口（插件 0.2.0 起）

在 profile 的 `cordis.patch.yml` 里给插件加两项即可，**不需要 Tailscale**：

```yaml
- id: dsh-remote
  config:
    port: 8790
    tunnel: cloudflare        # 免注册；自动跑 cloudflared quick tunnel
    # publicUrl: https://dsh.example.com   # tunnel: static 时填你自己的公网地址
```

- `tunnel: cloudflare`：首次启动时插件把约 50 MB 的 `cloudflared` 下到数据目录 `bin/`（可用环境变量 `DSH_REMOTE_CLOUDFLARED` 指向已有二进制，或 `cloudflaredAutoDownload: false` 关掉自动下载）。隧道起来后二维码自动换成 `https://<随机名>.trycloudflare.com`，配对页与 `GET /v1/health` 的 `publicUrl` 同步更新。
- `tunnel: static`：你自己已有公网地址（frp、SakuraFrp、nginx、Cloudflare 命名隧道都行），把 base URL 填进 `publicUrl`，插件只负责写进二维码，不启动任何进程。
- 掉线自愈：插件每 45 秒轮询 cloudflared 自己的 `/ready`，连续两次失败就重启隧道并换新地址——进程活着但连接全断（Cloudflare 会回收临时域名，手机看到 1016）也能救回来。
- 安全：公网入口只转发同一个监听口，设备 token / 配对码 / 审批照旧生效；配对页仍然只允许本机访问。不要关掉 `pairingRequired`。

**注意**：cloudflare 快速隧道的域名每次重启都会变，这是它免费且免注册的代价；要固定地址就用 `static` 或 Tailscale。

## Tailscale

## 首次连接

1. 电脑和手机都安装 [Tailscale](https://tailscale.com/download)，加入同一 tailnet，确认两端处于 Connected。tailnet 的访问策略需允许手机访问电脑的 TCP 8790。
2. 保持电脑上的 DSH 运行，安装本项目新版 Host 插件。默认监听 `0.0.0.0:8790`，同时接受局域网和 Tailscale 网卡请求。
3. 打开 **DSH → 设置 → 远程控制**，或在电脑访问 <http://127.0.0.1:8790/pair>。
4. 页面显示电脑的 Tailscale 地址。二维码优先使用 Tailscale 地址，并携带可识别的物理局域网备用地址；手机先尝试主地址，主地址连接失败后再尝试备用地址。
5. 手机保持 Tailscale 已连接，打开 DSH Remote 扫码。也可手动填写 `http://<电脑的 Tailscale IPv4>:8790` 和页面上的当前六位配对码。Host 地址只填到端口，不加 `/pair` 或 `/v1/health`。
6. 关闭手机 Wi-Fi，使用移动数据打开会话、发送消息，并确认流式回复与重连。

Windows 可用 `tailscale ip -4` 查看电脑地址；若命令不在 PATH，在 Tailscale 界面查看。不要填写手机自身的 Tailscale 地址。

<img src="screenshots/connect.png" width="280" alt="Android 连接页：填写电脑 Host 地址和六位配对码，或扫描二维码" />

图中“公网连接”为旧版界面文案。当前跨网络连接使用 Tailscale；更多页面见[界面示例](screenshots.md)。

插件从系统网卡读取地址，识别具有 `100.64.0.0/10` 地址、名称含 Tailscale 的网卡，以及符合该地址范围的 macOS `utunN` 网卡。其他 VPN 若共用此地址范围及网卡名称，需要核对实际归属。未检测到地址时，可在 App 手动填写电脑 Tailscale IPv4。插件不调用外部 CLI，也不预设某台电脑的 IP。

未安装 Tailscale 时仍可在同一 Wi-Fi 下用局域网地址连接。插件发现网卡不等同于证明手机到 Host 的端口可达。

## Host 配置

Tailscale 无需专门的插件配置，保留默认监听即可：

```yaml
- id: dsh-remote
  config:
    port: 8790
    host: "0.0.0.0"
```

不要绑定 `127.0.0.1`，否则手机无法访问。电脑防火墙应允许来自所需 Tailscale 设备的 TCP 8790 入站。无需路由器端口转发、公开域名或 Tailscale Funnel。

Tailscale 在系统层加密网络流量，插件仍使用 HTTP + JSON + SSE，配对码、独立设备 token 和 DSH 工具审批保持有效。

## 从旧公网隧道迁移

1. 从启用插件的 profile `cordis.patch.yml` 中删除 `cloudflare` 配置块和 `publicUrl`。
2. 安装 Host 插件 0.1.16 或后续版本。先确认 npm 官方源提供所需版本，再在“DSH → 插件 → 添加插件 → 安装第三方插件”中输入包名和版本。若尚未发布，可在仓库根目录运行 `npm pack ./plugin --pack-destination ./dist`，改用生成的 `.tgz` 绝对路径安装。Electron 管理的 `desktop` profile 应通过桌面插件页修改。支持热加载时安装后生效，否则按界面提示重启。残留旧配置不会再启动隧道或写入二维码。
3. 如果此前通过外部脚本或 Windows 服务启动过 cloudflared，需要停用对应脚本或服务；新版插件不会管理这些外部进程。
4. 手机打开 **设置 → 重新配对**，用电脑 Tailscale 地址和新配对码连接。App 已保存的旧公网地址不会自动改写。
5. 检查 `/v1/health` 中 `tailscaleUrl` 是否是电脑的地址；新版响应不再发布 `publicUrl` 或 `tunnel` 字段。

只修改仓库源码不会更新已经安装的插件或 APK。需按 README 的安装方式更新插件；手机连接能力兼容现有协议 v1，连接页提示变化需要新 App 构建。

离线安装不参与 DSH 的 npm 版本检测。发布后切换为 npm 包名安装，后续即可通过插件页更新，详见 [npm 发布与迁移](publishing-npm.md)。

## 连接超时排查

先在手机浏览器打开：

```text
http://<电脑的 Tailscale IPv4>:8790/v1/health
```

| 现象 | 检查方法 |
|---|---|
| 浏览器返回 `"ok": true`，App 超时 | 核对 App 使用相同的 IP、`http://` 和端口；通过重新配对替换旧地址，并检查 Tailscale 应用分流是否允许 DSH Remote 走 VPN。必要时关闭 App 后重新打开。 |
| 浏览器也超时 | 检查 DSH 是否运行、电脑是否休眠、Host 是否监听 8790，以及系统防火墙、Tailscale 入站开关和 tailnet 访问策略。设备在线不代表应用端口可达。 |
| 配对码错误或过期 | 在电脑页面读取当前配对码。配对成功后，原配对码失效。 |
| 不确定是否需要 DNS | 直接使用 Tailscale IP 时无需启用 DNS；使用 MagicDNS 设备名时才需要域名解析。 |
| 切换网络后断线 | 确认手机 Tailscale 保持连接后重试，App 会尝试恢复已保存地址的连接。 |

官方说明：[设备连接](https://tailscale.com/docs/how-to/connect-to-devices)、[Android App 分流](https://tailscale.com/docs/features/client/android-app-split-tunneling)。

## 安全风险与加固

每条路线的攻击面不一样，按风险从高到低。风险最高的一条已经排除：**公网 IP + 端口转发**——8790 对全网开放、明文可被嗅探，token 一旦被抓走，白名单里的目录就整个能被下载，不要再启用。

| 路线 | 主要风险 | 加固 |
|---|---|---|
| Cloudflare 隧道 | TLS 在 Cloudflare 边缘终止，**明文对 Cloudflare 可见**（含设备 token、聊天内容）；URL 被谁拿到谁就能连（仍需 token） | URL 不外传；有固定域名时在隧道前加 Cloudflare Access |
| 樱花 frp | TLS 在你自己机器上的 frpc 终止（中继只见密文，这点比 Cloudflare 好）；但 `nyat.app` 的证书和 DNS 都在服务商手里，理论上可被主动 MITM；实名把身份和流量绑在一起 | 别把敏感目录加进下载白名单；不用时停掉隧道 |
| 局域网直连 | 同一 Wi-Fi 下任何设备都能访问 8790；明文 HTTP，同网 ARP 欺骗可嗅到 token | 防火墙规则用 `-RemoteAddress` 限网段；只在可信 Wi-Fi 用 |
| Tailscale（同网 / 打洞 / 中继） | 传输本身是 WireGuard 端到端加密，中继只转密文；真正的边界是 **Tailscale 账号**——谁进你的 tailnet 谁就能访问 8790（tailnet 内默认互通） | 账号开两步验证；不要 share 设备；定期清理设备和 auth key |
| USB + adb reverse | 数据不出本机；但开着 USB 调试期间，任何能调用 adb 的程序都能完全控制手机 | 用完关掉 USB 调试 |

跨路线的共性风险，比传输层更值得管：

1. **`allowReadPaths: ['D:\']`**：手机可以下载 D 盘任意文件。token 一旦泄露（手机丢失、被装木马、隧道 URL 外泄），等于整个 D 盘被读走。建议缩小到会话工作目录和 `D:\AI项目\DSH-APK` 这类明确目录。
2. **设备 token 不只是读权限**：拿到 token 就能下发指令、触发工具、批准审批，等于能操作你的 DSH。
3. **6 位配对码**：10 分钟有效，输错 5 次锁 5 分钟。公网暴露时这是主要门槛之一，别在有人旁观的场合把二维码/配对码拍照发出去。
4. **不要关 `pairingRequired`**：关掉之后任何能连上 8790 的客户端都能直接拿到 token。
5. 已经做对的两处：电脑端只存 token 的 SHA-256（比较用常量时间），手机端用 Android Keystore（`expo-secure-store`）保存 token，AsyncStorage 里只有非机密的连接元数据。

## 访问管理

仅将可信设备加入 tailnet，按需限制 TCP 8790 访问，并在 DSH Remote 设置中撤销不用的设备。局域网 HTTP 仅用于可信网络，不要把 8790 暴露到公网。电脑仍需保持 DSH 运行，Tailscale 不替代应用的工具审批或设备认证。
