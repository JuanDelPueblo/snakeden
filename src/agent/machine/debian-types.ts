import type { Machine } from "../../config/machine.ts";
import type { Step } from "../system.ts";

/** The part of machine.toml that SnakeDen looks after on a machine with its own Debian. */
export type DebianWant = Pick<
  Machine,
  | "packages"
  | "updates"
  | "ssh"
  | "firewall"
  | "ports"
  // The firewall lets their clients in.
  | "shares"
  | "exports"
  | "network"
>;

export type DebianTrial = {
  titles: string[];
  /** ISO date */
  until: string;
};

/** Everything that changes the Debian of this machine. */
export interface DebianChanger {
  /** Makes one topic what is wanted. Throws a MachineProblem when it can't. Called in the order of `topics`. */
  change(
    topic: "packages" | "updates" | "ssh" | "firewall",
    want: DebianWant,
    titles: string[],
    step: Step,
  ): Promise<void>;
  /** Set while a change of SSH, the firewall or the network waits for somebody to confirm it. */
  trial(): DebianTrial | undefined;
  /** Keeps the change on trial. */
  keep(): Promise<void>;
  /** Installs all waiting Debian updates. Never restarts the machine. */
  installUpdates(step: Step): Promise<void>;
  /** Restarts the machine. */
  restart(): Promise<void>;
  /** Lines of nftables that the wanted firewall would have, so that look() can compare. Pure. */
  firewallRules(want: DebianWant): string;
}
