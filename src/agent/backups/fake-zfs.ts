import type { Run } from "../run.ts";

type Mark = { name: string; guid: string; order: number; content: string };
type Dataset = {
  type: "volume" | "filesystem";
  content: string;
  snapshots: Mark[];
  bookmarks: Mark[];
  properties: Record<string, string>;
  /** What has arrived of an interrupted copy. */
  partial?: { token: string };
};

/** Plays the programs of ZFS in memory, with the rules that make a copy fail. */
export class FakeZfs {
  readonly datasets = new Map<string, Dataset>();
  readonly commands: string[] = [];
  readonly mounts: { source: string; target: string }[] = [];
  /** Datasets that should be mounted. */
  readonly locked: { source: string; target: string }[] = [];
  /** Lets the next copy break off, as when a machine goes down. */
  breaksOff = false;
  isFull = false;
  private count = 0;

  add(name: string, type: Dataset["type"], content = ""): Dataset {
    const dataset: Dataset = {
      ...{ type, content, snapshots: [], bookmarks: [] },
      properties: {},
    };
    this.datasets.set(name, dataset);
    return dataset;
  }

  readonly run: Run = async (command) => {
    const shown = command.join(" ");
    this.commands.push(shown);
    try {
      return { code: 0, out: this.answer(command), error: "" };
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      return { code: 1, out: "", error: text };
    }
  };

  /** All that is on one side, such as "tank/dev@a tank/dev#b". */
  marksOf(name: string): string[] {
    const { snapshots, bookmarks } = this.need(name);
    return [
      ...snapshots.map((one) => `@${one.name}`),
      ...bookmarks.map((one) => `#${one.name}`),
    ];
  }

  private answer(command: string[]): string {
    if (command[0] === "nice") {
      // Two commands with a pipe between them, each word in quotes.
      const [from = "", to = ""] = command.at(-1)!.split(" | ");
      const words = (text: string) => text.slice(1, -1).split("' '");
      return this.copy(words(from), words(to));
    }
    if (command[0] === "findmnt") {
      return JSON.stringify({ filesystems: this.mounts });
    }
    if (command[0] === "mount" || command[0] === "umount") return "";
    const [, verb, ...rest] = command;
    const last = rest.at(-1)!;
    switch (verb) {
      case "snapshot": {
        const [name = "", snapshot = ""] = last.split("@");
        const all = rest.includes("-r")
          ? [...this.datasets.keys()].filter((one) =>
              `${one}/`.startsWith(`${name}/`),
            )
          : [name];
        for (const one of all) {
          const dataset = this.need(one);
          if (dataset.snapshots.some((mark) => mark.name === snapshot)) {
            throw new Error("dataset already exists");
          }
          dataset.snapshots.push({
            ...{ name: snapshot, guid: `${++this.count}` },
            ...{ order: this.count, content: dataset.content },
          });
        }
        return "";
      }
      case "bookmark": {
        const [name = "", snapshot = ""] = rest[0]!.split("@");
        const dataset = this.need(name);
        const mark = dataset.snapshots.find((one) => one.name === snapshot)!;
        dataset.bookmarks.push({ ...mark });
        return "";
      }
      case "destroy": {
        const [, name = "", sign, mark = ""] =
          /^([^@#]+)([@#])(.+)$/.exec(last) ?? [];
        if (!sign) throw new Error("This would destroy a dataset.");
        const list = sign === "@" ? "snapshots" : "bookmarks";
        for (const [one, dataset] of this.datasets) {
          const isMeant =
            one === name || (rest.includes("-r") && one.startsWith(`${name}/`));
          if (!isMeant) continue;
          dataset[list] = dataset[list].filter((each) => each.name !== mark);
        }
        return "";
      }
      case "list": {
        if (last === "name,mountpoint,mounted,canmount") {
          return this.locked
            .map(({ source, target }) => `${source}\t${target}\tno\ton`)
            .join("\n");
        }
        if (last === "snapshot") {
          return [...this.datasets]
            .flatMap(([name, { snapshots }]) =>
              snapshots.map((one) => `${name}@${one.name}`),
            )
            .join("\n");
        }
        const { snapshots, bookmarks } = this.need(last);
        return [
          ...snapshots.map((one) => ({ ...one, sign: "@" })),
          ...bookmarks.map((one) => ({ ...one, sign: "#" })),
        ]
          .sort((a, b) => a.order - b.order)
          .map(({ sign, name, guid }) => `${last}${sign}${name}\t${guid}`)
          .join("\n");
      }
      case "get": {
        const { type, properties, partial } = this.need(last);
        const key = rest.at(-2)!;
        if (key === "type") return type;
        if (key === "receive_resume_token") return partial?.token ?? "-";
        return properties[key] ?? "-";
      }
      case "set": {
        const { properties } = this.need(last);
        for (const one of rest.slice(0, -1)) {
          const [key = "", value = ""] = one.split("=");
          properties[key] = value;
        }
        return "";
      }
      case "create":
        if (!this.datasets.has(last)) this.add(last, "filesystem");
        return "";
      case "rename": {
        const [from = "", to = ""] = rest;
        this.datasets.set(to, this.need(from));
        this.datasets.delete(from);
        return "";
      }
      case "receive": {
        const dataset = this.need(last);
        delete dataset.partial;
        if (dataset.snapshots.length === 0) this.datasets.delete(last);
        return "";
      }
      default:
        throw new Error(`Nobody knows ${verb}.`);
    }
  }

  private copy(from: string[], to: string[]): string {
    const target = to.at(-1)!;
    if (to.includes("-F")) throw new Error("This could destroy something.");
    const token = from.includes("-t") ? from.at(-1)! : undefined;
    const [full = "", since] = token
      ? token.split(" since ")
      : [from.at(-1), from[from.indexOf("-i") + 1]];
    const isWhole = token ? !since : !from.includes("-i");
    const [name = "", snapshot] = full.split("@");
    const source = this.datasets.get(name);
    const mark = source?.snapshots.find((one) => one.name === snapshot);
    if (!source || !mark) throw new Error("dataset does not exist");
    if (this.isFull) throw new Error("cannot receive: out of space");
    let dataset = this.datasets.get(target);
    if (isWhole) {
      if (dataset && !dataset.partial) {
        throw new Error("destination already exists");
      }
      dataset ??= this.add(target, source.type);
    } else {
      const [, sign, base = ""] = /([@#])(.+)$/.exec(since ?? "") ?? [];
      const list = sign === "#" ? source.bookmarks : source.snapshots;
      const known = list.find((one) => one.name === base);
      if (!known) throw new Error("incremental source does not exist");
      const newest = dataset?.snapshots.at(-1);
      if (!dataset || newest?.guid !== known.guid) {
        throw new Error("most recent snapshot does not match");
      }
      if (dataset.content !== newest.content) {
        throw new Error("destination has been modified");
      }
    }
    if (this.breaksOff) {
      this.breaksOff = false;
      dataset.partial = {
        token: isWhole ? full : `${full} since ${since ?? ""}`,
      };
      throw new Error("cannot receive: broken pipe");
    }
    for (const [i, word] of to.entries()) {
      if (word !== "-o") continue;
      const [key = "", value = ""] = to[i + 1]!.split("=");
      dataset.properties[key] = value;
    }
    delete dataset.partial;
    dataset.content = mark.content;
    dataset.snapshots.push({ ...mark });
    return "";
  }

  private need(name: string): Dataset {
    const dataset = this.datasets.get(name);
    if (dataset) return dataset;
    throw new Error(`cannot open '${name}': dataset does not exist`);
  }
}
