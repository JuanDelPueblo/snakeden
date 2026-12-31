import { addKey } from "../../config/add-key.ts";
import { machineFile } from "../../config/check-repo.ts";
import type { Den } from "../../core/den.ts";
import { Problem, type Progress } from "../../core/drivers.ts";
import { type Api, readBody, textField } from "../../core/http.ts";
import type { MachineCare } from "../../core/machine-care.ts";
import { machineIdOf } from "../../core/machine-list.ts";
import type { Machine, MachineSystem } from "../../core/types.ts";
import { joinNames } from "./words.ts";

const minute = 60_000;

/** After these, a change says that it takes too long. It still goes on. */
const patience = {
  // A whole system over a slow line.
  "download-update": 45 * minute,
  "resume-updates": 45 * minute,
  // Services restart in between, and packages can be large.
  "install-updates": 60 * minute,
  // The apps alone have ten minutes to come back.
  restart: 20 * minute,
  // One by date has to be downloaded first.
  "go-back": 45 * minute,
  "update-agent": 10 * minute,
  remove: 5 * minute,
};

const longestName = 60;
/** The address of the page that adds machines, which would hide the page of a machine with this id. */
const takenId = "add";

type Body = Record<string, unknown>;

/** Everything in it is optional, so this says where to read about it. */
const firstMachineFile =
  "# Settings of this machine, such as its shares and VMs. The page about the config repo explains them.\n";

