import { createServer, type IncomingMessage, type OutgoingHttpHeaders, request as httpRequest, type Server, type ServerResponse, STATUS_CODES } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from '../config/app-config.js';
import { Database } from '../database/database.js';
import { OpenSandboxService } from '../sandbox/opensandbox.service.js';
import type { GuardedConnect } from '../sandbox/preview-guard.js';
import { SandboxLifecycle } from '../sandbox/sandbox-lifecycle.js';
import { capabilityFromHost, downstreamResponseHeaders, frameAncestorsPolicy, isOriginFormTarget, newCapability, upstreamRequestHeaders } from './preview-host.js';
import { checkedEndpoint, PreviewTargets } from './preview-targets.js';

export interface PreviewSession {
  /** The preview's own origin. The host name is the authorization; nothing is in the path. */
  url: string;
  expiresAt: string;
}

/** The published preview port of a sandbox, and how to get past the guard in front of it. */
interface Target {
  host: string;
  port: number;
  /** Absent for a sandbox created before the guard existed. */
  connect: GuardedConnect | undefined;
}

/**
 * How a request to the sandbox opens its connection. Through the guard it is one connection
 * for one request, as it is without: Node uses no agent when it is given the connection.
 */
const through = (target: Target): { agent: false } | { createConnection: GuardedConnect } =>
  target.connect === undefined ? { agent: false } : { createConnection: target.connect };

/** What a capability stands for: one chat, as one signed-in session of its owner. */
interface Grant {
  capability: string;
  chatId: string;
  userId: string;
  /** SHA-256 of the session token, as `auth_sessions` stores it. The token itself is never kept. */
  sessionHash: Buffer;
  createdAt: number;
  expiresAt: number;
  /** When the database last said that the session, the account and the chat are still good. */
  confirmedAt: number;
  /** Every request and socket open under this capability, so all of it can be cut at once. */
  open: Set<{ destroy(): void }>;
  checked: { at: number; result: Promise<Authorization> } | undefined;
  target: { at: number; sandboxId: string; result: Promise<Target | undefined> } | undefined;
}

/** `refused`: the session, account or chat is gone. `unknown`: the database could not say. */
type Authorization = { sandboxId: string | null } | 'refused' | 'unknown';

/** How long one capability is good for without being asked for again. */
const LIFETIME_MS = 10 * 60 * 1000;
/** Asking again extends the same capability, so an open preview is not reloaded; after this long a new one is made. */
const MAX_AGE_MS = 60 * 60 * 1000;
const MAX_OPEN_PER_GRANT = 64;
/** How long the sandbox has to accept a connection and start answering. */
const UPSTREAM_TIMEOUT_MS = 30_000;
const SWEEP_MS = 1000;

