import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { readMachine } from "../../config/machine.ts";
import type { Run } from "../run.ts";
import { type Paths, putFile, systemPaths } from "./files.ts";
import type { Instance } from "./incus.ts";
import { fileOf, lastingFolder, networkProfiles } from "./network.ts";
import {
  createMachineSettings,
  type MachineSettingsOptions,
} from "./settings.ts";

type Answer = { code: number; out: string; error: string };
const good = (out = ""): Answer => ({ code: 0, out, error: "" });
const bad = (error: string, code = 1): Answer => ({ code, out: "", error });

export type FakeDataset = {
  type?: "volume";
  isMounted?: boolean;
  /** The key of a locked one is not known to the machine. */
  isLocked?: boolean;
  keyOf?: string;
  canMount?: "noauto" | "off";
  /** The disk that it's a copy of. */
  copyOf?: string;
  /** Of a volume, in bytes. */
  size?: number;
  /** Until it's complete, as the agent says. */
  isUnfinished?: boolean;
  /** It's being made what it was. */
  isHalf?: boolean;
};
type FakeSnapshot = {
  /** Of the disk of a VM, with the reason. */
  saved?: string;
  schedule?: string;
  source?: string;
  clones?: string;
  holds?: string;
};

/** The programs that change nothing. A kill in one of them leaves nothing behind. */
const readers =
  /^(realpath|getent|upsc|journalctl|testparm|ip -json|ping|find|qemu-img info|systemctl show|zfs (list|get)|zpool (get|status|import)|nft --check|pdbedit --list|nmcli --terse)/;

/**
 * Debian changes the network on trial. Here, such a change counts as kept as soon as it works. When it
 * doesn't, the files are as before. What else Debian changes has its own tests.
 */
const pending = {
  async change(
    _titles: string[],
    paths: string[],
    work: () => Promise<void>,
    load: () => Promise<void>,
  ) {
    const before = paths.map((path) => ({
      path,
      content: existsSync(path) ? readFileSync(path, "utf8") : undefined,
    }));
    try {
      await work();
      await load();
    } catch (error) {
      for (const { path, content } of before) {
        if (content === undefined) rmSync(path, { force: true });
        else writeFileSync(path, content);
      }
      await load();
      throw error;
    }
  },
};
const changer = {
  trial: () => undefined,
  pending,
} as unknown as NonNullable<MachineSettingsOptions["debian"]["changer"]>;

/** What ZFS makes when nobody says something else. */
const volumeBlock = 16 * 1024;
const oddSize = (name: string) =>
  `cannot create '${name}': volume size must be a multiple of volume block size`;

/** A machine whose programs exist only in memory. Its files are in a folder. */
export class TestMachine {
  readonly paths: Paths;
  toml = "";
  secrets: Record<string, string> = {};
  isDenThere = true;
  /** Whether the network is as machine.toml says already. */
  hasNetwork = true;
  time = new Date("2026-03-01T12:00:00Z");

  users = [
    "root:x:0:0:Super User:/root:/bin/bash",
    `nut:x:57:${process.getgid!()}:::/bin/false`,
  ];
  groups = ["root:x:0:"];
  units = new Map<string, { runs: boolean; starts: boolean }>();
  /** What the services have read from their files, which isn't what is written there now. */
  loaded: Record<string, string | undefined> = {};
  passwords = new Map<string, string>();
  pools = new Map<string, Map<string, string>>();
  datasets = new Map<string, FakeDataset>();
  snapshots = new Map<string, FakeSnapshot>();
  scrubbed: string[] = [];
  /** Who has shares open, by the process of Samba that serves them. */
  readonly sharesOpen = new Map<string, string>();
  /** The shares that had to be opened again, with the process. */
  closed: string[] = [];
  journal: Record<string, unknown>[] = [];
  ups = "";
  /** The names of the programs that fail, with what they say. */
  broken = new Map<string, string>();

  activeProfiles = ["installed"];
  /** Whether a router or somebody else at this address answers. */
  answering = (address: string): boolean => address === "192.0.2.1";
  /** What is on a bridge without NetworkManager, such as VMs. */
  ports = new Map<string, { bridge?: string }>();
  checkpoint: { profiles: string[] } | undefined;
  instances = new Map<string, Instance>();
  storagePools = new Set<string>();
  /** What was asked of Incus, except for questions. */
  incusChanges: string[] = [];
  /** How large a disk each image needs, in bytes. */
  imageSize = 3 * 2 ** 30;
  /** Where each VM is, as its neighbours know. */
  addresses = new Map<string, string>();
  /** Whether the agent of Incus runs in the VMs. */
  hasTools = false;
  private readonly consoles = new Set<{ close(): void }>();
  /** What the consoles have heard. */
  typed: string[] = [];
  refusesToStop = false;
  /** Two VMs ran on one disk at the same time, which destroys it. */
  sharedDisk = false;

