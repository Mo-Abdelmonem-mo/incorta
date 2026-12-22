import { EllipsisIcon } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { type AdminSandbox, type CatalogView, deleteSandbox, getSandboxes, type SandboxesView, saveSandboxWorkspace, stopSandbox } from '@/api/admin';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { formatCount, formatDateTime, formatDuration, formatUsd, MISSING } from '@/lib/format';
import { cn } from '@/lib/utils';
import { useResource } from '@/lib/use-resource';
import { pairLabel } from './catalog';
import { DataTable, EmptyRow, NUM, ResourceView, Section, Tag, TD, TH, useAdminFailure } from './parts';

/** Sandboxes come and go by themselves, so the list is read again while the screen is open. */
const REFRESH_MS = 10_000;

export type SandboxAction = 'save' | 'stop' | 'delete';

/** A chat by the start of its id. Titles are made from what a user wrote, and are not shown here. */
export const shortId = (id: string | null): string => (id === null ? MISSING : id.slice(0, 8));

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${formatCount(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const LIFECYCLES: Readonly<Record<AdminSandbox['lifecycle'], string>> = {
  running: 'Running',
  saving: 'Saving its workspace',
  stopped: 'Stopped, workspace saved',
  warm: 'Warm pool, not in use',
};

/** The state in words: what the application records, and what the sandbox server says when that differs. */
export function sandboxStatusText(sandbox: Pick<AdminSandbox, 'lifecycle' | 'runtimeState' | 'sandboxId'>): string {
  const base = LIFECYCLES[sandbox.lifecycle];
  if (sandbox.sandboxId === null) return base;
  if (sandbox.runtimeState === null) return `${base} (the sandbox server does not report it)`;
  return sandbox.runtimeState.toLowerCase() === 'running' ? base : `${base} (server: ${sandbox.runtimeState})`;
}

/**
 * Why an action cannot be taken on a sandbox right now, or null when it can. The API decides
 * again on every request; this only says the reason before anyone has to try.
 */
export function actionBlocked(action: SandboxAction, sandbox: AdminSandbox, snapshotsAvailable: boolean): string | null {
  if (sandbox.kind === 'warm' || sandbox.chatId === null) return 'A warm-pool sandbox belongs to no chat.';
  if (sandbox.sandboxId === null) return 'This chat has no sandbox, only a saved workspace.';
  if (sandbox.activeTurnId !== null) return 'A turn is running in this chat. Stop the turn first.';
  if (sandbox.lifecycle === 'saving') return 'Its workspace is being saved.';
  if (action !== 'delete' && !snapshotsAvailable) return 'No object storage is configured, so a workspace cannot be saved.';
  return null;
}

/** The one reason to show under a row's menu, when every action or every saving action is blocked. */
export function blockedNote(sandbox: AdminSandbox, snapshotsAvailable: boolean): string | null {
  if (sandbox.kind === 'warm') return null;
  return actionBlocked('delete', sandbox, snapshotsAvailable) ?? actionBlocked('stop', sandbox, snapshotsAvailable);
}

/** Which agent and model work in the sandbox. One in the warm pool has none yet. */
export const workText = ({ agentId, modelId }: Pick<AdminSandbox, 'agentId' | 'modelId'>, catalog: Pick<CatalogView, 'agents' | 'models'> | undefined): string =>
  agentId === null || modelId === null ? MISSING : pairLabel(catalog, { agentId, modelId });

export const turnsText = (turns: number): string => `${formatCount(turns)} ${turns === 1 ? 'turn' : 'turns'}`;

interface Confirmation {
  title: string;
  text: string;
  confirm: string;
  busy: string;
}

/** What is asked before a sandbox is stopped or deleted, saying plainly what is lost. */
export function confirmation(action: 'stop' | 'delete', sandbox: Pick<AdminSandbox, 'chatId' | 'ownerEmail' | 'snapshot'>): Confirmation {
  const whose = `chat ${shortId(sandbox.chatId)}${sandbox.ownerEmail === null ? '' : ` of ${sandbox.ownerEmail}`}`;
  if (action === 'stop') {
    return {
      title: `Stop the sandbox of ${whose}?`,
      text: 'Its files are saved first, and the sandbox is removed only after the saved copy was checked. Everything running in it is lost: processes, a served preview and the agent\u2019s session. The files come back in a new sandbox on the chat\u2019s next turn.',
      confirm: 'Save and stop',
      busy: 'Saving and stopping...',
    };
  }
  const saved =
    sandbox.snapshot === null
      ? 'Nothing of this chat\u2019s workspace has been saved, so all of its files are lost.'
      : `Files changed since the workspace was saved on ${formatDateTime(sandbox.snapshot.createdAt)} are lost; that saved copy is kept.`;
  return {
    title: `Delete the sandbox of ${whose} without saving?`,
    text: `The sandbox is removed now and nothing is saved. Everything running in it is lost: processes, a served preview and the agent\u2019s session. ${saved} The conversation itself is kept.`,
    confirm: 'Delete without saving',
    busy: 'Deleting...',
  };
}

const age = (since: string | null, now: number): string => (since === null ? MISSING : formatDuration(now - Date.parse(since)));

/** Every sandbox and saved workspace, with what an administrator may do to each. */
export function SandboxesPanel({ catalog, tick }: { catalog: CatalogView | undefined; tick: number }) {
  const sandboxes = useResource<SandboxesView>((signal) => getSandboxes(signal), []);
  const { set } = sandboxes;
  // The API asks the sandbox server about each sandbox, which can take longer than the timer:
  // a read is not started while the one before it is still out.
  const reading = useRef(false);
  const refresh = useCallback(() => {
    if (reading.current) return;
    reading.current = true;
    getSandboxes()
      .then(set, () => undefined)
      .finally(() => {
        reading.current = false;
      });
  }, [set]);
  useEffect(() => {
    if (tick > 0) refresh();
  }, [tick, refresh]);
  useEffect(() => {
    const timer = setInterval(() => {
      if (!document.hidden) refresh();
    }, REFRESH_MS);
    return () => {
      clearInterval(timer);
    };
  }, [refresh]);

  return (
    <Section
      description="Every sandbox on this deployment, and every stopped chat whose files are saved. Chats are named by the start of their id and their owner: titles and files are not shown here. The cost is an estimate for all turns of the chat, from the tokens its agents reported."
      title="Sandboxes"
    >
      <ResourceView name="The sandboxes" resource={sandboxes}>
        {(view) => <Sandboxes catalog={catalog} onChanged={refresh} view={view} />}
      </ResourceView>
    </Section>
  );
}

function Sandboxes({ catalog, view, onChanged }: { catalog: CatalogView | undefined; view: SandboxesView; onChanged: () => void }) {
  const report = useAdminFailure();
  const [asking, setAsking] = useState<{ action: 'stop' | 'delete'; sandbox: AdminSandbox } | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ text: string; error: boolean } | null>(null);
  const now = Date.now();

  const run = (action: SandboxAction, sandbox: AdminSandbox): void => {
    const { chatId } = sandbox;
    if (chatId === null || pending !== null) return;
    setPending(chatId);
    setError(null);
    setNotice(null);
    const name = `chat ${shortId(chatId)}`;
    const work: Promise<string> =
      action === 'save'
        ? saveSandboxWorkspace(chatId).then((saved) => `The workspace of ${name} was saved (version ${String(saved.version)}, ${formatBytes(saved.bytes)}). Its sandbox is still running.`)
        : action === 'stop'
          ? stopSandbox(chatId).then((saved) => `The workspace of ${name} was saved (version ${String(saved.version)}) and its sandbox was removed.`)
          : deleteSandbox(chatId).then(() => `The sandbox of ${name} was deleted without saving.`);
    work
      .then(
        (text) => {
          setNotice({ text, error: false });
          setAsking(null);
        },
        (failure: unknown) => {
          // In the dialog while it is open, next to the table otherwise.
          if (action === 'save') setNotice({ text: report(failure), error: true });
          else setError(report(failure));
        },
      )
      .finally(() => {
        setPending(null);
        onChanged();
      });
  };
  const spec = asking === null ? null : confirmation(asking.action, asking.sandbox);

  return (
    <>
      {!view.snapshotsAvailable && (
        <p className="mb-2 rounded-lg border border-warning px-3 py-2 text-foreground text-sm">
          <span className="font-semibold text-warning">Saving is not available.</span> No object storage is configured on the host, so a workspace cannot be saved and a
          sandbox cannot be stopped with its files kept. Deleting without saving still works.
        </p>
      )}
      <DataTable label="Sandboxes">
        <thead>
          <tr>
            <th className={TH} scope="col">
              Owner
            </th>
            <th className={TH} scope="col">
              Chat
            </th>
            <th className={TH} scope="col">
              Status
            </th>
            <th className={TH} scope="col">
              Agent and model
            </th>
            <th className={cn(TH, NUM)} scope="col">
              Est. cost
            </th>
            <th className={cn(TH, NUM)} scope="col">
              Age
            </th>
            <th className={TH} scope="col">
              Last used
            </th>
            <th className={TH} scope="col">
              Expires
            </th>
            <th className={cn(TH, NUM)} scope="col">
              CPU
            </th>
            <th className={cn(TH, NUM)} scope="col">
              Memory
            </th>
            <th className={TH} scope="col">
              Saved workspace
            </th>
            <th className={TH} scope="col">
              Actions
            </th>
          </tr>
        </thead>
        <tbody>
          {view.sandboxes.length === 0 && <EmptyRow columns={12}>No sandbox exists and no workspace is saved.</EmptyRow>}
          {view.sandboxes.map((sandbox) => {
            const note = blockedNote(sandbox, view.snapshotsAvailable);
            const name = `chat ${shortId(sandbox.chatId)}`;
            return (
              <tr key={sandbox.sandboxId ?? sandbox.chatId}>
                <th className={cn(TD, 'max-w-56 truncate font-semibold text-heading')} scope="row" title={sandbox.ownerEmail ?? undefined}>
                  {sandbox.kind === 'warm' ? 'Warm pool' : (sandbox.ownerEmail ?? 'Account without an address')}
                </th>
                <td className={cn(TD, 'font-mono text-xs')} title={sandbox.chatId ?? undefined}>
                  {shortId(sandbox.chatId)}
                </td>
                <td className={cn(TD, 'min-w-48 whitespace-normal')}>
                  {sandboxStatusText(sandbox)}
                  {sandbox.activeTurnId !== null && <Tag className="ml-2">Turn running</Tag>}
                  {sandbox.error !== null && (
                    <span className="block text-destructive text-xs">
                      Last save, stop or restore failed: <span className="font-mono">{sandbox.error}</span>
                    </span>
                  )}
                </td>
                <td className={TD}>{workText(sandbox, catalog)}</td>
                <td className={cn(TD, NUM)}>
                  {sandbox.kind === 'warm' ? MISSING : formatUsd(sandbox.usageCostMicroUsd)}
                  {sandbox.kind === 'chat' && <span className="block text-muted-foreground text-xs">{turnsText(sandbox.turns)}</span>}
                </td>
                <td className={cn(TD, NUM)}>{age(sandbox.createdAt, now)}</td>
                <td className={TD}>{formatDateTime(sandbox.lastUsedAt)}</td>
                <td className={TD}>{formatDateTime(sandbox.expiresAt)}</td>
                <td className={cn(TD, NUM)}>
                  {sandbox.usage === null ? MISSING : `${sandbox.usage.cpuPercent.toFixed(1)}%`}
                  <span className="block text-muted-foreground text-xs">of {sandbox.limits.cpu} CPU</span>
                </td>
                <td className={cn(TD, NUM)}>
                  {sandbox.usage === null ? MISSING : `${formatCount(sandbox.usage.memoryUsedMiB)} MiB`}
                  <span className="block text-muted-foreground text-xs">limit {sandbox.limits.memory}</span>
                </td>
                <td className={TD}>
                  {sandbox.snapshot === null ? (
                    <span className="text-muted-foreground">Not saved</span>
                  ) : (
                    <>
                      Version {sandbox.snapshot.version}, {formatBytes(sandbox.snapshot.bytes)}, {formatCount(sandbox.snapshot.entries)} entries
                      <span className="block text-muted-foreground text-xs">
                        {formatDateTime(sandbox.snapshot.createdAt)} ({sandbox.snapshot.reason})
                      </span>
                    </>
                  )}
                </td>
                <td className={cn(TD, 'whitespace-normal')}>
                  {sandbox.kind === 'warm' ? (
                    <span className="text-muted-foreground text-xs">Managed by the pool</span>
                  ) : (
                    <>
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <Button disabled={pending !== null} size="sm" variant="outline">
                            <EllipsisIcon aria-hidden />
                            {pending === sandbox.chatId ? 'Working...' : 'Manage'}
                            <span className="sr-only"> the sandbox of {name}</span>
                          </Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end">
                          <DropdownMenuItem
                            disabled={actionBlocked('save', sandbox, view.snapshotsAvailable) !== null}
                            onSelect={() => {
                              run('save', sandbox);
                            }}
                          >
                            Save workspace
                          </DropdownMenuItem>
                          <DropdownMenuItem
                            disabled={actionBlocked('stop', sandbox, view.snapshotsAvailable) !== null}
                            onSelect={() => {
                              setError(null);
                              setAsking({ action: 'stop', sandbox });
                            }}
                          >
                            Save and stop
                          </DropdownMenuItem>
                          <DropdownMenuItem
                            disabled={actionBlocked('delete', sandbox, view.snapshotsAvailable) !== null}
                            onSelect={() => {
                              setError(null);
                              setAsking({ action: 'delete', sandbox });
                            }}
                            variant="destructive"
                          >
                            Delete without saving
                          </DropdownMenuItem>
                        </DropdownMenuContent>
                      </DropdownMenu>
                      {note !== null && <span className="mt-1 block max-w-56 text-muted-foreground text-xs">{note}</span>}
                    </>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </DataTable>
      <p aria-live="polite" className={cn('mt-2 min-h-5 text-sm', notice?.error === true ? 'text-destructive' : 'text-muted-foreground')}>
        {notice?.text}
      </p>
      <AlertDialog
        onOpenChange={(open) => {
          if (!open && pending === null) setAsking(null);
        }}
        open={asking !== null}
      >
        <AlertDialogContent>
          {asking !== null && spec !== null && (
            <>
              <AlertDialogHeader>
                <AlertDialogTitle>{spec.title}</AlertDialogTitle>
                <AlertDialogDescription>{spec.text}</AlertDialogDescription>
              </AlertDialogHeader>
              {error !== null && (
                <p className="text-destructive text-sm" role="alert">
                  {error}
                </p>
              )}
              <AlertDialogFooter>
                <AlertDialogCancel disabled={pending !== null}>Cancel</AlertDialogCancel>
                <Button
                  disabled={pending !== null}
                  onClick={() => {
                    run(asking.action, asking.sandbox);
                  }}
                  variant="destructive"
                >
                  {pending !== null ? spec.busy : spec.confirm}
                </Button>
              </AlertDialogFooter>
            </>
          )}
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
