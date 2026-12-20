/** The agent's question tool, as the AI SDK harness defines it (`askUserQuestions`). */
export const QUESTIONS_TOOL = 'askUserQuestions';

export interface QuestionOption {
  id: string;
  label: string;
  description?: string;
}

export interface Question {
  id: string;
  question: string;
  header?: string;
  options: QuestionOption[];
  allowMultiple: boolean;
  /** Free text is offered when the agent allows it, and always when there are no options. */
  freeForm: 'none' | 'text' | 'secret';
}

export interface QuestionAnswer {
  optionIds: string[];
  freeform?: string;
}

export type QuestionsOutput =
  | { action: 'answered' | 'partially-answered'; answers: Record<string, QuestionAnswer> }
  | { action: 'declined' };

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

/**
 * An answer is recorded per id, so a repeated id could never be answered on its own: the
 * first question (or option) with an id is kept and later ones with the same id are dropped.
 */
function uniqueById<T extends { id: string }>(items: ReadonlyArray<T>): T[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    if (seen.has(item.id)) return false;
    seen.add(item.id);
    return true;
  });
}

function parseOption(value: unknown): QuestionOption | undefined {
  if (!isRecord(value) || typeof value['id'] !== 'string' || typeof value['label'] !== 'string') return undefined;
  return {
    id: value['id'],
    label: value['label'],
    ...(typeof value['description'] === 'string' ? { description: value['description'] } : {}),
  };
}

function parseQuestion(value: unknown): Question | undefined {
  if (!isRecord(value) || typeof value['id'] !== 'string' || typeof value['question'] !== 'string') return undefined;
  const rawOptions: unknown[] = Array.isArray(value['options']) ? value['options'] : [];
  const options = uniqueById(rawOptions.map(parseOption).filter((option) => option !== undefined));
  const allowFreeForm = value['allowFreeForm'];
  const secret = isRecord(allowFreeForm) && allowFreeForm['secret'] === true;
  const freeForm = secret ? 'secret' : allowFreeForm === true || isRecord(allowFreeForm) || options.length === 0 ? 'text' : 'none';
  return {
    id: value['id'],
    question: value['question'],
    ...(typeof value['header'] === 'string' ? { header: value['header'] } : {}),
    options,
    allowMultiple: value['allowMultiple'] === true,
    freeForm,
  };
}

/** Reads the tool input, which arrives untyped from the stream. `null` when it is not usable. */
export function parseQuestions(input: unknown): Question[] | null {
  if (!isRecord(input) || !Array.isArray(input['questions'])) return null;
  const questions = uniqueById((input['questions'] as unknown[]).map(parseQuestion).filter((question) => question !== undefined));
  return questions.length === 0 ? null : questions;
}

export const isAnswered = (answer: QuestionAnswer | undefined): boolean =>
  answer !== undefined && (answer.optionIds.length > 0 || (answer.freeform ?? '').trim() !== '');

/** The tool output for the user's choices, in the shape the harness validates. */
export function buildAnswer(questions: ReadonlyArray<Question>, answers: Readonly<Record<string, QuestionAnswer>>): QuestionsOutput {
  const given: Record<string, QuestionAnswer> = {};
  for (const question of questions) {
    const answer = answers[question.id];
    if (answer === undefined || !isAnswered(answer)) continue;
    const freeform = (answer.freeform ?? '').trim();
    given[question.id] = { optionIds: answer.optionIds, ...(freeform === '' ? {} : { freeform }) };
  }
  const count = Object.keys(given).length;
  if (count === 0) return { action: 'declined' };
  return { action: count === questions.length ? 'answered' : 'partially-answered', answers: given };
}

/** A sentence for an answer that was already given, read back from the saved tool output. */
export function summarizeOutput(questions: ReadonlyArray<Question>, output: unknown): string {
  if (!isRecord(output)) return 'Answered.';
  if (output['action'] === 'declined') return 'You declined to answer.';
  if (output['action'] === 'cancelled') return 'The question was cancelled.';
  const answers = isRecord(output['answers']) ? output['answers'] : {};
  const lines = questions.flatMap((question) => {
    const answer = answers[question.id];
    if (!isRecord(answer)) return [];
    const optionIds: unknown[] = Array.isArray(answer['optionIds']) ? answer['optionIds'] : [];
    const labels = optionIds.map((id) => question.options.find((option) => option.id === id)?.label ?? String(id));
    // A secret answer is never echoed back.
    const freeform = typeof answer['freeform'] === 'string' ? (question.freeForm === 'secret' ? '(hidden)' : answer['freeform']) : undefined;
    const parts = freeform === undefined ? labels : [...labels, freeform];
    return parts.length === 0 ? [] : [parts.join(', ')];
  });
  return lines.length === 0 ? 'Answered.' : `You answered: ${lines.join('; ')}`;
}
