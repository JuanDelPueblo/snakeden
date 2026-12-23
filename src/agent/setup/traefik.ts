/** Afterwards the config repo decides. */
const version = "v3.7.23";

/**
 * The Compose file of Traefik, which brings HTTPS to every app. It gets one certificate for the domain and
 * all names below it, with the Cloudflare token in `CF_DNS_API_TOKEN` of its secrets. The agent fills the
 * folder with the routes.
 */
export function traefikFile(
  domain: string,
  /** Where it listens. Undefined means everywhere. */
  address?: string,
): string {
  const at = address ? `${address}:` : "";
  const resolver = "--certificatesresolvers.cloudflare.acme";
  const entry = "--entrypoints.websecure";
  const options = [
    "--global.checknewversion=false",
    "--global.sendanonymoususage=false",
    "--ping=true",
    "--providers.file.directory=/routes",
    "--providers.file.watch=true",
    "--entrypoints.web.address=:80",
    "--entrypoints.web.http.redirections.entrypoint.to=websecure",
    `${entry}.address=:443`,
    `${entry}.http.tls.certresolver=cloudflare`,
    `${entry}.http.tls.domains[0].main=${domain}`,
    `${entry}.http.tls.domains[0].sans=*.${domain}`,
    `${resolver}.storage=/certificates/acme.json`,
    `${resolver}.dnschallenge.provider=cloudflare`,
    `${resolver}.dnschallenge.resolvers=1.1.1.1:53,1.0.0.1:53`,
  ];
  return `# Traefik brings HTTPS to every app on this machine.
services:
  traefik:
    image: traefik:${version}
    restart: unless-stopped
    security_opt: ["no-new-privileges:true"]
    command:
${options.map((option) => `      - ${JSON.stringify(option)}\n`).join("")}    environment:
      TZ: \${TZ}
      CF_DNS_API_TOKEN: \${CF_DNS_API_TOKEN}
    healthcheck:
      test: ["CMD", "traefik", "healthcheck", "--ping"]
      interval: 10s
      start_period: 10s
      start_interval: 1s
    ports:
      - "${at}80:80"
      - "${at}443:443"
    volumes:
      - \${APP_DATA}:/certificates
      - /var/lib/snakeden/traefik:/routes:ro
    networks: [proxy]

networks:
  proxy:
    external: true
`;
}