  /** Every call that changes something. */
  calls: string[] = [];
  private killAt: { call: number; when: "before" | "after" } | undefined;
  private wasKilled = false;
  private killed = Promise.withResolvers<void>();
  private server;

  constructor(readonly folder = mkdtempSync(join(tmpdir(), "machine-"))) {
    this.paths = {
      ...systemPaths,
      data: join(folder, "data"),
      etc: join(folder, "etc"),
      untouched: join(folder, "untouched"),
      run: join(folder, "run"),
      sys: join(folder, "sys"),
      dev: join(folder, "dev"),
      mnt: join(folder, "mnt"),
      incus: join(folder, "incus.sock"),
      dkms: join(folder, "dkms"),
      modules: join(folder, "modules"),
      helpers: join(folder, "helpers"),
      letBridgeThrough: [join(folder, "helpers/pools"), "bridge"],
    };
    for (const path of ["etc/samba", "etc/nut", "etc/exports.d", "mnt"]) {
      mkdirSync(join(folder, path), { recursive: true });
    }
    const { etc } = this.paths;
    writeFileSync(
      join(etc, "samba/smb.conf"),
      `[global]\n  include = ${join(etc, "samba/shares.conf")}\n`,
    );
    writeFileSync(
      join(etc, "samba/shares.conf"),
      "# Shares of this machine.\n",
    );
    // It stays behind when the process was killed.
    rmSync(this.paths.incus, { force: true });
    this.server = Bun.serve<{ isControl: boolean }>({
      unix: this.paths.incus,
      fetch: (request, server) => {
        const { pathname, searchParams } = new URL(request.url);
        if (!pathname.endsWith("/websocket")) return this.answerIncus(request);
        const isControl = searchParams.get("secret") === "secret-control";
        server.upgrade(request, { data: { isControl } });
        return undefined;
      },
      websocket: {
        open: (socket) => {
          this.consoles.add(socket);
          if (!socket.data.isControl) socket.send(Buffer.from("login: "));
        },
        close: (socket) => void this.consoles.delete(socket),
        message: (socket, message) => {
          this.typed.push(String(message));
          if (!socket.data.isControl) socket.send(Buffer.from(message));
        },
      },
    });
  }

  async remove() {
    if (this.sharedDisk) throw new Error("Two VMs ran on the same disk.");
    // An agent that was killed must not hear anything any more, not even that Incus is gone.
    if (this.wasKilled) this.server.unref();
    else await this.server.stop(true);
    rmSync(this.folder, { recursive: true, force: true });
  }

  /** A pool that is open, with a folder for each of its datasets. */
  addPool(name: string, datasets: Record<string, FakeDataset> = {}) {
    this.pools.set(
      name,
      new Map([
        ["altroot", "/mnt"],
        ["cachefile", "-"],
        ["compatibility", "openzfs-2.3-linux"],
        ["feature@block_cloning_endian", "disabled"],
      ]),
    );
    const all: Record<string, FakeDataset> = { [name]: {}, ...datasets };
    for (const [path, dataset] of Object.entries(all)) {
      this.datasets.set(path, { isMounted: true, ...dataset });
      if (dataset.type) {
        this.makeVolume(path);
      } else mkdirSync(join(this.paths.mnt, path), { recursive: true });
    }
  }

  private devices = 0;
  private placeOf = (volume: string) => join(this.paths.dev, "zvol", volume);

  /** A device with a number, and the link to it that udev makes. */
  private makeVolume(path: string) {
    const link = this.placeOf(path);
    mkdirSync(dirname(link), { recursive: true });
    const device = join(this.paths.dev, `zd${16 * this.devices++}`);
    writeFileSync(device, "");
    rmSync(link, { force: true });
    symlinkSync(device, link);
  }

  /** The agent, as it is after its start. */
  settings(options: Partial<MachineSettingsOptions> = {}) {
    const {
      readConfig = async () => ({ toml: this.toml, secrets: this.secrets }),
      ...rest
    } = options;
    return createMachineSettings({
      readConfig: async () => {
        const config = await readConfig();
        this.haveNetwork(config.toml);
        return config;
      },
      reachDen: async () => this.isDenThere,
      patienceMs: 50,
      pauseMs: 10,
      run: this.run,
      paths: this.paths,
      now: () => this.time,
      debian: {
        root: this.folder,
        changer,
        parts: async () => ({ found: new Map(), waiting: new Set() }),
      },
      ...rest,
    });
  }

