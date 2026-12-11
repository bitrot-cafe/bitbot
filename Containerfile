FROM docker.io/library/node:22-alpine AS base
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
# git: the bot clones and updates plugin repos itself (dev too: plugins/repos is bot-managed everywhere).
RUN corepack enable && apk add --no-cache git
WORKDIR /app

# Dev: source is bind-mounted by compose.yaml, so nothing is copied here.
FROM base AS dev
# BITBOT_WATCH=1: !root restart touches a file for the watcher instead of exiting (see src/lifecycle.ts).
ENV BITBOT_WATCH=1
CMD ["sh", "-c", "pnpm install && exec node_modules/.bin/tsx watch src/index.ts"]

# Production dependencies only (includes tsx: the core and plugins run as TypeScript).
FROM base AS deps
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile --prod

FROM docker.io/library/node:22-alpine AS prod
# git: the bot clones and updates plugin repos itself (!root plugins add/update). npm ships with node.
RUN apk add --no-cache git
ENV NODE_ENV=production
# Set by CI (image.yml); shown in logs, and in the status while debug mode is on.
ARG BITBOT_VERSION=unknown
ARG BITBOT_COMMIT=unknown
ENV BITBOT_VERSION=$BITBOT_VERSION BITBOT_COMMIT=$BITBOT_COMMIT
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json tsconfig.json ./
COPY src ./src
COPY builtin ./builtin
# Only the built-in plugins (builtin/) are baked in. The rest live in /app/plugins/local (yours) and
# /app/plugins/repos (clones the bot manages); mount both writable (see deploy/README.md).
# data/: the SQLite database (default BITBOT_DATABASE_URL=sqlite:data/bitbot.db); mount it to keep it.
RUN mkdir -p plugins/local plugins/repos public data config && chown -R node:node plugins public data config && chmod 700 config
USER node
CMD ["node", "--import", "tsx", "src/index.ts"]
