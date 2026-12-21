/**
 * Unit tests for slash-command parsing (lib/commands.ts).
 *
 * Run: node --test src/lib/__tests__/commands.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  commandCopy,
  commandDraftFor,
  commandNameOf,
  isSendableCommand,
  localizeCommandOutcome,
  matchCommand,
  readCommandCatalog,
  suggestCommands,
} from '../commands.ts';
import type { CommandDescriptor } from '../types.ts';

const compact: CommandDescriptor = { name: 'compact', description: '压缩上下文' };
const permission: CommandDescriptor = { name: 'permission', description: '切换权限预设', hint: 'preset' };
const goal: CommandDescriptor = { name: 'goal', description: '设定长期目标' };
const catalog = [compact, permission, goal];

test('only single-line bare names count as a command', () => {
  assert.equal(commandNameOf('/compact'), 'compact');
  assert.equal(commandNameOf('  /Compact  '), 'compact');
  assert.equal(commandNameOf('/permission danger-full-access'), 'permission');
  // A path is not a command, and neither is prose or an empty line.
  assert.equal(commandNameOf('/usr/bin/node 是什么'), undefined);
  assert.equal(commandNameOf('/'), undefined);
  assert.equal(commandNameOf('/ compact'), undefined);
  assert.equal(commandNameOf('压缩上下文'), undefined);
  assert.equal(commandNameOf('/compact\n再来一行'), undefined);
  assert.equal(commandNameOf(''), undefined);
});

test('matchCommand resolves a typed name against the catalog', () => {
  assert.equal(matchCommand('/compact', catalog), compact);
  assert.equal(matchCommand('/COMPACT', catalog), compact);
  assert.equal(matchCommand('/permission danger-full-access', catalog), permission);
  // Not in the catalog, not a command line, or nothing loaded: send as a prompt.
  assert.equal(matchCommand('/nope', catalog), undefined);
  assert.equal(matchCommand('/compact', []), undefined);
  assert.equal(matchCommand('/compact', undefined), undefined);
  assert.equal(matchCommand('hello', catalog), undefined);
});

test('suggestCommands lists prefixes until the arguments begin', () => {
  assert.deepEqual(suggestCommands('/', catalog), catalog);
  assert.deepEqual(suggestCommands('/c', catalog), [compact]);
  assert.deepEqual(suggestCommands('/co', catalog), [compact]);
  assert.deepEqual(suggestCommands('/zz', catalog), []);
  // A space means the name is settled and the user is typing the input.
  assert.deepEqual(suggestCommands('/compact ', catalog), []);
  assert.deepEqual(suggestCommands('/permission d', catalog), []);
  // Plain text, a second line, or a missing catalog never opens the list.
  assert.deepEqual(suggestCommands('c', catalog), []);
  assert.deepEqual(suggestCommands('/c', undefined), []);
  assert.deepEqual(suggestCommands('/c\n/c', catalog), []);
  assert.equal(suggestCommands('/', Array.from({ length: 20 }, (_, i) => ({ name: 'c' + i, description: '' }))).length, 8);
});

test('commandDraftFor leaves room for arguments only when the command takes them', () => {
  assert.equal(commandDraftFor(compact), '/compact');
  assert.equal(commandDraftFor(permission), '/permission ');
  assert.equal(commandDraftFor({ name: 'x', description: '', hint: null }), '/x');
  assert.equal(commandDraftFor({ name: 'y', description: '' }), '/y');
});

test('commandCopy speaks Chinese for the host built-ins and keeps the rest', () => {
  // DSH describes its own commands in English; the app owns the Chinese wording.
  assert.deepEqual(commandCopy(permission), { label: '切换权限预设' });
  assert.deepEqual(commandCopy({ ...compact, description: 'Compact older conversation history' }), {
    label: '压缩较早的对话历史',
  });
  assert.deepEqual(commandCopy({ name: 'COMPACT', description: 'Compact older conversation history' }), {
    label: '压缩较早的对话历史',
  });
  // Commands this build does not know (another plugin, a newer DSH) stay legible.
  assert.deepEqual(commandCopy({ name: 'focus', description: 'Narrow the context', hint: '<topic>' }), {
    label: 'Narrow the context',
    hint: '<topic>',
  });
  assert.deepEqual(commandCopy({ name: 'blank', description: '   ' }), { label: 'DSH 指令' });
});

test('localizeCommandOutcome translates the messages DSH documents', () => {
  // Captured from a live host (plugin 0.3.10, DSH 0.2.1-rc.3).
  assert.equal(localizeCommandOutcome('No compactable history yet.'), '暂无可压缩的历史。');
  assert.equal(localizeCommandOutcome('Compacted 4 history items (~698 tokens).'), '已压缩 4 条历史（约 698 tokens）。');
  assert.equal(localizeCommandOutcome('preset danger-full-access'), '权限预设：danger-full-access');
  assert.equal(
    localizeCommandOutcome('current preset danger-full-access (available: read-only, workspace-write, danger-full-access)'),
    '当前权限预设：danger-full-access（可选：read-only、workspace-write、danger-full-access）',
  );
  assert.equal(
    localizeCommandOutcome('unknown preset "nope" (available: read-only, workspace-write)'),
    '未知预设「nope」（可选：read-only、workspace-write）',
  );
  assert.equal(
    localizeCommandOutcome('Compaction is unavailable because this process has an active compaction, or the agent is not idle.'),
    '正在压缩或本轮还没结束，现在不能压缩上下文。',
  );
  assert.equal(localizeCommandOutcome('Usage: /compact (no arguments)'), '用法：/compact（不接受参数）');
  assert.equal(localizeCommandOutcome('Plan mode on. Use /plan off to leave.'), '已进入计划模式，用 /plan off 退出。');
  assert.equal(localizeCommandOutcome('Session log download requested.'), '已请求下载会话日志。');
  assert.equal(
    localizeCommandOutcome('Feedback recorded for session session-x\nAnonymous user: 62526f09-d5bf.'),
    '已记录反馈，会话 session-x\n匿名用户：62526f09-d5bf。',
  );
});

test('localizeCommandOutcome renders the /goal status block in Chinese', () => {
  const block = [
    'Goal created',
    'Status: active',
    'Objective: 自检目标（可删）',
    'Rounds: 0/256',
    'Activation: armed',
    '',
    'Commands: /goal edit <objective>, /goal pause, /goal clear',
  ].join('\n');
  assert.equal(
    localizeCommandOutcome(block),
    [
      '已创建目标',
      '状态：进行中',
      '目标：自检目标（可删）',
      '轮次：0/256',
      '自动续跑：已启用',
      '',
      '可用：/goal edit <目标>、/goal pause、/goal clear',
    ].join('\n'),
  );
  assert.equal(
    localizeCommandOutcome('No goal is currently set.\nUsage: /goal [<objective>|clear|edit <objective>|pause|resume]'),
    '当前没有设置目标。\n用法：/goal <目标>、/goal clear、/goal edit <目标>、/goal pause、/goal resume',
  );
  assert.equal(localizeCommandOutcome('Goal cleared.'), '目标已清除。');
});

test('localizeCommandOutcome passes unknown text through untouched', () => {
  // Errors from another plugin, or a message a newer DSH introduces, stay legible.
  const raw = 'Cannot compact while a turn is running.';
  assert.equal(localizeCommandOutcome(raw), raw);
  assert.equal(localizeCommandOutcome(''), '');
  assert.equal(localizeCommandOutcome('已完成'), '已完成');
  assert.equal(localizeCommandOutcome('/usr/local/bin 不存在'), '/usr/local/bin 不存在');
});

test('readCommandCatalog keeps well-formed rows and drops the rest', () => {
  assert.deepEqual(readCommandCatalog(undefined), []);
  assert.deepEqual(readCommandCatalog({}), []);
  assert.deepEqual(
    readCommandCatalog([
      { name: '/compact', description: '压缩上下文' },
      { name: 'permission', description: '切换', hint: 'preset', acceptsAttachments: true },
      { description: 'no name' },
      { name: '   ' },
      null,
      42,
    ]),
    [
      { name: 'compact', description: '压缩上下文' },
      { name: 'permission', description: '切换', hint: 'preset', acceptsAttachments: true },
    ],
  );
  // Unknown extra fields are ignored, not forwarded.
  assert.deepEqual(readCommandCatalog([{ name: 'x', description: 'd', secret: 1 }]), [
    { name: 'x', description: 'd' },
  ]);
});

test('isSendableCommand guards the line length the host enforces', () => {
  assert.equal(isSendableCommand('/compact'), true);
  assert.equal(isSendableCommand('/'), false);
  assert.equal(isSendableCommand('/x ' + 'a'.repeat(10)), true);
  assert.equal(isSendableCommand('/x ' + 'a'.repeat(5000)), false);
});
