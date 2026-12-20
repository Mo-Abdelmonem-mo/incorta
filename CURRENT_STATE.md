# Current state

Updated 20 December 2026, end of Milestone 01 (foundation and integration proof).
**The milestone is not complete:** no real model call has been made.

## Verified

Against the real OpenSandbox Docker runtime (`pnpm test:integration`, 20 tests):

- Sandbox runs as uid 1000 with no capabilities, no-new-privileges, no Docker socket,
  2 GiB memory and 512 process limits.
- File write, read (text and binary), stat, list, delete.
- Commands: exit code, output, environment, working directory, streamed output, kill, abort.
- Port 8080 reachable from the host; reattach by id; pause and resume keep files.
- Two sandboxes cannot see each other's files, previews or network address.
- Outbound network is blocked by default (7 destinations probed, including the cloud metadata
  address, the Docker host and the OpenSandbox API).
- Code in the sandbox cannot read or change its egress policy or stored credential.
- A synthetic credential is injected only for the allowed host and path, and never appears in
  the sandbox environment, process list, files or responses.
- The Claude Code and OpenCode bridges start inside a sandbox through the AI SDK harness and
  complete the authenticated WebSocket handshake. **No prompt was sent.**
- Destroy removes the container; no containers left after the suite.

Offline: lint, typecheck, 16 unit tests, build, dependency audit (no known advisories),
redacted secret scan of every commit. `GET /api/health` reports PostgreSQL, Redis and
OpenSandbox, and returns 503 without crashing when one is down.

## Not verified

- **Any real agent turn.** Blocked: no provider key is configured and no spending limit has been
  approved. Until then streaming, tool events, session continuity, agent questions, stop and
  stream resume are unproven.
- CI has not run yet (workflow added in this milestone).
- Vulnerability scan of the sandbox image.
- Native Linux Docker.

## Not built

Chats, PostgreSQL schema, Redis streams, the chat UI (shadcn/ui, AI Elements, `useChat`),
file tree, preview panel, attachments, authentication, admin features.

## Next

1. One real Claude Code turn and one OpenCode turn under an approved budget.
2. Chat persistence and the streaming endpoint.
3. The workspace UI.
