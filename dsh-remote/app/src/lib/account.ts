/**
 * account.ts - wording for the two account-ish cards in Settings.
 *
 * Two unrelated sources sit next to each other: the DeepSeek account signed in
 * on the host (DSH's own account service) and a host-local dashboard some users
 * run behind it (the panel proxy). Neither is required, so both must be able to
 * say "没有" without looking like a failure.
 *
 * Kept import-free (only `import type`) so `node --test` loads it directly.
 */
import type { AccountInfo } from './types';

export interface AccountRow {
  label: string;
  value: string;
}

const CURRENCY_SIGN: Record<string, string> = { CNY: '¥', USD: '$' };

/** "¥12.34 · $3.00"; undefined when there is nothing to show. */
export function formatWallets(
  wallets: { currency: string; balance: string }[] | null | undefined,
): string | undefined {
  if (!Array.isArray(wallets) || wallets.length === 0) return undefined;
  const parts = wallets
    .filter((wallet) => wallet !== null && typeof wallet === 'object' && typeof wallet.balance === 'string')
    .map((wallet) => {
      const sign = CURRENCY_SIGN[String(wallet.currency).toUpperCase()];
      return sign === undefined ? wallet.balance + ' ' + wallet.currency : sign + wallet.balance;
    });
  return parts.length === 0 ? undefined : parts.join(' · ');
}

/** Rows for the 官方账号 card; always non-empty so the card never looks broken. */
export function accountRows(info: AccountInfo | undefined): AccountRow[] {
  if (info === undefined) return [{ label: '状态', value: '读取中' }];
  if (info.available !== true) return [{ label: '状态', value: '这台电脑没有账号服务' }];
  if (info.signedIn !== true) return [{ label: '状态', value: '未登录' }];

  const rows: AccountRow[] = [{ label: '状态', value: '已登录' }];
  const name = info.profile?.name ?? undefined;
  const contact = info.profile?.contact ?? undefined;
  if (name !== undefined && name.length > 0) rows.push({ label: '名称', value: name });
  if (contact !== undefined && contact.length > 0) rows.push({ label: '账号', value: contact });

  const balance = formatWallets(info.balances);
  rows.push({ label: '余额', value: balance ?? failedLabel(info.error, 'balance') });
  const bonus = formatWallets(info.bonusWallets);
  if (bonus !== undefined && bonus !== balance) rows.push({ label: '赠送余额', value: bonus });
  return rows;
}

function failedLabel(error: string | undefined, kind: 'balance' | 'profile'): string {
  if (error === undefined) return '—';
  if (error === kind + '-failed') return '读取失败';
  if (error === kind + '-timeout') return '读取超时';
  return '—';
}

/** One line under the card that explains what is missing and how to fix it. */
export function accountHint(info: AccountInfo | undefined): string {
  if (info === undefined) return '正在向电脑查询账号状态。';
  if (info.available !== true) {
    return '这台电脑没有加载账号插件。';
  }
  if (info.signedIn !== true) {
    return '电脑上的 DSH 未登录账号，不影响使用。';
  }
  if (info.error === 'balance-failed' || info.error === 'balance-timeout') {
    return '余额未取到，下拉刷新重试。';
  }
  return '只读，不会上传 Key。';
}
