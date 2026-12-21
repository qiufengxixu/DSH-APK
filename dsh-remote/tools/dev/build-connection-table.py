"""Build the DSH Remote connection-method comparison workbook.

Output: D:\\AI项目\\DSH-APK\\DSH Remote 连接方式对比.xlsx
Sheets: 连接方式对比 / 怎么选 / 实测记录
"""
import re
from pathlib import Path

from openpyxl import Workbook
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
from openpyxl.utils import get_column_letter

OUT = Path(r"D:\AI项目\DSH-APK\DSH Remote 连接方式对比.xlsx")

HEADER_FILL = PatternFill("solid", fgColor="1F3864")
HEADER_FONT = Font(bold=True, color="FFFFFF", size=11)
TITLE_FONT = Font(bold=True, size=14, color="1F3864")
HINT_FONT = Font(size=10, color="595959")
BODY_FONT = Font(size=10)
THIN = Side(style="thin", color="BFBFBF")
BORDER = Border(left=THIN, right=THIN, top=THIN, bottom=THIN)
WRAP_TOP = Alignment(wrap_text=True, vertical="top")
CENTER = Alignment(horizontal="center", vertical="center", wrap_text=True)

OK_FILL = PatternFill("solid", fgColor="C6EFCE")
WARN_FILL = PatternFill("solid", fgColor="FFEB9C")
BAD_FILL = PatternFill("solid", fgColor="FFC7CE")
MUTED_FILL = PatternFill("solid", fgColor="EDEDED")
# Zebra stripe for the wide comparison sheet: white + a barely-there grey keeps
# 14 columns readable without fighting the status colours.
ZEBRA_FILL = PatternFill("solid", fgColor="F7F9FC")
INFO_FILL = PatternFill("solid", fgColor="DDEBF7")

COLUMNS = [
    ("场景", 10),
    ("连接方式", 24),
    ("电脑端需要什么", 34),
    ("手机端需要什么", 18),
    ("需要公网 IP", 12),
    ("需要注册/申请", 14),
    ("需要动路由器", 20),
    ("实测速度", 18),
    ("实测延迟", 15),
    ("风险等级", 8),
    ("具体风险是什么", 30),
    ("状态", 18),
    ("备注", 24),
]

ROWS = [
    # 第一个字段只是内部 key（风险/备注/速度表按它索引），不再出现在表格里
    (
        "L2", "同一局域网", "局域网直连",
        "DSH + 本插件", "装 App", "不需要", "不需要",
        "不用改路由器，但要放行防火墙 TCP 8790",
        "111.6 MB/s（实测，5GHz Wi-Fi）", "1–5 ms（实测）", "中低", "实测可用",
        "服务端 197–245 MB/s；瓶颈只剩 Wi-Fi 这一段。",
    ),
    (
        "L3", "同一局域网", "Tailscale 同网直连",
        "装 Tailscale 并登录", "装 Tailscale 并登录", "不需要",
        "Tailscale 账号（免费）", "不需要",
        "≈ 局域网速度（未单独测）", "1–5 ms（实测）", "低", "实测可用",
        "在家默认走这条：自动识别同网段直连，不用动防火墙。",
    ),
    (
        "W1", "不同网络", "Tailscale 打洞直连",
        "Tailscale + 路由器端口映射", "装 Tailscale 并登录",
        "不需要（但要能被外部打到）", "Tailscale 账号（免费）",
        "要，几层 NAT 就做几层",
        "1–10 MB/s（预计）", "30–80 ms（预计）", "低", "暂无条件",
        "缺三样：外层路由器密码、小米上的 UDP 41641 映射、外层放行。",
    ),
    (
        "W2", "不同网络", "Cloudflare 隧道（自有域名）",
        "装 cloudflared + 一个托管在 Cloudflare 的域名", "装 App",
        "不需要（电脑主动外连）", "要自有域名", "不需要",
        "0.25–1.3 MB/s（实测）", "100–700 ms（实测）", "中", "暂无条件",
        "临时地址每次重启都变、要重新配对，不算稳定；等域名批下来才能用。",
    ),
    (
        "W3", "不同网络", "樱花 frp",
        "SakuraFrp 启动器 + 一条 TCP 隧道", "装 App", "不需要",
        "注册 + 实名（￥1）", "不需要",
        "1.2 MB/s（实测）", "10–25 ms（预计）", "中", "实测可用",
        "地址固定，免费档 5 GiB/月，签到能领流量。",
    ),
    (
        "W4", "不同网络", "Tailscale 中继（DERP）",
        "装 Tailscale 并登录", "装 Tailscale 并登录", "不需要",
        "Tailscale 账号（免费）", "不需要",
        "0.03 MB/s（实测）", "412–2802 ms（实测）", "低", "实测可用",
        "最慢但最省事，只够发文字。",
    ),
    (
        "X1", "不同网络", "公网 IP + 端口转发",
        "无额外软件", "装 App", "要", "可能要找运营商", "要",
        "等于家宽上行", "30–60 ms（预计）", "高", "已排除",
        "8790 直接开到公网，全网可扫，不建议。",
    ),
    (
        "X3", "同一局域网", "USB 数据线（adb）",
        "adb + 一根数据线", "开 USB 调试", "不需要", "不需要", "不需要",
        "20–40 MB/s（预计）", "< 1 ms（预计）", "低", "已排除",
        "要插线，还要开 USB 调试，实际用不上。",
    ),
]

