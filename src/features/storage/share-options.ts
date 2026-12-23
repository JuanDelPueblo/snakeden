import type { NewShare } from "../../config/change-machine.ts";

/** What the page of a share gets from the den. */
export type ShareOptions = {
  folders: string[];
  /** There are more folders. */
  isCut?: boolean;
  /** Where other computers reach the machine. Missing when machine.toml has no [network]. */
  address?: string;
  people: { name: string; hasPassword: boolean }[];
  /** The one that is there already. */
  share?: NewShare;
};
