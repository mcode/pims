FROM node:24.24.0-alpine3.25 AS base

FROM base AS build

WORKDIR /home/node/app
COPY --chown=node:node . .

WORKDIR /home/node/app/backend
RUN npm install --global npm@11.21.2 \
    && npm install
RUN npm run build && npm prune --omit=dev

WORKDIR /home/node/app/frontend
RUN npm install
RUN npm run build && npm prune --omit=dev

# Keep the upstream OS and Node runtime while excluding the npm CLI and its dependencies.
FROM base AS runtime-files
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx

# Copy only the resulting filesystem so the published layers never contain npm.
FROM scratch
COPY --from=runtime-files / /

WORKDIR /home/node/app
COPY --from=build --chown=node:node /home/node/app/ ./

EXPOSE 5050
EXPOSE 5051

HEALTHCHECK --interval=45s --start-period=45s --timeout=10m --retries=10 CMD (wget --no-verbose --tries=1 --spider http://localhost:${BACKEND_PORT:-5051}/doctorOrders/api/getRx/pending && wget --no-verbose --tries=1 --spider http://localhost:${PORT:-5050}) || exit 1

ENTRYPOINT ["docker-entrypoint.sh"]
CMD ["./dockerRunnerProd.sh"]
