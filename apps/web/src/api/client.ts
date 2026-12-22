/** An error the API reported: a stable machine code and a message that is safe to show. */
export class ApiError extends Error {
  override readonly name = 'ApiError';

  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

function readField(body: unknown, field: 'code' | 'message'): string | undefined {
  if (typeof body !== 'object' || body === null || !(field in body)) return undefined;
  const value = (body as Record<string, unknown>)[field];
  return typeof value === 'string' ? value : undefined;
}

/** Turns a failed response into an `ApiError`, whatever its body looks like. */
export async function toApiError(response: Response): Promise<ApiError> {
  const body: unknown = await response.json().catch(() => undefined);
  return new ApiError(
    response.status,
    readField(body, 'code') ?? `http_${response.status}`,
    readField(body, 'message') ?? `The request failed (${response.status}).`,
  );
}

/** Who the browser is signed in as. Mirrors `Principal` in apps/api. */
export interface Principal {
  userId: string;
  role: 'user' | 'admin';
  email: string;
  /** Present while the account must replace a password an administrator handed out. The API refuses everything else until then. */
  mustChangePassword?: true;
}

const sessionListeners = new Set<() => void>();

/** Calls `listener` whenever the API says this browser has no session any more. Returns how to stop. */
export function onSessionEnded(listener: () => void): () => void {
  sessionListeners.add(listener);
  return () => {
    sessionListeners.delete(listener);
  };
}

/** Who this browser is signed in as, or `null` when it is not signed in. Never creates an account. */
export async function currentSession(signal?: AbortSignal): Promise<Principal | null> {
  const response = await fetch('/api/session', { method: 'POST', credentials: 'same-origin', ...(signal === undefined ? {} : { signal }) });
  if (response.status === 401) return null;
  if (!response.ok) throw await toApiError(response);
  return (await response.json()) as Principal;
}

/**
 * `fetch` for the API, with same-origin cookies. When the server says there is no session
 * (it ran out, was revoked, or the account was disabled) the app is told, and shows the
 * sign-in page. Never used for the preview, which is another origin.
 */
export async function apiFetch(input: string, init: RequestInit = {}): Promise<Response> {
  const response = await fetch(input, { ...init, credentials: 'same-origin' });
  if (response.status === 401) for (const listener of sessionListeners) listener();
  return response;
}

export interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  json?: unknown;
  signal?: AbortSignal | undefined;
}

/** Calls a JSON endpoint under `/api`. Resolves to `undefined` for 204. */
export async function api<T>(path: string, { method = 'GET', json, signal }: RequestOptions = {}): Promise<T> {
  const response = await apiFetch(`/api${path}`, {
    method,
    ...(signal === undefined ? {} : { signal }),
    ...(json === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(json) }),
  });
  if (!response.ok) throw await toApiError(response);
  if (response.status === 204) return undefined as T;
  return (await response.json()) as T;
}
