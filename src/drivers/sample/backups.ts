import {
  type BackupsDriver,
  gitFile,
  NeedsAgreement,
  Problem,
  type Progress,
  type Report,
  type VmCopyRestore,
  type VmCopySnapshot,
} from "../../core/drivers.ts";
import { read } from "../../config/change-machine.ts";
import type {
  Alert,
  App,
  Backup,
  BackupEntry,
  BackupItem,
  BackupTarget,
  MachineBackups,
} from "../../core/types.ts";
import { forgetTrouble, type Homelab, setAppState } from "./homelab.ts";
import { requireOnline, waitOn } from "./trouble.ts";
import { machineFile } from "./machine-settings.ts";
import type { Wait } from "./index.ts";

const GB = 1e9;
const TB = 1e12;
const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const source = "sample-backups";

function nextAt(hours: number): string {
  const next = new Date();
  next.setHours(hours, 0, 0, 0);
  if (next.getTime() < Date.now()) next.setDate(next.getDate() + 1);
  return next.toISOString();
}

const drive = "Google Drive";
const usb = "USB disk";

/** What the pretend homelab copies: one machine does it well, one waits for a disk, and one does nothing. */
export function sampleBackups(
  machines: string[],
  apps: App[],
  isCalm: boolean,
  homeCopies: VmCopySnapshot[],
): MachineBackups[] {
  const [home = "", ...others] = machines;
  return [
    {
      ...{ id: home, machineId: home, hasPassword: true },
      targets: [
        {
          ...{ id: `${home}/${drive}`, name: drive, kind: "cloud" },
          ...{ goodAt: ago(8 * hour), nextAt: nextAt(3), bytes: 412 * GB },
          last: { at: ago(8 * hour), succeeded: true },
          ...{ checkedAt: ago(20 * day), problems: [] },
          test: {
            ...{ at: ago(12 * day), succeeded: true },
            message: "Mealie came back with all of its 214 files.",
          },
        },
        {
          ...{ id: `${home}/${usb}`, name: usb, kind: "disk" },
          goodAt: ago(isCalm ? 9 * day : 44 * day),
          last: { at: ago(isCalm ? 9 * day : 44 * day), succeeded: true },
          disk: {
            isThere: false,
            seenAt: ago(isCalm ? 9 * day : 44 * day),
            mayBeRemoved: true,
          },
          bytes: 1.4 * TB,
          problems: isCalm
            ? []
            : [
                {
                  kind: "away",
                  text: "Last plugged in 44 days ago.",
                },
              ],
        },
      ],
      items: [
        ...apps
          .filter(({ machineId }) => machineId === home)
          .map((app, index) => itemOf(app, index)),
        {
          ...{ id: "folder:/mnt/tank/photos", kind: "folder" },
          name: "/mnt/tank/photos",
          copies: [{ target: usb, at: ago(44 * day), bytes: 940 * GB }],
        },
        {
          ...{ id: "vm:home-assistant", kind: "vm", name: "home-assistant" },
          copies: [
            {
              target: "Another pool",
              ...(homeCopies[0] && { at: homeCopies[0].at }),
            },
          ],
        },
      ],
      pools: ["fast", "tank"],
      disks: [],
    },
    ...others.map((id) => ({
      ...{ id, machineId: id, hasPassword: false, targets: [], pools: [] },
      items: apps
        .filter(({ machineId }) => machineId === id)
        .map((app): BackupItem => ({
          ...{ id: `app:${app.id.split("/")[1]}`, kind: "app" },
          ...{ name: app.name, appId: app.id, copies: [] },
        })),
      disks: [
        {
          uuid: "6A3F-91C2",
          ...{ name: "Backup (USB)", sizeBytes: 4 * TB },
        },
      ],
    })),
  ];
}

function itemOf(app: App, index: number): BackupItem {
  const bytes = Math.round((((index * 7919) % 900) + 3) * 1e7);
  const isLeftOut = app.name === "Navidrome";
  return {
    ...{ id: `app:${app.id.split("/")[1]}`, kind: "app", name: app.name },
    appId: app.id,
    copies: isLeftOut
      ? []
      : [
          { target: drive, at: ago(8 * hour), bytes },
          { target: usb, at: ago(44 * day), bytes },
        ],
    ...(isLeftOut && { isLeftOut }),
  };
}

let copiesMade = 0;

