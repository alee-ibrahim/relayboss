# syntax=docker/dockerfile:1
# One image: the API (with workers) serves the built admin UI from ./public.

FROM node:26.15.1-alpine3.25 AS base
# Bootstrap the package manager only; all project dependencies are installed with pnpm.
RUN npm install --global pnpm@12.26.0 && pnpm --version
WORKDIR /src
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY apps/api/package.json apps/api/
COPY apps/admin/package.json apps/admin/
COPY packages/shared/package.json packages/shared/
COPY packages/providers/package.json packages/providers/
COPY packages/client/package.json packages/client/
COPY packages/email/package.json packages/email/

FROM base AS build
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm build

FROM base AS prod-deps
RUN pnpm install --frozen-lockfile --prod --filter @relayboss/api

FROM node:26.15.1-alpine3.25
ENV NODE_ENV=production \
    ADMIN_STATIC_DIR=/app/apps/api/public
# The base image bundles npm, npx, corepack and yarn; nothing uses them at run time (pnpm is build-time only), and
# their own dependencies (e.g. npm's bundled tar) only add CVEs to the scan.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /opt/yarn-* \
      /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg
# Newer than the base image has (CVE-2026-124747). Drop this once it ships 1.38.0-r12 or later.
RUN apk upgrade --no-cache busybox busybox-binsh ssl_client
WORKDIR /app
COPY --from=prod-deps /src/node_modules ./node_modules
COPY --from=prod-deps /src/apps/api/node_modules ./apps/api/node_modules
COPY --from=build /src/apps/api/package.json ./apps/api/package.json
COPY --from=build /src/apps/api/dist ./apps/api/dist
COPY --from=build /src/apps/api/drizzle ./apps/api/drizzle
COPY --from=build /src/apps/admin/dist ./apps/api/public
WORKDIR /app/apps/api
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s CMD wget -qO- http://127.0.0.1:8080/healthz || exit 1
# instrument.mjs sets up optional error tracking (SENTRY_DSN) before the app loads; a no-op without it.
CMD ["node", "--enable-source-maps", "--import", "./dist/instrument.mjs", "dist/index.mjs"]
