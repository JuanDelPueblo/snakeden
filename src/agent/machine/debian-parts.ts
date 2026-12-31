import { createHash } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import type { Machine } from "../../config/machine.ts";
import type { Run } from "../run.ts";
import { writeSafely } from "../store.ts";
import type { Step } from "../system.ts";
import { type Apt, missingPackages } from "./debian-change-apt.ts";
import {
  enable,
  isEnabled,
  isKeeperReady,
  nextKernel,
  putKeeper,
} from "./debian-keeper.ts";
import poolsScript from "./debian-pools.sh" with { type: "text" };
import {
  header,
  isAsWanted,
  isOurs,
  type Paths,
  putFile,
  readOptional,
  type WantedFile,
} from "./files.ts";
import { ask, lines, must } from "./programs.ts";
import {
  type Findings,
  type imageTopics,
  MachineProblem,
  type Planned,
} from "./types.ts";

/**
 * The programs of Debian that a part of machine.toml needs. SnakeDen installs only those that it names, and
 * brings the settings with them that keep a part from opening more than it has to.
 */

type Topic = (typeof imageTopics)[number];
type Tools = {
  run: Run;
  paths: Paths;
  /** Without it, the changes are only shown. */
  apt?: Apt;
};

type Part = {
  topic: Topic;
  isWanted: (machine: Machine) => boolean;
  title: string;
  details: string[];
  packages: (tools: Tools) => Promise<string[]>;
  /**
   * What has to be there before the packages, because Debian starts their services immediately. It answers
   * with packages that are good to have too.
   */
  before?: (tools: Tools, step: Step) => Promise<string[] | void>;
  after?: (tools: Tools) => Promise<void>;
  /** The files that belong to it. They follow from machine.toml and this version of SnakeDen. */
  files?: (machine: Machine, tools: Tools) => WantedFile[];
  isReady?: (tools: Tools) => boolean;
  put?: (tools: Tools) => Promise<void>;
  /** Why nothing of its topic works yet, although it's installed. */
  look?: (tools: Tools) => Promise<Findings>;
};

const nothing: Findings = { changes: [], problems: [] };