/** Two copies of the original disk of the sample Home Assistant VM, newest first. */
export function sampleHomeAssistantCopies(): VmCopySnapshot[] {
  const generation = copiesMade++;
  const now = Math.floor(Date.now() / 1000) * 1000 - generation * 2000;
  const firstGuid = 1548392017456201180n + BigInt(generation * 2);
  return [
    { age: 7 * hour, guid: String(firstGuid) },
    { age: 31 * hour, guid: String(firstGuid + 1n) },
  ].map(({ age, guid }) => {
    const at = new Date(now - age).toISOString();
    const name = `snakeden-copy-${at
      .replace(/[-:]/g, "")
      .replace(/\.\d{3}Z$/, "Z")}`;
    return { name, guid, at };
  });
}

const configKinds = {
  rclone: "cloud",
  rest: "server",
  folder: "folder",
  disk: "disk",
} as const;

function targetFromConfig(
  machineId: string,
  target: {
    name: string;
    kind: keyof typeof configKinds;
    apps?: string[];
  },
): BackupTarget {
  return {
    id: `${machineId}/${target.name}`,
    name: target.name,
    kind: configKinds[target.kind],
    problems: [],
    ...(target.kind === "disk"
      ? { disk: { isThere: true, mayBeRemoved: true } }
      : { nextAt: nextAt(3) }),
  };
}

/** Takes the backup choices from machine.toml, keeping what is already known about existing backups. */
export function syncSampleBackups(
  homelab: Homelab,
  machineId: string,
  text: string,
): void {
  const found = read(text);
  if ("mistake" in found) throw new Problem(found.mistake, 409);
  const own = homelab.backups.find((one) => one.machineId === machineId);
  if (!own) return;
  const { machine } = found;
  const backup = machine.backup ?? { targets: [], folders: [], vms: [] };
  const beforeTargets = new Map(own.targets.map((one) => [one.name, one]));
  const targets = backup.targets.map((one) => {
    const before = beforeTargets.get(one.name);
    return before
      ? { ...before, kind: configKinds[one.kind] }
      : targetFromConfig(machineId, one);
  });
  const beforeItems = new Map(own.items.map((one) => [one.id, one]));
  const copyTo = (item: BackupItem | undefined, target: string) =>
    item?.copies.find((one) => one.target === target) ?? { target };
  const appItems = own.items
    .filter(({ kind }) => kind === "app")
    .map((before): BackupItem => {
      if (before.isLeftOut) return { ...before, copies: [] };
      const slug = before.appId?.split("/")[1] ?? before.id.slice(4);
      return {
        ...before,
        copies: backup.targets
          .filter((one) => !one.apps || one.apps.includes(slug))
          .map(({ name }) => copyTo(before, name)),
      };
    });
  const folderItems = backup.folders.map((folder): BackupItem => {
    const id = `folder:${folder.path}`;
    const before = beforeItems.get(id);
    return {
      ...(before ?? { id, kind: "folder", name: folder.path }),
      copies: folder.to.map((name) => copyTo(before, name)),
    };
  });
  const vmItems = backup.vms.flatMap((one): BackupItem[] => {
    const vm = machine.vms.find((candidate) => candidate.name === one.name);
    if (!vm || vm.disk.startsWith("/")) return [];
    const place = homelab.vmCopies.get(`${one.to}/${one.name}`);
    const copies = place && place.disk === vm.disk ? place.copies : [];
    const newest = copies[0];
    const id = `vm:${one.name}`;
    const before = beforeItems.get(id);
    return [
      {
        ...(before ?? { id, kind: "vm", name: one.name }),
        copies: [{ target: "Another pool", ...(newest && { at: newest.at }) }],
      },
    ];
  });
  own.targets = targets;
  own.items = [...appItems, ...folderItems, ...vmItems];
}

export function backupAlerts(all: MachineBackups[]): Alert[] {
  return all.flatMap(({ machineId, targets }) =>
    targets.flatMap(({ name, problems }) =>
      problems.map(({ kind, text }) => ({
        ...{ id: `${source}/${machineId}/${kind}/${name}`, machineId, source },
        ...{ level: "warning" as const, isAboutBackups: true as const },
        ...{
          isAboutStorage: true,
          title: `Plug ${name} into Home server for a backup`,
        },
        ...{ text, since: ago(14 * day) },
      })),
    ),
  );
}

const folders: Record<string, BackupEntry[]> = {
  "": [
    { name: "config", kind: "folder", changedAt: ago(3 * day) },
    { name: "photos", kind: "folder", changedAt: ago(9 * hour) },
    {
      ...{ name: "database.sqlite", kind: "file", bytes: 48_300_000 },
      changedAt: ago(9 * hour),
    },
  ],
  config: [
    {
      ...{ name: "settings.json", kind: "file", bytes: 2_140 },
      changedAt: ago(31 * day),
    },
  ],
  photos: ["2024", "2025", "2026"].map((name) => ({
    ...{ name, kind: "folder", changedAt: ago(9 * hour) },
  })),
};
const pictures = Array.from({ length: 24 }, (_, index): BackupEntry => ({
  ...{ name: `IMG_${2040 + index}.jpg`, kind: "file" },
  ...{ bytes: 2_100_000 + index * 137_000, changedAt: ago(index * day) },
}));

