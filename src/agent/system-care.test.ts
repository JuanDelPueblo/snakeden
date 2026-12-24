import { expect, spyOn, test } from "bun:test";
import type { UpdatesReport } from "./protocol.ts";
import { careForSystem, Downloads } from "./system-care.ts";

/** Lets some hours go by, one round every ten minutes, and tells what happened when. */
async function live(options: {
  from: string;
  hours: number;
  tried?: string;
  found?: UpdatesReport;
  delay?: number;
  /** A restart has thrown it away, and each attempt to get it again fails. */
  lost?: string;
}) {
  const { from, hours, delay = 30 } = options;
  const found = options.found ?? { available: { id: "next", to: "2" } };
  let now = new Date(from);
  const end = now.getTime() + hours * 3_600_000;
  let tried = options.tried && new Date(options.tried).toISOString();
  const events: string[] = [];
  const note = (what: string) => {
    const time = `${now.getHours()}:${String(now.getMinutes()).padStart(2, "0")}`;
    events.push(`${what} at ${time}`);
  };
  const stopping = new AbortController();
  await careForSystem(
    {
      updater: {
        triedAt: () => tried,
        findUpdates: async () => found,
        lostDownload: async () => options.lost,
      },
      async look() {
        note("look");
        tried = now.toISOString();
      },
      async download(seen) {
        note(`download ${seen}`);
      },
      now() {
        now = new Date(now.getTime() + 10 * 60_000);
        if (now.getTime() >= end) stopping.abort();
        return now;
      },
      ...{ delay, roundMs: 0 },
    },
    stopping.signal,
  );
  return events;
}

test("looks once at night, and downloads then", async () => {
  const tried = "2026-12-20T02:30:00";
  expect(await live({ from: "2026-12-20T12:00:00", hours: 44, tried })) //
    .toEqual([
      ...["look at 2:30", "download next at 2:30"],
      ...["look at 2:30", "download next at 2:30"],
    ]);
});

test("a new machine looks at once, and one that sleeps at night does both by day", async () => {
  expect(await live({ from: "2026-12-20T12:00:00", hours: 2 })).toEqual([
    "look at 12:10",
  ]);
  const tried = "2026-12-18T12:00:00";
  expect(await live({ from: "2026-12-20T12:00:00", hours: 2, tried })).toEqual([
    ...["look at 12:10", "download next at 12:10"],
  ]);
});

test.each([
  ["nothing waits", {}],
  ["it's here", { available: { id: "a", to: "2", isDownloaded: true } }],
  ["it failed", { available: { id: "a", to: "2", failedBefore: true } }],
  [
    "updates are paused",
    { available: { id: "a", to: "2" }, pausedAt: "2026-12-20T00:00:00Z" },
  ],
] as [string, UpdatesReport][])(
  "downloads nothing when %s",
  async (_, found) => {
    const tried = "2026-12-20T02:30:00";
    const from = "2026-12-20T20:00:00";
    expect(await live({ from, hours: 12, tried, found })).toEqual([
      "look at 2:30",
    ]);
  },
);

test("what a restart has thrown away comes back by day, but not over and over", async () => {
  const tried = "2026-12-20T02:30:00";
  const from = "2026-12-20T12:00:00";
  expect(await live({ from, hours: 2, tried, lost: "next" })).toEqual([
    ...["download next at 12:10", "download next at 13:10"],
  ]);
});

test("a failure doesn't end it", async () => {
  spyOn(console, "error").mockImplementation(() => {});
  const stopping = new AbortController();
  let looks = 0;
  await careForSystem(
    {
      updater: {
        triedAt: () => undefined,
        findUpdates: async () => ({}),
        lostDownload: async () => undefined,
      },
      async look() {
        if (++looks === 3) stopping.abort();
        throw new Error("no");
      },
      ...{ download: async () => {}, roundMs: 0 },
    },
    stopping.signal,
  );
  expect(looks).toBe(3);
});

test("a download ends when something else needs the machine", async () => {
  const downloads = new Downloads({
    download: (_seen, _step, signal) =>
      new Promise((_, reject) =>
        signal!.addEventListener("abort", () => reject(new Error("killed"))),
      ),
  });
  const running = downloads.run({ seen: "a" }, () => {});
  const failed = expect(running).rejects.toThrow(
    "The download begins again at night.",
  );
  await expect(downloads.run({ seen: "a" }, () => {})).rejects.toThrow(
    "is being downloaded already",
  );
  const release = await downloads.hold();
  await failed;
  await expect(downloads.run({ seen: "a" }, () => {})).rejects.toThrow(
    "something else needed the machine",
  );
  release();
});
