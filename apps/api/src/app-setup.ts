import type { INestApplication } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import { APP_CONFIG, type AppConfig } from './config/app-config.js';
import { MAX_ATTACHMENT_BYTES } from './workspace/attachments.service.js';

const ATTACHMENT_UPLOAD = /^\/api\/chats\/[^/]+\/attachments\/?$/;

/**
 * Reads an upload as bytes, whatever type it claims. A body beyond the limit is refused as
 * soon as the limit is passed, without buffering the rest.
 */
function readUpload(request: Request, response: Response, next: NextFunction): void {
  const tooLarge = (): void => {
    response.status(413).json({ code: 'attachment_too_large', message: 'Files up to 5 MB can be attached.' });
  };
  if (Number(request.headers['content-length'] ?? 0) > MAX_ATTACHMENT_BYTES) {
    tooLarge();
    return;
  }
  const parts: Buffer[] = [];
  let size = 0;
  request.on('data', (part: Buffer) => {
    size += part.length;
    if (size > MAX_ATTACHMENT_BYTES) {
      request.removeAllListeners('data');
      request.resume();
      if (!response.headersSent) tooLarge();
      return;
    }
    parts.push(part);
  });
  request.on('end', () => {
    if (response.headersSent) return;
    request.body = Buffer.concat(parts);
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
    else next();
  });
}
