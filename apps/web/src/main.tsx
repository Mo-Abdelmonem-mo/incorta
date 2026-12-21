import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { Root } from './Root';
import './index.css';

/**
 * The app runs on `localhost` only. Sandbox previews are framed from names under
 * `preview.localhost`, another site, and the session cookie is host-only, so it is never sent
 * to a page an agent wrote.
 * Opened under any other host name (127.0.0.1 included), the app moves itself to `localhost`.
 */
function ensureAppHost(): boolean {
  if (window.location.hostname === 'localhost') return true;
  const url = new URL(window.location.href);
  url.hostname = 'localhost';
  window.location.replace(url);
  return false;
}

if (ensureAppHost()) {
  const root = document.getElementById('root');
  if (root === null) throw new Error('Missing #root element.');
  createRoot(root).render(
    <StrictMode>
      <Root />
    </StrictMode>,
  );
}