const NOT_SERVING_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="refresh" content="5">
<title>Preview</title>
<style>body{font:15px/1.5 system-ui,sans-serif;color:#333;margin:15vh auto;max-width:28rem;padding:0 1rem;text-align:center}</style>
</head>
<body>
<h1 style="font-size:1.1rem">Nothing is being served on port 8080 yet</h1>
<p>The preview appears here once the agent runs an app on port 8080 in this chat's sandbox.</p>
</body>
</html>
`;

const ignore = (): void => undefined;

/**
 * The only way a browser reaches a sandbox's preview.
 *
 * It is a listener of its own, on its own port, answering only to `<capability>.<base domain>`:
 * a page an agent wrote must never share an origin or a cookie with the application. The
 * capability in the host name is issued to the chat's signed-in owner and is checked on every
 * request and every WebSocket upgrade, together with the session it was issued to, the account
 * and the chat. Where a request goes is decided here, from the chat's sandbox in the database
 * and the sandbox server's answer, and never from anything in the request.
 *
 * The sandbox's published port does not answer anyone else: a guard in the sandbox's sidecar
 * joins a connection to the workspace's server only for a caller that holds the sandbox's
 * preview key, which this process alone can derive (`sandbox/preview-guard.ts`).
 *
 * Capabilities are kept in the memory of this process: the product runs one API process, and
 * a restart only means the browser asks for a new one.
 */
@Injectable()
export class PreviewGateway implements OnApplicationBootstrap, OnModuleDestroy {
  /** How long a "this session and chat are still good" answer is reused. Bounds how long a revoked session keeps a preview. */
  authorizationCacheMs = 2000;
  /** How long a sandbox's published address is reused before the sandbox server is asked again. */
  targetCacheMs = 5000;
  /**
   * How long what is open under a capability may stay open without the database confirming it.
   * A database that cannot be asked must not keep a signed-out session's sockets alive.
   */
  unconfirmedGraceMs = 10_000;
  /** Capabilities one account may hold at once: one per chat it has a preview open for. */
  maxGrantsPerUser = 20;
  /** Capabilities held at once by everyone together. */
  maxGrants = 2000;

  private readonly logger = new Logger(PreviewGateway.name);
  private readonly grants = new Map<string, Grant>();
  private server: Server | undefined;
  private sweep: ReturnType<typeof setInterval> | undefined;
  private listeningPort = 0;

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(Database) private readonly database: Database,
    @Inject(PreviewTargets) private readonly targets: PreviewTargets,
    @Inject(SandboxLifecycle) private readonly lifecycle: SandboxLifecycle,
    @Inject(OpenSandboxService) private readonly sandboxes: OpenSandboxService,
  ) {}

  /** The port the gateway is listening on. */
  get port(): number {
    return this.listeningPort;
  }

  async onApplicationBootstrap(): Promise<void> {
    const server = createServer((request, response) => {
      void this.handle(request, response).catch(() => {
        response.destroy();
      });
    });
    server.on('upgrade', (request, socket, head) => {
      void this.handleUpgrade(request, socket, head).catch(() => {
        socket.destroy();
      });
    });
    // Asked to tunnel to a host of the caller's choosing: this is not that kind of proxy.
    server.on('connect', (_request, socket) => {
      socket.on('error', ignore);
      // Closed from this side once written: a caller that keeps its half open holds nothing here.
      socket.end('HTTP/1.1 405 Method Not Allowed\r\nConnection: close\r\nContent-Length: 0\r\n\r\n', () => {
        socket.destroy();
      });
    });
    server.on('clientError', (_error, socket) => {
      socket.destroy();
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      // Loopback only, like every other port of the product.
      server.listen(this.config.preview.port, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
    this.server = server;
    this.listeningPort = (server.address() as AddressInfo).port;
    this.sweep = setInterval(() => {
      this.recheck();
    }, SWEEP_MS);
    this.sweep.unref();
    this.logger.log(`Preview gateway listening on 127.0.0.1:${String(this.listeningPort)} for *.${this.config.preview.baseDomain}`);
  }

  async onModuleDestroy(): Promise<void> {
    clearInterval(this.sweep);
    for (const grant of [...this.grants.values()]) this.revoke(grant);
    const server = this.server;
    if (server === undefined) return;
    this.server = undefined;
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
      server.closeAllConnections();
    });
  }

  /**
   * Gives the owner's session a preview address for one chat. The caller has already checked
   * that the chat belongs to the account. Asking again returns the same address with more
   * time, so a preview that is open is not reloaded.
   */
  issue(owner: { chatId: string; userId: string; sessionHash: Buffer }): PreviewSession {
    const now = Date.now();
    let grant = [...this.grants.values()].find(
      (candidate) =>
        candidate.chatId === owner.chatId &&
        candidate.userId === owner.userId &&
        candidate.sessionHash.equals(owner.sessionHash) &&
        candidate.expiresAt > now,
    );
    if (grant !== undefined && now - grant.createdAt > MAX_AGE_MS) {
      this.revoke(grant);
      grant = undefined;
    }
    if (grant === undefined) {
      this.makeRoom(now, owner.userId);
      // The caller has just checked the session and the chat.
      grant = { ...owner, capability: newCapability(), createdAt: now, expiresAt: 0, confirmedAt: now, open: new Set(), checked: undefined, target: undefined };
      this.grants.set(grant.capability, grant);
    }
    grant.expiresAt = now + LIFETIME_MS;
    const host = `${grant.capability}.${this.config.preview.baseDomain}`;
    // Served over HTTPS, the gateway sits behind the same kind of TLS front as the app, on the
    // standard port. Locally the browser talks to this listener directly.
    const url = this.config.secureCookies ? `https://${host}/` : `http://${host}:${String(this.listeningPort)}/`;
    return { url, expiresAt: new Date(grant.expiresAt).toISOString() };
  }

  /** Ends a capability and everything open under it. */
  private revoke(grant: Grant): void {
    this.grants.delete(grant.capability);
    for (const item of [...grant.open]) item.destroy();
    grant.open.clear();
  }

  /** Closes what is open under a capability and keeps the capability. */
  private closeOpen(grant: Grant): void {
    for (const item of [...grant.open]) item.destroy();
    grant.open.clear();
  }

  /**
   * Keeps the table bounded, at the expense of whoever is asking: expired entries go first,
   * then the asking account's own, the one closest to expiring first. Another account's
   * capability is only taken when the table is full and the asking account holds none.
   */
  private makeRoom(now: number, userId: string): void {
    for (const grant of [...this.grants.values()]) if (grant.expiresAt <= now) this.revoke(grant);
    const own = [...this.grants.values()].filter((grant) => grant.userId === userId).sort((one, other) => one.expiresAt - other.expiresAt);
    while (own.length > 0 && (own.length >= this.maxGrantsPerUser || this.grants.size >= this.maxGrants)) {
      const soonest = own.shift();
      if (soonest !== undefined) this.revoke(soonest);
    }
    while (this.grants.size >= this.maxGrants) {
      let oldest: Grant | undefined;
      for (const grant of this.grants.values()) if (oldest === undefined || grant.expiresAt < oldest.expiresAt) oldest = grant;
      if (oldest === undefined) return;
      this.revoke(oldest);
    }
  }

  /**
   * A WebSocket is authorized when it is opened and then stays open, so capabilities with
   * anything open are checked again here; expired ones are closed. What the database has not
   * confirmed for `unconfirmedGraceMs` is closed as well, whether it answered with an error
   * or not at all: the capability stays, and serves again once the database can be asked.
   */
  private recheck(): void {
    const now = Date.now();
    for (const grant of [...this.grants.values()]) {
      if (grant.expiresAt <= now) {
        this.revoke(grant);
      } else if (grant.open.size > 0) {
        if (now - grant.confirmedAt > this.unconfirmedGraceMs) this.closeOpen(grant);
        void this.authorize(grant).then((answer) => {
          if (answer === 'refused') this.revoke(grant);
        }, ignore);
      }
    }
  }

  private grantFor(request: IncomingMessage): Grant | undefined {
    const capability = capabilityFromHost(request.headers.host, this.config.preview.baseDomain);
    const grant = capability === undefined ? undefined : this.grants.get(capability);
    if (grant === undefined) return undefined;
    if (grant.expiresAt <= Date.now()) {
      this.revoke(grant);
      return undefined;
    }
    return grant;
  }

  /**
   * Whether the session the capability was issued to is still signed in, its account still
   * enabled and the chat still its own: the same conditions the application's own routes
   * check, in one statement. The answer is shared by the requests of the next moments.
   */
  private authorize(grant: Grant): Promise<Authorization> {
    const now = Date.now();
    if (grant.checked !== undefined && now - grant.checked.at < this.authorizationCacheMs) return grant.checked.result;
    const result = this.database
      .query<{ sandboxId: string | null }>(
        `select chats.sandbox_id as "sandboxId" from auth_sessions
         join users on users.id = auth_sessions.user_id
         join chats on chats.owner_id = users.id
         where auth_sessions.token_hash = $1 and auth_sessions.expires_at > now()
           and users.id = $2 and users.email is not null and users.disabled_at is null
           and chats.id = $3`,
        [grant.sessionHash, grant.userId, grant.chatId],
      )
      .then(
        ({ rows }): Authorization => rows[0] ?? 'refused',
        (): Authorization => 'unknown',
      );
    grant.checked = { at: now, result };
    void result.then((answer) => {
      if (typeof answer === 'object') grant.confirmedAt = Date.now();
      // A failed lookup is not remembered: the next request asks again.
      if (answer === 'unknown' && grant.checked?.result === result) grant.checked = undefined;
    });
    return result;
  }

  /** The published preview port of the chat's sandbox, checked to be on the one address sandboxes are published on. */
  private resolveTarget(grant: Grant, sandboxId: string): Promise<Target | undefined> {
    const now = Date.now();
    if (grant.target?.sandboxId === sandboxId && now - grant.target.at < this.targetCacheMs) return grant.target.result;
    // A preview that is being looked at keeps its sandbox from being stopped for idleness.
    this.lifecycle.touch(grant.chatId);
    const result = this.targets.endpoint(sandboxId).then(
      (endpoint) => {
        const address = endpoint === undefined ? undefined : checkedEndpoint(endpoint, this.config.preview.upstreamHost);
        // Asked after the endpoint: looking the sandbox up is what tells the service about its guard.
        return address === undefined ? undefined : { ...address, connect: this.sandboxes.previewConnect(sandboxId) };
      },
      () => undefined,
    );
    grant.target = { at: now, sandboxId, result };
    return result;
  }

  /** Everything a request and an upgrade have in common. Answers with a status when the request goes no further. */
  private async admit(request: IncomingMessage): Promise<{ grant: Grant; target: Target } | number> {
    const grant = this.grantFor(request);
    if (grant === undefined) return 404;
    if (!isOriginFormTarget(request.url)) return 400;
    const answer = await this.authorize(grant);
    if (answer === 'unknown') return 503;
    if (answer === 'refused') {
      this.revoke(grant);
      return 404;
    }
    // Revoked while the answer was awaited.
    if (!this.grants.has(grant.capability)) return 404;
    if (grant.open.size >= MAX_OPEN_PER_GRANT) return 429;
    const target = answer.sandboxId === null ? undefined : await this.resolveTarget(grant, answer.sandboxId);
    if (!this.grants.has(grant.capability)) return 404;
    // The owner is who they say; there is just nothing to show. Only they see this page.
    if (target === undefined) return 0;
    return { grant, target };
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    request.on('error', ignore);
    response.on('error', ignore);
    const admitted = await this.admit(request);
    if (typeof admitted === 'number') {
      if (admitted === 0) this.notServing(response, 503);
      else this.refuse(response, admitted);
      return;
    }
    // A service worker would go on answering for this host name from the browser, after the
    // capability, the session or the chat has ended. A preview does not get one.
    if (request.headers['service-worker'] !== undefined) {
      this.refuse(response, 403);
      return;
    }
    const { grant, target } = admitted;
    const capabilityHost = (request.headers.host ?? '').toLowerCase();
    const upstreamHost = `${target.host}:${String(target.port)}`;
    const origin = `${this.config.secureCookies ? 'https' : 'http'}://${capabilityHost}`;

    // Host, port and path are given separately and the first two come from the server side
    // only: the path is never parsed as a URL, so it cannot name another destination.
    const upstream = httpRequest({
      host: target.host,
      port: target.port,
      method: request.method ?? 'GET',
      path: request.url ?? '/',
      headers: upstreamRequestHeaders(request.headers, capabilityHost, upstreamHost),
      ...through(target),
      setHost: false,
      timeout: UPSTREAM_TIMEOUT_MS,
    });
    const entry = {
      destroy: (): void => {
        upstream.destroy();
        response.destroy();
      },
    };
    grant.open.add(entry);
    response.on('close', () => {
      grant.open.delete(entry);
      upstream.destroy();
    });
    upstream.on('timeout', () => {
      upstream.destroy(new Error('timeout'));
    });
    upstream.on('error', () => {
      if (response.headersSent) {
        response.destroy();
        return;
      }
      // The address may be stale (the sandbox was replaced); ask again next time.
      grant.target = undefined;
      this.notServing(response, 502);
    });
    upstream.on('response', (answer) => {
      // A slow or streaming body is not a stalled sandbox.
      upstream.setTimeout(0);
      answer.on('error', () => {
        response.destroy();
      });
      try {
        response.writeHead(answer.statusCode ?? 502, downstreamResponseHeaders(answer.headers, upstreamHost, origin, this.config.webOrigins));
      } catch {
        // A header the sandbox sent cannot be passed on.
        response.destroy();
        return;
      }
      answer.pipe(response);
    });
    request.pipe(upstream);
  }

  private async handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    request.on('error', ignore);
    socket.on('error', ignore);
    const refuse = (status: number): void => {
      socket.end(`HTTP/1.1 ${String(status)} ${STATUS_CODES[status] ?? ''}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`, () => {
        socket.destroy();
      });
    };
    const admitted = await this.admit(request);
    if (typeof admitted === 'number') {
      refuse(admitted === 0 ? 503 : admitted);
      return;
    }
    if ((request.headers.upgrade ?? '').toLowerCase() !== 'websocket') {
      refuse(400);
      return;
    }
    if (socket.destroyed) return;
    const { grant, target } = admitted;
    const capabilityHost = (request.headers.host ?? '').toLowerCase();
    const upstreamHost = `${target.host}:${String(target.port)}`;
    const origin = `${this.config.secureCookies ? 'https' : 'http'}://${capabilityHost}`;

    const upstream = httpRequest({
      host: target.host,
      port: target.port,
      method: 'GET',
      path: request.url ?? '/',
      headers: { ...upstreamRequestHeaders(request.headers, capabilityHost, upstreamHost), connection: 'Upgrade', upgrade: 'websocket' },
      ...through(target),
      setHost: false,
      timeout: UPSTREAM_TIMEOUT_MS,
    });
    let sandboxSocket: Duplex | undefined;
    const entry = {
      destroy: (): void => {
        upstream.destroy();
        sandboxSocket?.destroy();
        socket.destroy();
      },
    };
    grant.open.add(entry);
    socket.on('close', () => {
      grant.open.delete(entry);
      upstream.destroy();
      sandboxSocket?.destroy();
    });
    upstream.on('timeout', () => {
      upstream.destroy(new Error('timeout'));
    });
    upstream.on('error', () => {
      if (sandboxSocket === undefined) refuse(502);
      else socket.destroy();
    });
    // The sandbox answered like an ordinary request: there is no socket to hand over.
    upstream.on('response', (answer) => {
      answer.resume();
      refuse(502);
    });
    upstream.on('upgrade', (answer, upgraded, firstBytes) => {
      sandboxSocket = upgraded;
      upgraded.setTimeout(0);
      upgraded.on('error', ignore);
      upgraded.on('close', () => {
        socket.destroy();
      });
      const headers: OutgoingHttpHeaders = { ...downstreamResponseHeaders(answer.headers, upstreamHost, origin, this.config.webOrigins), connection: 'Upgrade', upgrade: 'websocket' };
      const lines = ['HTTP/1.1 101 Switching Protocols'];
      for (const [name, value] of Object.entries(headers)) {
        for (const one of Array.isArray(value) ? value : [value]) if (one !== undefined) lines.push(`${name}: ${String(one)}`);
      }
      socket.write(`${lines.join('\r\n')}\r\n\r\n`);
      if (firstBytes.length > 0) socket.write(firstBytes);
      if (head.length > 0) upgraded.write(head);
      upgraded.pipe(socket);
      socket.pipe(upgraded);
    });
    upstream.end();
  }

  /** A refusal says nothing: no body worth reading, no reason, no CORS header. */
  private refuse(response: ServerResponse, status: number): void {
    if (response.headersSent) {
      response.destroy();
      return;
    }
    response.writeHead(status, {
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'content-security-policy': `default-src 'none'; ${frameAncestorsPolicy(this.config.webOrigins)}`,
      connection: 'close',
    });
    response.end(STATUS_CODES[status] ?? '');
  }

  /** Shown to the owner when their sandbox is not serving anything. Plain HTML, no script. */
  private notServing(response: ServerResponse, status: 502 | 503): void {
    if (response.headersSent) {
      response.destroy();
      return;
    }
    response.writeHead(status, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'content-security-policy': `default-src 'none'; style-src 'unsafe-inline'; ${frameAncestorsPolicy(this.config.webOrigins)}`,
    });
    response.end(NOT_SERVING_PAGE);
  }
}
