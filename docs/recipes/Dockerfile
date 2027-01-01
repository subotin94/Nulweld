# Minimal Node.js 24 LTS Production Container for Nulweld
#
# Build from repository/workspace root:
#   docker build -f docs/recipes/Dockerfile -t my-nulweld-app:latest .
#
# Note: Core `@nulweld/*` packages have zero external dependencies, so the builder
# stage needs no `npm install`. If your consumer application installs external npm
# SDKs (e.g. `stripe`, `ioredis`, `@aws-sdk/client-s3`), uncomment the `npm ci`
# lines below to install and copy production `node_modules/`.

# ---------------------------------------------------------------------------
# Stage 1: Ahead-of-Time Production Build (TSX, SCSS, Server Decorators)
# ---------------------------------------------------------------------------
FROM node:24-alpine AS builder
WORKDIR /app

# Optional (consumer apps with external npm SDKs):
# COPY package.json package-lock.json ./
# RUN npm ci

COPY . .

# Compile hashed frontend assets (`dist/apps/<app>/client/`) and AOT server JS (`dist/apps/<app>/server/`)
ARG APP_PROJECT=erp-api
RUN node packages/cli/nulweld.mjs build "${APP_PROJECT}"

# Optional (consumer apps with external npm SDKs):
# RUN npm prune --omit=dev

# ---------------------------------------------------------------------------
# Stage 2: Minimal Non-Root Runtime Image
# ---------------------------------------------------------------------------
FROM node:24-alpine AS runtime
WORKDIR /app

ENV NODE_ENV=production \
    PORT=8080 \
    HOST=0.0.0.0

ARG APP_PROJECT=erp-api
ENV NULWELD_ENTRY="dist/apps/${APP_PROJECT}/server/main.js"

# Copy compiled output (`dist/` includes AOT server JS, client assets & compiled DB config/migrations)
# and zero-dep framework runtime packages
COPY --from=builder --chown=node:node /app/package.json ./package.json
COPY --from=builder --chown=node:node /app/dist ./dist
COPY --from=builder --chown=node:node /app/packages ./packages
# Optional (if you keep SQL/TS migrations outside `dist/`):
# COPY --from=builder --chown=node:node /app/migrations ./migrations
# Optional (consumer apps with external npm SDKs):
# COPY --from=builder --chown=node:node /app/node_modules ./node_modules

USER node
EXPOSE 8080

# Built-in readiness check (verifies app + DB pool via HealthModule)
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 8080) + '/health/ready').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

# Exec form ensures Node receives SIGTERM directly for graceful shutdown & drain
CMD ["sh", "-c", "exec node \"${NULWELD_ENTRY}\""]
