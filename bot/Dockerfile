FROM node:24-trixie-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY scripts ./scripts
RUN npm ci --no-audit --no-fund
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev --ignore-scripts --no-audit --no-fund

FROM node:24-trixie-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates openssh-client git \
	&& rm -rf /var/lib/apt/lists/*
COPY --from=1password/op:2 /usr/local/bin/op /usr/local/bin/op
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/vendor ./vendor
COPY package.json ./
# Named volumes take their ownership from these directories the first time they are used.
RUN install -d -o node -g node -m 700 /data && install -d -o node -g node /keys /workspace
USER node
ENTRYPOINT ["node", "/app/dist/cli/main.js"]
CMD ["run"]
