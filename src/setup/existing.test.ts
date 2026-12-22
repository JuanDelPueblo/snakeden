import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  findExisting,
  komodoOf,
  needsCloudflareToken,
  proxyOf,
} from "./existing.ts";
import { container, fakeDocker } from "./fake-docker.ts";

let folder: string;
beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), "existing-"));
});
afterAll(() => rm(folder, { recursive: true, force: true }));

const traefik = (more: Parameters<typeof container>[1] = {}) =>
  container("traefik-traefik-1", {
    image: "traefik:v3.7.23",
    networks: { proxy: [] },
    ...more,
  });

async function proxy(
  main: ReturnType<typeof container>,
  files: Record<string, string> = {},
  others: ReturnType<typeof container>[] = [],
) {
  const host = fakeDocker([main, ...others], files);
  const { traefik } = await findExisting(host, folder);
  return proxyOf(traefik!, host);
}

const flags = [
  "traefik",
  "--providers.docker.exposedbydefault=false",
  "--entryPoints.web.address=:80",
  "--entryPoints.secure.address=:443",
  "--certificatesResolvers.letsencrypt.acme.email=someone@example.com",
];

test("finds both by their images, whatever the registry, and also when they're stopped", async () => {
  const host = fakeDocker([
    container("whoami", { image: "traefik/whoami:latest" }),
    container("proxy", {
      image: "registry.example.com:5000/mirror/traefik:v3.7@sha256:abc",
      project: false,
      running: false,
    }),
    container("komodo-mongo-1", { image: "mongo:8.0" }),
    container("komodo-core-1", {
      image: "ghcr.io/moghtech/komodo-core:2.3.4",
    }),
  ]);
  const { traefik, komodo } = await findExisting(host, folder);
  expect(traefik).toEqual({
    part: "traefik",
    ours: false,
    files: [],
    services: [
      {
        service: "proxy",
        container: "proxy",
        image: "registry.example.com:5000/mirror/traefik:v3.7@sha256:abc",
        running: false,
      },
    ],
  });
  expect(komodo).toMatchObject({
    project: "komodo",
    ours: false,
    files: ["/opt/komodo/compose.yaml"],
    workingFolder: "/opt/komodo",
  });
  // The one that counts comes first.
  expect(komodo!.services.map(({ service }) => service)).toEqual([
    "core",
    "mongo",
  ]);
});

test("a part that was taken over is ours, although its containers name the old file", async () => {
  const host = fakeDocker([traefik()]);
  expect((await findExisting(host, folder)).traefik?.ours).toBe(false);
  await mkdir(join(folder, "applied"), { recursive: true });
  const applied = join(folder, "applied/traefik.yaml");
  await Bun.write(applied, "name: something-else\nservices: {}\n");
  expect((await findExisting(host, folder)).traefik?.ours).toBe(false);
  await Bun.write(applied, "name: traefik\nservices: {}\n");
  expect((await findExisting(host, folder)).traefik?.ours).toBe(true);
  await rm(applied);
});

test("only the Traefik that setup installs needs the Cloudflare token", async () => {
  const needs = async (host?: ReturnType<typeof fakeDocker>) =>
    needsCloudflareToken(
      folder,
      host && (await findExisting(host, folder)).traefik,
    );
  const host = fakeDocker([traefik()]);
  expect(await needs()).toBe(true);
  expect(await needs(host)).toBe(false);

  const applied = join(folder, "applied/traefik.yaml");
  await Bun.write(applied, "name: traefik\nservices: {}\n");
  // Taken over, so it still has its own certificates.
  expect(await needs(host)).toBe(false);
  await Bun.write(
    applied,
    `name: traefik\nservices:\n  traefik:\n    env_file: ${folder}/secrets/traefik.env\n`,
  );
  expect(await needs(host)).toBe(true);
  await rm(applied);
});

test("of several Traefiks, the one on port 443 counts", async () => {
  const inner = container("other-traefik-1", { image: "traefik:v2" });
  const outer = traefik({ ports: { "443/tcp": "443" } });
  const { traefik: found } = await findExisting(
    fakeDocker([inner, outer]),
    folder,
  );
  expect(found?.project).toBe("traefik");
  await expect(
    findExisting(fakeDocker([inner, traefik()]), folder),
  ).rejects.toThrow("Traefik runs 2 times");
});

