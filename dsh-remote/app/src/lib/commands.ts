/**
 * commands.ts - slash-command parsing for the composer.
 *
 * A draft addresses a command only when it is a single line that starts with
 * `/` and whose first token is a plain name. Everything else — `/usr/bin/node
 * 是什么`, a pasted path, free text — stays an ordinary prompt, exactly like the
 * desktop composer's resolution step. Matching against the host catalog is what
 * decides between "run it" and "send it to the model".
 *
 * Pure and synchronous (no store, no clock), so it is unit tested with
 * node --test (__tests__/commands.test.ts).
 */
import type { CommandDescriptor } from './types';

/** Longest line the host accepts (POST /command caps at 4000). */
export const MAX_COMMAND_LINE = 4000;

/** Command names are plain tokens; anything with a slash or space is a path. */
const NAME_PATTERN = /^[a-z0-9][a-z0-9:_-]*$/i;

/**
 * The command name a draft addresses, lowercased, or undefined when the draft is
 * not a command line. Pass the raw draft: a trailing space still names a command
 * (`/compact `), it just has no arguments yet.
 */
export function commandNameOf(draft: string): string | undefined {
  if (typeof draft !== 'string') return undefined;
  const text = draft.trim();
  if (text.length < 2 || text[0] !== '/') return undefined;
  if (text.includes('\n')) return undefined;
  const [raw] = text.slice(1).split(/\s+/);
  if (raw === undefined || !NAME_PATTERN.test(raw)) return undefined;
  return raw.toLowerCase();
}

/** The catalog entry a draft addresses, or undefined when the host has none. */
export function matchCommand(
  draft: string,
  catalog?: readonly CommandDescriptor[] | null,
): CommandDescriptor | undefined {
  const name = commandNameOf(draft);
  if (name === undefined || !Array.isArray(catalog) || catalog.length === 0) return undefined;
  return catalog.find((entry) => entry.name.toLowerCase() === name);
}

/**
 * Catalog entries to offer while the name is still being typed.
 *
 * Suggestions stop at the first space: from there the user is writing the
 * command's arguments, and the list would only cover the transcript. A blank
 * catalog (an older host, or a failed load) offers nothing.
 */
export function suggestCommands(
  draft: string,
  catalog?: readonly CommandDescriptor[] | null,
  limit = 8,
): CommandDescriptor[] {
  if (typeof draft !== 'string' || !Array.isArray(catalog) || catalog.length === 0) return [];
  if (!draft.startsWith('/') || draft.includes('\n')) return [];
  if (/\s/.test(draft)) return [];
  const prefix = draft.slice(1).toLowerCase();
  return catalog
    .filter((entry) => entry.name.toLowerCase().startsWith(prefix))
    .slice(0, Math.max(1, limit));
}

/**
 * Chinese copy for the commands DSH ships itself.
 *
 * The host catalog decides *which* commands exist; it only describes them in
 * English ("Compact older conversation history"), which reads badly in an
 * otherwise Chinese app. This table translates the six built-ins and nothing
 * else: a command another plugin adds, or a future DSH release introduces, keeps
 * the host's own words rather than disappearing behind a stale translation.
 * Arguments are folded into the label — a second column of syntax
 * (`[<objective>|clear|pause]`) is noise on a phone.
 */
const BUILTIN_LABELS: Record<string, string> = {
  compact: '压缩较早的对话历史',
  export: '导出会话日志（ZIP）',
  feedback: '记录一条反馈，后面跟内容',
  goal: '设置或查看长期目标',
  permission: '切换权限预设',
  plan: '进入计划模式，加 off 退出',
};

/** Text for one suggestion row: a Chinese label plus an optional argument hint. */
export type CommandCopy = { label: string; hint?: string };

/**
 * The row text for a catalog entry: Chinese for DSH's built-ins, the host's own
 * description (and its syntax hint) for anything else.
 */
export function commandCopy(entry: CommandDescriptor): CommandCopy {
  const label = BUILTIN_LABELS[entry.name.trim().toLowerCase()];
  if (label !== undefined) return { label };
  const description = typeof entry.description === 'string' ? entry.description.trim() : '';
  const copy: CommandCopy = { label: description.length > 0 ? description : 'DSH 指令' };
  if (typeof entry.hint === 'string' && entry.hint.length > 0) copy.hint = entry.hint;
  return copy;
}

