# AFTERBURNER match server (the game itself is a static site; see DEPLOY.md).
#   docker build -t afterburner-server .
#   docker run -p 2567:2567 -e ALLOWED_ORIGINS=https://your-game-site -v afterburner-data:/data afterburner-server

FROM node:24-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY tsconfig.json ./
COPY shared ./shared
COPY server ./server
RUN npm run server:build

FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production HOST=0.0.0.0 PORT=2567 DATA_FILE=/data/accounts.json
# accounts must survive restarts: refuse to start without DATABASE_URL (unset this to use DATA_FILE with a volume)
ENV REQUIRE_DATABASE=1
# only this game site may use the server; a value set on the host (e.g. Render) overrides it
ENV ALLOWED_ORIGINS=https://ratnersy68-glitch.github.io
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY --from=build /app/dist-server ./dist-server
RUN mkdir -p /data && chown node:node /data
USER node
EXPOSE 2567
CMD ["node", "dist-server/server.js"]
