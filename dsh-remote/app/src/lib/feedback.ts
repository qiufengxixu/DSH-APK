/**
 * feedback.ts - 「反馈问题」用到的常量与纯函数。
 *
 * 诊断信息只包含版本号、手机系统/机型和连接方式；**不含**设备 token、配对码、
 * 带 token 的地址、电脑 IP/域名或账号信息。输入里没有这些字段，所以按构造就不可能
 * 带出去 —— 不要把 token / baseUrl 之类的字段加进 FeedbackDiagnosticsInput。
 *
 * 纯函数，无 React / Expo 依赖，node --test 直接加载。
 */

export const BILIBILI_UID = '109438741';
export const BILIBILI_SPACE_URL = 'https://space.bilibili.com/109438741';
export const QQ_EMAIL = 'qfxixu@qq.com';
export const GITHUB_NEW_ISSUE_URL =
  'https://github.com/qiufengxixu/dsh-remote-alt/issues/new?template=bug_report.yml&title=%5BBug%5D%20';

/** 反馈渠道，按推荐顺序：B 站私信 → QQ 邮箱 → GitHub Issues。弹层按这个数组渲染。 */
export const FEEDBACK_CHANNELS = [
  { id: 'bilibili', label: 'B 站私信' },
  { id: 'qq-email', label: 'QQ 邮箱' },
  { id: 'github', label: 'GitHub Issues' },
] as const;

export type FeedbackChannelId = (typeof FEEDBACK_CHANNELS)[number]['id'];

export interface FeedbackDiagnosticsInput {
  appVersion?: string;
  pluginVersion?: string;
  dshVersion?: string;
  /** Platform.Version：Android 上是 API 级别（数字）。 */
  androidVersion?: string | number;
  deviceBrand?: string;
  deviceModel?: string;
  /** LinkInfo['via']：lan / tailscale / loopback / public。 */
  linkVia?: string;
  /** 公网的具体名字（樱花 frp / Cloudflare 隧道 …），认不出来传「公网」。 */
  publicLine?: string;
}

/** Android API 级别 → 系统版本名。认不出来就写 API 级别。 */
const ANDROID_RELEASES: Record<number, string> = {
  21: '5.0',
  22: '5.1',
  23: '6.0',
  24: '7.0',
  25: '7.1',
  26: '8.0',
  27: '8.1',
  28: '9',
  29: '10',
  30: '11',
  31: '12',
  32: '12L',
  33: '13',
  34: '14',
  35: '15',
  36: '16',
};

const LINK_NAMES: Record<string, string> = {
  lan: '局域网',
  tailscale: 'Tailscale',
  loopback: '本机',
  public: '公网',
};

function text(value: unknown): string | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  const trimmed = String(value).trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function androidRelease(version: string | number | undefined): string | undefined {
  if (typeof version === 'number' && Number.isFinite(version)) {
    return ANDROID_RELEASES[Math.trunc(version)] ?? 'API ' + Math.trunc(version);
  }
  const raw = text(version);
  if (raw === undefined) return undefined;
  // Platform.Version 在旧版 RN 里可能是字符串数字。
  if (/^\d+$/.test(raw)) {
    const level = Number(raw);
    return ANDROID_RELEASES[level] ?? 'API ' + level;
  }
  return raw;
}

function phoneLine(input: FeedbackDiagnosticsInput): string | undefined {
  const release = androidRelease(input.androidVersion);
  const brand = text(input.deviceBrand);
  const model = text(input.deviceModel);
  const device = model === undefined
    ? brand
    : brand !== undefined && !model.toLowerCase().startsWith(brand.toLowerCase())
      ? brand + ' ' + model
      : model;
  if (release === undefined && device === undefined) return undefined;
  if (release === undefined) return device;
  if (device === undefined) return 'Android ' + release;
  return 'Android ' + release + '（' + device + '）';
}

function linkLine(input: FeedbackDiagnosticsInput): string | undefined {
  const via = text(input.linkVia);
  if (via === undefined) return undefined;
  const base = LINK_NAMES[via];
  if (base === undefined) return undefined;
  // 公网写成具体服务（樱花 frp / Cloudflare 隧道），认不出来就是「公网」。
  if (via === 'public') return text(input.publicLine) ?? base;
  return base;
}

/**
 * 反馈用的环境信息（纯文本，不含任何凭据）。
 *
 * 示例：
 * ### 环境信息
 * - App 版本：0.5.30
 * - 电脑插件版本：0.3.50
 * - DSH 版本：0.3.0
 * - 手机：Android 15（Xiaomi 23127PN0CC）
 * - 连接方式：局域网
 */
export function buildFeedbackDiagnostics(input: FeedbackDiagnosticsInput): string {
  const lines = ['### 环境信息'];
  const app = text(input.appVersion);
  if (app !== undefined) lines.push('- App 版本：' + app);
  const plugin = text(input.pluginVersion);
  if (plugin !== undefined) lines.push('- 电脑插件版本：' + plugin);
  const dsh = text(input.dshVersion);
  if (dsh !== undefined) lines.push('- DSH 版本：' + dsh);
  const phone = phoneLine(input);
  if (phone !== undefined) lines.push('- 手机：' + phone);
  const link = linkLine(input);
  if (link !== undefined) lines.push('- 连接方式：' + link);
  return lines.join('\n');
}

/** 把诊断信息预填进 QQ 邮箱的正文。 */
export function buildFeedbackMailto(diagnostics: string): string {
  return (
    'mailto:' + QQ_EMAIL +
    '?subject=' + encodeURIComponent('DSH Remote 反馈') +
    '&body=' + encodeURIComponent(diagnostics)
  );
}

/** 点某个渠道时打开的链接。 */
export function feedbackChannelUrl(channel: FeedbackChannelId, diagnostics: string): string {
  if (channel === 'bilibili') return BILIBILI_SPACE_URL;
  if (channel === 'qq-email') return buildFeedbackMailto(diagnostics);
  return GITHUB_NEW_ISSUE_URL;
}

/**
 * 点某个渠道时顺手复制的内容：B 站复制 UID、QQ 邮箱复制邮箱地址、GitHub 复制
 * 新建 Issue 的网址 —— 这样没装对应 App、或打开后要手动找地方粘贴时也能直接用。
 */
export function feedbackCopyText(channel: FeedbackChannelId): string {
  if (channel === 'bilibili') return BILIBILI_UID;
  if (channel === 'qq-email') return QQ_EMAIL;
  return GITHUB_NEW_ISSUE_URL;
}
