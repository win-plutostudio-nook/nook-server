FROM node:24-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY nook.mjs store.mjs business.mjs auth.mjs http.mjs ./
ENV NOOK_HOME=/data NOOK_KEYS=/keys NOOK_WEB=/web
USER node
ENTRYPOINT ["node","nook.mjs"]
CMD ["serve"]
