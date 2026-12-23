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
  // A slow disk and a year of updates.
  "install-updates": 45 * minute,
  // The apps alone have ten minutes to come back.
  restart: 20 * minute,
  "go-back": 15 * minute,
  "update-helper": 10 * minute,
  remove: 5 * minute,
};

const longestName = 60;
/** The address of the page that adds machines, which would hide the page of a machine with this id. */
const takenId = "add";

type Body = Record<string, unknown>;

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
      canGetHelper,
    }: Machine): MachineSystem {
      if (online === false) {
        throw new Problem(`${name} is offline. Turn it on and try again.`, 409);
      }
      if (!system) {
        if (canGetHelper) {
          throw new Problem(
            `${name} isn't set up for this yet. Set it up first.`,
            409,
          );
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

    /** For what stops everything on the machine, or takes it away. */
    function refuseDuringChanges({ id }: Machine): void {
      const other = state
        .read()
        .operations.find(
          ({ status, target }) =>
            status === "running" && target.id.startsWith(`${id}/`),
        );
      if (!other) return;
      throw new Problem(
        `"${other.title}" is still running. Try again when it's done.`,
        409,
      );
    }

    /** Afterwards, nobody could go on with these here. */
    function refuseUnfinished({ id, name }: Machine): void {
      const { installs, apps } = state.read();
      const goesBack = apps.find(
        ({ machineId, undo }) => machineId === id && undo?.unfinished,
      );
      if (goesBack) {
        throw new Problem(
          `${goesBack.name} is going back to an older version. Finish or stop that first.`,
          409,
        );
      }
      const left = installs.find(
        (one) => one.machineId === id && one.state !== "kept",
      );
      if (!left) return;
      const what = left.state === "removing" ? "removal" : "install";
      throw new Problem(
        `The ${what} of ${left.name} on ${name} isn't finished. Finish it first${what === "install" ? ", or remove the app" : ""}.`,
        409,
      );
    }

    function start(
      { id, name }: Machine,
      action: keyof typeof patience,
      title: string,
      run: (progress: Progress) => Promise<void>,
    ): Response {
      const operation = operations.start(
        {
          title,
          action,
          target: { kind: "machine", id, name },
          timeoutMs: patience[action],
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
            return Response.json(await care.invite({ name: nameField(body) }));
          }
          const { id, name, canGetHelper, canGetApps } = findMachine(body);
          if (!canGetHelper && !canGetApps) {
            throw new Problem(`${name} can't be set up here.`, 409);
          }
          return Response.json(await care.invite({ id }));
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

      "/api/machines/updates/install": {
        async POST(request) {
          const body = await readBody(request);
          const machine = findMachine(body);
          const seen = textField(body, "seen");
          const { updates } = open(machine);
          if (!updates?.count) {
            throw new Problem(
              `${machine.name} has no updates to install. Check for new ones first.`,
              409,
            );
          }
          // An update of Docker stops everything for a moment.
          refuseDuringChanges(machine);
          return start(
            machine,
            "install-updates",
            `Install updates on ${machine.name}`,
            (progress) => care.installUpdates(machine.id, seen, progress),
          );
        },
      },

      "/api/machines/restart": {
        async POST(request) {
          const body = await readBody(request);
          const machine = findMachine(body);
          const seen = textField(body, "seen");
          const apps = textList(body, "apps");
          open(machine);
          refuseDuringChanges(machine);
          return start(
            machine,
            "restart",
            `Restart ${machine.name}`,
            (progress) => care.restart(machine.id, seen, apps, progress),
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
          const seen = textField(body, "seen");
          if (!open(machine).previous) {
            throw new Problem(
              `${machine.name} has no previous system to go back to.`,
              409,
            );
          }
          return start(
            machine,
            "go-back",
            `Go back to the previous system on ${machine.name}`,
            (progress) => care.goBack(machine.id, seen, progress),
          );
        },
      },

      "/api/machines/update-helper": {
        async POST(request) {
          const machine = findMachine(await readBody(request));
          if (!open(machine).helperUpdate) {
            throw new Problem(
              `SnakeDen's program on ${machine.name} is up to date.`,
              409,
            );
          }
          return start(
            machine,
            "update-helper",
            `Update SnakeDen's program on ${machine.name}`,
            (progress) => care.updateHelper(machine.id, progress),
          );
        },
      },

      // Not a change like the others, because one that never ends could stand in its way.
      "/api/machines/expel": {
        async POST(request) {
          const { id } = findMachine(await readBody(request));
          return Response.json({ note: await care.expel(id) });
        },
      },

      "/api/machines/remove": {
        async POST(request) {
          const machine = findMachine(await readBody(request));
          const { id, name, online, joined } = machine;
          if (!joined) {
            throw new Problem(
              `${name} is in the machine list file. Take it out there and restart SnakeDen.`,
              409,
            );
          }
          if (online !== false) {
            // This throws while the system that knows the apps hasn't answered yet.
            state.find("apps", id);
            refuseDuringChanges(machine);
            refuseUnfinished(machine);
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
