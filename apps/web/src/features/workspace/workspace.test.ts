import { describe, expect, it } from 'vitest';
import { imageDataUrl } from './FileViewer';
import { isSafePreviewUrl, PREVIEW_FRAME_SANDBOX } from './preview-url';
import { shownSandbox } from './use-sandbox';

const APP = 'http://localhost:5173';
const CAPABILITY = '0123456789abcdef0123456789abcdef01234567';

describe('isSafePreviewUrl', () => {
  it('accepts an address of the preview gateway: a capability host name on its own domain', () => {
    expect(isSafePreviewUrl(`http://${CAPABILITY}.preview.localhost:3002/`, APP)).toBe(true);
    expect(isSafePreviewUrl(`https://${CAPABILITY}.previews.example.net/`, 'https://app.example.com')).toBe(true);
  });

  it("refuses a sandbox's directly published port", () => {
    expect(isSafePreviewUrl('http://127.0.0.1:40123/', APP)).toBe(false);
    expect(isSafePreviewUrl('http://127.0.0.1:49152/', APP)).toBe(false);
  });

  it('refuses a preview in clear when the app is served over HTTPS', () => {
    expect(isSafePreviewUrl(`http://${CAPABILITY}.previews.example.net/`, 'https://app.example.com')).toBe(false);
  });

  it('refuses anything that could share the app origin or its cookie host', () => {
    for (const url of [
      null,
      '',
      'not a url',
      'http://localhost:49152/',
      'http://localhost:5173/',
      '/api/chats',
      'https://127.0.0.1:49152/',
      'http://127.0.0.1/',
      'http://user@127.0.0.1:49152/',
      'http://example.com:8080/',
      'http://preview.localhost:3002/',
      `http://${CAPABILITY}:3002/`,
      `http://${CAPABILITY.slice(1)}.preview.localhost:3002/`,
      `http://user@${CAPABILITY}.preview.localhost:3002/`,
      `http://user:pass@${CAPABILITY}.preview.localhost:3002/`,
      `ftp://${CAPABILITY}.preview.localhost/`,
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
    ]) {
      expect(isSafePreviewUrl(url, APP)).toBe(false);
    }
  });

  it('refuses the app origin and the app host on another port, whatever they are', () => {
    expect(isSafePreviewUrl('http://127.0.0.1:5173/', 'http://127.0.0.1:5173')).toBe(false);
    const appHost = `${CAPABILITY}.preview.localhost`;
    expect(isSafePreviewUrl(`http://${appHost}:5173/`, `http://${appHost}:5173`)).toBe(false);
    expect(isSafePreviewUrl(`http://${appHost}:3002/`, `http://${appHost}:5173`)).toBe(false);
  });
});

describe('isSafePreviewUrl, now that the frame keeps its origin', () => {
  it("refuses a preview under the app's host name, or a preview domain the app's host is under", () => {
    // Under the app's host: the same site, and a cookie set for the app's domain would reach the app.
    expect(isSafePreviewUrl(`https://${CAPABILITY}.app.example.com/`, 'https://app.example.com')).toBe(false);
    expect(isSafePreviewUrl(`https://${CAPABILITY}.preview.app.example.com/`, 'https://app.example.com')).toBe(false);
    expect(isSafePreviewUrl(`https://${CAPABILITY}.preview.example.com/`, 'https://example.com')).toBe(false);
    // The app's host is the preview domain, or under it.
    expect(isSafePreviewUrl(`https://${CAPABILITY}.example.com/`, 'https://example.com')).toBe(false);
    expect(isSafePreviewUrl(`https://${CAPABILITY}.example.com/`, 'https://app.example.com')).toBe(false);
    expect(isSafePreviewUrl(`http://${CAPABILITY}.localhost:3002/`, APP)).toBe(false);
    expect(isSafePreviewUrl(`http://${CAPABILITY}.localhost:3002/`, 'http://app.localhost:5173')).toBe(false);
  });

  it('accepts a preview under localhost, which shares no site or cookie with what is under it, and under another domain', () => {
    expect(isSafePreviewUrl(`http://${CAPABILITY}.preview.localhost:3002/`, 'http://localhost:5273')).toBe(true);
    expect(isSafePreviewUrl(`https://${CAPABILITY}.acme-previews.co.uk/`, 'https://app.acme.co.uk')).toBe(true);
    expect(isSafePreviewUrl(`https://${CAPABILITY}.previews.example.net/`, 'https://10.0.0.5')).toBe(true);
  });
});

describe('the preview frame', () => {
  it('keeps its own origin and gets nothing that reaches the window around it', () => {
    const allowed = PREVIEW_FRAME_SANDBOX.split(' ');
    expect([...allowed].sort()).toEqual(['allow-forms', 'allow-popups', 'allow-same-origin', 'allow-scripts']);
    for (const never of ['allow-top-navigation', 'allow-top-navigation-by-user-activation', 'allow-popups-to-escape-sandbox', 'allow-modals', 'allow-downloads', 'allow-pointer-lock']) {
      expect(allowed).not.toContain(never);
    }
  });
});

describe('imageDataUrl', () => {
  it('builds a data URL for the image types the viewer shows', () => {
    expect(imageDataUrl({ kind: 'image', mediaType: 'image/png', content: 'iVBORw0KGgo=' })).toBe('data:image/png;base64,iVBORw0KGgo=');
  });

  it('refuses SVG, HTML and anything that is not base64', () => {
    expect(imageDataUrl({ kind: 'image', mediaType: 'image/svg+xml', content: 'PHN2Zz4=' })).toBeNull();
    expect(imageDataUrl({ kind: 'image', mediaType: 'text/html', content: 'PGI+' })).toBeNull();
    expect(imageDataUrl({ kind: 'image', mediaType: 'image/png', content: '"><script>' })).toBeNull();
    expect(imageDataUrl({ kind: 'text', mediaType: 'image/png', content: 'iVBORw0KGgo=' })).toBeNull();
    expect(imageDataUrl({ kind: 'image', mediaType: 'image/png', content: null })).toBeNull();
  });
});

describe('shownSandbox', () => {
  const starting = { status: 'starting', previewLive: false } as const;

  it('does not call a sandbox starting while the agent in it waits for an answer', () => {
    expect(shownSandbox(starting, true)).toEqual({ status: 'ready', previewLive: false });
  });

  it('leaves every other status as the server reported it', () => {
    expect(shownSandbox(starting, false)).toBe(starting);
    expect(shownSandbox({ status: 'error', previewLive: false }, true)?.status).toBe('error');
    expect(shownSandbox(null, true)).toBeNull();
  });
});
