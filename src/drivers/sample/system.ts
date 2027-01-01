import type { DebianUpdates, SystemUpdates } from "../../core/types.ts";

export const debianName = "Debian GNU/Linux 13 (trixie)";

/** What waits on a machine with Debian. */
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

/** What a machine with Debian says when nothing waits there. */
export const upToDate = (checkedAt: string): SystemUpdates => ({
  checkedAt,
  debian: { id: "installed", waiting: [], count: 0, canInstall: true },
});

/** The system from before an update, which Debian on Btrfs keeps. `at` is an ISO date. */
export const olderSystem = (id: string, at: string) => ({
  id,
  name: `Debian of ${at.slice(0, 16).replace("T", " ")}`,
});
