FROM node:22-alpine

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    DATA_DIR=/app/data

WORKDIR /app
COPY --chown=node:node server.js pdf.js report.js import.js package.json ./
COPY --chown=node:node public ./public
RUN mkdir -p /app/data /app/seed && chown -R node:node /app

USER node
EXPOSE 3000
VOLUME ["/app/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/api/stats >/dev/null || exit 1

CMD ["node", "server.js"]
