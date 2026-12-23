export type MachineEntry = {
  /** Made from its first name, for example "home-server". */
  id: string;
  name: string;
  /** As in `Machine`. */
  canSetUpAgain?: true;
};

/**
 * The machines of this den. `entries` is the same array for as long as the den runs, so whoever keeps it
 * always sees the current ones.
 */
export class MachineList {
  readonly entries: MachineEntry[];
  private readonly listeners = new Set<() => void>();

  constructor(entries: MachineEntry[] = []) {
    this.entries = [...entries];
  }

  find(id: string): MachineEntry | undefined {
    return this.entries.find((one) => one.id === id);
  }

  add(machine: MachineEntry): void {
    this.entries.push(machine);
    this.changed();
  }

  setCanSetUpAgain(id: string, canSetUpAgain: boolean): void {
    const machine = this.find(id);
    // Telling everybody makes them read again, so only a real change counts.
    if (!machine || !!machine.canSetUpAgain === canSetUpAgain) return;
    machine.canSetUpAgain = canSetUpAgain || undefined;
    this.changed();
  }

  remove(id: string): void {
    const place = this.entries.findIndex((one) => one.id === id);
    if (place < 0) return;
    this.entries.splice(place, 1);
    this.changed();
  }

  onChange(listener: () => void): void {
    this.listeners.add(listener);
  }

  private changed(): void {
    for (const listener of this.listeners) listener();
  }
}

/** Empty when the name has no letter from a to z and no digit. */
export function machineIdOf(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}
