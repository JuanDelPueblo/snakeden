import type { Den } from "../../core/den.ts";
import {
  type ConsoleSize,
  type MachinesDriver,
  type Progress,
  type OpenConsole,
  Problem,
} from "../../core/drivers.ts";
import {
  acceptSocket,
  type Api,
  readBody,
  textField,
} from "../../core/http.ts";
import { MachineSettings, orProblem } from "../../core/machine-settings.ts";
import type { Vm, VmAction } from "../../core/types.ts";
import {
  addVm,
  changeVm,
  type NewVm,
  read,
  removeVm,
  type VmChange,
} from "../../config/change-machine.ts";
import {
  describeLeastSize,
  fromGigabytes,
  wholeGigabytes,
} from "../../config/disk-size.ts";
import { sshKeys } from "../../config/machine.ts";
import { vmImages } from "../../config/vm-images.ts";
import type { VmOptions, VmSettings } from "./vm-options.ts";

const verbs: Record<VmAction, string> = {
  start: "Start",
  stop: "Stop",
  restart: "Restart",
};
const minute = 60_000;
// A guest that installs updates while it shuts down can take many minutes.
const timeoutMs = 20 * minute;
/** A whole system has to be downloaded first. */
const longMs = 2 * 60 * minute;

export type VmsApiOptions = {
  /** Where browsers reach the den. */
  origin: string;
  /** Only tests have their own. */
  fetchKeys?: (user: string) => Promise<string[]>;
};

