# The read-only package mirror (proxy.mjs). Node.js only, no dependencies, not root.
FROM node:24-trixie-slim@sha256:fc3d17e5f2086c620cceb5410af6a7b1e44e6e3079865fbd991101784c896fe6 AS node

# The mirror runs one script. This base has the C and C++ libraries Node needs and neither a shell
# nor a package manager, so the Debian packages it never uses, and their scanner matches, are gone.
FROM gcr.io/distroless/cc-debian13:nonroot@sha256:147226966a55b5d45e282d5c504872f2b0abcc2ef2a3a7eba44f8e175f872bdd
COPY --from=node /usr/local/bin/node /usr/local/bin/node
WORKDIR /app
COPY --chmod=0444 proxy.mjs ./
RUN ["/usr/local/bin/node", "--check", "proxy.mjs"]
EXPOSE 4873
CMD ["node", "proxy.mjs"]
