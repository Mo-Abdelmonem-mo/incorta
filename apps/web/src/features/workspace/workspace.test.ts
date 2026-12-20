import { describe, expect, it } from 'vitest';
import { imageDataUrl } from './FileViewer';
import { isSafePreviewUrl } from './preview-url';

const APP = 'http://localhost:5173';

describe('isSafePreviewUrl', () => {
  it('accepts a sandbox dev server on 127.0.0.1', () => {
    expect(isSafePreviewUrl('http://127.0.0.1:49152/', APP)).toBe(true);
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
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
    ]) {
      expect(isSafePreviewUrl(url, APP)).toBe(false);
    }
  });

  it('refuses the app origin even if the app itself were served from 127.0.0.1', () => {
    expect(isSafePreviewUrl('http://127.0.0.1:5173/', 'http://127.0.0.1:5173')).toBe(false);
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
