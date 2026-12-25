# syntax=docker/dockerfile:1
# --- Build stage ---
FROM node:26-slim AS build

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY . .
# Coolify passes the deployed commit as a build arg; vite.config.ts bakes it
# into the version label in Settings and the sidebar (#433).
ARG SOURCE_COMMIT
# Sentry (#607), all optional build variables in Coolify: VITE_SENTRY_DSN turns on the browser
# SDK; SENTRY_AUTH_TOKEN (with SENTRY_ORG / SENTRY_PROJECT) uploads source maps and deletes them
# from the output.
ARG VITE_SENTRY_DSN
ARG SENTRY_ORG
ARG SENTRY_PROJECT
# The token is no ARG, and no RUN mounts it. On Coolify, turn on "Use Docker Build Secrets"
# before you add it: every RUN then gets all build variables as BuildKit secrets, which end up in
# no layer and no history. With that switch off, Coolify writes an ARG for each of them into this
# file, the token's too. A secret mount on this RUN would make Coolify skip it, and
# VITE_SENTRY_DSN and the others would be empty.
RUN npm run build

# --- Production stage ---
FROM node:26-slim AS production

WORKDIR /app

# Install only production deps + tsx for running server.ts
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm install tsx

# Copy build output
COPY --from=build /app/dist ./dist

# Copy server entry and source files needed at runtime
COPY server.ts instrument.server.mjs ./
COPY src ./src
COPY ms-shim.mjs ./
COPY public ./public
COPY tsconfig.json ./

# Copy drizzle config + migrations for db:push/migrate if needed
COPY drizzle.config.ts ./
COPY drizzle ./drizzle

EXPOSE 3003

ENV PORT=3003
ENV HOST=0.0.0.0
ENV NODE_ENV=production

# instrument.server.mjs starts Sentry before the app when SENTRY_DSN is set (#607)
CMD ["npx", "tsx", "--import", "./instrument.server.mjs", "server.ts"]
