import assert from 'node:assert/strict';
import { test } from 'node:test';

import { formatPanelDay, panelStatusRows } from '../panel.ts';
import type { PanelSummary } from '../types.ts';

const NOW = Date.parse('2026-11-26T13:00:00+08:00');

test('a healthy panel shows account count and credential expiry', () => {
  const panel: PanelSummary = {
    reachable: true,
    accounts: 2,
    accountsReady: 2,
    realm: 'cn',
    expiresAt: Date.parse('2026-12-23T00:00:00+08:00'),
    passwordRequired: true,
    passwordIsDefault: false,
    apiKeySet: false,
  };
  assert.deepEqual(panelStatusRows(panel, NOW), [
    { label: '账号', value: '2 个 · cn' },
    { label: '凭据到期', value: '2026-12-23' },
  ]);
});

test('partly ready accounts and an expired credential are called out', () => {
  const panel: PanelSummary = {
    reachable: true,
    accounts: 3,
    accountsReady: 1,
    expiresAt: NOW - 1000,
  };
  assert.deepEqual(panelStatusRows(panel, NOW), [
    { label: '账号', value: '3 个（1 就绪）' },
    { label: '凭据到期', value: '已过期' },
  ]);
});

test('panel password is only mentioned when it needs attention', () => {
  const base: PanelSummary = { reachable: true };
  assert.deepEqual(panelStatusRows({ ...base, passwordRequired: false }, NOW), [
    { label: '面板密码', value: '未设置' },
  ]);
  assert.deepEqual(panelStatusRows({ ...base, passwordRequired: true, passwordIsDefault: true }, NOW), [
    { label: '面板密码', value: '仍是默认 admin' },
  ]);
  assert.deepEqual(panelStatusRows({ ...base, passwordRequired: true, passwordIsDefault: false }, NOW), []);
});

test('an unreachable or unknown panel contributes no rows', () => {
  assert.deepEqual(panelStatusRows(undefined, NOW), []);
  assert.deepEqual(panelStatusRows({ reachable: false }, NOW), []);
});

test('formatPanelDay renders the local calendar day', () => {
  assert.equal(formatPanelDay(Date.parse('2026-12-23T00:00:00+08:00')), '2026-12-23');
  assert.equal(formatPanelDay(Date.parse('2027-01-05T09:30:00+08:00')), '2027-01-05');
});
