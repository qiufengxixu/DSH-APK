/**
 * link-label.ts - 「这条连接到底叫什么」。
 *
 * 分类（局域网 / overlay / 公网）决定**选路逻辑**，这里只负责**显示名**：
 * 用户明确要求写具体名称（2026-12-05：「公网不要，直接写具体的连接方式，
 * 比如说我现在的公网是樱花frp」）。
 *
 * 公网入口没有统一的协议字段能说明是哪家内网穿透，所以按域名的注册后缀识别 ——
 * 这是启发式的：认不出来就老实写「公网」，绝不猜。以后接入新的穿透服务，
 * 在 PROVIDERS 里加一条正则即可，别的地方不用动。
 *
 * 纯函数，无 React / Expo 依赖，node --test 直接加载。
 */

import type { OriginKind } from './origin-race';

/** 一个公网入口的「服务商」。 */
export interface PublicProvider {
  /** 稳定的内部 id（sakurafrp / cloudflare / public…）。 */
  id: string;
  /** 界面上显示的名字。 */
  name: string;
}

/**
 * 已知的内网穿透 / 隧道服务。
 *
 * `*.nyat.app` 是樱花 frp（SakuraFrp）的免费域名后缀，`*.natfrp.com` 是它的正式域名；
 * 这两个就是用户当前实际在用的那条（`dev.u00000.nyat.app`）。
 */
const PROVIDERS: { test: RegExp; id: string; name: string }[] = [
  { test: /(^|\.)nyat\.app$/i, id: 'sakurafrp', name: '樱花 frp' },
  { test: /(^|\.)natfrp\.(com|net|cn)$/i, id: 'sakurafrp', name: '樱花 frp' },
  { test: /(^|\.)freefrp\.net$/i, id: 'sakurafrp', name: '樱花 frp' },
  { test: /(^|\.)trycloudflare\.com$/i, id: 'cloudflare', name: 'Cloudflare 隧道' },
  { test: /(^|\.)ngrok(-free)?\.(app|io)$/i, id: 'ngrok', name: 'ngrok' },
  { test: /(^|\.)cpolar\.(top|cn|io)$/i, id: 'cpolar', name: 'cpolar' },
  { test: /(^|\.)(lhr\.life|localhost\.run)$/i, id: 'localhostrun', name: 'localhost.run' },
  { test: /(^|\.)natapp\.(cc|cn|io)$/i, id: 'natapp', name: 'natapp' },
];

const UNKNOWN_PUBLIC: PublicProvider = { id: 'public', name: '公网' };

function hostOf(url: string | null | undefined): string {
  const match = /^(?:[a-z][a-z0-9+.-]*:\/\/)?(\[[^\]]+\]|[^/:?#]+)/i.exec((url ?? '').trim());
  return (match?.[1] ?? '').replace(/^\[|\]$/g, '').toLowerCase();
}

/** 这个公网地址是哪家服务？认不出来返回 `{ id: 'public', name: '公网' }`。 */
export function publicProvider(url: string | null | undefined): PublicProvider {
  const host = hostOf(url);
  if (!host) return UNKNOWN_PUBLIC;
  for (const provider of PROVIDERS) {
    if (provider.test.test(host)) return { id: provider.id, name: provider.name };
  }
  return UNKNOWN_PUBLIC;
}

/** 公网地址的显示名：「樱花 frp」 / 「Cloudflare 隧道」 / 「公网」。 */
export function publicLineName(url: string | null | undefined): string {
  return publicProvider(url).name;
}

/**
 * 一行地址的类别名（不含「（当前）」这类后缀）：
 * 局域网 / 本机 / Tailscale / 樱花 frp / Cloudflare 隧道 / 公网 …
 *
 * 认不出来的一律落到「公网」，绝不因为多了个没见过的域名就报错或空白。
 */
export function originLineName(kind: OriginKind, url: string | null | undefined): string {
  if (kind === 'lan') return '局域网';
  if (kind === 'loopback') return '本机';
  if (kind === 'overlay') return 'Tailscale';
  return publicLineName(url);
}
