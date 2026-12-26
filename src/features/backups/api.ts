import { asker } from "../../core/asker.ts";
import type { Den } from "../../core/den.ts";
import {
  type BackupsDriver,
  Problem,
  type Progress,
} from "../../core/drivers.ts";
import { type Api, readBody, textField } from "../../core/http.ts";
import { hideInLog } from "../../core/log.ts";
import type { BackupTarget, MachineBackups } from "../../core/types.ts";
import {
  addBackupTarget,
  type NewBackupTarget,
  readRemoteName,
} from "../../config/add-backup.ts";

import { selectionApi } from "./selection-api.ts";
import { vmCopyApi } from "./vm-copy-api.ts";

const hour = 60 * 60_000;
/** A first backup of everything can take days on a slow line. */
const longMs = 3 * 24 * hour;

type Work = {
  title: (name: string) => string;
  run: (
    driver: BackupsDriver,
    target: string,
    progress: Progress,
  ) => Promise<void>;
};
const works: Record<string, Work> = {
  "back-up": {
    title: (name) => `Back up selected data to ${name}`,
    run: (driver, target, progress) => driver.backUp(target, progress),
  },
  "check-backups": {
    title: (name) => `Check the backups in ${name}`,
    run: (driver, target, progress) => driver.checkBackups(target, progress),
  },
  "repair-backups": {
    title: (name) => `Repair the backups in ${name}`,
    run: (driver, target, progress) => driver.repairBackups(target, progress),
  },
  "test-backups": {
    title: (name) => `Restore a sample from ${name}`,
    run: (driver, target, progress) => driver.testRestore(target, progress),
  },
};

