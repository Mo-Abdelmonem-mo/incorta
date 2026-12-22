import { type ArgumentsHost, Catch, type ExceptionFilter, HttpException, Logger } from '@nestjs/common';
import type { Request, Response } from 'express';
import { ApiError } from './api-error.js';

/** What a refusal made by the framework says: its own message can repeat the start of the body, or the path. */
const REFUSALS: Readonly<Record<number, { code: string; message: string }>> = {
  400: { code: 'invalid_input', message: 'The request could not be read.' },
  404: { code: 'not_found', message: 'There is nothing at this address.' },
  413: { code: 'request_too_large', message: 'The request is larger than is allowed.' },
};
const OTHER_REFUSAL = { code: 'request_refused', message: 'The request was refused.' };
const FAILURE = { code: 'internal_error', message: 'Something went wrong on the server.' };

/** The status of an error that is about the request: the framework's own, or one of its body parser's. */
function refusalStatus(error: unknown): number | undefined {
  const status = error instanceof HttpException ? error.getStatus() : (error as { statusCode?: unknown } | null | undefined)?.statusCode;
  return typeof status === 'number' && status >= 400 && status < 500 ? status : undefined;
}

/**
 * Names an error without its message, which may quote a value of the request, a statement or a
 * credential: its class, its code where it has one (PostgreSQL's, or the system's), and where
 * in the code it was thrown.
 */
function describeFailure(error: unknown): string {
  if (!(error instanceof Error)) return 'unknown error';
  const code = (error as { code?: unknown }).code;
  const stack = error.stack ?? '';
  // The stack starts with the message, which may itself hold lines that look like frames.
  const messageEnd = error.message === '' ? 0 : stack.indexOf(error.message) + error.message.length;
  const frames = messageEnd < error.message.length ? [] : stack.slice(messageEnd).split('\n').filter((line) => /^ {4}at /.test(line));
  return [`${error.name}${typeof code === 'string' && /^\w{1,40}$/.test(code) ? ` ${code}` : ''}`, ...frames].join('\n');
}

/**
 * The one place an error becomes an answer. Only an `ApiError` was written to be read by a
 * client; of anything else the client learns the kind and the log learns the place.
 */
@Catch()
export class ErrorFilter implements ExceptionFilter {
  private readonly logger = new Logger('ErrorFilter');

  catch(error: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const response = http.getResponse<Response>();
    const status = error instanceof ApiError ? error.getStatus() : (refusalStatus(error) ?? 500);
    if (status === 500) {
      const request = http.getRequest<Request>();
      // The route as it is declared, not the path that was asked for.
      const route = (request.route as { path?: unknown } | undefined)?.path;
      this.logger.error(`${request.method} ${typeof route === 'string' ? route : 'request'} failed: ${describeFailure(error)}`);
    }
    if (response.headersSent) {
      // Part of an answer has left already. It must not look like a complete one.
      if (!response.writableEnded) response.destroy();
      return;
    }
    response.status(status).json(error instanceof ApiError ? error.getResponse() : status === 500 ? FAILURE : (REFUSALS[status] ?? OTHER_REFUSAL));
  }
}
