# SponZilla Market Intelligence API runs as a long-lived Fastify + PostgreSQL
# process, suitable for Render, Railway, Fly, or ECS.
#
# Build: docker build -t sponzilla-market-intelligence .
# Run:   docker run --env-file .env -p 3001:3001 sponzilla-market-intelligence

FROM node:20-slim AS build

WORKDIR /app

COPY package.json package-lock.json* ./
COPY packages/contracts/package.json ./packages/contracts/
COPY packages/shared/package.json ./packages/shared/
COPY apps/api/package.json ./apps/api/
COPY apps/web/package.json ./apps/web/

RUN npm ci

COPY tsconfig.json ./
COPY packages ./packages
COPY apps/api ./apps/api

RUN npm run build --workspace=packages/contracts \
  && npm run build --workspace=packages/shared \
  && npm run build --workspace=apps/api

FROM node:20-slim AS runtime

ENV NODE_ENV=production
WORKDIR /app

COPY package.json package-lock.json* ./
COPY packages/contracts/package.json ./packages/contracts/
COPY packages/shared/package.json ./packages/shared/
COPY apps/api/package.json ./apps/api/
COPY apps/web/package.json ./apps/web/

RUN npm ci --omit=dev --ignore-scripts

COPY --from=build /app/packages/contracts/dist ./packages/contracts/dist
COPY --from=build /app/packages/shared/dist ./packages/shared/dist
COPY --from=build /app/apps/api/dist ./apps/api/dist

EXPOSE 3001

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3001)+'/api/v1/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "apps/api/dist/index.js"]
