import type { BackupsReport } from "./backups/types.ts";
import type { FreeDisk } from "./free-disks.ts";
import { type BackupsState, parseBackups } from "./protocol.ts";
import { shorten } from "./store.ts";

/** Makes a report of the backups small enough to send. One strange entry doesn't cost the others. */
export function fitBackups(
  { problem, targets, items, vms }: BackupsReport,
  { hasPassword, disks }: { hasPassword: boolean; disks: FreeDisk[] },
): BackupsState {
  const short = (text: string) => shorten(text, 1000);
  return {
    ...empty(),
    hasPassword,
    ...(problem && { problem: short(problem) }),
    targets: sound(
      "targets",
      targets.map(
        ({ last, test, alerts, busy, bytes, freeBytes, ...rest }) => ({
          ...rest,
          ...(busy && { busy: { ...busy, step: shorten(busy.step, 300) } }),
          ...(last && {
            last: {
              ...{ endedAt: last.endedAt, succeeded: last.succeeded },
              ...(last.interrupted && { interrupted: true }),
              ...(last.message && { message: short(last.message) }),
            },
          }),
          ...(bytes !== undefined && { bytes: rounded(bytes) }),
          ...(freeBytes !== undefined && { freeBytes: rounded(freeBytes) }),
          ...(test && {
            test: {
              ...{ at: test.at, succeeded: test.succeeded },
              message: short(test.message),
            },
          }),
          alerts: alerts.map(({ kind, text, backups }) => ({
            ...{ kind, text: short(text) },
            ...(backups && { backups: backups.slice(0, 200) }),
          })),
        }),
      ),
      20,
    ),
    items: sound(
      "items",
      items.map(({ problem, note, ...rest }) => ({
        ...rest,
        ...(problem && { problem: short(problem) }),
        ...(note && { note: short(note) }),
      })),
      500,
    ),
    vms: sound(
      "vms",
      vms.map(({ problem, busy, ...rest }) => ({
        ...rest,
        ...(busy && { busy: { ...busy, step: shorten(busy.step, 300) } }),
        ...(problem && { problem: short(problem) }),
      })),
      100,
    ),
    disks: sound("disks", disks, 20),
  };
}

/** Every small change would be news otherwise. */
const rounded = (bytes: number) => Math.round(bytes / 1e7) * 1e7;

const empty = (): BackupsState => ({
  ...{ now: new Date().toISOString(), hasPassword: false },
  ...{ targets: [], items: [], vms: [], disks: [] },
});

function sound<K extends "targets" | "items" | "vms" | "disks">(
  key: K,
  entries: BackupsState[K],
  most: number,
): BackupsState[K] {
  const fitting = (entries as unknown[]).slice(0, most).filter((entry) => {
    try {
      parseBackups({ ...empty(), [key]: [entry] });
      return true;
    } catch (error) {
      console.error(`One of the ${key} for backups doesn't fit:`, error);
      return false;
    }
  });
  return fitting as BackupsState[K];
}
