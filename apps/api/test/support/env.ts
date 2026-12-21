import { fileURLToPath } from 'node:url';

/**
 * Loads the local infrastructure settings for a test process, then removes every provider
 * credential from its environment. A real key in `.env` or in the shell therefore never reaches
 * a test: the only credentials tests hold are the synthetic ones they name themselves.
 */
try {
  process.loadEnvFile(fileURLToPath(new URL('../../../../.env', import.meta.url)));
} catch {
  // CI provides the variables directly.
}

export const PROVIDER_KEY_VARIABLES = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY'] as const;
delete process.env['ANTHROPIC_API_KEY'];
delete process.env['OPENAI_API_KEY'];
