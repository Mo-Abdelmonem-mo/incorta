import { api, type Principal, toApiError } from './client';

/**
 * Signs in. The browser gets a new session, so everything loaded for a previous one must be
 * loaded again.
 *
 * Plain `fetch` on purpose: a refused sign-in answers 401, which the API client would report
 * as a session that ended.
 */
export async function signIn(email: string, password: string): Promise<Principal> {
  const response = await fetch('/api/session/sign-in', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  if (!response.ok) throw await toApiError(response);
  return (await response.json()) as Principal;
}

/** Ends this browser's session. */
export async function signOut(): Promise<void> {
  const response = await fetch('/api/session/sign-out', { method: 'POST', credentials: 'same-origin' });
  if (!response.ok) throw await toApiError(response);
}

export const MIN_PASSWORD_LENGTH = 12;

/** Replaces the signed-in account's own password. Its other sessions end; this one continues. */
export const changePassword = (currentPassword: string, newPassword: string): Promise<void> =>
  api('/session/password', { method: 'PUT', json: { currentPassword, newPassword } });
