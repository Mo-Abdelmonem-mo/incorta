import type { FileUIPart, UIMessage } from 'ai';
import type { AgentOption, TurnUsage } from '@/api/types';
import { getToolName, isToolUIPart } from 'ai';
import { FileIcon } from 'lucide-react';
import { Conversation, ConversationContent, ConversationScrollButton } from '@/components/ai-elements/conversation';
import { Message, MessageContent, MessageResponse } from '@/components/ai-elements/message';
import { Reasoning, ReasoningContent, ReasoningTrigger } from '@/components/ai-elements/reasoning';
import { QuestionCard, type QuestionMode } from './QuestionCard';
import { QUESTIONS_TOOL, type QuestionsOutput } from './questions';
import { ToolCall, type ToolPart } from './ToolCall';
import { TurnUsageLine } from './TurnUsageLine';

const INLINE_IMAGE_TYPES: ReadonlySet<string> = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

/**
 * Whether a file part points at one of this chat's own attachments. Anything else (a URL a
 * model produced, a `data:` URL) is named but never loaded or linked.
 */
export function isOwnAttachment(part: Pick<FileUIPart, 'url'>, chatId: string): boolean {
  const prefix = `/api/chats/${encodeURIComponent(chatId)}/attachments/`;
  return part.url.startsWith(prefix) && /^[0-9a-f-]+$/i.test(part.url.slice(prefix.length));
}

function FilePart({ part, chatId }: { part: FileUIPart; chatId: string }) {
  const name = part.filename ?? 'Attachment';
  if (!isOwnAttachment(part, chatId)) {
    return (
      <span className="inline-flex max-w-full items-center gap-1.5 rounded-md border bg-paper px-2 py-1 text-muted-foreground text-xs">
        <FileIcon aria-hidden className="size-3.5 shrink-0" />
        <span className="min-w-0 wrap-anywhere">{name}</span>
      </span>
    );
  }
  if (INLINE_IMAGE_TYPES.has(part.mediaType)) {
    return <img alt={name} className="max-h-48 max-w-full rounded-md border bg-paper object-contain" loading="lazy" src={part.url} />;
  }
  return (
    <a className="inline-flex max-w-full items-center gap-1.5 rounded-md border bg-paper px-2 py-1 font-semibold text-heading text-xs underline" download={name} href={part.url}>
      <FileIcon aria-hidden className="size-3.5 shrink-0" />
      <span className="min-w-0 wrap-anywhere">{name}</span>
    </a>
  );
}

interface MessageListProps {
  chatId: string;
  messages: ReadonlyArray<UIMessage>;
  /** A turn is running: the last assistant message is still being written. */
  isBusy: boolean;
  isStarting: boolean;
  submittedAnswers: ReadonlySet<string>;
  /** What each finished turn used, by the id of its assistant message. */
  usage?: ReadonlyMap<string, TurnUsage>;
  /** The last turn, when it ended without writing an answer: there is no message to put its line under. */
  unanswered?: TurnUsage | undefined;
  /** For the labels in the usage lines. Ids are shown without it. */
  agents?: ReadonlyArray<AgentOption> | undefined;
  /** The chat was answered by more than one agent or model: each usage line says which. */
  namesAgents?: boolean;
  onAnswer: (toolCallId: string, output: QuestionsOutput) => Promise<void>;
}

/** Whether the turn is waiting on a question in this message that has not been answered here. */
export function hasOpenQuestion(message: UIMessage | undefined, submittedAnswers: ReadonlySet<string>): boolean {
  return (
    message?.role === 'assistant' &&
    message.parts.some(
      (part) =>
        isToolUIPart(part) && getToolName(part) === QUESTIONS_TOOL && part.state === 'input-available' && !submittedAnswers.has(part.toolCallId),
    )
  );
}

