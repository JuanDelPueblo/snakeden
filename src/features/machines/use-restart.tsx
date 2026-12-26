import { isUp } from "@/core/machine-care.ts";
import { describeVersion } from "@/core/system-version.ts";
import type { Machine, MachineSystem } from "@/core/types.ts";
import { send } from "@/web/api.ts";
import { AppIcon } from "@/web/components/app-icon.tsx";
import { confirm } from "@/web/components/confirm.tsx";
import { useDen } from "@/web/live.ts";

/**
 * Asks before a restart, with everything that stops. With an update, the machine comes back with that
 * version. Without one, a downloaded update is left for later and the confirmation says so.
 */
export function useRestart({ id, name }: Machine, { bootId }: MachineSystem) {
  const isHere = (one: { machineId: string }) => one.machineId === id;
  const apps = useDen("apps")?.filter((one) => isHere(one) && isUp(one)) ?? [];
  const vms = useDen("vms")?.filter((one) => isHere(one) && isUp(one)) ?? [];
  const stops = [...apps, ...vms].length > 0;
  return ({
    update,
    withoutUpdating = false,
  }: {
    update?: { id: string; to: string };
    withoutUpdating?: boolean;
  } = {}) => {
    const action = update
      ? "Install update and restart"
      : withoutUpdating
        ? "Restart without updating"
        : "Restart machine";
    const description = [
      withoutUpdating && "The downloaded update won't be installed.",
      stops && "Apps and VMs that will stop",
    ]
      .filter(Boolean)
      .join(" ");
    return confirm({
      title: update
        ? `Install the ${describeVersion(update.to)} update on ${name}?`
        : withoutUpdating
          ? `Restart ${name} without updating?`
          : `Restart ${name}?`,
      description: description || undefined,
      details: stops && (
        <ul className="flex flex-col gap-2">
          {[...apps, ...vms]
            .toSorted((a, b) => a.name.localeCompare(b.name))
            .map((one) => (
              <li key={one.id} className="flex items-center gap-2.5">
                <AppIcon
                  name={one.name}
                  src={"icon" in one ? one.icon : undefined}
                  size="sm"
                />
                <span className="min-w-0 font-medium [overflow-wrap:anywhere]">
                  {one.name}
                </span>
              </li>
            ))}
        </ul>
      ),
      action,
      destructive: true,
      run: () =>
        send("/api/machines/restart", {
          id,
          seen: bootId,
          apps: apps.map((app) => app.id),
          ...(update && { update: update.id }),
        }),
    });
  };
}