  /** Debian changes the network on trial, which other tests have. So it's as machine.toml says already. */
  private haveNetwork(toml: string) {
    let network;
    try {
      ({ network } = readMachine(toml, () => {}));
    } catch {
      return;
    }
    if (!network || !this.hasNetwork) return;
    const profiles = networkProfiles(network, "02:00:00:00:00:01");
    const folder = lastingFolder(this.paths);
    rmSync(folder, { recursive: true, force: true });
    mkdirSync(folder, { recursive: true });
    for (const profile of profiles) putFile(fileOf(folder, profile));
    this.activeProfiles = profiles.map(({ uuid }) => uuid);
  }

  file = (path: string) => {
    const place = join(this.folder, path);
    return existsSync(place) ? readFileSync(place, "utf8") : undefined;
  };

  /**
   * The agent is killed at this change: nothing that it asks for afterwards is ever answered. Resolves
   * when that has happened.
   */
  killAtChange(call: number, when: "before" | "after"): Promise<void> {
    this.calls = [];
    this.wasKilled = true;
    this.killAt = { call, when };
    this.killed = Promise.withResolvers();
    return this.killed.promise;
  }
  reviveAfterKill() {
    this.killAt = undefined;
    this.calls = [];
  }

  private async withKill<T>(what: string, work: () => T): Promise<T> {
    const forever = () => new Promise<never>(() => {});
    const { killAt } = this;
    this.calls.push(what);
    const position = this.calls.length - 1;
    if (killAt && position > killAt.call) return await forever();
    if (killAt?.call === position && killAt.when === "before") {
      this.killed.resolve();
      return await forever();
    }
    const result = work();
    if (killAt?.call === position) {
      this.killed.resolve();
      return await forever();
    }
    return result;
  }

  run: Run = async (command, options) => {
    const words = command.map((word) => word.replaceAll(this.folder, ""));
    const text = words.join(" ");
    const answer = () => this.answer(command, options?.input);
    if (readers.test(text)) {
      const isDead = this.killAt && this.calls.length > this.killAt.call;
      return isDead ? await new Promise<never>(() => {}) : answer();
    }
    return await this.withKill(text, answer);
  };

