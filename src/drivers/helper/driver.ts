import type {
  Driver,
  DriverUpdate,
  Report as Tell,
} from "../../core/drivers.ts";
import { alertsOf, withLevels } from "./alerts.ts";
import type { Link } from "./link.ts";
import type { Pace } from "./pace.ts";
import type { FindRelease } from "./releases.ts";
import { poolsOf, systemOf } from "./report.ts";

export const copiedProblem = (name: string) =>
  `Nothing can be changed while two copies of ${name} are running.`;

type MachinePart = NonNullable<DriverUpdate["machines"]>[number];

/** Tells the den what the helper of one machine reports. */
export function helperDriver(
  link: Link,
  findRelease: FindRelease,
  pace: Pace,
  /** Called again with the same answer when it hasn't changed. */
  onAnswer: (answers: boolean) => void,
): Driver {
  const { id: machineId, name } = link;
  const id = `helper:${machineId}`;
  const findAlerts = alertsOf(id, link);

  /** The den shows this for as long as the machine is silent. */
  let last: MachinePart = { id: machineId };

  function show(tell: Tell): void {
    const { report, isCopied } = link;
    if (!report) return;
    const pools = poolsOf(machineId, report);
    const alerts = findAlerts(
      report,
      pools,
      isCopied,
      link.stuckOn !== undefined && link.stuckOn === report.periphery,
    );
    last = {
      id: machineId,
      startedAt: report.startedAt,
      capabilities: pools.length > 0 ? ["storage"] : undefined,
      system: {
        ...systemOf(report, {
          helperUpdate: findRelease(report) && true,
          problem: isCopied ? copiedProblem(name) : undefined,
        }),
        fileSystems: withLevels(report, alerts),
      },
    };
    tell({
      connection: { state: "connected" },
      machines: [{ ...last, online: true }],
      pools,
      alerts,
    });
    onAnswer(true);
  }

  return {
    id,
    name: `Disks and updates on ${name}`,
    run(tell, signal) {
      const { promise, resolve } = Promise.withResolvers<void>();
      const failLater = (ms: number) =>
        setTimeout(() => {
          tell({
            connection: {
              state: "failed",
              problem: `SnakeDen's program on ${name} doesn't answer. If it stays that way, restart the machine by hand.`,
            },
            // It counts only while no other system can see the machine.
            machines: [{ ...last, online: false }],
          });
          onAnswer(false);
        }, ms);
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
