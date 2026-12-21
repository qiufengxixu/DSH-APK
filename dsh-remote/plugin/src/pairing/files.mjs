/**
 * Pairing artifacts on disk plus the dshremote:// URI. The JSON descriptor is
 * the CLI-visible contract from protocol section 1.1; pairing.png and
 * pairing.svg carry the same QR content, and pairing.txt is for humans.
 */
import { networkInterfaces } from "node:os";
import { writeFileAtomic, writeJsonAtomic } from "../state/atomic.mjs";
import { qrMatrix, qrSvg } from "./qr.mjs";
import { encodeMonochromePng } from "./png.mjs";

/** QR scale (pixels per module) used for the PNG artifact. */
const PNG_SCALE = 8;
const PNG_MARGIN = 4;

/**
 * IPv4 LAN addresses the phone can reach, most-private first.
 * @param {number} port
 * @param {ReturnType<typeof networkInterfaces>} [interfaces]
 * @returns {{name: string, address: string, url: string}[]}
 */
export function lanAddresses(port, interfaces) {
  const maps = interfaces ?? networkInterfaces();
  const found = [];
  for (const [name, entries] of Object.entries(maps ?? {})) {
    for (const entry of entries ?? []) {
      if (entry === null || typeof entry !== "object" || entry.internal === true) continue;
      const family = entry.family;
      if (family !== "IPv4" && family !== 4) continue;
      if (typeof entry.address !== "string" || entry.address.length === 0) continue;
      found.push({ name, address: entry.address, url: "http://" + entry.address + ":" + port });
    }
  }
  // Phones reach Wi-Fi/Ethernet, not hypervisor or container bridges. Ranking:
  // real adapter name first, then private range, then address text.
  const virtualAdapter = /(vmware|virtualbox|vethernet|hyper-?v|docker|wsl|loopback|bluetooth|tailscale|zerotier|wi-?fi\s*direct|direct|本地连接\s*\*|tap-|tun\d)/i;
  const realAdapter = /(wi-?fi|wlan|wireless|ethernet|以太网|无线)/i;
  const adapterRank = (name) => (realAdapter.test(name) ? 0 : virtualAdapter.test(name) ? 2 : 1);
  const rank = (address) => {
    if (address.startsWith("192.168.")) return 0;
    if (address.startsWith("10.")) return 1;
    if (/^172\.(1[6-9]|2\d|3[01])\./.test(address)) return 2;
    return 3;
  };
  return found.sort((left, right) =>
    adapterRank(left.name) - adapterRank(right.name) ||
    rank(left.address) - rank(right.address) ||
    left.address.localeCompare(right.address));
}

/**
 * The RFC1918 URLs this host answers on, for advertising to an already paired
 * device.
 *
 * Read from the machine's own interfaces at call time — nothing here names a
 * particular computer, so a copy of the plugin installed elsewhere advertises
 * *that* computer's LAN addresses. Overlay and virtual addresses are excluded:
 * Tailscale is advertised separately as `tailscaleUrl`, and hypervisor bridges
 * are not reachable from a phone.
 * @param {number} port
 * @param {ReturnType<typeof networkInterfaces>} [interfaces]
 * @returns {string[]}
 */
export function lanUrls(port, interfaces) {
  return lanAddresses(port, interfaces)
    .filter((entry) => /^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(entry.address))
    .map((entry) => entry.url);
}

/**
 * Prefer a public entry when one exists, then Tailscale, with a physical LAN
 * adapter as fallback.
 * @param {number} port
 * @param {ReturnType<typeof networkInterfaces>} [interfaces]
 * @param {string} [publicUrl] public base URL from config or the built-in tunnel
 * @returns {{baseUrl: string, altUrl: string|undefined, tailscaleUrl: string|null,
 *   publicUrl: string|null, addresses: {name: string, address: string, url: string}[]}}
 */
