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

/** Who the browser is to the API. Mirrors `Principal` in apps/api. */
export interface Principal {
  userId: string;
  role: 'user' | 'admin';
  /** Null for a browser that has not signed in. */
  email: string | null;
}

let session: Promise<Principal> | undefined;

/**
 * Reads the browser's account, creating an anonymous one on first use. One request serves
 * every caller that asks at the same time, so a first visit never creates two accounts.
 */
export function ensureSession(): Promise<Principal> {
  session ??= fetch('/api/session', { method: 'POST', credentials: 'same-origin' })
    .then(async (response) => {
      if (!response.ok) throw await toApiError(response);
      return (await response.json()) as Principal;
    })
    .finally(() => {
      // A later 401 (an expired session) must be able to create a new one.
      setTimeout(() => {
        session = undefined;
      }, 0);
    });
  return session;
}

/**
 * `fetch` for the API: same-origin cookies, and one transparent retry after signing in when
 * the server says there is no session. Never used for the preview, which is another origin.
 */
export async function apiFetch(input: string, init: RequestInit = {}): Promise<Response> {
  const request = (): Promise<Response> => fetch(input, { ...init, credentials: 'same-origin' });
  const response = await request();
  if (response.status !== 401) return response;
  await ensureSession();
  return request();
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