test("reads Traefik's command", async () => {
  expect(await proxy(traefik({ args: flags }))).toEqual({
    entrypoint: "secure",
    resolver: "letsencrypt",
    network: "proxy",
  });
  // The entry point brings its certificate, and the network has a name of its own.
  expect(
    await proxy(
      traefik({
        args: [
          ...flags,
          "--entrypoints.secure.http.tls.certresolver=letsencrypt",
          "--providers.docker.network",
          "apps",
        ],
      }),
    ),
  ).toEqual({ entrypoint: "secure", network: "apps" });
});

test("reads Traefik's environment", async () => {
  expect(
    await proxy(
      traefik({
        args: ["traefik"],
        environment: {
          TRAEFIK_PROVIDERS_DOCKER: "true",
          TRAEFIK_ENTRYPOINTS_WEBSECURE_ADDRESS: ":8443",
          TRAEFIK_CERTIFICATESRESOLVERS_DNS_ACME_STORAGE: "/acme.json",
        },
        ports: { "8443/tcp": "443" },
      }),
    ),
  ).toEqual({ entrypoint: "websecure", resolver: "dns", network: "proxy" });
});

test("reads Traefik's file before anything else, and keeps the case of names", async () => {
  const yaml = `
providers: { docker: {} }
entryPoints:
  webSecure: { address: ":443", http: { tls: {} } }
`;
  expect(
    await proxy(traefik({ args: flags }), {
      "/etc/traefik/traefik.yml": yaml,
    }),
  ).toEqual({ entrypoint: "webSecure", network: "proxy" });
  const toml = `
[providers.docker]
[entryPoints.https]
address = ":443/tcp"
[certificatesResolvers.main.acme]
email = "jürgen@example.com"
`;
  expect(
    await proxy(traefik({ args: ["traefik", "--configFile=/my.toml"] }), {
      "/my.toml": toml,
    }),
  ).toEqual({ entrypoint: "https", resolver: "main", network: "proxy" });
});

test("takes the resolver that the apps use when there are several", async () => {
  const args = [...flags, "--certificatesresolvers.staging.acme.email=x"];
  const app = container("app", {
    labels: {
      "traefik.enable": "true",
      "traefik.http.routers.app.tls.certresolver": "letsencrypt",
    },
  });
  expect((await proxy(traefik({ args }), {}, [app])).resolver).toBe(
    "letsencrypt",
  );
  await expect(proxy(traefik({ args }))).rejects.toThrow(
    "several certificate resolvers: letsencrypt, staging",
  );
});

test.each([
  ["Docker provider", { args: ["traefik", "--entrypoints.web.address=:80"] }],
  [
    "Docker provider",
    { args: [...flags, "--providers.docker=false"].slice(2) },
  ],
  ["entry point for HTTPS", { args: flags.slice(0, 3) }],
  ["gets no certificates", { args: flags.slice(0, 4) }],
  ["several networks: a, b", { args: flags, networks: { a: [], b: [] } }],
  ["isn't in a Docker network", { args: flags, networks: { host: [] } }],
  ["constraints", { args: [...flags, "--providers.docker.constraints=x"] }],
])("says what's wrong with a Traefik: %s", async (message, more) => {
  await expect(proxy(traefik(more))).rejects.toThrow(message);
});

test("finds the address of Komodo", async () => {
  const komodo = async (
    more: Parameters<typeof container>[1],
    files: Record<string, string> = {},
    apart = false,
  ) => {
    const core = container("komodo-core-1", {
      image: "ghcr.io/moghtech/komodo-core:2.4.0",
      networks: { komodo_default: ["core"] },
      ...more,
    });
    const host = fakeDocker([core], files);
    return komodoOf((await findExisting(host, folder)).komodo!, host, apart);
  };
  expect(await komodo({})).toEqual({
    core: "komodo-core-1",
    url: "http://komodo-core-1:9120",
    network: "komodo_default",
  });
  expect(
    await komodo(
      { networks: { komodo_default: [], proxy: ["komodo-core"] } },
      { "/config/config.toml": "port = 8000\n" },
    ),
  ).toMatchObject({ url: "http://komodo-core-1:8000", network: "proxy" });
  // The apps are in "proxy", and the den isn't yet.
  for (const network of ["komodo_default", "snakeden"]) {
    expect(
      await komodo({ networks: { proxy: [], [network]: [] } }, {}, true),
    ).toMatchObject({ network });
  }
  // Started from the config repo
  expect(
    await komodo({
      networks: { komodo_default: [], proxy: ["komodo-core"] },
      file: `${folder}/repo/cloud-server/komodo/compose.yaml`,
    }),
  ).toMatchObject({ url: "http://komodo-core:9120", network: "proxy" });
  await expect(
    komodo({ environment: { KOMODO_SSL_ENABLED: "true" } }),
  ).rejects.toThrow("uses HTTPS by itself");
});
