import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  workbuddyAccountText,
  workbuddyCheckedAt,
  workbuddyCheckedAtLabel,
  workbuddyCreditAccountText,
  workbuddyCreditExpiryLabel,
  workbuddyCreditLine,
  workbuddyCreditNumber,
  workbuddyCreditSort,
  workbuddyCreditSummary,
  workbuddyDuration,
  workbuddyHasCreditDetails,
  workbuddyHasModelDetails,
  workbuddyItemValue,
  workbuddyModelStatus,
  workbuddyOverallLabel,
  workbuddyRealmLabel,
  workbuddyRowState,
  workbuddyRows,
  workbuddyUntilLabel,
  WORKBUDDY_CREDIT_SORT_DEFAULT,
} from '../workbuddy.ts';
import type {
  WorkBuddyCheck,
  WorkBuddyCheckItem,
  WorkBuddyCreditDetail,
  WorkBuddyModelDetail,
} from '../types.ts';

const CHECK: WorkBuddyCheck = {
  ok: false,
  checkedAt: Date.parse('2026-12-07T10:31:00+08:00'),
  mode: 'panel',
  items: [
    { id: 'gateway', name: '网关在线', ok: true, ms: 23, detail: '7 个账号 / 7 就绪 / cn' },
    { id: 'models', name: '模型目录', ok: true, ms: 128, detail: '24 个模型' },
    { id: 'login', name: '面板登录', ok: false, ms: 401, detail: '401 密码错误' },
    { id: 'accounts', name: '账号列表', ok: null, ms: 0, detail: '登录失败，已跳过' },
    { id: 'availability', name: '模型可用', ok: null, ms: 0, detail: '输入面板密码后查看' },
  ],
};

test('maps the five check rows with stable labels and tabular-friendly values', () => {
  assert.deepEqual(workbuddyRows(CHECK), [
    { id: 'gateway', label: '网关在线', state: 'ok', value: '7 个账号 / 7 就绪 / cn · 23 ms' },
    { id: 'models', label: '模型目录', state: 'ok', value: '24 个模型 · 128 ms' },
    { id: 'login', label: '面板登录', state: 'fail', value: '401 密码错误 · 401 ms' },
    { id: 'accounts', label: '账号列表', state: 'skip', value: '登录失败，已跳过' },
    { id: 'availability', label: '模型可用', state: 'skip', value: '输入面板密码后查看' },
  ]);
});

test('an unknown id keeps the host name instead of inventing a label', () => {
  const item: WorkBuddyCheckItem = { id: 'future', name: '未来检查', ok: true, ms: 1, detail: 'ok' };
  assert.deepEqual(workbuddyRows({ ...CHECK, items: [item] }), [
    { id: 'future', label: '未来检查', state: 'ok', value: 'ok · 1 ms' },
  ]);
});

test('skipped rows never show a millisecond value', () => {
  const item: WorkBuddyCheckItem = { id: 'login', name: '面板登录', ok: null, ms: 0, detail: '未输入面板密码' };
  assert.equal(workbuddyItemValue(item), '未输入面板密码');
  assert.equal(workbuddyRowState(item), 'skip');
});

test('a skipped row with no detail still says it was skipped', () => {
  const item: WorkBuddyCheckItem = { id: 'accounts', name: '账号列表', ok: null, detail: '' };
  assert.equal(workbuddyItemValue(item), '已跳过');
});

test('checkedAt renders the local clock and an empty check renders an em dash', () => {
  assert.equal(workbuddyCheckedAt(CHECK), '10:31');
  assert.equal(workbuddyCheckedAt(undefined), '—');
  assert.equal(workbuddyOverallLabel(CHECK), '有未通过项');
  assert.equal(workbuddyOverallLabel({ ...CHECK, ok: true }), '全部通过');
  assert.equal(workbuddyOverallLabel({ ...CHECK, ok: true, mode: 'public' }), '公开检查通过');
  assert.equal(workbuddyOverallLabel(undefined), '');
});

test('the footer time is a full date, so a cached result cannot be mistaken for today', () => {
  const check = { ...CHECK, checkedAt: Date.parse('2026-12-07T10:31:00+08:00') };
  assert.equal(workbuddyCheckedAtLabel(check), '2026-12-07 10:31');
  assert.equal(workbuddyCheckedAtLabel(undefined), '—');
});

test('no check means no rows', () => {
  assert.deepEqual(workbuddyRows(undefined), []);
});

