# syntax=docker/dockerfile:1.7

FROM node:24-slim AS builder

RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 make g++ \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN corepack enable && corepack prepare pnpm@10.34.10 --activate \
    && pnpm install --frozen-lockfile --prod

COPY src/ ./src/
COPY docs/openapi.json ./docs/openapi.json
COPY scripts/kill-orphans.sh ./scripts/kill-orphans.sh
RUN find ./src -type f \( -name '*.test.js' -o -name '*.test.mjs' -o -name '*.test.cjs' -o -name '*.spec.js' \) -delete

FROM node:24-slim AS runtime

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates curl git tini \
    && rm -rf /var/lib/apt/lists/*

# Rename node:24-slim's built-in UID/GID 1000 user so host bind mounts (1000:1000) match cleanly
RUN usermod -l synapse -d /home/synapse -m node \
    && groupmod -n synapse node \
    && mkdir -p /app /data /workspaces \
    && chown -R synapse:synapse /app /data /workspaces

WORKDIR /app

COPY --from=builder --chown=synapse:synapse /app/node_modules ./node_modules
COPY --from=builder --chown=synapse:synapse /app/package.json ./package.json
COPY --from=builder --chown=synapse:synapse /app/src ./src
COPY --from=builder --chown=synapse:synapse /app/docs/openapi.json ./docs/openapi.json
COPY --from=builder --chown=synapse:synapse /app/scripts/kill-orphans.sh ./scripts/kill-orphans.sh

USER synapse

ENV NODE_ENV=production \
    SYNAPSE_SERVER_PORT=8080 \
    SYNAPSE_PROJECT_DIR=/data

EXPOSE 8080 8081

VOLUME ["/data", "/workspaces"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
    CMD curl -fsS http://localhost:${SYNAPSE_SERVER_PORT:-8080}/api/health || exit 1

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "src/orchestrator.js"]
