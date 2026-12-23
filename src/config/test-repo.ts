import type { Files } from "./files.ts";

export const digest = `sha256:${"0123456789abcdef".repeat(4)}`;

/** Public keys in the form of age. Nobody has the other half. */
export const keyOf = (letter: string) => `age1${letter.repeat(58)}`;
export const [homeKey, cloudKey] = [keyOf("h"), keyOf("c")];

/** As SOPS writes a dotenv file. */
export const encryptedValues = (names: string[], key = homeKey) =>
  [
    ...names.map(
      (name) => `${name}=ENC[AES256_GCM,data:abc=,iv:abc=,tag:abc==,type:str]`,
    ),
    "sops_age__list_0__map_enc=-----BEGIN AGE ENCRYPTED FILE-----\\nabc\\n-----END AGE ENCRYPTED FILE-----\\n",
    `sops_age__list_0__map_recipient=${key}`,
    "sops_lastmodified=2026-01-01T00:00:00Z",
    "sops_mac=ENC[AES256_GCM,data:abc=,iv:abc=,tag:abc==,type:str]",
    "sops_version=3.11.0",
    "",
  ].join("\n");

/** As SOPS writes any other file as a whole. */
export const encryptedFile = (key = homeKey) =>
  JSON.stringify({
    data: "ENC[AES256_GCM,data:abc=,iv:abc=,tag:abc==,type:str]",
    sops: { age: [{ recipient: key, enc: "abc" }], mac: "ENC[abc]" },
  });

/** Two machines with a few apps, and nothing wrong. */
export const goodRepo = (): Map<string, string> =>
  new Map(
    Object.entries({
      ".sops.yaml": `
creation_rules:
  - path_regex: ^home/
    age: ${homeKey}
  - path_regex: ^cloud/
    age: ${cloudKey}
`,
      "README.md": "Mine.",
      "home/machine.toml": `
docker_socket = ["watcher"]
pools = ["tank"]
`,
      "home/traefik/compose.yaml": `
services:
  traefik:
    image: traefik:v3.7.1
    command: [--providers.file.directory=/apps]
    ports: ["80:80", "443:443"]
    volumes:
      - /var/lib/snakeden/traefik:/apps:ro
      - \${APP_DATA}:/letsencrypt
    networks:
      proxy:
        ipv4_address: 172.30.255.2
networks:
  proxy:
    external: true
`,
      "home/traefik/app.toml": 'ports = ["80/tcp", "443/tcp"]',
      "home/traefik/traefik.yaml": `
http:
  middlewares:
    safe-headers:
      headers: { contentTypeNosniff: true }
`,
      "home/photos/compose.yaml": `
name: photos
services:
  photos:
    image: ghcr.io/example/photos:2.4.1@${digest}
    environment:
      TZ: \${TZ}
      DB_PASSWORD: \${DB_PASSWORD}
      PRICE: 5$$
      THEME: \${THEME:-dark}
    volumes:
      - \${APP_DATA}/library:/library
      - \${APP_CACHE}:/cache
      - \${APP_SECRETS}/push.json:/run/push.json:ro
      - ./settings.yaml:/settings.yaml:ro
      - /mnt/tank/photos:/originals
    networks: [default, proxy]
    labels:
      homepage.name: Photos
      homepage.icon: photos.png
      homepage.group: Media
      homepage.description: All pictures
      homepage.href: https://photos.example.com
  database:
    image: postgres:18.2
    environment:
      POSTGRES_PASSWORD: \${DB_PASSWORD}
    volumes:
      - \${APP_DATA}/database:/var/lib/postgresql
  clean:
    image: ghcr.io/example/photos:2.4.1
    profiles: ["job"]
networks:
  proxy:
    external: true
`,
      "home/photos/app.toml": `
updates = "auto"
needs = ["/mnt/tank"]

[[job]]
name = "Clean up"
service = "clean"
schedule = "0 4 * * *"

[secret_files]
"push.json" = "1000:1000"
`,
      "home/photos/traefik.yaml": `
http:
  routers:
    photos:
      rule: Host(\`photos.example.com\`)
      middlewares: [safe-headers]
      service: photos
  services:
    photos:
      loadBalancer:
        servers:
          - url: http://photos:3000
`,
      "home/photos/settings.yaml": "a: 1",
      "home/photos/secrets.env": encryptedValues(["DB_PASSWORD"]),
      "home/photos/secrets/push.json": encryptedFile(),
      "home/watcher/compose.yaml": `
services:
  watcher:
    image: example/watcher:1.0.0
    volumes: ["/var/run/docker.sock:/var/run/docker.sock:ro"]
`,
      "cloud/machine.toml": "",
      "cloud/notes/compose.yaml": `
services:
  notes:
    image: example/notes:1.2.3
    environment: ["KEY=\${KEY}"]
`,
      "cloud/notes/secrets.env": encryptedValues(["KEY"], cloudKey),
    }),
  );

/** The good repo with other or more files. Undefined takes one away. */
export function repoWith(changes: Record<string, string | undefined>): Files {
  const files = goodRepo();
  for (const [path, text] of Object.entries(changes)) {
    if (text === undefined) files.delete(path);
    else files.set(path, text);
  }
  return files;
}
