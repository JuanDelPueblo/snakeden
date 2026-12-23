import { expect, test } from "bun:test";
import { checkRepo } from "../../config/check-repo.ts";
import { encryptedValues, goodRepo, keyOf } from "../../config/test-repo.ts";
import { denOn, missingIn, newFiles, type Wanted } from "./files.ts";

const key = keyOf("s");
const wanted: Wanted = {
  ...{ machine: "attic", publicKey: key, repo: "someone/config" },
  ...{ domain: "example.com", address: "den.example.com", checks: "main" },
  secrets: {
    ...{ cloudflareToken: "c", password: "p" },
    ...{ writeToken: "w", readToken: "r" },
  },
};
const tools = {
  findImage: async () => "ghcr.io/juandelpueblo/snakeden:0.1.5",
  encrypt: async (values: Record<string, string>) =>
    encryptedValues(Object.keys(values), key),
};
const make = (files: ReadonlyMap<string, string>, changes = {}) =>
  newFiles(files, { ...wanted, ...changes }, tools);

test("an empty repo gets everything, and then nothing is missing", async () => {
  const files = new Map(Object.entries(await make(new Map())));
  expect(checkRepo(files)).toEqual([]);
  expect(missingIn(files, wanted)).toEqual([]);
  expect(await make(files)).toEqual({});
  expect(denOn(files, "attic")).toEqual({
    app: "snakeden",
    address: "https://den.example.com",
  });
});

test("what is there stays as it is", async () => {
  const files = goodRepo();
  files.set("renovate.json", "{}");
  files.set(
    "attic/traefik/compose.yaml",
    "services: { traefik: { image: 'traefik:v3.0.0' } }\n",
  );
  files.set("attic/machine.toml", "# Mine\n");
  const own = files.get(".sops.yaml")!;
  const added = await make(files).catch((error: Error) => error);
  // Its den needs the middleware that the Traefik of this person doesn't have.
  expect((added as Error).message).toContain("tailnet-only");
  files.set(
    "attic/traefik/traefik.yaml",
    "http: { middlewares: { tailnet-only: { ipAllowList: { sourceRange: ['100.64.0.0/10'] } } } }\n",
  );
  // Nobody could open a den without Traefik in its network.
  await expect(make(files)).rejects.toThrow(
    "Traefik isn't in the network den, so nobody could open SnakeDen. Add the network to attic/traefik/compose.yaml.",
  );
  files.set(
    "attic/traefik/compose.yaml",
    `services:
  traefik:
    image: traefik:v3.0.0
    networks: { proxy: {}, den: { ipv4_address: 172.30.254.2 } }
networks: { proxy: { external: true }, den: { external: true } }
`,
  );
  const next = (await make(files)) as Record<string, string>;
  expect(Object.keys(next).sort()).toEqual([
    ...[".github/workflows/checks.yaml", ".sops.yaml"],
    ...["app.toml", "compose.yaml", "secrets.env", "traefik.yaml"].map(
      (name) => `attic/snakeden/${name}`,
    ),
  ]);
  for (const line of own.split("\n"))
    expect(next[".sops.yaml"]).toContain(line);
});

test("a file that setup can't change safely is explained", async () => {
  const files = new Map([[".sops.yaml", "creation_rules: []\n"]]);
  await expect(make(files)).rejects.toThrow("path_regex: ^attic/");
});

test("other names of Renovate's settings count too", async () => {
  for (const name of [
    ...["renovate.json5", ".renovaterc", ".renovaterc.json"],
    ...[".github/renovate.json", ".github/renovate.json5"],
  ]) {
    const files = new Map([[name, "{}"]]);
    expect(Object.keys(await make(files))).not.toContain("renovate.json");
  }
});

test("a token for private images can come later", async () => {
  const files = new Map(Object.entries(await make(new Map())));
  const images = { user: "Someone", token: "i" };
  const secrets = { ...wanted.secrets, images };
  const next = await make(files, { secrets });
  expect(Object.keys(next)).toEqual([
    ...["attic/machine.toml", "attic/secrets.env"],
  ]);
  expect(next["attic/machine.toml"]).toContain('user = "Someone"');
  files.set("attic/machine.toml", "# Mine\n");
  expect(await make(files, { secrets })).toEqual({});
});