RECORDS = [
    ("2026-11-30 12:41", "国内基线", "ping 阿里云", "9 ms"),
    ("2026-11-30 12:41", "Tailscale 中继 RTT", "tailscale ping 手机 ×15", "412–449 ms 常态，峰值 2.8 s，1 次超时"),
    ("2026-11-30 12:41", "本机 → 东京 DERP", "TCP 443 三次握手", "333 ms，峰值 1332 ms，1/3 连不上"),
    ("2026-11-30 12:41", "本机 → 香港 DERP", "TCP 443 三次握手", "378 ms，峰值 1356 ms"),
    ("2026-11-30 12:47", "Cloudflare 隧道吞吐", "取 8 MB 区间计时", "6.04 s = 1.32 MB/s"),
    ("2026-12-01 00:22", "排队消息插入", "会话事件日志（seq 7511/7513/7518）", "排队 → 提前 → 7 分钟后真正插入"),
    ("2026-12-01 13:15", "手机连接路径", "tailscale status", "direct 192.168.10.109（在家走局域网直连）"),
    ("2026-12-01 13:16", "UPnP 状态", "netcheck + SSDP 探测", "PortMapping 为空，SSDP 无响应 → UPnP 关闭"),
    ("2026-12-01 13:16", "NAT 层数", "tracert 前 5 跳", "192.168.10.1 → 192.168.1.1 → 30.75.192.1（双重 NAT）"),
    ("2026-12-01 13:42", "外层路由器", "访问 http://192.168.1.1", "TL-WR885N，管理密码未知，无法配置"),
    ("2026-12-01 14:36", "局域网直连（L2）", "加限网段入站规则后手机打开 /v1/health", "通（返回 ok:true）；不加规则时手机超时"),
    ("2026-12-01 14:40", "Cloudflare 快速隧道（W2）", "cloudflared tunnel --url 127.0.0.1:8790", "失败 429 Tunnelstore request failed（建得太勤，被限流）"),
    ("2026-12-01 14:50", "App 冷启动换线", "关掉手机 Tailscale 后点重试", "不换线，一直显示离线 → 0.3.59 改成记住所有地址并逐个试"),
    ("2026-12-01 15:58", "局域网直连（L2）", "App 内下载 75 MB 的 APK", "5.8 MB/s ≈ 46 Mbps（2.4GHz Wi-Fi 量级）"),
    ("2026-12-01 15:58", "Cloudflare 快速隧道（W2）", "重新建隧道 + curl /v1/health", "200，1.42 s（上午的 429 已解除）"),
    ("2026-12-01 16:25", "Cloudflare 隧道 App 侧（W2）", "手机流量下配对（码 000000）", "请求超时；主机日志里没有任何 POST /v1/pair —— 请求没离开手机"),
    ("2026-12-01 16:25", "同一 URL 用手机浏览器", "流量下打开 /v1/health", "200，能打开（当时判成「系统 DNS 被污染」，18:16 重测推翻了这个结论）"),
    ("2026-12-01 16:26", "同一 URL 用手机 + Wi-Fi", "配对", "能连上 → 家里路由器 DNS 干净"),
    ("2026-12-01 16:48", "樱花 frp（W3）", "TCP 隧道 + 自动 HTTPS + dev.u00000.nyat.app:29191", "电脑 curl 200，0.19 s；证书 CN=*.u00000.nyat.app"),
    ("2026-12-01 16:52", "樱花 frp（W3）", "手机流量下配对", "成功连上（首条真正可用的出门线路）"),
    ("2026-12-01 17:19", "樱花 frp（W3）", "手机流量下下载 75 MB APK", "1.2 MB/s —— 正好贴着免费档 10 Mibps（≈1.25 MB/s）的上限"),
    ("2026-12-01 17:19", "回家自动切回局域网", "开着樱花下载时打开 Wi-Fi", "没有自动切换，要重开 App → 0.3.65 加了每 15 秒的择优轮询"),
    ("2026-12-01 18:16", "Cloudflare 隧道（W2）重测", "手机流量下打开 /v1/health 和一个不存在的路径", "都通；404 落在主机日志 → 线路本身没问题，「DNS 污染」判断作废"),
    ("2026-12-01 18:20", "Cloudflare 隧道吞吐（W2）", "8 MB Range 下载，樱花作对照", "Cloudflare 0.25 / 0.76 MB/s（两次），樱花 1.38 MB/s"),
    ("2026-12-01 18:22", "Cloudflare 隧道 SSE（W2）", "本机回环 vs 隧道各开一条 /v1/events", "回环 6 ms 收到 16 KB 首包；隧道 18–20 秒零字节（响应头 1.4 s 就到）"),
    ("2026-12-01 19:01", "Cloudflare 隧道缓冲规则（W2）", "实验室服务 4 种写法各跑 13 秒", "小块流 0 字节；4 KB 填充 0 字节；256 KB 填充只出去第一块；每块 256 KB 才正常 → 按 256 KiB 整块转发"),
    ("2026-12-01 19:20", "App 0.3.67 轮询兜底", "收不到实时帧时改走 /history", "对话能打开、每 1.8 秒同步（约 2 秒粒度）；局域网/樱花不受影响"),
    ("2026-12-01 21:35", "插件 file 端点吞吐（本机回环）", "127.0.0.1 取 64 MB 区间", "0.32 s = 197 MB/s → 服务端不是瓶颈"),
    ("2026-12-01 21:35", "同一端点走局域网 IP", "192.168.10.40 取 64 MB 区间", "0.26 s = 245 MB/s"),
    ("2026-12-01 21:36", "电脑网卡", "Get-NetAdapter 查协商速率", "Realtek 2.5GbE 协商 1 Gbps → 理论上限约 110 MB/s；慢的是路由器→手机那段 Wi-Fi"),
    ("2026-12-01 22:00", "App 下载 6.23 GB 电影（5GHz Wi-Fi）", "会话文件卡 → 保存（App 0.3.73）", "111.6 MB/s ≈ 893 Mbps；同文件手机浏览器 98.9 MB/s，说明瓶颈只剩 Wi-Fi 这一段"),
]

