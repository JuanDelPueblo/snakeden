import type {
  JoinAnswers,
  KomodoPlace,
  NewAnswers,
  Proxy,
  Setup,
} from "./types.ts";

/** What a new installation starts with. Afterwards the config repo decides. */
export const versions = {
  traefik: "v3.7.23",
  komodo: "2.4.0",
  mongo: "8.0.40",
};

/** The network in which Traefik finds the apps. */
export const appNetwork = "proxy";
/**
 * The den and Komodo are in a network of their own with Traefik. An app that could reach the den
 * directly could make up the address of its visitors, and guess the password without waiting.
 */
export const ownProxy: Proxy = {
  entrypoint: "websecure",
  network: "snakeden",
};
export const ownKomodo = (container: string): KomodoPlace => ({
  core: container,
  url: "http://komodo-core:9120",
  network: ownProxy.network,
});

/** The files for secrets, below `folder`. An app mounts its own file from `apps`. */
export const secretFiles = {
  traefik: "secrets/traefik.env",
  komodo: "secrets/komodo.env",
  database: "secrets/komodo-database.env",
  /** The key that setup itself uses. No container gets it. */
  komodoAdmin: "secrets/komodo-admin.env",
  /** The onboarding key of a machine that joins. */
  periphery: "secrets/periphery.env",
  repo: "secrets/repo.env",
  den: "secrets/apps/snakeden.env",
};

/** `address` is where Traefik listens. Undefined means everywhere. */
export function traefikFile(
  { answers, folder, timezone }: Setup<NewAnswers>,
  address?: string,
): string {
  const { acmeServer, acmeCa, cloudflareApi, resolvers } = answers.certificates;
  const at = address ? `${address}:` : "";
  const lines = (values: (string | undefined | false)[], indent: number) =>
    values
      .filter(Boolean)
      .map((value) => `${" ".repeat(indent)}- ${value}\n`)
      .join("");
  return `# Traefik brings HTTPS to every app on this machine.
name: traefik
services:
  traefik:
    image: traefik:${versions.traefik}
    restart: unless-stopped
    security_opt: ["no-new-privileges:true"]
    command:
${lines(
  [
    "--global.checknewversion=false",
    "--global.sendanonymoususage=false",
    "--ping=true",
    "--providers.docker=true",
    "--providers.docker.exposedbydefault=false",
    `--providers.docker.network=${appNetwork}`,
    "--entrypoints.web.address=:80",
    "--entrypoints.web.http.redirections.entrypoint.to=websecure",
    "--entrypoints.websecure.address=:443",
    "--entrypoints.websecure.http.tls.certresolver=cloudflare",
    `--entrypoints.websecure.http.tls.domains[0].main=${answers.domain}`,
    `--entrypoints.websecure.http.tls.domains[0].sans=*.${answers.domain}`,
    "--certificatesresolvers.cloudflare.acme.storage=/certificates/acme.json",
    "--certificatesresolvers.cloudflare.acme.dnschallenge.provider=cloudflare",
    `--certificatesresolvers.cloudflare.acme.dnschallenge.resolvers=${resolvers ?? "1.1.1.1:53,1.0.0.1:53"}`,
    // Traefik would also ask the domain's own name servers on port 53, which are out of reach when
    // someone names others.
    resolvers &&
      "--certificatesresolvers.cloudflare.acme.dnschallenge.propagation.disableanschecks=true",
    resolvers &&
      "--certificatesresolvers.cloudflare.acme.dnschallenge.propagation.requireallrns=true",
    acmeServer &&
      `--certificatesresolvers.cloudflare.acme.caserver=${acmeServer}`,
    acmeCa &&
      "--certificatesresolvers.cloudflare.acme.cacertificates=/acme-ca.pem",
  ].map((line) => line && JSON.stringify(line)),
  6,
)}    # Holds the Cloudflare token.
    env_file:
      - path: ${folder}/${secretFiles.traefik}
        format: raw
    environment:
      TZ: ${timezone}
${cloudflareApi ? `      CLOUDFLARE_BASE_URL: ${cloudflareApi}\n` : ""}    healthcheck:
      test: ["CMD", "traefik", "healthcheck", "--ping"]
      interval: 10s
      start_period: 10s
      start_interval: 1s
    ports:
${lines([`"${at}80:80"`, `"${at}443:443"`], 6)}    volumes:
      - /var/run/docker.sock:/var/run/docker.sock:ro
      - certificates:/certificates
${acmeCa ? `      - ${acmeCa}:/acme-ca.pem:ro\n` : ""}    networks: [apps, snakeden]
    labels:
      # Komodo leaves it running when somebody stops all containers.
      komodo.skip: ""

volumes:
  certificates:

networks:
  apps:
    name: ${appNetwork}
  snakeden:
    name: ${ownProxy.network}
`;
}

