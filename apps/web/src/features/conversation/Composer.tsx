import { FileIcon, PaperclipIcon, XIcon } from 'lucide-react';
import { type ClipboardEvent, type KeyboardEvent, type ReactNode, useEffect, useRef, useState } from 'react';
import {
  PromptInput,
  PromptInputBody,
  PromptInputButton,
  PromptInputFooter,
  PromptInputHeader,
  PromptInputProvider,
  PromptInputSubmit,
  PromptInputTextarea,
  PromptInputTools,
  usePromptInputController,
} from '@/components/ai-elements/prompt-input';
import { acceptFiles, discardUpload, type Draft, type DraftAttachment } from './draft';
import { formatBytes } from './messages';

export interface ComposerProps {
  /** What the composer starts with. Remount it (change its `key`) to load another draft. */
  initialDraft: Draft;
  placeholder: string;
  /** A turn is running: the send button becomes Stop. */
  isBusy: boolean;
  /** Something is in progress that blocks both sending and stopping. */
  isPending: boolean;
  /** Why sending is not possible right now, if it is not. Shown under the input. */
  blockedReason?: string | null;
  /** Something worth knowing that does not block sending. */
  hint?: string | null;
  /** Agent and model: pickers for a new chat, read-only text for an existing one. */
  children: ReactNode;
  onSend: (draft: Draft) => void;
  onStop?: () => void;
}

/** The message input: text, attachments, the agent and model, and Send or Stop. */
export function Composer(props: ComposerProps) {
  return (
    <PromptInputProvider initialInput={props.initialDraft.text}>
      <ComposerForm {...props} />
    </PromptInputProvider>
  );
}

function ComposerForm({ initialDraft, placeholder, isBusy, isPending, blockedReason = null, hint = null, children, onSend, onStop }: ComposerProps) {
  const { textInput } = usePromptInputController();
  const [attachments, setAttachments] = useState<DraftAttachment[]>(initialDraft.attachments);
  const [problem, setProblem] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const canSend = !isBusy && !isPending && blockedReason === null && textInput.value.trim() !== '';

  const addFiles = (files: ReadonlyArray<File>): void => {
    const { accepted, problem: reason } = acceptFiles(attachments.length, files);
    setProblem(reason);
    setAttachments((current) => [...current, ...accepted.map((file) => ({ key: crypto.randomUUID(), file }))]);
  };

  const submit = (): void => {
    // Thrown so the input keeps its text: the form only clears when this returns.
    if (!canSend) throw new Error('The message cannot be sent yet.');
    onSend({ text: textInput.value, attachments });
    setAttachments([]);
    setProblem(null);
  };

  const guardEnter = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    // Enter sends and Shift+Enter adds a line. While sending is not possible, Enter does nothing.
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && !canSend) event.preventDefault();
  };

  const pasteFiles = (event: ClipboardEvent<HTMLTextAreaElement>): void => {
    const files = [...event.clipboardData.files];
    if (files.length === 0) return;
    event.preventDefault();
    addFiles(files);
  };

  const note = problem ?? blockedReason;
  return (
    <div className="mx-auto w-full max-w-3xl px-4 pb-4">
      <input
        aria-hidden
        className="hidden"
        multiple
        onChange={(event) => {
          addFiles([...(event.target.files ?? [])]);
          event.target.value = '';
        }}
        ref={fileInput}
        tabIndex={-1}
        type="file"
      />
      <PromptInput className="rounded-2xl bg-paper" onSubmit={submit}>
        {attachments.length > 0 && (
          <PromptInputHeader>
            <ul aria-label="Attached files" className="flex flex-wrap gap-2">
              {attachments.map((attachment) => (
                <li key={attachment.key}>
                  <AttachmentChip
                    attachment={attachment}
                    onRemove={() => {
                      discardUpload(attachment);
                      setAttachments((current) => current.filter((item) => item.key !== attachment.key));
                      setProblem(null);
                    }}
                  />
                </li>
              ))}
            </ul>
          </PromptInputHeader>
        )}
        <PromptInputBody>
          <PromptInputTextarea
            aria-describedby={note === null ? undefined : 'composer-note'}
            aria-label="Message"
            className="text-base md:text-[15px]"
            onKeyDown={guardEnter}
            onPaste={pasteFiles}
            placeholder={placeholder}
          />
        </PromptInputBody>
        <PromptInputFooter>
          <PromptInputTools className="min-w-0 flex-1 flex-wrap">
            <PromptInputButton
              aria-label="Attach files"
              onClick={() => {
                fileInput.current?.click();
              }}
              tooltip="Attach images or files (up to 4, 5 MB each)"
            >
              <PaperclipIcon aria-hidden />
            </PromptInputButton>
            {children}
          </PromptInputTools>
          <PromptInputSubmit
            aria-label={isBusy ? 'Stop the turn' : 'Send message'}
            disabled={isBusy ? isPending || onStop === undefined : !canSend}
            {...(isBusy ? { status: 'streaming' as const } : {})}
            {...(onStop === undefined ? {} : { onStop })}
          />
        </PromptInputFooter>
      </PromptInput>
      <p aria-live="polite" className="min-h-5 px-1 pt-1.5 text-muted-foreground text-xs" id="composer-note">
        {note ?? hint ?? 'Enter to send, Shift+Enter for a new line.'}
      </p>
    </div>
  );
}

function AttachmentChip({ attachment, onRemove }: { attachment: DraftAttachment; onRemove: () => void }) {
  const { file } = attachment;
  const [preview, setPreview] = useState<string | null>(null);

  // A local preview of the user's own image. The object URL is released with the chip.
  useEffect(() => {
    if (!file.type.startsWith('image/')) return;
    const url = URL.createObjectURL(file);
    setPreview(url);
    return () => {
      URL.revokeObjectURL(url);
    };
  }, [file]);

  return (
    <span className="flex items-center gap-2 rounded-lg border bg-background py-1 pr-1 pl-1.5 text-xs">
      {preview === null ? (
        <FileIcon aria-hidden className="size-4 text-muted-foreground" />
      ) : (
        <img alt="" className="size-8 rounded object-cover" src={preview} />
      )}
      <span className="max-w-40 truncate font-semibold text-foreground" title={file.name}>{file.name}</span>
      <span className="text-muted-foreground">{formatBytes(file.size)}</span>
      <button
        aria-label={`Remove ${file.name}`}
        className="rounded-md p-1.5 text-muted-foreground hover:bg-accent hover:text-foreground"
        onClick={onRemove}
        type="button"
      >
        <XIcon aria-hidden className="size-3.5" />
      </button>
    </span>
  );
}
