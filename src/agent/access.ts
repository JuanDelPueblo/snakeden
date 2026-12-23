import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { ConfigAccess } from "./protocol.ts";
import { flag, object, optional, text } from "./shape.ts";
import { readJson, writeSafely } from "./store.ts";

const parseSaved = object({
  url: text(300),
  hasToken: flag,
  /** The registry that this program has signed in to. */
  registry: optional(text(200)),
});
type Saved = ReturnType<typeof parseSaved>;

export type RepoAccess = { url: string; tokenFile?: string };

/** What this machine needs to read the config repo and private images. Only root can read it. */
export class Access {
  private readonly path: string;
  private readonly tokenPath: string;
  private readonly loginPath: string;

  constructor(
    folder: string,
    /** Where Docker looks for passwords of registries. */
    loginPath = "/root/.docker/config.json",
  ) {
    this.path = join(folder, "access.json");
    this.tokenPath = join(folder, "repo-token");
    this.loginPath = loginPath;
  }

  /** Undefined until the den has told it. */
  repo(): RepoAccess | undefined {
    const saved = this.read();
    if (!saved?.url) return undefined;
    const { url, hasToken } = saved;
    return { url, ...(hasToken && { tokenFile: this.tokenPath }) };
  }

  /**
   * Takes over what the den says. The repo stays the one that this machine has heard of first. Whoever
   * chooses the repo chooses what runs here as root, and a den in wrong hands must not be able to.
   */
  update({ repo, registry }: ConfigAccess): "changed" | "same" | "other repo" {
    const saved = this.read() ?? { url: "", hasToken: false };
    const isOther = Boolean(repo && saved.url && saved.url !== repo.url);
    const next: Saved = {
      ...saved,
      ...(repo &&
        !isOther && { url: repo.url, hasToken: repo.token !== undefined }),
      registry: registry?.host,
    };
    if (repo && !isOther) {
      if (repo.token === undefined) rmSync(this.tokenPath, { force: true });
      else this.write(this.tokenPath, repo.token);
    }
    this.signIn(saved.registry, registry);
    const isNew = JSON.stringify(next) !== JSON.stringify(saved);
    if (isNew) writeSafely(this.path, JSON.stringify(next));
    if (isOther) return "other repo";
    return next.url !== saved.url ? "changed" : "same";
  }

  /** Whether this machine knows all of this already. */
  fits({ repo, registry }: ConfigAccess): boolean {
    const saved = this.read();
    if (!saved || saved.url !== repo?.url) return false;
    if (registry && saved.registry !== registry.host) return false;
    const token = existsSync(this.tokenPath)
      ? readFileSync(this.tokenPath, "utf8")
      : undefined;
    return token === repo.token;
  }

  /** For root on the machine itself, when the config repo has moved. */
  chooseRepo(url: string): void {
    const { registry } = this.read() ?? {};
    // The token belongs to the other repo. The den sends the new one with the next connection.
    rmSync(this.tokenPath, { force: true });
    const next: Saved = { url, hasToken: false, registry };
    writeSafely(this.path, JSON.stringify(next));
  }

  forget(): void {
    this.signIn(this.read()?.registry, undefined);
    for (const path of [this.path, this.tokenPath]) {
      rmSync(path, { force: true });
    }
  }

  private read(): Saved | undefined {
    return readJson(this.path, parseSaved);
  }

  private signIn(
    before: string | undefined,
    registry: ConfigAccess["registry"],
  ): void {
    if (!before && !registry) return;
    // Somebody may have signed in to others by hand.
    const settings = readLogins(this.loginPath);
    const { auths = {}, ...rest } = settings;
    if (before) delete auths[nameOf(before)];
    if (registry) {
      const { host, user, token } = registry;
      const auth = Buffer.from(`${user}:${token}`).toString("base64");
      auths[nameOf(host)] = { auth };
    }
    this.write(this.loginPath, `${JSON.stringify({ ...rest, auths })}\n`);
  }

  private write(path: string, content: string): void {
    if (existsSync(path) && readFileSync(path, "utf8") === content) return;
    writeSafely(path, content);
  }
}

/** Docker knows its own registry only by this old address. */
const nameOf = (host: string) =>
  ["docker.io", "index.docker.io"].includes(host)
    ? "https://index.docker.io/v1/"
    : host;

function readLogins(path: string): {
  auths?: Record<string, { auth?: string }>;
} {
  try {
    return Object(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    return {};
  }
}