export function pairingEndpoints(port, interfaces, publicUrl) {
  const addresses = lanAddresses(port, interfaces);
  if (addresses.length === 0) {
    addresses.push({ name: "loopback", address: "127.0.0.1", url: "http://127.0.0.1:" + port });
  }
  // Require adapter identity AND the Tailscale IPv4 range: other networks
  // can use 100.64/10 too. macOS exposes the adapter as utunN.
  const tailscale = addresses.find((entry) =>
    /tailscale|^utun\d+$/i.test(entry.name) &&
    /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(entry.address));
  const lan = addresses.find((entry) => entry !== tailscale &&
    !/vmware|virtualbox|vethernet|hyper-?v|docker|wsl|loopback|bluetooth|zerotier|direct|本地连接\s*\*/i.test(entry.name) &&
    /wi-?fi|wlan|wireless|ethernet|以太网|无线/i.test(entry.name) &&
    /^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(entry.address));
  // A public entry (Cloudflare quick tunnel, frp, your own proxy) is reachable
  // from any network, so it owns the QR; the LAN address rides along as `alt`.
  const publicEntry = typeof publicUrl === "string" && publicUrl.length > 0
    ? { name: "public", address: safeHostname(publicUrl), url: publicUrl }
    : undefined;
  // 只列手机真正能连的本地地址：RFC1918 局域网、本机回环、Tailscale。
  // Radmin VPN 之类的虚拟网卡（26.x）没有安卓客户端可加入，列在「Host 地址」
  // 里会让用户以为能用，直接不展示。
  const localUsable = addresses.filter((entry) =>
    entry === tailscale ||
    /^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(entry.address) ||
    /^127\./.test(entry.address));
  const locals = localUsable.length > 0 ? localUsable : addresses.slice(0, 1);
  const localOrdered = tailscale ? [tailscale, ...locals.filter((entry) => entry !== tailscale)] : locals;
  const ordered = publicEntry === undefined ? localOrdered : [publicEntry, ...localOrdered];
  return {
    baseUrl: ordered[0].url,
    altUrl: publicEntry === undefined ? (tailscale ? lan?.url : undefined) : (tailscale?.url ?? lan?.url),
    tailscaleUrl: tailscale?.url ?? null,
    publicUrl: publicEntry?.url ?? null,
    addresses: ordered
  };
}

/** Best-effort hostname for display; the full URL stays in `url`. */
function safeHostname(url) {
  try {
    return new URL(url).host;
  } catch {
    return "public";
  }
}

/**
 * Build the dshremote:// pairing URI (protocol section 1.2).
 * @param {{baseUrl: string, altUrl?: string, code: string, hostId: string, hostName?: string|null}} input
 * @returns {string}
 */
export function pairingUri(input) {
  const params = new URLSearchParams();
  params.set("u", input.baseUrl);
  params.set("c", input.code);
  params.set("h", input.hostId);
  if (typeof input.hostName === "string" && input.hostName.length > 0) params.set("n", input.hostName);
  // 电脑端身份公钥（X25519）：手机扫码时钉住它，配对握手用它算共享密钥。
  if (typeof input.hostKey === "string" && input.hostKey.length > 0) params.set("k", input.hostKey);
  // One QR for both networks: the app tries `u` (Tailscale when available) then `alt` (LAN).
  if (typeof input.altUrl === "string" && input.altUrl.length > 0) params.set("alt", input.altUrl);
  return "dshremote://pair?" + params.toString();
}

/**
 * pairing.json content (never contains a device token).
 * @param {{hostId: string, hostName: string, protocol: number, port: number,
 *   addresses: {url: string}[], pairing: {code: string, expiresAt: number},
 *   tailscaleUrl?: string|null, publicUrl?: string|null, now: number}} input
 */
