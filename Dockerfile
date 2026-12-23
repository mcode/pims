# syntax=docker/dockerfile:1
FROM --platform=$BUILDPLATFORM node:24.24.0-alpine3.25 AS frontend-build
WORKDIR /build/frontend
COPY frontend/package.json frontend/package-lock.json ./
RUN --mount=type=cache,id=pims-frontend-npm,target=/root/.npm,sharing=locked \
    npm install --global npm@11.21.2 --prefer-offline --no-audit --no-fund \
    && npm ci --prefer-offline --no-audit --no-fund
COPY frontend/ ./
RUN npm run build -- --mode container

FROM node:24.24.0-alpine3.25 AS backend-build
WORKDIR /build/backend
COPY backend/package.json backend/package-lock.json ./
RUN --mount=type=cache,id=pims-backend-npm,target=/root/.npm,sharing=locked \
    npm install --global npm@11.21.2 --prefer-offline --no-audit --no-fund \
    && npm ci --prefer-offline --no-audit --no-fund
COPY backend/ ./
RUN --mount=type=cache,id=pims-backend-npm,target=/root/.npm,sharing=locked \
    npm run build && npm prune --omit=dev --prefer-offline --no-audit --no-fund

FROM node:24.24.0-alpine3.25 AS runtime-files
# The direct Node entry point needs neither a shell nor the npm CLI.
RUN apk add --no-network alpine-baselayout-data \
    && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx \
    && apk del --no-network alpine-baselayout busybox busybox-binsh ssl_client \
    && node -e 'const fs = require("node:fs"); fs.mkdirSync("/tmp", { recursive: true }); fs.chmodSync("/tmp", 0o1777);'

FROM scratch
COPY --from=runtime-files / /
WORKDIR /home/node/app/backend
COPY --from=backend-build --chown=node:node /build/backend/package.json /build/backend/env.json ./
COPY --from=backend-build --chown=node:node /build/backend/node_modules ./node_modules
COPY --from=backend-build --chown=node:node /build/backend/dist ./dist
COPY --from=frontend-build --chown=node:node /build/frontend/dist /home/node/app/frontend/dist
COPY --chown=node:node dockerHealthcheck.cjs ./

ENV NODE_ENV=production

EXPOSE 5050
EXPOSE 5051

USER node
HEALTHCHECK --interval=45s --start-period=45s --timeout=10m --retries=10 CMD ["node", "dockerHealthcheck.cjs"]
CMD ["node", "dist/production.js"]