test('durations read as minutes, hours and days; zero is omitted', () => {
  assert.equal(workbuddyDuration(884), '14 分 44 秒');
  assert.equal(workbuddyDuration(3660), '1 小时 1 分');
  assert.equal(workbuddyDuration(90000), '1 天 1 小时');
  assert.equal(workbuddyDuration(0), '');
  assert.equal(workbuddyDuration(undefined), '');
});

test('a model with cooling accounts is usable but says so; a blocked model shows its status', () => {
  const base: WorkBuddyModelDetail = {
    model: 'm1',
    ready: true,
    usable: 6,
    total: 7,
    status: '可用',
    until: 1796611587,
    remaining: 600,
    detail: [{ name: 'beta', status: '模型限流', until: 1796611587, remaining: 600 }],
  };
  assert.equal(workbuddyModelStatus(base), '可用（部分账号限流）');
  assert.equal(workbuddyModelStatus({ ...base, ready: false, usable: 0, status: '冷却' }), '冷却');
  assert.equal(workbuddyModelStatus({ ...base, detail: [], remaining: 0 }), '可用');
});

test('only plugin 0.3.33+ is known to return model detail', () => {
  assert.equal(workbuddyHasModelDetails('0.3.32'), false);
  assert.equal(workbuddyHasModelDetails('0.3.33'), true);
  assert.equal(workbuddyHasModelDetails('0.4.0'), true);
  assert.equal(workbuddyHasModelDetails('1.0.0'), true);
  assert.equal(workbuddyHasModelDetails(undefined), false);
  assert.equal(workbuddyHasModelDetails('unknown'), false);
});

test('only plugin 0.3.36+ is known to return credit detail', () => {
  assert.equal(workbuddyHasCreditDetails('0.3.35'), false);
  assert.equal(workbuddyHasCreditDetails('0.3.36'), true);
  assert.equal(workbuddyHasCreditDetails('0.4.0'), true);
  assert.equal(workbuddyHasCreditDetails('1.0.0'), true);
  assert.equal(workbuddyHasCreditDetails(undefined), false);
  assert.equal(workbuddyHasCreditDetails('unknown'), false);
});

test('credit numbers keep two decimals, drop trailing zeros, and group thousands', () => {
  assert.equal(workbuddyCreditNumber(9113.66), '9,113.66');
  assert.equal(workbuddyCreditNumber(470), '470');
  assert.equal(workbuddyCreditNumber(470.5), '470.5');
  assert.equal(workbuddyCreditNumber(0.05), '0.05');
  assert.equal(workbuddyCreditNumber(0), '0');
  assert.equal(workbuddyCreditNumber(undefined), '—');
});

test('credit expiry labels are measured from the check time', () => {
  const checkedAt = Date.parse('2026-12-20T22:08:00+08:00');
  const expiry = Date.parse('2027-01-07T05:44:41+08:00') / 1000;
  assert.equal(workbuddyCreditExpiryLabel(expiry, checkedAt), '2027-01-07 05:44（17 天后）');
  assert.equal(workbuddyCreditExpiryLabel(checkedAt / 1000 - 1, checkedAt), '2026-12-20 22:07（已过期）');
  assert.equal(workbuddyCreditExpiryLabel(checkedAt / 1000 + 3600, checkedAt), '2026-12-20 23:08（不到 1 天）');
  assert.equal(workbuddyCreditExpiryLabel(null, checkedAt), '不过期');
});

test('an account line shows the nearest expiry and sums packages expiring together', () => {
  const checkedAt = Date.parse('2026-12-20T22:08:00+08:00');
  const expiry = Date.parse('2027-01-07T05:44:41+08:00') / 1000;
  const row: WorkBuddyCreditDetail = {
    name: 'alpha',
    remain: 500,
    size: 530,
    used: 30,
    updatedAt: checkedAt / 1000,
    packages: [
      { name: 'Bonus Pack', remain: 30, expiresAt: expiry },
      { name: 'Bonus Pack', remain: 20, expiresAt: expiry },
      { name: 'Free Plan', remain: 450, expiresAt: null },
    ],
  };
  assert.deepEqual(workbuddyCreditLine(row), {
    kind: 'expiry',
    amount: 50,
    expiresAt: expiry,
  });
  assert.equal(workbuddyCreditAccountText(row, checkedAt), '最近到期 50 分 · 2027-01-07 05:44（17 天后）');
  assert.equal(
    workbuddyCreditAccountText({ ...row, packages: [{ name: 'Free Plan', remain: 450, expiresAt: null }] }, checkedAt),
    '不过期 450 分'
  );
});

