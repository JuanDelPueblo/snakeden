// What the rehearsals have to know about a server at home, from its folder in a config repo:
//
//   bun home-config.ts facts FOLDER             lines for a shell, such as HOME_ADDRESS='10.0.2.30'
//   bun home-config.ts secrets FOLDER PASSWORD  a new value for each secret, not encrypted yet
//
// "secrets" replaces encrypted values without opening them, so nobody needs the key of a real server. PASSWORD
// is the one for the shares.
import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";

const [what, folder = "", password = ""] = process.argv.slice(2);

type Machine = {
  network: { address: string; gateway: string };
  user: { name: string; uid: number }[];
  export: { client: string }[];
  vm: { name: string; mac: string; from: string }[];
};
type Mount = string | { source: string };
type Compose = {
  services: Record<
    string,
    { image?: string; volumes?: Mount[]; networks?: unknown }
  >;
};
const read = (...path: string[]) => Bun.file(join(folder, ...path)).text();
const apps = readdirSync(folder)
  .filter((name) => existsSync(join(folder, name, "compose.yaml")))
  .sort();

async function facts(): Promise<Record<string, string>> {
  const machine = Bun.TOML.parse(await read("machine.toml")) as Machine;
  const [address = ""] = machine.network.address.split("/");
  const [vm] = machine.vm;
  const images = new Set<string>();
  const folders = new Set<string>();
  const sites = new Set<string>();
  const kept: string[] = [];
  for (const app of apps) {
    const compose = Bun.YAML.parse(await read(app, "compose.yaml")) as Compose;
    const about = Bun.TOML.parse(await read(app, "app.toml")) as {
      owner?: string;
    };
    const mounts = Object.values(compose.services)
      .flatMap(({ volumes = [] }) => volumes)
      .map((one) =>
        typeof one === "string" ? one.split(":")[0]! : one.source,
      );
    if (mounts.some((path) => path.startsWith("${APP_DATA}"))) {
      kept.push(`${app}|${about.owner ?? "0:0"}`);
    }
    for (const path of mounts) if (path.startsWith("/mnt/")) folders.add(path);
    for (const { image } of Object.values(compose.services)) {
      if (image && !image.startsWith("local/")) images.add(image);
    }
    if (existsSync(join(folder, app, "traefik.yaml"))) {
      const text = await read(app, "traefik.yaml");
      for (const [, site] of text.matchAll(/\bHost\(`([^`]+)`\)/g)) {
        // The addresses of Traefik lead to other places than an app.
        if (app !== "traefik") sites.add(`${app}|${site}`);
      }
    }
  }
  const traefik = await read("traefik", "traefik.yaml");
  const main = /main: (\S+)/.exec(traefik)?.[1] ?? "";
  return {
    SERVER: basename(folder),
    HOME_ADDRESS: address,
    LAN: address.split(".").slice(0, 3).join("."),
    ROUTER: machine.network.gateway,
    OWNER: machine.user.find(({ uid }) => uid === 1000)!.name,
    GUEST_NAME: vm!.name,
    GUEST_ADDRESS: machine.export[0]!.client,
    GUEST_MAC: vm!.mac,
    GUEST_DISK: vm!.from.split("@")[0]!,
    // home.example.org is a name in example.org.
    DOMAIN: main.split(".").slice(1).join("."),
    HOME_DOMAIN: main,
    APPS: apps.join(" "),
    APPS_WITH_DATA: kept.join(" "),
    IMAGES: [...images].join(" "),
    FOLDERS: [...folders].join("\n"),
    SITES: [...sites].join(" "),
  };
}

/** Secrets that an app or the pretended internet looks at. All others can be anything. */
async function valueOf(name: string): Promise<string> {
  if (name.startsWith("SHARE_PASSWORD_")) return password;
  if (name === "ACME_EMAIL") return "owner@example.com";
  if (name === "CF_DNS_API_TOKEN") return "pretend-cloudflare-token";
  if (name.startsWith("REGISTRY_PASSWORD_")) return "pretend-images-token";
  if (name.endsWith("_HASH")) return await Bun.password.hash(password);
  return crypto.getRandomValues(new Uint8Array(24)).toHex();
}

async function replaceSecrets() {
  const files = [
    ...["secrets.env", "backup.env"],
    ...apps.map((app) => join(app, "secrets.env")),
  ].filter((file) => existsSync(join(folder, file)));
  for (const file of files) {
    const names = (await read(file))
      .split("\n")
      .flatMap((line) => /^([A-Za-z_]\w*)=/.exec(line)?.[1] ?? [])
      .filter((name) => !name.startsWith("sops_"));
    const lines = await Promise.all(
      names.map(async (name) => `${name}=${await valueOf(name)}\n`),
    );
    await Bun.write(join(folder, file), lines.join(""));
    console.log(file);
  }
  const secretFiles = ["backup/*", "*/secrets/*"].flatMap((pattern) => [
    ...new Bun.Glob(pattern).scanSync(folder),
  ]);
  for (const file of secretFiles) {
    const path = join(folder, file);
    rmSync(path);
    mkdirSync(dirname(path), { recursive: true });
    const hash = await Bun.password.hash(password, "bcrypt");
    await Bun.write(
      path,
      file.endsWith("htpasswd")
        ? `someone:${hash.replace("$2b$", "$2y$")}\n`
        : "[drive]\ntype = drive\n",
    );
    console.log(file);
  }
}

if (what === "facts") {
  const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;
  for (const [name, value] of Object.entries(await facts())) {
    console.log(`export ${name}=${quote(value)}`);
  }
} else if (what === "secrets") {
  await replaceSecrets();
}
