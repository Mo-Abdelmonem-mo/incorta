# Current state

Updated 20 December 2026, end of Milestone 01 (foundation and integration proof).
**The milestone is not complete:** no real model call has been made.

## Verified

Against the real OpenSandbox Docker runtime (`pnpm test:integration`, 21 tests):

- Sandbox runs as uid 1000 with no capabilities, no-new-privileges, no Docker socket,
  2 GiB memory and 512 process limits.
- File write, read (text and binary), stat, list, delete.
- Commands: exit code, output, environment, working directory, streamed output, kill, abort.
- Port 8080 reachable from the host; reattach by id; pause and resume keep files.
- Two sandboxes cannot see each other's files, previews or network address.
- Outbound network is blocked by default. Seven destinations are refused, and the host's
  OpenSandbox API, PostgreSQL and Redis ports are closed to a sandbox while an unrestricted
  container on the same machine can open all three.
- Code in the sandbox cannot read or change its egress policy or stored credential.
- A synthetic credential is injected only for the allowed host and path, and never appears in
  the sandbox environment, process list, files or responses. Proven over plain HTTP against a
  local stand-in for the provider.
- Checked by hand, not in the suite: HTTPS from a sandbox to the real provider host goes through
  the sidecar with certificate verification on, and the provider answers (401 for the synthetic
  value). Whether the provider receives the swapped header over HTTPS needs a real key to observe.
- The Claude Code and OpenCode bridges start inside a sandbox through the AI SDK harness and
  complete the authenticated WebSocket handshake. **No prompt was sent.**
- Destroy removes the container; no containers left after the suite.

Offline: lint, typecheck, 16 unit tests, build, dependency audit (no known advisories),
redacted secret scan of every commit. The same offline checks pass in CI on GitHub. `GET /api/health` reports PostgreSQL, Redis and
OpenSandbox, and returns 503 without crashing when one is down.

## Not verified

- **Any real agent turn.** Blocked: no provider key is configured and no spending limit has been
  approved. Until then streaming, tool events, session continuity, agent questions, stop and
  stream resume are unproven.
- Credential injection over HTTPS as seen by the provider (see above).
- Vulnerability scan and layer inspection of the sandbox image.
- The CPU limit is configured but not asserted by a test.
- A start from a fresh clone on a second machine.
- Native Linux Docker.

## Not built

Chats, PostgreSQL schema, Redis streams, the chat UI (shadcn/ui, AI Elements, `useChat`),
file tree, preview panel, attachments, authentication, admin features.

## Next

1. One real Claude Code turn and one OpenCode turn under an approved budget.
2. Chat persistence and the streaming endpoint.
3. The workspace UI.
