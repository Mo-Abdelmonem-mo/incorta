# AI usage

This project is built with heavy AI assistance, directed and reviewed by Mohamed Abdelmonem.

## Tools

- **Claude Code** (Anthropic) wrote the code, tests and documents in this repository, working
  locally under written instructions from Mohamed.
- **ChatGPT** (OpenAI) is used as an outside advisor: it helps shape the milestone briefs and
  reviews each checkpoint report before the scope grows.

## How it was directed

- Work is split into milestones with written acceptance criteria. Each ends in a checkpoint
  report that separates what was verified from what was not.
- The assistant may not invent SDK methods. Package versions and APIs were read from the
  installed packages and the npm registry, not from memory.
- Mocked behaviour may not be presented as real integration. Sandbox tests run against a real
  OpenSandbox runtime. Tests are labelled by what stands in for what: a scripted agent (backend
  tests), or the real agent CLIs with a scripted provider (integration tests). A live model call
  has not been made and is stated as such.
- Model identifiers and prices were taken from the catalog bundled in the pinned OpenCode
  release, not from the assistant's memory.
- No paid model request is allowed before credential containment is verified and a spending
  limit is approved.

## How output was checked

- Strict TypeScript, type-aware lint, unit tests and integration tests on every change.
- Secret scan (pinned gitleaks, redacted) on staged changes before every commit.
- An automated security review flagged a fail-open file-identity fallback; it was fixed and
  the fix is in the history.
- A dependency audit found a vulnerable transitive `ws`; it was pinned to a fixed release.
- A second AI review of the turn lifecycle (a separate review agent, read-only) found a turn
  that could stay marked as running after a database error, an answer that could be consumed
  without reaching the agent, under-charging of stopped turns, a chat-deletion race that could
  orphan a sandbox, and two tests that could pass without proving anything. These were fixed.
  What it found that was not fixed is listed under open findings in CURRENT_STATE.md. An
  automated security check on the fix then pointed out that an agent ignoring a stop kept its
  sandbox; that sandbox is now destroyed. The last fixes were not independently reviewed again.
- Container images were scanned with a pinned grype and their layers with gitleaks. The results,
  including the findings that remain open, are in CURRENT_STATE.md.

## Where the human decided

Scope and priorities, the security rules, the Git identity, spending approval, and acceptance of
each checkpoint. Commits carry no AI co-author trailers; this file is the record of AI involvement.