const parts: Part[] = [
  {
    topic: "pools",
    isWanted: ({ pools }) => pools.length > 0,
    title: "Install ZFS",
    details: [
      "Debian builds it on this machine for each kernel, which takes some minutes.",
      "The pools and everything on them come after that.",
    ],
    packages: async ({ run }) => {
      const kind = kernelKind(await runningKernel(run));
      return [
        ...[`linux-image-${kind}`, `linux-headers-${kind}`],
        ...["zfs-dkms", "zfsutils-linux", "zfs-zed"],
      ];
    },
    before: async ({ apt, run, paths }, step) => {
      const { etc } = paths;
      putFile(pinFile(etc));
      await apt!.refresh(step);
      if (!(await apt!.has("zfs-dkms"))) {
        putFile(contribFile(etc, await codename(run)));
        await apt!.refresh(step);
      }
      await divertBuilder(run, paths);
      const exact = `linux-headers-${await runningKernel(run)}`;
      // Debian has them only for its newest kernel. For an older one, ZFS works after a restart.
      return (await apt!.has(exact)) ? [exact] : [];
    },
    after: startZfs,
    files: poolFiles,
    isReady: ({ paths }) =>
      isKeeperReady(paths) &&
      readOptional(builderPath(paths)) === builder(paths) &&
      isEnabled(guardUnit, paths) &&
      [beforeUnit, missingUnit].every((name) =>
        isEnabled(name, paths, "zfs-import.target"),
      ),
    put: async ({ run, paths }) => {
      await divertBuilder(run, paths);
      await putKeeper(run, paths);
      await enable([guardUnit, beforeUnit, missingUnit], run);
    },
    look: lookAtModule,
  },
  {
    topic: "shares",
    isWanted: ({ shares }) => shares.length > 0,
    title: "Install Samba",
    details: [
      "Samba shares folders with computers. The shares come after that.",
    ],
    packages: async () => ["samba"],
    before: async ({ run, paths }) => {
      const main = join(paths.etc, "samba/smb.conf");
      if (!existsSync(main)) putFile(sambaFile(paths));
      // It only knows the old names of Windows, and would open more ports.
      await mask(["nmbd.service"], run);
    },
    files: (_, { paths }) => {
      const main = readOptional(join(paths.etc, "samba/smb.conf"));
      // Whatever a person has written stays, and the shares say what is missing in it.
      const isFree =
        main === undefined ||
        isOurs(main) ||
        main === readOptional("/usr/share/samba/smb.conf");
      return isFree ? [sambaFile(paths)] : [];
    },
    put: async ({ run, paths }) => {
      const folder = join(paths.data, "../samba");
      const command = ["install", "--directory", "--mode=0700", folder];
      await must(run, command, "Couldn't make the folder of Samba.");
      await ask(run, ["systemctl", "try-restart", paths.samba]);
    },
  },
  {
    topic: "exports",
    isWanted: ({ exports }) => exports.length > 0,
    title: "Install the NFS server",
    details: [
      "NFS shares folders with Linux computers. The folders come after that.",
    ],
    packages: async () => ["nfs-kernel-server"],
    before: async ({ run }) => {
      // Version 4 needs none of them, and they would listen on more ports.
      if ((await missingPackages(["rpcbind"], run)).length === 0) return;
      await mask(
        ["rpcbind.service", "rpcbind.socket", "rpc-statd.service"],
        run,
      );
    },
    files: (_, { paths }) => [
      {
        path: join(paths.etc, "nfs.conf.d/10-snakeden.conf"),
        content: `${header}[nfsd]\nvers3 = n\nvers4 = y\n`,
        mode: 0o644,
      },
    ],
    put: async ({ run }) => {
      await ask(run, ["systemctl", "try-restart", "nfs-server.service"]);
    },
  },
  {
    topic: "ups",
    isWanted: ({ ups }) => ups !== undefined,
    title: "Install NUT",
    details: ["NUT watches the UPS. The settings for it come after that."],
    packages: async () => ["nut-client", "nut-server"],
    after: (tools) => rememberUntouched(["nut-client", "nut-server"], tools),
  },
  {
    topic: "vms",
    isWanted: ({ vms }) => vms.length > 0,
    title: "Install Incus",
    details: ["Incus runs VMs. The VMs come after that."],
    // Incus itself doesn't ask for the firmware that starts a VM, nor for what shows its screen.
    packages: async () => [
      ...["incus", "ovmf", "qemu-system-modules-spice", "qemu-utils"],
    ],
    // It looks for the firmware only at its start.
    after: async ({ run }) => {
      const restart = ["systemctl", "try-restart", "incus.service"];
      await must(run, restart, "Couldn't start Incus.", { timeoutMs: 120_000 });
    },
  },
];

/** What waits until the pools can be there. Else it would look as if they were gone. */
const onPools: Topic[] = ["snapshots", "folders", "shares", "exports", "vms"];

export type PartsLook = {
  /** What the topics have to show because of their parts. */
  found: Map<Topic, Findings>;
  /** Nobody can look at these yet. */
  waiting: Set<Topic>;
};

export async function lookAtParts(
  machine: Machine,
  tools: Tools,
): Promise<PartsLook> {
  const looks = await Promise.all(
    parts
      .filter(({ isWanted }) => isWanted(machine))
      .map(async (part) => ({ part, ...(await lookAt(part, machine, tools)) })),
  );
  const waiting = new Set(
    looks.flatMap(({ part, isWaiting }) => (isWaiting ? [part.topic] : [])),
  );
  if (waiting.has("pools")) onPools.forEach((topic) => waiting.add(topic));
  return {
    found: new Map(looks.map(({ part, found }) => [part.topic, found])),
    waiting,
  };
}

