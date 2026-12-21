/**
 * Display helpers for the host-side WorkBuddy check. Kept pure so the copy and
 * the ok/fail/skip mapping are unit-testable without React Native.
 */
import type {
  WorkBuddyAccountDetail,
  WorkBuddyCheck,
  WorkBuddyCheckItem,
  WorkBuddyCreditDetail,
  WorkBuddyCreditPackage,
  WorkBuddyModelDetail,
} from './types';

export type WorkBuddyRowState = 'ok' | 'fail' | 'skip';

export interface WorkBuddyRow {
  id: string;
  label: string;
  state: WorkBuddyRowState;
  value: string;
}

/** Stable labels even if an older/newer host sends a different `name`. */
const LABELS: Record<string, string> = {
  gateway: '网关在线',
  models: '模型目录',
  login: '面板登录',
  accounts: '账号列表',
  availability: '模型可用',
};

export function workbuddyRowState(item: WorkBuddyCheckItem): WorkBuddyRowState {
  if (item.ok === null) return 'skip';
  return item.ok ? 'ok' : 'fail';
}

/** `detail · 123 ms`; skipped rows only show their reason. */
export function workbuddyItemValue(item: WorkBuddyCheckItem): string {
  const detail = String(item.detail ?? '').trim();
  if (item.ok === null) return detail || '已跳过';
  const ms = typeof item.ms === 'number' && Number.isFinite(item.ms) && item.ms >= 0
    ? Math.round(item.ms)
    : undefined;
  return [detail, ms === undefined ? '' : ms + ' ms'].filter((part) => part.length > 0).join(' · ');
}

export function workbuddyRows(check: WorkBuddyCheck | undefined): WorkBuddyRow[] {
  if (check === undefined) return [];
  return check.items.map((item) => ({
    id: item.id,
    label: LABELS[item.id] ?? (item.name || item.id),
    state: workbuddyRowState(item),
    value: workbuddyItemValue(item),
  }));
}

function pad(value: number): string {
  return value < 10 ? '0' + String(value) : String(value);
}

/** "10:31" for the footer; a missing result renders an em dash. */
export function workbuddyCheckedAt(check: WorkBuddyCheck | undefined): string {
  if (check === undefined) return '—';
  const date = new Date(check.checkedAt);
  return pad(date.getHours()) + ':' + pad(date.getMinutes());
}

/**
 * 「检测于 2026-12-07 11:44」—— 年月日都写全：缓存里的结果可能是前几天的，
 * 只写时分看不出来。时间取手机本地时区。
 */
export function workbuddyCheckedAtLabel(check: WorkBuddyCheck | undefined): string {
  if (check === undefined) return '—';
  const date = new Date(check.checkedAt);
  return (
    date.getFullYear() +
    '-' + pad(date.getMonth() + 1) +
    '-' + pad(date.getDate()) +
    ' ' + pad(date.getHours()) +
    ':' + pad(date.getMinutes())
  );
}

/** `until`（epoch 秒）→「12-08 10:59」，本地时区；没有恢复时间就是空串。 */
export function workbuddyUntilLabel(until: number | null | undefined): string {
  if (typeof until !== 'number' || !Number.isFinite(until) || until <= 0) return '';
  const date = new Date(until * 1000);
  return (
    pad(date.getMonth() + 1) +
    '-' + pad(date.getDate()) +
    ' ' + pad(date.getHours()) +
    ':' + pad(date.getMinutes())
  );
}

/** Short summary next to the block title. */
export function workbuddyOverallLabel(check: WorkBuddyCheck | undefined): string {
  if (check === undefined) return '';
  if (!check.ok) return '有未通过项';
  // Without a password only the public rows ran; "全部通过" would overclaim.
  return check.mode === 'public' ? '公开检查通过' : '全部通过';
}

/** "14 分 44 秒" / "2 小时 3 分" / "30 秒"; empty for no/zero duration. */
export function workbuddyDuration(seconds: number | undefined): string {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) return '';
  const total = Math.max(0, Math.round(seconds));
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (days > 0) return days + ' 天 ' + hours + ' 小时';
  if (hours > 0) return hours + ' 小时 ' + minutes + ' 分';
  if (minutes > 0) return minutes + ' 分 ' + secs + ' 秒';
  return secs + ' 秒';
}

/** A model's one-line state: usable models with cooling accounts say so. */
export function workbuddyModelStatus(row: WorkBuddyModelDetail): string {
  if (!row.ready) return row.status;
  return row.detail.length > 0 ? '可用（部分账号限流）' : '可用';
}

