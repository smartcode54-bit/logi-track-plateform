# syntax=docker/dockerfile:1
# Next.js standalone server for the compose `web` service (developer-spec.md §10.12, §15;
# Appendix E §E.9.4; issue TW2). Build context: the repository root, so the pnpm workspace
# (lockfile, shared-docs) resolves:
#   docker build -f logitrack-web/Dockerfile .
# The image holds only public NEXT_PUBLIC_* values, inlined at build time. Server-only values
# (GO_API_INTERNAL_URL, SESSION_COOKIE_*, WEB_PUBLIC_ORIGIN, JWT_*, ...) arrive at runtime from
# compose and are never build arguments (§16.5). logitrack-web/Dockerfile.dockerignore keeps
# every .env* file out of the context.
ARG NODE_IMAGE=node:26.15.0-alpine@sha256:86e5f875d14818ce8131f24a3e8936c20694140045b8f03b645e60534852424e

FROM ${NODE_IMAGE} AS deps
ENV PNPM_HOME=/pnpm \
    PATH=/pnpm:$PATH \
    HUSKY=0 \
    CI=1
WORKDIR /repo
# Every workspace member's manifest, so the frozen lockfile validates (Appendix E §E.9.4).
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY logitrack-web/package.json logitrack-web/
COPY logitrack-web/functions/package.json logitrack-web/functions/
COPY shared-docs/package.json shared-docs/
# Node 26 ships without Corepack. Install the exact workspace pnpm version.
RUN npm install --global --ignore-scripts --no-fund --no-audit "$(node -p 'require("./package.json").packageManager')"
RUN --mount=type=cache,id=logitrack-pnpm-store,target=/pnpm/store \
    pnpm install --frozen-lockfile --filter "logi-track..."

FROM deps AS build
# Public build-time values only (§16.1 web-public). TW7 (P6) removed the Firebase SDK, and with it the
# seven NEXT_PUBLIC_FIREBASE_* and three NEXT_PUBLIC_APP_CHECK_* build arguments.
ARG NEXT_PUBLIC_GOOGLE_OIDC_CLIENT_ID=""
# The GORATECH support address shown on /app/support (UI3C); empty: the page shows no contact.
ARG NEXT_PUBLIC_SUPPORT_EMAIL=""
# GMAPS: the Google Maps browser key (HTTP-referrer restricted; Maps JavaScript API + Places API (New) only)
# and the Map ID of its advanced markers. Empty key: every map shows "map unavailable"; empty Map ID: DEMO_MAP_ID.
ARG NEXT_PUBLIC_GOOGLE_MAPS_API_KEY=""
ARG NEXT_PUBLIC_GOOGLE_MAPS_MAP_ID=""
ENV NEXT_TELEMETRY_DISABLED=1
COPY shared-docs shared-docs
COPY logitrack-web logitrack-web
RUN pnpm --filter logi-track build \
 && pnpm --filter logi-track check:standalone

# The standalone server as plain files, for hosts that run it outside this image (the staging VM's pm2,
# logitrack-api/deploy/vm/deploy.sh): docker buildx build --target standalone --output type=local,dest=DIR.
# Same layout as /app of the runtime stage. The default target stays `runtime` (the last stage).
FROM scratch AS standalone
COPY --from=build /repo/logitrack-web/.next/standalone/ /
COPY --from=build /repo/logitrack-web/.next/static /logitrack-web/.next/static
COPY --from=build /repo/logitrack-web/public /logitrack-web/public

FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production \
    PORT=3000 \
    HOSTNAME=0.0.0.0 \
    NEXT_TELEMETRY_DISABLED=1
WORKDIR /app
# outputFileTracingRoot is the repository root, so the server sits at logitrack-web/server.js;
# static assets and public/ are not part of the trace and are copied next to it.
COPY --from=build --chown=node:node /repo/logitrack-web/.next/standalone ./
COPY --from=build --chown=node:node /repo/logitrack-web/.next/static ./logitrack-web/.next/static
COPY --from=build --chown=node:node /repo/logitrack-web/public ./logitrack-web/public
USER node
EXPOSE 3000
CMD ["node", "logitrack-web/server.js"]
