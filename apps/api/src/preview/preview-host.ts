import { randomBytes } from 'node:crypto';
import type { IncomingHttpHeaders, OutgoingHttpHeaders } from 'node:http';

/** 160 random bits as lowercase hex: unguessable, and a valid DNS label (40 of at most 63 characters). */
const CAPABILITY = /^[0-9a-f]{40}$/;

export const newCapability = (): string => randomBytes(20).toString('hex');

/**
 * The capability a Host header names, or undefined. The host must be exactly
 * `<capability>.<baseDomain>`, with or without a port: a capability under any other domain,
 * a deeper name and the bare base domain are all refused.
 */
export function capabilityFromHost(host: string | undefined, baseDomain: string): string | undefined {
  if (host === undefined || host.length > 255) return undefined;
  const match = /^([^:]+)(?::\d{1,5})?$/.exec(host.toLowerCase());
  const name = match?.[1];
  if (name === undefined || !name.endsWith(`.${baseDomain}`)) return undefined;
  const label = name.slice(0, -(baseDomain.length + 1));
  return CAPABILITY.test(label) ? label : undefined;
}

/**
 * Whether a request target is a plain path on this server. An absolute URL (`http://other/`)
 * and a network-path reference (`//other/`) name another host, which a proxy must never honour.
 */
export const isOriginFormTarget = (target: string | undefined): target is string =>
  target !== undefined && target.startsWith('/') && !target.startsWith('//') && !target.includes('\\');

/** Headers that belong to one connection and are never passed on. */
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'expect']);

/** Header names the Connection header lists as belonging to this connection only. */
function connectionTokens(headers: IncomingHttpHeaders): Set<string> {
  return new Set(
    (headers.connection ?? '')
      .split(',')
      .map((token) => token.trim().toLowerCase())
      .filter((token) => token !== ''),
  );
}

/**
 * The headers the sandbox receives. Nothing that identifies the user or the gateway goes
 * through: no cookie, no authorization, no forwarding headers, and neither the capability host
 * name (`Host`, `Origin`, `Referer`) in any of the places a browser puts it.
 */
export function upstreamRequestHeaders(
  headers: IncomingHttpHeaders,
  capabilityHost: string,
  upstreamHost: string,
): OutgoingHttpHeaders {
  const perConnection = connectionTokens(headers);
  const out: OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || HOP_BY_HOP.has(name) || perConnection.has(name)) continue;
    if (name === 'host' || name === 'cookie' || name === 'authorization' || name === 'referer' || name === 'forwarded' || name === 'via') continue;
    if (name.startsWith('proxy-') || name.startsWith('x-forwarded-') || name === 'x-real-ip') continue;
    if (name === 'origin') {
      // A page of the preview names its own origin; the sandbox sees its own address instead.
      const origin = Array.isArray(value) ? value.join(',') : value;
      out[name] = origin.toLowerCase().endsWith(`://${capabilityHost}`) ? `http://${upstreamHost}` : origin;
      continue;
    }
    out[name] = value;
  }
  out['host'] = upstreamHost;
  return out;
}

/** Removes the Domain attribute, so a cookie the preview sets stays on its one host name. */
export const hostOnlyCookie = (cookie: string): string =>
  cookie
    .split(';')
    .filter((part) => !/^\s*domain\s*=/i.test(part))
    .join(';');

/**
 * A redirect that names the sandbox's own address is pointed back at the capability origin,
 * so the browser is never told the published port. Any other location is left as it is: the
 * gateway does not follow redirects, the browser does.
 */