export const vmsApi =
  ({ origin, fetchKeys = keysOnGitHub }: VmsApiOptions) =>
  ({ state, operations }: Den): Api => {
    function find(id: string) {
      const found = state.find("vms", id);
      if (!found) throw new Problem("This VM doesn't exist anymore.", 404);
      return found;
    }
    const targetOf = ({ id, name }: Pick<Vm, "id" | "name">) => ({
      ...{ kind: "vm" as const, id, name },
    });

    /** For the snapshots of a VM. Only saving doesn't name one of them. */
    function changeState(
      body: Record<string, unknown>,
      {
        action,
        title,
        run,
      }: {
        action: string;
        title: string;
        run: (
          driver: MachinesDriver,
          vm: string,
          state: string | undefined,
          progress: Progress,
        ) => Promise<void>;
      },
    ): Response {
      const { entry: vm } = find(textField(body, "id"));
      const { driver } = new MachineSettings(state, vm.machineId);
      if (!vm.states) {
        throw new Problem(`${vm.name} can't have snapshots.`, 409);
      }
      const id = action === "save-state" ? undefined : textField(body, "state");
      if (id && !vm.states.some((one) => one.id === id)) {
        throw new Problem("This snapshot isn't there anymore.", 404);
      }
      return Response.json(
        operations.start(
          {
            ...{ title: `${title} ${vm.name}`, action, timeoutMs: longMs },
            target: targetOf(vm),
          },
          (progress) => run(driver, vm.id, id, progress),
        ),
      );
    }

    return {
      "/api/vms/action": {
        async POST(request) {
          const body = await readBody(request);
          const { entry: vm, driver } = find(textField(body, "id"));
          const action = vm.actions.find((one) => one === body.action);
          if (!action) {
            throw new Problem(
              `${vm.name} can't do that right now. Check its state and try again.`,
              409,
            );
          }
          const operation = operations.start(
            {
              title: `${verbs[action]} ${vm.name}`,
              action,
              target: targetOf(vm),
              timeoutMs,
            },
            (progress) => driver.changeVm(vm.id, action, progress),
          );
          return Response.json(operation);
        },
      },

      "/api/vms/options": {
        async GET(request) {
          const { searchParams } = new URL(request.url);
          const id = searchParams.get("machine") ?? "";
          const settings = new MachineSettings(state, id);
          const [text, { pools, isos }] = await Promise.all([
            settings.read(),
            settings.driver.findPlaces(id),
          ]);
          const options: VmOptions = {
            ...{ pools, isos },
            images: vmImages.map(({ id, name, minBytes }) => ({
              ...{ id, name, minSize: wholeGigabytes(minBytes) },
            })),
            ...whyNot(text),
          };
          return Response.json(options);
        },
      },

      "/api/vms/add": {
        async POST(request) {
          const body = await readBody(request);
          const machineId = textField(body, "machine");
          const settings = new MachineSettings(state, machineId);
          const wanted = await readVm(body, fetchKeys);
          const text = await settings.read();
          const { problem } = whyNot(text);
          if (problem) throw new Problem(problem, 409);
          const { disks, pools } = await settings.driver.findPlaces(machineId);
          const pool = textField(body, "pool");
          if (!pools.some(({ name }) => name === pool)) {
            throw new Problem(`${settings.name} has no pool ${pool}.`, 409);
          }
          const vm: NewVm = {
            ...wanted,
            disk: freeName(`${pool}/vms/${wanted.name}`, disks),
          };
          // What can go wrong with the settings goes wrong here, before anything has happened.
          orProblem(addVm(text, vm));
          const title = `Add the VM ${vm.name}`;
          return Response.json(
            operations.start(
              {
                ...{ title, action: "add", timeoutMs: longMs },
                target: targetOf({
                  ...{ id: `${machineId}/${vm.name}`, name: vm.name },
                }),
              },
              (progress) =>
                settings.add(
                  (text) => addVm(text, vm),
                  `${title} to ${settings.name}`,
                  progress,
                  // Nothing was ever on this disk that anybody could miss.
                  () =>
                    settings.driver.deleteVm(
                      `${machineId}/${vm.name}`,
                      ...([vm.disk, { step() {} }] as const),
                    ),
                ),
            ),
          );
        },
      },

      "/api/vms/settings": {
        async GET(request) {
          const { searchParams } = new URL(request.url);
          const { entry: vm } = find(searchParams.get("id") ?? "");
          const settings = new MachineSettings(state, vm.machineId);
          const found = read(await settings.read());
          const now =
            "machine" in found
              ? found.machine.vms.find((one) => isSame(vm, one.name))
              : undefined;
          if (!now) {
            throw new Problem("This VM isn't in Git anymore.", 404);
          }
          const answer: VmSettings = {
            ...{ cpus: now.cpus, memory: now.memory / 1024 },
            ...{ autostart: now.autostart, canGrow: !now.disk.startsWith("/") },
            ...(now.size && { diskBytes: now.size }),
            ...(now.iso && { iso: now.iso }),
          };
          return Response.json(answer);
        },
        async POST(request) {
          const body = await readBody(request);
          const { entry: vm } = find(textField(body, "id"));
          const settings = new MachineSettings(state, vm.machineId);
          const change: VmChange = {
            ...{ cpus: numberIn(body, "cpus"), memory: memoryIn(body) },
            ...(body.size !== undefined && { size: diskSizeIn(body) }),
            autostart: body.autostart === true,
            ...(body.withoutIso === true && { withoutIso: true }),
          };
          const name = nameOf(vm);
          const text = await settings.read();
          const before = read(text);
          const size =
            "machine" in before &&
            before.machine.vms.find((one) => one.name === name)?.size;
          if (size && change.size !== undefined && change.size < size) {
            throw new Problem(
              `Its disk has ${describeLeastSize(size)}, and a disk can't get smaller.`,
              400,
            );
          }
          orProblem(changeVm(text, name, change));
          const title = `Change ${vm.name}`;
          return Response.json(
            operations.start(
              {
                ...{ title, action: "change", timeoutMs },
                target: targetOf(vm),
              },
              (progress) =>
                settings.change(
                  (text) => changeVm(text, name, change),
                  `Change the VM ${vm.name} on ${settings.name}`,
                  progress,
                ),
            ),
          );
        },
      },

      "/api/vms/remove": {
        async POST(request) {
          const body = await readBody(request);
          const { entry: vm } = find(textField(body, "id"));
          const settings = new MachineSettings(state, vm.machineId);
          // The one that the person has read. A file always stays.
          const disk =
            body.keepDisk === false ? textField(body, "disk") : undefined;
          if (disk !== undefined && disk !== vm.disk) {
            throw new Problem(
              `${vm.name} has another disk by now. Look at it and try again.`,
              409,
            );
          }
          if (disk?.startsWith("/")) {
            throw new Problem("Its disk is a file, and those stay.", 409);
          }
          const name = nameOf(vm);
          orProblem(removeVm(await settings.read(), name));
          return Response.json(
            operations.start(
              {
                ...{ title: `Remove ${vm.name}`, action: "remove", timeoutMs },
                target: targetOf(vm),
              },
              async (progress) => {
                const isPart: typeof progress = {
                  ...progress,
                  continues: (job) => progress.continues?.(job, true),
                };
                await settings.change(
                  (text) => removeVm(text, name),
                  `Remove the VM ${vm.name} from ${settings.name}`,
                  isPart,
                );
                await settings.driver.deleteVm(vm.id, disk, progress);
              },
            ),
          );
        },
      },

      "/api/vms/save": {
        POST: async (request) =>
          changeState(await readBody(request), {
            ...{ action: "save-state", title: "Take a snapshot of" },
            run: (driver, vm, _, progress) => driver.saveVm(vm, progress),
          }),
      },
      "/api/vms/undo": {
        POST: async (request) =>
          changeState(await readBody(request), {
            ...{ action: "undo-state", title: "Go back to a snapshot of" },
            run: (driver, vm, state, progress) =>
              driver.undoVm(vm, state!, progress),
          }),
      },
      "/api/vms/delete-state": {
        POST: async (request) =>
          changeState(await readBody(request), {
            ...{ action: "delete-state", title: "Delete a snapshot of" },
            run: (driver, vm, state, progress) =>
              driver.deleteVmState(vm, state!, progress),
          }),
      },

      /** The bytes of its screen and of the keyboard. A text is the size of the window, as JSON. */
      "/api/vms/console": {
        GET(request, server) {
          const { searchParams } = new URL(request.url);
          const { entry: vm } = find(searchParams.get("id") ?? "");
          const { driver } = new MachineSettings(state, vm.machineId);
          const size = sizeIn(Object.fromEntries(searchParams));
          let line: OpenConsole | undefined;
          return acceptSocket(request, server, origin, {
            open(send, close) {
              const end = (problem?: Problem) => {
                send(JSON.stringify({ problem: problem?.message }));
                close();
              };
              try {
                line = driver.openConsole(vm.id, size, { tell: send, end });
              } catch (error) {
                if (!(error instanceof Problem)) throw error;
                end(error);
              }
            },
            message(data) {
              if (typeof data === "string") line?.resize(sizeIn(parse(data)));
              else line?.input(data);
            },
            closed: () => line?.close(),
          });
        },
      },
    };
  };

