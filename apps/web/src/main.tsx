import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { Root } from './Root';
import { moveToLocalhost } from './lib/app-host';
import './index.css';

if (!moveToLocalhost(window.location)) {
  const root = document.getElementById('root');
  if (root === null) throw new Error('Missing #root element.');
  createRoot(root).render(
    <StrictMode>
      <Root />
    </StrictMode>,
  );
}
