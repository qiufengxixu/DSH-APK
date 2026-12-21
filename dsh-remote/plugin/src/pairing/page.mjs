/**
 * The loopback pairing page: QR code, one-time code, expiry countdown, LAN
 * addresses, and the paired-device list. It is a single self-contained page
 * (inline CSS/JS, inline SVG QR) so it works with no network and no assets.
 */

/**
 * @param {unknown} value
 * @returns {string}
 */
export function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatTime(timestamp) {
  if (typeof timestamp !== "number" || !Number.isFinite(timestamp)) return "-";
  try {
    return new Date(timestamp).toLocaleString("zh-CN", { hour12: false });
  } catch {
    return new Date(timestamp).toISOString();
  }
}

/**
 * Render the pairing page.
 * @param {{hostName: string, hostId: string, port: number, protocol: number,
 *   pluginVersion: string, pairing: {code: string, expiresAt: number,
 *   failedAttempts: number, lockedUntil: number|null}, qrSvg: string,
 *   addresses: {url: string, name: string}[], tailscaleUrl?: string|null,
 *   publicUrl?: string|null, tunnel?: object|null, devices: object[], now: number}} input
 * @returns {string}
 */
export function renderPairingPage(input) {
  const now = input.now;
  const expiresInSeconds = Math.max(0, Math.round((input.pairing.expiresAt - now) / 1000));
  const locked = typeof input.pairing.lockedUntil === "number" && input.pairing.lockedUntil > now;
  const lockedSeconds = locked ? Math.max(0, Math.round((input.pairing.lockedUntil - now) / 1000)) : 0;
  const addresses = Array.isArray(input.addresses) && input.addresses.length > 0
    ? input.addresses
    : [{ url: "http://127.0.0.1:" + input.port, name: "loopback" }];
  const devices = Array.isArray(input.devices) ? input.devices : [];

  const deviceRows = devices.length === 0
    ? '<li class="empty">暂无已配对设备 / No paired devices yet</li>'
    : devices.map((device) => {
      const label = escapeHtml(device.name ?? "device");
      const platform = escapeHtml(device.platform ?? "unknown");
      const created = formatTime(device.createdAt);
      const seen = formatTime(device.lastSeenAt);
      return '<li><span class="device-name">' + label + '</span>' +
        '<span class="device-meta">' + platform + '</span>' +
        '<span class="device-meta">配对 / paired: ' + escapeHtml(created) + '</span>' +
        '<span class="device-meta">最近 / last seen: ' + escapeHtml(seen) + '</span></li>';
    }).join("");
  const addressRows = addresses.map((entry) => {
    const url = escapeHtml(entry.url);
    return '<li><code>' + url + '</code><span class="device-meta">' + escapeHtml(entry.name ?? "") + '</span></li>';
  }).join("");

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>DSH Remote · 配对 / Pairing</title>
<style>
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; }
  body { margin: 0; padding: 32px 20px 48px; font-family: "Segoe UI", system-ui, -apple-system, "Microsoft YaHei", sans-serif;
         background: #f6f7f9; color: #1a1c1f; }
  main { max-width: 720px; margin: 0 auto; }
  h1 { font-size: 26px; margin: 0 0 4px; letter-spacing: -0.02em; }
  h2 { font-size: 16px; margin: 28px 0 8px; }
  .sub { margin: 0 0 24px; color: #5b626b; }
  .card { background: #fff; border: 1px solid #e3e6ea; border-radius: 16px; padding: 24px; box-shadow: 0 1px 2px rgba(16,24,40,.04); }
  .qr { display: flex; justify-content: center; }
  .qr svg { width: 260px; height: 260px; }
  .tailscale .sub { color: #5b626b; }
  .tailscale code { word-break: break-all; }
  .code { margin-top: 12px; text-align: center; }
  .code .label { display: block; font-size: 13px; color: #5b626b; letter-spacing: .08em; text-transform: uppercase; }
  .code strong { font-family: ui-monospace, "Cascadia Mono", Consolas, monospace; font-size: 44px; letter-spacing: .18em; }
  .expiry { text-align: center; color: #5b626b; font-size: 14px; margin: 6px 0 0; }
  .lock { margin: 16px 0 0; padding: 12px 14px; border-radius: 10px; background: #fff4e5; color: #8a4b00; font-size: 14px; }
  .muted { color: #5b626b; }
  ul { list-style: none; margin: 0; padding: 0; }
  .card ul li { padding: 10px 0; border-bottom: 1px solid #eef0f3; display: flex; flex-wrap: wrap; gap: 6px 12px; align-items: baseline; }
  .card ul li:last-child { border-bottom: none; }
  .empty { color: #8b929b; }
  code { font-family: ui-monospace, "Cascadia Mono", Consolas, monospace; font-size: 14px; }
  .steps { margin: 0; padding-left: 20px; }
  .steps li { display: list-item; padding: 6px 0; border-bottom: none; }
  .tip { margin: 12px 0 0; color: #5b626b; font-size: 13px; }
  .device-name { font-weight: 600; }
  .device-meta { color: #5b626b; font-size: 13px; }
  .request { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; padding: 12px 0; border-bottom: 1px solid #eef0f3; }
  .request:last-child { border-bottom: none; }
  .request-info { flex: 1 1 240px; min-width: 0; }
  .request-name { font-weight: 600; }
  .request-code { font-family: ui-monospace, "Cascadia Mono", Consolas, monospace; font-size: 22px; letter-spacing: .16em; font-weight: 600; }
  .request-actions { display: flex; gap: 8px; }
  .request-actions button { min-height: 36px; padding: 0 14px; border-radius: 8px; border: 1px solid #cfd4da; background: transparent; color: inherit; font: 500 13px/1.2 system-ui, sans-serif; cursor: pointer; }
  .request-actions button.allow { border-color: #405bdf; background: #405bdf; color: #fff; }
  .request-actions button:disabled { opacity: .55; cursor: default; }
  footer { margin-top: 32px; color: #8b929b; font-size: 12px; text-align: center; }
  @media (prefers-color-scheme: dark) {
    body { background: #14161a; color: #e9ecef; }
    .card { background: #1c1f24; border-color: #2b3038; }
    h2, .sub, .expiry, .device-meta { color: #a7afb8; }
    li { border-bottom-color: #2b3038; }
    .lock { background: #3a2a12; color: #ffcf8f; }
    .qr { background: #fff; border-radius: 12px; padding: 8px; }
  }
</style>
</head>
<body>
<main>
  <h1>DSH Remote</h1>
  <p class="sub">用手机 App 扫码配对。已配置公网入口时二维码优先使用它，局域网地址作为备用；没有公网入口时用同一 Wi-Fi 或 Tailscale。</p>
  <section class="card">
    <div class="qr">${input.qrSvg}</div>
    <div class="code">
      <span class="label">配对码 / Pair code</span>
      <strong id="pair-code">${escapeHtml(input.pairing.code)}</strong>
    </div>
    <p class="expiry">
      有效期 / expires at <span id="expires-at" data-ts="${escapeHtml(input.pairing.expiresAt)}">${escapeHtml(formatTime(input.pairing.expiresAt))}</span>
      (<span id="countdown">${escapeHtml(String(expiresInSeconds))}</span>s)
    </p>
    ${locked ? '<p class="lock">尝试次数过多，已临时锁定 / Too many failed attempts. Locked for <span id="lock-countdown">' + escapeHtml(String(lockedSeconds)) + "</span>s.</p>" : ""}
  </section>

  ${input.publicUrl || (input.tunnel && input.tunnel.mode !== "none") ? `<h2>公网入口 / Public entry</h2>
  <section class="card tailscale">
    ${input.publicUrl
      ? '<p class="sub" style="margin:0 0 12px">Host 地址：<code>' + escapeHtml(input.publicUrl) + '</code></p><p class="tip">已写入上方二维码。手机用移动数据也能连，不需要 Tailscale 或同一 Wi-Fi。</p>'
      : '<p class="sub" style="margin:0">正在建立公网入口（' + escapeHtml(String(input.tunnel.status ?? "")) + '）' +
        (input.tunnel.error ? '：' + escapeHtml(String(input.tunnel.error)) : '') + '。完成后刷新本页，二维码会自动换成公网地址。</p>'}
  </section>` : ""}

  <h2>Tailscale 远程连接</h2>
  <section class="card tailscale">
    ${input.tailscaleUrl
      ? '<p class="sub" style="margin:0 0 12px">Host 地址：<code>' + escapeHtml(input.tailscaleUrl) + '</code></p><p class="tip">已写入上方二维码。手机与电脑需加入同一 Tailscale 网络，且允许访问此端口。</p>'
      : '<p class="sub" style="margin:0">未检测到 Tailscale IPv4 地址。请在电脑和手机安装并连接 Tailscale，然后刷新本页；也可手动输入电脑的 Tailscale 地址。</p>'}
    <p class="tip">直接填写 IP 地址不需要开启 Tailscale DNS。若浏览器能访问而 App 超时，请检查 App 分流是否允许 DSH Remote 使用 Tailscale。</p>
  </section>

  <h2>配对步骤 / How to pair</h2>
  <section class="card">
    <ol class="steps">
      <li>手机用移动数据也能连：二维码里的公网地址不需要 Tailscale 或同一 Wi-Fi。</li>
      <li>用手机 App 扫描上方二维码；也可以手动输入下面的 Host 地址 + 6 位配对码。</li>
      <li>手机提交配对码后，本页会出现「配对请求」：核对手机上的 6 位数字和这里的数字一致，再点「允许」。</li>
      <li>配对成功后，手机即可继续电脑上的 DSH 会话。关闭本页不影响连接。</li>
    </ol>
    <p class="tip">首次使用若手机连不上，请在电脑防火墙放行 TCP ${escapeHtml(String(input.port))} 端口。</p>
  </section>

  <h2>配对请求 / Pairing requests</h2>
  <section class="card" id="pair-requests"><p class="muted">没有待确认的配对请求。</p></section>

  <h2>Host 地址 / Addresses</h2>
  <section class="card"><ul>${addressRows}</ul></section>

  <h2>已配对设备 / Paired devices</h2>
  <section class="card"><ul>${deviceRows}</ul></section>

  <footer>protocol ${escapeHtml(String(input.protocol))} · plugin ${escapeHtml(input.pluginVersion)} · host ${escapeHtml(input.hostName)} · ${escapeHtml(input.hostId)}</footer>
</main>
<script>
  (function () {
    var expiresAt = Number(document.getElementById("expires-at").dataset.ts);
    var countdown = document.getElementById("countdown");
    var lock = document.getElementById("lock-countdown");
    function tick() {
      var left = Math.round((expiresAt - Date.now()) / 1000);
      if (countdown) countdown.textContent = String(Math.max(0, left));
      if (lock) lock.textContent = String(Math.max(0, Number(lock.textContent) - 1));
      if (left <= 0) { window.location.reload(); return; }
      window.setTimeout(tick, 1000);
    }
    window.setTimeout(tick, 1000);
  })();

  (function () {
    var box = document.getElementById("pair-requests");
    if (!box) return;
    var lastKey = "";
    function esc(text) {
      return String(text == null ? "" : text).replace(/[&<>"']/g, function (c) {
        return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
      });
    }
    function render(items) {
      if (!items || items.length === 0) {
        if (lastKey !== "") { box.innerHTML = '<p class="muted">没有待确认的配对请求。</p>'; lastKey = ""; }
        return;
      }
      var key = JSON.stringify(items);
      if (key === lastKey) return;
      lastKey = key;
      box.innerHTML = items.map(function (item) {
        return '<div class="request" data-id="' + esc(item.requestId) + '">' +
          '<div class="request-info">' +
            '<div class="request-name">' + esc(item.deviceName || "device") + '</div>' +
            '<div class="device-meta">' + esc(item.platform || "unknown") + ' · ' + esc(item.ip || "") + '</div>' +
            '<div>核对码：<span class="request-code">' + esc(item.verificationCode || "") + '</span></div>' +
          '</div>' +
          '<div class="request-actions">' +
            '<button type="button" class="allow" data-action="approve">允许</button>' +
            '<button type="button" data-action="deny">拒绝</button>' +
          '</div>' +
        '</div>';
      }).join("");
    }
    async function refresh() {
      try {
        var response = await fetch("/pair/requests", { cache: "no-store" });
        if (response.ok) render((await response.json()).items);
      } catch {}
    }
    async function poll() {
      await refresh();
      window.setTimeout(poll, 1500);
    }
    box.addEventListener("click", async function (event) {
      var button = event.target.closest("button[data-action]");
      if (!button) return;
      var row = button.closest(".request");
      if (!row) return;
      button.disabled = true;
      try {
        await fetch("/pair/decision", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ requestId: row.dataset.id, approve: button.dataset.action === "approve" }),
        });
      } catch {}
      lastKey = "";
      window.setTimeout(refresh, 300);
    });
    poll();
  })();
</script>
</body>
</html>
`;
}
