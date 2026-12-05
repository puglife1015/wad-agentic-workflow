# 山海人间 (Mountains and Seas) server + web app. Data lives in /data (mount a volume there).
FROM node:22-alpine
WORKDIR /app
COPY package.json index.html manifest.webmanifest ./
COPY img ./img
COPY scripts ./scripts
COPY server ./server
RUN node scripts/build-web.js
ENV PORT=8787 DB_PATH=/data/animal-network.db NODE_NO_WARNINGS=1
VOLUME /data
EXPOSE 8787
CMD ["node", "server/server.js"]