export function workbuddyRealmLabel(realm: string | undefined): string {
  if (realm === 'cn') return '国内版';
  if (realm === 'intl') return '国际版';
  return '';
}

/**
 * "模型限流 · 10 分 0 秒后恢复（12-07 11:44）" / "已禁用"。
 * 除了「还要多久」，也把恢复的**具体时刻**写出来 —— 「23 小时后」对不上墙上的表。
 */
export function workbuddyAccountText(account: WorkBuddyAccountDetail): string {
  const duration = workbuddyDuration(account.remaining);
  const until = workbuddyUntilLabel(account.until);
  if (duration.length === 0) return account.status + (until.length > 0 ? '（' + until + '）' : '');
  return account.status + ' · ' + duration + '后恢复' + (until.length > 0 ? '（' + until + '）' : '');
}

function versionAtLeast(version: string | undefined, majorWanted: number, minorWanted: number, patchWanted: number): boolean {
  if (typeof version !== 'string') return false;
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version.trim());
  if (match === null) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (![major, minor, patch].every(Number.isFinite)) return false;
  if (major !== majorWanted) return major > majorWanted;
  if (minor !== minorWanted) return minor > minorWanted;
  return patch >= patchWanted;
}

/** Plugin 0.3.33+ returns the per-model/per-account `models` array. */
export function workbuddyHasModelDetails(version: string | undefined): boolean {
  return versionAtLeast(version, 0, 3, 33);
}

/** Plugin 0.3.36+ returns the per-account `credits` array. */
export function workbuddyHasCreditDetails(version: string | undefined): boolean {
  return versionAtLeast(version, 0, 3, 36);
}

/** "9,113.66" / "470" / "0.5"; unknown values render as an em dash. */
export function workbuddyCreditNumber(value: number | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  const fixed = (Math.round(value * 100) / 100).toFixed(2);
  const trimmed = fixed.replace(/\.00$/, '').replace(/(\.\d)0$/, '$1');
  const negative = trimmed.startsWith('-');
  const unsigned = negative ? trimmed.slice(1) : trimmed;
  const [whole, fraction] = unsigned.split('.');
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return (negative ? '-' : '') + grouped + (fraction === undefined ? '' : '.' + fraction);
}

/** The nearest expiring package, or null when every active package never expires. */
export function workbuddyCreditEarliest(row: WorkBuddyCreditDetail): WorkBuddyCreditPackage | null {
  let earliest: WorkBuddyCreditPackage | null = null;
  for (const item of row.packages) {
    if (typeof item.expiresAt !== 'number' || !Number.isFinite(item.expiresAt) || item.expiresAt <= 0) continue;
    if (earliest === null || item.expiresAt < earliest.expiresAt!) earliest = item;
  }
  return earliest;
}

function workbuddyFullDateLabel(until: number): string {
  const date = new Date(until * 1000);
  return (
    date.getFullYear() +
    '-' + pad(date.getMonth() + 1) +
    '-' + pad(date.getDate()) +
    ' ' + pad(date.getHours()) +
    ':' + pad(date.getMinutes())
  );
}

/**
 * "2027-01-07 05:44（17 天后）" for an expiry epoch. The relative part is
 * measured from `checkedAt` (the snapshot time), so a cached result does not
 * silently turn into a different countdown after the phone sits idle for a day.
 */
export function workbuddyCreditExpiryLabel(expiresAt: number | null | undefined, checkedAt: number): string {
  if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt) || expiresAt <= 0) return '不过期';
  const at = workbuddyFullDateLabel(expiresAt);
  const seconds = expiresAt - checkedAt / 1000;
  if (seconds <= 0) return at + '（已过期）';
  if (seconds < 86400) return at + '（不到 1 天）';
  return at + '（' + Math.max(1, Math.round(seconds / 86400)) + ' 天后）';
}

export interface WorkBuddyCreditLine {
  kind: 'expiry' | 'never' | 'none';
  amount: number;
  expiresAt: number | null;
}

