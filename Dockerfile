FROM node:24-trixie-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM build AS production-deps
RUN npm prune --omit=dev --no-audit --no-fund

FROM node:24-trixie-slim AS media
RUN apt-get update \
    && apt-get install --no-install-recommends -y ffmpeg ca-certificates \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app

FROM media AS tests
COPY --from=build --chown=node:node /app ./
COPY --chown=node:node test ./test
USER node
CMD ["node", "--test"]

FROM media AS runtime
ENV NODE_ENV=production
COPY --from=build --chown=node:node /app/package.json ./
COPY --from=build --chown=node:node /app/dist ./dist
COPY --from=production-deps --chown=node:node /app/node_modules ./node_modules
RUN mkdir /app/data /app/metrics /app/control && chown node:node /app/data /app/metrics /app/control
USER node
CMD ["node", "dist/main.js"]
