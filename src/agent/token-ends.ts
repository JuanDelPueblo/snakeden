import { machineFile } from "../config/check-repo.ts";
import { readMachine, registrySecretOf } from "../config/machine.ts";
import { readTokenEnd, type TokenEnd } from "../config/token-end.ts";
import type { MachineFiles } from "./machine-files.ts";

/** Where images need a token of GitHub. */
const githubRegistry = "ghcr.io";
const hour = 60 * 60_000;

/** Knows when the tokens end that only this machine has, because the den can't open its secrets. */
export class TokenEnds {
  private readonly options: TokenEndsOptions;
  private ends: TokenEnd[] = [];
  private asked: { token: string; at: number } | undefined;

  constructor(options: TokenEndsOptions) {
    this.options = options;
  }

  state(): TokenEnd[] {
    return this.ends;
  }

  /** Asks GitHub twice a day, and at once about a new token. */
  async look(): Promise<void> {
    const { toml, secrets } = await this.options.readFiles();
    const { registries } = readMachine(toml, () => {});
    const name = registrySecretOf(githubRegistry);
    const isUsed = registries.some(({ host }) => host === githubRegistry);
    const token = isUsed ? secrets[name] : undefined;
    if (!token) return this.set([]);
    const now = performance.now();
    const { asked } = this;
    const { api = "https://api.github.com", everyMs = 12 * hour } =
      this.options;
    if (asked?.token === token && now - asked.at < everyMs) return;
    const answer = await fetch(`${api}/user`, {
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token}`,
        "user-agent": "SnakeDen",
      },
      signal: AbortSignal.timeout(30_000),
    });
    this.asked = { token, at: now };
    const endsAt = readTokenEnd(answer.headers);
    if (endsAt) this.set([{ name, endsAt }]);
    // GitHub says nothing more about one that has ended, and then the date from before still counts.
    else if (answer.ok || asked?.token !== token) this.set([]);
  }

  private set(ends: TokenEnd[]): void {
    if (Bun.deepEquals(ends, this.ends)) return;
    this.ends = ends;
    this.options.changed();
  }
}

export type TokenEndsOptions = {
  /** Reads machine.toml and the secrets next to it. */
  readFiles: () => Promise<Pick<MachineFiles, "toml" | "secrets">>;
  changed(): void;
  // Only tests change these.
  api?: string;
  everyMs?: number;
};

export const registryTodo = (machine: string) =>
  `Save it in the secrets.env next to ${machine}/${machineFile}, or this machine can't download private images anymore.`;
