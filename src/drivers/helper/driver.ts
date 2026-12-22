import type { Driver, Report as Tell } from "../../core/drivers.ts";
import { alertsOf } from "./alerts.ts";
import type { Link } from "./link.ts";
import type { Pace } from "./pace.ts";
import type { FindRelease } from "./releases.ts";
import { poolsOf, systemOf } from "./report.ts";

export const copiedProblem = (name: string) =>
  `Nothing can be changed while two copies of ${name} are running.`;

/** Tells the den what the helper of one machine reports. */
export function helperDriver(
  link: Link,
  findRelease: FindRelease,
  pace: Pace,
): Driver {
  const { id: machineId, name } = link;
  const id = `helper:${machineId}`;
  const findAlerts = alertsOf(id, link);

  function show(tell: Tell): void {
    const { report, isCopied } = link;
    if (!report) return;
    const pools = poolsOf(machineId, report);
    tell({
      connection: { state: "connected" },
      machines: [
        {
          id: machineId,
          online: true,
          startedAt: report.startedAt,
          capabilities: pools.length > 0 ? ["storage"] : undefined,
          system: systemOf(report, {
            helperUpdate: findRelease(report) && true,
            problem: isCopied ? copiedProblem(name) : undefined,
          }),
        },
      ],
      pools,
      alerts: findAlerts(report, pools, isCopied),
    });
  }

  return {
    id,
    name: `Disks and updates of ${name}`,
    run(tell, signal) {
      const { promise, resolve } = Promise.withResolvers<void>();
      const failLater = (ms: number) =>
        setTimeout(
          () =>
            tell({
              connection: {
                state: "failed",
                problem: `SnakeDen's program on ${name} doesn't answer. If it stays that way, restart the machine by hand.`,
              },
            }),
          ms,
        );
      tell({ connection: { state: "connecting" } });
      let failing: Timer | undefined;
      if (link.isReady) show(tell);
      else failing = failLater(pace.firstMs);

      const stop = link.listen((event) => {
        clearTimeout(failing);
        if (event === "lost") failing = failLater(pace.graceMs);
        else show(tell);
      });
      const end = () => {
        stop();
        clearTimeout(failing);
        resolve();
      };
      if (signal.aborted) end();
      else signal.addEventListener("abort", end, { once: true });
      return promise;
    },
  };
}