# Concrete risk text per route, in plain language: what can actually go wrong.
RISK_DETAIL = {
    "L2": "同一 Wi-Fi 下别人抓包能看到内容和 token",
    "L3": "tailnet 里的设备都能访问，注意 ACL",
    "W1": "打洞端口开到公网，但只有你的 tailnet 能用",
    "W3": "樱花服务器能读到内容（TLS 在它那儿解开）",
    "W2": "Cloudflare 能读到内容；网址公开，靠配对码挡人",
    "W4": "中继看不到内容，只是很慢",
    "X1": "全网都能扫到，内容可被偷看或篡改",
    "X3": "开 USB 调试等于给电脑开高权限通道",
}

# One line per route for the main table; the long version is on 「详细方案」.
SHORT_NOTE = {
    "L2": "只放行本网段 8790",
    "L3": "不用动防火墙",
    "W1": "缺路由器密码和外层放行",
    "W3": "地址固定，5 GiB/月",
    "W2": "地址会变，要域名才稳",
    "W4": "最慢，只够发文字",
    "X1": "不建议，8790 全公网可扫",
    "X3": "要插线",
}

# The long form: how to configure it, what bites, what the risk really is.
DETAIL = {
    "L2": "怎么配：手机和电脑连同一个路由器；Windows 防火墙加一条入站规则，放行远程地址 "
          "192.168.10.0/24 的 TCP 8790。\n"
          "坑：不开这条规则手机会一直超时；换了网段要跟着改规则。\n"
          "实测：手机 App 下载 6.23 GB 电影 111.6 MB/s（≈893 Mbps，5GHz Wi-Fi 频段）；"
          "同一文件用手机浏览器跑 98.9 MB/s，说明瓶颈只剩 Wi-Fi 这一段——"
          "插件自己的 file 端点在同机上实测 197–245 MB/s，电脑网卡千兆。\n"
          "历史：0.3.72 之前的下载要逐块过 JS 桥，同一条 Wi-Fi 只有 5.8 MB/s；现在整段交给原生下载器。\n"
          "风险：明文 HTTP，同一 Wi-Fi 下抓包就能看到对话内容和设备 token。",
    "L3": "怎么配：两端登录同一个 tailnet，Tailscale 自己识别同网段并直连，不用改路由器。\n"
          "坑：手机开着 Tailscale 却关了 Wi-Fi 会退回中继，速度掉到几十 KB/s。\n"
          "实测：在家默认走这条，等同局域网。\n"
          "风险：WireGuard 加密，不经第三方；但 tailnet 里已授权的设备都能访问 8790。",
    "W1": "怎么配：① 路由器给电脑开 UPnP，或手动做 UDP 41641 → 电脑 IP 的端口映射；"
          "② 外层路由器同样要放行（虚拟服务器或 DMZ → 小米的 WAN 地址）；③ 双层 NAT 就要两层都做。\n"
          "现在缺什么：外层 TP-LINK（TL-WR885N, 192.168.1.1）管理密码不知道、"
          "小米（192.168.10.1）上没做 41641 映射、外层也没放行 —— 三样都没有，所以是「暂无条件」。\n"
          "风险：打洞端口暴露在公网，但只有持有 tailnet 密钥的节点能用。",
    "W3": "怎么配：注册 + 实名认证（￥1）→ 申请免费 nyat.app 子域 → 建 TCP 隧道指向 "
          "127.0.0.1:8790 → 打开「自动 HTTPS」→ 得到 https://xxx.nyat.app:端口。\n"
          "坑：国内节点不允许明文 HTTP，必须开自动 HTTPS；地址要带端口。\n"
          "配额：免费档每月 5 GiB、10 Mibps，每天签到能领流量（App 设置页有一键入口）。\n"
          "风险：TLS 在樱花节点终止，服务商能看到明文；实名后账号与该隧道绑定。",
    "W2": "怎么配：装 cloudflared → 在你的 Cloudflare 账号里建一条命名隧道 → 绑一个自己的域名 → "
          "cloudflared tunnel run。地址固定，重启不用重配。\n"
          "现在这种「临时隧道」（cloudflared tunnel --url）能用来试，但不算稳定：\n"
          "  · 只要 cloudflared 进程重启（关机、断网重连、崩溃），网址就换一个新的；\n"
          "  · 网址一变，App 里存的地址就失效，必须重新配对一次（配对码 10 分钟有效）；\n"
          "  · 所以它只适合测试，长期用必须有自有域名。\n"
          "要公网 IP 吗：不要。电脑主动往外连，不监听公网端口，也不用端口映射。\n"
          "坑：这条隧道按 256 KiB 整块转发响应体，SSE 被卡住，所以 App 0.3.67 起降级成 "
          "/history 轮询（约 2 秒粒度）；下载实测 25 KB/s ~ 0.76 MB/s，不稳。\n"
          "风险：TLS 到 Cloudflare 边缘后解密，Cloudflare 能看到内容；网址在公网上谁都能访问，"
          "但进去要 6 位配对码。",
    "W4": "怎么配：不用配，手机连上 tailnet 即可。\n"
          "坑：两端打不了洞就走境外中继，实测 0.03 MB/s、延迟 412–2802 ms，长连接容易断。\n"
          "风险：DERP 只中转加密后的 WireGuard 包，中继看不到内容。",
    "X1": "为什么排除：8790 直接开到公网，全网扫描几分钟就能发现；明文 HTTP 可被中间人抓包或篡改；"
           "配对码能被反复尝试（5 次锁定只是延迟）。\n"
           "如果一定要用：至少加一层反向代理 + 强制 HTTPS + IP 白名单，别裸奔。",
    "X3": "为什么排除：要插数据线，只能电脑在旁边时用；开 USB 调试等于给电脑开一条高权限通道。"
           "局域网已经 5.8 MB/s，没必要。",
}

