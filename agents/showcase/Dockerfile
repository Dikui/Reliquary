FROM node:26.12.1-bookworm-slim@sha256:88e480776c6149ff1d098cd304f44bf18057fb5d284a3329b78162d29821e28c AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY showcase/package.json ./showcase/
RUN npm ci --workspace showcase --no-audit --no-fund
COPY chat/package.json chat/tsconfig.json chat/config.ts chat/output.ts chat/pi.ts chat/tools.ts ./chat/
COPY showcase/*.ts showcase/tsconfig*.json ./showcase/
RUN ln -s ../showcase/node_modules chat/node_modules \
    && npm run build --workspace showcase \
    && npm prune --workspace showcase --omit=dev --no-audit --no-fund

FROM node:26.12.1-bookworm-slim@sha256:88e480776c6149ff1d098cd304f44bf18057fb5d284a3329b78162d29821e28c
ARG COMMIT_ID_ARG
LABEL org.opencontainers.image.revision=$COMMIT_ID_ARG
ENV NODE_ENV=production AGENT_DATA_DIR=/data
WORKDIR /app/showcase
COPY --from=build --chown=node:node /app/showcase/package.json ./
COPY --from=build --chown=node:node /app/node_modules /app/node_modules
COPY --from=build --chown=node:node /app/showcase/node_modules ./node_modules
COPY --from=build --chown=node:node /app/showcase/dist ./dist
RUN mkdir /data && chown node:node /data
USER node
CMD ["node", "--use-env-proxy", "dist/showcase/main.js"]
