/**
 * Stands between the OpenSandbox server and the Docker socket.
 *
 * The Docker API has no permissions of its own: whoever may create a container may create one that
 * owns the host. This service passes on only the calls the server makes for a sandbox, reads the body
 * of every one that creates something, and lets the server see only containers and volumes that were
 * created through here. It narrows what a break-in into the server is worth. It does not make the
 * server harmless: it can still create, read and remove sandboxes.
 *
 * Two rules keep the checks honest:
 * - Everything not named here is refused, fields of a body included. Docker ignores the case of field
 *   names and takes the last of two equal ones, so nothing is forwarded as it came: the parsed and
 *   checked value is written out again, and paths and queries are built anew.
 * - A container named by the client is looked up first, and the call then uses its full id.
 */
import { chmodSync, rmSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { pathToFileURL } from 'node:url';

export const SCOPE_LABEL = 'incorta.docker-guard';
const RUNTIME_MOUNT = '/opt/opensandbox';
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const CONTAINER_NAME = new RegExp(`^sandbox-(egress-|execd-)?(${UUID})$`);
const VOLUME_NAME = new RegExp(`^opensandbox-runtime-${UUID}$`);
const CONTAINER_REFERENCE = new RegExp(`^(?:[0-9a-f]{64}|sandbox-(?:egress-|execd-)?${UUID})$`);
const MAX_JSON_BYTES = 1024 * 1024;

/** A refusal. The reason is logged and returned. It may name a field of the request, never a value. */
export class Refused extends Error {
  constructor(reason, status = 403) {
    super(reason);
    this.status = status;
  }
}

const refuse = (reason) => {
  throw new Refused(reason);
};
const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const isStrings = (value) => Array.isArray(value) && value.every((item) => typeof item === 'string');
const isStringMap = (value) => isObject(value) && Object.values(value).every((item) => typeof item === 'string');
/** Labels, without those Compose uses: the backup scripts find the database by them. */
const isLabels = (value) => isStringMap(value) && Object.keys(value).every((name) => !name.startsWith('com.docker.'));
const isPositive = (value) => Number.isSafeInteger(value) && value > 0;
const sameItems = (value, expected) => isStrings(value) && value.length === expected.length && expected.every((item) => value.includes(item));

/** What a client sends for "not set". Such fields are dropped, so an unknown name with one is harmless. */
const isUnset = (value) =>
  value === null || value === false || value === '' || (Array.isArray(value) && value.length === 0) || (isObject(value) && Object.keys(value).length === 0);

/** Keeps the named fields, each through its own check, and refuses every other one that is set. */
function pick(source, checks, where) {
  if (!isObject(source)) refuse(`${where} is not an object`);
  const kept = {};
  for (const [name, value] of Object.entries(source)) {
    // Emptied, these two lift the protection of /proc and /sys: "empty" is not "not set" for them.
    if (value !== null && (name === 'MaskedPaths' || name === 'ReadonlyPaths')) refuse(`${where}.${name} is not allowed`);
    if (isUnset(value)) continue;
    const check = Object.hasOwn(checks, name) ? checks[name] : undefined;
    if (check === undefined) refuse(`${where} has a field that is not allowed${/^\w{1,40}$/.test(name) ? `: ${name}` : ''}`);
    if (!check(value)) refuse(`${where}.${name} is not allowed`);
    kept[name] = value;
  }
  return kept;
}

const COMMON = {
  Image: () => true,
  Env: isStrings,
  Labels: isLabels,
  HostConfig: isObject,
  // Sent by the client library for a container nobody attaches to.
  AttachStdout: (value) => value === true,
  AttachStderr: (value) => value === true,
};

/**
 * Checks the body of `POST /containers/create` against the three containers the server makes and
 * returns the body to send. A network of another container is returned for the caller to look up.
 */
export function checkContainer(name, body, options) {
  const match = CONTAINER_NAME.exec(name ?? '');
  if (match === null) refuse('the container name is not one of a sandbox');
  const id = match[2];
  const kind = match[1] === 'egress-' ? 'sidecar' : match[1] === 'execd-' ? 'execd' : 'sandbox';
  const image = isObject(body) ? body.Image : undefined;
  if (typeof image !== 'string' || !options.images[kind].includes(image)) refuse(`the image is not one for a ${kind}`);

  const runtimeVolume = (value) => sameItems(value, [`opensandbox-runtime-${id}:${RUNTIME_MOUNT}:rw`]);
  let config;
  let host;
  let joins;
  if (kind === 'sandbox') {
    config = pick(body, { ...COMMON, Cmd: isStrings, Entrypoint: isStrings }, 'the sandbox');
    host = pick(
      config.HostConfig ?? {},
      {
        NetworkMode: (value) => typeof value === 'string' && /^container:[0-9a-f]{64}$/.test(value),
        Binds: runtimeVolume,
        CapDrop: (value) => isStrings(value) && value.includes('ALL'),
        SecurityOpt: (value) => sameItems(value, ['no-new-privileges=true']),
        PidsLimit: isPositive,
        Memory: isPositive,
        NanoCpus: isPositive,
      },
      'HostConfig',
    );
    for (const required of ['NetworkMode', 'CapDrop', 'SecurityOpt', 'PidsLimit', 'Memory', 'NanoCpus']) {
      if (host[required] === undefined) refuse(`a sandbox needs HostConfig.${required}`);
    }
    joins = host.NetworkMode.slice('container:'.length);
  } else if (kind === 'sidecar') {
    config = pick(body, { ...COMMON, ExposedPorts: isObject }, 'the sidecar');
    host = pick(
      config.HostConfig ?? {},
      {
        NetworkMode: (value) => value === 'bridge',
        Binds: runtimeVolume,
        CapAdd: (value) => sameItems(value, ['NET_ADMIN']),
        Sysctls: turnsIpv6Off,
        PortBindings: (value) => isObject(value) && Object.entries(value).every(([port, hosts]) => isSandboxPort(port, hosts, options)),
      },
      'HostConfig',
    );
    if (host.NetworkMode === undefined) refuse('a sidecar needs HostConfig.NetworkMode');
  } else {
    config = pick(body, { ...COMMON, Cmd: (value) => JSON.stringify(value) === '["tail","-f","/dev/null"]' }, 'the execd container');
    host = pick(config.HostConfig ?? {}, { NetworkMode: (value) => value === 'bridge' }, 'HostConfig');
    if (config.Cmd === undefined || host.NetworkMode === undefined) refuse('the execd container needs its fixed command and network');
  }
  return { body: { ...config, Labels: { ...config.Labels, [SCOPE_LABEL]: options.scope }, HostConfig: host }, joins };
}

/** The one kernel setting the server makes, in the network namespace of a sidecar and its sandbox. */
function turnsIpv6Off(value) {
  const names = ['all', 'default', 'lo'].map((name) => `net.ipv6.conf.${name}.disable_ipv6`);
  return isObject(value) && sameItems(Object.keys(value), names) && names.every((name) => String(value[name]) === '1');
}

/** One published port of a sandbox: on the configured address only, inside the server's port range. */
function isSandboxPort(port, hosts, { publishHost, portMin, portMax }) {
  if (!['44772/tcp', '8080/tcp', '18080/tcp'].includes(port) || !Array.isArray(hosts) || hosts.length !== 1) return false;
  const [binding] = hosts;
  if (!isObject(binding) || Object.keys(binding).sort().join() !== 'HostIp,HostPort') return false;
  const number = /^\d{1,5}$/.test(binding.HostPort) ? Number(binding.HostPort) : NaN;
  return binding.HostIp === publishHost && number >= portMin && number <= portMax;
}

/** `POST /volumes/create`. Driver options are refused: a "local" volume can be any path of the host. */
export function checkVolume(body, options) {
  const volume = pick(
    body,
    { Name: (value) => typeof value === 'string' && VOLUME_NAME.test(value), Labels: isLabels, Driver: (value) => value === 'local' },
    'the volume',
  );
  if (volume.Name === undefined) refuse('a volume needs a name');
  return { ...volume, Labels: { ...volume.Labels, [SCOPE_LABEL]: options.scope } };
}

/** The label filter of a container list, with this guard's own label added to it. */
export function scopedFilters(raw, options) {
  const filters = raw === null || raw === '' ? {} : parseJson(raw);
  const { label } = pick(filters, { label: isStrings }, 'the filter');
  return JSON.stringify({ label: [...(label ?? []), `${SCOPE_LABEL}=${options.scope}`] });
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    throw new Refused('the body is not JSON', 400);
  }
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_JSON_BYTES) throw new Refused('the body is too large', 413);
    chunks.push(chunk);
  }
  return parseJson(Buffer.concat(chunks).toString('utf8'));
}

