# The read-only package mirror (proxy.mjs). Node.js only, no dependencies, not root.
FROM node:24-trixie-slim@sha256:fc3d17e5f2086c620cceb5410af6a7b1e44e6e3079865fbd991101784c896fe6
WORKDIR /app
COPY --chmod=0444 proxy.mjs ./
USER node
EXPOSE 4873
CMD ["node", "proxy.mjs"]