export function backupsApi(den: Den): Api {
  const { state, operations } = den;
  function findMachine(id: string) {
    const found = state.find("backups", id);
    if (!found) throw new Problem("This machine has no backups.", 404);
    return found;
  }
  function findTarget(id: string): {
    target: BackupTarget;
    machine: MachineBackups;
    driver: BackupsDriver;
  } {
    const { entry, driver } = findMachine(id.split("/")[0]!);
    const target = entry.targets.find((one) => one.id === id);
    if (!target) {
      throw new Problem("Backups don't go there anymore.", 404);
    }
    return { target, machine: entry, driver };
  }
  const nameOf = (machineId: string) =>
    state.read().machines.find(({ id }) => id === machineId)?.name ?? machineId;

  /** Starts a change of what is in a target, one at a time. */
  function change(
    { id, name }: Pick<BackupTarget, "id" | "name">,
    action: string,
    title: string,
    run: (progress: Progress) => Promise<void>,
  ): Response {
    const target = { kind: "backup" as const, id, name };
    const timeoutMs = longMs;
    return Response.json(
      operations.start({ title, action, target, timeoutMs }, run),
    );
  }

  return {
    ...selectionApi(den),
    ...vmCopyApi(den),
    "/api/backups/run": {
      async POST(request) {
        const body = await readBody(request);
        const { target, driver } = findTarget(textField(body, "id"));
        const action = textField(body, "action");
        const work = Object.hasOwn(works, action) ? works[action] : undefined;
        if (!work) throw new Problem("Nobody can do that with backups.", 400);
        if (asker.getStore() !== undefined && action !== "back-up") {
          throw new Problem(
            "The command line can't do this. Use SnakeDen in a browser.",
            403,
          );
        }
        if (target.busy) {
          throw new Problem(
            `${target.name} is busy with something else. Try again when it's done.`,
            409,
          );
        }
        return change(target, action, work.title(target.name), (progress) =>
          work.run(driver, target.id, progress),
        );
      },
    },

    "/api/backups/stop": {
      async POST(request) {
        const { target, driver } = findTarget(
          textField(await readBody(request), "id"),
        );
        // Nothing else can be stopped, and least of all the next backup by mistake.
        if (!target.busy) {
          throw new Problem(`Nothing goes to ${target.name} right now.`, 409);
        }
        const goesOn = operations.expectStop(
          { kind: "backup", id: target.id },
          Object.keys(works),
        );
        try {
          await driver.stopBackup(target.id);
        } catch (error) {
          goesOn();
          throw error;
        }
        return new Response(null, { status: 204 });
      },
    },

    /** Only those that an alert has named, with a date that can't be right. */
    "/api/backups/delete-future": {
      async POST(request) {
        const { target, driver } = findTarget(
          textField(await readBody(request), "id"),
        );
        const backups = target.problems.flatMap(({ backups }) => backups ?? []);
        if (backups.length === 0) {
          throw new Problem("All dates are right by now.", 409);
        }
        return change(
          target,
          "delete-backups",
          `Delete the backups with a wrong date in ${target.name}`,
          (progress) =>
            driver.removeFutureBackups(target.id, backups, progress),
        );
      },
    },

    "/api/backups/list": {
      async GET(request) {
        const { searchParams } = new URL(request.url);
        const { entry, driver } = findMachine(
          searchParams.get("machine") ?? "",
        );
        const item = searchParams.get("item") ?? "";
        return Response.json(await driver.listBackups(entry.id, item));
      },
    },

    "/api/backups/browse": {
      async GET(request) {
        const { searchParams } = new URL(request.url);
        const { target, driver } = findTarget(searchParams.get("target") ?? "");
        const backup = searchParams.get("backup") ?? "";
        const path = searchParams.get("path") ?? "";
        return Response.json(
          await driver.browseBackup(target.id, backup, path),
        );
      },
    },

    "/api/backups/restore-files": {
      async POST(request) {
        const body = await readBody(request);
        const { target, driver } = findTarget(textField(body, "target"));
        const backup = textField(body, "backup");
        const path = textField(body, "path");
        const name = path.split("/").at(-1);
        return change(
          // Whoever has lost something doesn't want to wait for the backup that runs.
          { id: `${target.id}/files`, name: target.name },
          "restore-files",
          `Restore ${name} from ${target.name}`,
          (progress) =>
            driver.restoreFiles({ target: target.id, backup, path }, progress),
        );
      },
    },

    "/api/backups/restore-app": {
      async POST(request) {
        const body = await readBody(request);
        const { target, machine, driver } = findTarget(
          textField(body, "target"),
        );
        const item = machine.items.find(({ id }) => id === body.item);
        const name = /^app:(.+)$/.exec(textField(body, "item"))?.[1];
        if (!name) throw new Problem("Only an app can be restored so.", 400);
        const restores = {
          target: target.id,
          backup: textField(body, "backup"),
          version:
            body.version === "then" ? ("then" as const) : ("now" as const),
        };
        // The displayed date is a reminder. Only the backup ID selects what to restore.
        const at = typeof body.at === "string" ? Date.parse(body.at) : NaN;
        const from = {
          ...restores,
          ...(typeof body.accepts === "string" && { accepts: body.accepts }),
        };
        const id = item?.appId ?? `${machine.machineId}/${name}`;
        const app = { kind: "app" as const, id, name: item?.name ?? name };
        // Only repeat a warning the machine actually gave for this copy in the history.
        const difference =
          from.accepts &&
          operations
            .page({ targetId: id, targetKind: "app" })
            .operations.find(
              (one) =>
                one.asks === from.accepts &&
                one.restores?.target === restores.target &&
                one.restores.backup === restores.backup &&
                one.restores.version === restores.version,
            )?.asks;
        return Response.json(
          operations.start(
            {
              ...{ title: `Restore ${app.name}`, action: "restore" },
              ...{ target: app, timeoutMs: 12 * hour },
              restores: {
                ...restores,
                ...(difference && { difference }),
                ...(Number.isFinite(at) && { at: new Date(at).toISOString() }),
              },
            },
            (progress) =>
              driver.restoreApp(
                { machineId: machine.machineId, name },
                ...([from, progress] as const),
              ),
          ),
        );
      },
    },

    /** For a machine that was installed anew. */
    "/api/backups/restore-machine": {
      async POST(request) {
        const { target, driver } = findTarget(
          textField(await readBody(request), "id"),
        );
        return change(
          target,
          "restore-machine",
          `Restore missing apps from ${target.name}`,
          (progress) => driver.restoreMachine(target.id, progress),
        );
      },
    },

    /** Puts another place for backups into Git, with what it needs to sign in. */
    "/api/backups/targets": {
      async POST(request) {
        const body = await readBody(request);
        const { entry, driver } = findMachine(textField(body, "machine"));
        const { machineId, targets, hasPassword } = entry;
        const password = typeof body.password === "string" && body.password;
        const rclone = typeof body.rclone === "string" && body.rclone.trim();
        hideInLog([password, rclone].filter((one) => one !== false));
        if (!hasPassword && !password) {
          throw new Problem("The backups need a password first.", 400);
        }
        const wanted = readTarget(body, machineId, rclone || undefined);
        const id = `${machineId}/${wanted.name}`;
        const isTaken = targets.some(
          ({ name }) => name.toLowerCase() === wanted.name.toLowerCase(),
        );
        if (isTaken) {
          throw new Problem(
            `Backups already go to something called ${wanted.name}. Choose another name.`,
            409,
          );
        }
        const github = state.updatesDriver();
        if (!github)
          throw new Problem(
            "Set GITHUB_REPO and GITHUB_TOKEN for SnakeDen first.",
            409,
          );
        const file = driver.machineFile(machineId);
        // What can go wrong with the settings goes wrong here, before anything is in Git.
        const [now] = await github.readFiles([file]);
        addTo(now!.text, withRemote(wanted, "new"));

        const operation = operations.start(
          {
            title: `Add ${wanted.name}`,
            action: "add",
            target: { kind: "backup", id, name: wanted.name },
            timeoutMs: 5 * 60_000,
          },
          async (progress) => {
            const message = `Back up ${nameOf(machineId)} to ${wanted.name}`;
            const secrets = {
              ...(!hasPassword && password && { password }),
              ...(rclone && { rclone }),
            };
            const hasSecrets = Object.keys(secrets).length > 0;
            if (hasSecrets) {
              progress.step("Encrypting what only the machine may read");
            }
            const { files, remote } = hasSecrets
              ? await driver.sealBackupSecrets(machineId, secrets)
              : { files: [], remote: undefined };
            const target = remote ? withRemote(wanted, remote) : wanted;
            progress.step("Saving it in Git");
            // All at once, so that the machine never sees a place that it can't sign in to.
            await github.changeFiles(
              [
                ...files.map(({ file, text }) => ({
                  ...{ file, change: () => text },
                })),
                { file, change: (text) => addTo(text, target) },
              ],
              message,
            );
            progress.step(`Waiting until ${nameOf(machineId)} has it`);
            await driver.waitForTarget(id);
            // Nobody wants to wait for the night. A disk begins by itself, and later ones follow their time.
            if (wanted.kind === "disk") return;
            void driver.backUp(id, { step() {} }).catch(() => {});
          },
        );
        return Response.json(operation);
      },
    },
  };
}

