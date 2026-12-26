import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { keyFileIn, newAgeKey, saveAgeKey } from "../age-key.ts";
import { FakeDocker } from "../docker/fake-docker.ts";
import { createAppEngine } from "../apps/engine.ts";
import { layoutOf } from "../apps/layout.ts";
import { TestRepo, wiki, withFakeSops } from "../apps/test-machine.ts";
import type { AppEngine } from "../apps/types.ts";
import { run } from "../run.ts";
import { type BackupsOptions, createBackups } from "./backups.ts";
import type { FolderSnapshots } from "./frozen.ts";
import type { BackupFiles, Backups } from "./types.ts";

export const machine = "home";
export const password = "correct-horse-battery";

export function sh(command: string[], environment: object = {}): string {
  const { exitCode, stdout, stderr } = Bun.spawnSync(command, {
    env: { ...process.env, ...environment },
  });
  if (exitCode === 0) return stdout.toString();
  throw new Error(`${command.join(" ")}: ${stderr}${stdout}`);
}

/** Waits for something, and says for what when it doesn't come. */
export async function until(
  what: string | (() => string),
  isThere: () => boolean,
  limitMs = 60_000,
): Promise<void> {
  const deadline = performance.now() + limitMs;
  while (!isThere()) {
    if (performance.now() > deadline) {
      const text = typeof what === "string" ? what : what();
      throw new Error(`Waited ${limitMs / 1000} seconds for ${text}.`);
    }
    await Bun.sleep(5);
  }
}

/** The process of the only restic that works with a repository. Other tests can have their own. */
export function resticOf(repository: string): number {
  const mark = `RESTIC_REPOSITORY=${repository}\0`;
  const found = readdirSync("/proc").filter((pid) => {
    try {
      return (
        readFileSync(`/proc/${pid}/comm`, "utf8") === "restic\n" &&
        readFileSync(`/proc/${pid}/environ`, "utf8").includes(mark)
      );
    } catch {
      return false;
    }
  });
  if (found.length === 1) return Number(found[0]);
  throw new Error(`${found.length} programs work with ${repository}.`);
}

type FileSystem = "btrfs" | "ext2" | "ext4" | "exfat";

/** Not every Linux can use exFAT. With EXFAT_TEST=1, the tests with it fail then. */
export const hasExfat =
  process.env.EXFAT_TEST === "1" ||
  /\texfat$/m.test(readFileSync("/proc/filesystems", "utf8"));

/** A disk in a file, for tests as root. */
export class TestDisk {
  readonly file: string;
  readonly device: string;
  readonly uuid: string;

  constructor(
    file: string,
    make?: { type: FileSystem; size: string; options?: string[] },
  ) {
    this.file = file;
    if (make) {
      sh(["truncate", "--size", make.size, file]);
      sh([`mkfs.${make.type}`, "-q", ...(make.options ?? []), file], {
        LC_ALL: "C.UTF-8",
      });
    }
    this.device = sh(["losetup", "--find", "--show", file]).trim();
    this.uuid = sh(["blkid", "-o", "value", "-s", "UUID", "-p", file]).trim();
  }

  mount(folder: string): void {
    mkdirSync(folder, { recursive: true });
    sh(["mount", this.device, folder]);
  }

  detach(): void {
    Bun.spawnSync(["losetup", "--detach", this.device]);
  }
}

/** Copies in the place of snapshots of ZFS. */
export class CopiedFolders implements FolderSnapshots {
  readonly taken: string[] = [];

  async take(path: string, to: string): Promise<undefined> {
    if (!existsSync(path)) throw new Error(`${path} isn't there.`);
    this.taken.push(path);
    // The numbers of files and all times stay, as in a real snapshot.
    mkdirSync(to, { recursive: true });
    sh(["mount", "--bind", path, to]);
  }

  async release(to: string): Promise<void> {
    while (readFileSync("/proc/self/mountinfo", "utf8").includes(` ${to} `)) {
      sh(["umount", to]);
    }
  }
}

/**
 * A machine with a real btrfs, real restic, rclone and SOPS, the real engine for apps, and a Docker in
 * memory. Needs root.
 */
