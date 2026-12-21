/**
 * link.ts - wording for the connection card.
 *
 * Two facts get combined into one picture: what the app knows locally (which
 * address it talks to, and how long that address took to answer) and what only
 * the host can see (`GET /v1/link`: a LAN socket, a direct Tailscale path or a
 * DERP relay). Pure data in, rows out, so the copy is testable off-device.
 *
 * Kept import-free (only `import type`) so `node --test` loads it directly; the
 * test cross-checks `addressKind` against origin-race's classifier.
 */
import type { LinkInfo } from './types';
// 带 .ts 后缀：link.ts 会被 node --test 直接加载，ESM 需要显式扩展名。
import { originLineName, publicLineName } from './link-label.ts';

/**
 * What the address in use is. Same ranges as origin-race's `classifyOrigin`,
 * duplicated here because a runtime import would drag the module's whole graph
 * into the node test loader.
 */
export function addressKind(url: string | undefined): 'loopback' | 'lan' | 'overlay' | 'public' {
  const host = (/^(?:[a-z][a-z0-9+.-]*:\/\/)?(\[[^\]]+\]|[^/:?#]+)/i.exec((url ?? '').trim())?.[1] ?? '')
    .replace(/^\[|\]$/g, '')
    .toLowerCase();
  if (host === '' ) return 'public';
  if (host === 'localhost' || host === '::1' || /^127\./.test(host)) return 'loopback';
  if (/\.ts\.net$/.test(host)) return 'overlay';
  if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host)) return 'overlay';
  if (/^192\.168\./.test(host) || /^10\./.test(host) || /^172\.(1[6-9]|2\d|3[01])\./.test(host)) return 'lan';
  return 'public';
}

export interface LinkRow {
  label: string;
  value: string;
  /** true = 这是一行地址（不是状态/线路/对端设备），界面上会补上探测结果。 */
  address?: boolean;
}

export interface LinkInput {
  baseUrl?: string;
  altBaseUrl?: string;
  /**
   * Every address the app remembers for this host. The card lists them so the
   * user can see why a link came back after Tailscale was switched off.
   */
  origins?: string[];
  /** Latency measured while picking the address. */
  originMs?: number;
  link?: LinkInfo;
  /** Live connection status, so the card can say "正在连接" / "连接超时". */
  status?: 'idle' | 'connecting' | 'connected' | 'error';
  /** The current error string, when the status is error. */
  error?: string;
}

const OS_NAMES: Record<string, string> = {
  android: 'Android',
  ios: 'iOS',
  darwin: 'macOS',
  macos: 'macOS',
  windows: 'Windows',
  linux: 'Linux',
};

function osName(os: string | null | undefined): string | undefined {
  if (typeof os !== 'string' || os.length === 0) return undefined;
  return OS_NAMES[os.toLowerCase()] ?? os;
}

/**
 * One line that answers "how am I connected right now".
 * A relayed Tailscale path is the slow case and is named as such.
 */
export function routeSummary(input: LinkInput): string {
  // 没连上时线路是「过去用过的」地址，写「局域网直连」会让人以为现在是通的。
  if (input.status === 'error' || input.status === 'idle') return '未连接';
  const kind = addressKind(input.baseUrl);
  if (kind === 'lan') return '局域网直连';
  if (kind === 'loopback') return '本机';
  // 公网入口写具体是哪家（樱花 frp / Cloudflare 隧道 / …），不写笼统的「公网」。
  if (kind !== 'overlay') return publicLineName(input.baseUrl);
  const link = input.link;
  if (link === undefined || link.via !== 'tailscale') return 'Tailscale';
  if (link.direct === true) return 'Tailscale（直连）';
  if (link.direct === false) return 'Tailscale（中继 · ' + (link.relayName ?? link.relay ?? '未知节点') + '）';
  if (link.tailscaleAvailable !== true) return 'Tailscale（读不到路径）';
  return 'Tailscale';
}

/** True when the link is the slow relayed path, so the UI can warn about it. */
export function isRelayed(link: LinkInfo | undefined): boolean {
  return link !== undefined && link.via === 'tailscale' && link.direct === false;
}

