/**
 * ask_user_question -> ApprovalCard mapping (pure, RN-free).
 *
 * The host sends a batch (SSE `question.request` / `GET /v1/questions`):
 *   { id, sessionId, callId, questions: [{ id, question, header?, detail?,
 *     options?: [{ label, description? }], multiSelect?, intent? }] }
 * and accepts (POST /v1/questions/:id):
 *   { answers: [{ questionId, selected: string[], custom?: string }] }
 * or { declined: true }.
 *
 * Option *labels* are the wire value - DSH never sends option values - so the
 * card's `value` and `label` are the same string. Free text is always
 * available: DSH expresses it as `custom` on the answer item.
 */

import type {
  ApprovalCardOption,
  ApprovalCardQuestion,
} from '../components/approval-card';
import type {
  Question,
  QuestionAnswer,
  QuestionAnswerPayload,
  QuestionDeclinePayload,
  QuestionItem,
} from './types';

export const QUESTION_TITLE_FALLBACK = '需要你的回答';
export const QUESTION_CUSTOM_PLACEHOLDER = '其他回答…';
/** Appended to the option a `plan-review` intent names as `approve`. */
export const QUESTION_APPROVE_MARK = '（推荐）';

/** Card answers keyed by question id; compatible with ApprovalCardAnswers. */
export type QuestionSelections = Record<
  string,
  { selected?: string[]; custom?: string } | undefined
>;

type Rec = Record<string, unknown>;

function asRecord(value: unknown): Rec | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Rec)
    : undefined;
}

function asText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

/** Tolerate the single-question shorthand: the fields sit on the batch itself. */
function questionItems(batch: Question): QuestionItem[] {
  const record = asRecord(batch) ?? {};
  const raw = record.questions;
  if (Array.isArray(raw)) {
    return raw.filter((entry): entry is QuestionItem => asRecord(entry) !== undefined);
  }
  return asText(record.question) ?? asText(record.header) ? [batch as unknown as QuestionItem] : [];
}

function planReviewApprove(intent: unknown): string | undefined {
  const record = asRecord(intent);
  if (!record || record.kind !== 'plan-review') return undefined;
  return asText(record.approve);
}

function cardOptions(raw: unknown, intent: unknown): ApprovalCardOption[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const approve = planReviewApprove(intent);
  const options: ApprovalCardOption[] = [];
  for (const entry of raw) {
    if (typeof entry === 'string') {
      const label = asText(entry);
      if (label) options.push({ value: label, label });
      continue;
    }
    const record = asRecord(entry);
    const label = asText(record?.label);
    if (!record || !label) continue;
    const description = asText(record.description);
    const marked = approve === label ? (description ? description + QUESTION_APPROVE_MARK : QUESTION_APPROVE_MARK) : description;
    options.push({
      value: label,
      label,
      ...(marked ? { description: marked } : {}),
    });
  }
  return options.length ? options : undefined;
}

/**
 * One card question per wire question. `detail` (the plan under review included)
 * becomes the card description; the plan-review `approve` option is marked in
 * its description so the card needs no special layout.
 */
export function mapQuestionsToCard(batch: Question): ApprovalCardQuestion[] {
  const items = questionItems(batch);
  const many = items.length > 1;
  return items.map((item, index) => {
    const id = asText(item.id) ?? 'q' + (index + 1);
    const prompt = asText(item.question) ?? asText(item.title);
    const header = asText(item.header);
    const detail = asText(item.detail);
    const options = cardOptions(item.options, item.intent);
    return {
      id,
      title: header && prompt && header !== prompt ? header + '：' + prompt : prompt ?? header ?? QUESTION_TITLE_FALLBACK,
      ...(detail ? { description: detail } : {}),
      ...(options ? { options } : {}),
      multiple: item.multiSelect === true,
      // Paging is built into the card; only a multi-question batch can advance.
      autoAdvance: many,
      allowCustom: true,
      customPlaceholder: QUESTION_CUSTOM_PLACEHOLDER,
    };
  });
}

function selectedLabels(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  const labels: string[] = [];
  for (const value of values) {
    const label = asText(value);
    if (label && !labels.includes(label)) labels.push(label);
  }
  return labels;
}

/**
 * One answer per question of the batch, in batch order and named exactly once
 * (the host rejects partial batches). Single-choice custom text overrides the
 * picked label; with multiSelect it supplements the selection.
 */
export function buildAnswers(batch: Question, selections: QuestionSelections = {}): QuestionAnswer[] {
  return questionItems(batch).map((item, index) => {
    const id = asText(item.id) ?? 'q' + (index + 1);
    const choice = selections[id];
    const custom = asText(choice?.custom);
    const selected = custom && item.multiSelect !== true ? [] : selectedLabels(choice?.selected);
    return {
      questionId: id,
      selected,
      ...(custom ? { custom } : {}),
    };
  });
}

/** POST /v1/questions/:id body for a completed batch. */
export function buildAnswerPayload(batch: Question, selections: QuestionSelections = {}): QuestionAnswerPayload {
  return { answers: buildAnswers(batch, selections) };
}

/** POST /v1/questions/:id body for "暂不回答" (the host resolves the tool as declined). */
export function buildDeclinePayload(): QuestionDeclinePayload {
  return { declined: true };
}
