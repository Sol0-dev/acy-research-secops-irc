# Production image for acy-research / secops.irc
# Builds the UI and runs the API plus the static web proxy.

FROM node:20-bookworm-slim AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci --include=optional
COPY . .
RUN npm run build

FROM node:20-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package*.json ./
RUN npm ci --omit=dev
COPY --from=build /app/dist ./dist
COPY server ./server
COPY .env.example ./.env.example
EXPOSE 5180 8787
CMD ["node", "server/serve.js"]