export function komodoFile(
  { answers, folder, timezone }: Setup<NewAnswers>,
  proxy: Proxy,
): string {
  const version = answers.versions.komodo ?? versions.komodo;
  return `# Komodo starts the apps on this machine and watches them.
name: komodo
services:
  mongo:
    image: mongo:${versions.mongo}
    restart: unless-stopped
    command: --quiet --wiredTigerCacheSizeGB 0.25
    env_file:
      - path: ${folder}/${secretFiles.database}
        format: raw
    healthcheck:
      test: ["CMD", "mongosh", "--quiet", "--eval", "db.runCommand('ping').ok"]
      interval: 10s
      start_period: 60s
      start_interval: 2s
    volumes:
      - mongo-data:/data/db
      - mongo-config:/data/configdb
    networks:
      default:
        # Core is in a network with other apps too, where "mongo" could be another database.
        aliases: [komodo-mongo]
    labels:
      # Komodo leaves it running when somebody stops all containers.
      komodo.skip: ""

  core:
    image: ghcr.io/moghtech/komodo-core:${version}
    init: true
    restart: unless-stopped
    depends_on:
      mongo: { condition: service_healthy }
    env_file:
      - path: ${folder}/${secretFiles.komodo}
        format: raw
    environment:
      TZ: ${timezone}
      KOMODO_HOST: https://komodo.${answers.domain}
      KOMODO_DATABASE_ADDRESS: komodo-mongo:27017
      # Works without IPv6 too.
      KOMODO_BIND_IP: 0.0.0.0
      KOMODO_LOCAL_AUTH: "true"
      KOMODO_DISABLE_USER_REGISTRATION: "true"
      KOMODO_INIT_ADMIN_USERNAME: admin
      KOMODO_FIRST_SERVER_NAME: ${JSON.stringify(answers.machine)}
      KOMODO_PERIPHERY_PUBLIC_KEYS: file:/config/keys/periphery.pub
    volumes:
      - keys:/config/keys
      - ${folder}/backups/komodo-daily:/backups
    networks:
      default:
      proxy:
        aliases: [komodo-core]
    labels:
${routerLabels("komodo", `komodo.${answers.domain}`, 9120, proxy)}
  periphery:
    image: ghcr.io/moghtech/komodo-periphery:${version}
${peripheryBody}    environment:
      TZ: ${timezone}
      PERIPHERY_CORE_ADDRESS: ws://core:9120
      PERIPHERY_CONNECT_AS: ${JSON.stringify(answers.machine)}
      PERIPHERY_CORE_PUBLIC_KEYS: file:/config/keys/core.pub
      PERIPHERY_INCLUDE_DISK_MOUNTS: /etc/hostname

volumes:
  mongo-data:
  mongo-config:
  keys:

networks:
  proxy:
    name: ${proxy.network}
    external: true
`;
}

/** Periphery alone, for a machine that joins. */
export function peripheryFile(
  { answers, folder, timezone }: Setup<JoinAnswers>,
  version: string,
): string {
  return `# Komodo's Periphery starts the apps on this machine for the Komodo on another one.
name: komodo
services:
  periphery:
    image: ghcr.io/moghtech/komodo-periphery:${version}
${peripheryBody}    env_file:
      - path: ${folder}/${secretFiles.periphery}
        format: raw
    environment:
      TZ: ${timezone}
      PERIPHERY_CORE_ADDRESS: ${answers.komodoUrl}
      PERIPHERY_CONNECT_AS: ${JSON.stringify(answers.machine)}
      PERIPHERY_INCLUDE_DISK_MOUNTS: /etc/hostname

volumes:
  keys:
`;
}