/** The amount + expiry the phone shows under one account. */
export function workbuddyCreditLine(row: WorkBuddyCreditDetail): WorkBuddyCreditLine {
  const earliest = workbuddyCreditEarliest(row);
  if (earliest !== null) {
    const at = earliest.expiresAt!;
    const amount = row.packages
      .filter((item) => item.expiresAt === at)
      .reduce((sum, item) => sum + item.remain, 0);
    return { kind: 'expiry', amount, expiresAt: at };
  }
  const never = row.packages
    .filter((item) => item.expiresAt === null)
    .reduce((sum, item) => sum + item.remain, 0);
  if (never > 0) return { kind: 'never', amount: never, expiresAt: null };
  return { kind: 'none', amount: 0, expiresAt: null };
}

/**
 * One compact line per account: the nearest expiry (summing packages that
 * expire at the same instant), otherwise the never-expiring remainder.
 */
export function workbuddyCreditAccountText(row: WorkBuddyCreditDetail, checkedAt: number): string {
  const line = workbuddyCreditLine(row);
  if (line.kind === 'expiry') {
    return '最近到期 ' + workbuddyCreditNumber(line.amount) + ' 分 · ' +
      workbuddyCreditExpiryLabel(line.expiresAt, checkedAt);
  }
  if (line.kind === 'never') return '不过期 ' + workbuddyCreditNumber(line.amount) + ' 分';
  return '没有到期包';
}

export interface WorkBuddyCreditSummary {
  accounts: number;
  ok: number;
  remain: number;
  /** Remaining credits that expire within 30 days of `checkedAt`. */
  soon: number;
}

/** Totals for the credit card header; failed accounts are left out. */
export function workbuddyCreditSummary(
  credits: WorkBuddyCreditDetail[] | undefined,
  checkedAt: number
): WorkBuddyCreditSummary {
  const rows = credits ?? [];
  const checkedSeconds = checkedAt / 1000;
  const soonLimit = checkedSeconds + 30 * 86400;
  let ok = 0;
  let remain = 0;
  let soon = 0;
  for (const row of rows) {
    if (row.error !== undefined) continue;
    ok += 1;
    if (Number.isFinite(row.remain)) remain += row.remain;
    for (const item of row.packages) {
      if (
        typeof item.expiresAt === 'number' &&
        Number.isFinite(item.expiresAt) &&
        item.expiresAt > checkedSeconds &&
        item.expiresAt <= soonLimit
      ) {
        soon += item.remain;
      }
    }
  }
  return { accounts: rows.length, ok, remain, soon };
}

export type WorkBuddyCreditSortKey = 'realm' | 'expiry' | 'credits';
export type WorkBuddyCreditSortOrder = 'asc' | 'desc';

export interface WorkBuddyCreditSort {
  key: WorkBuddyCreditSortKey;
  order: WorkBuddyCreditSortOrder;
}

/** 默认：国内前国外后算正序。 */
export const WORKBUDDY_CREDIT_SORT_DEFAULT: WorkBuddyCreditSort = { key: 'realm', order: 'asc' };

function creditRealmRank(realm: string | undefined): number {
  if (realm === 'cn') return 0;
  if (realm === 'intl') return 1;
  return 2;
}

/**
 * Sort the credit rows. Failed accounts always stay last; an account with no
 * expiring package stays last for the expiry key in both directions. Ties keep
 * the host's original order (the gateway's account order).
 */
export function workbuddyCreditSort(
  credits: WorkBuddyCreditDetail[],
  sort: WorkBuddyCreditSort
): WorkBuddyCreditDetail[] {
  const direction = sort.order === 'desc' ? -1 : 1;
  return credits
    .map((row, index) => ({ row, index }))
    .sort((leftEntry, rightEntry) => {
      const left = leftEntry.row;
      const right = rightEntry.row;
      const leftFailed = left.error !== undefined;
      const rightFailed = right.error !== undefined;
      if (leftFailed !== rightFailed) return leftFailed ? 1 : -1;
      if (leftFailed && rightFailed) return leftEntry.index - rightEntry.index;
      let result = 0;
      if (sort.key === 'realm') {
        result = creditRealmRank(left.realm) - creditRealmRank(right.realm);
      } else if (sort.key === 'expiry') {
        const leftAt = workbuddyCreditEarliest(left)?.expiresAt ?? null;
        const rightAt = workbuddyCreditEarliest(right)?.expiresAt ?? null;
        if (leftAt === null && rightAt !== null) return 1;
        if (leftAt !== null && rightAt === null) return -1;
        if (leftAt !== null && rightAt !== null) result = leftAt - rightAt;
      } else {
        result = left.remain - right.remain;
      }
      if (result !== 0) return result * direction;
      return leftEntry.index - rightEntry.index;
    })
    .map((entry) => entry.row);
}
