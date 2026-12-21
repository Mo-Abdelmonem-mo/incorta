/**
 * A read-only mirror of one npm registry, for sandboxes that have no other way out.
 *
 * It exists so that an agent can install packages without the sandbox being allowed to reach
 * the internet. Everything it will not do is the point:
 *   - only GET and HEAD, so nothing can be published, no account can be used, and nothing a
 *     sandbox sends is stored anywhere;
 *   - only package metadata and package tarballs, recognised by the shape of the path;
 *   - one fixed upstream, over verified HTTPS, and a redirect from it is never followed;
 *   - no request header, query string or body is passed on;
 *   - only for a sandbox the API issued a token to, and each within its own request limits, so
 *     one sandbox cannot use up what the others need. Every sandbox reaches this port from the
 *     same address, which is why the token, not the address, says who is asking.
 * What remains: the package name in the path reaches the registry, so a sandbox can still
 * signal a few bytes per request to the registry's logs. The request limit bounds that.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';

const NAME = '[a-z0-9~][a-z0-9._~-]*';
const PACKAGE = `(?:@${NAME}(?:/|%2f))?${NAME}`;
const METADATA = new RegExp(`^/${PACKAGE}$`, 'i');
const TARBALL = new RegExp(`^/(?:@${NAME}/)?${NAME}/-/${NAME}\\.tgz$`, 'i');
/** `/c/<client id>.<signature>/<registry path>` */
const CLIENT_PATH = /^\/c\/([a-f0-9]{32})\.([A-Za-z0-9_-]{43})(\/.*)$/;
const MAX_URL_LENGTH = 512;
const MAX_METADATA_BYTES = 64 * 1024 * 1024;
const MAX_TARBALL_BYTES = 256 * 1024 * 1024;
const UPSTREAM_TIMEOUT_MS = 60_000;
const WINDOW_MS = 60_000;

const sign = (secret, clientId) => createHmac('sha256', secret).update(clientId).digest('base64url');

/** The path prefix one sandbox uses. Only the holder of the secret can make one. */
export function clientPrefix(secret, clientId) {
  return `/c/${clientId}.${sign(secret, clientId)}`;
}

/**
 * Replaces every `from` with `to` in a stream of chunks without holding the stream in memory.
 * The end of a chunk that could be the start of `from` is kept until the next chunk decides it.
 * Call with `null` to get what is still held at the end.
 */
export function replaceInStream(from, to) {
  let held = '';
  return (chunk) => {
    // latin1 maps every byte to one character and back, so nothing is altered but the match.
    const text = (held + (chunk === null ? '' : chunk.toString('latin1'))).replaceAll(from, to);
    let keep = 0;
    if (chunk !== null) {
      for (let size = Math.min(from.length - 1, text.length); size > 0; size -= 1) {
        if (from.startsWith(text.slice(-size))) {
          keep = size;
          break;
        }
      }
    }
    held = text.slice(text.length - keep);
    return Buffer.from(text.slice(0, text.length - keep), 'latin1');
  };
}

/**
 * @param {{ upstream: string, publicUrl: string, tokenSecret: string, requestsPerMinute: number,
 *   maxConcurrent?: number, maxQueued?: number, log?: (line: string) => void }} options
 * `publicUrl` is the address sandboxes use for this mirror; tarball links are rewritten to it.
 * The limits are per sandbox: requests a minute, requests in progress, and requests waiting.
 */