/**
 * Outcome lines DSH prints verbatim.
 *
 * DSH documents these as stable, showable messages ("the command turns each
 * expected failure into a stable message you can show directly"), so matching
 * whole sentences is safe rather than brittle: the keys are its exact strings.
 */
const SENTENCES: Record<string, string> = {
  // /compact
  'No compactable history yet.': '暂无可压缩的历史。',
  'Compaction is unavailable because this process has an active compaction, or the agent is not idle.':
    '正在压缩或本轮还没结束，现在不能压缩上下文。',
  'The history selected for compaction changed before it could be replaced. The attempt is recorded in the session log.':
    '要压缩的历史在替换前发生了变化，本次尝试已记入会话日志。',
  'Compaction could not produce a useful summary. The attempt is recorded in the session log.':
    '没能生成有用的摘要，本次尝试已记入会话日志。',
  'Compaction did not finish cleanly; some session history may have changed. Inspect the current session state before retrying.':
    '压缩没有正常结束，部分历史可能已改动；重试前请先确认会话状态。',
  'Compaction finished, but the session could not be saved.': '压缩完成了，但会话没能保存。',
  'Compaction cancelled.': '已取消压缩。',
  'Usage: /compact (no arguments)': '用法：/compact（不接受参数）',
  // /goal
  'No goal is currently set.': '当前没有设置目标。',
  'Goal cleared.': '目标已清除。',
  'No goal to clear.': '当前没有目标可清除。',
  'Goal editing requires a replacement objective.': '编辑目标需要给出新的目标内容。',
  'Attachments only accompany a goal objective: /goal <objective> or /goal edit <objective>.':
    '附件只能随目标内容一起发：/goal <目标> 或 /goal edit <目标>。',
  // /plan
  'Plan mode on. Use /plan off to leave.': '已进入计划模式，用 /plan off 退出。',
  'Entering plan mode (applies from the next step). Use /plan off to leave.':
    '正在进入计划模式（下一步生效），用 /plan off 退出。',
  'Plan mode off.': '已退出计划模式。',
  'Leaving plan mode (applies from the next step).': '正在退出计划模式（下一步生效）。',
  'Plan mode entry cancelled.': '已取消进入计划模式。',
  'Plan mode is already inactive.': '当前不在计划模式。',
  'Attachments cannot accompany /plan off.': '/plan off 不能带附件。',
  // /export, /feedback
  'Session log download requested.': '已请求下载会话日志。',
  'The Web /export command does not accept a path.': '/export 不接受路径参数。',
  'Feedback text is required. Usage: /feedback <text>': '需要反馈内容。用法：/feedback <反馈内容>',
};

const PHASES: Record<string, string> = { active: '进行中', paused: '已暂停', blocked: '受阻', complete: '已完成' };

const GOAL_TITLES: Record<string, string> = {
  'goal created': '已创建目标',
  'goal updated': '已更新目标',
  'goal paused': '已暂停目标',
  'goal resumed': '已恢复目标',
};

/** `read-only, workspace-write` → `read-only、workspace-write`. */
function cnList(list: string): string {
  return list
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
    .join('、');
}

/** A pattern plus the builder that renders its captured values in Chinese. */
type OutcomeRule = readonly [pattern: RegExp, build: (...groups: string[]) => string];

