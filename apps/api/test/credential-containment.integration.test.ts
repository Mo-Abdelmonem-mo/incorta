import { type AddressInfo, createServer } from 'node:net';
import type { HarnessV1RequestTransformation } from '@ai-sdk/harness';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type CredentialPolicy, LEASE_NAME } from '../src/sandbox/credential-vault-mapping.js';
import type { OpenSandboxSession } from '../src/sandbox/opensandbox-session.js';
import { countInSandbox, credentialRules, sandboxes, sh } from './support/sandbox.js';
import { ScriptedProvider, STAND_IN_HOST } from './support/scripted-provider.js';

// Synthetic credentials. They are never real provider keys and no provider is contacted.
const ANTHROPIC_CANARY = `canary-anthropic-${crypto.randomUUID()}`;
const OPENAI_CANARY = `canary-openai-${crypto.randomUUID()}`;
const placeholder = (): string => `aisdkhc_${crypto.randomUUID().replaceAll('-', '')}${'x'.repeat(11)}`;

const policies = {
  anthropic: { host: STAND_IN_HOST, methods: ['POST'], paths: ['/v1/messages'], header: 'x-api-key', scheme: 'http' },
  openai: { host: STAND_IN_HOST, methods: ['POST'], paths: ['/v1/responses'], header: 'authorization', scheme: 'http' },
} as const satisfies Record<string, CredentialPolicy>;

/** The rule shape the harness adapters send, as captured from the pinned packages. */
const rule = (header: string, sandboxValue: string, realValue: string, host = STAND_IN_HOST): HarnessV1RequestTransformation => ({
  match: { host, headers: [{ key: { exact: header }, value: { exact: sandboxValue } }] },
  transform: { headers: { [header]: realValue } },
});