/**
 * Human name for an address kind, so the card says *what* each address is.
 *
 * 公网地址按服务商写具体名字（樱花 frp / Cloudflare 隧道 / ngrok…），
 * 认不出来才是「公网」；局域网 / Tailscale 本来就没有第二种叫法。
 * 不再带「地址」二字：用户嫌一行里名字太长把地址挤掉了（2026-12-05）。
 */
export function originKindLabel(
  kind: 'loopback' | 'lan' | 'overlay' | 'public',
  url?: string | null,
): string {
  return originLineName(kind, url);
}

/** Rows for the connection card, in reading order. */
export function linkRows(input: LinkInput): LinkRow[] {
  const rows: LinkRow[] = [];
  // 连接状态只在上面的连接徽标那一行显示，卡片里不再单独占一行「状态」。
  rows.push({ label: '线路', value: routeSummary(input) });
  // 延迟不单列一行：下面的「地址探测」已经在每条地址后面写了毫秒数（用户 0.4.31 反馈）。
  // One row per address, named by what it is (局域网 / Tailscale / 公网) instead
  // of "地址 + 备用地址": the app keeps every route it learned and races them,
  // so the card has to say which route is which.
  const current = (input.baseUrl ?? '').trim().replace(/\/+$/, '');
  const seen = new Set<string>();
  const routes: { url: string; active: boolean }[] = [];
  const push = (raw: string | undefined, active: boolean): void => {
    const url = (raw ?? '').trim().replace(/\/+$/, '');
    if (!url) return;
    const key = url.toLowerCase();
    if (seen.has(key)) {
      if (active) {
        const existing = routes.find((item) => item.url.toLowerCase() === key);
        if (existing) existing.active = true;
      }
      return;
    }
    seen.add(key);
    routes.push({ url, active });
  };
  push(current, true);
  push(input.altBaseUrl, false);
  for (const origin of input.origins ?? []) push(origin, false);
  // Two addresses of the same kind (two LAN adapters, say) get a counter so the
  // labels stay unique.
  const used = new Map<string, number>();
  for (const route of routes) {
    const label = originKindLabel(addressKind(route.url), route.url);
    const count = (used.get(label) ?? 0) + 1;
    used.set(label, count);
    rows.push({
      // 「·当前」比「（当前）」短 2 个全角字符：名字列放得下，地址才有宽度。
      label: label + (count > 1 ? ' ' + count : '') + (route.active ? '·当前' : ''),
      value: stripScheme(route.url),
      address: true,
    });
  }

  const link = input.link;
  if (link !== undefined) {
    if (link.peer !== null) {
      const parts = [link.peer.name ?? '未知设备'];
      const os = osName(link.peer.os);
      if (os !== undefined) parts.push(os);
      if (link.peer.online === true) parts.push('在线');
      else if (link.peer.online === false) parts.push('离线');
      rows.push({ label: '对端设备', value: parts.join(' · ') });
    }
    if (link.direct === false && (link.relay !== null || link.relayName !== null)) {
      const name = link.relayName ?? link.relay ?? '未知';
      const code = link.relay !== null && link.relay !== name ? '（' + link.relay + '）' : '';
      rows.push({ label: '中继站点', value: name + code });
    }
    if (link.direct === true && link.endpoint !== null) {
      rows.push({ label: '直连端点', value: link.endpoint });
    }
    if (link.tailscaleAvailable !== true) {
      rows.push({ label: '路径探测', value: describeLinkError(link.error) });
    }
  }
  return rows;
}

/** Why direct/relay cannot be shown, in the user's words. */
export function describeLinkError(error: string | undefined): string {
  switch (error) {
    case 'not-installed':
      return '电脑上没有 tailscale 命令';
    case 'timeout':
      return 'tailscale 命令超时';
    case 'exec-failed':
      return 'tailscale 命令执行失败';
    default:
      return '读不到';
  }
}

function stripScheme(url: string): string {
  return url.replace(/^https?:\/\//i, '');
}
