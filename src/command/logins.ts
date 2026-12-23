import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { CommandProblem } from "./den-client.ts";

export type Login = {
  address: string;
  key: string;
  /** Where its home den is, which knows the same key. */
  home?: string;
};

/** Where the keys of this computer are. Only its user can read them. */
export function loginsFile(environment = process.env): string {
  const folder =
    process.platform === "win32"
      ? environment.APPDATA
      : environment.XDG_CONFIG_HOME;
  return join(folder || join(homedir(), ".config"), "snakeden", "logins.json");
}

/** The dens that this computer may use. The first one is meant when nobody names another. */
export class Logins {
  constructor(private readonly path: string = loginsFile()) {}

  list(): Login[] {
    let text: string;
    try {
      text = readFileSync(this.path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw new CommandProblem(
        `Couldn't read ${this.path}: ${(error as Error).message}`,
      );
    }
    try {
      return (JSON.parse(text) as { dens: Login[] }).dens.map(
        ({ address, key, home }) => ({
          ...{ address: String(address), key: String(key) },
          ...(home && { home: String(home) }),
        }),
      );
    } catch {
      throw new CommandProblem(
        `${this.path} is damaged. Delete it, and log in again.`,
      );
    }
  }

  /** Throws when a key couldn't be kept here, before anybody has allowed one. */
  prepare(): void {
    const all = this.list();
    this.write(all);
    if (all.length === 0) rmSync(this.path, { force: true });
  }

  /** Puts it first. */
  add(login: Login): void {
    this.write([login, ...this.without(login.address)]);
  }

  /** Remembers what the den says about its home den. */
  setHome(address: string, home: string | undefined): void {
    const all = this.list();
    const login = all.find((one) => one.address === address);
    if (!login || login.home === home) return;
    this.write(
      all.map((one) =>
        one === login
          ? { address, key: login.key, ...(home && { home }) }
          : one,
      ),
    );
  }

  remove(address: string): void {
    const rest = this.without(address);
    if (rest.length > 0) this.write(rest);
    else rmSync(this.path, { force: true });
  }

  private without(address: string): Login[] {
    return this.list().filter((one) => one.address !== address);
  }

  private write(dens: Login[]): void {
    const next = `${this.path}.${process.pid}.tmp`;
    try {
      mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
      writeFileSync(next, `${JSON.stringify({ dens }, null, 2)}\n`, {
        mode: 0o600,
        flag: "wx",
      });
      chmodSync(next, 0o600);
      renameSync(next, this.path);
    } catch (error) {
      rmSync(next, { force: true });
      throw new CommandProblem(
        `Couldn't write ${this.path}: ${(error as Error).message}`,
      );
    }
  }
}