export function rewriteLocation(location: string, upstreamHost: string, capabilityOrigin: string): string {
  const match = /^(?:https?:)?\/\/([^/?#]+)(.*)$/i.exec(location);
  if (match === null) return location;
  const [, authority = '', rest = ''] = match;
  const port = upstreamHost.slice(upstreamHost.lastIndexOf(':'));
  const own = [upstreamHost, `localhost${port}`, `127.0.0.1${port}`, `0.0.0.0${port}`];
  return own.includes(authority.toLowerCase()) ? `${capabilityOrigin}${rest === '' ? '/' : rest}` : location;
}

/** A sandbox's own word on who may frame it is not passed on: that is decided here. */
function withoutFrameAncestors(value: string): string {
  return value
    .split(',')
    .map((policy) =>
      policy
        .split(';')
        .filter((directive) => !/^\s*frame-ancestors(\s|$)/i.test(directive))
        .join(';'),
    )
    .filter((policy) => policy.trim() !== '')
    .join(',');
}

/** The `frame-ancestors` policy of everything the gateway answers: only the application may frame a preview. */
export const frameAncestorsPolicy = (webOrigins: ReadonlyArray<string>): string =>
  `frame-ancestors ${webOrigins.length === 0 ? "'none'" : webOrigins.join(' ')}`;

/**
 * The headers the browser receives from the sandbox. `capabilityOrigin` is where the browser
 * reached the gateway; `webOrigins` are the application's own origins, the only pages that
 * may frame a preview.
 *
 * The sandbox's headers are otherwise passed on as they are, `X-Content-Type-Options`
 * included or not: a development server that types a file badly must still show its page.
 */
export function downstreamResponseHeaders(
  headers: IncomingHttpHeaders,
  upstreamHost: string,
  capabilityOrigin: string,
  webOrigins: ReadonlyArray<string>,
): OutgoingHttpHeaders {
  const perConnection = connectionTokens(headers);
  const out: OutgoingHttpHeaders = {};
  const policies: string[] = [];
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || HOP_BY_HOP.has(name) || perConnection.has(name)) continue;
    // Statements about the whole host or domain are not for agent-written code to make.
    if (name === 'strict-transport-security' || name === 'alt-svc') continue;
    // Who may frame the preview is said below, once, by the gateway.
    if (name === 'x-frame-options') continue;
    if (name === 'set-cookie') {
      out[name] = (Array.isArray(value) ? value : [value]).map(hostOnlyCookie);
    } else if (name === 'location') {
      out[name] = rewriteLocation(Array.isArray(value) ? (value[0] ?? '') : value, upstreamHost, capabilityOrigin);
    } else if (name === 'content-security-policy') {
      for (const one of Array.isArray(value) ? value : [value]) {
        const kept = withoutFrameAncestors(one);
        if (kept !== '') policies.push(kept);
      }
    } else if (name === 'access-control-allow-origin' && typeof value === 'string' && value.toLowerCase() === `http://${upstreamHost}`) {
      // The sandbox was shown its own address as the origin (see `upstreamRequestHeaders`) and
      // repeats it here: the browser is told the origin it actually asked from, never the published port.
      out[name] = capabilityOrigin;
    } else {
      out[name] = value;
    }
  }
  // A second policy only narrows the first: whatever the page allows itself, only the application frames it.
  // (Node sends one header line per entry; its type for this one header name allows a single string only.)
  (out as Record<string, string[]>)['content-security-policy'] = [...policies, frameAncestorsPolicy(webOrigins)];
  // The page's own files are fetched from its own origin. No other origin may pull them into
  // its process as an image, a script or a style sheet, even one that learnt the address.
  out['cross-origin-resource-policy'] = 'same-origin';
  // The capability is in the host name: it must not travel on to whatever the page links to.
  out['referrer-policy'] = 'no-referrer';
  return out;
}

const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;
/** Second-level labels registries commonly sell names under (`co.uk`, `com.au`), and hosting suffixes where each customer has a label. */
const SUFFIX_SECOND_LABELS = new Set(['co', 'com', 'net', 'org', 'gov', 'edu', 'ac', 'or', 'ne', 'go', 'gob', 'nom', 'mil']);
const HOSTING_SUFFIXES = new Set(['github.io', 'gitlab.io', 'vercel.app', 'netlify.app', 'pages.dev', 'workers.dev', 'web.app', 'herokuapp.com', 'azurewebsites.net', 'cloudfront.net', 'fly.dev', 'onrender.com']);

