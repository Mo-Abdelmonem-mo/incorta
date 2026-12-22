# AI usage

Claude Code was used for implementation, testing, debugging, and documentation within a human-directed engineering workflow.

It generated most of the code, the tests and the documents. ChatGPT was used as an adviser on planning and progress
reviews. Commits carry the name of the accountable author; this file is the record of AI use.

## Responsibilities

| Area | How it was done |
|---|---|
| **Technical direction** | Mohamed Abdelmonem set the scope, priorities, security rules and limits |
| **Architecture** | Designs were proposed with Claude Code inside those rules, checked against the installed packages and real sandboxes, and recorded in [DECISIONS.md](DECISIONS.md) |
| **Implementation** | Written by Claude Code. The `shadcn/ui` and AI Elements components come from their own generators |
| **Validation** | Automated suites, live runs with real providers and separate AI review passes over the code |
| **Ownership** | Mohamed Abdelmonem accepted the results and is accountable for the submission |

## How output was checked

- Strict TypeScript, type-aware lint, and unit, backend, real-sandbox, TLS and browser tests.
- Secret, dependency, image and static code scans, and automated accessibility checks.
- Live runs with real providers, reported apart from runs with a scripted provider.

## Where it helped

It was fast at reading the pinned harness and OpenSandbox packages, at building the sandbox adapter with its tests, and at
repeating measurements. Separate review passes found edge cases that the first implementation had missed, in credential
handling, archive checks and per-account limits.

## Where it got in the way

- **Scripted tests can be kinder than the real agent.** Two defects, one in how an answered question was shown and one in
  Claude Code's start-up time, appeared only in live runs.
- **Work on one platform hides differences.** Native Linux behaved differently from Docker Desktop; a Linux workflow now
  covers it.
- **Facts need a source.** Prices, model names and token totals stated from memory were sometimes wrong, and were replaced
  from the provider's documentation or recorded evidence.
