import { type Principal, toApiError } from './client';

/**
 * Signs in to an account that has a password. The browser gets a new session, so everything
 * loaded for the previous one must be loaded again.
 *
 * Plain `fetch` on purpose: the API client repeats a request that answers 401, and a refused
 * sign-in must not be sent twice.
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

/** Ends this browser's session. The next request starts an anonymous one. */
export async function signOut(): Promise<void> {
  const response = await fetch('/api/session/sign-out', { method: 'POST', credentials: 'same-origin' });
  if (!response.ok) throw await toApiError(response);
}
