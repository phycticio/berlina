# Berlina app: Fastify API (TypeScript run directly by Node 24) + React web app built by Vite.
FROM node:24.22.3-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json vite.config.ts ./
COPY server ./server
COPY web ./web
# The web app is built before the tests: the server tests serve its pages.
RUN npm run typecheck && npm run build:web && npm test

FROM node:24.22.3-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY server ./server
COPY --from=build /app/dist/web ./dist/web
# Photo previews (server/previews.ts): exiftool pulls the JPEG out of Sony ARW and Fuji RAF files and reads the
# camera details; LibRaw's dcraw_emu develops RAWs whose own JPEG is too small. sharp brings its own libvips.
RUN apk add --no-cache exiftool libraw-tools
# Named volumes copy this ownership on first use, so the non-root user can write to them.
RUN mkdir -p /data /authelia-users && chown node:node /data /authelia-users
USER node
EXPOSE 8400
CMD ["node", "--disable-warning=ExperimentalWarning", "server/server.ts"]
