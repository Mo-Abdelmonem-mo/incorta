/**
 * Whether a preview URL may be framed.
 *
 * A preview is a page an agent wrote, so it is untrusted. It is only ever loaded from
 * `http://127.0.0.1:<port>`: a different host from the app (`localhost`), so the browser
 * never sends it the session cookie and it is never same-origin with the app.
 */
export function isSafePreviewUrl(value: string | null, appOrigin: string): value is string {
  if (value === null) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.port !== '' && url.username === '' && url.origin !== appOrigin;
}