export class Lab {
  readonly folder = mkdtempSync(join(tmpdir(), "backups-"));
  readonly name = basename(this.folder).toLowerCase();
  /** The agent's folder, on btrfs. */
  readonly system = join(this.folder, "system");
  readonly root = join(this.system, "snakeden");
  readonly layout = layoutOf(this.root);
  /** As the pool of another disk, where targets can be. */
  readonly pool = `/mnt/${this.name}`;
  readonly links = join(this.folder, "by-uuid");
  readonly places = join(this.folder, "places");
  readonly repo = new TestRepo(join(this.folder, "config"));
  readonly docker = new FakeDocker();
  /** The socket of a real Docker, for the tests that need one. */
  private readonly socket: string | undefined;
  readonly folders = new CopiedFolders();
  readonly keyFile = keyFileIn(this.folder);
  files: BackupFiles = {};
  engine: AppEngine;
  backups: Backups;
  private readonly disks: TestDisk[] = [];

  constructor(
    options: { size?: string; poolSize?: string; socket?: string } = {},
  ) {
    const { size = "2G", poolSize = "2G" } = options;
    this.socket = options.socket;
    this.addDisk("system", "btrfs", size).mount(this.system);
    this.addDisk("pool", "ext4", poolSize).mount(this.pool);
    mkdirSync(this.links);
    mkdirSync(this.root);
    saveAgeKey(this.folder, newAgeKey());
    this.engine = this.startEngine();
    this.backups = this.start();
  }

  addDisk(
    name: string,
    type: FileSystem,
    size: string,
    ...options: string[]
  ): TestDisk {
    const file = join(this.folder, `${name}.img`);
    const disk = new TestDisk(file, { type, size, options });
    this.disks.push(disk);
    return disk;
  }

  /**
   * The same disk after somebody has pulled it out, with whatever has reached it by then. Its file has to be
   * on btrfs, as with the name "system/usb". Only there, all of the copy is from the same moment: otherwise
   * its beginning is older than its end, and it has errors that no disk could have.
   */
  copyDisk({ file }: TestDisk): TestDisk {
    const copy = `${file}.${Date.now()}`;
    sh(["cp", "--reflink=always", file, copy]);
    const disk = new TestDisk(copy);
    this.disks.push(disk);
    return disk;
  }

  plugIn(disk: TestDisk): void {
    symlinkSync(disk.device, join(this.links, disk.uuid));
  }

  pullOut(disk: TestDisk): void {
    rmSync(join(this.links, disk.uuid));
    // Nobody plugs one in so soon that Linux can't tell the times apart.
    Bun.sleepSync(20);
  }

  startEngine(): AppEngine {
    this.engine = createAppEngine({
      machine,
      repo: { url: this.repo.folder },
      keyFile: this.keyFile,
      ...{ root: this.root, home: join(this.folder, "root") },
      firewall: { allow: async () => {} },
      traefik: { host: "127.0.0.1", port: 9 },
      ...(this.socket
        ? { socket: this.socket }
        : {
            docker: this.docker,
            timing: { limitMs: 30, crashingMs: -1, everyMs: 5 },
          }),
      leastFreeBytes: 0,
      run: withFakeSops(run),
    });
    return this.engine;
  }

  /** Starts the backups anew. Whatever was there before is gone. */
  start(options: Partial<BackupsOptions> = {}): Backups {
    this.backups = createBackups({ ...this.options(), ...options });
    return this.backups;
  }

  options(): BackupsOptions {
    return {
      ...{ machine, keyFile: this.keyFile, root: this.root },
      ...{ engine: this.engine, folders: this.folders },
      ...{ disks: this.places, diskLinks: this.links, everyMs: 50 },
      ...{ machineFiles: ["state.json"], patienceMs: 100 },
      files: async () => this.files,
    };
  }

  /** What machine.toml says, with the secrets that belong to it. */
  configure(
    toml: string,
    secrets: Record<string, string> = { BACKUP_PASSWORD: password },
    rclone?: string,
  ): void {
    this.files = {
      machineToml: `pools = ["${this.name}"]\n${toml}`,
      secrets: this.encrypt(
        Object.entries(secrets)
          .map(([name, value]) => `${name}=${value}\n`)
          .join(""),
        "dotenv",
      ),
      ...(rclone !== undefined && { rclone: this.encrypt(rclone, "binary") }),
    };
  }