test('realm labels cover the two gateway catalogues', () => {
  assert.equal(workbuddyRealmLabel('cn'), '国内版');
  assert.equal(workbuddyRealmLabel('intl'), '国际版');
  assert.equal(workbuddyRealmLabel(undefined), '');
});

test('credit rows sort by realm, expiry and amount, with the requested direction', () => {
  const checkedAt = Date.parse('2026-12-20T22:08:00+08:00');
  const row = (
    name: string,
    realm: string,
    remain: number,
    expiresAt: number | null,
    error?: string
  ): WorkBuddyCreditDetail => ({
    name,
    realm,
    remain,
    size: remain,
    used: 0,
    updatedAt: checkedAt / 1000,
    packages: [{ name: 'pack', remain, expiresAt }],
    ...(error === undefined ? {} : { error }),
  });
  const rows = [
    row('intl-a', 'intl', 100, 300),
    row('cn-b', 'cn', 50, 200),
    row('cn-a', 'cn', 500, 100),
    row('never', 'intl', 20, null),
    row('error', 'cn', 0, null, '上游超时'),
  ];
  const names = (sort: { key: 'realm' | 'expiry' | 'credits'; order: 'asc' | 'desc' }) =>
    workbuddyCreditSort(rows, sort).map((item) => item.name);
  assert.deepEqual(WORKBUDDY_CREDIT_SORT_DEFAULT, { key: 'realm', order: 'asc' });
  assert.deepEqual(names({ key: 'realm', order: 'asc' }), ['cn-b', 'cn-a', 'intl-a', 'never', 'error']);
  assert.deepEqual(names({ key: 'realm', order: 'desc' }), ['intl-a', 'never', 'cn-b', 'cn-a', 'error']);
  assert.deepEqual(names({ key: 'expiry', order: 'asc' }), ['cn-a', 'cn-b', 'intl-a', 'never', 'error']);
  assert.deepEqual(names({ key: 'expiry', order: 'desc' }), ['intl-a', 'cn-b', 'cn-a', 'never', 'error']);
  assert.deepEqual(names({ key: 'credits', order: 'asc' }), ['never', 'cn-b', 'intl-a', 'cn-a', 'error']);
  assert.deepEqual(names({ key: 'credits', order: 'desc' }), ['cn-a', 'intl-a', 'cn-b', 'never', 'error']);
});

test('the credit summary leaves failed accounts out and counts 30-day expiries', () => {
  const checkedAt = Date.parse('2026-12-20T22:08:00+08:00');
  const expiry = Date.parse('2027-01-07T05:44:41+08:00') / 1000;
  const rows: WorkBuddyCreditDetail[] = [
    {
      name: 'alpha',
      remain: 470,
      size: 500,
      used: 30,
      updatedAt: checkedAt / 1000,
      packages: [
        { name: 'Bonus Pack', remain: 30, expiresAt: expiry },
        { name: 'Free Plan', remain: 440, expiresAt: null },
      ],
    },
    {
      name: 'broken',
      remain: 0,
      size: 0,
      used: 0,
      updatedAt: null,
      packages: [],
      error: '上游超时',
    },
  ];
  assert.deepEqual(workbuddyCreditSummary(rows, checkedAt), {
    accounts: 2,
    ok: 1,
    remain: 470,
    soon: 30,
  });
  assert.deepEqual(workbuddyCreditSummary(undefined, checkedAt), {
    accounts: 0,
    ok: 0,
    remain: 0,
    soon: 0,
  });
});

test('account text appends the recovery time and the exact clock when known', () => {
  const until = Date.parse('2026-12-07T11:44:00+08:00') / 1000;
  assert.equal(
    workbuddyAccountText({ name: 'beta', status: '模型限流', until, remaining: 600 }),
    '模型限流 · 10 分 0 秒后恢复（12-07 11:44）',
  );
  assert.equal(
    workbuddyAccountText({ name: 'disabled', status: '已禁用', until: null, remaining: 0 }),
    '已禁用',
  );
  // 只有恢复时刻、没有剩余秒数时也要把时刻写出来。
  assert.equal(
    workbuddyAccountText({ name: 'x', status: '模型限流', until, remaining: 0 }),
    '模型限流（12-07 11:44）',
  );
});

test('until seconds render as a local month-day clock', () => {
  assert.equal(workbuddyUntilLabel(Date.parse('2026-12-08T10:59:00+08:00') / 1000), '12-08 10:59');
  assert.equal(workbuddyUntilLabel(null), '');
  assert.equal(workbuddyUntilLabel(0), '');
});
