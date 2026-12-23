/** What the page for a new VM gets from the den. */
export type VmOptions = {
  pools: { name: string; freeBytes: number }[];
  images: { id: string; name: string }[];
  isos: { path: string; bytes: number }[];
  /** Why this machine can't have VMs yet. */
  problem?: string;
};

/** What somebody can change about a VM that is there. */
export type VmSettings = {
  cpus: number;
  /** In GiB. */
  memory: number;
  /** In GiB. Undefined when machine.toml doesn't say it. */
  size?: number;
  autostart: boolean;
  /** The file that its system is installed from. */
  iso?: string;
  /** Whether SnakeDen can make its disk larger. */
  canGrow: boolean;
};