function parse(text: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null ? { ...value } : {};
  } catch {
    return {};
  }
}

function sizeIn(given: Record<string, unknown>): ConsoleSize {
  const between = (value: unknown, usual: number) => {
    const number = Math.floor(Number(value));
    return number >= 1 ? Math.min(number, 500) : usual;
  };
  const { columns, rows } = given;
  return { columns: between(columns, 80), rows: between(rows, 24) };
}

/** As machine.toml calls it. */
const nameOf = ({ id, machineId }: Vm) => id.slice(machineId.length + 1);
const isSame = (vm: Vm, name: string) => nameOf(vm) === name;

function whyNot(text: string): { problem?: string } {
  const found = read(text);
  if ("mistake" in found) {
    return { problem: "machine.toml has a mistake. Correct it in Git first." };
  }
  const { network } = found.machine;
  return network?.bridge
    ? {}
    : {
        problem:
          "VMs need a bridge into your network, and machine.toml has none. Add [network] with a bridge there first.",
      };
}

function numberIn(body: Record<string, unknown>, name: string): number {
  const value = body[name];
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new Problem("Use whole numbers above zero.", 400);
  }
  return value;
}

/** The page has it in GB. */
function diskSizeIn({ size }: Record<string, unknown>): number {
  if (typeof size !== "number" || !Number.isInteger(size) || size < 1) {
    throw new Problem("Write the size of the disk in whole GB.", 400);
  }
  return fromGigabytes(size);
}

