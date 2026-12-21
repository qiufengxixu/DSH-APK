/**
 * Unit tests for the two account cards' wording (lib/account.ts).
 *
 * Run: node --test src/lib/__tests__/account-rows.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { accountHint, accountRows, formatWallets } from '../account.ts';
import type { AccountInfo } from '../types.ts';

function info(overrides: Partial<AccountInfo> = {}): AccountInfo {
  return {
    available: true,
    signedIn: true,
    profile: { name: '张三', contact: 'z***@example.com', avatarUrl: null },
    balances: [{ currency: 'CNY', balance: '12.34' }],
    bonusWallets: [{ currency: 'CNY', balance: '0.00' }],
    links: null,
    checkedAt: 1,
    ...overrides,
  };
}

test('wallets are printed with their currency sign', () => {
  assert.equal(formatWallets([{ currency: 'CNY', balance: '12.34' }]), '¥12.34');
  assert.equal(formatWallets([{ currency: 'USD', balance: '3.00' }]), '$3.00');
  assert.equal(
    formatWallets([{ currency: 'CNY', balance: '1.00' }, { currency: 'USD', balance: '2.00' }]),
    '¥1.00 · $2.00',
  );
  assert.equal(formatWallets([{ currency: 'EUR', balance: '5.00' }]), '5.00 EUR');
  assert.equal(formatWallets([]), undefined);
  assert.equal(formatWallets(null), undefined);
  assert.equal(formatWallets(undefined), undefined);
});

test('a signed-in account shows name, contact, balance and bonus', () => {
  const rows = accountRows(info());
  assert.deepEqual(rows.map((row) => row.label), ['状态', '名称', '账号', '余额', '赠送余额']);
  assert.equal(rows[0]?.value, '已登录');
  assert.equal(rows[3]?.value, '¥12.34');
  assert.equal(rows[4]?.value, '¥0.00');
});

test('signed out, unsupported and loading each get a readable row', () => {
  assert.deepEqual(accountRows(undefined), [{ label: '状态', value: '读取中' }]);
  assert.deepEqual(accountRows(info({ available: false })), [{ label: '状态', value: '这台电脑没有账号服务' }]);
  assert.deepEqual(accountRows(info({ signedIn: false, profile: null, balances: null })), [
    { label: '状态', value: '未登录' },
  ]);
});

test('a failed wallet read says so instead of showing nothing', () => {
  const failed = accountRows(info({ balances: null, bonusWallets: null, error: 'balance-failed' }));
  assert.equal(failed.find((row) => row.label === '余额')?.value, '读取失败');
  const timedOut = accountRows(info({ balances: null, error: 'balance-timeout' }));
  assert.equal(timedOut.find((row) => row.label === '余额')?.value, '读取超时');
});

test('the hint explains what is missing without sounding like an error', () => {
  assert.match(accountHint(undefined), /正在向电脑查询/);
  assert.match(accountHint(info({ available: false })), /没有加载账号插件/);
  assert.match(accountHint(info({ signedIn: false })), /未登录账号/);
  assert.match(accountHint(info({ balances: null, error: 'balance-timeout' })), /余额未取到/);
  assert.match(accountHint(info()), /只读/);
});
