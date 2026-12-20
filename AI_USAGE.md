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
  OpenSandbox runtime; the one thing not yet exercised (a live model call) is stated as such.
- No paid model request is allowed before credential containment is verified and a spending
  limit is approved.

## How output was checked

- Strict TypeScript, type-aware lint, unit tests and integration tests on every change.
- Secret scan (pinned gitleaks, redacted) on staged changes before every commit.
- An automated security review flagged a fail-open file-identity fallback; it was fixed and
  the fix is in the history.
- A dependency audit found a vulnerable transitive `ws`; it was pinned to a fixed release.

## Where the human decided

Scope and priorities, the security rules, the Git identity, spending approval, and acceptance of
each checkpoint. Commits carry no AI co-author trailers; this file is the record of AI involvement.
