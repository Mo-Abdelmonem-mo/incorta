import { describe, expect, it } from 'vitest';
import { buildAnswer, parseQuestions, summarizeOutput } from './questions';

const input = {
  allowPartialAnswers: false,
  questions: [
    { id: 'stack', question: 'Which stack?', options: [{ id: 'react', label: 'React' }, { id: 'vue', label: 'Vue', description: 'Vue 3' }] },
    { id: 'name', question: 'App name?', allowFreeForm: true },
    { id: 'token', question: 'Token?', allowFreeForm: { secret: true } },
  ],
};

describe('parseQuestions', () => {
  it('reads the harness question input', () => {
    const questions = parseQuestions(input);
    expect(questions?.map((question) => [question.id, question.options.length, question.freeForm])).toEqual([
      ['stack', 2, 'none'],
      ['name', 0, 'text'],
      ['token', 0, 'secret'],
    ]);
  });

  it('offers free text when a question has no options at all', () => {
    expect(parseQuestions({ questions: [{ id: 'q', question: 'Why?' }] })?.[0]?.freeForm).toBe('text');
  });

  it('keeps the first of any questions or options that repeat an id', () => {
    const questions = parseQuestions({
      questions: [
        { id: 'q', question: 'First?', options: [{ id: 'a', label: 'A' }, { id: 'a', label: 'A again' }, { id: 'b', label: 'B' }] },
        { id: 'q', question: 'Same id?' },
      ],
    });
    expect(questions?.map((question) => question.question)).toEqual(['First?']);
    expect(questions?.[0]?.options.map((option) => option.label)).toEqual(['A', 'B']);
  });

  it('rejects input that is not a list of questions', () => {
    for (const bad of [null, 'text', {}, { questions: 'x' }, { questions: [] }, { questions: [{ id: 1 }] }]) {
      expect(parseQuestions(bad)).toBeNull();
    }
  });
});

describe('buildAnswer', () => {
  const questions = parseQuestions(input) ?? [];

  it('produces the output shape the harness validates', () => {
    expect(
      buildAnswer(questions, {
        stack: { optionIds: ['react'] },
        name: { optionIds: [], freeform: '  Orders  ' },
        token: { optionIds: [], freeform: 'abc' },
      }),
    ).toEqual({
      action: 'answered',
      answers: {
        stack: { optionIds: ['react'] },
        name: { optionIds: [], freeform: 'Orders' },
        token: { optionIds: [], freeform: 'abc' },
      },
    });
  });

  it('reports a partial answer and a declined one honestly', () => {
    expect(buildAnswer(questions, { stack: { optionIds: ['vue'] } }).action).toBe('partially-answered');
    expect(buildAnswer(questions, { name: { optionIds: [], freeform: '   ' } })).toEqual({ action: 'declined' });
  });
});

describe('summarizeOutput', () => {
  const questions = parseQuestions(input) ?? [];

  it('shows option labels and free text, but never a secret', () => {
    const summary = summarizeOutput(questions, {
      action: 'answered',
      answers: { stack: { optionIds: ['vue'] }, name: { optionIds: [], freeform: 'Orders' }, token: { optionIds: [], freeform: 'abc123' } },
    });
    expect(summary).toBe('You answered: Vue; Orders; (hidden)');
    expect(summary).not.toContain('abc123');
  });

  it('copes with a declined answer and with output of an unknown shape', () => {
    expect(summarizeOutput(questions, { action: 'declined' })).toBe('You declined to answer.');
    expect(summarizeOutput(questions, 'blue')).toBe('Answered.');
  });
});
