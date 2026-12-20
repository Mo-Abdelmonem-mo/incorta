import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig, loadEnv } from 'vite';

// Only the port numbers are read from the root .env. Nothing from it is exposed to the
// browser bundle: no variable uses the VITE_ prefix and none is referenced in src/.
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, fileURLToPath(new URL('../../', import.meta.url)), ['API_PORT', 'WEB_PORT']);
  return {
    plugins: [react()],
    server: {
      host: '127.0.0.1',
      port: Number(env['WEB_PORT'] ?? 5173),
      strictPort: true,
      proxy: { '/api': `http://127.0.0.1:${env['API_PORT'] ?? '3001'}` },
    },
  };
});