  private answer([program = "", ...rest]: string[], input = ""): Answer {
    const complaint =
      this.broken.get(program) ?? this.broken.get(`${program} ${rest[0]}`);
    if (complaint !== undefined) return bad(complaint);
    const after = (name: string) => rest[rest.indexOf(name) + 1] ?? "";
    const last = rest.at(-1) ?? "";
    // The script that puts the profiles of the network in use.
    if (program.endsWith("helpers/network")) {
      this.useProfiles();
      return good();
    }
    switch (program) {
      case "getent": {
        const rows = rest[0] === "passwd" ? this.users : this.groups;
        const found = rows.filter(
          (row) => !rest[1] || row.startsWith(`${rest[1]}:`),
        );
        return found.length > 0 ? good(`${found.join("\n")}\n`) : bad("", 2);
      }
      case "find": {
        const { stdout } = Bun.spawnSync([program, ...rest]);
        return good(stdout.toString());
      }
      case "install":
        mkdirSync(last);
        return good();
      case "qemu-img": {
        if (rest[0] === "info") {
          return good(JSON.stringify({ "virtual-size": this.imageSize }));
        }
        const volume = last.split("/dev/zvol/")[1]!;
        if (!this.datasets.has(volume)) return bad("No such device");
        writeFileSync(last, readFileSync(rest.at(-2)!));
        return good();
      }
      case "realpath": {
        const { exitCode, stdout, stderr } = Bun.spawnSync([program, ...rest]);
        const [out, error] = [stdout.toString(), stderr.toString()];
        return { code: exitCode ?? 1, out, error };
      }
      case "groupadd":
        if (this.groups.some((row) => row.startsWith(`${last}:`))) {
          return bad(`groupadd: group '${last}' already exists`, 9);
        }
        this.groups.push(`${last}:x:${after("--gid")}:`);
        return good();
      case "useradd":
        if (this.users.some((row) => row.startsWith(`${last}:`))) {
          return bad(`useradd: user '${last}' already exists`, 9);
        }
        if (!this.groups.some((row) => row.startsWith(`${after("--gid")}:`))) {
          return bad(`useradd: group '${after("--gid")}' does not exist`, 6);
        }
        this.users.push(
          `${last}:x:${after("--uid")}:${this.gidOf(after("--gid"))}:${after("--comment")}:/:/usr/sbin/nologin`,
        );
        this.joinGroups(
          last,
          rest.includes("--groups") ? after("--groups") : "",
        );
        return good();
      case "usermod":
        this.users = this.users.map((row) => {
          const parts = row.split(":");
          if (parts[0] === last) parts[3] = this.gidOf(after("--gid"));
          return parts.join(":");
        });
        this.joinGroups(last, after("--groups"));
        return good();
      case "systemctl":
        return this.systemctl(rest);
      case "nft":
      case "smbcontrol":
        if (rest[1] === "close-share") {
          this.closed.push(`${rest[2]} for ${rest[0]}`);
        }
        return good();
      case "smbstatus": {
        const user = last.replace("--user=", "");
        const rows = [...this.sharesOpen].filter(([, one]) => one === user);
        return good(
          [
            "\nSamba version 4.21.3",
            "PID     Username     Group        Machine            Protocol Version",
            "-".repeat(80),
            ...rows.map(
              ([id, one]) => `${id}    ${one}    family    192.0.2.30`,
            ),
          ].join("\n"),
        );
      }
      case "testparm":
        return good(
          readFileSync(
            /include = (.*)/.exec(readFileSync(last, "utf8"))![1]!,
            "utf8",
          ),
        );
      case "pdbedit": {
        const user = last.replace("--user=", "");
        if (rest[0] === "--delete")
          return this.passwords.delete(user)
            ? good()
            : bad("Username not found!");
        return good(
          [...this.passwords]
            .map(
              ([name, hash]) => `${name}:1000:X:${hash}:[U          ]:LCT-0:\n`,
            )
            .join(""),
        );
      }
      case "smbpasswd": {
        if (rest[0] === "-e") return good();
        const [password = "", again] = input.split("\n");
        if (password !== again) return bad("Mismatch");
        const hash = new Bun.CryptoHasher("md4")
          .update(Buffer.from(password, "utf16le"))
          .digest("hex");
        this.passwords.set(last, hash.toUpperCase());
        return good();
      }
      case "exportfs":
        this.load("nfs-server.service");
        return good();
      case "zpool":
        return this.zpool(rest);
      case "zfs":
        return this.zfs(rest);
      case "ip":
        if (rest[1] === "set") {
          const port = this.ports.get(after("dev"));
          if (port) port.bridge = after("master");
          return good();
        }
        return good(
          JSON.stringify(
            rest.includes("link")
              ? this.links()
              : [{ dev: "enp1s0", gateway: "192.0.2.1" }],
          ),
        );
      case "ping":
        return this.answering(last) ? good() : bad("");
      case "nmcli":
        return this.nmcli(rest);
      case "busctl":
        return this.busctl(rest);
      case "journalctl": {
        const cursor = rest
          .find((one) => one.startsWith("--after-cursor="))
          ?.slice("--after-cursor=".length);
        const at = this.journal.findIndex((one) => one.__CURSOR === cursor);
        return good(
          this.journal
            .slice(at + 1)
            .map((one) => `${JSON.stringify(one)}\n`)
            .join(""),
        );
      }
      case "dpkg-query":
        return good("network-manager\tinstalled\t\n");
      case "upsc":
        return this.ups ? good(this.ups) : bad("Error: Connection failure");
    }
    throw new Error(`The test machine doesn't know ${program}.`);
  }

  private gidOf = (name: string) =>
    this.groups.find((row) => row.startsWith(`${name}:`))!.split(":")[2]!;

  private joinGroups(user: string, groups: string) {
    const wanted = groups.split(",").filter(Boolean);
    this.groups = this.groups.map((row) => {
      const [name = "", x, gid, members = ""] = row.split(":");
      const others = members.split(",").filter((one) => one && one !== user);
      if (wanted.includes(name)) others.push(user);
      return [name, x, gid, others.join(",")].join(":");
    });
  }

  /** A service reads its file when it starts, and when somebody tells it to. */
  private load(unit: string) {
    const files: Record<string, string> = {
      "smbd.service": "etc/samba/shares.conf",
      "nut.target": "etc/nut/upssched.conf",
      "nfs-server.service": "etc/exports.d/snakeden.exports",
    };
    const file = files[unit];
    if (file) this.loaded[file] = this.file(file);
  }

