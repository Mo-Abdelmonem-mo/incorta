/**
 * Whether a preview URL may be framed.
 *
 * A preview is a page an agent wrote, so it is untrusted. It is only ever loaded from the
 * preview gateway, whose host name starts with the capability the server issued
 * (`<40 hex digits>.<preview domain>`). That is never the app's own host, so the browser
 * never sends it the session cookie and it is never same-origin with the app. A sandbox's
 * directly published port (an IP address) is refused.
 */
export function isSafePreviewUrl(value: string | null, appOrigin: string): value is string {
  if (value === null) return false;
  let url: URL;
  let app: URL;
  try {
    url = new URL(value);
    app = new URL(appOrigin);
  } catch {
    return false;
  }
  // An app served over HTTPS frames nothing in clear.
  const scheme = url.protocol === 'https:' || (url.protocol === 'http:' && app.protocol === 'http:');
  return (
    scheme &&
    /^[0-9a-f]{40}(\.[a-z0-9-]+)+$/.test(url.hostname) &&
    url.hostname !== app.hostname &&
    url.origin !== app.origin &&
    url.username === '' &&
    url.password === ''
  );
}
