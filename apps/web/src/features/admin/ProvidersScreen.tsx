import { type SyntheticEvent, useId, useState } from 'react';
import {
  addProvider,
  discoverProviderModels,
  getProviders,
  type ProbeResult,
  type ProviderStatus,
  type ProvidersView,
  removeProvider,
  revokeProviderCredential,
  setProviderCredential,
  setProviderEnabled,
  testProvider,
} from '@/api/providers';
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
import { Input } from '@/components/ui/input';
import { formatDateTime } from '@/lib/format';
import { useResource } from '@/lib/use-resource';
import { cn } from '@/lib/utils';
import { DataTable, FieldNote, PageHeader, ResourceView, Section, Tag, TD, TH, useAdminFailure } from './parts';
import { type Message, Outcome } from './RoutingScreen';

const STATES: Readonly<Record<ProviderStatus['state'], { label: string; tone: string }>> = {
  enabled: { label: 'Enabled', tone: 'border-success text-success' },
  disabled: { label: 'Disabled', tone: 'border-warning text-warning' },
  removed: { label: 'Removed', tone: 'text-muted-foreground' },
};

export const providerStateText = (state: ProviderStatus['state']): string => STATES[state].label;

/** Which key turns run with right now, in words. */
export function credentialInUseText(provider: Pick<ProviderStatus, 'state' | 'credential'>): string {
  if (provider.state === 'removed') return 'None. The provider is removed, so no key is used for it.';
  if (provider.state === 'disabled') return 'None while the provider is disabled.';
  if (provider.credential.source === 'stored') return 'The credential stored here';
  if (provider.credential.source === 'environment') return 'The key from the server environment';
  return 'None. Turns for this provider do not start.';
}

const PROBLEMS: Readonly<Record<NonNullable<ProviderStatus['credential']['problem']>, string>> = {
  undecryptable:
    'A stored credential exists but could not be decrypted with this server\u2019s key. Turns for this provider do not start, and the key from the server environment is not used in its place. Store the credential again, restore the key it was stored with, or revoke it.',
  master_key_missing: 'A stored credential exists, but this server has no key to decrypt it. Turns for this provider do not start, and the key from the server environment is not used in its place. Restore the server\u2019s key, or revoke the stored credential.',
};

export const credentialProblemText = (problem: ProviderStatus['credential']['problem']): string | null => (problem === null ? null : PROBLEMS[problem]);

const RESULTS: Readonly<Record<ProbeResult, { label: string; tone: string }>> = {
  ok: { label: 'Accepted', tone: 'border-success text-success' },
  unauthorized: { label: 'Refused by the provider', tone: 'border-destructive text-destructive' },
  unreachable: { label: 'Provider not reached', tone: 'border-warning text-warning' },
  unexpected: { label: 'Unexpected answer', tone: 'border-warning text-warning' },
};

export const testResultText = (result: ProbeResult): string => RESULTS[result].label;

/** Whether the key could see a catalog model when discovery last ran. */
export function modelVisibilityText(discovery: ProviderStatus['discovery'], modelId: string): string {
  if (discovery === null) return 'Not checked yet';
  if (discovery.visible.includes(modelId)) return 'Listed for this key';
  return discovery.truncated ? 'Not in the part of the list that was read' : 'Not listed for this key';
}

/** What is wrong with a typed credential, or undefined. The API checks the same shape again. */
export function credentialInputProblem(value: string): string | undefined {
  if (value === '') return 'Enter the credential.';
  if (!/^[\x21-\x7e]+$/.test(value)) return 'A credential has no spaces, line breaks or characters outside plain ASCII. Paste it again.';
  if (value.length < 20 || value.length > 512) return 'A credential is between 20 and 512 characters long.';
  return undefined;
}

/** Providers, the credential each one runs with, and whether that credential is accepted. */
export function ProvidersScreen() {
  const resource = useResource<ProvidersView>((signal) => getProviders(signal), []);
  const { set } = resource;
  return (
    <>
      <PageHeader
        description="Which model providers are in use, and the API key each one runs with. A key stored here is encrypted on the server and is never shown again: only when it was set, by whom and a fingerprint."
        title="Providers & API Keys"
      />
      <ResourceView name="The providers" resource={resource}>
        {(view) => <ProvidersBody onChanged={set} view={view} />}
      </ResourceView>
    </>
  );
}