/** Backups for the pretend homelab. Nothing is copied anywhere. */
export function backupsDriver(
  homelab: Homelab,
  wait: Wait,
  /** Tells how the apps are, after one of them was restored. */
  publishApps: () => void,
): BackupsDriver & { publish: () => void } {
  let report: Report = () => {};
  const all = homelab.backups;
  const publish = () =>
    report({
      backups: all.map((one) => ({ ...one })),
      alerts: backupAlerts(all),
    });

  function find(id: string): { target: BackupTarget; own: MachineBackups } {
    for (const own of all) {
      const target = own.targets.find((one) => one.id === id);
      if (target) return { target, own };
    }
    throw new Problem("Backups don't go there anymore.", 404);
  }
  /** Where each item of a run is: those before the step are up, the others wait. */
  function showRun(
    name: string,
    items: BackupItem[],
    step: number,
    percent?: number,
  ): void {
    items.forEach((item, index) => {
      const copy = item.copies.find((one) => one.target === name);
      if (!copy) return;
      const state =
        index < step ? "uploaded" : index > step ? "waiting" : "uploading";
      copy.run = {
        state,
        ...(state === "uploading" && percent !== undefined && { percent }),
      };
    });
  }
  /** Says what it does, and can be stopped between two steps. */
  const stopped = new Set<string>();
  async function work(
    { id }: BackupTarget,
    progress: Progress,
    steps: string[],
    onTick?: (step: number, tick: number) => void,
  ): Promise<void> {
    stopped.delete(id);
    try {
      for (const [index, step] of steps.entries()) {
        progress.step(step);
        find(id).target.busy = { step, startedAt: new Date().toISOString() };
        onTick?.(index, 0);
        publish();
        for (let i = 0; i < 6; i++) {
          if (onTick && i > 0) {
            onTick(index, i);
            publish();
          }
          await wait(250);
          if (!stopped.has(id)) continue;
          throw new Problem("Somebody stopped it.");
        }
      }
    } finally {
      delete find(id).target.busy;
      publish();
    }
  }

  /** The VM disk copy settings and snapshots that machine.toml names now. */
  function findVmCopy(machineId: string, name: string) {
    const text = homelab.machineFiles.get(machineFile(machineId));
    if (text === undefined) {
      throw new Problem("machine.toml isn't there for this machine.", 404);
    }
    const found = read(text);
    if ("mistake" in found) throw new Problem(found.mistake, 409);
    const { machine } = found;
    const backup = machine.backup?.vms.find((one) => one.name === name);
    if (!backup) {
      throw new Problem(`machine.toml has no backup of a VM "${name}".`, 404);
    }
    const vm = machine.vms.find((one) => one.name === name);
    if (!vm || vm.disk.startsWith("/")) {
      throw new Problem(`The VM ${name} has no ZFS disk to copy.`, 409);
    }
    const place = `${backup.to}/${name}`;
    const known = homelab.vmCopies.get(place);
    if (known && known.disk !== vm.disk) {
      throw new Problem(
        `${place} isn't a copy of the disk of ${name} in ${vm.disk}.`,
        409,
      );
    }
    return {
      disk: vm.disk,
      to: backup.to,
      place,
      copies: known?.copies ?? [],
      disks: machine.vms.map(({ disk }) => disk),
    };
  }

  return {
    ...{ id: source, name: "Backups" },
    publish,

    async run(send, signal) {
      report = send;
      await wait(500);
      report({ connection: { state: "connected" } });
      publish();
      await new Promise((resolve) =>
        signal.addEventListener("abort", resolve, { once: true }),
      );
    },

    async backUp(id, progress) {
      const { target, own } = find(id);
      const items = own.items.filter(({ copies }) =>
        copies.some((one) => one.target === target.name),
      );
      const names = items.slice(0, 3).map(({ name }) => `Backing up ${name}`);
      try {
        await work(
          target,
          progress,
          [...names, "Removing old backups"],
          (step, tick) =>
            showRun(
              target.name,
              items,
              // The others are too small to be seen.
              step < names.length ? step : items.length,
              tick * 16,
            ),
        );
      } finally {
        for (const { copies } of items) {
          for (const copy of copies)
            if (copy.target === target.name) delete copy.run;
        }
        publish();
      }
      const at = new Date().toISOString();
      Object.assign(target, { goodAt: at, last: { at, succeeded: true } });
      target.problems = [];
      for (const { copies } of own.items) {
        for (const copy of copies)
          if (copy.target === target.name) copy.at = at;
      }
      publish();
    },

    async stopBackup(id) {
      stopped.add(id);
      await wait(300);
    },

    async checkBackups(id, progress) {
      const { target } = find(id);
      await work(target, progress, ["Reading all data again"]);
      target.checkedAt = new Date().toISOString();
      publish();
    },
    async repairBackups(id, progress) {
      const { target } = find(id);
      await work(target, progress, ["Taking out what is damaged"]);
      target.problems = [];
      publish();
    },
    async testRestore(id, progress) {
      const { target } = find(id);
      await work(target, progress, ["Restoring Mealie", "Comparing it"]);
      const message = "Mealie came back with all of its 214 files.";
      target.test = { at: new Date().toISOString(), succeeded: true, message };
      publish();
    },
    async removeFutureBackups(id, _, progress) {
      await work(find(id).target, progress, ["Deleting backups"]);
    },

    async listBackups(machineId, item) {
      await wait(900);
      const own = all.find((one) => one.machineId === machineId);
      const known = own?.items.find((one) => one.id === item);
      const targets = own?.targets ?? [];
      const backups = targets.flatMap(({ id, name, disk }): Backup[] => {
        const copy = known?.copies.find(({ target }) => target === name);
        if (!copy?.at || disk?.isThere === false) return [];
        const newest = Date.parse(copy.at);
        return Array.from({ length: 11 }, (_, index) => ({
          id: `${name.length}a${index}c0ffee`,
          ...{ target: id, item, bytes: copy.bytes, files: 1200 - index * 7 },
          at: new Date(newest - (index + index ** 2 / 4) * day).toISOString(),
          ...(index === 3 && { isIncomplete: true }),
        }));
      });
      const problems = targets
        .filter(({ disk }) => disk?.isThere === false)
        .map(({ id }) => ({
          target: id,
          text: "The disk isn't plugged in, so its backups can't be shown.",
        }));
      return { backups, problems };
    },

    async browseBackup(_target, _backup, path) {
      await wait(500);
      if (/^photos\/\d+$/.test(path)) return { entries: pictures };
      return { entries: folders[path] ?? [] };
    },

    async restoreFiles({ path }, progress) {
      progress.step("Restoring files");
      await wait(1500);
      const name = path.split("/").at(-1);
      progress.step(
        `The copy is in ${name}.restored-${new Date().toISOString().slice(0, 10)}, next to the original.`,
      );
    },

    async restoreApp({ name }, { target: id, backup, accepts }, progress) {
      const { own } = find(id);
      requireOnline(homelab, own.machineId);
      const patience = waitOn(homelab, own.machineId, wait);
      progress.step("Looking at the backup");
      await patience(1000);
      // The one that the list calls incomplete.
      if (backup.includes("a3c") && !accepts) {
        const asks = "3 files couldn't be read when this backup was made.";
        throw new NeedsAgreement(
          asks,
          `${asks} Restore it only if you have nothing better.`,
        );
      }
      const app = homelab.apps.find(
        (one) => one.id === `${own.machineId}/${name}`,
      );
      // Whoever has stopped it doesn't want it to start now.
      const isStopped = app?.state === "stopped";
      for (const step of [
        "Downloading the data",
        ...(isStopped ? [] : ["Stopping the app"]),
        "Putting the data in its place",
        ...(isStopped ? [] : ["Starting the app"]),
      ]) {
        progress.step(step);
        if (app && step === "Stopping the app") setAppState(app, "stopped");
        if (app && step === "Starting the app") setAppState(app, "starting");
        publishApps();
        await patience(1500);
      }
      if (app && !isStopped) {
        setAppState(app, "running");
        forgetTrouble(homelab, app);
      }
      publishApps();
      if (app?.earlier) {
        const at = new Date().toISOString();
        const images = app.services.map(({ name, image }) => ({
          ...{ service: name, image },
        }));
        app.earlier = [
          { id: `earlier-${at}`, at, before: "restore" as const, images },
          ...app.earlier,
        ].slice(0, 5);
        publishApps();
      }
    },

    async restoreMachine(_, progress) {
      progress.step("Looking for apps to restore");
      await wait(1500);
    },

    async listVmCopies(machineId, name) {
      await wait(300);
      const found = findVmCopy(machineId, name);
      return {
        disk: found.disk,
        to: found.to,
        copies: found.copies.map((one) => ({ ...one })),
      };
    },

    async restoreVmCopy(
      machineId: string,
      name: string,
      request: VmCopyRestore,
      progress: Progress,
    ) {
      const found = findVmCopy(machineId, name);
      if (request.source !== found.disk) {
        throw new Problem(
          `The disk of ${name} is ${found.disk} now, not ${request.source}. Look at its copies again.`,
          409,
        );
      }
      if (request.to !== found.to) {
        throw new Problem(
          `The copies of ${name} are in ${found.to} now, not in ${request.to}. Look at them again.`,
          409,
        );
      }
      if (!/^snakeden-copy-\d{8}T\d{6}Z$/.test(request.snapshot)) {
        throw new Problem(
          `That isn't a snapshot that SnakeDen made of ${name}. Choose one from the list.`,
          409,
        );
      }
      if (!homelab.vmCopies.has(found.place)) {
        throw new Problem(
          `The copy of ${name} in ${found.to} isn't there yet. Back it up first.`,
          409,
        );
      }
      const snapshot = found.copies.find(
        ({ name: snapshotName }) => snapshotName === request.snapshot,
      );
      if (!snapshot) {
        throw new Problem(
          `The copy of ${name} in ${found.to} doesn't have the snapshot ${request.snapshot} any more. Choose one from the list.`,
          409,
        );
      }
      if (!snapshot.guid || snapshot.guid !== request.guid) {
        throw new Problem(
          `The snapshot ${request.snapshot} of ${name} has changed. Choose it again from the list.`,
          409,
        );
      }
      const target = request.disk;
      if (target === found.disk) {
        throw new Problem(
          `${found.disk} is the disk of ${name}. Choose a new name next to it for the restored disk.`,
          409,
        );
      }
      const slash = found.disk.lastIndexOf("/");
      const parent = slash < 0 ? "" : found.disk.slice(0, slash);
      const targetSlash = target.lastIndexOf("/");
      const targetParent = targetSlash < 0 ? "" : target.slice(0, targetSlash);
      const targetName = target.slice(targetSlash + 1);
      if (!parent || targetParent !== parent) {
        throw new Problem(
          `The restored disk has to be next to ${found.disk}, in ${parent || "the same dataset"}.`,
          409,
        );
      }
      if (!/^[a-z0-9-]+$/.test(targetName)) {
        throw new Problem(
          `The name "${targetName}" for the restored disk can only use lowercase letters, numbers, and hyphens.`,
          409,
        );
      }
      if (
        found.disks.includes(target) ||
        homelab.vms.some(({ disk }) => disk === target) ||
        homelab.knownDisks.has(target) ||
        homelab.restoredDisks.has(target) ||
        homelab.vmCopies.has(target)
      ) {
        throw new Problem(
          `${target} is already there. Choose a name that isn't in use.`,
          409,
        );
      }
      progress.step(`Restoring the disk of ${name}`);
      await wait(1200);
      homelab.restoredDisks.add(target);
      homelab.knownDisks.add(target);
    },

    async sealBackupSecrets(machineId, { password, rclone }) {
      await wait(500);
      const sealed = (text: string) => `ENC[${text.length} characters]\n`;
      const files = [
        ...(rclone ? [["backup/rclone.conf", sealed(rclone)] as const] : []),
        ...(password ? [["backup.env", sealed(password)] as const] : []),
      ].map(([name, text]) => ({
        file: gitFile("example/homelab", "main", `${machineId}/${name}`),
        text,
      }));
      return { files };
    },

    machineFile,

    async waitForTarget(id) {
      await wait(1500);
      const [machineId = "", name = ""] = id.split("/");
      const own = all.find((one) => one.machineId === machineId);
      if (!own || own.targets.some((one) => one.id === id)) return;
      const text = homelab.machineFiles.get(machineFile(machineId));
      if (text !== undefined) {
        syncSampleBackups(homelab, machineId, text);
        own.hasPassword = true;
        publish();
        if (own.targets.some((one) => one.id === id)) return;
      }
      own.hasPassword = true;
      own.targets = [
        ...own.targets,
        {
          ...{ id, name, problems: [], nextAt: nextAt(3) },
          kind: name === usb ? "disk" : name === drive ? "cloud" : "folder",
          ...(name === usb && {
            ...{ nextAt: undefined },
            disk: { isThere: true, mayBeRemoved: true },
          }),
        },
      ];
      for (const item of own.items) {
        if (!item.isLeftOut) item.copies = [...item.copies, { target: name }];
      }
      publish();
    },
  };
}
