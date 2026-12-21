import { z } from 'zod';
import type { ProviderId } from '../agents/catalog.js';

const port = z.coerce.number().int().positive();
const usd = z.coerce.number().min(0);
/** An unset or empty variable means "not configured". */
const optionalSecret = z
  .string()
  .optional()
  .transform((value) => (value === undefined || value.trim() === '' ? undefined : value.trim()));

const envSchema = z.object({
  API_PORT: port.default(3001),
  WEB_PORT: port.default(5173),
  // Set only when the app is served from somewhere other than this machine, and then it must
  // be HTTPS: the session cookie is marked `Secure` and no plain-HTTP origin is accepted.
  WEB_ORIGIN: z
    .string()
    .optional()
    .transform((value) => (value === undefined || value.trim() === '' ? undefined : value.trim()))
    .refine((value) => value === undefined || /^https:\/\/[a-z0-9.-]+(:\d{1,5})?$/.test(value)),
  POSTGRES_PORT: port.default(55432),
  POSTGRES_PASSWORD: z.string().min(1),
  POSTGRES_DB: z.string().regex(/^[a-z_][a-z0-9_]*$/).default('incorta'),
  REDIS_PORT: port.default(56379),
  REDIS_PASSWORD: z.string().min(1),
  REDIS_KEY_PREFIX: z.string().min(1).default('incorta:'),
  OPENSANDBOX_PORT: port.default(8090),
  OPENSANDBOX_API_KEY: z.string().min(1),
  SANDBOX_IMAGE: z.string().min(1).default('incorta-sandbox:local'),
  // Sandboxes kept ready per provider that has a key, so a chat's first turn need not create
  // one. 0 switches the pool off. Each idle sandbox is two containers.
  WARM_SANDBOXES: z.coerce.number().int().min(0).max(4).default(2),
  // Where sandboxes reach the read-only package mirror. A port can only be allowed on an
  // address, never on a name, so this must be `http://<IPv4 address>:<port>`. Empty: no mirror.
  PACKAGE_REGISTRY_URL: z
    .string()
    .optional()
    .transform((value) => (value === undefined || value.trim() === '' ? undefined : value.trim()))
    .refine((value) => value === undefined || /^http:\/\/(\d{1,3}\.){3}\d{1,3}:\d{2,5}$/.test(value)),
  // Shared with the mirror only. It signs the token that tells the mirror which sandbox is asking.
  PACKAGE_REGISTRY_SECRET: optionalSecret,
  ANTHROPIC_API_KEY: optionalSecret,
  OPENAI_API_KEY: optionalSecret,
  // No limit configured means no spending is allowed.
  ANTHROPIC_SPEND_LIMIT_USD: usd.default(0),
  OPENAI_SPEND_LIMIT_USD: usd.default(0),
  TURN_RESERVATION_USD: usd.default(0.5),
  MAX_TURN_SECONDS: z.coerce.number().int().positive().default(600),
  MAX_ACTIVE_TURNS: z.coerce.number().int().positive().default(2),
  QUESTION_WAIT_SECONDS: z.coerce.number().int().positive().default(900),
  RATE_LIMIT_SESSIONS_PER_MINUTE: z.coerce.number().int().positive().default(30),
  RATE_LIMIT_SIGN_INS_PER_QUARTER_HOUR: z.coerce.number().int().positive().default(5),
  RATE_LIMIT_TURNS_PER_MINUTE: z.coerce.number().int().positive().default(20),
  RATE_LIMIT_ADMIN_REQUESTS_PER_MINUTE: z.coerce.number().int().positive().default(240),
});

export interface ProviderSettings {
  /** The provider credential. It is handed to the credential broker and nowhere else. */
  apiKey: string | undefined;
  /** Total this deployment may spend with the provider, in millionths of a US dollar. */
  spendLimitMicroUsd: number;
}