export function MessageList({ chatId, messages, isBusy, isStarting, submittedAnswers, usage, unanswered, agents, namesAgents = false, onAnswer }: MessageListProps) {
  const lastId = messages.at(-1)?.id;
  return (
    <Conversation aria-label="Conversation" className="min-h-0 flex-1">
      <ConversationContent className="mx-auto w-full max-w-3xl gap-6 px-4 py-6">
        {messages.map((message) => (
          <ChatMessage
            agents={agents}
            chatId={chatId}
            key={message.id}
            message={message}
            namesAgents={namesAgents}
            onAnswer={onAnswer}
            submittedAnswers={submittedAnswers}
            turnIsLive={isBusy && message.id === lastId}
            usage={message.role === 'assistant' ? usage?.get(message.id) : undefined}
          />
        ))}
        {unanswered !== undefined && !isBusy && !isStarting && (
          <div className="grid gap-1">
            <p className="text-muted-foreground text-sm">This turn ended before the agent wrote an answer.</p>
            <TurnUsageLine agents={agents} named={namesAgents} usage={unanswered} />
          </div>
        )}
        {isStarting && (
          <p className="text-muted-foreground text-sm" role="status">
            Starting the turn...
          </p>
        )}
      </ConversationContent>
      <ConversationScrollButton aria-label="Scroll to the latest message" />
    </Conversation>
  );
}

interface ChatMessageProps {
  chatId: string;
  message: UIMessage;
  turnIsLive: boolean;
  usage: TurnUsage | undefined;
  agents: ReadonlyArray<AgentOption> | undefined;
  namesAgents: boolean;
  submittedAnswers: ReadonlySet<string>;
  onAnswer: (toolCallId: string, output: QuestionsOutput) => Promise<void>;
}

function questionMode(part: ToolPart, turnIsLive: boolean, submittedAnswers: ReadonlySet<string>): QuestionMode {
  if (!turnIsLive) return 'closed';
  return submittedAnswers.has(part.toolCallId) ? 'submitted' : 'open';
}

function ChatMessage({ chatId, message, turnIsLive, usage, agents, namesAgents, submittedAnswers, onAnswer }: ChatMessageProps) {
  const isUser = message.role === 'user';
  return (
    <Message className={isUser ? 'max-w-[85%]' : 'max-w-full'} from={message.role}>
      <span className="sr-only">{isUser ? 'You' : 'Agent'}</span>
      <MessageContent className="overflow-clip text-[15px] leading-6 [overflow-clip-margin:6px] group-[.is-assistant]:w-full">
        {message.parts.map((part, index) => {
          const key = `${message.id}-${index}`;
          if (part.type === 'text') {
            // The user's own text is shown as typed. Model output is markdown, rendered by
            // Streamdown, which sanitises it: no raw HTML, scripts or javascript: links.
            return isUser ? (
              <p className="whitespace-pre-wrap break-words" key={key}>
                {part.text}
              </p>
            ) : (
              <MessageResponse key={key}>{part.text}</MessageResponse>
            );
          }
          if (part.type === 'reasoning') {
            if (part.text.trim() === '') return null;
            return (
              <Reasoning className="mb-0" isStreaming={turnIsLive && part.state === 'streaming'} key={key}>
                <ReasoningTrigger className="min-h-6" />
                <ReasoningContent>{part.text}</ReasoningContent>
              </Reasoning>
            );
          }
          if (part.type === 'file') return <FilePart chatId={chatId} key={key} part={part} />;
          if (isToolUIPart(part)) {
            if (getToolName(part) === QUESTIONS_TOOL && part.state !== 'input-streaming') {
              return <QuestionCard key={key} mode={questionMode(part, turnIsLive, submittedAnswers)} onAnswer={onAnswer} part={part} />;
            }
            return <ToolCall key={key} part={part} turnIsLive={turnIsLive} />;
          }
          return null;
        })}
        {usage !== undefined && !turnIsLive && <TurnUsageLine agents={agents} named={namesAgents} usage={usage} />}
      </MessageContent>
    </Message>
  );
}
