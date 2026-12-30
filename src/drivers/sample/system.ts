import type {
  ChangedFile,
  DebianUpdates,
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

/** What waits on the machine with Debian. */
export const debianUpdates = (): DebianUpdates => {
  const waiting: DebianUpdates["waiting"] = [
    ["libssl3t64", "3.5.1-1", "3.5.10-1~deb13u1", true],
    ["libc6", "2.41-12", "2.41-12+deb13u6", true],
    ["openssl-provider-legacy", "3.5.1-1", "3.5.10-1~deb13u1", true],
    ["base-files", "13.8", "13.8+deb13u8", false],
    ["bash", "5.2.37-2+b5", "5.2.37-2+b10", false],
    ["libsystemd0", "257.7-1", "257.13-1~deb13u1", false],
    ["tzdata", "2025b-4", "2026f-0+deb13u1", false],
  ].map(([name, from, to, isSecurity]) => ({
    ...{ name: `${name}`, from: `${from}`, to: `${to}` },
    ...(isSecurity && { isSecurity: true }),
  }));
  return { id: "waiting", waiting, count: waiting.length, canInstall: true };
};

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
