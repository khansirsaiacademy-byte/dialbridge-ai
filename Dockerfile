FROM node:22-alpine

WORKDIR /app

# Zero npm dependencies — server uses only Node built-ins (node:http, node:sqlite).
COPY package.json ./
COPY src ./src
COPY public ./public

RUN mkdir -p data && chown -R node:node /app

EXPOSE 3000
USER node
VOLUME ["/app/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD wget -qO- http://127.0.0.1:3000/health || exit 1

CMD ["node", "src/server.js"]
