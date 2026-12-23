import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { ConfigAccess } from "./protocol.ts";
import { flag, object, text } from "./shape.ts";
import { readJson, writeSafely } from "./store.ts";

const parseSaved = object({
  url: text(300),
  hasToken: flag,
});
type Saved = ReturnType<typeof parseSaved>;

export type RepoAccess = { url: string; tokenFile?: string };

/** What this machine needs to read the config repo. Only root can read it. */
export class Access {
  private readonly path: string;
  private readonly tokenPath: string;

  constructor(folder: string) {
    this.path = join(folder, "access.json");
    this.tokenPath = join(folder, "repo-token");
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
  update({ repo }: ConfigAccess): "changed" | "same" | "other repo" {
    const saved = this.read() ?? { url: "", hasToken: false };
    const isOther = Boolean(repo && saved.url && saved.url !== repo.url);
    const next: Saved = {
      ...saved,
      ...(repo &&
        !isOther && { url: repo.url, hasToken: repo.token !== undefined }),
    };
    if (repo && !isOther) {
      if (repo.token === undefined) rmSync(this.tokenPath, { force: true });
      else this.write(this.tokenPath, repo.token);
    }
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
    // The token belongs to the other repo. The den sends the new one with the next connection.
    rmSync(this.tokenPath, { force: true });
    const next: Saved = { url, hasToken: false };
    writeSafely(this.path, JSON.stringify(next));
  }

  forget(): void {
    for (const path of [this.path, this.tokenPath]) {
      rmSync(path, { force: true });
    }
  }

  private read(): Saved | undefined {
    return readJson(this.path, parseSaved);
  }

  private write(path: string, content: string): void {
    if (existsSync(path) && readFileSync(path, "utf8") === content) return;
    writeSafely(path, content);
  }
}
