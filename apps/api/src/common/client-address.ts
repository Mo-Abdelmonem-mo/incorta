import { isIPv4, isIPv6 } from 'node:net';
import type { Request } from 'express';

/**
 * Tells Express how many reverse proxies stand in front of the API, so that `request.ip` is the
 * client's address and not the proxy's. With 0 the forwarding header is ignored altogether: a
 * client could otherwise name any address it liked.
 */
export function trustProxies(express: unknown, hops: number): void {
  (express as { set(name: string, value: unknown): void }).set('trust proxy', hops > 0 ? hops : false);
}

/**
 * The address a request counts under. An IPv6 client usually holds a whole /64, so the limit is
 * kept for that network and not for each of its addresses.
 */
export function clientAddress(request: Pick<Request, 'ip'>): string {
  const address = (request.ip ?? '').toLowerCase().replace(/%.*$/, '');
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(address)?.[1];
  if (mapped !== undefined && isIPv4(mapped)) return mapped;
  if (!isIPv6(address)) return address;
  const [head = '', tail = ''] = address.split('::');
  const leading = head === '' ? [] : head.split(':');
  const trailing = tail === '' ? [] : tail.split(':');
  const groups = address.includes('::') ? [...leading, ...Array<string>(Math.max(0, 8 - leading.length - trailing.length)).fill('0'), ...trailing] : leading;
  return `${groups.slice(0, 4).map((group) => group.replace(/^0+(?=.)/, '')).join(':')}::/64`;
}
