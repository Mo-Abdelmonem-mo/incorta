import { HttpException } from '@nestjs/common';
import type { z } from 'zod';

/** An error the client may see: a stable machine code and a message that contains no internals. */
export class ApiError extends HttpException {
  constructor(status: number, code: string, message: string) {
    super({ code, message }, status);
  }
}

/** Validates untrusted input. The error names the offending fields and never echoes a value. */
export function parseInput<Schema extends z.ZodType>(schema: Schema, input: unknown): z.infer<Schema> {
  const result = schema.safeParse(input);
  if (result.success) return result.data;
  const fields = [...new Set(result.error.issues.map((issue) => issue.path.join('.') || 'body'))];
  throw new ApiError(400, 'invalid_input', `Invalid input: ${fields.join(', ')}.`);
}
