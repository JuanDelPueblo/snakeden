import type { AgentMessage } from "../../agent/protocol.ts";
import type { VmTraffic } from "../../core/types.ts";

type Reported = NonNullable<
  Extract<AgentMessage, { type: "usage" }>["vms"]
>[number];
type Known = VmTraffic & { at: number };

/** Makes speeds from the bytes that the VMs of one machine have moved, which it says every 30 seconds. */
export class Traffic {
  private known = new Map<string, Known>();

  /** In milliseconds. Unlike a clock, nobody can set it back. */
  constructor(private readonly uptime = () => performance.now()) {}

  hear(vms: Reported[]): void {
    const at = this.uptime();
    const next = new Map<string, Known>();
    for (const { vm, cards } of vms) {
      for (const { mac, received, sent } of cards) {
        const key = `${vm} ${mac}`;
        const before = this.known.get(key);
        const seconds = before ? (at - before.at) / 1000 : 0;
        // The VM has started again, or two messages came at once.
        const isNew =
          !before ||
          seconds < 1 ||
          received < before.receivedBytes ||
          sent < before.sentBytes;
        next.set(key, {
          ...{ receivedBytes: received, sentBytes: sent, at },
          ...(!isNew && {
            receivedPerSecond: Math.round(
              (received - before.receivedBytes) / seconds,
            ),
            sentPerSecond: Math.round((sent - before.sentBytes) / seconds),
          }),
        });
      }
    }
    // One that is off isn't in the list anymore.
    this.known = next;
  }

  of(vm: string, mac: string): VmTraffic | undefined {
    const found = this.known.get(`${vm} ${mac}`);
    if (!found) return undefined;
    const { at: _, ...traffic } = found;
    return traffic;
  }
}
