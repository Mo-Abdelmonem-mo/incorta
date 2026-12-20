import { CircleCheckIcon } from 'lucide-react';
import { type SyntheticEvent, useState } from 'react';
import { activatePrompt, createPrompt, getPrompts, MAX_PROMPT_BODY_CHARS, MAX_PROMPT_NOTE_CHARS, type PromptList } from '@/api/admin';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { formatDateTime } from '@/lib/format';
import { useResource } from '@/lib/use-resource';
import { cn } from '@/lib/utils';
import { FieldNote, ResourceView, Section, Tag, useAdminFailure } from './parts';

/** The instructions added to every new turn, as numbered versions that are never edited. */
export function PromptsPanel() {
  const prompts = useResource((signal) => getPrompts(signal), []);
  return (
    <ResourceView name="The prompt versions" resource={prompts}>
      {(data) => <PromptsBody onChanged={prompts.set} prompts={data} />}
    </ResourceView>
  );
}

function PromptsBody({ prompts, onChanged }: { prompts: PromptList; onChanged: (prompts: PromptList) => void }) {
  const describe = useAdminFailure();
  const { versions, activeVersion } = prompts;
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);

  const activate = (version: number | null): void => {
    setPending(true);
    setMessage(null);
    activatePrompt(version)
      .then(
        (result) => {
          onChanged({ versions, activeVersion: result.activeVersion });
          setMessage({
            text: result.activeVersion === null ? 'New turns now get no added instructions.' : `Version ${result.activeVersion} is now active for new turns.`,
            error: false,
          });
        },
        (failure: unknown) => {
          setMessage({ text: `The active version was not changed. ${describe(failure)}`, error: true });
        },
      )
      .finally(() => {
        setPending(false);
      });
  };

  return (
    <>
      <Section
        actions={
          <Button
            disabled={pending || activeVersion === null}
            onClick={() => {
              activate(null);
            }}
            size="sm"
            variant="outline"
          >
            Use no added instructions
          </Button>
        }
        description="Instructions added to what every agent is told, on every new turn. A version is never edited: a change is a new version, and any older version can be restored. Running turns keep the version they started with."
        title="Prompt versions"
      >
        <p className="font-semibold text-foreground text-sm">
          {activeVersion === null ? 'No added instructions are in use.' : `Version ${activeVersion} is active.`}
        </p>
        <p aria-live="polite" className={cn('min-h-5 text-sm', message?.error === true ? 'text-destructive' : 'text-muted-foreground')}>
          {message?.text}
        </p>
        {versions.length === 0 ? (
          <p className="text-muted-foreground text-sm">No version has been saved yet.</p>
        ) : (
          <ol aria-label="Prompt versions, newest first" className="grid gap-3">
            {versions.map((version) => {
              const active = version.version === activeVersion;
              return (
                <li className={cn('min-w-0 rounded-lg border p-3', active && 'border-primary')} key={version.version}>
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                    <h3 className="font-bold text-heading text-sm">Version {version.version}</h3>
                    {active && (
                      <Tag className="border-primary">
                        <CircleCheckIcon aria-hidden className="size-3.5" />
                        Active
                      </Tag>
                    )}
                    <span className="text-muted-foreground text-xs tabular-nums">{formatDateTime(version.createdAt)}</span>
                    {!active && (
                      <Button
                        aria-label={`${activeVersion !== null && version.version < activeVersion ? 'Restore' : 'Make active'}: version ${version.version}`}
                        className="ml-auto"
                        disabled={pending}
                        onClick={() => {
                          activate(version.version);
                        }}
                        size="xs"
                        variant="outline"
                      >
                        {activeVersion !== null && version.version < activeVersion ? 'Restore' : 'Make active'}
                      </Button>
                    )}
                  </div>
                  {version.note !== '' && <p className="mt-1 break-words text-foreground text-sm">{version.note}</p>}
                  <pre
                    aria-label={`Text of version ${version.version}`}
                    className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-md bg-background p-2 font-mono text-foreground text-xs"
                    role="group"
                    tabIndex={0}
                  >
                    {version.body}
                  </pre>
                </li>
              );
            })}
          </ol>
        )}
      </Section>
      <NewVersionForm
        onCreated={(created) => {
          onChanged({ versions: [created, ...versions], activeVersion });
        }}
      />
    </>
  );
}

function NewVersionForm({ onCreated }: { onCreated: (version: PromptList['versions'][number]) => void }) {
  const describe = useAdminFailure();
  const [body, setBody] = useState('');
  const [note, setNote] = useState('');
  const [saving, setSaving] = useState(false);
  const [bodyError, setBodyError] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [saved, setSaved] = useState<number | null>(null);

  const submit = (event: SyntheticEvent): void => {
    event.preventDefault();
    if (saving) return;
    setSaved(null);
    setFailure(null);
    if (body.trim() === '') {
      setBodyError('Write the instructions first.');
      return;
    }
    setBodyError(null);
    setSaving(true);
    createPrompt(body.trim(), note.trim())
      .then(
        (created) => {
          onCreated(created);
          setBody('');
          setNote('');
          setSaved(created.version);
        },
        (error: unknown) => {
          setFailure(describe(error));
        },
      )
      .finally(() => {
        setSaving(false);
      });
  };

  return (
    <Section description="Saving does not put a version to use. Make it active afterwards, or try it first in the Playground." title="New version">
      <form className="grid gap-4" noValidate onSubmit={submit}>
        <div className="grid gap-1.5">
          <label className="font-semibold text-sm" htmlFor="prompt-body">
            Instructions
          </label>
          <Textarea
            aria-describedby={bodyError === null ? 'prompt-body-count' : 'prompt-body-error prompt-body-count'}
            aria-invalid={bodyError !== null}
            className="min-h-32 bg-paper font-mono text-sm"
            id="prompt-body"
            maxLength={MAX_PROMPT_BODY_CHARS}
            onChange={(event) => {
              setBody(event.target.value);
            }}
            value={body}
          />
          {bodyError !== null && (
            <FieldNote error id="prompt-body-error">
              {bodyError}
            </FieldNote>
          )}
          <FieldNote id="prompt-body-count">
            <span className="tabular-nums">
              {body.length} of {MAX_PROMPT_BODY_CHARS}
            </span>{' '}
            characters.
          </FieldNote>
        </div>
        <div className="grid gap-1.5">
          <label className="font-semibold text-sm" htmlFor="prompt-note">
            Note (optional)
          </label>
          <Input
            aria-describedby="prompt-note-help"
            className="bg-paper"
            id="prompt-note"
            maxLength={MAX_PROMPT_NOTE_CHARS}
            onChange={(event) => {
              setNote(event.target.value);
            }}
            value={note}
          />
          <FieldNote id="prompt-note-help">What changed and why, in up to {MAX_PROMPT_NOTE_CHARS} characters.</FieldNote>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <Button disabled={saving} type="submit">
            {saving ? 'Saving...' : 'Save version'}
          </Button>
          <p aria-live="polite" className={cn('text-sm', failure === null ? 'text-muted-foreground' : 'text-destructive')}>
            {failure ?? (saved === null ? '' : `Version ${saved} was saved. It is not active yet.`)}
          </p>
        </div>
      </form>
    </Section>
  );
}
