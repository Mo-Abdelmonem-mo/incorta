# Runtime image for agent sandboxes.
# The agent bridges (Claude Code, OpenCode) are installed at build time so a sandbox
# needs no package-registry access when a chat starts. No credential is used or stored here.
FROM node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202

RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates git procps ripgrep \
 && rm -rf /var/lib/apt/lists/* \
 && npm install --global pnpm@10.34.10 \
 && npm cache clean --force \
 && mkdir -p /workspace \
 && chown node:node /workspace

# In-sandbox privilege reduction applied by the OpenSandbox runtime to every workload process.
COPY isolation.toml /etc/opensandbox/isolation.toml
ENV EXECD_ISOLATION_CONFIG=/etc/opensandbox/isolation.toml

USER node
ENV HOME=/home/node
WORKDIR /home/node/.ai-sdk-harness

# Bridge recipes exported from the pinned harness packages by `pnpm sandbox:build`.
COPY --chown=node:node .bootstrap/ ./
RUN for dir in .harness-bootstrap/*/; do \
      (cd "$dir" && pnpm install --frozen-lockfile --store-dir .pnpm-store) || exit 1; \
    done \
 && .harness-bootstrap/claude-code/node_modules/.bin/claude --version \
 && .harness-bootstrap/opencode/node_modules/.bin/opencode --version

WORKDIR /workspace
