import { z } from 'zod';

const envSchema = z.object({
  API_PORT: z.coerce.number().int().positive().default(3001),
  WEB_PORT: z.coerce.number().int().positive().default(5173),
  POSTGRES_PORT: z.coerce.number().int().positive().default(55432),
  POSTGRES_PASSWORD: z.string().min(1),
  REDIS_PORT: z.coerce.number().int().positive().default(56379),
  REDIS_PASSWORD: z.string().min(1),
  OPENSANDBOX_PORT: z.coerce.number().int().positive().default(8090),
  OPENSANDBOX_API_KEY: z.string().min(1),
  SANDBOX_IMAGE: z.string().min(1).default('incorta-sandbox:local'),
});

export interface AppConfig {
  apiPort: number;
  webOrigin: string;
  databaseUrl: string;
  redisUrl: string;
  openSandbox: { domain: string; apiKey: string };
  sandbox: {
    image: string;
    /** Hard limits applied to every sandbox container. */
    resource: { cpu: string; memory: string };
    timeoutSeconds: number;
  };
}

export const APP_CONFIG = Symbol('APP_CONFIG');

/** Reads configuration from the environment. Fails fast and never echoes a value. */
export function loadAppConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const names = parsed.error.issues.map((issue) => issue.path.join('.')).join(', ');
    throw new Error(`Invalid or missing configuration: ${names}. Run \`pnpm setup:env\`.`);
  }
  const values = parsed.data;
  return {
    apiPort: values.API_PORT,
    webOrigin: `http://localhost:${values.WEB_PORT}`,
    databaseUrl: `postgresql://incorta:${encodeURIComponent(values.POSTGRES_PASSWORD)}@127.0.0.1:${values.POSTGRES_PORT}/incorta`,
    redisUrl: `redis://:${encodeURIComponent(values.REDIS_PASSWORD)}@127.0.0.1:${values.REDIS_PORT}`,
    openSandbox: {
      domain: `127.0.0.1:${values.OPENSANDBOX_PORT}`,
      apiKey: values.OPENSANDBOX_API_KEY,
    },
    sandbox: {
      image: values.SANDBOX_IMAGE,
      resource: { cpu: '1', memory: '2Gi' },
      timeoutSeconds: 60 * 60,
    },
  };
}