export function ProvidersBody({ view, onChanged }: { view: ProvidersView; onChanged: (view: ProvidersView) => void }) {
  return (
    <>
      <Section title="Fixed on the server">
        <ul className="grid list-disc gap-1 pl-5 text-foreground text-sm">
          <li>
            Spending limits are set on the host and under Limits &amp; Security. Nothing on this screen raises them, and a new key does not come with a new
            limit.
          </li>
          <li>
            Where a key may be sent is fixed in the application for each provider: one host, over HTTPS, on the paths shown below. No address, path or
            header can be entered here, and the allowed destinations cannot be widened.
          </li>
          <li>Only the providers listed here are supported. Models are the ones in the catalog; discovering what a key can see adds none.</li>
        </ul>
        {!view.storageAvailable && (
          <p className="mt-3 rounded-lg border border-warning px-3 py-2 text-foreground text-sm" data-slot="storage-unavailable" role="note">
            This server has no key for encrypting stored credentials (CREDENTIAL_MASTER_KEY), so none can be stored here. Keys from the server
            environment keep working. Run <code>pnpm setup:env</code> on the host and restart the API to enable storing.
          </p>
        )}
      </Section>
      {view.providers.length === 0 ? (
        <Section title="Providers">
          <p className="text-muted-foreground text-sm">This build supports no provider.</p>
        </Section>
      ) : (
        view.providers.map((provider) => <ProviderCard key={provider.id} onChanged={onChanged} provider={provider} storageAvailable={view.storageAvailable} />)
      )}
    </>
  );
}

type Confirmation = 'remove' | 'revoke' | 'disable';

const CONFIRMATIONS: Readonly<Record<Confirmation, { title: (label: string) => string; text: string; confirm: string; busy: string }>> = {
  remove: {
    title: (label) => `Remove ${label}?`,
    text: 'No new turn can use this provider, and no key is used for it, including the one from the server environment. A credential stored here is destroyed and cannot be recovered. Running turns are not stopped. You can add the provider again later; it comes back disabled.',
    confirm: 'Remove provider',
    busy: 'Removing...',
  },
  revoke: {
    title: (label) => `Revoke the stored credential of ${label}?`,
    text: 'The stored credential is destroyed and cannot be recovered. From the next turn the provider uses the key from the server environment if there is one, and otherwise has no key. This does not cancel the key at the provider: do that in the provider\u2019s own console.',
    confirm: 'Revoke credential',
    busy: 'Revoking...',
  },
  disable: {
    title: (label) => `Disable ${label}?`,
    text: 'No new turn can use this provider until it is enabled again. Its credential is kept. Running turns are not stopped.',
    confirm: 'Disable provider',
    busy: 'Disabling...',
  },
};

interface ProviderCardProps {
  provider: ProviderStatus;
  storageAvailable: boolean;
  onChanged: (view: ProvidersView) => void;
}