export interface AppConfig {
  apiPort: number;
  /** Browser origins allowed to call the API. */
  webOrigins: string[];
  /** True when the app is served over HTTPS: the session cookie is then never sent in clear. */
  secureCookies: boolean;
  databaseUrl: string;
  redisUrl: string;
  redisKeyPrefix: string;
  openSandbox: { domain: string; apiKey: string };
  sandbox: {
    image: string;
    /** Hard limits applied to every sandbox container. */
    resource: { cpu: string; memory: string };
    timeoutSeconds: number;
    /** Sandboxes kept ready per provider destination; 0 means none. */
    warmPerDestination: number;
    /** The read-only package mirror sandboxes may reach, and nothing else at that address. */
    packageRegistry: { url: string; address: string; port: number; tokenSecret: string } | undefined;
  };
  providers: Record<ProviderId, ProviderSettings>;
  turns: {
    /** Held against the provider budget for each running turn, and charged when usage is unknown. */
    reservationMicroUsd: number;
    maxSeconds: number;
    /** Turns allowed to run at once across the whole deployment. */
    maxActive: number;
    /** How long a turn may wait for the user to answer a question. Not counted in `maxSeconds`. */
    questionWaitSeconds: number;
  };
  /** Requests allowed per window. Counted in this process. */
  rateLimits: {
    /** New anonymous accounts, per client address. */
    sessionsPerMinute: number;
    /** Sign-in attempts, per account and per client address. */
    signInsPerQuarterHour: number;
    /** Turns started, per account. */
    turnsPerMinute: number;
    /** Control-center requests, per administrator. */
    adminRequestsPerMinute: number;
  };
}

export const APP_CONFIG = Symbol('APP_CONFIG');

const toMicroUsd = (usdAmount: number): number => Math.round(usdAmount * 1_000_000);

/** Reads configuration from the environment. Fails fast and never echoes a value. */
export function loadAppConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const names = parsed.error.issues.map((issue) => issue.path.join('.')).join(', ');
    throw new Error(`Invalid or missing configuration: ${names}. Run \`pnpm setup:env\`.`);
  }
  const values = parsed.data;
  const registry = values.PACKAGE_REGISTRY_URL === undefined ? undefined : new URL(values.PACKAGE_REGISTRY_URL);
  const registrySecret = values.PACKAGE_REGISTRY_SECRET;
  if (registry !== undefined && (registrySecret === undefined || registrySecret.length < 32)) {
    throw new Error('Invalid or missing configuration: PACKAGE_REGISTRY_SECRET. Run `pnpm setup:env`.');
  }
  return {
    apiPort: values.API_PORT,
    // Only `localhost`: sandbox previews are published on 127.0.0.1, and cookies ignore the
    // port, so a session started on 127.0.0.1 would be sent to pages an agent wrote.
    webOrigins: [values.WEB_ORIGIN ?? `http://localhost:${values.WEB_PORT}`],
    secureCookies: values.WEB_ORIGIN !== undefined,
    databaseUrl: `postgresql://incorta:${encodeURIComponent(values.POSTGRES_PASSWORD)}@127.0.0.1:${values.POSTGRES_PORT}/${values.POSTGRES_DB}`,
    redisUrl: `redis://:${encodeURIComponent(values.REDIS_PASSWORD)}@127.0.0.1:${values.REDIS_PORT}`,
    redisKeyPrefix: values.REDIS_KEY_PREFIX,
    openSandbox: {
      domain: `127.0.0.1:${values.OPENSANDBOX_PORT}`,
      apiKey: values.OPENSANDBOX_API_KEY,
    },
    sandbox: {
      image: values.SANDBOX_IMAGE,
      resource: { cpu: '1', memory: '2Gi' },
      timeoutSeconds: 60 * 60,
      warmPerDestination: values.WARM_SANDBOXES,
      packageRegistry:
        registry === undefined || registrySecret === undefined
          ? undefined
          : { url: registry.origin, address: registry.hostname, port: Number(registry.port), tokenSecret: registrySecret },
    },
    providers: {
      anthropic: {
        apiKey: values.ANTHROPIC_API_KEY,
        spendLimitMicroUsd: toMicroUsd(values.ANTHROPIC_SPEND_LIMIT_USD),
      },
      openai: {
        apiKey: values.OPENAI_API_KEY,
        spendLimitMicroUsd: toMicroUsd(values.OPENAI_SPEND_LIMIT_USD),
      },
    },
    turns: {
      reservationMicroUsd: toMicroUsd(values.TURN_RESERVATION_USD),
      maxSeconds: values.MAX_TURN_SECONDS,
      maxActive: values.MAX_ACTIVE_TURNS,
      questionWaitSeconds: values.QUESTION_WAIT_SECONDS,
    },
    rateLimits: {
      sessionsPerMinute: values.RATE_LIMIT_SESSIONS_PER_MINUTE,
      signInsPerQuarterHour: values.RATE_LIMIT_SIGN_INS_PER_QUARTER_HOUR,
      turnsPerMinute: values.RATE_LIMIT_TURNS_PER_MINUTE,
      adminRequestsPerMinute: values.RATE_LIMIT_ADMIN_REQUESTS_PER_MINUTE,
    },
  };
}