async function lookAt(
  part: Part,
  machine: Machine,
  tools: Tools,
): Promise<{ found: Findings; isWaiting: boolean }> {
  const { run } = tools;
  const put = async () => {
    part.files?.(machine, tools).forEach(putFile);
    await part.put?.(tools);
  };
  const packages = await part.packages(tools);
  const missing = await missingPackages(packages, run);
  if (missing.length > 0) {
    const install: Planned = {
      title: part.title,
      details: part.details,
      exact: missing,
      needsPerson: true,
      opens: true,
      make: async (step) => {
        const more = (await part.before?.(tools, step)) ?? [];
        await tools.apt!.install([...packages, ...more], step, true);
        // Only now, because these also follow from what the packages have brought.
        await put();
        await part.after?.(tools);
      },
    };
    return { found: { changes: [install], problems: [] }, isWaiting: true };
  }
  const files = part.files?.(machine, tools) ?? [];
  const isRight = files.every(isAsWanted) && (part.isReady?.(tools) ?? true);
  const { changes, problems } = (await part.look?.(tools)) ?? nothing;
  const renew: Planned = {
    title: `Renew SnakeDen's settings for ${part.title.replace(/^Install (the )?/, "")}`,
    exact: files.map(({ path, content }) => [path, content]),
    make: put,
  };
  return {
    found: { changes: [...(isRight ? [] : [renew]), ...changes], problems },
    isWaiting: changes.length > 0 || problems.length > 0,
  };
}

async function mask(units: string[], run: Run): Promise<void> {
  const command = ["systemctl", "mask", "--now", ...units];
  await must(run, command, `Couldn't turn off ${units[0]}.`);
}

/** Keeps the files of these packages as Debian has brought them, to tell them from those of a person. */
async function rememberUntouched(
  packages: string[],
  { run, paths }: Tools,
): Promise<void> {
  const command = ["dpkg-query", "--show", "--showformat", "${Conffiles}\\n"];
  const listed = await ask(run, [...command, ...packages]);
  for (const line of lines(listed)) {
    const [path = "", sum] = line.trim().split(" ");
    const place = relative("/etc", path);
    if (!sum || place.startsWith("..")) continue;
    const content = readOptional(join(paths.etc, place));
    if (content === undefined) continue;
    if (createHash("md5").update(content).digest("hex") !== sum) continue;
    writeSafely(join(paths.untouched, place), content);
  }
}

// Samba

/** docs/debian.md says what differs from Debian's own. */
const sambaFile = ({ etc, data }: Paths): WantedFile => ({
  path: join(etc, "samba/smb.conf"),
  mode: 0o644,
  content: `${header}[global]
  server role = standalone server
  workgroup = WORKGROUP
  server min protocol = SMB2_10
  map to guest = Never
  # The passwords, and the number that Samba has made up for this machine. They only work together.
  private dir = ${join(data, "../samba")}
  # Only the port of today, without the old names of Windows.
  smb ports = 445
  disable netbios = yes
  load printers = no
  printing = bsd
  printcap name = /dev/null
  disable spoolss = yes
  include = ${join(etc, "samba/shares.conf")}
`,
});

// ZFS

const runningKernel = async (run: Run) =>
  (
    await must(run, ["uname", "-r"], "Couldn't find out which kernel runs.")
  ).trim();
/** Such as "amd64" or "cloud-amd64" of "6.12.74+deb13-cloud-amd64". Debian has a package for each. */
const kernelKind = (version: string) =>
  /^[^-]+-([a-z][a-z0-9-]*)$/.exec(version)?.[1] ??
  process.arch.replace("x64", "amd64");

const codename = async (run: Run) => {
  const command = ["sh", "-c", '. /etc/os-release && echo "$VERSION_CODENAME"'];
  const name = (await ask(run, command))?.trim();
  if (name && /^[a-z]+$/.test(name)) return name;
  throw new MachineProblem(
    "Couldn't find out which version of Debian this is.",
  );
};

