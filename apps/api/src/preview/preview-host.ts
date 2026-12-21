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

/**
 * The headers the browser receives from the sandbox. `capabilityOrigin` is where the browser
 * reached the gateway.
 */
export function downstreamResponseHeaders(
  headers: IncomingHttpHeaders,
  upstreamHost: string,
  capabilityOrigin: string,
): OutgoingHttpHeaders {
  const perConnection = connectionTokens(headers);
  const out: OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || HOP_BY_HOP.has(name) || perConnection.has(name)) continue;
    // Statements about the whole host or domain are not for agent-written code to make.
    if (name === 'strict-transport-security' || name === 'alt-svc') continue;
    if (name === 'set-cookie') {
      out[name] = (Array.isArray(value) ? value : [value]).map(hostOnlyCookie);
    } else if (name === 'location') {
      out[name] = rewriteLocation(Array.isArray(value) ? (value[0] ?? '') : value, upstreamHost, capabilityOrigin);
    } else {
      out[name] = value;
    }
  }
  // The capability is in the host name: it must not travel on to whatever the page links to.
  out['referrer-policy'] = 'no-referrer';
  return out;
}
