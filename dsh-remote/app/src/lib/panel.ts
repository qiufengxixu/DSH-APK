/**
 * Wording for the settings card that summarises the host's local web panel.
 * Kept out of the screen so the copy is unit-testable with plain data.
 */
import type { PanelSummary } from './types';

function pad(value: number): string {
  return value < 10 ? '0' + String(value) : String(value);
}

/** Local calendar day of an epoch-ms timestamp, e.g. 2026-12-23. */
export function formatPanelDay(ms: number): string {
  const date = new Date(ms);
  return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate());
}

/**
 * Rows shown under the panel title. Empty when the panel did not answer, so the
 * card degrades to just the entry point instead of showing stale numbers.
 */
export function panelStatusRows(
  panel: PanelSummary | undefined,
  now: number = Date.now(),
): { label: string; value: string }[] {
  if (panel === undefined || panel.reachable !== true) return [];
  const rows: { label: string; value: string }[] = [];
  if (typeof panel.accounts === 'number') {
    const ready = panel.accountsReady;
    const detail = typeof ready === 'number' && ready !== panel.accounts ? '（' + ready + ' 就绪）' : '';
    rows.push({
      label: '账号',
      value: panel.accounts + ' 个' + detail + (panel.realm ? ' · ' + panel.realm : ''),
    });
  }
  if (typeof panel.expiresAt === 'number') {
    rows.push({
      label: '凭据到期',
      value: panel.expiresAt <= now ? '已过期' : formatPanelDay(panel.expiresAt),
    });
  }
  // Only surfaced when it needs attention: a properly configured panel has
  // nothing to say here.
  if (panel.passwordRequired === false) {
    rows.push({ label: '面板密码', value: '未设置' });
  } else if (panel.passwordRequired === true && panel.passwordIsDefault === true) {
    rows.push({ label: '面板密码', value: '仍是默认 admin' });
  }
  return rows;
}
