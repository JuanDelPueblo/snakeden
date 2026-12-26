import type { Machine } from "../../config/machine.ts";
import { read } from "../../config/change-machine.ts";
import { changeVmDisk, vmCopyDestination } from "../../config/vm-recovery.ts";
import { contentId } from "../../core/content-id.ts";
import type { Den } from "../../core/den.ts";
import {
  Problem,
  type VmCopySnapshot,
  type Progress,
} from "../../core/drivers.ts";
import { type Api, readBody, textField } from "../../core/http.ts";
import { MachineSettings, orProblem } from "../../core/machine-settings.ts";
import { requireMainOwner } from "./selection-api.ts";

type Destination = { disk: string; to: string };
export type VmRecovery = {
  revision: string;
  name: string;
  machine: string;
  disk: string;
  hasDisk: boolean;
  to?: string;
  next?: Destination;
  previous?: { disk: string; available: boolean };
  copies: VmCopySnapshot[];
  problem?: string;
};

const stale =
  "The VM or its backups changed. Reload the page and choose a copy again.";
const hour = 3_600_000;

// Never reuse a disk or a copy destination, including volumes not mounted by this VM.
function nextDestination(
  machine: Machine,
  disks: string[],
  name: string,
  source: Destination,
): Destination {
  const parent = source.disk.slice(0, source.disk.lastIndexOf("/"));
  const pool = source.to.split("/")[0]!;
  const taken = new Set(disks);
  for (const vm of machine.vms) {
    taken.add(vm.disk);
    if (vm.from) taken.add(vm.from.split("@")[0]!);
    if (vm.previousDisk) taken.add(vm.previousDisk);
    if (vm.previousBackup) taken.add(`${vm.previousBackup}/${vm.name}`);
  }
  for (const copy of machine.backup?.vms ?? [])
    taken.add(`${copy.to}/${copy.name}`);
  for (let i = 1; ; i++) {
    const suffix = i === 1 ? "restored" : `restored-${i}`;
    const disk = `${parent}/${name}-${suffix}`;
    const to = vmCopyDestination(pool, name, disk);
    if (!taken.has(disk) && !taken.has(`${to}/${name}`)) return { disk, to };
  }
}