export function pairingDescriptor(input) {
  return {
    hostId: input.hostId,
    hostName: input.hostName,
    protocol: input.protocol,
    port: input.port,
    addresses: input.addresses.map((entry) => entry.url),
    pairingCode: input.pairing.code,
    pairingExpiresAt: input.pairing.expiresAt,
    tailscaleUrl: input.tailscaleUrl ?? null,
    publicUrl: input.publicUrl ?? null,
    updatedAt: input.now
  };
}

/**
 * Human-readable pairing.txt body.
 * @param {{hostId: string, hostName: string, protocol: number, port: number,
 *   addresses: {url: string}[], pairing: {code: string, expiresAt: number}, uri: string,
 *   deviceCount: number, now: number}} input
 */
export function pairingText(input) {
  const lines = [
    "DSH Remote pairing / 配对信息",
    "================================",
    "Host:      " + input.hostName + " (" + input.hostId + ")",
    "Address:   " + (input.addresses[0]?.url ?? "http://127.0.0.1:" + input.port),
    "Code:      " + input.pairing.code + "   / 配对码",
    "Expires:   " + new Date(input.pairing.expiresAt).toISOString() + " (in " + Math.max(0, Math.round((input.pairing.expiresAt - input.now) / 1000)) + "s)",
    "URI:       " + input.uri,
    "Protocol:  " + input.protocol,
    "Paired devices: " + input.deviceCount,
    ...(typeof input.publicUrl === "string" ? ["Public:    " + input.publicUrl] : []),
    ...(typeof input.tailscaleUrl === "string" ? ["Tailscale: " + input.tailscaleUrl] : []),
    "",
    "Pairing page (host only): http://127.0.0.1:" + input.port + "/pair",
    "Files: pairing.json, pairing.png, pairing.svg",
    ""
  ];
  return lines.join("\n");
}

/**
 * Write pairing.json, pairing.txt, pairing.svg, and pairing.png atomically.
 * @param {{paths: Record<string, string>, hostId: string, hostName: string,
 *   protocol: number, port: number, pairing: {code: string, expiresAt: number},
 *   now?: number, interfaces?: ReturnType<typeof networkInterfaces>,
 *   publicUrl?: string|undefined, deviceCount?: number}} input
 */
export async function writePairingArtifacts(input) {
  const now = input.now ?? Date.now();
  const endpoints = pairingEndpoints(input.port, input.interfaces, input.publicUrl);
  const uri = pairingUri({
    baseUrl: endpoints.baseUrl,
    altUrl: endpoints.altUrl,
    code: input.pairing.code,
    hostId: input.hostId,
    hostName: input.hostName,
    ...(typeof input.hostKey === "string" && input.hostKey.length > 0 ? { hostKey: input.hostKey } : {})
  });
  const descriptor = pairingDescriptor({
    hostId: input.hostId,
    hostName: input.hostName,
    protocol: input.protocol,
    port: input.port,
    addresses: endpoints.addresses,
    pairing: input.pairing,
    tailscaleUrl: endpoints.tailscaleUrl,
    publicUrl: endpoints.publicUrl,
    now
  });
  const svg = qrSvg(uri, { cellSize: 6, margin: 4, scalable: true });
  const png = encodeMonochromePng(qrMatrix(uri), { scale: PNG_SCALE, margin: PNG_MARGIN });
  await Promise.all([
    writeJsonAtomic(input.paths.pairingJson, descriptor),
    writeFileAtomic(
      input.paths.pairingTxt,
      pairingText({
        hostId: input.hostId,
        hostName: input.hostName,
        protocol: input.protocol,
        port: input.port,
        addresses: endpoints.addresses,
        pairing: input.pairing,
        uri,
        tailscaleUrl: endpoints.tailscaleUrl,
        deviceCount: input.deviceCount ?? 0,
        now
      })
    ),
    writeFileAtomic(input.paths.pairingSvg, "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n" + svg),
    writeFileAtomic(input.paths.pairingPng, png)
  ]);
  return { ...endpoints, uri, descriptor };
}