  private systemctl([action, ...rest]: string[]): Answer {
    const units = rest.filter((word) => !word.startsWith("-"));
    if (action === "show") {
      const { runs, starts } = this.units.get(units[0]!) ?? {
        runs: false,
        starts: false,
      };
      return good(
        `ActiveState=${runs ? "active" : "inactive"}\nUnitFileState=${starts ? "enabled" : "disabled"}\n`,
      );
    }
    for (const unit of units) {
      // This one does its work and ends.
      if (unit === "nut-driver-enumerator.service") continue;
      if (action === "enable")
        this.units.set(unit, { runs: true, starts: true });
      else if (action === "disable")
        this.units.set(unit, { runs: false, starts: false });
      this.load(unit);
    }
    return good();
  }

  private zpool([action, ...rest]: string[]): Answer {
    const last = rest.at(-1)!;
    if (action === "get") {
      return good(
        [...this.pools]
          .flatMap(([pool, values]) =>
            [...values].map(([key, value]) => `${pool}\t${key}\t${value}\n`),
          )
          .join(""),
      );
    }
    if (action === "set") {
      const [key = "", value = ""] = rest[0]!.split("=");
      this.pools.get(last)!.set(key, value);
    } else if (action === "scrub") this.scrubbed.push(last);
    else if (action === "status") {
      return good(
        JSON.stringify({
          pools: Object.fromEntries(
            [...this.pools.keys()].map((name) => [name, { state: "ONLINE" }]),
          ),
        }),
      );
    }
    return action === "import" ? bad("no pools available to import") : good();
  }

