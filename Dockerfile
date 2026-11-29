FROM node:26-alpine

RUN apk add --no-cache dumb-init

WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY kz_replay.proto ./
COPY src ./src

RUN mkdir /data && chown node:node /data
USER node

ENV DATA_DIR=/data HOST=0.0.0.0 PORT=3100
VOLUME /data
EXPOSE 3100

# Covers the startup reindex.
HEALTHCHECK --interval=30s --timeout=3s --start-period=5m --retries=3 \
  CMD node -e "require('http').get('http://127.0.0.1:$PORT/health', (r) => process.exit(r.statusCode === 200 ? 0 : 1)).on('error', () => process.exit(1))"

ENTRYPOINT ["dumb-init", "--"]
CMD ["node", "src/server.js"]
