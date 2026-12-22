import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ProviderStatus, ProvidersView } from '@/api/providers';
import { ADMIN_SCREENS, adminPath, routeFromPath } from '@/lib/router';
import {
  credentialInputProblem,
  credentialInUseText,
  credentialProblemText,
  modelVisibilityText,
  ProviderCard,
  ProvidersBody,
  providerStateText,
  testResultText,
} from './ProvidersScreen';

const nothing = (): void => undefined;

const anthropic: ProviderStatus = {
  id: 'anthropic',
  label: 'Anthropic',
  state: 'enabled',
  credential: { source: 'stored', environmentPresent: true, stored: { fingerprint: '1a2b3c4d', setAt: '2026-12-21T10:00:00.000Z', setBy: 'user-1' }, problem: null },
  lastTest: { result: 'ok', at: '2026-12-21T10:05:00.000Z' },
  discovery: { at: '2026-12-21T10:06:00.000Z', visible: ['claude-sonnet-5-5'], unknown: ['claude-other-1'], truncated: false },
  models: [
    { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5' },
    { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5' },
  ],
  destination: { host: 'api.anthropic.com', methods: ['POST'], paths: ['/v1/messages'] },
};

const openai: ProviderStatus = {
  id: 'openai',
  label: 'OpenAI',
  state: 'enabled',
  credential: { source: 'none', environmentPresent: false, stored: null, problem: null },
  lastTest: null,
  discovery: null,
  models: [{ id: 'gpt-5.6-sol', label: 'GPT-5.6 Sol' }],
  destination: { host: 'api.openai.com', methods: ['POST'], paths: ['/v1/responses'] },
};

const card = (provider: ProviderStatus, storageAvailable = true): string =>
  renderToStaticMarkup(<ProviderCard onChanged={nothing} provider={provider} storageAvailable={storageAvailable} />);
/** The markup as a reader would see it: no tags, entities decoded. */
const text = (markup: string): string =>
  markup
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&#x27;|&rsquo;/g, '\u2019')
    .replace(/\s+/g, ' ');

describe('the providers screen in the navigation', () => {
  it('has its own path in the control center', () => {
    expect(ADMIN_SCREENS).toContain('providers');
    expect(adminPath('providers')).toBe('/admin/providers');
    expect(routeFromPath('/admin/providers')).toEqual({ kind: 'admin', screen: 'providers' });
  });
});

describe('providers in words', () => {
  it('names each state and each test result', () => {
    expect((['enabled', 'disabled', 'removed'] as const).map(providerStateText)).toEqual(['Enabled', 'Disabled', 'Removed']);
    expect((['ok', 'unauthorized', 'unreachable', 'unexpected'] as const).map(testResultText)).toEqual([
      'Accepted',
      'Refused by the provider',
      'Provider not reached',
      'Unexpected answer',
    ]);
  });

  it('says which key turns run with, and that a disabled or removed provider has none', () => {
    expect(credentialInUseText(anthropic)).toBe('The credential stored here');
    expect(credentialInUseText({ state: 'enabled', credential: { ...anthropic.credential, source: 'environment', stored: null } })).toBe('The key from the server environment');
    expect(credentialInUseText(openai)).toContain('None');
    expect(credentialInUseText({ ...anthropic, state: 'disabled' })).toBe('None while the provider is disabled.');
    expect(credentialInUseText({ ...anthropic, state: 'removed' })).toContain('removed');
  });

  it('explains a stored credential that is not in use', () => {
    expect(credentialProblemText(null)).toBeNull();
    expect(credentialProblemText('undecryptable')).toContain('could not be decrypted');
    expect(credentialProblemText('master_key_missing')).toContain('no key to decrypt');
  });

  it('says what discovery found for a catalog model, and nothing more than it knows', () => {
    expect(modelVisibilityText(null, 'gpt-5.6-sol')).toBe('Not checked yet');
    expect(modelVisibilityText(anthropic.discovery, 'claude-sonnet-5-5')).toBe('Listed for this key');
    expect(modelVisibilityText(anthropic.discovery, 'claude-haiku-5-5')).toBe('Not listed for this key');
    expect(modelVisibilityText({ at: '', visible: [], unknown: [], truncated: true }, 'claude-haiku-5-5')).toBe('Not in the part of the list that was read');
  });

  it('checks a typed credential the way the API does', () => {
    expect(credentialInputProblem('canary-a-synthetic-credential-0123')).toBeUndefined();
    expect(credentialInputProblem('')).toBe('Enter the credential.');
    expect(credentialInputProblem('canary-short')).toContain('between 20 and 512');
    expect(credentialInputProblem(`canary-${'x'.repeat(520)}`)).toContain('between 20 and 512');
    for (const value of ['canary-with a space-0123456789', 'canary-line\nbreak-0123456789', 'canary-\u00e9-0123456789012345']) {
      expect(credentialInputProblem(value)).toContain('no spaces');
    }
  });
});

describe('a provider on the screen', () => {
  it('shows a stored credential by fingerprint and date, its test and what discovery found', () => {
    const markup = card(anthropic);
    const shown = text(markup);
    expect(shown).toContain('State: Enabled');
    expect(shown).toContain('The credential stored here');
    expect(shown).toContain('Fingerprint 1a2b3c4d');
    expect(shown).toContain('Accepted');
    expect(shown).toContain('POST https://api.anthropic.com/v1/messages');
    expect(shown).toContain('Claude Sonnet 5.5 Listed for this key');
    expect(shown).toContain('Claude Haiku 5.5 Not listed for this key');
    expect(shown).toContain('not in the catalog and so not usable here: claude-other-1.');
    expect(shown).toContain('Replace credential');
    expect(shown).toContain('Revoke stored credential');
    // The field never shows a value and asks the browser to keep out of it.
    expect(markup).toMatch(/<input[^>]*type="password"/);
    expect(markup).toMatch(/<input[^>]*autoComplete="new-password"|<input[^>]*autocomplete="new-password"/);
    expect(markup).toMatch(/<input[^>]*value=""/);
    expect(markup).toMatch(/<label[^>]*for="[^"]+"[^>]*>New credential for Anthropic<\/label>/);
  });

  it('shows a provider without any key: nothing to test, a credential to store, nothing to revoke', () => {
    const markup = card(openai);
    const shown = text(markup);
    expect(shown).toContain('None. Turns for this provider do not start.');
    expect(shown).toContain('Not tested yet');
    expect(shown).toContain('GPT-5.6 Sol Not checked yet');
    expect(shown).toContain('Testing and discovery need a credential.');
    expect(shown).toContain('Store credential');
    expect(shown).not.toContain('Revoke stored credential');
    expect(markup).toMatch(/<button[^>]*disabled=""[^>]*>Test connection/);
    expect(markup).toMatch(/<button[^>]*disabled=""[^>]*>Discover models/);
  });

  it('offers only adding for a removed provider, and enabling for a disabled one', () => {
    const removed = text(card({ ...anthropic, state: 'removed', credential: { ...anthropic.credential, source: 'none', stored: null }, lastTest: null, discovery: null }));
    expect(removed).toContain('State: Removed');
    expect(removed).toContain('Add provider');
    for (const absent of ['Test connection', 'Store credential', 'Replace credential', 'Disable', 'Remove Anthropic']) expect(removed).not.toContain(absent);

    const disabled = text(card({ ...anthropic, state: 'disabled', credential: { ...anthropic.credential, source: 'none' } }));
    expect(disabled).toContain('State: Disabled');
    expect(disabled).toContain('None while the provider is disabled.');
    expect(disabled).toContain('Enable Anthropic');
    expect(disabled).toContain('Test connection');
  });

  it('marks a stored credential that cannot be read as an alert', () => {
    const markup = card({ ...anthropic, credential: { source: 'none', environmentPresent: true, stored: null, problem: 'undecryptable' } });
    expect(markup).toMatch(/role="alert"[^>]*>A stored credential exists but could not be decrypted/);
    expect(text(markup)).toContain('None. Turns for this provider do not start.');
    expect(text(markup)).toContain('is not used in its place');
  });

  it('switches storing off when the server has no encryption key', () => {
    const markup = card(openai, false);
    expect(markup).toMatch(/<input[^>]*disabled=""[^>]*type="password"|<input[^>]*type="password"[^>]*disabled=""/);
    expect(text(markup)).toContain('Storing is off');
  });
});

describe('the whole screen', () => {
  const view: ProvidersView = { providers: [anthropic, openai], storageAvailable: true };

  it('states what cannot be changed here and lists every provider', () => {
    const shown = text(renderToStaticMarkup(<ProvidersBody onChanged={nothing} view={view} />));
    expect(shown).toContain('Spending limits are set on the host');
    expect(shown).toContain('the allowed destinations cannot be widened');
    expect(shown).toContain('Anthropic');
    expect(shown).toContain('OpenAI');
    expect(shown).not.toContain('CREDENTIAL_MASTER_KEY');
  });

  it('says so when nothing can be stored, and when no provider is supported', () => {
    const markup = renderToStaticMarkup(<ProvidersBody onChanged={nothing} view={{ providers: [], storageAvailable: false }} />);
    expect(markup).toContain('data-slot="storage-unavailable"');
    expect(text(markup)).toContain('This build supports no provider.');
  });
});
