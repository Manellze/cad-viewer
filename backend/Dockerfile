# ==============================================================================
# AC CAD Backend — Multi-stage Production Dockerfile
# ==============================================================================
FROM node:20-alpine AS builder

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json ./
COPY src ./src
COPY db ./db

RUN npm run build

FROM node:20-alpine AS runner

WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# Mantém tsx apenas se quiser rodar scripts TS, mas migrations/seed/reset já compilam em dist/
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/db ./db

RUN mkdir -p /app/storage && chown -R node:node /app

USER node

EXPOSE 3001

CMD ["node", "dist/server.js"]