  private zfs([action, ...rest]: string[]): Answer {
    const last = rest.at(-1)!;
    switch (action) {
      case "list":
        if (rest.includes("snapshot")) {
          return this.snapshots.has(last)
            ? good(`${last}\n`)
            : bad("dataset does not exist");
        }
        if (rest.includes("name,available")) {
          return good(
            [...this.pools.keys()]
              .map((name) => `${name}\t${500 * 2 ** 30}\n`)
              .join(""),
          );
        }
        return good(
          [...this.datasets]
            .map(([name, { type, isMounted, isLocked, keyOf, canMount }]) =>
              [
                name,
                type ?? "filesystem",
                type ? "-" : `/mnt/${name}`,
                type ? "-" : isMounted ? "yes" : "no",
                type ? "-" : (canMount ?? "on"),
                keyOf ? (isLocked ? "unavailable" : "available") : "-",
                keyOf ?? "-",
              ].join("\t"),
            )
            .join("\n"),
        );
      case "get":
        if (rest.includes("snakeden:saved")) {
          return good(
            [...this.snapshots]
              .filter(([name]) => rest.includes(name.split("@")[0]!))
              .map(([name, { saved = "-" }]) => `${name}\t${saved}\n`)
              .join(""),
          );
        }
        if (rest.includes("volsize")) {
          const { size } = this.datasets.get(last) ?? {};
          return good(`${size ?? 32 * 2 ** 30}\n`);
        }
        if (rest.includes("snakeden:unfinished")) {
          return good(this.datasets.get(last)?.isUnfinished ? "yes\n" : "-\n");
        }
        if (rest.includes("snakeden:copy-of")) {
          return good(
            [...this.datasets]
              .filter(([name]) => name === last || name.startsWith(`${last}/`))
              .map(([name, { copyOf = "-" }]) => `${name}\t${copyOf}\n`)
              .join(""),
          );
        }
        return good(
          [...this.snapshots]
            .filter(
              ([name]) =>
                name.startsWith(`${last}@`) ||
                (rest.includes("-r") && name.startsWith(`${last}/`)),
            )
            .flatMap(
              ([
                name,
                { schedule, source = "local", clones = "", holds = "0" },
              ]) => [
                `${name}\tsnakeden:schedule\t${schedule ?? "-"}\t${schedule ? source : "-"}`,
                `${name}\tclones\t${clones}\t-`,
                `${name}\tuserrefs\t${holds}\t-`,
              ],
            )
            .join("\n"),
        );
      case "snapshot": {
        const names = rest.filter((one) => one.includes("@"));
        const taken = names.find((one) => this.snapshots.has(one));
        if (taken)
          return bad(
            `cannot create snapshot '${taken}': dataset already exists`,
          );
        const [property, value] = rest[rest.indexOf("-o") + 1]!.split("=");
        if (property === "snakeden:saved") {
          this.snapshots.set(last, { saved: value });
          const content = readFileSync(this.placeOf(last.split("@")[0]!));
          writeFileSync(`${this.placeOf(last)}.hidden`, content);
          return good();
        }
        for (const one of names) this.snapshots.set(one, { schedule: value });
        return good();
      }
      case "set":
        if (rest[0] === "snakeden:half=yes") {
          this.datasets.get(last)!.isHalf = true;
          return good();
        }
        if (rest[0] === "snapdev=visible") {
          for (const name of this.snapshots.keys()) {
            const place = this.placeOf(name);
            if (!name.startsWith(`${last}@`)) continue;
            if (!existsSync(`${place}.hidden`)) continue;
            writeFileSync(place, readFileSync(`${place}.hidden`));
          }
          return good();
        }
        {
          const size = Number(rest[0]!.split("=")[1]);
          if (!(size % volumeBlock === 0)) return bad(oddSize(last));
          this.datasets.get(last)!.size = size;
        }
        return good();
      case "inherit":
        if (rest[0] === "snapdev") return good();
        if (rest[0] === "snakeden:half") {
          delete this.datasets.get(last)!.isHalf;
          return good();
        }
        delete this.datasets.get(last)!.isUnfinished;
        return good();
      case "rename": {
        const [from = ""] = rest;
        if (existsSync(this.placeOf(last))) {
          return bad(`cannot rename to '${last}': dataset already exists`);
        }
        this.datasets.set(last, this.datasets.get(from)!);
        this.datasets.delete(from);
        renameSync(this.placeOf(from), this.placeOf(last));
        return good();
      }
      case "destroy":
        if (this.datasets.get(last)?.type) {
          const own = [...this.snapshots.keys()].filter((one) =>
            one.startsWith(`${last}@`),
          );
          if (own.length > 0 && !rest.includes("-r")) {
            return bad(`cannot destroy '${last}': volume has children`);
          }
          const isOpen = [...this.instances.values()].some(
            ({ status, devices }) =>
              status !== "Stopped" &&
              Object.values(devices).some(
                ({ source }) => source === `/dev/zvol/${last}`,
              ),
          );
          if (isOpen) return bad(`cannot destroy '${last}': dataset is busy`);
          for (const one of own) this.snapshots.delete(one);
          this.datasets.delete(last);
          rmSync(this.placeOf(last));
          return good();
        }
        if (rest.length > 1 || !last.includes("@"))
          throw new Error(`Destroyed ${rest.join(" ")}`);
        if (this.snapshots.get(last)?.clones)
          return bad("snapshot has dependent clones");
        this.snapshots.delete(last);
        return good();
      case "create":
      case "clone": {
        const above = last.split("/").slice(0, -1);
        for (let i = 1; i <= above.length; i++) {
          const parent = above.slice(0, i).join("/");
          if (this.datasets.has(parent)) continue;
          if (!rest.includes("-p")) {
            return bad(`cannot create '${last}': parent does not exist`);
          }
          // As the real one: it's mounted, over whatever is in the folder with its name.
          this.datasets.set(parent, { isMounted: true });
        }
        if (rest.includes("-V")) {
          const size = Number(rest[rest.indexOf("-V") + 1]);
          if (!(size % volumeBlock === 0)) return bad(oddSize(last));
          this.datasets.set(last, {
            type: "volume",
            size,
            isUnfinished: rest.includes("snakeden:unfinished=yes"),
          });
          this.makeVolume(last);
          return good();
        }
        if (action === "create") {
          const isOff = rest.includes("canmount=off");
          this.datasets.set(
            last,
            isOff ? { canMount: "off", isMounted: false } : { isMounted: true },
          );
          return good();
        }
        this.datasets.set(last, { type: "volume" });
        this.makeVolume(last);
        return good();
      }
      case "load-key":
        for (const dataset of this.datasets.values()) {
          if (dataset.keyOf === last) dataset.isLocked = false;
        }
        return good();
      case "mount":
        this.datasets.get(last)!.isMounted = true;
        return good();
    }
    return bad(`unrecognized command '${action}'`);
  }

  // NetworkManager

  private profilesIn(base: string): { uuid: string; file: string }[] {
    const folder = join(base, "NetworkManager/system-connections");
    if (!existsSync(folder)) return [];
    return readdirSync(folder).map((file) => ({
      file: join(folder, file),
      uuid: /^uuid=(.*)$/m.exec(readFileSync(join(folder, file), "utf8"))![1]!,
    }));
  }

