import { ApiError } from './client';

/** Messages for the codes a user can act on. Anything else shows the server's own message. */
const ACTIONABLE: Readonly<Record<string, string>> = {
  provider_not_configured:
    'No API key is configured for this model\u2019s provider. An administrator can add one under Providers & API Keys in the control center. Nothing was run.',
  turn_in_progress: 'This chat is already running a turn. Wait for it to finish or stop it first.',
  spend_limit_reached: 'The spending limit for this provider has been reached, so the turn was not started.',
  account_spend_limit_reached:
    'This account has reached the spending limit an administrator set for it, so the turn was not started. An administrator can raise or remove the limit.',
  account_limit_unreadable: 'This account\u2019s spending limit cannot be read, so the turn was not started. An administrator must save the limit again.',
  too_many_active_turns: 'Too many turns are running right now. Try again in a moment.',
  stream_unavailable: 'The live stream is unavailable, so nothing was run. Try again in a moment.',
  turns_paused: 'An administrator has paused new turns, so nothing was run. Try again later.',
  rate_limited: 'Too many requests in a short time, so nothing was run. Wait a minute and try again.',
  selection_unavailable: 'This chat uses an agent or model that is no longer offered. Start a new chat.',
  unsupported_selection: 'This agent cannot run this model. Pick another model.',
  attachment_too_large: 'That file is larger than 5 MB and cannot be attached.',
  unsupported_media_type: 'That file type cannot be attached.',
  too_many_attachments: 'Too many files are waiting to be sent. Send or remove some first.',
  no_pending_question: 'This question is no longer waiting for an answer.',
  sandbox_not_ready: 'This chat has no running sandbox yet.',
  admin_required: 'This needs an administrator. Sign in again.',
  outside_host_limits: 'A value is looser than the host configuration allows. Nothing was saved.',
  turn_not_running: 'That turn is no longer running.',
  continuation_required:
    'The model provider stopped answering during this turn, and the agent may already have acted. Nothing was run again. Check the answer so far and the files, then send a message to continue.',
  chat_not_found: 'This chat does not exist or is not yours.',
};

/** What to tell the user about a failure. Never shows a stack or an internal detail. */
export function describeError(error: unknown): string {
  if (error instanceof ApiError) return ACTIONABLE[error.code] ?? error.message;
  if (error instanceof TypeError) return 'The server could not be reached. Check that the API is running.';
  if (error instanceof Error && error.message !== '') return error.message;
  return 'Something went wrong.';
}

export const errorCode = (error: unknown): string | undefined => (error instanceof ApiError ? error.code : undefined);
