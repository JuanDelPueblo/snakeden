import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { updateHistory } from "./debian-history.ts";

let root: string;
let folder: string;
const local = (text: string) => Date.parse(text.replace(" ", "T"));
const iso = (text: string) => new Date(local(text)).toISOString();
let now: number;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "debian-history-"));
  folder = join(root, "var/log/apt");
  mkdirSync(folder, { recursive: true });
  now = local("2026-12-31 12:00:00");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const own =
  "apt-get --yes --no-remove -o APT::Get::AutomaticRemove=false --with-new-pkgs upgrade";
const night = "/usr/bin/unattended-upgrade";
/** As apt on Debian 13 writes it. */
const entry = (
  [start, end]: [string, string?],
  command: string,
  ...lines: string[]
) =>
  [
    ...["", `Start-Date: ${start.replace(" ", "  ")}`],
    ...[`Commandline: ${command}`, ...lines],
    ...(end ? [`End-Date: ${end.replace(" ", "  ")}`] : []),
    "",
  ].join("\n");
const write = (...entries: string[]) =>
  writeFileSync(join(folder, "history.log"), entries.join(""));

test("puts the parts of one night together, with the versions before and after", () => {
  write(
    entry(
      ["2026-12-10 17:11:12", "2026-12-10 17:11:13"],
      "apt install tmux",
      "Install: libevent-core-2.1-7t64:amd64 (2.1.12-1, automatic), tmux:amd64 (3.5a-3)",
    ),
    entry(
      ["2026-12-31 06:25:33", "2026-12-31 06:25:48"],
      night,
      "Install: linux-image-6.12.123+deb13-amd64:amd64 (6.12.123-1, automatic)",
      "Upgrade: linux-image-amd64:amd64 (6.12.122-1, 6.12.123-1), docker-ce:amd64 (5:28.5.0-1~debian.13~trixie, 5:29.10.2-1~debian.13~trixie)",
    ),
    entry(
      ["2026-12-31 06:25:49", "2026-12-31 06:25:50"],
      night,
      "Remove: linux-image-6.12.118+deb13-amd64:amd64 (6.12.118-1)",
    ),
  );
  expect(updateHistory(root, () => now)()).toEqual([
    {
      id: expect.stringMatching(/^[0-9a-f]{64}$/),
      startedAt: iso("2026-12-31 06:25:33"),
      endedAt: iso("2026-12-31 06:25:50"),
      by: "debian",
      packages: [
        { name: "linux-image-amd64", from: "6.12.122-1", to: "6.12.123-1" },
        {
          name: "docker-ce",
          from: "5:28.5.0-1~debian.13~trixie",
          to: "5:29.10.2-1~debian.13~trixie",
        },
        { name: "linux-image-6.12.123+deb13-amd64", to: "6.12.123-1" },
        { name: "linux-image-6.12.118+deb13-amd64", from: "6.12.118-1" },
      ],
      count: 4,
    },
  ]);
});

test("waits until an update is over", () => {
  const history = updateHistory(root, () => now);
  expect(history()).toEqual([]);
  const upgrade = "Upgrade: sudo:amd64 (1.9.16p2-3, 1.9.16p2-4)";
  write(entry(["2026-12-31 12:00:00"], night, upgrade));
  expect(history()).toEqual([]);
  write(entry(["2026-12-31 12:00:00", "2026-12-31 12:00:20"], night, upgrade));
  now += 30_000;
  // Debian may go on with the next part.
  expect(history()).toEqual([]);
  now += 3 * 60_000;
  const [first] = history();
  expect(first).toMatchObject({ by: "debian", count: 1 });

  // SnakeDen's own has only one.
  appendFileSync(
    join(folder, "history.log"),
    entry(
      ["2026-12-31 12:03:00", "2026-12-31 12:03:10"],
      own,
      "Upgrade: bash:amd64 (5.2-1, 5.2-2)",
    ),
  );
  now = local("2026-12-31 12:03:11");
  expect(history().map(({ by }) => by)).toEqual(["debian", "snakeden"]);
  expect(history()[0]!.id).toBe(first!.id);
});

test("says that an update has failed, or that the power went away in the middle", () => {
  write(
    entry(
      ["2026-12-30 06:00:00", "2026-12-30 06:00:10"],
      "apt upgrade",
      "Upgrade: a:amd64 (1, 2)",
      "Error: Sub-process /usr/bin/dpkg returned an error code (1)",
    ),
    entry(["2026-12-30 07:00:00"], own, "Upgrade: b:amd64 (1, 2)"),
  );
  const history = updateHistory(root, () => now);
  expect(history()).toMatchObject([{ by: "person", hasFailed: true }]);
  appendFileSync(
    join(folder, "history.log"),
    entry(
      ["2026-12-30 08:00:00", "2026-12-30 08:00:01"],
      "apt-get install tmux",
      "Install: tmux:amd64 (3)",
    ),
  );
  expect(history()).toMatchObject([
    { packages: [{ name: "a" }] },
    { packages: [{ name: "b" }], hasFailed: true },
  ]);
});

test("reads the file of the last month too, and sends only what fits", () => {
  const many = Array.from({ length: 300 }, (_, i) => `p${i}:amd64 (1, 2)`);
  const days = (from: number, to: number) =>
    Array.from({ length: to - from + 1 }, (_, i) => {
      const day = `2026-12-${String(from + i).padStart(2, "0")}`;
      return entry(
        [`${day} 06:00:00`, `${day} 06:01:00`],
        night,
        `Upgrade: ${many.join(", ")}`,
      );
    }).join("");
  writeFileSync(
    join(folder, "history.log.1.gz"),
    Bun.gzipSync(Buffer.from(days(1, 9))),
  );
  write(days(10, 12));
  const all = updateHistory(root, () => now)();
  expect(all).toHaveLength(10);
  expect(all[0]!.startedAt).toBe(iso("2026-12-03 06:00:00"));
  expect(all.map(({ count }) => count)).toEqual(Array(10).fill(300));
  expect(all.slice(-4).map(({ packages }) => packages.length)).toEqual([
    0, 100, 200, 200,
  ]);
});