# One sortable number per route (MB/s). Estimates are marked in the speed cell.
SPEED_MBPS = {
    "X3": 20.0, "L2": 5.8, "L3": 5.8, "W1": 5.0, "X1": 5.0,
    "W3": 1.2, "W2": 0.5, "W4": 0.03,
}

# 0 = 实测可用, 1 = 暂无条件, 2 = 已排除
GROUP = {"L2": 0, "L3": 0, "W3": 0, "W4": 0, "W1": 1, "W2": 1, "X1": 2, "X3": 2}

EXCLUDED = {"X1", "X3"}


def ordered_rows():
    """可放心用 → 暂无条件 → 已排除，每组内部按速度从高到低。"""
    return sorted(ROWS, key=lambda row: (GROUP.get(row[0], 1), -SPEED_MBPS.get(row[0], 0.0)))


GUIDE = [
    ("在家里（手机连家里 Wi-Fi）", "局域网直连", "5.8 MB/s，不绕任何第三方", "什么都不用做（App 自动优先局域网）"),
    ("在外面，正常情况", "樱花 frp", "1.2 MB/s、地址固定、国内节点、延迟十几毫秒", "注册 + 实名￥1，装启动器，开自动 HTTPS + 绑子域；App 里配一次"),
    ("在外面，樱花那条断了", "Tailscale 中继", "零配置兜底，但只有几十 KB/s", "手机 Tailscale 保持开启即可"),
    ("在外面，能改路由器（单层 NAT）", "Tailscale 打洞直连", "免费、不限流量、比樱花快得多", "路由器给电脑开 UPnP 或 UDP 41641 端口映射"),
    ("想少花流量", "樱花 + 每天签到", "签到能领免费流量，App 设置页有一键入口", "设置 → 樱花 frp → 打开签到页"),
    ("想要不限流量、地址又固定", "Cloudflare 命名隧道（要自有域名）", "不限流量；但实时性约 2 秒、速度 0.25–1.3 MB/s", "先有域名（托管在 Cloudflare），再建命名隧道；临时隧道只能试，重启就换地址"),
]


