# Current state

Updated 20 December 2026, end of Milestone 01B (security closure, two providers, backend).
**No request has been sent to a real model provider.** Every agent turn so far ran against a
scripted local stand-in. Nothing below is a claim about live model behaviour.

## How to read the test names

| Suite | What is real | What is scripted |
|---|---|---|
| `pnpm test` (29) | Pure logic | n/a |
| `pnpm test:backend` (25) | API, PostgreSQL, Redis | The agent |
| `pnpm test:integration` (30) | API, PostgreSQL, Redis, OpenSandbox, sandbox image, Claude Code and OpenCode CLIs, the AI SDK harness | The provider (plain HTTP on the host) |
| `pnpm test:tls` (4) | OpenSandbox and its egress sidecar, over HTTPS | The provider; the sidecar additionally trusts one throwaway test authority |

All four pass locally. CI runs the first two.

## Verified

**Sandbox confinement** (asserted from the host with `docker inspect` and from inside):
uid 1000, not privileged, all capabilities dropped, no-new-privileges, 1 CPU, 2 GiB, 512
processes, no Docker socket, no host path mounted. Two sandboxes cannot see each other's files,
previews or network address. Outbound network is denied by default; the host's OpenSandbox API,
PostgreSQL and Redis ports are closed to a sandbox. Code in a sandbox cannot read or change its
egress policy or stored credential.

**Credential containment**, with synthetic credentials, per provider:

- The sandbox only ever holds a placeholder. The key is swapped in on `POST /v1/messages`
  (Anthropic) or `POST /v1/responses` (OpenAI) to the one allowed host, and only in a request
  carrying that sandbox's placeholder. Other methods, other paths, a guessed value and the other
  provider's sandbox get nothing.
- Proven over HTTP and over HTTPS. A server whose certificate the sidecar does not trust
  receives nothing. Certificate verification was never turned off.
- A missing policy, a wrong host, a wrong header or more than one rule is refused and leaves
  nothing stored. Revoking stops injection. After a completed turn and after a stopped turn the
  vault of that sandbox is empty (real CLIs). Revocation at API start for a cut-off turn, and
  removal of the sandbox of an agent that ignores a stop, are tested with the scripted agent only.
- The broker has no expiry of its own. "Expiry" here means: the turn deadline stops the turn and
  the rule is deleted when the turn ends. The deadline is tested with the scripted agent only.
- The synthetic key does not appear in sandbox files, environment, process arguments, the
  database, the Redis event log, API responses, the saved agent session, or the logs of the
  application, the egress sidecar and the OpenSandbox server. The web bundle contains no
  credential names (there is no key to find in it yet, so this says little).

**Chats and turns** (backend tests): create, list, open, rename, delete; a second user gets 404
for everything of the first; unsupported agent and model pairs are rejected; ordered streaming;
a repeated request runs once; one turn per chat; the turn survives a closed browser and replays
in two tabs; stop keeps the partial answer; a question survives a refresh and takes exactly one
answer; a failed turn shows no internal detail; an agent that never returns is still ended,
recorded and has its credential revoked; a turn cut off by a crash is marked interrupted and
never re-run; shutdown saves partial output; losing Redis stops the agent.

**Real agent CLIs, scripted provider** (integration tests): complete turns with Claude Code,
OpenCode on Anthropic and OpenCode on OpenAI; token usage and cost recorded; a follow-up
continues the same agent session, including after an API restart; stop mid-stream; the agent's
question answered from the API; the sandbox is destroyed when the chat is deleted.

**Spending controls**: a turn is refused when its reservation does not fit the provider's limit,
counting running turns; the default limit is 0; no fallback to another provider; concurrency
cap; wall-clock deadline.

## Open findings

- **Image vulnerabilities** (grype 0.124.0, database of 20 Dec 2026). Counts are scanner matches,
  not confirmed exploitable issues, and no image is claimed to be free of vulnerabilities.

  | Image | Critical | High | Notes |
  |---|---|---|---|
  | Sandbox (`node:24-trixie-slim` + agents) | 18 | 172 | 16 Critical are Debian packages with no fix available (curl library, perl). 2 are `cross-spawn` inside the Claude Code package set. Moving from Debian 12 to 13 removed 8 Critical in the base. |
  | OpenSandbox execd (upstream) | 0 | 25 | Go standard library and `x/net`; fixed upstream versions exist |
  | OpenSandbox egress (upstream) | 24 | 226 | Debian 12 curl, Kerberos, a Python `tornado`; this container holds the credential |

  The upstream images are pinned releases we cannot patch; the mitigation is that the sidecar is
  reachable only from its own sandbox and the sandbox has default-deny egress.
- **Image layers**: no secret in the build history or environment. The secret scanner reports
  145 pattern matches in the layers, all inside published third-party package files (npm
  package store, Node and Perl headers) and none in files this repository adds. They were
  classified by location, not inspected one by one.
- **A key echoed in a response body is visible to the sandbox.** The sidecar redacts it from
  response headers only. The broker therefore acts on one path per provider.
- **While a turn runs, code in the sandbox can make model requests through the broker.** It
  cannot read the key, but it can spend it. Only a provider-side cap bounds that.
- **Usage is self-reported.** Token counts come from the agent inside the sandbox.
- **A stopped or failed real turn is charged its reservation, whatever it used.** The harness
  reports usage only when a turn completes. A long turn stopped late can cost more than was
  charged, so repeated stops can under-count against the limit.
- A turn whose final state cannot be written after five attempts stays marked as running until
  the API restarts. A turn's event stream has no length cap. A reconnect in the instant between
  starting a turn and opening its stream ends empty. Time spent waiting for the user's answer
  counts against the turn deadline. None of these has a test.
- OpenCode retries a failed request up to five times and makes an extra small request to name the
  session.
- Creating anonymous users is not rate-limited; the API is for localhost only.

## Not verified

- **Any live model call**, and so: real streaming content, real tool events, real cost, and
  whether the model identifiers in the catalog are accepted by the providers.
- The management endpoints of the sidecar were probed from inside a sandbox, not fuzzed.
- A start from a fresh clone on a second machine. Native Linux Docker.
- Sandbox expiry during a long-idle chat (the sandbox is recreated empty; not tested).

## Not built

The workspace UI (shadcn/ui, AI Elements, `useChat`), sandbox status, file tree, preview panel,
attachments, admin screens, login.

## Next

1. Approve a small budget, set provider-side caps, then one live turn per agent and provider.
2. The workspace UI on top of the existing API.
3. File tree, preview and attachments.
