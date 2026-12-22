# Berlina's Caddy: the official image plus the modules Berlina uses, pinned.
#   caddy-dns/cloudflare        certificates through a DNS record (proxy.dns: cloudflare in berlina.yaml): whole domains
#                               (*.example.com), and certificates before ports 80 and 443 point at this machine
#   caddyserver/replace-response  Berlina's look on Authelia's sign-in pages (a stylesheet before </head>)
# scripts/config.mjs names it berlina-caddy:<caddy version>-<build> and Compose builds it from here when no release
# pins one by digest (.github/workflows/images.yml). Change the tag in config.mjs when this file changes.
FROM caddy:2.11.1-builder-alpine AS build
RUN xcaddy build v2.11.1 \
    --with github.com/caddy-dns/cloudflare@v0.2.4 \
    --with github.com/caddyserver/replace-response@v0.0.0-20250618171559-80962887e4c6

FROM caddy:2.11.1-alpine
COPY --from=build /usr/bin/caddy /usr/bin/caddy
RUN caddy list-modules | grep -qx dns.providers.cloudflare && caddy list-modules | grep -qx http.handlers.replace_response
