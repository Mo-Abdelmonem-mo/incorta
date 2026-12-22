# Production images: `api` (NestJS, compiled) and `web` (Caddy with the built web app).
# Build from the repository root; deploy/compose.yml does it for you:
#   docker build -f deploy/Dockerfile --target api -t incorta-api:candidate .
#   docker build -f deploy/Dockerfile --target web -t incorta-web:candidate .
# deploy/Dockerfile.dockerignore lists the only files a build can see. No secret is needed
# to build and none may be passed in: settings reach the containers when they start.

FROM node:24-trixie-slim@sha256:fc3d17e5f2086c620cceb5410af6a7b1e44e6e3079865fbd991101784c896fe6 AS manifests
WORKDIR /app
RUN npm install --global pnpm@10.34.10
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/

FROM manifests AS build
RUN pnpm install --frozen-lockfile
COPY tsconfig.base.json ./
COPY apps/api apps/api
COPY apps/web apps/web
# Without source maps: they would carry the source text into the image.
RUN pnpm --filter @incorta/api exec tsc -p tsconfig.build.json --sourceMap false \
 && pnpm --filter @incorta/web build

FROM manifests AS api-dependencies
RUN pnpm install --frozen-lockfile --prod --filter @incorta/api

FROM node:24-trixie-slim@sha256:fc3d17e5f2086c620cceb5410af6a7b1e44e6e3079865fbd991101784c896fe6 AS api
ENV NODE_ENV=production
# Nothing installs packages at run time.
RUN rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /opt/yarn-* /usr/local/bin/yarn /usr/local/bin/yarnpkg
WORKDIR /app/apps/api
COPY --from=api-dependencies /app /app
COPY --from=build /app/apps/api/dist dist
COPY apps/api/migrations migrations
# The host scripts, run by Node itself, which strips their types. They import `../src/*.js`:
# here that is the compiled code.
COPY apps/api/scripts/create-admin.ts apps/api/scripts/import-skill.ts apps/api/scripts/rekey-credentials.ts scripts/
RUN ln -s dist src
# Files belong to root; the process can read them and change none.
USER node
CMD ["node", "dist/main.js"]

FROM caddy:2.11-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0 AS web
# The copy drops the binary's file capability (binding ports below 1024). Caddy listens on
# high ports here, and with every capability dropped the original would not even start.
# curl and its library are not used and carry many scanner matches.
RUN apk del --no-network curl \
 && cp /usr/bin/caddy /usr/bin/caddy-plain && mv /usr/bin/caddy-plain /usr/bin/caddy \
 && adduser -D -H -u 10001 web && chown -R web:web /data /config
COPY deploy/Caddyfile /etc/caddy/Caddyfile
COPY --from=build /app/apps/web/dist /srv
USER web
