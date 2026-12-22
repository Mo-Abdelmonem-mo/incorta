import { CircleCheckIcon, MessageCircleQuestionIcon } from 'lucide-react';
import { type SyntheticEvent, useEffect, useId, useRef, useState } from 'react';
import { describeError } from '@/api/errors';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { buildAnswer, isAnswered, parseQuestions, type Question, type QuestionAnswer, type QuestionsOutput, summarizeOutput } from './questions';
import type { ToolPart } from './ToolCall';

export type QuestionMode =
  /** The turn is waiting on this question. */
  | 'open'
  /** Answered here; the stream has not confirmed it yet. */
  | 'submitted'
  /** The turn ended before it was answered. */
  | 'closed';

interface QuestionCardProps {
  part: ToolPart;
  mode: QuestionMode;
  onAnswer: (toolCallId: string, output: QuestionsOutput) => Promise<void>;
}

/** A question from the agent, asked inline in the conversation and answered in place. */
export function QuestionCard({ part, mode, onAnswer }: QuestionCardProps) {
  const questions = parseQuestions(part.input);
  const answered = part.state === 'output-available';
  const isOpen = mode === 'open' && !answered;
  const settled = useRef<HTMLElement>(null);
  const wasOpen = useRef(isOpen);
  // The form leaves the page with the focused button in it: focus goes to what replaces it, unless the reader has moved on.
  useEffect(() => {
    if (wasOpen.current && !isOpen && document.activeElement === document.body) settled.current?.focus();
    wasOpen.current = isOpen;
  }, [isOpen]);

  if (questions === null) {
    return (
      <p className="rounded-lg border bg-paper px-3 py-2 text-muted-foreground text-sm">
        The agent asked a question in a form this workspace cannot show.
      </p>
    );
  }
  if (!isOpen) {
    return (
      <section aria-label="Agent question" className="rounded-lg border bg-paper px-4 py-3 wrap-anywhere" ref={settled} tabIndex={-1}>
        <ul className="grid gap-1">
          {questions.map((question, index) => (
            <li className="font-semibold text-foreground text-sm" key={index}>
              {question.question}
            </li>
          ))}
        </ul>
        <p className="mt-2 flex items-center gap-1.5 text-muted-foreground text-sm">
          {answered && <CircleCheckIcon aria-hidden className="size-4 shrink-0 text-success" />}
          {answered
            ? summarizeOutput(questions, part.output)
            : mode === 'submitted'
              ? 'Answer sent. Waiting for the agent to continue.'
              : 'This question was not answered before the turn ended.'}
        </p>
      </section>
    );
  }
  return <QuestionForm onAnswer={onAnswer} questions={questions} toolCallId={part.toolCallId} />;
}

interface QuestionFormProps {
  toolCallId: string;
  questions: Question[];
  onAnswer: (toolCallId: string, output: QuestionsOutput) => Promise<void>;
}

function QuestionForm({ toolCallId, questions, onAnswer }: QuestionFormProps) {
  const formId = useId();
  const [answers, setAnswers] = useState<Record<string, QuestionAnswer>>({});
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const complete = questions.every((question) => isAnswered(answers[question.id]));

  const update = (questionId: string, change: (current: QuestionAnswer) => QuestionAnswer): void => {
    setAnswers((current) => ({ ...current, [questionId]: change(current[questionId] ?? { optionIds: [] }) }));
  };

  const send = (output: QuestionsOutput): void => {
    setSending(true);
    setError(null);
    onAnswer(toolCallId, output).catch((failure: unknown) => {
      setError(describeError(failure));
      setSending(false);
    });
  };

  const submit = (event: SyntheticEvent): void => {
    event.preventDefault();
    if (complete && !sending) send(buildAnswer(questions, answers));
  };

  return (
    <form aria-label="Agent question" className="rounded-lg border border-heading bg-paper wrap-anywhere" onSubmit={submit}>
      <p className="flex items-center gap-1.5 border-b px-4 py-2 font-semibold text-heading text-xs">
        <MessageCircleQuestionIcon aria-hidden className="size-4" />
        The agent needs your answer to continue
      </p>
      <div className="grid gap-4 px-4 py-3">
        {questions.map((question, questionIndex) => {
          const answer = answers[question.id] ?? { optionIds: [] };
          // Names and ids come from this form's own id and positions, never from the ids the
          // model chose, so two questions (or two cards on the page) cannot share a group.
          const name = `${formId}-q${questionIndex}`;
          return (
            <fieldset className="grid gap-2" key={questionIndex}>
              <legend className="mb-2 font-semibold text-foreground text-sm">
                {question.header !== undefined && <span className="mb-0.5 block text-muted-foreground text-xs">{question.header}</span>}
                {question.question}
              </legend>
              {question.options.map((option, optionIndex) => {
                const checked = answer.optionIds.includes(option.id);
                const inputId = `${name}-o${optionIndex}`;
                return (
                  <label
                    className="flex cursor-pointer items-start gap-2 rounded-md border px-3 py-2 text-sm has-checked:border-heading"
                    htmlFor={inputId}
                    key={optionIndex}
                  >
                    <input
                      checked={checked}
                      className="mt-0.5 size-4 shrink-0 accent-(--heading)"
                      id={inputId}
                      name={name}
                      onChange={() => {
                        update(question.id, (current) => ({
                          ...current,
                          optionIds: question.allowMultiple
                            ? checked
                              ? current.optionIds.filter((id) => id !== option.id)
                              : [...current.optionIds, option.id]
                            : [option.id],
                        }));
                      }}
                      type={question.allowMultiple ? 'checkbox' : 'radio'}
                    />
                    <span>
                      <span className="block font-semibold text-foreground">{option.label}</span>
                      {option.description !== undefined && <span className="block text-muted-foreground">{option.description}</span>}
                    </span>
                  </label>
                );
              })}
              {question.freeForm !== 'none' && (
                <Input
                  aria-label={question.options.length === 0 ? question.question : `Other answer: ${question.question}`}
                  autoComplete="off"
                  onChange={(event) => {
                    update(question.id, (current) => ({ ...current, freeform: event.target.value }));
                  }}
                  placeholder={question.options.length === 0 ? 'Your answer' : 'Or type another answer'}
                  type={question.freeForm === 'secret' ? 'password' : 'text'}
                  value={answer.freeform ?? ''}
                />
              )}
            </fieldset>
          );
        })}
        {error !== null && (
          <p className="text-destructive text-sm" role="alert">
            {error}
          </p>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <Button disabled={!complete || sending} size="sm" type="submit">
            {sending ? 'Sending...' : 'Answer'}
          </Button>
          <Button
            disabled={sending}
            onClick={() => {
              send({ action: 'declined' });
            }}
            size="sm"
            type="button"
            variant="outline"
          >
            Decline to answer
          </Button>
        </div>
      </div>
    </form>
  );
}