export function ProviderCard({ provider, storageAvailable, onChanged }: ProviderCardProps) {
  const describe = useAdminFailure();
  const { id, label, state, credential, lastTest, discovery } = provider;
  /** The action in progress, by the words on its button. One at a time per provider. */
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<Message | null>(null);
  const [confirming, setConfirming] = useState<Confirmation | null>(null);
  const [confirmError, setConfirmError] = useState<string | null>(null);

  const run = (name: string, request: () => Promise<ProvidersView>, done: (next: ProviderStatus | undefined) => string, failed: string): void => {
    if (busy !== null) return;
    setBusy(name);
    setMessage(null);
    request()
      .then(
        (view) => {
          onChanged(view);
          setMessage({ text: done(view.providers.find((candidate) => candidate.id === id)), error: false });
        },
        (failure: unknown) => {
          setMessage({ text: `${failed} ${describe(failure)}`, error: true });
        },
      )
      .finally(() => {
        setBusy(null);
      });
  };

  const confirm = (): void => {
    if (confirming === null || busy !== null) return;
    const kind = confirming;
    const request = kind === 'remove' ? removeProvider(id) : kind === 'revoke' ? revokeProviderCredential(id) : setProviderEnabled(id, false);
    setBusy(kind);
    setConfirmError(null);
    request
      .then(
        (view) => {
          onChanged(view);
          setConfirming(null);
          setMessage({
            text: kind === 'remove' ? `${label} was removed.` : kind === 'revoke' ? `The stored credential of ${label} was revoked.` : `${label} was disabled.`,
            error: false,
          });
        },
        (failure: unknown) => {
          setConfirmError(describe(failure));
        },
      )
      .finally(() => {
        setBusy(null);
      });
  };

  const problem = credentialProblemText(credential.problem);
  const hasKey = state !== 'removed' && (credential.stored !== null || (credential.problem === null && credential.environmentPresent));
  const spec = confirming === null ? null : CONFIRMATIONS[confirming];

  return (
    <Section
      actions={
        <Tag className={STATES[state].tone}>
          <span className="sr-only">State: </span>
          {STATES[state].label}
        </Tag>
      }
      title={label}
    >
      <dl className="grid gap-x-6 gap-y-3 text-sm sm:grid-cols-2 lg:grid-cols-3" data-slot="provider-facts">
        <div className="min-w-0">
          <dt className="text-muted-foreground text-xs">Key in use for turns</dt>
          <dd className="font-semibold text-heading" data-slot="credential-source">
            {credentialInUseText(provider)}
          </dd>
        </div>
        <div className="min-w-0">
          <dt className="text-muted-foreground text-xs">Credential stored here</dt>
          <dd className="text-foreground" data-slot="stored-credential">
            {credential.stored === null ? (
              'None'
            ) : (
              <>
                Fingerprint <code className="font-semibold text-heading">{credential.stored.fingerprint}</code>, set {formatDateTime(credential.stored.setAt)}
              </>
            )}
          </dd>
        </div>
        <div className="min-w-0">
          <dt className="text-muted-foreground text-xs">Key in the server environment</dt>
          <dd className="text-foreground">{credential.environmentPresent ? 'Present' : 'Not set'}</dd>
        </div>
        <div className="min-w-0">
          <dt className="text-muted-foreground text-xs">Last connection test</dt>
          <dd className="flex flex-wrap items-center gap-x-2 gap-y-1 text-foreground" data-slot="last-test">
            {lastTest === null ? (
              'Not tested yet'
            ) : (
              <>
                <Tag className={RESULTS[lastTest.result].tone}>{RESULTS[lastTest.result].label}</Tag>
                <span>{formatDateTime(lastTest.at)}</span>
              </>
            )}
          </dd>
        </div>
        <div className="min-w-0 sm:col-span-2">
          <dt className="text-muted-foreground text-xs">A turn&rsquo;s key is attached only to</dt>
          <dd className="break-words text-foreground">
            {provider.destination.methods.join(', ')} https://{provider.destination.host}
            {provider.destination.paths.join(', ')}
          </dd>
        </div>
      </dl>
      {problem !== null && (
        <p className="mt-3 text-destructive text-sm" role="alert">
          {problem}
        </p>
      )}

      <div className="mt-4 flex flex-wrap items-center gap-2">
        {state === 'removed' ? (
          <Button
            disabled={busy !== null}
            onClick={() => {
              run('add', () => addProvider(id), () => `${label} was added. It is disabled until you enable it.`, `${label} was not added.`);
            }}
            size="sm"
          >
            {busy === 'add' ? 'Adding...' : 'Add provider'}
            <span className="sr-only"> {label}</span>
          </Button>
        ) : (
          <>
            {state === 'enabled' ? (
              <Button
                disabled={busy !== null}
                onClick={() => {
                  setConfirmError(null);
                  setConfirming('disable');
                }}
                size="sm"
                variant="outline"
              >
                Disable<span className="sr-only"> {label}</span>
              </Button>
            ) : (
              <Button
                disabled={busy !== null}
                onClick={() => {
                  run('enable', () => setProviderEnabled(id, true), () => `${label} was enabled. Turns that start from now on can use it.`, `${label} was not enabled.`);
                }}
                size="sm"
              >
                {busy === 'enable' ? 'Enabling...' : 'Enable'}
                <span className="sr-only"> {label}</span>
              </Button>
            )}
            <Button
              disabled={busy !== null || !hasKey}
              onClick={() => {
                run(
                  'test',
                  () => testProvider(id),
                  (next) => (next?.lastTest == null ? 'The connection was tested.' : `Connection test: ${testResultText(next.lastTest.result)}.`),
                  'The connection was not tested.',
                );
              }}
              size="sm"
              variant="outline"
            >
              {busy === 'test' ? 'Testing...' : 'Test connection'}
              <span className="sr-only"> to {label}</span>
            </Button>
            <Button
              disabled={busy !== null || !hasKey}
              onClick={() => {
                run(
                  'discover',
                  () => discoverProviderModels(id),
                  (next) =>
                    next?.lastTest?.result === 'ok'
                      ? 'The list of models this key can see was read. The catalog is unchanged.'
                      : `The models were not read. ${next?.lastTest == null ? '' : `${testResultText(next.lastTest.result)}.`}`,
                  'The models were not read.',
                );
              }}
              size="sm"
              variant="outline"
            >
              {busy === 'discover' ? 'Reading...' : 'Discover models'}
              <span className="sr-only"> of {label}</span>
            </Button>
            <Button
              disabled={busy !== null}
              onClick={() => {
                setConfirmError(null);
                setConfirming('remove');
              }}
              size="sm"
              variant="outline"
            >
              Remove<span className="sr-only"> {label}</span>
            </Button>
          </>
        )}
      </div>
      {state !== 'removed' && !hasKey && <FieldNote>Testing and discovery need a credential.</FieldNote>}
      <Outcome className="mt-2" message={message} />

      {state !== 'removed' && (
        <CredentialForm
          disabled={busy !== null}
          hasStored={credential.stored !== null || credential.problem !== null}
          label={label}
          onRevoke={() => {
            setConfirmError(null);
            setConfirming('revoke');
          }}
          onStored={onChanged}
          providerId={id}
          storageAvailable={storageAvailable}
        />
      )}

      <h3 className="mt-5 mb-2 font-semibold text-sm">Catalog models</h3>
      <DataTable label={`Catalog models of ${label}`}>
        <thead>
          <tr>
            <th className={TH} scope="col">
              Model
            </th>
            <th className={TH} scope="col">
              Seen by the key
            </th>
          </tr>
        </thead>
        <tbody>
          {provider.models.length === 0 && (
            <tr>
              <td className="px-3 py-4 text-muted-foreground text-sm" colSpan={2}>
                The catalog has no model for this provider.
              </td>
            </tr>
          )}
          {provider.models.map((model) => (
            <tr key={model.id}>
              <th className={cn(TD, 'font-semibold text-heading')} scope="row">
                {model.label}
              </th>
              <td className={TD}>{modelVisibilityText(discovery, model.id)}</td>
            </tr>
          ))}
        </tbody>
      </DataTable>
      {discovery !== null && (
        <div className="mt-2 grid gap-1 text-sm" data-slot="discovery">
          <p className="text-muted-foreground">
            Models read {formatDateTime(discovery.at)}.{discovery.truncated ? ' The provider\u2019s list was longer than what was read.' : ''}
          </p>
          {discovery.unknown.length > 0 && (
            <p className="break-words text-muted-foreground">
              Also listed for this key, but not in the catalog and so not usable here: {discovery.unknown.join(', ')}.
            </p>
          )}
        </div>
      )}

      <AlertDialog
        onOpenChange={(open) => {
          if (!open && busy === null) setConfirming(null);
        }}
        open={confirming !== null}
      >
        <AlertDialogContent>
          {spec !== null && (
            <>
              <AlertDialogHeader>
                <AlertDialogTitle>{spec.title(label)}</AlertDialogTitle>
                <AlertDialogDescription>{spec.text}</AlertDialogDescription>
              </AlertDialogHeader>
              {confirmError !== null && (
                <p className="text-destructive text-sm" role="alert">
                  {confirmError}
                </p>
              )}
              <AlertDialogFooter>
                <AlertDialogCancel disabled={busy !== null}>Cancel</AlertDialogCancel>
                <Button disabled={busy !== null} onClick={confirm} variant={confirming === 'disable' ? 'default' : 'destructive'}>
                  {busy === null ? spec.confirm : spec.busy}
                </Button>
              </AlertDialogFooter>
            </>
          )}
        </AlertDialogContent>
      </AlertDialog>
    </Section>
  );
}