/** ZFS is in the part "contrib" of Debian, which a new installation doesn't look into. */
const contribFile = (etc: string, name: string): WantedFile => ({
  path: join(etc, "apt/sources.list.d/snakeden-contrib.sources"),
  mode: 0o644,
  content: `${header}Types: deb
URIs: http://deb.debian.org/debian
Suites: ${name} ${name}-updates
Components: contrib
Signed-By: /usr/share/keyrings/debian-archive-keyring.gpg

Types: deb
URIs: http://security.debian.org/debian-security
Suites: ${name}-security
Components: contrib
Signed-By: /usr/share/keyrings/debian-archive-keyring.gpg
`,
});

/** A newer ZFS could write pools that an older system can't open any more. */
const pinFile = (etc: string): WantedFile => ({
  path: join(etc, "apt/preferences.d/snakeden-zfs"),
  mode: 0o644,
  content: `${header}Package: src:zfs-linux
Pin: release n=*-backports
Pin-Priority: -1
`,
});

/** What builds the modules of a new kernel. Debian's own is next to it under another name. */
const builderPath = ({ dkms }: Pick<Paths, "dkms">) =>
  join(dkms, "dkms_autoinstaller");
const builder = (paths: Pick<Paths, "dkms">) => `#!/bin/sh
${header}# A kernel that ZFS can't be built for would leave its package half installed otherwise, and with it all
# later updates. GRUB goes on with the kernel from before then.
[ -x ${builderPath(paths)}.debian ] || exit 0
${builderPath(paths)}.debian "$@" || echo "Not all modules could be built for the kernel $2." >&2
exit 0
`;

async function divertBuilder(run: Run, paths: Paths): Promise<void> {
  const path = builderPath(paths);
  if (readOptional(path) === builder(paths)) return;
  const command = ["dpkg-divert", "--quiet", "--local", "--rename"];
  await must(
    run,
    [...command, "--divert", `${path}.debian`, "--add", path],
    "Couldn't prepare the build of ZFS.",
  );
  putFile({ path, content: builder(paths), mode: 0o755 });
}

const guardUnit = "snakeden-pools.service";
const beforeUnit = "snakeden-pools-before.service";
const missingUnit = "snakeden-pools-missing.service";

function poolFiles({ pools }: Machine, { paths }: Tools): WantedFile[] {
  const units = join(paths.etc, "systemd/system");
  const program = join(paths.helpers, "pools");
  const unit = (name: string, content: string): WantedFile => ({
    path: join(units, name),
    content: header + content,
    mode: 0o644,
  });
  /**
   * Whatever uses the pools comes after them, and ends before them. Not after zfs.target, because that waits
   * for the shares of ZFS, which wait for Samba and NFS.
   */
  const later = (name: string, more = "", others = "") =>
    unit(
      `${name}.d/snakeden-pools.conf`,
      `[Unit]\nWants=${guardUnit}\nAfter=zfs-mount.service zfs-volumes.target ${guardUnit}${others}\n${more}`,
    );
  return [
    pinFile(paths.etc),
    { path: program, content: poolsScript, mode: 0o755 },
    {
      path: join(paths.etc, "snakeden/pools"),
      content: `${header}${pools.map((pool) => `${pool}\n`).join("")}`,
      mode: 0o644,
    },
    unit(
      beforeUnit,
      `[Unit]
Description=Prepare ZFS for the pools of this machine
DefaultDependencies=no
RequiresMountsFor=/var/lib/snakeden /etc/zfs
After=zfs-load-module.service systemd-remount-fs.service
Before=zfs-import.target zfs-import-cache.service

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=${program} before
ExecReload=${program} before

[Install]
WantedBy=zfs-import.target
`,
    ),
    unit(
      missingUnit,
      `[Unit]
Description=Open the pools of this machine that ZFS has forgotten
DefaultDependencies=no
After=zfs-import-cache.service systemd-udev-settle.service
Before=zfs-import.target

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=${program} missing

[Install]
WantedBy=zfs-import.target
`,
    ),
    unit(
      guardUnit,
      `[Unit]
Description=Keep apps out of the folders of pools that are not there
After=zfs-mount.service
RequiresMountsFor=/var/lib/snakeden

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=${program} guard
ExecStop=${program} remember

[Install]
WantedBy=multi-user.target
`,
    ),
    // A pool from TrueNAS says that it belongs at /NAME, and TrueNAS puts /mnt in front of that. The same
    // happens here, so the pool stays as TrueNAS expects it.
    unit(
      "zfs-import-cache.service.d/snakeden-pools.conf",
      `[Service]
ExecStart=
ExecStart=/usr/sbin/zpool import -c /etc/zfs/zpool.cache -aN -R /mnt -o cachefile=/etc/zfs/zpool.cache
`,
    ),
    later("docker.service", `\n[Service]\nExecStartPost=-${program} bridge\n`),
    ...[paths.samba, "nfs-server.service", "incus.service"].map((name) =>
      later(name),
    ),
    // It stops the VMs. One that has a folder of this machine open would wait minutes for a server that is
    // gone, for example while the battery of the UPS runs out.
    later("incus-startup.service", "", ` ${paths.samba} nfs-server.service`),
  ];
}

