import { defaultRehypePlugins, type StreamdownProps } from 'streamdown';

/**
 * How markdown written by a model is rendered.
 *
 * Streamdown's defaults already drop raw HTML that could run script (rehype-sanitize) and
 * block `javascript:` and `data:` links (rehype-harden). They still load any image URL, which
 * would let generated text fetch a URL of its choosing from the user's browser (a tracking
 * pixel, or data smuggled out in a query string). Here no image is loaded at all: an image in
 * model output is shown as a "blocked" placeholder. Links stay clickable; they are ordinary
 * navigations the user chooses to make. The exception is a link to this machine: cookies
 * ignore the port, so a click on `http://localhost:<preview port>/api/...` would carry the
 * session cookie to a server the agent runs. Those are shown as plain text.
 */
interface Node {
  type: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  children?: Node[];
}

export function isLoopbackUrl(href: string): boolean {
  let host: string;
  try {
    host = new URL(href, 'https://not-loopback.invalid').hostname.toLowerCase().replace(/\.$/, '');
  } catch {
    return true;
  }
  return host === 'localhost' || host.endsWith('.localhost') || host.startsWith('127.') || host === '0.0.0.0' || host === '[::1]';
}

function unlinkLoopback() {
  const visit = (node: Node): void => {
    if (node.type === 'element' && node.tagName === 'a' && typeof node.properties?.['href'] === 'string' && isLoopbackUrl(node.properties['href'])) {
      node.tagName = 'span';
      node.properties = { title: 'Links to this computer are not opened from a message.' };
    }
    node.children?.forEach(visit);
  };
  return visit;
}

function hardened(): NonNullable<StreamdownProps['rehypePlugins']> {
  const { harden, ...rest } = defaultRehypePlugins;
  const plugin = Array.isArray(harden) ? harden[0] : harden;
  if (typeof plugin !== 'function') throw new Error('Streamdown no longer ships its URL hardening plugin.');
  return [
    ...Object.values(rest),
    [plugin, { allowedImagePrefixes: [], allowDataImages: false, allowedLinkPrefixes: ['*'], allowedProtocols: ['http', 'https', 'mailto'] }],
    unlinkLoopback,
  ];
}

export const safeRehypePlugins = hardened();
