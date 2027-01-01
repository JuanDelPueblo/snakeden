// A Debian for tests. The service reads it with the updater of a real one, and this file plays apt and the
// script that keeps older systems. What waits and what is kept exists in one file, so the test and the
// service see the same machine.
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { Run } from "./run.ts";
import type { Step } from "./system.ts";

export type FakePackage = {
  name: string;
  from: string;
  to: string;
  isSecurity?: boolean;
};

type State = {
  starts: number;
  waiting: FakePackage[];
  /** The systems from before each update, oldest first, with what it had still to install. */
  kept: { id: string; at: string; waiting: FakePackage[] }[];
  /** The one that runs after the next restart. */
  back?: string;
};

const list = "var/lib/apt/lists/deb.debian.org_dists_trixie_InRelease";
const needsRestart = "run/reboot-required";

export class FakeDebian {
  private readonly file: string;

  constructor(private readonly root: string) {
    this.file = join(root, "debian.json");
  }

  get state(): State {
    return existsSync(this.file)
      ? JSON.parse(readFileSync(this.file, "utf8"))
      : { starts: 1, waiting: [], kept: [] };
  }

  private save(state: State): void {
    mkdirSync(this.root, { recursive: true });
    writeFileSync(this.file, JSON.stringify(state));
  }

  private put(path: string, content: string): void {
    mkdirSync(dirname(join(this.root, path)), { recursive: true });
    writeFileSync(join(this.root, path), content);
  }

  /** What is there before the service starts. Debian has fetched its list of packages today. */
  setUp(): void {
    // Without a new list, the den would say that newer updates can be missing.
    rmSync(join(this.root, dirname(list)), { recursive: true, force: true });
    this.put(list, "");
    this.put("var/lib/dpkg/status", "");
    // Only a machine with this script keeps older systems.
    this.put("usr/local/lib/snakeden/system", "");
  }

  /** Debian fetches a list in which these packages are newer. */
  offer(waiting: FakePackage[]): void {
    this.save({ ...this.state, waiting });
    this.put(`${dirname(list)}/${Date.now()}_InRelease`, "");
  }

  /** What a restart of the machine does. */
  restart(): void {
    const { back, ...state } = this.state;
    const index = state.kept.findIndex(({ id }) => id === back);
    const found = state.kept[index];
    this.save({
      ...state,
      starts: state.starts + 1,
      ...(found && {
        waiting: found.waiting,
        kept: state.kept.slice(0, index),
      }),
    });
    rmSync(join(this.root, needsRestart), { force: true });
  }

  run: Run = async (command) => {
    const ok = (out = "") => ({ code: 0, out, error: "" });
    const { waiting, kept, ...state } = this.state;
    if (command[0] === "apt-get") {
      return ok(
        waiting
          .map(
            ({ name, from, to, isSecurity }) =>
              `Inst ${name} [${from}] (${to} ${isSecurity ? "Debian-Security:13/stable-security" : "Debian:13/stable"} [amd64])\n`,
          )
          .join(""),
      );
    }
    const [program = "", what, id = ""] = command;
    if (program.endsWith("snakeden/system")) {
      if (what === "list") {
        return ok(
          kept.map(({ id, at }) => `${id}\t${at}\t6.12\tupdate\n`).join(""),
        );
      }
      if (what === "kernel") return ok();
      if (what === "back") {
        this.save({ ...state, waiting, kept, back: id });
        this.put(needsRestart, "");
        return ok();
      }
    }
    return { code: 1, out: "", error: `${command.join(" ")} isn't here.` };
  };

  /** What SnakeDen's own command for apt does. */
  installUpdates = async (step: Step): Promise<void> => {
    step("Installing updates");
    const state = this.state;
    const at = new Date().toISOString().slice(0, 16).replace("T", " ");
    const when = new Date().toLocaleString("sv-SE").replace(" ", "  ");
    const changed = state.waiting
      .map(({ name, from, to }) => `${name}:amd64 (${from}, ${to})`)
      .join(", ");
    mkdirSync(join(this.root, "var/log/apt"), { recursive: true });
    appendFileSync(
      join(this.root, "var/log/apt/history.log"),
      `\nStart-Date: ${when}\nCommandline: apt-get -o APT::Get::AutomaticRemove=false upgrade\nUpgrade: ${changed}\nEnd-Date: ${when}\n`,
    );
    this.put("var/lib/dpkg/status", changed);
    this.put(needsRestart, "");
    const id = String(state.starts * 100 + state.kept.length + 1);
    this.save({
      ...state,
      waiting: [],
      kept: [...state.kept, { id, at, waiting: state.waiting }],
    });
  };
}
