# MCP + data gateway. Build from the repo root: docker build -f apps/gateway/Dockerfile .
# No build step: Node runs the TypeScript source directly (type stripping).
FROM node:26.15.1-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214 AS deps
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
RUN npm ci --omit=dev --workspace=@kuriko/gateway --include-workspace-root=false --ignore-scripts --no-audit --no-fund

# The UI kit tools import from ./_kuriko/ui/ (packages/ui-kit), built here so the image serves it.
FROM node:26.15.1-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214 AS ui-kit
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/ui-kit/package.json packages/ui-kit/
RUN npm ci --workspace=@kuriko/ui-kit --include-workspace-root=false --ignore-scripts --no-audit --no-fund
COPY packages/ui-kit packages/ui-kit
COPY apps/gateway/src/ui.css apps/gateway/src/ui.css
RUN npm run build -w @kuriko/ui-kit

FROM node:26.15.1-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214
ENV NODE_ENV=production
WORKDIR /app
# Production dependencies (workspace packages are symlinks into packages/), then the source.
COPY --from=deps /app ./
COPY packages ./packages
COPY apps/gateway ./apps/gateway
COPY --from=ui-kit /app/packages/ui-kit/dist ./packages/ui-kit/dist
COPY LICENSE NOTICE ./
USER node
EXPOSE 3939
WORKDIR /app/apps/gateway
CMD ["node", "src/main.ts"]