const peripheryBody = `    init: true
    restart: unless-stopped
    volumes:
      - keys:/config/keys
      - /var/run/docker.sock:/var/run/docker.sock
      - /proc:/proc
      # Docker opens the files of an app at the same path on the machine.
      - /etc/komodo:/etc/komodo
`;

export function denFile(
  { answers, folder, version }: Setup<NewAnswers>,
  proxy: Proxy,
  komodo: KomodoPlace,
): string {
  const networks = [...new Set([proxy.network, komodo.network])];
  return `services:
  snakeden:
    image: ghcr.io/juandelpueblo/snakeden:${version}
    restart: unless-stopped
    # SnakeDen runs as user 1000 and writes only to /data and /tmp.
    read_only: true
    tmpfs: /tmp
    cap_drop: [ALL]
    security_opt: ["no-new-privileges:true"]
    environment:
      DEN_URL: https://den.${answers.domain}
      KOMODO_URL: ${komodo.url}
      # Holds the password, the session key and the keys for Komodo and GitHub.
      DEN_SECRETS: /run/secrets/snakeden.env
    volumes:
      # SnakeDen reads this file only when it starts. Restart it after a change.
      - ./machines.toml:/config/machines.toml:ro
      - type: bind
        source: ${folder}/${secretFiles.den}
        target: /run/secrets/snakeden.env
        read_only: true
        bind: { create_host_path: false }
      - data:/data
    networks: [${networks.join(", ")}]
    labels:
${routerLabels("snakeden", `den.${answers.domain}`, 4400, proxy)}
volumes:
  data:

networks:
${networks.map((name) => `  ${name}: { external: true }\n`).join("")}`;
}

function routerLabels(
  name: string,
  host: string,
  port: number,
  { entrypoint, resolver, network }: Proxy,
): string {
  const router = `traefik.http.routers.${name}`;
  const labels = {
    "traefik.enable": "true",
    "traefik.docker.network": network,
    [`${router}.rule`]: `Host(\`${host}\`)`,
    [`${router}.entrypoints`]: entrypoint,
    // Without it, the router takes the certificate of the entry point.
    ...(resolver && { [`${router}.tls.certresolver`]: resolver }),
    [`traefik.http.services.${name}.loadbalancer.server.port`]: `${port}`,
  };
  return Object.entries(labels)
    .map(([key, value]) => `      ${key}: ${JSON.stringify(value)}\n`)
    .join("");
}

/** `server` is the name of the machine in Komodo. */
export function machineEntry(name: string, server: string): string {
  return `[[machine]]
name = ${JSON.stringify(name)}
system = "debian"
# The name of this server in Komodo.
komodo_server = ${JSON.stringify(server)}
`;
}

export function machinesFile(
  answers: NewAnswers,
  server: string,
  /** "owner/name" when the config repo is on GitHub. */
  github?: string,
): string {
  return `# The machines that SnakeDen manages. Restart SnakeDen after a change.
# https://github.com/JuanDelPueblo/snakeden/blob/main/machines.example.toml shows every setting.

${machineEntry(answers.machine, server)}${
    github
      ? `
# SnakeDen finds new versions of the apps here, and saves their settings here.
[github]
repo = ${JSON.stringify(github)}
`
      : ""
  }`;
}

export const readmeFile = `# Homelab

This repository says what runs on every machine. SnakeDen and Komodo read it.

There is one folder for each machine, and in it one folder for each app with its \`compose.yaml\`.

Never put a password, a key or a token into this repository. They are on each machine in \`/etc/snakeden/secrets\`, which only root can open.
`;

export const renovateFile = `${JSON.stringify(
  {
    $schema: "https://docs.renovatebot.com/renovate-schema.json",
    extends: ["config:recommended"],
    packageRules: [
      {
        description:
          "Komodo's Core and Periphery belong together, and SnakeDen updates them itself.",
        matchPackageNames: ["ghcr.io/moghtech/komodo-*"],
        groupName: "Komodo",
      },
      {
        description:
          "A new major version of the database can't read the data of the old one.",
        matchPackageNames: ["mongo"],
        matchUpdateTypes: ["major"],
        enabled: false,
      },
    ],
  },
  null,
  2,
)}\n`;
