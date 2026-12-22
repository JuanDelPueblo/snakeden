import { expect, test } from "bun:test";
import type { Resolved } from "./compose.ts";
import { container } from "./fake-docker.ts";
import { differsFromContainers, findSecret, rewrite } from "./takeover.ts";

function rewritten(source: string): string {
  const result = rewrite(source, "proxy", "/opt/traefik");
  if ("why" in result) throw new Error(result.why);
  return result.content;
}

test("writes full paths and the name, and keeps everything else", () => {
  const source = `# My proxy
services:
  traefik:
    image: traefik:v3.7 # pinned
    env_file:
      - ./traefik.env
      - path: more.env
        required: false
    secrets: [token]
    volumes:
      - ./acme.json:/acme.json
      - ../shared:/shared:ro
      - certificates:/certificates
      - /var/run/docker.sock:/var/run/docker.sock:ro
      - "\${DATA}/logs:/logs"
      - "./with space:/space"
      - type: bind
        source: ./dynamic
        target: /dynamic
  other:
    env_file: other.env
volumes:
  certificates:
secrets:
  token:
    file: ./token.txt
`;
  expect(rewritten(source)).toBe(
    source
      .replace("services:", 'name: "proxy"\nservices:')
      .replace("./traefik.env", "/opt/traefik/traefik.env")
      .replace("more.env", "/opt/traefik/more.env")
      .replace("- ./acme.json", "- /opt/traefik/acme.json")
      .replace("../shared", "/opt/shared")
      .replace("./dynamic", "/opt/traefik/dynamic")
      .replace("./with", "/opt/traefik/with")
      .replace("other.env", "/opt/traefik/other.env")
      .replace("./token.txt", "/opt/traefik/token.txt"),
  );
});

test("the name of the running project wins over the one in the file", () => {
  expect(rewritten("name: old\nservices: { a: { image: b } }\n")).toStartWith(
    "name: proxy\n",
  );
});

test.each([
  ["services: { a: { build: . } }", "builds an image"],
  ["services: { a: { extends: { service: b } } }", "extends another service"],
  ["include: [other.yaml]\nservices: {}", "includes other files"],
  ["services: [", "has a mistake"],
  ["", "has a mistake"],
])("refuses %s", (source, why) => {
  expect(rewrite(source, "proxy", "/opt")).toEqual({
    why: expect.stringContaining(why),
  });
});

const service = (lines: string) => `services:\n  app:\n    ${lines}\n`;

test.each([
  ["environment: { DB_PASSWORD: hunter2 }", "DB_PASSWORD"],
  ["environment: { DB_PASSWORD: 12345678 }", "DB_PASSWORD"],
  ["environment: [CF_DNS_API_TOKEN=abc]", "CF_DNS_API_TOKEN"],
  ["environment: { KOMODO_PASSKEY: a_random_passkey }", "KOMODO_PASSKEY"],
  ["environment: { SECRET: '${SECRET:-default}' }", "SECRET"],
  [
    "environment: { DB: 'mongodb://user:pass@mongo' }",
    "A password in an address",
  ],
  ["command: --certificates.token=abc --x", "certificates.token"],
  ["command: [--api.key=abc]", "api.key"],
  [
    "labels: ['traefik.http.middlewares.me.basicauth.users=me:$$apr1$$x']",
    "traefik.http.middlewares.me.basicauth.users",
  ],
  ["image: a # KOMODO_JWT_SECRET=a_random_secret", "KOMODO_JWT_SECRET"],
  ["image: a # TOKEN=a_random_secret from the wiki", "TOKEN"],
  ["command: [mongosh, -u, admin, -p, hunter2]", "password"],
  ["command: app --password hunter2", "--password"],
  ["command: [app, --api-token, hunter2]", "--api-token"],
  [
    "labels: { a.customrequestheaders.Authorization: Basic abc }",
    "a.customrequestheaders.Authorization",
  ],
  ["labels: ['a.digestauth.users=me:realm:abc']", "a.digestauth.users"],
  ['environment: { FILE: "a = 1\\npassword = hunter2" }', "password"],
])("finds the secret in %s", (lines, name) => {
  expect(findSecret(service(lines))).toBe(name);
});

test.each([
  "environment: { DB_PASSWORD: '${DB_PASSWORD}', TOKEN: '${TOKEN:?Set it}' }",
  "environment: [DB_PASSWORD=$DB_PASSWORD, API_KEY]",
  "environment: { KOMODO_PERIPHERY_PUBLIC_KEYS: 'file:/config/keys/periphery.pub' }",
  "environment: { CF_API_TOKEN_FILE: /run/secrets/token, SECRET: '' }",
  "environment: { HIDE_TOKEN: true, KEYBOARD: de, MONKEY: yes }",
  "environment: { DB: 'mongodb://user:${PASSWORD}@mongo' }",
  "secrets: [db_password] # The token: see the wiki",
  "command: [docker, -p, '8080:80', --password-file, /run/secrets/x]",
  "command: app --token-from-env --password ${PASSWORD}",
])("finds no secret in %s", (lines) => {
  expect(findSecret(service(lines))).toBeUndefined();
});

test("compares the file with the containers and never says a value", async () => {
  const file: Resolved = {
    name: "proxy",
    networks: { default: { name: "proxy_default" } },
    volumes: { data: { name: "proxy_data" } },
    services: {
      traefik: {
        image: "traefik:v3.7",
        command: ["--ping"],
        environment: { TOKEN: "abc" },
        labels: { mine: "1" },
        networks: { default: null },
        ports: [{ target: 443, published: "443", protocol: "tcp" }],
        volumes: [{ type: "volume", source: "data", target: "/data" }],
      },
    },
  };
  const right = {
    image: "traefik:v3.7",
    args: ["--ping"],
    environment: { TOKEN: "abc", PATH: "/bin" },
    labels: { mine: "1", fromImage: "yes" },
    networks: { proxy_default: [] },
    ports: { "443/tcp": "443" },
    mounts: [
      {
        Type: "volume",
        Name: "proxy_data",
        Source: "/var/lib",
        Destination: "/data",
        RW: true,
      },
    ],
  };
  const image = { Env: ["PATH=/bin"], Labels: { fromImage: "yes" } };
  const host = {
    run: async () => ({
      code: 0,
      out: JSON.stringify([{ Config: image }]),
      error: "",
    }),
  };
  const compare = (change: object, more: ReturnType<typeof container>[] = []) =>
    differsFromContainers(host, file, [
      container("proxy-traefik-1", { ...right, ...change }),
      ...more,
    ]);

  expect(await compare({})).toBeUndefined();
  for (const [change, what] of [
    [{ image: "traefik:v3.6" }, "image"],
    [{ args: ["--ping", "--api"] }, "command"],
    [{ environment: { TOKEN: "abd", PATH: "/bin" } }, "variable TOKEN"],
    [{ environment: { ...right.environment, B: "x" } }, "variable B"],
    [{ labels: { fromImage: "yes" } }, "label mine"],
    [{ networks: { other: [] } }, "list of networks"],
    [{ ports: { "443/tcp": "8443" } }, "list of ports"],
    [{ mounts: [{ ...right.mounts[0]!, RW: false }] }, "list of volumes"],
  ] as const) {
    expect(await compare(change)).toStartWith(`The ${what} of the container`);
  }
  expect(await compare({}, [container("proxy-other-1")])).toBe(
    "The container proxy-other-1 isn't in the Compose file.",
  );
  expect(await differsFromContainers(host, file, [])).toBe(
    "The Compose file has traefik, but it has no container.",
  );
});
