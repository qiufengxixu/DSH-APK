/**
 * link-label：线路的「具体名字」。
 *
 * 用户 2026-12-05：公网不要写「公网」，要写具体是哪家（他的是樱花 frp）；
 * 而且以后接别的穿透方式也不能出问题。所以这里把已知服务列成表，
 * 认不出来就老实写「公网」，并对各种地址形状做健壮性检查。
 *
 * Run: node --test src/lib/__tests__/link-label.test.ts
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { originLineName, publicLineName, publicProvider } from '../link-label.ts';

test('the user’s current public entry is named 樱花 frp', () => {
  assert.equal(publicLineName('https://dev.u00000.nyat.app:29191'), '樱花 frp');
  assert.equal(publicProvider('https://dev.u00000.nyat.app:29191').id, 'sakurafrp');
  // 樱花 frp 的其它正式域名后缀
  assert.equal(publicLineName('https://abc.natfrp.com'), '樱花 frp');
  assert.equal(publicLineName('https://abc.freefrp.net'), '樱花 frp');
});

test('other tunnel services are recognised instead of saying 公网', () => {
  assert.equal(publicLineName('https://abc-def.trycloudflare.com'), 'Cloudflare 隧道');
  assert.equal(publicLineName('https://ab12.ngrok-free.app'), 'ngrok');
  assert.equal(publicLineName('https://ab12.ngrok.io'), 'ngrok');
  assert.equal(publicLineName('https://ab12.cpolar.top'), 'cpolar');
  assert.equal(publicLineName('https://ab12.lhr.life'), 'localhost.run');
  assert.equal(publicLineName('https://ab12.natapp.cc'), 'natapp');
});

test('an unknown domain is honestly called 公网 (never a guess)', () => {
  assert.equal(publicLineName('https://dsh.example.com'), '公网');
  assert.equal(publicLineName('https://my-own-server.example.org:8443'), '公网');
  assert.equal(publicProvider('https://dsh.example.com').id, 'public');
});

test('originLineName covers every kind, including future ones', () => {
  assert.equal(originLineName('lan', 'http://192.168.1.4:8790'), '局域网');
  assert.equal(originLineName('lan', 'http://[fd00::1]:8790'), '局域网');
  assert.equal(originLineName('loopback', 'http://127.0.0.1:8790'), '本机');
  assert.equal(originLineName('overlay', 'http://100.100.163.121:8790'), 'Tailscale');
  assert.equal(originLineName('overlay', 'https://phone.tailnet-abc.ts.net'), 'Tailscale');
  assert.equal(originLineName('public', 'https://dev.u00000.nyat.app:29191'), '樱花 frp');
  assert.equal(originLineName('public', ''), '公网');
});

test('weird addresses never throw and never come back blank', () => {
  const samples = [
    '', '   ', 'not a url', 'http://', 'https://', 'HTTP://192.168.1.4:8790',
    'http://192.168.1.4:8790/', 'https://DEV.U00000.NYAT.APP:29191/path',
    'http://[fd00::1]:8790', 'http://localhost:8790', 'ws://x.trycloudflare.com',
  ];
  for (const sample of samples) {
    const name = publicLineName(sample);
    assert.equal(typeof name, 'string');
    assert.ok(name.length > 0, 'no blank label for ' + JSON.stringify(sample));
  }
  // 大小写不敏感：域名一律按小写比对。
  assert.equal(publicLineName('https://DEV.U00000.NYAT.APP:29191'), '樱花 frp');
});

test('a lookalike domain is not mistaken for a tunnel', () => {
  // 只有「就是该后缀」才算：nyat.app.example.com 不是樱花 frp。
  assert.equal(publicLineName('https://nyat.app.example.com'), '公网');
  assert.equal(publicLineName('https://sakura.nyat.app.example.com'), '公网');
});