  /** The bridge of the profiles that are used now. */
  private bridge(): string | undefined {
    const files = [this.paths.run, this.paths.etc].flatMap((base) =>
      this.profilesIn(base),
    );
    for (const { uuid, file } of files) {
      if (!this.activeProfiles.includes(uuid)) continue;
      const name = /^interface-name=(.*)$/m.exec(readFileSync(file, "utf8"));
      if (name) return name[1];
    }
    return undefined;
  }

  private links() {
    const bridge = this.bridge();
    const kind = (info_kind: string) => ({ linkinfo: { info_kind } });
    const address = "02:00:00:00:00:01";
    const link_type = "ether";
    return [
      { ifname: "lo", link_type: "loopback" },
      { ifname: "enp1s0", link_type, address, master: bridge },
      {
        ifname: "docker0",
        link_type,
        address: "02:00:00:00:00:02",
        ...kind("bridge"),
      },
      ...(bridge
        ? [{ ifname: bridge, link_type, address, ...kind("bridge") }]
        : []),
      ...[...this.ports].map(([ifname, port]) => ({
        ...{ ifname, link_type, address: "fe:00:00:00:00:01" },
        ...{ master: port.bridge, ...kind("tun") },
      })),
    ];
  }

  /** NetworkManager sets the bridge up, and takes off whatever isn't its own. */
  private setUp(profiles: string[]) {
    this.activeProfiles = profiles;
    for (const port of this.ports.values()) port.bridge = undefined;
  }

  private nmcli(rest: string[]): Answer {
    if (rest.includes("--active"))
      return good(`${this.activeProfiles.join("\n")}\n`);
    if (rest.includes("reload") || rest.includes("load")) return good();
    const uuid = rest.at(-1)!;
    const known = [
      ...this.profilesIn(this.paths.run),
      ...this.profilesIn(this.paths.etc),
    ];
    const wanted = known.find((one) => one.uuid === uuid);
    if (!wanted) return bad("Error: unknown connection");
    const controller = /^controller=(.*)$/m.exec(
      readFileSync(wanted.file, "utf8"),
    )?.[1];
    this.setUp([uuid, ...(controller ? [controller] : [])]);
    return good();
  }

  private busctl(rest: string[]): Answer {
    if (rest.includes("CheckpointCreate")) {
      this.checkpoint = { profiles: this.activeProfiles };
      return good(
        '{"type":"o","data":["/org/freedesktop/NetworkManager/Checkpoint/1"]}',
      );
    }
    if (!this.checkpoint)
      return bad("Call failed: No checkpoint with that path");
    if (rest.includes("CheckpointRollback")) this.goBackAlone();
    this.checkpoint = undefined;
    return good();
  }

  /** What NetworkManager does by itself when the time of a trial is over. */
  goBackAlone() {
    if (!this.checkpoint) return;
    this.setUp(this.checkpoint.profiles);
    this.checkpoint = undefined;
    for (const { file } of this.profilesIn(this.paths.run)) rmSync(file);
  }

  /** Those in /etc, or else what the installer of Debian had. */
  private useProfiles() {
    const files = this.profilesIn(this.paths.etc);
    const main = files.find(
      ({ file }) => !basename(file).startsWith("snakeden-lan-port"),
    );
    this.setUp(main ? files.map(({ uuid }) => uuid) : ["installed"]);
  }

  /** The machine starts again. What is in memory and in /run is gone. */
  reboot() {
    this.checkpoint = undefined;
    rmSync(this.paths.run, { recursive: true, force: true });
    this.useProfiles();
    for (const [name, unit] of this.units) {
      unit.runs = unit.starts;
      if (unit.runs) this.load(name);
    }
    for (const dataset of this.datasets.values()) {
      if (!dataset.keyOf) continue;
      Object.assign(dataset, { isLocked: true, isMounted: false });
    }
    for (const instance of this.instances.values()) {
      instance.status =
        instance.config["boot.autostart"] === "true" ? "Running" : "Stopped";
    }
  }

  // Incus