describe('credential containment with synthetic credentials', () => {
  const provider = new ScriptedProvider();
  let anthropic: OpenSandboxSession;
  let openai: OpenSandboxSession;
  let unbrokered: OpenSandboxSession;
  const anthropicPlaceholder = placeholder();
  const openaiPlaceholder = placeholder();

  /** Makes a request from inside a sandbox and returns what the stand-in saw as the credential. */
  async function send(session: OpenSandboxSession, method: string, path: string, header: string, value: string) {
    const before = provider.requests.length;
    const output = await sh(
      session,
      `node -e "fetch('http://${STAND_IN_HOST}${path}',{method:'${method}',headers:{'${header}':'${value}'}})` +
        `.then(async r=>console.log(r.status, r.headers.get('x-echo'), await r.text()))"`,
    );
    // Exactly this request must have arrived: an assertion about what the stand-in saw is
    // worthless if it is looking at an earlier request.
    expect(provider.requests.length).toBe(before + 1);
    expect(provider.requests.at(-1)).toMatchObject({ method, path: path.split('?')[0] });
    return { seen: provider.requests.at(-1)?.credential, output };
  }

  /**
   * Makes a request the sidecar must not deliver: once a sandbox has a credential for a host,
   * only requests that credential was put into reach that host. Returns what the sandbox saw.
   */
  async function refused(session: OpenSandboxSession, method: string, path: string, header: string, value: string): Promise<string> {
    const before = provider.requests.length;
    const output = await sh(
      session,
      `node -e "fetch('http://${STAND_IN_HOST}${path}',{method:'${method}',headers:{'${header}':'${value}'}})` +
        `.then(async r=>console.log('answered', r.status, await r.text()),()=>console.log('no answer'))"`,
    );
    expect(provider.requests.length).toBe(before);
    return output;
  }

  beforeAll(async () => {
    await provider.start();
    [anthropic, openai, unbrokered] = await Promise.all([
      sandboxes.create({ allowedHosts: [STAND_IN_HOST], credentialPolicy: policies.anthropic }),
      sandboxes.create({ allowedHosts: [STAND_IN_HOST], credentialPolicy: policies.openai }),
      sandboxes.create({ allowedHosts: [STAND_IN_HOST] }),
    ]);
  });

  afterAll(async () => {
    await Promise.all([anthropic, openai, unbrokered].map((session) => session.destroy()));
    await provider.stop();
  });

  it('sends only the placeholder while no credential is stored', async () => {
    const { seen } = await send(anthropic, 'POST', '/v1/messages', 'x-api-key', anthropicPlaceholder);
    expect(seen).toBe(anthropicPlaceholder);
  });

  it('fails closed when the broker is missing or the request for it is wrong', async () => {
    const good = rule('x-api-key', anthropicPlaceholder, ANTHROPIC_CANARY);
    await expect(unbrokered.addRequestTransformations([good])).rejects.toThrow(/no credential policy/);
    await expect(
      anthropic.addRequestTransformations([rule('x-api-key', anthropicPlaceholder, ANTHROPIC_CANARY, 'attacker.example')]),
    ).rejects.toThrow(/not the provider destination/);
    await expect(
      anthropic.addRequestTransformations([rule('authorization', `Bearer ${anthropicPlaceholder}`, `Bearer ${ANTHROPIC_CANARY}`)]),
    ).rejects.toThrow(/only the x-api-key header/);
    await expect(anthropic.addRequestTransformations([good, good])).rejects.toThrow(/exactly one rule/);
    // None of the refused requests left anything behind.
    expect(await credentialRules(anthropic.id)).toEqual({ credentials: [], bindings: [] });
    expect((await send(anthropic, 'POST', '/v1/messages', 'x-api-key', anthropicPlaceholder)).seen).toBe(anthropicPlaceholder);
  });

  it('injects each provider credential only for its own method, path and placeholder', async () => {
    await anthropic.addRequestTransformations([rule('x-api-key', anthropicPlaceholder, ANTHROPIC_CANARY)]);
    await openai.addRequestTransformations([rule('Authorization', `Bearer ${openaiPlaceholder}`, `Bearer ${OPENAI_CANARY}`)]);

    // Authorised requests carry the real value when they arrive.
    const brokered = await send(anthropic, 'POST', '/v1/messages?beta=true', 'x-api-key', anthropicPlaceholder);
    expect(brokered.seen).toBe(ANTHROPIC_CANARY);
    expect((await send(openai, 'POST', '/v1/responses', 'authorization', `Bearer ${openaiPlaceholder}`)).seen).toBe(`Bearer ${OPENAI_CANARY}`);
    // The destination echoed the credential in a response header; the sandbox must not see it.
    expect(brokered.output).not.toContain(ANTHROPIC_CANARY);

    // Wrong method, wrong path, or a value that is not this sandbox's placeholder: nothing is
    // injected, and the request does not reach the provider at all. A key the sandbox brought
    // itself would otherwise be a way to send data to somebody else's account at the provider.
    await refused(anthropic, 'GET', '/v1/messages', 'x-api-key', anthropicPlaceholder);
    await refused(anthropic, 'DELETE', '/v1/messages', 'x-api-key', anthropicPlaceholder);
    await refused(anthropic, 'POST', '/v1/files', 'x-api-key', anthropicPlaceholder);
    await refused(anthropic, 'POST', '/v1/messages/batches', 'x-api-key', anthropicPlaceholder);
    expect(await refused(anthropic, 'POST', '/v1/messages', 'x-api-key', 'guessed-value')).not.toContain(ANTHROPIC_CANARY);
    await refused(openai, 'POST', '/v1/chat/completions', 'authorization', `Bearer ${openaiPlaceholder}`);
  });

  it('answers what Claude Code asks for at every start itself, and still delivers none of it', async () => {
    // Claude Code asks for organisation settings before each session and waits for the answer. With
    // the connection just ended it asks again five times, for about 17 seconds in all.
    for (const path of ['/api/claude_code/settings', '/api/claude_code/policy_limits', '/api/claude_code/settings?a=1']) {
      expect(await refused(anthropic, 'GET', path, 'x-api-key', anthropicPlaceholder)).toBe('answered 404');
      expect(await refused(anthropic, 'GET', path, 'x-api-key', 'guessed-value')).toBe('answered 404');
    }
    // Only those two questions are answered. Everything else still gets nothing.
    expect(await refused(anthropic, 'POST', '/api/claude_code/settings', 'x-api-key', anthropicPlaceholder)).toBe('no answer');
    expect(await refused(anthropic, 'GET', '/api/claude_code/settings/more', 'x-api-key', anthropicPlaceholder)).toBe('no answer');
    expect(await refused(anthropic, 'GET', '/v1/models', 'x-api-key', anthropicPlaceholder)).toBe('no answer');
    expect((await send(anthropic, 'POST', '/v1/messages', 'x-api-key', anthropicPlaceholder)).seen).toBe(ANTHROPIC_CANARY);
  });

  it('reaches the provider host on no port but the ones that pass through the credential proxy', async () => {
    // A listener on the same host as the provider stand-in, on a port the proxy does not handle.
    let connections = 0;
    const elsewhere = createServer((socket) => {
      connections += 1;
      socket.destroy();
    });
    await new Promise<void>((resolve) => elsewhere.listen(0, '0.0.0.0', resolve));
    try {
      const { port } = elsewhere.address() as AddressInfo;
      const output = await sh(
        anthropic,
        `node -e "const s=require('net').connect(${String(port)},'${STAND_IN_HOST}');s.setTimeout(4000);` +
          `s.on('connect',()=>{console.log('connected');s.destroy()});s.on('timeout',()=>{console.log('no answer');s.destroy()});s.on('error',()=>console.log('no answer'))"`,
      );
      expect(output).toBe('no answer');
      expect(connections).toBe(0);
    } finally {
      await new Promise((resolve) => elsewhere.close(resolve));
    }
  });

  it('keeps the two providers apart', async () => {
    // A placeholder is bound to the sandbox it was issued for.
    await refused(openai, 'POST', '/v1/responses', 'authorization', `Bearer ${anthropicPlaceholder}`);
    await refused(anthropic, 'POST', '/v1/messages', 'x-api-key', openaiPlaceholder);
    // The Anthropic sandbox has no rule for the OpenAI endpoint, and the other way round.
    await refused(anthropic, 'POST', '/v1/responses', 'authorization', `Bearer ${anthropicPlaceholder}`);
    await refused(openai, 'POST', '/v1/messages', 'x-api-key', openaiPlaceholder);
    // Neither sandbox holds either credential.
    for (const session of [anthropic, openai]) {
      expect(await countInSandbox(session, ANTHROPIC_CANARY)).toBe('0');
      expect(await countInSandbox(session, OPENAI_CANARY)).toBe('0');
    }
  });

  it('replaces the credential on a repeat instead of accumulating entries', async () => {
    const rotated = `${ANTHROPIC_CANARY}-rotated`;
    await anthropic.addRequestTransformations([rule('x-api-key', anthropicPlaceholder, rotated)]);
    expect(await credentialRules(anthropic.id)).toEqual({ credentials: ['provider'], bindings: [expect.stringMatching(LEASE_NAME)] });
    expect((await send(anthropic, 'POST', '/v1/messages', 'x-api-key', anthropicPlaceholder)).seen).toBe(rotated);
  });

  it('stops injecting as soon as the credential is revoked', async () => {
    await anthropic.revokeCredentials();
    expect(await credentialRules(anthropic.id)).toEqual({ credentials: [], bindings: [] });
    // Nothing is put into the request any more, so it is not delivered either.
    await refused(anthropic, 'POST', '/v1/messages', 'x-api-key', anthropicPlaceholder);
    // Revoking twice, or with nothing stored, is not an error.
    await anthropic.revokeCredentials();
    // The other sandbox is unaffected.
    expect((await send(openai, 'POST', '/v1/responses', 'authorization', `Bearer ${openaiPlaceholder}`)).seen).toBe(`Bearer ${OPENAI_CANARY}`);
  });

  it('stops using a stored credential by itself once its time is up, without the API removing it', async () => {
    const leased = await sandboxes.create({ allowedHosts: [STAND_IN_HOST], credentialPolicy: policies.anthropic, credentialLifetimeSeconds: 6 });
    try {
      const own = placeholder();
      const request = `node -e "fetch('http://${STAND_IN_HOST}/v1/messages',{method:'POST',headers:{'x-api-key':'${own}'}}).then(r=>console.log('status',r.status),e=>console.log('failed',e.cause?.code??e.message))"`;
      await leased.addRequestTransformations([rule('x-api-key', own, ANTHROPIC_CANARY)]);
      // The stand-in has no scripted answer for an empty request; any status means it arrived.
      expect(await sh(leased, request)).toContain('status ');
      expect(provider.requests.at(-1)?.credential).toBe(ANTHROPIC_CANARY);
      // Nothing touches the vault from here on: this is the API that died mid-turn.
      await new Promise((resolve) => setTimeout(resolve, 8000));
      const before = provider.requests.length;
      expect(await sh(leased, request)).toContain('failed');
      expect(provider.requests.length).toBe(before);
      expect((await credentialRules(leased.id)).bindings).toHaveLength(1);
      // Storing it again is a new lease.
      await leased.addRequestTransformations([rule('x-api-key', own, ANTHROPIC_CANARY)]);
      expect(await sh(leased, request)).toContain('status ');
      expect(provider.requests.at(-1)?.credential).toBe(ANTHROPIC_CANARY);
    } finally {
      await leased.destroy();
    }
  }, 120_000);

  it('blanks the credential out of response bodies and refuses a compressed answer', async () => {
    await anthropic.addRequestTransformations([rule('x-api-key', anthropicPlaceholder, ANTHROPIC_CANARY)]);
    for (const mode of ['body', 'split']) {
      const { seen, output } = await send(anthropic, 'POST', `/v1/messages?echo=${mode}`, 'x-api-key', anthropicPlaceholder);
      expect(seen).toBe(ANTHROPIC_CANARY);
      expect(output).not.toContain(ANTHROPIC_CANARY);
      expect(output).toContain(`Incorrect API key provided: ${'*'.repeat(ANTHROPIC_CANARY.length)}`);
    }
    // Hex and Base64 forms of it are blanked as well, wherever in the encoded text it starts.
    const encoded = await send(anthropic, 'POST', '/v1/messages?echo=encoded', 'x-api-key', anthropicPlaceholder);
    const hex = Buffer.from(ANTHROPIC_CANARY).toString('hex');
    const base64 = Buffer.from(ANTHROPIC_CANARY).toString('base64').replace(/=+$/, '');
    expect(encoded.output).toContain('Incorrect API key provided: ');
    expect(encoded.output.toLowerCase()).not.toContain(hex.slice(0, 24));
    expect(encoded.output).not.toContain(base64.slice(0, 16));
    for (const lead of ['x', 'xy']) {
      // Past the first four characters, which also encode the bytes in front of the key.
      const inside = Buffer.from(`${lead}${ANTHROPIC_CANARY}`).toString('base64').slice(4, 24);
      expect(encoded.output).not.toContain(inside);
      expect(encoded.output).not.toContain(inside.replaceAll('+', '-').replaceAll('/', '_'));
    }
    // A request without the credential is left alone, compressed or not.
    const plain = await send(unbrokered, 'POST', '/v1/messages?echo=gzip', 'x-api-key', 'not-a-placeholder');
    expect(plain.output).toContain('Incorrect API key provided: not-a-placeholder');

    const before = provider.requests.length;
    const refused = await sh(
      anthropic,
      `node -e "fetch('http://${STAND_IN_HOST}/v1/messages?echo=gzip',{method:'POST',headers:{'x-api-key':'${anthropicPlaceholder}'}})` +
        `.then(async r=>console.log('ANSWERED', await r.text()),()=>console.log('REFUSED'))"`,
    );
    expect(provider.requests.length).toBe(before + 1);
    expect(provider.requests.at(-1)?.credential).toBe(ANTHROPIC_CANARY);
    expect(refused).toBe('REFUSED');
  });

  it('stops attaching the credential once a sandbox has used it sixty times in a minute', async () => {
    await openai.addRequestTransformations([rule('Authorization', `Bearer ${openaiPlaceholder}`, `Bearer ${OPENAI_CANARY}`)]);
    const before = provider.requests.length;
    const outcome = await sh(
      openai,
      `node -e "(async()=>{let ok=0,refused=0;for(let i=0;i<70;i++){await fetch('http://${STAND_IN_HOST}/v1/responses',` +
        `{method:'POST',headers:{authorization:'Bearer ${openaiPlaceholder}'}}).then(async r=>{await r.text();ok++},()=>{refused++})}` +
        `console.log(ok,refused)})()"`,
    );
    const [answered, refused] = outcome.split(' ').map(Number);
    const arrived = provider.requests.slice(before);
    expect(answered).toBeLessThanOrEqual(60);
    expect(refused).toBeGreaterThanOrEqual(10);
    // What was refused never left the sidecar, with or without the credential.
    expect(arrived.length).toBe(answered);
    expect(arrived.every((request) => request.credential === `Bearer ${OPENAI_CANARY}`)).toBe(true);
  });
});