interface CredentialFormProps {
  providerId: string;
  label: string;
  hasStored: boolean;
  storageAvailable: boolean;
  disabled: boolean;
  onStored: (view: ProvidersView) => void;
  onRevoke: () => void;
}

/**
 * The one place a credential is typed. The field is a password field that the browser is asked
 * not to fill or remember; its value is dropped from this component the moment it is sent, and
 * nothing the server answers contains it.
 */
function CredentialForm({ providerId, label, hasStored, storageAvailable, disabled, onStored, onRevoke }: CredentialFormProps) {
  const describe = useAdminFailure();
  const inputId = useId();
  const [value, setValue] = useState('');
  const [problem, setProblem] = useState<string | undefined>(undefined);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<Message | null>(null);
  const verb = hasStored ? 'Replace' : 'Store';

  const submit = (event: SyntheticEvent): void => {
    event.preventDefault();
    if (saving || disabled || !storageAvailable) return;
    setMessage(null);
    const typed = value;
    const found = credentialInputProblem(typed);
    setProblem(found);
    if (found !== undefined) return;
    // Out of the component's state before the request leaves, whatever its outcome.
    setValue('');
    setSaving(true);
    setProviderCredential(providerId, typed)
      .then(
        (view) => {
          onStored(view);
          const print = view.providers.find((candidate) => candidate.id === providerId)?.credential.stored?.fingerprint;
          setMessage({
            text: `The credential of ${label} was ${hasStored ? 'replaced' : 'stored'}${print === undefined ? '' : `, fingerprint ${print}`}. Turns that start from now on use it.`,
            error: false,
          });
        },
        (failure: unknown) => {
          setMessage({ text: `Nothing was stored. ${describe(failure)} Enter the credential again.`, error: true });
        },
      )
      .finally(() => {
        setSaving(false);
      });
  };

  return (
    <form autoComplete="off" className="mt-5 grid gap-2 border-t pt-4" noValidate onSubmit={submit}>
      <label className="font-semibold text-sm" htmlFor={inputId}>
        {hasStored ? `New credential for ${label}` : `Credential for ${label}`}
      </label>
      <div className="flex min-w-0 flex-wrap items-start gap-2">
        <Input
          aria-describedby={`${inputId}-hint${problem === undefined ? '' : ` ${inputId}-error`}`}
          aria-invalid={problem !== undefined}
          autoCapitalize="none"
          autoComplete="new-password"
          autoCorrect="off"
          className="min-w-0 flex-1 basis-56 bg-paper"
          disabled={!storageAvailable || saving}
          id={inputId}
          maxLength={512}
          onChange={(event) => {
            setValue(event.target.value);
            setProblem(undefined);
          }}
          spellCheck={false}
          type="password"
          value={value}
        />
        <Button disabled={!storageAvailable || saving || disabled} type="submit">
          {saving ? 'Storing...' : `${verb} credential`}
          <span className="sr-only"> of {label}</span>
        </Button>
        {hasStored && (
          <Button disabled={saving || disabled} onClick={onRevoke} type="button" variant="outline">
            Revoke stored credential<span className="sr-only"> of {label}</span>
          </Button>
        )}
      </div>
      {problem !== undefined && (
        <FieldNote error id={`${inputId}-error`}>
          {problem}
        </FieldNote>
      )}
      <FieldNote id={`${inputId}-hint`}>
        {storageAvailable
          ? hasStored
            ? 'Replacing destroys the stored credential and uses the new one from the next turn. It is encrypted on the server and cannot be read back here.'
            : 'It is encrypted on the server, cannot be read back here, and takes the place of the key from the server environment from the next turn.'
          : 'Storing is off: this server has no key for encrypting stored credentials.'}
      </FieldNote>
      <Outcome message={message} />
    </form>
  );
}
