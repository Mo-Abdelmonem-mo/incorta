# The filter in front of the Docker socket (guard.mjs). Node.js only, no dependencies, no shell.
FROM node:24-trixie-slim@sha256:fc3d17e5f2086c620cceb5410af6a7b1e44e6e3079865fbd991101784c896fe6 AS node

FROM gcr.io/distroless/cc-debian13:nonroot@sha256:147226966a55b5d45e282d5c504872f2b0abcc2ef2a3a7eba44f8e175f872bdd
COPY --from=node /usr/local/bin/node /usr/local/bin/node
WORKDIR /app
COPY --chmod=0444 guard.mjs ./
RUN ["/usr/local/bin/node", "--check", "guard.mjs"]
# The Docker socket belongs to root. The container has no capability and no network.
USER 0
CMD ["node", "guard.mjs"]
