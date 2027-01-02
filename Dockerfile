FROM node:24-bookworm-slim AS server
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY nook.mjs store.mjs business.mjs ai.mjs agenda.mjs auth.mjs http.mjs ./
ENV NOOK_HOME=/data NOOK_KEYS=/keys NOOK_WEB=/web
USER node
ENTRYPOINT ["node","nook.mjs"]
CMD ["serve"]

# install.sh prepares a minimal build context with the pinned public Web source.
FROM node:24-bookworm-slim AS web
WORKDIR /web
COPY web/package*.json ./
RUN npm ci --ignore-scripts --no-fund --no-audit
COPY web/ .
RUN npm run build

FROM server AS bundled
COPY --from=web /web/dist/ /web/

# Manual Compose deployments continue to mount their own Web build.
FROM server AS standalone