export function vmCopyApi(den: Den): Api {
  const { state, operations } = den;

  async function look(id: string, rollback = false) {
    requireMainOwner(den);
    const [machineId, name, extra] = id.split("/");
    if (!machineId || !name || extra !== undefined)
      throw new Problem("Choose a VM.", 400);
    const settings = new MachineSettings(state, machineId);
    const [text, places] = await Promise.all([
      settings.read(),
      settings.driver.findPlaces(machineId),
    ]);
    const config = read(text);
    if ("mistake" in config) throw new Problem(config.mistake, 409);
    const vm = config.machine.vms.find((one) => one.name === name);
    if (!vm)
      throw new Problem(
        "Git no longer lists this VM. Review the machine settings.",
        404,
      );
    if (vm.disk.startsWith("/"))
      throw new Problem(
        "Only VM disks on ZFS volumes can be restored from another pool.",
        409,
      );
    const revision = contentId(text);
    const live = state.find("vms", id)?.entry;
    const source = config.machine.backup?.vms.find((one) => one.name === name);
    const plan: VmRecovery = {
      name: live?.name ?? name,
      machine: settings.name,
      revision,
      disk: vm.disk,
      hasDisk: places.disks.includes(vm.disk),
      copies: [],
      ...(source && { to: source.to }),
      ...(vm.previousDisk && {
        previous: {
          disk: vm.previousDisk,
          available: places.disks.includes(vm.previousDisk),
        },
      }),
    };
    const driver = state.find("backups", machineId)?.driver;
    // Switching back needs the original disk, even if its backup pool is offline.
    if (source && !rollback) {
      try {
        if (!driver)
          throw new Problem(
            "Backups aren't available. Check the machine connection.",
            409,
          );
        const pool = source.to.split("/")[0]!;
        if (!places.pools.some((one) => one.name === pool))
          throw new Problem(
            `The pool with the copies of ${plan.name} isn't available. Open ${pool} and try again.`,
            409,
          );
        const copies = await driver.listVmCopies(machineId, name);
        if (copies.disk !== vm.disk || copies.to !== source.to)
          throw new Problem(
            "The VM settings on the machine differ from Git. Check Config changes.",
            409,
          );
        plan.copies = copies.copies;
        if (!places.pools.some(({ name }) => vm.disk.startsWith(`${name}/`)))
          throw new Problem(
            "The pool for the new disk isn't available. Open it and try again.",
            409,
          );
        plan.next = nextDestination(config.machine, places.disks, name, copies);
      } catch (error) {
        if (!(error instanceof Problem)) throw error;
        plan.problem = error.message;
      }
    }
    return { plan, text, settings, driver, name };
  }

  return {
    "/api/backups/vm-copies": {
      async GET(request) {
        const { searchParams } = new URL(request.url);
        return Response.json((await look(searchParams.get("id") ?? "")).plan);
      },
      async POST(request) {
        requireMainOwner(den);
        const body = await readBody(request);
        const id = textField(body, "id");
        const action = textField(body, "action");
        const rollback = action === "rollback";
        if (!rollback && action !== "restore")
          throw new Problem("Choose a copy or the previous disk.", 400);
        const { plan, text, settings, driver, name } = await look(id, rollback);
        const { revision, previous, next, disk: original, to } = plan;
        if (revision !== body.revision) throw new Problem(stale, 409);
        const chosen = plan.copies.find(
          (one) => one.name === body.snapshot && one.guid === body.guid,
        );
        let change: { rollback: true } | Destination;
        let destination: string;
        let restore: ((progress: Progress) => Promise<void>) | undefined;
        if (rollback) {
          if (!previous?.available)
            throw new Problem(
              "The previous disk is missing. Check its pool before switching back.",
              409,
            );
          destination = previous.disk;
          change = { rollback: true };
        } else {
          if (plan.problem) throw new Problem(plan.problem, 409);
          if (!chosen || !next || !driver || !to || body.to !== next.to)
            throw new Problem(stale, 409);
          destination = next.disk;
          change = next;
          restore = (progress) =>
            driver.restoreVmCopy(
              settings.id,
              name,
              {
                source: original,
                to,
                snapshot: chosen.name,
                guid: chosen.guid,
                disk: destination,
              },
              {
                ...progress,
                continues: (job) => progress.continues?.(job, true),
              },
            );
        }
        if (destination !== body.disk) throw new Problem(stale, 409);
        const edit = (current: string) =>
          contentId(current) === revision
            ? changeVmDisk(current, name, change)
            : { mistake: stale };
        orProblem(edit(text));
        const title = rollback
          ? `Switch ${plan.name} back to ${destination}`
          : `Restore ${plan.name} to ${destination}`;
        return Response.json(
          operations.start(
            {
              title,
              action: rollback ? "rollback-vm" : "restore-vm",
              target: { kind: "vm", id, name: plan.name },
              ...(chosen && !rollback && { vmCopyAt: chosen.at }),
              timeoutMs: rollback ? hour : 24 * hour,
            },
            async (progress) => {
              let received = false;
              try {
                await settings.switchDisk(
                  edit,
                  `${title} on ${settings.name}`,
                  progress,
                  {
                    original,
                    async prepare(seen) {
                      if (seen !== revision) throw new Problem(stale, 409);
                      if (restore) {
                        await restore(progress);
                        received = true;
                      }
                      progress.step(
                        `Checking ${destination} before switching disks`,
                      );
                      if (
                        !(
                          await settings.driver.findPlaces(settings.id)
                        ).disks.includes(destination)
                      ) {
                        throw new Problem(
                          `The disk ${destination} is missing. Check the pool and try again.`,
                          409,
                        );
                      }
                    },
                  },
                );
              } catch (error) {
                if (!received || !(error instanceof Problem)) throw error;
                // Git or the switch may fail after the disk was created. Never remove a disk the VM might be using.
                throw new Problem(
                  `${error.message} Check ${destination} before retrying. Another restore will use a new disk.`,
                  error.status,
                );
              }
            },
          ),
        );
      },
    },
  };
}
