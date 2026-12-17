FROM node:24.24.0-alpine3.25 AS base

FROM base AS frontend-build
WORKDIR /build/frontend
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY frontend/index.html frontend/tsconfig.json ./
COPY frontend/public ./public
COPY frontend/src ./src
COPY docker/production/vite.config.mjs ./
RUN npm run build -- --config vite.config.mjs

FROM base AS backend-build
WORKDIR /build/backend
COPY backend/package.json backend/package-lock.json ./
RUN MONGOMS_DISABLE_POSTINSTALL=1 npm ci --no-audit --no-fund
COPY backend/tsconfig.json ./
COPY backend/src ./src
RUN npm run build && npm prune --omit=dev --no-audit --no-fund \
    && mkdir /runtime-root && mkdir -m 0700 /runtime-root/tmp

FROM base AS runtime-files
RUN apk add --no-network alpine-baselayout-data \
    && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx \
        /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-* /usr/local/bin/docker-entrypoint.sh \
    && rm -f /usr/bin/wget \
    && apk del --no-network alpine-baselayout busybox busybox-binsh ssl_client

FROM scratch
COPY --from=runtime-files / /
COPY --from=backend-build --chown=node:node /runtime-root/ /
WORKDIR /home/node/app
COPY --from=frontend-build /build/frontend/dist ./frontend/dist
COPY --from=backend-build /build/backend/dist ./backend/dist
COPY --from=backend-build /build/backend/node_modules ./backend/node_modules
COPY backend/env.json ./backend/env.json
COPY docker/production/*.cjs ./

ENV NODE_ENV=production
USER node
EXPOSE 5050 5051
HEALTHCHECK --interval=30s --start-period=30s --timeout=5s --retries=3 \
    CMD ["/usr/local/bin/node", "healthcheck.cjs"]
CMD ["/usr/local/bin/node", "server.cjs"]
