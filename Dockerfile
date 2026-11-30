# Compile TypeScript and generate Prisma Client in a dedicated build stage.
FROM node:22-bookworm-slim AS build
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates && rm -rf /var/lib/apt/lists/*
COPY package*.json ./
# Prefer reproducible installs when a lockfile is present.
RUN if [ -f package-lock.json ]; then npm ci; else npm install --no-audit --no-fund; fi
COPY prisma ./prisma
COPY tsconfig.json ./
COPY compose.yaml Dockerfile ./
COPY src ./src
COPY test/architecture.test.cjs ./test/architecture.test.cjs
RUN npm run test:architecture && npm run build

# Ship compiled code, runtime dependencies, migrations, UI and test scripts.
FROM node:22-bookworm-slim AS runtime
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --chown=node:node package.json ./
COPY --chown=node:node prisma ./prisma
COPY --chown=node:node public ./public
COPY --chown=node:node test ./test
# Drop root privileges before starting either the API or worker.
USER node
EXPOSE 3000
CMD ["node","dist/main.js"]