export function machinesApi(care: MachineCare): (den: Den) => Api {
  return ({ state, operations }) => {
    function findMachine(body: Body): Machine {
      const id = textField(body, "id");
      const machine = state.read().machines.find((one) => one.id === id);
      if (!machine) {
        throw new Problem("This machine doesn't exist anymore.", 404);
      }
      return machine;
    }

    /** What the machine says about itself, if it can be asked to do something now. */
    function reach({
      name,
      online,
      system,
      canSetUpAgain,
    }: Machine): MachineSystem {
      if (online === false) {
        throw new Problem(`${name} is offline. Turn it on and try again.`, 409);
      }
      if (!system) {
        if (canSetUpAgain) {
          throw new Problem(`${name} has to be set up again first.`, 409);
        }
        throw new Problem(
          `${name} hasn't answered yet. Try again in a moment.`,
          409,
        );
      }
      return system;
    }

    /** The same for what changes the machine. */
    function open(machine: Machine): MachineSystem {
      const system = reach(machine);
      if (system.problem) throw new Problem(system.problem, 409);
      return system;
    }

    function start(
      { id, name }: Machine,
      action: keyof typeof patience,
      title: string,
      run: (progress: Progress) => Promise<void>,
      installsUpdate = false,
    ): Response {
      const operation = operations.start(
        {
          title,
          action,
          target: { kind: "machine", id, name },
          timeoutMs: patience[action],
          ...(installsUpdate && { installsUpdate: true }),
        },
        run,
      );
      return Response.json(operation);
    }

    return {
      "/api/machines/invite": {
        async POST(request) {
          const body = await readBody(request);
          if (body.id === undefined) {
            return Response.json(care.invite({ name: nameField(body) }));
          }
          const { id, name, canSetUpAgain } = findMachine(body);
          if (!canSetUpAgain) {
            throw new Problem(`${name} is already set up.`, 409);
          }
          return Response.json(care.invite({ id }));
        },
      },

      "/api/machines/save-key": {
        async POST(request) {
          const body = await readBody(request);
          const { id, name, missingKey } = findMachine(body);
          const seen = textField(body, "publicKey");
          if (missingKey?.publicKey !== seen || missingKey.hasOther) {
            throw new Problem(
              `Something about the key of ${name} has changed. Look at it again.`,
              409,
            );
          }
          const github = state.updatesDriver();
          if (!github)
            throw new Problem(
              "Set GITHUB_REPO and GITHUB_TOKEN for SnakeDen first.",
              409,
            );
          await github.changeFiles(
            [
              {
                file: missingKey.file,
                change(text) {
                  const next = addKey(text, id, seen);
                  if (next !== undefined) return next;
                  throw new Problem(
                    `SnakeDen can't change .sops.yaml. Add a rule for ${id} there yourself, with the key ${seen}.`,
                    409,
                  );
                },
              },
              {
                // A folder is only a machine with this file, and then apps can be installed there.
                file: missingKey.file.replace(
                  /[^/:]+$/,
                  `${id}/${machineFile}`,
                ),
                change: (text) => text || firstMachineFile,
              },
            ],
            `Add the key of ${name}`.replace(/\s+/g, " "),
          );
          // The machine sees it with its next look at Git.
          const app = `${id}/`;
          void state
            .appsDrivers()
            .find((driver) => driver.isFor?.(app))
            ?.checkConfig(`agent:${id}`)
            .catch(() => {});
          return new Response(null, { status: 204 });
        },
      },

      "/api/machines/dns/pause": {
        async POST(request) {
          const body = await readBody(request);
          const machine = findMachine(body);
          const { id, name, dns } = machine;
          if (!dns) {
            throw new Problem(`${name} has no DNS server anymore.`, 409);
          }
          if (typeof body.pause !== "boolean") {
            throw new Problem("The request isn't valid. Reload the page.", 400);
          }
          reach(machine);
          const driver = state
            .appsDrivers()
            .find((one) => one.isFor?.(dns.appId));
          if (!driver?.pauseBlocking) {
            throw new Problem(`${name} can't do this.`, 409);
          }
          await driver.pauseBlocking(id, body.pause);
          return new Response(null, { status: 204 });
        },
      },

      "/api/machines/updates/check": {
        async POST(request) {
          const machine = findMachine(await readBody(request));
          reach(machine);
          await care.findUpdates(machine.id);
          return new Response(null, { status: 204 });
        },
      },

      "/api/machines/updates/download": {
        async POST(request) {
          const body = await readBody(request);
          const machine = findMachine(body);
          const seen = textField(body, "seen");
          const { updates } = open(machine);
          if (!updates?.available) {
            throw new Problem(
              `${machine.name} has no update to download. Check for a new one first.`,
              409,
            );
          }
          return start(
            machine,
            "download-update",
            `Download the update for ${machine.name}`,
            (progress) => care.downloadUpdate(machine.id, seen, progress),
          );
        },
      },

      /** Those of a machine with its own Debian. */
      "/api/machines/updates/install": {
        async POST(request) {
          const body = await readBody(request);
          const machine = findMachine(body);
          const seen = textField(body, "seen");
          if (!open(machine).updates?.debian?.count) {
            throw new Problem(`${machine.name} has no updates waiting.`, 409);
          }
          return start(
            machine,
            "install-updates",
            `Install updates on ${machine.name}`,
            (progress) => care.installUpdates(machine.id, seen, progress),
          );
        },
      },

      "/api/machines/updates/resume": {
        async POST(request) {
          const machine = findMachine(await readBody(request));
          if (!open(machine).updates?.pausedAt) {
            throw new Problem(
              `The updates of ${machine.name} aren't paused.`,
              409,
            );
          }
          return start(
            machine,
            "resume-updates",
            `Resume the updates of ${machine.name}`,
            (progress) => care.resumeUpdates(machine.id, progress),
          );
        },
      },

      /** How a file that somebody has changed differs from that of the system. */
      "/api/machines/changed-file": {
        async GET(request) {
          const { searchParams } = new URL(request.url);
          const machine = findMachine({ id: searchParams.get("id") ?? "" });
          const file = searchParams.get("file") ?? "";
          open(machine);
          return Response.json({ diff: await care.showFile(machine.id, file) });
        },
      },

      "/api/machines/restart": {
        async POST(request) {
          const body = await readBody(request);
          const machine = findMachine(body);
          const seen = textField(body, "seen");
          const apps = textList(body, "apps");
          const update =
            body.update === undefined ? undefined : textField(body, "update");
          open(machine);
          const other = state
            .read()
            .operations.find(
              ({ status, target }) =>
                status === "running" && target.id.startsWith(`${machine.id}/`),
            );
          if (other) {
            throw new Problem(
              `"${other.title}" is still running. Try again when it's done.`,
              409,
            );
          }
          return start(
            machine,
            "restart",
            update
              ? `Install the update and restart ${machine.name}`
              : `Restart ${machine.name}`,
            (progress) =>
              care.restart(machine.id, seen, apps, progress, update),
            !!update,
          );
        },
      },

      "/api/machines/disks/test": {
        async POST(request) {
          const body = await readBody(request);
          const machine = findMachine(body);
          const id = textField(body, "disk");
          const { length } = body;
          if (length !== "short" && length !== "long") {
            throw new Problem("The request isn't valid. Reload the page.", 400);
          }
          const disk = open(machine).disks.find((one) => one.id === id);
          if (!disk) {
            throw new Problem(
              `This disk isn't in ${machine.name} anymore.`,
              404,
            );
          }
          if (!disk.canTest) {
            throw new Problem(`Disk ${disk.name} can't test itself.`, 409);
          }
          if (disk.selfTest?.progress !== undefined) {
            throw new Problem(
              `Disk ${disk.name} is still being tested. Try again when that's done.`,
              409,
            );
          }
          await care.testDisk(machine.id, id, length);
          return new Response(null, { status: 204 });
        },
      },

      "/api/machines/go-back": {
        async POST(request) {
          const body = await readBody(request);
          const machine = findMachine(body);
          const { previous, updates } = open(machine);
          const title = `Go back to an older system on ${machine.name}`;
          if (typeof body.version === "string") {
            const { version } = body;
            if (!updates?.versions?.includes(version)) {
              throw new Problem(
                "This version isn't there anymore. Choose another one.",
                409,
              );
            }
            return start(machine, "go-back", title, (progress) =>
              care.switchTo(machine.id, version, progress),
            );
          }
          const seen = textField(body, "seen");
          if (!previous) {
            throw new Problem(
              `${machine.name} has no previous system to go back to.`,
              409,
            );
          }
          return start(machine, "go-back", title, (progress) =>
            care.goBack(machine.id, seen, progress),
          );
        },
      },

      "/api/machines/update-agent": {
        async POST(request) {
          const machine = findMachine(await readBody(request));
          if (!open(machine).agentUpdate) {
            throw new Problem(
              `SnakeDen's program on ${machine.name} is up to date.`,
              409,
            );
          }
          return start(
            machine,
            "update-agent",
            `Update SnakeDen's program on ${machine.name}`,
            (progress) => care.updateAgent(machine.id, progress),
          );
        },
      },

      // Not a change like the others, because one that never ends could stand in its way.
      "/api/machines/expel": {
        async POST(request) {
          const { id } = findMachine(await readBody(request));
          care.expel(id);
          return new Response(null, { status: 204 });
        },
      },

      "/api/machines/remove": {
        async POST(request) {
          const machine = findMachine(await readBody(request));
          const { id, name, online } = machine;
          if (online !== false) {
            // This throws while the system that knows the apps hasn't answered yet.
            state.find("apps", id);
            const apps = state
              .read()
              .apps.filter(
                ({ machineId, state }) =>
                  machineId === id && state !== "stopped",
              );
            if (apps.length > 0) {
              const names =
                apps.length > 3
                  ? `${apps.length} apps`
                  : joinNames(apps.map((app) => app.name));
              throw new Problem(
                `${names} still ${apps.length === 1 ? "runs" : "run"} on ${name}. Stop ${apps.length === 1 ? "it" : "them"} and try again.`,
                409,
              );
            }
          }
          return start(machine, "remove", `Remove ${name}`, (progress) =>
            care.remove(id, progress),
          );
        },
      },
    };
  };
}

function nameField(body: Body): string {
  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (name === "") {
    throw new Problem("Give the machine a name.", 400);
  }
  if (name.length > longestName) {
    throw new Problem(
      `The name can have ${longestName} characters at most.`,
      400,
    );
  }
  const id = machineIdOf(name);
  if (id === "") {
    throw new Problem("The name needs a letter from A to Z or a digit.", 400);
  }
  if (id === takenId) throw new Problem("Choose another name.", 400);
  return name;
}

function textList(body: Body, name: string): string[] {
  const value = body[name];
  const isValid =
    Array.isArray(value) &&
    value.length <= 1000 &&
    value.every((one) => typeof one === "string" && one.length <= 1000);
  if (!isValid) {
    throw new Problem(
      `The request has no valid "${name}". Reload the page.`,
      400,
    );
  }
  return value;
}
