FROM node:24.14.0-bookworm-slim AS development
WORKDIR /app
RUN chown node:node /app
USER node
COPY --chown=node:node package.json package-lock.json ./
RUN npm ci
COPY --chown=node:node . .
CMD ["npm", "run", "dev"]

FROM development AS build
ARG VITE_WORKSPACE_TIMEZONE=Europe/Berlin
RUN npm run build

# Keep the stock Caddy modules and compile them with the Go HTTP security fix.
FROM golang:1.27.4-alpine AS caddy-binary
RUN CGO_ENABLED=0 GOTOOLCHAIN=local GOBIN=/out go install github.com/caddyserver/caddy/v2/cmd/caddy@v2.11.9

FROM alpine:3.24.3 AS runtime
ENV XDG_DATA_HOME=/tmp
RUN addgroup -S -g 10001 app && adduser -S -D -u 10001 -G app app
COPY --from=caddy-binary /out/caddy /usr/local/bin/caddy
COPY --from=build /app/dist /srv
COPY Caddyfile /etc/caddy/Caddyfile
USER app
CMD ["/usr/local/bin/caddy", "run", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile"]