  private encrypt(text: string, type: "dotenv" | "binary"): string {
    const file = join(this.folder, "plain");
    writeFileSync(file, text);
    const [recipient = ""] =
      /age1\w+/.exec(readFileSync(this.keyFile, "utf8")) ?? [];
    const types = ["--input-type", type, "--output-type", type];
    return sh(["sops", "encrypt", "--age", recipient, ...types, file]);
  }

  /** A target in the pool, with a schedule that doesn't come during a test. */
  target(name = "Vault", more = ""): string {
    return `
[[backup.target]]
name = "${name}"
kind = "folder"
path = "${this.pool}/${name.toLowerCase()}"
schedule = "0 3 1 1 *"
${more}
`;
  }

  /** Installs an app that writes its version into its data. */
  async install(app: string, tag = "1"): Promise<string> {
    const files = wiki(tag);
    // Only one can have the address and the port.
    const compose = files["compose.yaml"]!.replace(
      /^ +(ports|networks): .*\n/gm,
      "",
    );
    const commit = this.repo.save(app, {
      ...{ "wiki.conf": files["wiki.conf"], "compose.yaml": compose },
      ...{ "secrets.env": files["secrets.env"] },
      "secrets/key.pem": files["secrets/key.pem"],
      "app.toml": files["app.toml"]!.replace(/^ports.*\n/m, ""),
    });
    await this.engine.deploy(app, commit);
    return commit;
  }

  data(app: string, path = ""): string {
    return join(this.layout.app(app).data, path);
  }

  /** Restic by hand, as somebody would without SnakeDen. */
  restic(repository: string, ...command: string[]): string {
    return sh(["restic", "--no-cache", "-r", repository, ...command], {
      RESTIC_PASSWORD: password,
    });
  }

  /** The locks of a repository, without those that restic hasn't written to the end. */
  locks(repository: string): string[] {
    return readdirSync(join(repository, "locks")).filter((name) =>
      /^[\da-f]{64}$/.test(name),
    );
  }

  /** What an interruption could have left behind. */
  leftovers(): string[] {
    const top = join(this.root, "backup");
    const inside = ["frozen", "restored"].flatMap((name) =>
      existsSync(join(top, name))
        ? readdirSync(join(top, name), { recursive: true })
            .map((path) => join(name, String(path)))
            // The folder of a target may stay.
            .filter((path) => path.split("/").length > 2 || name !== "frozen")
        : [],
    );
    const subvolumes = sh(["btrfs", "subvolume", "list", this.system])
      .split("\n")
      .filter((line) => line.includes("/backup/"));
    const mounts = readFileSync("/proc/self/mountinfo", "utf8")
      .split("\n")
      .filter(
        (line) => line.includes(this.places) || line.includes("/frozen/"),
      );
    const drafts = readdirSync(this.pool).filter((name) =>
      name.startsWith(".restoring-"),
    );
    return [...inside, ...subvolumes, ...mounts, ...drafts];
  }

  /** Takes everything away. The folders are only deleted when nothing is mounted in them any more. */
  remove(): void {
    for (const place of [this.places, join(this.root, "backup")]) {
      const mounts = readFileSync("/proc/self/mountinfo", "utf8")
        .split("\n")
        .map((line) => line.split(" ")[4] ?? "")
        .filter((path) => path.startsWith(`${place}/`));
      for (const path of mounts.reverse()) sh(["umount", "--lazy", path]);
    }
    for (const place of [this.pool, this.system]) {
      Bun.spawnSync(["umount", "--lazy", place]);
    }
    // The files of some are on others.
    for (const disk of this.disks.toReversed()) disk.detach();
    const mounts = readFileSync("/proc/self/mountinfo", "utf8");
    if (mounts.includes(this.folder) || mounts.includes(this.pool)) {
      throw new Error("Something is still mounted.");
    }
    rmSync(this.folder, { recursive: true, force: true });
    rmdirSync(this.pool);
  }
}
