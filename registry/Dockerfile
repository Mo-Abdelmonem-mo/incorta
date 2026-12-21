# The read-only package mirror (proxy.mjs). Node.js only, no dependencies, not root.
FROM node:24-trixie-slim@sha256:fc3d17e5f2086c620cceb5410af6a7b1e44e6e3079865fbd991101784c896fe6
WORKDIR /app
COPY --chmod=0444 proxy.mjs ./
# The mirror runs one script. The package managers that come with the base image are never
# used here and carry most of its scanner matches.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /opt/yarn-v* \
      /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg \
 && ! command -v npm && ! command -v yarn && node --version
USER node
EXPOSE 4873
CMD ["node", "proxy.mjs"]
