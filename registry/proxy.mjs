/**
 * A read-only mirror of one npm registry, for sandboxes that have no other way out.
 *
 * It exists so that an agent can install packages without the sandbox being allowed to reach
 * the internet. Everything it will not do is the point:
 *   - only GET and HEAD, so nothing can be published, no account can be used, and nothing a
 *     sandbox sends is stored anywhere;
 *   - only package metadata and package tarballs, recognised by the shape of the path;
 *   - one fixed upstream, over verified HTTPS, and a redirect from it is never followed;
 *   - no request header, query string or body is passed on.
 * What remains: the package name in the path reaches the registry, so a sandbox can still
 * signal a few bytes per request to the registry's logs. The request limit bounds that.
 */
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';

const NAME = '[a-z0-9~][a-z0-9._~-]*';
const PACKAGE = `(?:@${NAME}(?:/|%2f))?${NAME}`;
const METADATA = new RegExp(`^/${PACKAGE}$`, 'i');
const TARBALL = new RegExp(`^/(?:@${NAME}/)?${NAME}/-/${NAME}\\.tgz$`, 'i');
const MAX_URL_LENGTH = 512;
const MAX_METADATA_BYTES = 64 * 1024 * 1024;
const MAX_TARBALL_BYTES = 256 * 1024 * 1024;
const UPSTREAM_TIMEOUT_MS = 60_000;

/**
 * @param {{ upstream: string, publicUrl: string, requestsPerMinute: number, log?: (line: string) => void }} options
 * `publicUrl` is the address sandboxes use for this mirror; tarball links are rewritten to it.
 */
export function createRegistryProxy({ upstream, publicUrl, requestsPerMinute, log = console.log }) {
  const upstreamOrigin = new URL(upstream).origin;
  const publicOrigin = new URL(publicUrl).origin;
  let windowStart = Date.now();
  let windowCount = 0;

  const refuse = (response, status, reason) => {
    response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify({ error: reason }));
  };

  async function handle(request, response) {
    const method = request.method ?? '';
    const path = (request.url ?? '').split('?')[0] ?? '';
    // The body of a refused request is never read.
    request.resume();
    if (method !== 'GET' && method !== 'HEAD') {
      log(`refused ${method}: read-only`);
      return refuse(response, 405, 'This mirror is read-only.');
    }
    if ((request.url ?? '').length > MAX_URL_LENGTH) return refuse(response, 414, 'The address is too long.');
    if (path === '/-/ping') return refuse(response, 200, null);
    const tarball = TARBALL.test(path);
    if (!tarball && !METADATA.test(path)) return refuse(response, 404, 'Only package metadata and tarballs are served.');

    const now = Date.now();
    if (now - windowStart >= 60_000) {
      windowStart = now;
      windowCount = 0;
    }
    windowCount += 1;
    if (windowCount > requestsPerMinute) return refuse(response, 429, 'Too many requests.');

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

    const limit = tarball ? MAX_TARBALL_BYTES : MAX_METADATA_BYTES;
    if (tarball) {
      response.writeHead(200, { 'content-type': 'application/octet-stream' });
      let sent = 0;
      for await (const chunk of answer.body) {
        sent += chunk.length;
        if (sent > limit) {
          response.destroy();
          return;
        }
        if (!response.write(chunk)) await new Promise((resolve) => response.once('drain', resolve));
      }
      response.end();
      return;
    }
    const parts = [];
    let size = 0;
    for await (const chunk of answer.body) {
      size += chunk.length;
      if (size > limit) return refuse(response, 502, 'The package metadata is too large.');
      parts.push(chunk);
    }
    // Metadata names each tarball by absolute address at the registry. A sandbox cannot reach
    // the registry, so every such address is pointed back at this mirror.
    const metadata = Buffer.concat(parts).toString('utf8').replaceAll(`"${upstreamOrigin}/`, `"${publicOrigin}/`);
    response.writeHead(200, { 'content-type': 'application/json' }).end(metadata);
  }

  return createServer((request, response) => {
    handle(request, response).catch(() => {
      if (response.headersSent) response.destroy();
      else refuse(response, 502, 'The request failed.');
    });
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const publicUrl = process.env.PUBLIC_URL;
  if (publicUrl === undefined || publicUrl === '') {
    console.error('PUBLIC_URL is required: the address sandboxes use for this mirror.');
    process.exit(1);
  }
  const server = createRegistryProxy({
    upstream: process.env.UPSTREAM ?? 'https://registry.npmjs.org',
    publicUrl,
    requestsPerMinute: Number(process.env.REQUESTS_PER_MINUTE ?? 600),
  });
  server.listen(Number(process.env.PORT ?? 4873), '0.0.0.0', () => console.log('Package mirror ready.'));
  process.on('SIGTERM', () => server.close(() => process.exit(0)));
}
