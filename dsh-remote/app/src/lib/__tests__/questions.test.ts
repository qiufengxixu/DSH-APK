import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  QUESTION_APPROVE_MARK,
  QUESTION_CUSTOM_PLACEHOLDER,
  QUESTION_TITLE_FALLBACK,
  buildAnswerPayload,
  buildAnswers,
  buildDeclinePayload,
  mapQuestionsToCard,
} from '../questions.ts';
import type { Question, QuestionItem } from '../types.ts';

/** Malformed host data is part of the contract tolerance, so cast on purpose. */
const item = (value: Record<string, unknown>): QuestionItem => value as unknown as QuestionItem;

const batch = (questions: QuestionItem[], extra: Partial<Question> = {}): Question => ({
  id: 'qst_01H8Z',
  sessionId: 'session-1',
  callId: 'call-7',
  requestedAt: 1763000000000,
  expiresAt: null,
  ...extra,
  questions,
});

const planReview = (): Question => batch([
  item({
    id: 'q1',
    question: '用哪个？',
    header: '方案',
    detail: '完整的计划正文',
    options: [
      { label: 'Cloudflare', description: '免注册' },
      { label: 'Tailscale' },
    ],
    multiSelect: false,
    intent: { kind: 'plan-review', approve: 'Cloudflare', callId: 'call-7' },
  }),
]);

test('plan-review keeps the detail and marks the intent.approve option', () => {
  const [card] = mapQuestionsToCard(planReview());
  assert.equal(card.id, 'q1');
  assert.equal(card.title, '方案：用哪个？');
  assert.equal(card.description, '完整的计划正文');
  assert.equal(card.multiple, false);
  assert.equal(card.autoAdvance, false);
  assert.equal(card.allowCustom, true);
  assert.equal(card.customPlaceholder, QUESTION_CUSTOM_PLACEHOLDER);
  assert.deepEqual(card.options, [
    { value: 'Cloudflare', label: 'Cloudflare', description: '免注册' + QUESTION_APPROVE_MARK },
    { value: 'Tailscale', label: 'Tailscale' },
  ]);
});

test('generic batches map options by label, tolerate strings and missing ids', () => {
  const cards = mapQuestionsToCard(batch([
    item({
      question: '部署到哪个环境？',
      header: '环境',
      detail: '可选长文本',
      options: ['staging', { label: 'prod', description: '生产' }],
      multiSelect: true,
    }),
    item({ id: 'empty', question: '还有什么补充？' }),
    item({ header: '只有标题' }),
    item({}),
  ]));
  assert.equal(cards.length, 4);
  assert.deepEqual(cards[0].options, [
    { value: 'staging', label: 'staging' },
    { value: 'prod', label: 'prod', description: '生产' },
  ]);
  assert.equal(cards[0].multiple, true);
  assert.equal(cards[0].autoAdvance, true, 'a multi-question batch can page forward');
  assert.equal(cards[0].title, '环境：部署到哪个环境？');
  assert.equal(cards[1].id, 'empty');
  assert.equal(cards[2].id, 'q3', 'a missing id falls back to its index');
  assert.equal(cards[2].title, '只有标题', 'a header-only question still renders');
  assert.equal(cards[3].title, QUESTION_TITLE_FALLBACK);
  assert.equal(cards[2].options, undefined);
});

test('a single-question shorthand lifts the fields off the batch', () => {
  const cards = mapQuestionsToCard({
    id: 'qst_single',
    question: '继续吗？',
    options: [{ label: '继续' }],
  } as unknown as Question);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].title, '继续吗？');
  assert.deepEqual(cards[0].options, [{ value: '继续', label: '继续' }]);
  assert.deepEqual(mapQuestionsToCard(batch([])), []);
});

test('buildAnswerPayload emits one labelled answer per question in batch order', () => {
  const question = batch([
    item({ id: 'q1', question: '用哪个？', options: [{ label: 'Cloudflare' }, { label: 'Tailscale' }] }),
    item({ id: 'q2', question: '还要什么？', multiSelect: true, options: [{ label: '日志' }, { label: '指标' }] }),
    item({ id: 'q3', question: '备注？' }),
  ]);
  const payload = buildAnswerPayload(question, {
    q1: { selected: ['Cloudflare'], custom: '' },
    q2: { selected: ['指标', '日志', '指标'], custom: '还需要追踪' },
    unknown: { selected: ['ignored'] },
  });
  assert.deepEqual(payload, {
    answers: [
      { questionId: 'q1', selected: ['Cloudflare'] },
      { questionId: 'q2', selected: ['指标', '日志'], custom: '还需要追踪' },
      { questionId: 'q3', selected: [] },
    ],
  });
  assert.deepEqual(buildAnswers(question, {}), [
    { questionId: 'q1', selected: [] },
    { questionId: 'q2', selected: [] },
    { questionId: 'q3', selected: [] },
  ], 'every question is named exactly once even when untouched');
});

test('custom text overrides a single choice and supplements a multi-select one', () => {
  const question = batch([
    item({ id: 'single', question: '用哪个？', options: [{ label: 'Cloudflare' }] }),
    item({ id: 'multi', question: '要什么？', multiSelect: true, options: [{ label: '日志' }] }),
  ]);
  const payload = buildAnswerPayload(question, {
    single: { selected: ['Cloudflare'], custom: '  其他方案  ' },
    multi: { selected: ['日志'], custom: ' 只要日志 ' },
  });
  assert.deepEqual(payload.answers[0], { questionId: 'single', selected: [], custom: '其他方案' });
  assert.deepEqual(payload.answers[1], { questionId: 'multi', selected: ['日志'], custom: '只要日志' });
  assert.deepEqual(buildDeclinePayload(), { declined: true });
});

test('the card ids and the answer ids agree even without host ids', () => {
  const question = batch([
    item({ question: '第一个问题' }),
    item({ question: '第二个问题' }),
  ]);
  assert.deepEqual(mapQuestionsToCard(question).map((card) => card.id), ['q1', 'q2']);
  assert.deepEqual(buildAnswerPayload(question, { q2: { selected: [], custom: '好' } }).answers, [
    { questionId: 'q1', selected: [] },
    { questionId: 'q2', selected: [], custom: '好' },
  ]);
});