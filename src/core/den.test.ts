import { expect, test } from "bun:test";
import { startDen } from "./den.ts";
import type { Driver, Report } from "./drivers.ts";
import { MachineList } from "./machine-list.ts";
import { openTestDatabase } from "./test-database.ts";
import type { App } from "./types.ts";

test("each look at the proposed versions also looks at the files of their apps", async () => {
  const asked: string[] = [];
  const reports: Report[] = [];
  const driver = (id: string, more = {}): Driver => ({
    id,
    name: id,
    run: (report) => {
      reports.push(report);
      return new Promise(() => {});
    },
    ...more,
  });
  const drivers = [
    driver("apps", {
      changeApp: () => {},
      checkFiles: async (id: string) => void asked.push(id),
    }),
    driver("updates"),
  ];
  const stop = new AbortController();
  startDen(
    { machines: new MachineList(), drivers, database: openTestDatabase() },
    stop.signal,
  );
  const [reportApps, reportUpdates] = reports;
  const update = {
    id: "1",
    commit: "c",
    url: "https://example.com",
    changes: [],
    major: false,
    hasNotes: false,
    files: ["films"],
    images: {},
  };
  const apps = {
    connection: { state: "connected" as const },
    apps: ["films", "photos"].map(
      (id) => ({ id, name: id, services: [], actions: [] }) as unknown as App,
    ),
    appFiles: ["films", "photos"].map((id) => ({ appId: id, files: [id] })),
  };
  // The versions can be known before the apps.
  reportUpdates!({ updates: [update] });
  expect(asked).toEqual([]);
  reportApps!(apps);
  expect(asked).toEqual(["films"]);
  // The answer to that question is no reason to ask again.
  reportApps!(apps);
  expect(asked).toEqual(["films"]);
  reportUpdates!({ updates: [update] });
  expect(asked).toEqual(["films", "films"]);
  stop.abort();
});

test("the driver learns when an app was started after settings were saved, until it can tell what that means", async () => {
  const asked: string[] = [];
  let answers = false;
  const reports: Report[] = [];
  const driver = (id: string, more = {}): Driver => ({
    id,
    name: id,
    run: (report) => {
      reports.push(report);
      return new Promise(() => {});
    },
    ...more,
  });
  const updates = driver("updates", {
    checkSettings: async (id: string, runs: string) => {
      asked.push(`${id} ${runs}`);
      if (!answers) throw new Error("No answer");
    },
  });
  const stop = new AbortController();
  startDen(
    {
      machines: new MachineList(),
      drivers: [driver("apps", { checkFiles: async () => {} }), updates],
      database: openTestDatabase(),
    },
    stop.signal,
  );
  const [reportApps, reportUpdates] = reports;
  const reportRuns = async (runs: string) => {
    reportApps!({
      connection: { state: "connected" },
      apps: [
        { id: "films", name: "Films", services: [], actions: [] },
      ] as unknown as App[],
      appFiles: [{ appId: "films", files: ["films"], runs }],
    });
    await Bun.sleep(0);
  };
  reportUpdates!({
    updates: [
      {
        id: "s",
        commit: "c",
        url: "https://example.com",
        changes: [],
        major: false,
        hasNotes: false,
        accepted: true,
        settings: true,
        files: ["films"],
        images: {},
        replaces: "1",
      },
    ],
  });
  await reportRuns("1");
  expect(asked).toEqual([]);
  await reportRuns("2");
  answers = true;
  await reportRuns("2");
  await reportRuns("2");
  expect(asked).toEqual(["s 2", "s 2"]);
  await reportRuns("3");
  expect(asked).toEqual(["s 2", "s 2", "s 3"]);
  stop.abort();
});