/** In MiB. The page has halves of a GiB too. */
function memoryIn(body: Record<string, unknown>): number {
  const { memory } = body;
  const mebibytes = typeof memory === "number" ? memory * 1024 : Number.NaN;
  if (!Number.isInteger(mebibytes) || mebibytes < 256) {
    throw new Problem("Give it at least 0.25 GB of memory.", 400);
  }
  return mebibytes;
}

async function readVm(
  body: Record<string, unknown>,
  fetchKeys: (user: string) => Promise<string[]>,
): Promise<Omit<NewVm, "disk">> {
  const base = {
    ...{ name: textField(body, "name"), cpus: numberIn(body, "cpus") },
    ...{ memory: memoryIn(body), size: diskSizeIn(body) },
    ...{ mac: newMac(), autostart: body.autostart !== false },
  };
  if (typeof body.iso === "string") {
    return { ...base, iso: textField(body, "iso") };
  }
  const image = textField(body, "image");
  const login = textField(body, "login");
  const keys =
    typeof body.github === "string"
      ? await fetchKeys(textField(body, "github").trim())
      : linesOf(body.keys);
  if (keys.length === 0) {
    throw new Problem("Add an SSH key, or nobody can sign in.", 400);
  }
  const wrong = keys.find((key) => !sshKeys.is(key));
  if (wrong !== undefined) {
    throw new Problem(
      /PRIVATE KEY/.test(wrong)
        ? "This is a private key. Paste the public one, from the file that ends with .pub."
        : 'This isn\'t a public SSH key. A public one begins like "ssh-ed25519 AAAA".',
      400,
    );
  }
  return { ...base, image, login, sshKeys: keys };
}

const linesOf = (text: unknown) =>
  typeof text === "string" && text.length <= 20_000
    ? text
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line && !line.startsWith("#"))
    : [];

/** Locally given addresses begin so, and nobody else hands these out. */
const newMac = () =>
  [0x02, ...crypto.getRandomValues(new Uint8Array(5))]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join(":");

/** The disk of a VM that was removed may still be there, and must not become that of a new one. */
function freeName(wanted: string, taken: string[]): string {
  let name = wanted;
  for (let i = 2; taken.includes(name); i++) name = `${wanted}-${i}`;
  return name;
}

/** Everybody can read the public keys of a user there. */
async function keysOnGitHub(user: string): Promise<string[]> {
  if (!/^[A-Za-z0-9](-?[A-Za-z0-9]){0,38}$/.test(user)) {
    throw new Problem("This isn't a user name of GitHub.", 400);
  }
  const answer = await fetch(`https://github.com/${user}.keys`, {
    signal: AbortSignal.timeout(15_000),
  }).catch(() => undefined);
  if (answer?.status === 404) {
    throw new Problem(`GitHub has no user named ${user}.`, 404);
  }
  if (!answer?.ok) {
    throw new Problem("GitHub doesn't answer. Paste the key instead.", 502);
  }
  const keys = linesOf((await answer.text()).slice(0, 20_000)).slice(0, 10);
  if (keys.length === 0) {
    throw new Problem(`${user} has no SSH key on GitHub. Paste one.`, 404);
  }
  return keys;
}