/**
 * With another name for the online storage. Only the machine knows whether there is one with the given
 * name already, which can be another account with the same folder in it.
 */
const withRemote = (
  target: NewBackupTarget,
  remote: string,
): NewBackupTarget =>
  target.kind === "rclone"
    ? { ...target, path: target.path.replace(/^[^:]*/, remote) }
    : target;

function addTo(text: string, target: NewBackupTarget): string {
  const result = addBackupTarget(text, target);
  if ("mistake" in result) throw new Problem(result.mistake, 409);
  return result.text;
}

function readTarget(
  body: Record<string, unknown>,
  machineId: string,
  rclone: string | undefined,
): NewBackupTarget {
  const name = textField(body, "name").trim();
  const schedule = () => textField(body, "schedule");
  switch (body.kind) {
    case "cloud": {
      if (!rclone)
        throw new Problem(
          "Paste the rclone section for this destination.",
          400,
        );
      const remote = readRemoteName(rclone);
      if ("mistake" in remote) throw new Problem(remote.mistake, 400);
      const folder = textField(body, "path").trim() || `backups/${machineId}`;
      return {
        ...{ name, kind: "rclone", path: `${remote.name}:${folder}` },
        schedule: schedule(),
      };
    }
    case "folder":
      return {
        ...{ name, kind: "folder", path: textField(body, "path").trim() },
        schedule: schedule(),
      };
    case "disk":
      return {
        ...{ name, kind: "disk", uuid: textField(body, "uuid") },
        everyDays: Number(body.everyDays) || 30,
      };
    default:
      throw new Problem("Backups can't go there.", 400);
  }
}
