import type { INestApplication } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import { APP_CONFIG, type AppConfig } from './config/app-config.js';
import { MAX_SKILL_BYTES } from './skills/skill-package.js';
import { MAX_ATTACHMENT_BYTES } from './workspace/attachments.service.js';

const ATTACHMENT_UPLOAD = /^\/api\/chats\/[^/]+\/attachments\/?$/;
/** A skill import carries its files as text in one JSON body: twice the largest skill, for the encoding. */
const SKILL_IMPORT_BODY_BYTES = 2 * MAX_SKILL_BYTES;
const SKILL_IMPORT = /^\/api\/admin\/skills\/import\/?$/;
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

/** HTTP settings shared by the real server and the test server, so tests exercise the same edge. */
export function configureHttp(app: INestApplication): void {
  const config = app.get<AppConfig>(APP_CONFIG);
  app.setGlobalPrefix('api');
  app.enableCors({ origin: config.webOrigins, credentials: true });
  // Registered before the framework's JSON parser, which leaves an already-read body alone.
  app.use((request: Request, response: Response, next: NextFunction) => {
    if (request.method === 'POST' && ATTACHMENT_UPLOAD.test(request.path)) readUpload(request, response, next);
    // Every other route keeps the framework's small JSON limit; only this one may carry a whole skill.
    else if (request.method === 'POST' && SKILL_IMPORT.test(request.path)) {
      readUpload(request, response, next, SKILL_IMPORT_BODY_BYTES, { code: 'skill_too_large', message: 'The skill is larger than is allowed.' }, (body) =>
        JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body)) as unknown,
      );
    }
    // The framework's parser repeats the start of a body it cannot parse in its error. This body
    // holds a provider credential, so it is parsed here, where a failure says nothing about it.
    else if (request.method === 'PUT' && PROVIDER_CREDENTIAL.test(request.path)) {
      readUpload(request, response, next, PROVIDER_CREDENTIAL_BODY_BYTES, { code: 'invalid_input', message: 'The request is larger than is allowed.' }, (body) =>
        JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body)) as unknown,
      );
    } else next();
  });
}