def style_header(sheet, row: int, width_row: int) -> None:
    for index, (_, width) in enumerate(COLUMNS, start=1):
        cell = sheet.cell(row=row, column=index)
        cell.fill = HEADER_FILL
        cell.font = HEADER_FONT
        cell.alignment = CENTER
        cell.border = BORDER
        sheet.column_dimensions[get_column_letter(index)].width = width
    sheet.row_dimensions[row].height = 32


def status_fill(text: str):
    if text.startswith("实测可用") or text.startswith("已实测") or text.startswith("已打通"):
        return OK_FILL
    if text.startswith("暂无条件") or text.startswith("未实测") or text.startswith("浏览器"):
        return WARN_FILL
    if text.startswith("已排除") or text.startswith("不通") or text.startswith("流量下不可用"):
        return BAD_FILL
    return None


def risk_fill(text: str):
    return {"低": OK_FILL, "中低": PatternFill("solid", fgColor="FFF2CC"), "中": WARN_FILL, "高": BAD_FILL}.get(text)


def build_comparison(workbook: Workbook) -> None:
    sheet = workbook.active
    sheet.title = "连接方式对比"

    last_col = get_column_letter(len(COLUMNS))
    header_row = 1
    for index, (name, width) in enumerate(COLUMNS, start=1):
        cell = sheet.cell(row=header_row, column=index)
        cell.value = name
        cell.fill = HEADER_FILL
        cell.font = HEADER_FONT
        cell.alignment = CENTER
        cell.border = BORDER
        sheet.column_dimensions[get_column_letter(index)].width = width
    sheet.row_dimensions[header_row].height = 30

    rows = ordered_rows()
    for offset, row in enumerate(rows):
        # Drop the internal code: the sheet starts at 场景. Order is
        # 场景, 方式, 电脑, 手机, 公网, 申请, 路由器, 速度, 延迟, 风险, 状态, 备注.
        values = list(row[1:])
        values.insert(10, RISK_DETAIL.get(row[0], ""))
        values[12] = SHORT_NOTE.get(row[0], "")
        sheet.append(values)

    first_data = header_row + 1
    row_height = 54  # every data row the same height: a mixed grid reads as noise
    for offset, row in enumerate(rows):
        r = first_data + offset
        sheet.row_dimensions[r].height = row_height
        for c in range(1, len(COLUMNS) + 1):
            cell = sheet.cell(row=r, column=c)
            cell.border = BORDER
            cell.font = BODY_FONT
            centred = c in (1, 5, 10, 12)
            cell.alignment = Alignment(
                wrap_text=True,
                vertical="center",
                horizontal="center" if centred else "left",
            )
        scene_cell = sheet.cell(row=r, column=1)
        scene_fill = {
            "同一局域网": PatternFill("solid", fgColor="DDEBF7"),
            "不同网络": PatternFill("solid", fgColor="E2EFDA"),
        }.get(str(scene_cell.value or ""))
        if scene_fill is not None:
            scene_cell.fill = scene_fill
        status_cell = sheet.cell(row=r, column=12)
        fill = status_fill(str(status_cell.value or ""))
        if fill is not None:
            status_cell.fill = fill
        risk_cell = sheet.cell(row=r, column=10)
        rfill = risk_fill(str(risk_cell.value or ""))
        if rfill is not None:
            risk_cell.fill = rfill
        if row[0] in EXCLUDED:
            for c in range(1, len(COLUMNS) + 1):
                sheet.cell(row=r, column=c).fill = MUTED_FILL
            scene_cell.fill = MUTED_FILL
            sheet.cell(row=r, column=12).fill = BAD_FILL
            sheet.cell(row=r, column=10).fill = risk_fill(str(risk_cell.value or "")) or MUTED_FILL

    last = first_data + len(rows) - 1
    sheet.auto_filter.ref = f"A{header_row}:{last_col}{last}"
    sheet.freeze_panes = f"C{first_data}"

    note_row = last + 2
    notes = [
        "排序：能放心用的（按速度从高到低）→ 暂无条件 → 已排除。灰底那几行只留档，别照着配。",
        "「具体风险」只写一句；每条路的完整配置步骤、坑和风险展开在「详细方案」页。",
        "速度是 2026-12-01 本机实测，或按服务商公开限速推算；宽带、运营商不同会差很多，实测优先于本表。",
        "所有方式最终都指向同一个插件端口 TCP 8790，认证靠设备 token + 六位配对码，和用哪种连接方式无关。",
    ]
    for offset, text in enumerate(notes):
        cell = sheet.cell(row=note_row + offset, column=1)
        cell.value = text
        cell.font = HINT_FONT
        sheet.merge_cells(start_row=note_row + offset, start_column=1, end_row=note_row + offset, end_column=9)


