/**
 * What the preview frame may do. It runs scripts and submits forms, and it keeps the origin it
 * was loaded from (`allow-same-origin`): a development server's module scripts, its hot-reload
 * socket and the page's own storage all need a real origin, and without one every request the
 * page makes for its own files is a cross-origin request from `null`, which development
 * servers refuse.
 *
 * That origin is the preview gateway's `<capability>.<preview domain>`, never this app's
 * (`isSafePreviewUrl` below, and the server refuses to start with previews on the app's
 * site). A frame can only undo its own sandbox when it shares an origin with the page that
 * frames it, so this one cannot: this app's document, storage and cookies stay out of its
 * reach. It still cannot navigate this window, open an unsandboxed window, show a modal
 * dialog or start a download.
 */
export const PREVIEW_FRAME_SANDBOX = 'allow-scripts allow-same-origin allow-forms allow-popups';

const CAPABILITY_HOST = /^[0-9a-f]{40}((?:\.[a-z0-9-]+)+)$/;
const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

/**
 * Whether a preview URL may be framed.
 *
 * A preview is a page an agent wrote, so it is untrusted, and the frame lets it keep its
 * origin. It is only ever loaded from the preview gateway, whose host name starts with the
 * capability the server issued (`<40 hex digits>.<preview domain>`). That is never the app's
 * own host, a name under it, or a domain the app's host is under, so it is never same-origin
 * with the app and the browser never sends it the session cookie. A sandbox's directly
 * published port (an IP address) is refused.
 *
 * `localhost` is the one app host previews may be under (`<capability>.preview.localhost`):
 * a name of one label is a public suffix of its own, so nothing under it shares a site or a
 * cookie with it.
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
  const previewDomain = CAPABILITY_HOST.exec(url.hostname)?.[1]?.slice(1);
  if (!scheme || previewDomain === undefined || url.username !== '' || url.password !== '') return false;
  const appHost = app.hostname;
  if (url.hostname === appHost || url.origin === app.origin) return false;
  // The app's host is the preview domain itself, or a name under it.
  if (appHost === previewDomain || appHost.endsWith(`.${previewDomain}`)) return false;
  // The preview is under the app's host, which has a domain of its own to share.
  const appHasDomain = appHost.includes('.') && !IPV4.test(appHost);
  return !(appHasDomain && url.hostname.endsWith(`.${appHost}`));
}
