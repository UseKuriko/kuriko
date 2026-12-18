# Control-plane web app. Build from the repo root: docker build -f apps/web/Dockerfile .
# Targets: the default (last) stage serves the app; `migrate` applies the database schema and exits.
FROM node:26.15.0-bookworm-slim@sha256:4a5807762790d6e489c993634938788d597859e636be4c5219f4f3690119ba2f AS deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/gateway/package.json apps/gateway/
COPY apps/web/package.json apps/web/
COPY packages/access/package.json packages/access/
COPY packages/db/package.json packages/db/
COPY packages/adapters/core/package.json packages/adapters/core/
COPY packages/adapters/local/package.json packages/adapters/local/
COPY packages/adapters/gcp/package.json packages/adapters/gcp/
COPY packages/adapters/azure/package.json packages/adapters/azure/
COPY packages/adapters/aws/package.json packages/adapters/aws/
RUN npm ci --workspace=@kuriko/web --include-workspace-root=false --ignore-scripts --no-audit --no-fund

FROM deps AS source
COPY tsconfig.json ./
COPY packages ./packages
COPY apps/web ./apps/web
COPY LICENSE NOTICE ./

# Kuriko's migrations + Better Auth's tables. Run once before a new version starts serving.
FROM source AS migrate
ENV NODE_ENV=production
USER node
WORKDIR /app/apps/web
CMD ["node", "scripts/migrate.ts"]

FROM source AS build
ENV NEXT_TELEMETRY_DISABLED=1
WORKDIR /app/apps/web
# No install-specific values here: everything is read from env at runtime.
RUN npx next build

FROM node:26.15.0-bookworm-slim@sha256:4a5807762790d6e489c993634938788d597859e636be4c5219f4f3690119ba2f
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PORT=3000 HOSTNAME=0.0.0.0
WORKDIR /app
COPY --from=build --chown=node:node /app/apps/web/.next/standalone ./
COPY --from=build --chown=node:node /app/apps/web/.next/static ./apps/web/.next/static
COPY LICENSE NOTICE ./
USER node
EXPOSE 3000
CMD ["node", "apps/web/server.js"]
