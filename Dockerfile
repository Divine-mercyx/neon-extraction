# Neon Extraction: one image that runs the game server and serves the game page on the same port.
#   docker build -t neon-extraction .
#   docker run -p 2567:2567 neon-extraction        then open http://localhost:2567

FROM node:22-slim AS build
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY shared/package.json shared/
COPY client/package.json client/
COPY server/package.json server/
RUN pnpm install --frozen-lockfile
COPY shared shared
COPY client client
COPY server server
RUN pnpm build

FROM node:22-slim
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY shared/package.json shared/
COPY client/package.json client/
COPY server/package.json server/
# Only the server's runtime packages (it runs its TypeScript through tsx); no client build tools or test runners.
RUN pnpm install --frozen-lockfile --prod --filter @neon/server... && pnpm store prune
COPY shared shared
COPY server server
COPY --from=build /app/client/dist client/dist
ENV NODE_ENV=production PORT=2567
EXPOSE 2567
USER node
WORKDIR /app/server
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s CMD node -e "fetch('http://localhost:'+process.env.PORT+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "--import", "tsx", "src/index.ts"]
