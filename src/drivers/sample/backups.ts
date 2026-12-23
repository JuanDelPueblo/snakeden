import {
  type BackupsDriver,
  gitFile,
  NeedsAgreement,
  Problem,
  type Progress,
  type Report,
} from "../../core/drivers.ts";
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
          copies: [{ target: "Another pool", at: ago(7 * hour) }],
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
          uuid: "0b2a7a52-5d0c-4a5e-9f0e-0e6d3a3c1b7a",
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
): BackupsDriver {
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
  /** Says what it does, and can be stopped between two steps. */
  const stopped = new Set<string>();
  async function work(
    { id }: BackupTarget,
    progress: Progress,
    steps: string[],
  ): Promise<void> {
    stopped.delete(id);
    try {
      for (const step of steps) {
        progress.step(step);
        find(id).target.busy = { step, startedAt: new Date().toISOString() };
        publish();
        for (let i = 0; i < 6; i++) {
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

  return {
    ...{ id: source, name: "Backups" },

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
      const names = own.items
        .filter(({ copies }) =>
          copies.some((one) => one.target === target.name),
        )
        .slice(0, 3)
        .map(({ name }) => `Backing up ${name}`);
      await work(target, progress, [...names, "Removing old backups"]);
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
        `It's in ${name}.restored-${new Date().toISOString().slice(0, 10)} next to where it was.`,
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
