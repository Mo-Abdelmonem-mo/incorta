import { type ExecutionContext, HttpException, type INestApplication } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import { type Principal, PrincipalGuard, Sessions } from './auth/principal.js';
import { ApiError } from './common/api-error.js';
import { ErrorFilter } from './common/error-filter.js';
import { APP_CONFIG, type AppConfig } from './config/app-config.js';
import { MAX_SKILL_BYTES } from './skills/skill-package.js';
import { MAX_ATTACHMENT_BYTES } from './workspace/attachments.service.js';

const ATTACHMENT_UPLOAD = /^\/api\/chats\/[^/]+\/attachments\/?$/i;
/** A skill import carries its files as text in one JSON body: twice the largest skill, for the encoding. */
const SKILL_IMPORT_BODY_BYTES = 2 * MAX_SKILL_BYTES;
const SKILL_IMPORT = /^\/api\/admin\/skills\/import\/?$/i;
// Routes match whatever the case of the path, so this does too.
const PROVIDER_CREDENTIAL = /^\/api\/admin\/providers\/[^/]+\/credential\/?$/i;
const PROVIDER_CREDENTIAL_BODY_BYTES = 4096;

/**
 * Reads an upload as bytes, whatever type it claims. A body beyond the limit is refused as
 * soon as the limit is passed, without buffering the rest.
 */
function readUpload(
  request: Request,
  response: Response,
  next: NextFunction,
  limit: number = MAX_ATTACHMENT_BYTES,
  refusal: { code: string; message: string } = { code: 'attachment_too_large', message: 'Files up to 5 MB can be attached.' },
  // What the route handler receives. An attachment stays bytes; a skill import is the JSON it claims to be.
  parse: (body: Buffer) => unknown = (body) => body,
): void {
  const tooLarge = (): void => {
    response.status(413).json(refusal);
  };
  if (Number(request.headers['content-length'] ?? 0) > limit) {
    tooLarge();
    return;
  }
  const parts: Buffer[] = [];
  let size = 0;
  request.on('data', (part: Buffer) => {
    size += part.length;
    if (size > limit) {
      request.removeAllListeners('data');
      request.resume();
      if (!response.headersSent) tooLarge();
      return;
    }
    parts.push(part);
  });
  request.on('end', () => {
    if (response.headersSent) return;
    try {
      request.body = parse(Buffer.concat(parts));
    } catch {
      response.status(400).json({ code: 'invalid_input', message: 'The request body is not valid JSON.' });
      return;
    }
    next();
  });
  request.on('error', () => {
    if (!response.headersSent) response.status(400).json({ code: 'invalid_input', message: 'The upload was interrupted.' });
  });
}

/** How long a refused upload may keep arriving, unread, before its connection is closed. */
const REFUSED_UPLOAD_LINGER_MS = 1000;

/**
 * Answers a request whose body has not been read, and will not be. What still arrives is thrown
 * away as it comes, never kept; a body that is not over shortly afterwards loses its connection.
 * The short wait is there so the answer is read before the connection goes: closing at once on
 * unread bytes resets it, and a reset can overtake the answer.
 */
function refuseUnread(request: Request, response: Response, error: HttpException): void {
  response.status(error.getStatus()).json(error.getResponse());
  request.resume();
  const close = setTimeout(() => {
    if (!request.complete) request.socket.destroy();
  }, REFUSED_UPLOAD_LINGER_MS);
  close.unref();
  request.once('end', () => { clearTimeout(close); });
  request.once('close', () => { clearTimeout(close); });
}

/** HTTP settings shared by the real server and the test server, so tests exercise the same edge. */
export function configureHttp(app: INestApplication): void {
  const config = app.get<AppConfig>(APP_CONFIG);
  // The route's own guards still decide. This runs the same session check ahead of them, for the
  // routes whose body is large enough that it must not be read for a caller who may not send it.
  const signedIn = new PrincipalGuard(app.get(Sessions), config);
  const signedInOnly = async (request: Request & { principal?: Principal }): Promise<void> => {
    await signedIn.canActivate({ switchToHttp: () => ({ getRequest: () => request }) } as unknown as ExecutionContext);
  };
  const administratorOnly = async (request: Request & { principal?: Principal }): Promise<void> => {
    await signedInOnly(request);
    if (request.principal?.role !== 'admin') throw new ApiError(403, 'admin_required', 'This needs an administrator.');
  };
  /** Reads the body only after the check passed. The request is paused meanwhile, so nothing of it is held for a caller who is refused. */
  const checkedFirst = (check: Promise<void>, request: Request, response: Response, next: NextFunction, read: () => void): void => {
    check.then(
      () => {
        if (!request.destroyed) read();
      },
      (error: unknown) => {
        if (error instanceof HttpException) refuseUnread(request, response, error);
        else next(error);
      },
    );
  };
  app.setGlobalPrefix('api');
  app.useGlobalFilters(new ErrorFilter());
  app.enableCors({ origin: config.webOrigins, credentials: true });
  // Nothing the API answers is a page: it is never shown in a frame, never read as another type
  // than it declares, and a route that serves a user's own bytes sets a stricter policy itself.
  app.use((_request: Request, response: Response, next: NextFunction) => {
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('X-Frame-Options', 'DENY');
    response.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
    response.setHeader('Referrer-Policy', 'no-referrer');
    // Nor loaded by a page of another origin, even one on the same site, as a preview can be.
    response.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    response.setHeader('Origin-Agent-Cluster', '?1');
    next();
  });
  // Registered before the framework's JSON parser, which leaves an already-read body alone.
  app.use((request: Request, response: Response, next: NextFunction) => {
    // An attachment's bytes are read only for a signed-in caller. Whether the chat is theirs is the route's to say.
    if (request.method === 'POST' && ATTACHMENT_UPLOAD.test(request.path)) {
      checkedFirst(signedInOnly(request), request, response, next, () => { readUpload(request, response, next); });
    }
    // Every other route keeps the framework's small JSON limit; only this one may carry a whole skill.
    // Its body stays unread until the session is known to be an administrator's.
    else if (request.method === 'POST' && SKILL_IMPORT.test(request.path)) {
      checkedFirst(administratorOnly(request), request, response, next, () => {
        readUpload(request, response, next, SKILL_IMPORT_BODY_BYTES, { code: 'skill_too_large', message: 'The skill is larger than is allowed.' }, (body) =>
          JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body)) as unknown,
        );
      });
    }
    // The framework's parser repeats the start of a body it cannot parse in its error. This body
    // holds a provider credential, so it is parsed here, where a failure says nothing about it.
    else if (request.method === 'PUT' && PROVIDER_CREDENTIAL.test(request.path)) {
      checkedFirst(administratorOnly(request), request, response, next, () => {
        readUpload(request, response, next, PROVIDER_CREDENTIAL_BODY_BYTES, { code: 'invalid_input', message: 'The request is larger than is allowed.' }, (body) =>
          JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body)) as unknown,
        );
      });
    } else next();
  });
}
