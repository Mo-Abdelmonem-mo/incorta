# AI usage

Claude Code was used for implementation, testing, debugging, and documentation within a human-directed
engineering workflow. AI generated most of the implementation, the tests and the documents. ChatGPT was used as an
outside adviser on planning and progress reviews. Commits carry the accountable author's name and no AI
co-author trailers; this file is the record.

## Responsibilities

| Area | How it was done |
|---|---|
| **Technical direction** | Mohamed Abdelmonem set the scope, priorities, security rules and spending limits |
| **Architecture** | Designs were proposed with Claude Code inside those rules, checked against the installed packages and real sandboxes, and recorded in [DECISIONS.md](DECISIONS.md) |
| **Implementation** | Written by Claude Code. The `shadcn/ui` and AI Elements components come from their own pinned generators |
| **Validation** | Automated suites, live runs with real providers and separate AI review passes, described below |
| **Ownership** | Mohamed Abdelmonem approved paid requests and the deployment, accepted the results, and is accountable for the submission |

## How output was checked

- Strict TypeScript, type-aware lint, and unit, backend, real-sandbox, TLS and browser tests. A defect fix comes
  with a test, seen failing first wherever that was practical.
- Gitleaks, Grype, Semgrep Community, `pnpm audit` and axe-core. No dynamic scanner was run.
- Live runs with real providers. A scripted provider is never reported as a live model.
- Review passes over code by AI that had not written it. They are not an independent human audit.

## Where it helped

It was fast at reading the pinned harness and OpenSandbox packages, at building the sandbox adapter with its
tests, and at repeating measurements. Reviews found defects that the first implementation had missed: requests under
a sandbox's own key reached the provider, a crafted archive could be read in two ways, and one account could take
every running-turn place. The findings are in [docs/SECURITY.md](docs/SECURITY.md).

## Where it got in the way

- **Scripted tests hid defects.** A test double was kinder than the real agent, so an answered question was shown as
  unanswered; and Claude Code lost about 17 s in each live turn on a request it sends only to Anthropic's own
  address. Live runs showed both.
- **Work on one platform hid two more.** On native Linux no sandbox started, and a sandbox could reach the web ports
  of the machine's DNS server. A Linux workflow now covers both.
- **A half-applied change during a test run** let an agent contact a real provider with a synthetic key. It was
  rejected and nothing was charged. A missing destination now stops the turn before a sandbox exists.
- **Facts were stated without a source:** a wrong catalog price, a working model alias reported as failing, token
  totals from memory. Each was replaced from the provider's documentation or the recorded evidence.
