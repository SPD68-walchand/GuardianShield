# Small official Node image. "slim" leaves out tools we do not need.
FROM node:22-bookworm-slim

# Prisma needs OpenSSL to talk to PostgreSQL.
RUN apt-get update \
    && apt-get install -y --no-install-recommends openssl ca-certificates \
    && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production
WORKDIR /app
RUN chown node:node /app

# Do not run the app as root.
USER node

# Copy only the package files first. If the code changes but the packages do
# not, Docker reuses this layer and skips npm ci.
COPY --chown=node:node package*.json ./
RUN npm ci --omit=dev

COPY --chown=node:node prisma ./prisma
RUN npx prisma generate

COPY --chown=node:node . .

EXPOSE 5000

# Apply database migrations, then start the server. "exec" makes Node receive
# the stop signal directly, so graceful shutdown works.
CMD ["sh", "-c", "npx prisma migrate deploy && exec node server.js"]