/** Whether two trailing labels are probably a public suffix and not somebody's own domain. A guess for wording an error, never a permission. */
export const looksLikePublicSuffix = (secondLevel: string, topLevel: string): boolean =>
  (topLevel.length === 2 && SUFFIX_SECOND_LABELS.has(secondLevel)) || HOSTING_SUFFIXES.has(`${secondLevel}.${topLevel}`);

/**
 * Why previews must not be served under `baseDomain` next to an application at `webOrigins`,
 * or undefined when they may.
 *
 * A preview is a page an agent wrote. If its host name is on the same site as the application
 * (the same registrable domain), its script can set a cookie for the whole domain, which the
 * browser then sends to the application (a planted session), and the browser no longer treats
 * its requests to the application as cross-site, so `SameSite=Strict` stops holding the session
 * cookie back. The two must therefore be different registrable domains.
 *
 * Which names are registrable is said by the Public Suffix List, which is not consulted here.
 * The rule is the list's own default instead: a name is taken to be registrable at its last
 * two labels. That is right for `example.com`, too strict for `a.co.uk` beside `b.co.uk`
 * (`sharesPublicSuffix` says so, and the last three labels are then compared), and it is why a
 * single-label application host such as `localhost` may have previews under it:
 * `localhost` has no rule on the list, so it is itself a public suffix, the registrable domain
 * of `<capability>.preview.localhost` is `preview.localhost`, and no page there can set a
 * cookie for `localhost`.
 *
 * The answer names the setting and the reason, never a value.
 */
export function previewDomainProblem(baseDomain: string, webOrigins: ReadonlyArray<string>, sharesPublicSuffix = false): string | undefined {
  const base = baseDomain.toLowerCase();
  const baseLabels = base.split('.');
  if (/^\d+$/.test(baseLabels.at(-1) ?? '')) return 'it must be a DNS name, not an address';
  for (const origin of webOrigins) {
    const host = new URL(origin).hostname.toLowerCase().replace(/\.$/, '');
    // An application reached by address has no domain a preview could share.
    if (IPV4.test(host) || host.startsWith('[')) continue;
    const hostLabels = host.split('.');
    if (base === host) return "it is the application's own host name; previews need a domain of their own";
    if (host.endsWith(`.${base}`)) return "the application's host name is under it; previews need a domain of their own";
    if (hostLabels.length < 2) continue;
    if (base.endsWith(`.${host}`)) return "it is under the application's host name; previews need a separate registrable domain";
    if (baseLabels.length < 2 || baseLabels.slice(-2).join('.') !== hostLabels.slice(-2).join('.')) continue;
    const suffix = looksLikePublicSuffix(hostLabels.at(-2) ?? '', hostLabels.at(-1) ?? '');
    if (!sharesPublicSuffix) {
      return suffix
        ? "it ends in the same two labels as the application's host name. Those look like a public suffix (such as co.uk): previews need a separate registrable domain, and PREVIEW_BASE_DOMAIN_SHARES_PUBLIC_SUFFIX=true must then say that the shared ending is a public suffix"
        : "it is on the same registrable domain as the application (the same last two labels); previews need a separate registrable domain";
    }
    // The setting is believed only for an ending this build knows as a public suffix. For any
    // other ending it would put previews on the application's own site.
    if (!suffix) return 'it is on the same registrable domain as the application (the same last two labels), and PREVIEW_BASE_DOMAIN_SHARES_PUBLIC_SUFFIX does not apply: that ending is not a public suffix this build knows; previews need a separate registrable domain';
    // The shared ending is a public suffix: the registrable domains are then one label longer.
    if (baseLabels.length < 3 || hostLabels.length < 3) return 'with a shared public suffix, both it and the application need a name of their own under that suffix';
    if (baseLabels.slice(-3).join('.') === hostLabels.slice(-3).join('.')) return 'it is on the same registrable domain as the application (the same last three labels); previews need a separate registrable domain';
  }
  return undefined;
}
