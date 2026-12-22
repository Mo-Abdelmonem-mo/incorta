import { z } from 'zod';
import type { ProviderId } from '../agents/catalog.js';
import { previewDomainProblem } from '../preview/preview-host.js';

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
  // Object storage for workspace snapshots. Without a secret there is none, and sandboxes are left to their own expiry.
  OBJECT_STORE_PORT: port.default(59000),
  OBJECT_STORE_SECRET_KEY: optionalSecret,
  OBJECT_STORE_BUCKET: z.string().regex(/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/).default('incorta-workspaces'),
  IDLE_SANDBOX_SECONDS: z.coerce.number().int().min(0).max(86_400).default(900),
  WORKSPACE_SNAPSHOT_MAX_MB: z.coerce.number().int().min(1).max(2048).default(256),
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
  // Encrypts provider keys an administrator stores. Base64 of exactly 32 bytes; kept on the
  // host only. Unset: nothing can be stored, and the environment keys above work as before.
  CREDENTIAL_MASTER_KEY: optionalSecret.refine(
    (value) => value === undefined || (/^[A-Za-z0-9+/]{43}=$/.test(value) && Buffer.from(value, 'base64').length === 32),
  ),
  // No limit configured means no spending is allowed.
  ANTHROPIC_SPEND_LIMIT_USD: usd.default(0),
  OPENAI_SPEND_LIMIT_USD: usd.default(0),
  TURN_RESERVATION_USD: usd.default(0.5),
  MAX_TURN_SECONDS: z.coerce.number().int().positive().default(600),
  MAX_ACTIVE_TURNS: z.coerce.number().int().positive().default(2),
  MAX_ACTIVE_TURNS_PER_USER: z.coerce.number().int().positive().default(2),
  QUESTION_WAIT_SECONDS: z.coerce.number().int().positive().default(300),
  RATE_LIMIT_SIGN_INS_PER_QUARTER_HOUR: z.coerce.number().int().positive().default(5),
  RATE_LIMIT_TURNS_PER_MINUTE: z.coerce.number().int().positive().default(20),
  RATE_LIMIT_ADMIN_REQUESTS_PER_MINUTE: z.coerce.number().int().positive().default(240),
  RATE_LIMIT_CHATS_PER_MINUTE: z.coerce.number().int().positive().default(60),
  // Reverse proxies in front of the API whose `X-Forwarded-For` entry is believed. 0: none, the
  // header is ignored and the client address is the connection's own.
  TRUSTED_PROXY_HOPS: z.coerce.number().int().min(0).max(8).default(0),
  // Ceilings on what one account may hold or keep open.
  MAX_CHATS_PER_USER: z.coerce.number().int().positive().default(500),
  MAX_ATTACHMENT_STORAGE_MB_PER_USER: z.coerce.number().int().positive().default(200),
  MAX_STREAM_READERS_PER_USER: z.coerce.number().int().positive().default(8),
  // The preview gateway listens on its own port and is reached under its own host names
  // (`<capability>.<PREVIEW_BASE_DOMAIN>`), never under the app's origin. 0 takes any free port.
  PREVIEW_GATEWAY_PORT: z.coerce.number().int().min(0).max(65535).default(3002),
  PREVIEW_BASE_DOMAIN: z
    .string()
    .regex(/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/)
    .max(180)
    .default('preview.localhost'),
  // Previews must be on another registrable domain than the app, judged by the last two labels
  // of the two names. Set to `true` only when those two labels are a public suffix (`co.uk`),
  // under which the app and the previews each have a name of their own.
  PREVIEW_BASE_DOMAIN_SHARES_PUBLIC_SUFFIX: z.enum(['true', 'false']).default('false'),
  // The address sandbox ports are published on (the same variable the sandbox server reads).
  // The gateway connects to nothing else, and only a loopback or private address is accepted.
  OPENSANDBOX_ENDPOINT_HOST: z
    .string()
    .optional()
    .transform((value) => (value === undefined || value.trim() === '' ? '127.0.0.1' : value.trim()))
    .refine((value) => /^(127\.\d{1,3}|10\.\d{1,3}|192\.168|172\.(1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}$/.test(value)),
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
  /** S3-compatible storage for workspace snapshots. Undefined: snapshots and idle stop are off. */
  objectStore: { endpoint: string; accessKey: string; secretKey: string; bucket: string } | undefined;
  sandbox: {
    image: string;
    /** Hard limits applied to every sandbox container. */
    resource: { cpu: string; memory: string };
    timeoutSeconds: number;
    /** Sandboxes kept ready per provider destination; 0 means none. */
    warmPerDestination: number;
    /** Seconds after its last use at which a chat's sandbox is saved and stopped. 0: never. */
    idleStopSeconds: number;
    /** Bounds on a workspace that is saved or moved between sandboxes. */
    archive: { maxArchiveBytes: number; maxUnpackedBytes: number; maxEntries: number };
    /** The read-only package mirror sandboxes may reach, and nothing else at that address. */
    packageRegistry: { url: string; address: string; port: number; tokenSecret: string } | undefined;
  };
  providers: Record<ProviderId, ProviderSettings>;
  /** The 32-byte key that encrypts stored provider credentials. Undefined: none can be stored. Never logged or returned. */
  credentialMasterKey: Buffer | undefined;
  turns: {
    /** Held against the provider budget for each running turn, and charged when usage is unknown. */
    reservationMicroUsd: number;
    maxSeconds: number;
    /** Turns allowed to run at once across the whole deployment. */
    maxActive: number;
    /** Turns one user may have running at once, so that one account cannot hold every place. */
    maxActivePerUser: number;
    /** How long a turn may wait for the user to answer a question. Not counted in `maxSeconds`, and never above `idleStopSeconds`. */
    questionWaitSeconds: number;
  };
  /** Requests allowed per window. Counted in this process. */
  rateLimits: {
    /** Sign-in attempts, per account and per client address. */
    signInsPerQuarterHour: number;
    /** Turns started, per account. */
    turnsPerMinute: number;
    /** Control-center requests, per administrator. */
    adminRequestsPerMinute: number;
    /** Chats created, per account. */
    chatsPerMinute: number;
  };
  /** Reverse proxies whose forwarded client address is believed. 0: the connection's own address is used. */
  trustedProxyHops: number;
  /** Ceilings on what one account may hold or keep open. */
  userLimits: {
    chats: number;
    /** Bytes of attachments, sent and not yet sent together. */
    attachmentBytes: number;
    /** Connections following a running turn through `GET /chats/:id/stream`. */
    streamReaders: number;
  };
  /** The authenticated gateway in front of sandbox previews. */
  preview: {
    /** Port of the gateway's own listener on loopback; 0 means any free port. */
    port: number;
    /** A preview is served at `<capability>.<baseDomain>`. */
    baseDomain: string;
    /** The one address the gateway may connect to: where sandbox ports are published. */
    upstreamHost: string;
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
  const webOrigins = [values.WEB_ORIGIN ?? `http://localhost:${values.WEB_PORT}`];
  // Pages an agent wrote must not be on the app's site: see `previewDomainProblem`.
  const previewProblem = previewDomainProblem(values.PREVIEW_BASE_DOMAIN, webOrigins, values.PREVIEW_BASE_DOMAIN_SHARES_PUBLIC_SUFFIX === 'true');
  if (previewProblem !== undefined) throw new Error(`Invalid configuration: PREVIEW_BASE_DOMAIN: ${previewProblem}.`);
  return {
    apiPort: values.API_PORT,
    // Only `localhost`: sandbox previews are published on 127.0.0.1, and cookies ignore the
    // port, so a session started on 127.0.0.1 would be sent to pages an agent wrote.
    webOrigins,
    secureCookies: values.WEB_ORIGIN !== undefined,
    databaseUrl: `postgresql://incorta:${encodeURIComponent(values.POSTGRES_PASSWORD)}@127.0.0.1:${values.POSTGRES_PORT}/${values.POSTGRES_DB}`,
    redisUrl: `redis://:${encodeURIComponent(values.REDIS_PASSWORD)}@127.0.0.1:${values.REDIS_PORT}`,
    redisKeyPrefix: values.REDIS_KEY_PREFIX,
    openSandbox: {
      domain: `127.0.0.1:${values.OPENSANDBOX_PORT}`,
      apiKey: values.OPENSANDBOX_API_KEY,
    },
    objectStore:
      values.OBJECT_STORE_SECRET_KEY === undefined
        ? undefined
        : { endpoint: `http://127.0.0.1:${values.OBJECT_STORE_PORT}`, accessKey: 'incorta', secretKey: values.OBJECT_STORE_SECRET_KEY, bucket: values.OBJECT_STORE_BUCKET },
    sandbox: {
      image: values.SANDBOX_IMAGE,
      resource: { cpu: '1', memory: '2Gi' },
      timeoutSeconds: 60 * 60,
      warmPerDestination: values.WARM_SANDBOXES,
      idleStopSeconds: values.IDLE_SANDBOX_SECONDS,
      archive: {
        maxArchiveBytes: values.WORKSPACE_SNAPSHOT_MAX_MB * 1024 * 1024,
        maxUnpackedBytes: values.WORKSPACE_SNAPSHOT_MAX_MB * 1024 * 1024,
        maxEntries: 200_000,
      },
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
    credentialMasterKey: values.CREDENTIAL_MASTER_KEY === undefined ? undefined : Buffer.from(values.CREDENTIAL_MASTER_KEY, 'base64'),
    turns: {
      reservationMicroUsd: toMicroUsd(values.TURN_RESERVATION_USD),
      maxSeconds: values.MAX_TURN_SECONDS,
      maxActive: values.MAX_ACTIVE_TURNS,
      maxActivePerUser: values.MAX_ACTIVE_TURNS_PER_USER,
      // Never longer than an unused sandbox is kept: a question nobody answers holds one too.
      questionWaitSeconds: values.IDLE_SANDBOX_SECONDS === 0 ? values.QUESTION_WAIT_SECONDS : Math.min(values.QUESTION_WAIT_SECONDS, values.IDLE_SANDBOX_SECONDS),
    },
    rateLimits: {
      signInsPerQuarterHour: values.RATE_LIMIT_SIGN_INS_PER_QUARTER_HOUR,
      turnsPerMinute: values.RATE_LIMIT_TURNS_PER_MINUTE,
      adminRequestsPerMinute: values.RATE_LIMIT_ADMIN_REQUESTS_PER_MINUTE,
      chatsPerMinute: values.RATE_LIMIT_CHATS_PER_MINUTE,
    },
    trustedProxyHops: values.TRUSTED_PROXY_HOPS,
    userLimits: {
      chats: values.MAX_CHATS_PER_USER,
      attachmentBytes: values.MAX_ATTACHMENT_STORAGE_MB_PER_USER * 1024 * 1024,
      streamReaders: values.MAX_STREAM_READERS_PER_USER,
    },
    preview: {
      port: values.PREVIEW_GATEWAY_PORT,
      baseDomain: values.PREVIEW_BASE_DOMAIN,
      upstreamHost: values.OPENSANDBOX_ENDPOINT_HOST,
    },
  };
}
