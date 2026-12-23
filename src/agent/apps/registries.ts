import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isData } from "../../config/data.ts";
import { type Machine, registrySecretOf } from "../../config/machine.ts";
import { writeSafely } from "../store.ts";
import type { Layout } from "./layout.ts";
import type { Secrets } from "./secrets.ts";
import { AppProblem } from "./types.ts";

export type RegistriesOptions = {
  layout: Layout;
  secrets: Secrets;
  /** Where Docker and Compose look for `.docker/config.json`. */
  home: string;
};

/** Signs Docker in to the registries that machine.toml lists. */
export class Registries {
  private readonly options: RegistriesOptions;

  constructor(options: RegistriesOptions) {
    this.options = options;
  }

  /**
   * Does nothing unless one of these images comes from such a registry, so a mistake in the passwords of
   * the machine only stops the apps that need one.
   */
  async signIn(
    images: string[],
    registries: Machine["registries"],
    encrypted: string | undefined,
  ): Promise<void> {
    const wanted = registries.filter(({ host }) =>
      images.some((image) => hostOf(image) === host),
    );
    if (wanted.length === 0) return;
    const { layout, home } = this.options;
    const path = join(home, ".docker", "config.json");
    const config = readConfig(path);
    const auths = isData(config.auths) ? { ...config.auths } : {};
    // Somebody may also have signed in by hand, and that stays.
    const record = join(layout.root, "registries.json");
    const ours = existsSync(record)
      ? (JSON.parse(readFileSync(record, "utf8")) as string[])
      : [];
    const kept = ours.filter((key) =>
      registries.some(({ host }) => keyOf(host) === key),
    );
    for (const key of ours) if (!kept.includes(key)) delete auths[key];
    Object.assign(auths, await this.authsOf(wanted, encrypted));
    const keys = [
      ...new Set([...kept, ...wanted.map((one) => keyOf(one.host))]),
    ];
    // First what is ours, so that nothing is left behind when only one of the two gets written.
    writeSafely(record, JSON.stringify(keys));
    writeSafely(path, JSON.stringify({ ...config, auths }, null, 2));
  }

  /** The sign-ins to some registries, by the name that Docker has for each. */
  async authsOf(
    registries: Machine["registries"],
    encrypted: string | undefined,
  ): Promise<Record<string, { auth: string }>> {
    const passwords = await this.decrypt(encrypted);
    return Object.fromEntries(
      registries.map(({ host, user }) => {
        const name = registrySecretOf(host);
        const password = passwords[name];
        if (typeof password !== "string" || !password) {
          throw new AppProblem(
            `The secrets.env of this machine has no ${name}, and ${host} needs it.`,
          );
        }
        const auth = Buffer.from(`${user}:${password}`).toString("base64");
        return [keyOf(host), { auth }];
      }),
    );
  }

  /** The same by the name of the registry, of those whose password is there. */
  async knownAuths(
    registries: Machine["registries"],
    encrypted: string | undefined,
  ): Promise<Map<string, string>> {
    const found = new Map<string, string>();
    if (registries.length === 0) return found;
    const passwords = await this.decrypt(encrypted);
    for (const { host, user } of registries) {
      const password = passwords[registrySecretOf(host)];
      if (typeof password !== "string" || !password) continue;
      found.set(host, Buffer.from(`${user}:${password}`).toString("base64"));
    }
    return found;
  }

  /** Forgets the passwords that came from machine.toml, when the machine leaves its den. */
  static signOut({ layout, home }: Omit<RegistriesOptions, "secrets">): void {
    const record = join(layout.root, "registries.json");
    if (!existsSync(record)) return;
    const path = join(home, ".docker", "config.json");
    const config = readConfig(path);
    const auths = isData(config.auths) ? { ...config.auths } : {};
    for (const key of JSON.parse(readFileSync(record, "utf8")) as string[]) {
      delete auths[key];
    }
    if (existsSync(path)) {
      writeSafely(path, JSON.stringify({ ...config, auths }, null, 2));
    }
    rmSync(record);
  }

  private async decrypt(
    encrypted: string | undefined,
  ): Promise<Record<string, unknown>> {
    if (encrypted === undefined) return {};
    const { layout, secrets } = this.options;
    const file = join(layout.root, `machine-secrets.${randomUUID()}.tmp`);
    try {
      await writeFile(file, encrypted, { mode: 0o600 });
      return await secrets.values(file, "The secrets.env of this machine");
    } finally {
      await rm(file, { force: true });
    }
  }
}

function readConfig(path: string): Record<string, unknown> {
  if (!existsSync(path)) return {};
  try {
    const config: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (isData(config)) return config;
  } catch {
    // It has the same problem.
  }
  throw new AppProblem(`The file ${path} is damaged. Repair or remove it.`);
}

/** The registry that an image comes from, by the rule of Docker. */
function hostOf(image: string): string {
  const [first = "", ...rest] = image.split("/");
  const isHost =
    rest.length > 0 && (/[.:]/.test(first) || first === "localhost");
  return isHost ? first : "docker.io";
}

/** Docker Hub has another name in Docker's own file. */
const keyOf = (host: string) =>
  host === "docker.io" ? "https://index.docker.io/v1/" : host;
