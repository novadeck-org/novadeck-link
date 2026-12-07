# SPDX-License-Identifier: AGPL-3.0-or-later
# Build from the repo root: docker build -f node/Dockerfile .
FROM node:26-slim
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY relay ./relay
COPY loader ./loader
COPY node ./node
RUN pnpm install --frozen-lockfile --prod --filter @novadeck-link/relay-node...
ENV HOST=0.0.0.0 PORT=8787 STATE_DIR=/data
VOLUME /data
EXPOSE 8787
USER node
CMD ["node", "node/src/main.ts"]