def build_details(workbook: Workbook) -> None:
    """The long form: configuration steps, gotchas and the expanded risk."""
    sheet = workbook.create_sheet("详细方案")
    headers = [("线路", 26), ("怎么配 / 坑 / 风险（详细）", 118)]
    sheet.append([name for name, _ in headers])
    for index, (_, width) in enumerate(headers, start=1):
        cell = sheet.cell(row=1, column=index)
        cell.fill = HEADER_FILL
        cell.font = HEADER_FONT
        cell.alignment = CENTER
        cell.border = BORDER
        sheet.column_dimensions[get_column_letter(index)].width = width
    sheet.row_dimensions[1].height = 28
    rows = ordered_rows()
    for row in rows:
        sheet.append([str(row[2]), DETAIL.get(row[0], "")])
    for r in range(2, 2 + len(rows)):
        # Here the height follows the text: a forced 150 leaves half the sheet
        # blank, and this page is the only place with long prose.
        text = str(sheet.cell(row=r, column=2).value or "")
        lines = sum(
            max(1, -(-sum(2 if ord(ch) > 0x2E80 else 1 for ch in line) // 118))
            for line in text.split("\n")
        )
        sheet.row_dimensions[r].height = max(40, 6 + lines * 13.5)
        for c in range(1, 3):
            cell = sheet.cell(row=r, column=c)
            cell.border = BORDER
            cell.font = BODY_FONT
            cell.alignment = Alignment(wrap_text=True, vertical="center")
        sheet.cell(row=r, column=2).alignment = Alignment(wrap_text=True, vertical="top")
        if str(sheet.cell(row=r, column=2).value or "").startswith("为什么排除"):
            for c in range(1, 3):
                sheet.cell(row=r, column=c).fill = MUTED_FILL
    sheet.freeze_panes = "A2"


def build_records(workbook: Workbook) -> None:
    sheet = workbook.create_sheet("实测记录")
    headers = [("时间", 18), ("项目", 22), ("方法", 34), ("结果", 46)]
    sheet.append([name for name, _ in headers])
    for index, (name, width) in enumerate(headers, start=1):
        cell = sheet.cell(row=1, column=index)
        cell.fill = HEADER_FILL
        cell.font = HEADER_FONT
        cell.alignment = CENTER
        cell.border = BORDER
        sheet.column_dimensions[get_column_letter(index)].width = width
    sheet.row_dimensions[1].height = 26
    for row in RECORDS:
        # Internal route codes (W2, W3…) stay out of the sheets now.
        sheet.append([re.sub(r"（[LWX]\d）", "", str(cell)) for cell in row])
    for r in range(2, 2 + len(RECORDS)):
        # Wide CJK results still need two lines: size each row from its own text
        # instead of a fixed 26 pt, which clipped anything past ~40 units.
        result = str(RECORDS[r - 2][3] or "")
        width = sum(2 if ord(ch) > 0x2E80 else 1 for ch in result)
        lines = max(1, -(-width // 62))
        sheet.row_dimensions[r].height = max(26, 6 + lines * 13.5)
        for c in range(1, 5):
            cell = sheet.cell(row=r, column=c)
            cell.border = BORDER
            cell.font = BODY_FONT
            cell.alignment = WRAP_TOP
    sheet.freeze_panes = "A2"
    sheet.auto_filter.ref = f"A1:D{1 + len(RECORDS)}"


def build_guide(workbook: Workbook) -> None:
    sheet = workbook.create_sheet("怎么选")
    headers = [("你的情况", 30), ("选这个", 26), ("为什么", 36), ("需要做什么", 44)]
    sheet.append([name for name, _ in headers])
    for index, (_, width) in enumerate(headers, start=1):
        cell = sheet.cell(row=1, column=index)
        cell.fill = HEADER_FILL
        cell.font = HEADER_FONT
        cell.alignment = CENTER
        cell.border = BORDER
        sheet.column_dimensions[get_column_letter(index)].width = width
    sheet.row_dimensions[1].height = 26
    for row in GUIDE:
        sheet.append(list(row))
    for r in range(2, 2 + len(GUIDE)):
        sheet.row_dimensions[r].height = 40
        for c in range(1, 5):
            cell = sheet.cell(row=r, column=c)
            cell.border = BORDER
            cell.font = BODY_FONT
            cell.alignment = WRAP_TOP
        sheet.cell(row=r, column=2).fill = INFO_FILL
    sheet.freeze_panes = "A2"


def main() -> None:
    workbook = Workbook()
    build_comparison(workbook)
    build_details(workbook)
    build_guide(workbook)
    build_records(workbook)
    OUT.parent.mkdir(parents=True, exist_ok=True)
    workbook.save(OUT)
    print("saved:", OUT, OUT.stat().st_size, "bytes")


if __name__ == "__main__":
    main()
