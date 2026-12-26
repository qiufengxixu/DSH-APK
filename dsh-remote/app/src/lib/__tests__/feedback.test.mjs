import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  BILIBILI_SPACE_URL,
  BILIBILI_UID,
  FEEDBACK_CHANNELS,
  GITHUB_NEW_ISSUE_URL,
  QQ_EMAIL,
  buildFeedbackDiagnostics,
  buildFeedbackMailto,
  feedbackChannelUrl,
  feedbackCopyText,
} from '../feedback.ts';

const INPUT = {
  appVersion: '0.5.30',
  pluginVersion: '0.3.50',
  dshVersion: '0.3.0',
  androidVersion: 35,
  deviceBrand: 'Xiaomi',
  deviceModel: '23127PN0CC',
  linkVia: 'lan',
};

test('diagnostics include every version field, the phone and the link, in a stable order', () => {
  assert.equal(
    buildFeedbackDiagnostics(INPUT),
    [
      '### 环境信息',
      '- App 版本：0.5.30',
      '- 电脑插件版本：0.3.50',
      '- DSH 版本：0.3.0',
      '- 手机：Android 15（Xiaomi 23127PN0CC）',
      '- 连接方式：局域网',
    ].join('\n'),
  );
});

test('diagnostics omit what is unknown and never include tokens, pairing codes or addresses', () => {
  const text = buildFeedbackDiagnostics({
    ...INPUT,
    androidVersion: undefined,
    deviceBrand: undefined,
    deviceModel: undefined,
    linkVia: undefined,
    // 额外字段即便被传进来也不该出现在文本里（输入类型里本来也没有这些字段）。
    token: 'SECRET-TOKEN',
    pairingCode: '123456',
    baseUrl: 'http://192.168.1.20:8790',
    deviceToken: 'device-secret',
  });
  assert.match(text, /- App 版本：0\.5\.30/);
  assert.doesNotMatch(text, /手机：/);
  assert.doesNotMatch(text, /连接方式：/);
  for (const secret of ['SECRET-TOKEN', '123456', '192.168.1.20', 'device-secret', 'http://', 'token', '配对码']) {
    assert.equal(text.includes(secret), false, 'diagnostics leaked ' + secret);
  }
});

test('connection method is named only when it can be determined', () => {
  assert.match(buildFeedbackDiagnostics({ ...INPUT, linkVia: 'tailscale' }), /- 连接方式：Tailscale/);
  assert.match(buildFeedbackDiagnostics({ ...INPUT, linkVia: 'loopback' }), /- 连接方式：本机/);
  assert.match(
    buildFeedbackDiagnostics({ ...INPUT, linkVia: 'public', publicLine: '樱花 frp' }),
    /- 连接方式：樱花 frp/,
  );
  assert.doesNotMatch(buildFeedbackDiagnostics({ ...INPUT, linkVia: 'mystery' }), /连接方式/);
});

test('feedback channels are ordered bilibili → qq-email → github', () => {
  assert.deepEqual(FEEDBACK_CHANNELS.map((channel) => channel.id), ['bilibili', 'qq-email', 'github']);
  assert.deepEqual(FEEDBACK_CHANNELS.map((channel) => channel.label), ['B 站私信', 'QQ 邮箱', 'GitHub Issues']);
  assert.equal(BILIBILI_UID, '109438741');
  assert.equal(BILIBILI_SPACE_URL, 'https://space.bilibili.com/109438741');
  assert.equal(QQ_EMAIL, 'qfxixu@qq.com');
  assert.equal(
    GITHUB_NEW_ISSUE_URL,
    'https://github.com/qiufengxixu/dsh-remote-alt/issues/new?template=bug_report.yml&title=%5BBug%5D%20',
  );
});

test('mailto link encodes the subject and pre-fills the diagnostics as the body', () => {
  const diagnostics = buildFeedbackDiagnostics(INPUT);
  const url = buildFeedbackMailto(diagnostics);
  assert.equal(url.startsWith('mailto:' + QQ_EMAIL + '?'), true);
  assert.equal(url.includes(' '), false);
  assert.equal(url.includes('subject=' + encodeURIComponent('DSH Remote 反馈')), true);
  const params = new URLSearchParams(url.slice(url.indexOf('?') + 1));
  assert.equal(params.get('subject'), 'DSH Remote 反馈');
  assert.equal(params.get('body'), diagnostics);
});

test('each channel opens its own link and copies the matching text', () => {
  const diagnostics = buildFeedbackDiagnostics(INPUT);
  assert.equal(feedbackChannelUrl('bilibili', diagnostics), BILIBILI_SPACE_URL);
  assert.equal(feedbackChannelUrl('qq-email', diagnostics), buildFeedbackMailto(diagnostics));
  assert.equal(feedbackChannelUrl('github', diagnostics), GITHUB_NEW_ISSUE_URL);
  // 点哪个就复制哪个：UID / QQ 邮箱 / GitHub 新建 Issue 的网址。
  assert.equal(feedbackCopyText('bilibili'), BILIBILI_UID);
  assert.equal(feedbackCopyText('qq-email'), QQ_EMAIL);
  assert.equal(feedbackCopyText('github'), GITHUB_NEW_ISSUE_URL);
});
