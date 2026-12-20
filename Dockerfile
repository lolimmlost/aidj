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
# SDK; SENTRY_AUTH_TOKEN (a build secret, with SENTRY_ORG / SENTRY_PROJECT) uploads source maps and deletes them
# from the output. These live in this build stage only, not in the final image.
ARG VITE_SENTRY_DSN
ARG SENTRY_ORG
ARG SENTRY_PROJECT
# SENTRY_AUTH_TOKEN comes in as a BuildKit secret, never an ARG or ENV: it
# exists only while this RUN runs and is in no layer and no build history.
#   docker build --secret id=SENTRY_AUTH_TOKEN,env=SENTRY_AUTH_TOKEN .
# On Coolify, turn on "Use Docker Build Secrets" for the build variables.
RUN --mount=type=secret,id=SENTRY_AUTH_TOKEN,env=SENTRY_AUTH_TOKEN \
    npm run build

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
