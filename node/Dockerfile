# SPDX-License-Identifier: AGPL-3.0-or-later
# The Node relay (PROTOCOL.md §1.17, setup C). Build from the repo root:
#   docker build -f node/Dockerfile -t novadeck-link .
#   docker run -e MODE=owner -e ADMIT_SECRET=… -v novadeck-link:/data -p 127.0.0.1:8787:8787 novadeck-link

# The loader's dist/serve.js, which the relay serves, is built from the loader and the channel
# library's guest role, with their dev dependencies; only its output goes on.
# Node 26 images have no corepack: pnpm comes from npm, at the version package.json pins.

FROM node:26-slim AS build
WORKDIR /app
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
RUN npm install -g "pnpm@$(node -p 'require("./package.json").packageManager.split("@")[1]')"
COPY client ./client
COPY loader ./loader
RUN pnpm install --frozen-lockfile --filter @novadeck-link/loader... \
 && pnpm --filter @novadeck-link/loader... build

FROM node:26-slim
WORKDIR /app
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
RUN npm install -g "pnpm@$(node -p 'require("./package.json").packageManager.split("@")[1]')"
COPY relay ./relay
COPY node ./node
COPY --from=build /app/loader/package.json ./loader/package.json
COPY --from=build /app/loader/dist ./loader/dist
RUN pnpm install --frozen-lockfile --prod --filter @novadeck-link/relay-node... \
 && mkdir /data && chown node:node /data
ENV HOST=0.0.0.0 PORT=8787 STATE_DIR=/data
VOLUME /data
EXPOSE 8787
USER node
CMD ["node", "node/src/main.ts"]