const loadProblem =
  "Couldn't load ZFS. Restart the machine and look at the changes again.";

async function loadModule(run: Run): Promise<void> {
  const { code, error } = await run(["modprobe", "zfs"], {
    timeoutMs: 60_000,
  }).catch((reason: unknown) => ({ code: 1, error: String(reason) }));
  if (code === 0) return;
  console.error("Couldn't load ZFS:", error);
  throw new MachineProblem(
    /key was rejected|required key/i.test(error)
      ? 'Secure Boot doesn\'t know the key of this machine yet, so ZFS can\'t start. Run "sudo mokutil --import /var/lib/dkms/mok.pub" and restart the machine. Choose "Enroll MOK" on its screen. You can also turn off Secure Boot.'
      : loadProblem,
  );
}

async function startZfs({ run, paths }: Tools): Promise<void> {
  if ((await lookAtModule({ run, paths })).problems.length > 0) return;
  await loadModule(run);
  // It failed while there was no module yet.
  await ask(run, ["systemctl", "reset-failed", "zfs-load-module.service"]);
  await must(
    run,
    [
      ...["systemctl", "restart", "zfs-load-module.service"],
      ...[beforeUnit, "zfs-import.target", "zfs.target", guardUnit],
    ],
    "Couldn't start ZFS.",
    { timeoutMs: 3 * 60_000 },
  );
}

/** ZFS only works when its module was built for the kernel that runs, and when that has loaded it. */
async function lookAtModule({ run, paths }: Tools): Promise<Findings> {
  if (existsSync(join(paths.sys, "module/zfs"))) return nothing;
  const running = await runningKernel(run);
  if (hasModule(running, paths)) {
    const load: Planned = {
      title: "Start ZFS",
      make: () => startZfs({ run, paths }),
    };
    return { changes: [load], problems: [] };
  }
  const next = await nextKernel(run, paths);
  const other = next && (next.lacks ? next.instead : next.version);
  const problem =
    other && other !== running
      ? `ZFS works after a restart of this machine, with the kernel ${other}.`
      : `Debian couldn't build ZFS for the kernel ${running}. Run "sudo dkms autoinstall" on the machine to see why.`;
  return { changes: [], problems: [problem] };
}

function hasModule(kernel: string, { modules }: Pick<Paths, "modules">) {
  const folder = join(modules, kernel, "updates/dkms");
  return (
    existsSync(folder) &&
    readdirSync(folder).some((name) => name.startsWith("zfs.ko"))
  );
}