/** Outcomes that carry values: compaction counts, presets, the `/goal` status block. */
const PATTERNS: readonly OutcomeRule[] = [
  [
    /^Compacted ([\d,]+) history items?(?: \(~?([\d,]+) tokens\))?\.?$/i,
    (items = '', tokens) => (tokens === undefined ? `已压缩 ${items} 条历史。` : `已压缩 ${items} 条历史（约 ${tokens} tokens）。`),
  ],
  [/^preset (\S+)$/i, (name = '') => `权限预设：${name}`],
  [
    /^current preset (\S+) \(available: ([^)]+)\)\.?$/i,
    (current = '', available = '') => `当前权限预设：${current}（可选：${cnList(available)}）`,
  ],
  [
    /^unknown preset "([^"]+)" \(available: ([^)]+)\)\.?$/i,
    (name = '', available = '') => `未知预设「${name}」（可选：${cnList(available)}）`,
  ],
  [/^Goal (created|updated|paused|resumed)\.?$/i, (verb = '') => GOAL_TITLES['goal ' + verb.toLowerCase()] ?? verb],
  [/^Goal$/i, () => '目标'],
  [/^Status: (\w+)\.?$/i, (phase = '') => `状态：${PHASES[phase.toLowerCase()] ?? phase}`],
  [/^Blocker: ([^:]+): (.+)$/i, (code = '', message = '') => `阻塞原因：${code}：${message}`],
  [/^Objective: (.*)$/i, (objective = '') => `目标：${objective}`],
  [/^Rounds: (\d+)\/(\d+)$/i, (started = '', cap = '') => `轮次：${started}/${cap}`],
  [/^Activation: (armed|disarmed)\.?$/i, (state = '') => `自动续跑：${state.toLowerCase() === 'armed' ? '已启用' : '已停用'}`],
  [
    /^Commands: (.+)$/i,
    (list = '') => `可用：${list.split(',').map((item) => item.trim()).filter(Boolean).join('、').replace(/<objective>/g, '<目标>')}`,
  ],
  [
    /^Usage: \/goal \[<objective>\|clear\|edit <objective>\|pause\|resume\]$/i,
    () => '用法：/goal <目标>、/goal clear、/goal edit <目标>、/goal pause、/goal resume',
  ],
  [
    /^No goal is currently set; \/goal (\w+) requires one\.\s*(.*)$/i,
    (action = '', usage = '') => `当前没有目标，/goal ${action} 需要一个目标。${usage.length > 0 ? translateLine(usage) : ''}`,
  ],
  [
    /^A goal is already (\w+)\. Use \/goal edit <objective> to change it or \/goal clear before replacing it\.$/i,
    (phase = '') =>
      `已经有一个${PHASES[phase.toLowerCase()] ?? phase}的目标。要改内容用 /goal edit <目标>，要替换先 /goal clear。`,
  ],
  [/^Feedback recorded for session (\S+)$/i, (sessionId = '') => `已记录反馈，会话 ${sessionId}`],
  [/^Anonymous user: (\S+?)\.?$/i, (userId = '') => `匿名用户：${userId}。`],
];

/** Translate one line, or return it as given when it is not a known message. */
function translateLine(line: string): string {
  const text = line.trim();
  if (text.length === 0) return '';
  const sentence = SENTENCES[text];
  if (sentence !== undefined) return sentence;
  for (const [pattern, build] of PATTERNS) {
    const match = pattern.exec(text);
    if (match !== null) return build(...match.slice(1));
  }
  return line;
}

/**
 * The transcript row's outcome text.
 *
 * Fixed sentences are looked up, values are re-rendered by PATTERNS, and every
 * line that matches neither — another command's output, an unexpected DSH
 * message, a stack trace — is returned exactly as the host sent it, so a stale
 * translation can never hide information. `text` is one block: a `/goal` status
 * report arrives as several `Key: value` lines.
 */
export function localizeCommandOutcome(text: string): string {
  const raw = typeof text === 'string' ? text : '';
  if (raw.trim().length === 0) return raw;
  return raw.split('\n').map(translateLine).join('\n');
}

/**
 * What tapping a suggestion puts in the field: commands that take free-form
 * input get a trailing space so the argument can be typed straight away.
 */
export function commandDraftFor(entry: CommandDescriptor): string {
  return '/' + entry.name + (entry.hint === undefined || entry.hint === null || entry.hint === '' ? '' : ' ');
}

/** True when the line is short enough to send as a command. */
export function isSendableCommand(line: string): boolean {
  return line.trim().length >= 2 && line.trim().length <= MAX_COMMAND_LINE;
}

/**
 * Validate GET /v1/sessions/:id/commands rows. A host may add fields freely;
 * a malformed row is dropped instead of breaking the composer (protocol 7).
 */
export function readCommandCatalog(value: unknown): CommandDescriptor[] {
  if (!Array.isArray(value)) return [];
  const rows: CommandDescriptor[] = [];
  for (const raw of value) {
    if (raw === null || typeof raw !== 'object') continue;
    const row = raw as Record<string, unknown>;
    if (typeof row.name !== 'string') continue;
    const name = row.name.trim().replace(/^\/+/, '');
    if (name.length === 0) continue;
    const descriptor: CommandDescriptor = {
      name,
      description: typeof row.description === 'string' ? row.description : '',
    };
    if (typeof row.hint === 'string' && row.hint.length > 0) descriptor.hint = row.hint;
    if (row.acceptsAttachments === true) descriptor.acceptsAttachments = true;
    rows.push(descriptor);
  }
  return rows;
}
