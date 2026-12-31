FROM node:26.14.0-bookworm-slim AS builder

WORKDIR /app
ENV npm_config_update_notifier=false
ENV npm_config_fetch_retries=5
ENV npm_config_fetch_retry_mintimeout=20000
ENV npm_config_fetch_retry_maxtimeout=120000

COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

COPY . .
RUN npm run build

FROM node:26.14.0-alpine3.23@sha256:b8c56f4bf34a261b6f580d6b0bc56cee3bd0271208a8457935d47d5778b411cc AS production-dependencies

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

FROM node:26.14.0-alpine3.23@sha256:b8c56f4bf34a261b6f580d6b0bc56cee3bd0271208a8457935d47d5778b411cc AS runtime

# Patch Alpine OS packages so the release Trivy gate passes.
RUN apk upgrade --no-cache \
    && apk add --no-cache "libexpat>=2.9.0-r0" \
    && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx

WORKDIR /app
ENV NODE_ENV=production

COPY --from=production-dependencies --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node package.json package-lock.json ./
COPY --from=builder --chown=node:node /app/dist ./dist
RUN mkdir /app/logs /app/module-identity && chown node:node /app/logs /app/module-identity
# The Rspamd workspace of a suite (scan-lab messages, training samples, DKIM keys).
# A new named volume mounted here takes this owner; without the folder Docker
# makes the volume root's, which the server cannot write.
RUN mkdir -p /mnt/rspamd/store && chown node:node /mnt/rspamd/store

USER node

EXPOSE 3001

HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3001/health/live').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"]

ARG ROBIN_ADMIN_RELEASE=dev
ENV ROBIN_ADMIN_RELEASE=$ROBIN_ADMIN_RELEASE
CMD ["node", "--import", "./dist/instrument.js", "dist/index.js"]
