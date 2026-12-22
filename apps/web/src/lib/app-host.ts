/**
 * On a developer's machine the app runs on `localhost` only: previews are framed from names under
 * `preview.localhost`, and the session cookie belongs to one host name. Opened by address
 * (127.0.0.1, [::1]) it moves itself there. A hosted app has its own name and stays on it.
 */
export function moveToLocalhost(location: Pick<Location, 'hostname' | 'href' | 'replace'>): boolean {
  if (!/^(127(\.\d{1,3}){3}|\[::1\])$/.test(location.hostname)) return false;
  const url = new URL(location.href);
  url.hostname = 'localhost';
  location.replace(url.href);
  return true;
}
