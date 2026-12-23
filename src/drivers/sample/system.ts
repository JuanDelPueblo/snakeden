import type {
  ChangedFile,
  MachineSystem,
  SystemUpdates,
} from "../../core/types.ts";

const day = 24 * 60 * 60_000;

/** The version that was built so many days ago. */
export const versionFrom = (days: number) =>
  new Date(Date.now() - days * day)
    .toISOString()
    .slice(0, 10)
    .replaceAll("-", "");
export const newest = () => versionFrom(1);
export const versionOf = (name: string) => ({ id: name, name });

const allVersions = () =>
  Array.from({ length: 40 }, (_, index) => versionFrom(index + 1));
const builtAt = (version: string) =>
  version.replace(/(....)(..)(..)/, "$1-$2-$3T04:12:00.000Z");

/** What a machine says about its updates when it runs this version. */
export function updatesOf(
  name: string,
  checkedAt: string,
  more: Partial<Omit<SystemUpdates, "available">> & {
    available?: Partial<NonNullable<SystemUpdates["available"]>>;
  } = {},
): SystemUpdates {
  const { available, ...rest } = more;
  const isPaused = rest.pausedAt !== undefined;
  return {
    checkedAt,
    runs: { name, builtAt: builtAt(name) },
    versions: allVersions().filter((one) =>
      isPaused ? one !== name : one < name,
    ),
    ...rest,
    ...(name !== newest() && {
      available: { id: newest(), from: name, to: newest(), ...available },
    }),
  };
}

const file = (
  path: string,
  kind: ChangedFile["kind"],
  more: Partial<ChangedFile> = {},
): ChangedFile => ({ id: path.replace(/\W+/g, "-"), path, kind, ...more });

export const sampleChanges = (): MachineSystem["changedFiles"] => ({
  files: [
    file("/etc/cron.d/photos", "added"),
    file("/etc/hosts", "changed", { canShow: true }),
    file("/etc/passwd", "changed", { note: "Users: bob" }),
    file("/etc/sysctl.d/90-mine.conf", "added", { canShow: true }),
  ],
});

export const sampleDiffs: Record<string, string> = {
  "-etc-hosts": `@@ -1,2 +1,4 @@
 127.0.0.1 localhost
 ::1 localhost
+192.0.2.30 printer
+192.0.2.31 scanner
`,
  "-etc-sysctl-d-90-mine-conf": `@@ -0,0 +1,2 @@
+# More room for the cameras
+net.core.rmem_max = 8388608
`,
};
