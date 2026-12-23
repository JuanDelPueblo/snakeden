/** Afterwards, Renovate proposes newer ones. */
const image =
  "traefik:v3.8.3@sha256:1b619d8d1a5b81c0669c88bb131d09e8fbf578f5105e6d4bc516121ef7db0a09";

/** Traefik's folder in the config repo, without its secret `CF_DNS_API_TOKEN`. */
export const traefikFiles = (domain: string): Record<string, string> => ({
  "compose.yaml": `# Traefik: every web address of this machine, and the certificate for them.
#
# It reads one small file for each app, which SnakeDen copies from the folder of the app. So it needs no
# access to Docker. traefik.yaml in this folder has what all apps share.
services:
  traefik:
    image: ${image}
    restart: unless-stopped
    security_opt: ["no-new-privileges=true"]
    command:
      - --global.checknewversion=false
      - --global.sendanonymoususage=false
      - --ping=true
      - --providers.file.directory=/etc/traefik/apps
      - --providers.file.watch=true
      - --entrypoints.web.address=:80
      - --entrypoints.web.http.redirections.entrypoint.to=websecure
      - --entrypoints.websecure.address=:443
      # Without entryPoints of its own, an address is here and has a certificate.
      - --entrypoints.websecure.asdefault=true
      - --entrypoints.websecure.http.tls=true
      - --certificatesresolvers.letsencrypt.acme.storage=/letsencrypt/acme.json
      - --certificatesresolvers.letsencrypt.acme.dnschallenge.provider=cloudflare
      - --certificatesresolvers.letsencrypt.acme.dnschallenge.resolvers=1.1.1.1:53,1.0.0.1:53
    environment:
      TZ: \${TZ}
      CF_DNS_API_TOKEN: \${CF_DNS_API_TOKEN}
    ports:
      - "80:80"
      - "443:443"
    volumes:
      - /var/lib/snakeden/traefik:/etc/traefik/apps:ro
      - \${APP_DATA}:/letsencrypt
    networks:
      proxy:
        # For apps that trust only their proxy.
        ipv4_address: 172.30.255.2
      # Only Traefik and SnakeDen are in here. SnakeDen trusts only this address.
      den:
        ipv4_address: 172.30.254.2
    healthcheck:
      test: ["CMD", "traefik", "healthcheck", "--ping"]
      interval: 30s
      timeout: 5s
      start_period: 30s
      start_interval: 1s
    labels:
      homepage.group: System
      homepage.name: Traefik
      homepage.icon: traefik.png
      homepage.description: Web addresses and certificates

networks:
  proxy:
    external: true
  den:
    external: true
`,
  "app.toml": `# Closed: only devices in your Tailscale network reach your apps. To let in everybody who can reach this
# machine, write ports = ["80/tcp", "443/tcp"]. Apps with the middleware tailnet-only stay private then.
ports = []
`,
  "traefik.yaml": `# What the apps on this machine share. An app uses a middleware by its name.
http:
  middlewares:
    # Lets in only devices in your Tailscale network.
    tailnet-only:
      ipAllowList:
        sourceRange:
          - 100.64.0.0/10
          - fd7a:115c:a1e0::/48

tls:
  # One certificate for all addresses, from Let's Encrypt through Cloudflare. The one with the star covers
  # one level, so a deeper name such as a.b.${domain} needs a line of its own.
  stores:
    default:
      defaultGeneratedCert:
        resolver: letsencrypt
        domain:
          main: ${domain}
          sans:
            - "*.${domain}"
`,
});