async function requireNoBody(req) {
  for await (const chunk of req) if (chunk.length > 0) refuse('this call takes no body');
}

export function createDockerGuard({ dockerSocket, log = () => undefined, ...options }) {
  const everyImage = Object.values(options.images).flat();

  /** Sends one call to Docker and returns its response, unread. */
  const docker = (method, path, { query = {}, body, stream, type = 'application/json' } = {}) =>
    new Promise((resolve, reject) => {
      const search = new URLSearchParams(query).toString();
      const json = body === undefined ? undefined : JSON.stringify(body);
      const headers = stream !== undefined ? { 'content-type': type } : json === undefined ? { 'content-length': 0 } : { 'content-type': type, 'content-length': Buffer.byteLength(json) };
      const call = httpRequest({ socketPath: dockerSocket, method, path: search === '' ? path : `${path}?${search}`, headers }, resolve);
      call.once('error', reject);
      if (stream === undefined) call.end(json);
      else {
        stream.once('error', (error) => call.destroy(error));
        stream.pipe(call);
      }
    });

  const readAll = async (response) => {
    const chunks = [];
    for await (const chunk of response) chunks.push(chunk);
    return Buffer.concat(chunks);
  };

  /** What Docker says about one thing; no details when it does not exist. Any other answer is a failure. */
  const lookUp = async (path) => {
    const response = await docker('GET', path);
    const raw = await readAll(response);
    if (response.statusCode === 404) return { raw };
    if (response.statusCode !== 200) throw new Error('Docker could not answer');
    return { raw, details: JSON.parse(raw.toString('utf8')) };
  };

  /** The container behind a reference, if it was created through this guard. Otherwise it "does not exist". */
  const owned = async (version, reference) => {
    if (!CONTAINER_REFERENCE.test(reference)) refuse('the container reference is not one of a sandbox');
    const { raw, details } = await lookUp(`${version}/containers/${reference}/json`);
    if (details?.Config?.Labels?.[SCOPE_LABEL] !== options.scope) throw new Refused('No such container', 404);
    return { id: details.Id, kind: CONTAINER_NAME.exec(details.Name.slice(1))?.[1] ?? '', raw };
  };

  const ownedVolume = async (version, name) => {
    if (!VOLUME_NAME.test(name)) refuse('the volume is not one of a sandbox');
    const { raw, details } = await lookUp(`${version}/volumes/${name}`);
    if (details?.Labels?.[SCOPE_LABEL] !== options.scope) throw new Refused('No such volume', 404);
    return raw;
  };

  const answer = (res, status, body) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
  };

  const relay = async (res, pending) => {
    const response = await pending;
    const headers = {};
    for (const name of ['content-type', 'content-length', 'api-version', 'x-docker-container-path-stat']) {
      if (response.headers[name] !== undefined) headers[name] = response.headers[name];
    }
    res.writeHead(response.statusCode, headers);
    response.once('error', () => res.destroy());
    res.once('close', () => response.destroy());
    response.pipe(res);
  };

  /**
   * Starts a container. The server picks a host port at random and tries another when Docker says the
   * address is in use. A rootless Docker fails for the same reason in words the server does not know.
   */
  const start = async (res, pending) => {
    const response = await pending;
    if (response.statusCode !== 500) return relay(res, response);
    const raw = await readAll(response);
    const text = raw.toString('utf8');
    if (!text.includes('slirp_add_hostfwd failed')) return answer(res, 500, raw);
    log('a host port was taken');
    return answer(res, 500, { message: `${JSON.parse(text).message}: address already in use` });
  };

  async function handle(req, res) {
    const [rawPath, ...rawQuery] = req.url.split('?');
    // Escapes are refused, so a path means the same here and in Docker. The one exception is the "@"
    // of an image pinned by digest, which the client library escapes.
    const parts = /^(\/v1\.\d{2})?(\/[A-Za-z0-9_.:@/-]+)$/.exec(rawPath.replaceAll('%40', '@'));
    if (parts === null || parts[2].split('/').some((part) => part === '.' || part === '..')) refuse('the path is not allowed');
    const [, version = '', path] = parts;
    const query = new URLSearchParams(rawQuery.join('?'));
    const call = `${req.method} ${path}`;

    if (call === 'GET /_ping' || call === 'GET /version') return relay(res, docker('GET', `${version}${path}`));
    if (call === 'GET /info') {
      // The whole answer describes the host. The server asks for its platform only.
      const { details } = await lookUp(`${version}/info`);
      return answer(res, 200, { OSType: details?.OSType, Architecture: details?.Architecture });
    }
    if (call === 'GET /containers/json') {
      const filters = scopedFilters(query.get('filters'), options);
      return relay(res, docker('GET', `${version}${path}`, { query: { all: query.get('all') === '1' ? '1' : '0', filters } }));
    }
    if (call === 'POST /containers/create') {
      const name = query.get('name');
      const platform = query.get('platform') ?? '';
      if (!/^(linux\/(amd64|arm64))?$/.test(platform)) refuse('the platform is not allowed');
      const checked = checkContainer(name, await readJson(req), options);
      // Docker answers a create call for a volume that exists with that volume, whoever made it.
      for (const bind of checked.body.HostConfig.Binds ?? []) await ownedVolume(version, bind.split(':')[0]);
      if (checked.joins !== undefined && (await owned(version, checked.joins)).kind !== 'egress-') refuse('a sandbox can only join a sidecar');
      return relay(res, docker('POST', `${version}${path}`, { query: platform === '' ? { name } : { name, platform }, body: checked.body }));
    }
    if (call === 'POST /volumes/create') return relay(res, docker('POST', `${version}${path}`, { body: checkVolume(await readJson(req), options) }));
    if (call === 'POST /images/create') {
      // Only an image pinned by digest can be fetched. The images built here exist or are an error:
      // their names belong to nobody on the public registry.
      // Client libraries leave the tag out of the name when there is a digest, so it is not compared.
      const image = everyImage.find((known) => {
        const [name, digest] = known.split('@');
        return digest !== undefined && query.get('tag') === digest && query.get('fromImage') === name.replace(/:[^:/]+$/, '');
      });
      if (image === undefined) refuse('the image may not be pulled');
      await requireNoBody(req);
      return relay(res, docker('POST', `${version}${path}`, { query: { fromImage: query.get('fromImage'), tag: query.get('tag') } }));
    }

    const image = /^\/images\/(.+)\/json$/.exec(path);
    if (req.method === 'GET' && image !== null) {
      if (/^(sha256:)?[0-9a-f]{64}$/.test(image[1])) {
        // The image of a container, looked up by its id for the platform. The rest is not passed on.
        const { details } = await lookUp(`${version}${path}`);
        if (details === undefined) throw new Refused('No such image', 404);
        return answer(res, 200, { Id: details.Id, Os: details.Os, Architecture: details.Architecture });
      }
      if (!everyImage.includes(image[1])) refuse('the image is not on the list');
      return relay(res, docker('GET', `${version}${path}`));
    }

    const volume = /^\/volumes\/([^/]+)$/.exec(path);
    if (volume !== null && (req.method === 'GET' || req.method === 'DELETE')) {
      const raw = await ownedVolume(version, volume[1]);
      return req.method === 'GET' ? answer(res, 200, raw) : relay(res, docker('DELETE', `${version}${path}`));
    }

    const container = /^\/containers\/([^/]+)(?:\/(json|start|stop|kill|pause|unpause|update|archive))?$/.exec(path);
    if (container === null) refuse('the call is not on the list');
    const [, reference, action = ''] = container;
    const target = (suffix) => `${version}/containers/${suffix}`;
    switch (`${req.method} ${action}`) {
      case 'GET json':
        return answer(res, 200, (await owned(version, reference)).raw);
      case 'POST start':
      case 'POST stop':
      case 'POST kill':
      case 'POST pause':
      case 'POST unpause': {
        await requireNoBody(req);
        const { id } = await owned(version, reference);
        const wait = /^\d{1,3}$/.test(query.get('t') ?? '') ? { t: query.get('t') } : {};
        const pending = docker('POST', target(`${id}/${action}`), { query: action === 'stop' ? wait : {} });
        return action === 'start' ? start(res, pending) : relay(res, pending);
      }
      case 'POST update':
        // Sent on every renewal with new labels, which Docker accepts and ignores: labels cannot
        // change. It could also lift a sandbox's limits, so it ends here.
        pick(await readJson(req), { Labels: isLabels }, 'the update');
        await owned(version, reference);
        return answer(res, 200, { Warnings: null });
      case 'DELETE ': {
        const { id } = await owned(version, reference);
        return relay(res, docker('DELETE', target(id), { query: { force: /^(1|true)$/i.test(query.get('force') ?? '') ? '1' : '0' } }));
      }
      case 'PUT archive':
      case 'GET archive': {
        // Files go into sandboxes and sidecars, and come out of the execd image only.
        const { id, kind } = await owned(version, reference);
        if ((req.method === 'GET') !== (kind === 'execd-')) refuse('the archive call does not fit the container');
        const from = { query: { path: query.get('path') ?? '' } };
        return relay(res, docker(req.method, target(`${id}/archive`), req.method === 'GET' ? from : { ...from, stream: req, type: 'application/x-tar' }));
      }
      default:
        return refuse('the call is not on the list');
    }
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((error) => {
      const refused = error instanceof Refused;
      // Names the kind of call, without identifiers, and never a value from the request. Asking for
      // something that is gone is part of the server's normal clean-up.
      if (!refused || error.status !== 404) log(`${refused ? 'refused' : 'failed'} ${req.method} ${(req.url ?? '').split('?')[0].replace(/[0-9a-f-]{32,}/g, '*').slice(0, 120)}: ${refused ? error.message : 'Docker did not answer'}`);
      if (res.headersSent) return void res.destroy();
      res.setHeader('connection', 'close');
      answer(res, refused ? error.status : 502, { message: refused ? error.message : 'Docker did not answer' });
      req.resume();
    });
  });
  // The server keeps its connections open between calls and does not expect them to be closed.
  server.keepAliveTimeout = 0;
  // Attach, exec and session calls would leave HTTP. None is needed.
  server.on('upgrade', (_req, socket) => socket.destroy());
  server.on('connect', (_req, socket) => socket.destroy());
  return server;
}

const setting = (name) => process.env[name] ?? refuse(`${name} is not set`);

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const listenOn = setting('LISTEN_SOCKET');
  const server = createDockerGuard({
    dockerSocket: '/var/run/docker.sock',
    scope: setting('SCOPE'),
    images: { sandbox: [setting('SANDBOX_IMAGE')], sidecar: [setting('EGRESS_IMAGE')], execd: [setting('EXECD_IMAGE')] },
    publishHost: setting('PUBLISH_HOST'),
    portMin: Number(setting('PORT_MIN')),
    portMax: Number(setting('PORT_MAX')),
    log: (line) => console.error(line),
  });
  rmSync(listenOn, { force: true });
  server.listen(listenOn, () => chmodSync(listenOn, 0o600));
  for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => process.exit(0));
}
