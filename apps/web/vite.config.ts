import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig, loadEnv } from 'vite';

// Only the port numbers are read from the root .env. Nothing from it is exposed to the
// browser bundle: no variable uses the VITE_ prefix and none is referenced in src/.
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, fileURLToPath(new URL('../../', import.meta.url)), ['API_PORT', 'WEB_PORT']);
  return {
    plugins: [react(), tailwindcss()],
    resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
    server: {
      // The app is served on `localhost` and sandbox previews on names under `preview.localhost`,
      // another site. The session cookie is host-only and SameSite=Strict, so a page an agent
      // wrote is never sent it.
      host: 'localhost',
      // The development server would otherwise let any `*.localhost` page read its answers,
      // previews included. Nothing but this app's own pages needs to.
      cors: false,
      // The app is never shown inside another page. A preview has an origin of its own and can
      // point its frame anywhere; pointed at the app, the browser refuses to render it there.
      headers: { 'Content-Security-Policy': "frame-ancestors 'none'", 'X-Frame-Options': 'DENY' },
      port: Number(env['WEB_PORT'] ?? 5173),
      strictPort: true,
      proxy: { '/api': `http://127.0.0.1:${env['API_PORT'] ?? '3001'}` },
    },
  };
});
