import { defaultRehypePlugins, type StreamdownProps } from 'streamdown';

/**
 * How markdown written by a model is rendered.
 *
 * Streamdown's defaults already drop raw HTML that could run script (rehype-sanitize) and
 * block `javascript:` and `data:` links (rehype-harden). They still load any image URL, which
 * would let generated text fetch a URL of its choosing from the user's browser (a tracking
 * pixel, or data smuggled out in a query string). Here no image is loaded at all: an image in
 * model output is shown as a "blocked" placeholder. Links stay clickable; they are ordinary
 * navigations the user chooses to make.
 */
function hardened(): NonNullable<StreamdownProps['rehypePlugins']> {
  const { harden, ...rest } = defaultRehypePlugins;
  const plugin = Array.isArray(harden) ? harden[0] : harden;
  if (typeof plugin !== 'function') throw new Error('Streamdown no longer ships its URL hardening plugin.');
  return [
    ...Object.values(rest),
    [plugin, { allowedImagePrefixes: [], allowDataImages: false, allowedLinkPrefixes: ['*'], allowedProtocols: ['http', 'https', 'mailto'] }],
  ];
}

export const safeRehypePlugins = hardened();
