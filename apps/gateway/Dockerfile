# MCP + data gateway. Build from the repo root: docker build -f apps/gateway/Dockerfile .
# No build step: Node runs the TypeScript source directly (type stripping).
FROM node:26.13.0-bookworm-slim@sha256:add5c17c14752c54d2f3d519ec46a3815684d41c33f198bcb09fb998f7dcbf68 AS deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/gateway/package.json apps/gateway/
COPY apps/web/package.json apps/web/
COPY packages/access/package.json packages/access/
COPY packages/db/package.json packages/db/
COPY packages/adapters/core/package.json packages/adapters/core/
COPY packages/adapters/local/package.json packages/adapters/local/
COPY packages/adapters/gcp/package.json packages/adapters/gcp/
RUN npm ci --omit=dev --workspace=@kuriko/gateway --include-workspace-root=false --ignore-scripts --no-audit --no-fund

FROM node:26.13.0-bookworm-slim@sha256:add5c17c14752c54d2f3d519ec46a3815684d41c33f198bcb09fb998f7dcbf68
ENV NODE_ENV=production
WORKDIR /app
# Production dependencies (workspace packages are symlinks into packages/), then the source.
COPY --from=deps /app ./
COPY packages ./packages
COPY apps/gateway ./apps/gateway
COPY LICENSE NOTICE ./
USER node
EXPOSE 3939
WORKDIR /app/apps/gateway
CMD ["node", "src/main.ts"]