  private async answerIncus(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    const sync = (metadata: unknown) =>
      Response.json({ type: "sync", metadata });
    const missing = () =>
      Response.json(
        { type: "error", error: "Instance not found", error_code: 404 },
        { status: 404 },
      );
    if (request.method === "GET") {
      if (pathname === "/1.0/instances")
        return sync([...this.instances.values()]);
      if (pathname.startsWith("/1.0/storage-pools/")) {
        return this.storagePools.has(basename(pathname)) ? sync({}) : missing();
      }
      if (pathname.startsWith("/1.0/operations/")) {
        const error = decodeURIComponent(pathname.split("/")[3]!).slice(3);
        return sync(
          error ? { status_code: 400, err: error } : { status_code: 200 },
        );
      }
      if (pathname.endsWith("/state")) {
        const name = pathname.split("/")[3]!;
        const address = this.addresses.get(name);
        const { lan } = this.instances.get(name)?.devices ?? {};
        const one = { family: "inet", address, scope: "global" };
        const own = {
          ...{ hwaddr: lan?.hwaddr, state: "up" },
          addresses: address ? [one] : [],
        };
        // Without its agent in the VM, Incus only knows the card.
        if (!this.hasTools) {
          return sync({
            // The process of the test stands for that of the VM.
            ...{ pid: process.pid, processes: -1 },
            network: { lan: own },
          });
        }
        const lo = { family: "inet", address: "127.0.0.1", scope: "local" };
        const tailscale = {
          addresses: [{ ...one, address: "100.101.102.103" }],
        };
        return sync({
          ...{ pid: process.pid, processes: 90 },
          network: {
            tailscale0: tailscale,
            ...{ enp5s0: own, lo: { addresses: [lo] } },
          },
        });
      }
      const instance = this.instances.get(basename(pathname));
      return instance ? sync(instance) : missing();
    }
    if (pathname.endsWith("/console")) {
      const { force } = (await request.json()) as { force?: boolean };
      // Whoever has the only line keeps it, or loses it.
      if (this.consoles.size > 0 && !force) {
        return Response.json({
          ...{ type: "error", error_code: 400 },
          error:
            "This console is already connected. Force is required to take it over.",
        });
      }
      for (const socket of this.consoles) socket.close();
      this.consoles.clear();
      const fds = { "0": "secret-text", control: "secret-control" };
      return Response.json({
        type: "async",
        metadata: { id: "console", metadata: { fds } },
        operation: "/1.0/operations/console",
      });
    }
    const body = (await request.json().catch(() => ({}))) as Record<
      string,
      unknown
    >;
    if (request.method === "DELETE") body.action = "delete";
    const words =
      pathname.replace("/1.0/", "") + (body.action ? ` ${body.action}` : "");
    const error = await this.withKill(`incus ${words}`, () => {
      this.incusChanges.push(words);
      return this.changeIncus(pathname, body);
    });
    return Response.json({
      type: "async",
      metadata: { id: encodeURIComponent(`op ${error ?? ""}`) },
      operation: "/1.0/operations/1",
    });
  }

  /** Also a stopped one counts, as in nic_bridged.go of Incus. */
  private hasTwin(name: string, devices: Instance["devices"]): boolean {
    return [...this.instances.values()].some(
      (one) =>
        one.name !== name &&
        one.devices.lan &&
        one.devices.lan.hwaddr === devices.lan?.hwaddr,
    );
  }

  private changeIncus(
    path: string,
    body: Record<string, unknown>,
  ): string | undefined {
    if (path === "/1.0/storage-pools") {
      this.storagePools.add(body.name as string);
      return undefined;
    }
    if (path === "/1.0/instances") {
      const { name, config, devices } = body as unknown as Instance;
      if (!this.storagePools.has("default")) return "Storage pool not found";
      if (this.instances.has(name)) return "Instance already exists";
      if (this.hasTwin(name, devices)) return "MAC address already defined";
      this.instances.set(name, {
        name,
        type: "virtual-machine",
        status: "Stopped",
        profiles: [],
        config,
        devices,
      });
      return undefined;
    }
    const isState = path.endsWith("/state");
    const instance = this.instances.get(path.split("/")[3]!)!;
    if (!isState && body.action === "delete") {
      this.instances.delete(instance.name);
      return undefined;
    }
    if (isState) {
      if (body.action === "stop" && this.refusesToStop)
        return "context deadline exceeded";
      if (body.force) throw new Error("A VM was cut off.");
      instance.status = body.action === "start" ? "Running" : "Stopped";
      const disks = [...this.instances.values()]
        .filter(({ status }) => status === "Running")
        .map(({ devices }) => devices.disk?.source);
      if (new Set(disks).size < disks.length) this.sharedDisk = true;
    } else {
      const { config, devices } = body as unknown as Instance;
      if (this.hasTwin(instance.name, devices)) {
        return "MAC address already defined";
      }
      const isLimit =
        instance.config["limits.memory"] !== config["limits.memory"];
      if (instance.status === "Running" && isLimit)
        return "Can't change it while it runs";
      Object.assign(instance, { config, devices });
    }
    return undefined;
  }
}