export function createRegistryProxy({ upstream, publicUrl, tokenSecret, requestsPerMinute, maxConcurrent = 8, maxQueued = 256, log = console.log }) {
  if (typeof tokenSecret !== 'string' || tokenSecret.length < 32) throw new Error('A token secret of at least 32 characters is required.');
  const upstreamOrigin = new URL(upstream).origin;
  const publicOrigin = new URL(publicUrl).origin;
  /** @type {Map<string, { windowStart: number, count: number, active: number, waiting: Array<() => void> }>} */
  const clients = new Map();

  const refuse = (response, status, reason) => {
    response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify({ error: reason }));
  };

  /** Counts the request against its sandbox and waits for a free slot. False when it is over a limit. */
  async function admit(clientId) {
    const now = Date.now();
    for (const [id, state] of clients) {
      if (state.active === 0 && state.waiting.length === 0 && now - state.windowStart >= WINDOW_MS) clients.delete(id);
    }
    const client = clients.get(clientId) ?? { windowStart: now, count: 0, active: 0, waiting: [] };
    clients.set(clientId, client);
    if (now - client.windowStart >= WINDOW_MS) {
      client.windowStart = now;
      client.count = 0;
    }
    client.count += 1;
    if (client.count > requestsPerMinute || client.waiting.length >= maxQueued) return false;
    if (client.active >= maxConcurrent) await new Promise((resolve) => client.waiting.push(resolve));
    else client.active += 1;
    return true;
  }

  /** Hands the slot to the next waiting request of the same sandbox, or frees it. */
  function release(clientId) {
    const client = clients.get(clientId);
    if (client === undefined) return;
    const next = client.waiting.shift();
    if (next === undefined) client.active -= 1;
    else next();
  }

  async function forward(method, path, prefix, response) {
    const tarball = TARBALL.test(path);
    let answer;
    try {
      answer = await fetch(upstreamOrigin + path, {
        method,
        redirect: 'manual',
        // The short metadata form is all an install needs.
        headers: tarball ? {} : { accept: 'application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8' },
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      });
    } catch {
      return refuse(response, 502, 'The registry could not be reached.');
    }
    if (answer.status >= 300 && answer.status < 400) {
      await answer.body?.cancel();
      log(`refused redirect from the registry for ${path}`);
      return refuse(response, 502, 'The registry answered with a redirect, which is not followed.');
    }
    if (!answer.ok) {
      await answer.body?.cancel();
      return refuse(response, answer.status === 404 ? 404 : 502, answer.status === 404 ? 'Not found.' : 'The registry refused the request.');
    }
    if (method === 'HEAD' || answer.body === null) {
      await answer.body?.cancel();
      response.writeHead(200).end();
      return;
    }

    // Metadata names each tarball by absolute address at the registry. A sandbox cannot reach
    // the registry, so every such address is pointed back at this mirror, under its own prefix.
    const rewrite = tarball ? undefined : replaceInStream(`"${upstreamOrigin}/`, `"${publicOrigin}${prefix}/`);
    const limit = tarball ? MAX_TARBALL_BYTES : MAX_METADATA_BYTES;
    response.writeHead(200, { 'content-type': tarball ? 'application/octet-stream' : 'application/json' });
    // A sandbox that stops reading must not hold its slot for ever: a closed connection ends
    // the wait, and one that stays open without reading is closed after the same time the
    // registry is given. The loop below then stops reading from the registry.
    const send = async (data) => {
      if (data.length === 0 || response.write(data)) return;
      await new Promise((resolve) => {
        const stalled = setTimeout(() => response.destroy(), UPSTREAM_TIMEOUT_MS);
        const done = () => {
          clearTimeout(stalled);
          response.off('drain', done);
          response.off('close', done);
          resolve();
        };
        response.once('drain', done);
        response.once('close', done);
      });
    };
    let received = 0;
    for await (const chunk of answer.body) {
      received += chunk.length;
      // Too large, or the sandbox went away: stop reading from the registry as well.
      if (received > limit || response.destroyed) {
        response.destroy();
        return;
      }
      await send(rewrite === undefined ? chunk : rewrite(Buffer.from(chunk)));
    }
    if (response.destroyed) return;
    if (rewrite !== undefined) await send(rewrite(null));
    response.end();
  }

  async function handle(request, response) {
    const method = request.method ?? '';
    const url = request.url ?? '';
    // The body of a request is never read.
    request.resume();
    if (method !== 'GET' && method !== 'HEAD') {
      log(`refused ${method}: read-only`);
      return refuse(response, 405, 'This mirror is read-only.');
    }
    if (url.length > MAX_URL_LENGTH) return refuse(response, 414, 'The address is too long.');
    if (url === '/-/ping') return refuse(response, 200, null);

    const [, clientId, signature, path] = CLIENT_PATH.exec(url.split('?')[0] ?? '') ?? [];
    const expected = Buffer.from(sign(tokenSecret, clientId ?? ''));
    if (clientId === undefined || !timingSafeEqual(Buffer.from(signature ?? ''), expected)) {
      return refuse(response, 403, 'This mirror serves sandboxes only.');
    }
    if (!TARBALL.test(path) && !METADATA.test(path)) return refuse(response, 404, 'Only package metadata and tarballs are served.');

    if (!(await admit(clientId))) {
      log(`request limit reached for sandbox ${clientId.slice(0, 8)}`);
      return refuse(response, 429, 'Too many requests.');
    }
    try {
      // Gone while it waited for a slot: nothing is fetched for it.
      if (response.destroyed) return;
      await forward(method, path, clientPrefix(tokenSecret, clientId), response);
    } finally {
      release(clientId);
    }
  }

  return createServer((request, response) => {
    handle(request, response).catch(() => {
      if (response.headersSent) response.destroy();
      else refuse(response, 502, 'The request failed.');
    });
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const { PUBLIC_URL: publicUrl, TOKEN_SECRET: tokenSecret } = process.env;
  if (publicUrl === undefined || publicUrl === '' || tokenSecret === undefined || tokenSecret.length < 32) {
    console.error('PUBLIC_URL (the address sandboxes use for this mirror) and TOKEN_SECRET are required.');
    process.exit(1);
  }
  const server = createRegistryProxy({
    upstream: process.env.UPSTREAM ?? 'https://registry.npmjs.org',
    publicUrl,
    tokenSecret,
    requestsPerMinute: Number(process.env.REQUESTS_PER_MINUTE ?? 1200),
  });
  server.listen(Number(process.env.PORT ?? 4873), '0.0.0.0', () => console.log('Package mirror ready.'));
  process.on('SIGTERM', () => server.close(() => process.exit(0)));
}
