# Runtime image for agent sandboxes.
# The agent bridges (Claude Code, OpenCode, Codex) are installed at build time so a sandbox
# needs no package-registry access when a chat starts. No credential is used or stored here.
FROM node:24-trixie-slim@sha256:fc3d17e5f2086c620cceb5410af6a7b1e44e6e3079865fbd991101784c896fe6

RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates git procps ripgrep python3 \
 && rm -rf /var/lib/apt/lists/* \
 # Python is here for skills whose supporting scripts need it (standard library only, no pip).
 # It is Debian 13's own interpreter; the build stops if that is ever another series.
 && python3 -c "import sys, csv, json, re, math, argparse, pathlib, collections; assert sys.version_info[:2] == (3, 13), sys.version" \
 && npm install --global pnpm@10.34.10 \
 && npm cache clean --force \
 && mkdir -p /workspace \
 && chown node:node /workspace

# In-sandbox privilege reduction applied by the OpenSandbox runtime to every workload process.
COPY isolation.toml /etc/opensandbox/isolation.toml
ENV EXECD_ISOLATION_CONFIG=/etc/opensandbox/isolation.toml

# The runtime's command daemon keeps a finished command's event stream open for 200 ms by
# default, so that a network-policy change made by the command can reach the egress sidecar
# before the caller goes on. Here the policy is fixed when the sandbox is created and nothing
# changes it, and every event has been written before the wait begins, so most of the wait is
# idle time: about ten times at the start of an agent and four times before every later turn.
# A short margin is kept. This is the daemon's own documented setting, not a patch.
ENV EXECD_API_GRACE_SHUTDOWN=20ms

USER node
ENV HOME=/home/node
WORKDIR /home/node/.ai-sdk-harness

# What the pinned harness prepares in a sandbox before an agent can start, produced by its own
# template API in `pnpm sandbox:build`: the files it writes, the commands it runs (prepare.sh)
# and the markers that tell it this was done. With the markers in the image, an agent's first
# turn does not install its dependencies again; this build fails if any command does.
COPY --chown=node:node .bootstrap/ ./
RUN sh ./prepare.sh \
 && rm ./prepare.sh \
 && ls .harness-bootstrap/claude-code/.bootstrap-*.ok .harness-bootstrap/opencode/.bootstrap-*.ok .harness-bootstrap/codex/.bootstrap-*.ok \
 && .harness-bootstrap/claude-code/node_modules/.bin/claude --version \
 && .harness-bootstrap/opencode/node_modules/.bin/opencode --version \
 && .harness-bootstrap/codex/node_modules/.bin/codex --version

# OpenCode reads its model catalogue from a file with only the providers offered here, instead of
# working through all it was built with (see the script). It is also told not to fetch a newer one:
# a sandbox may not reach that address, so the attempt could only fail.
COPY --chown=node:node opencode-models.mjs ./
RUN node ./opencode-models.mjs .harness-bootstrap/opencode/node_modules/opencode-ai/bin/opencode.exe "$HOME/.ai-sdk-harness/opencode-models.json" \
 && rm ./opencode-models.mjs
ENV OPENCODE_MODELS_PATH=/home/node/.ai-sdk-harness/opencode-models.json \
    OPENCODE_DISABLE_MODELS_FETCH=1

WORKDIR /workspace
