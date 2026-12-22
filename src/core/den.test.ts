import { expect, test } from "bun:test";
import { startDen } from "./den.ts";
import type { Driver, Report } from "./drivers.ts";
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
    { machines: [], drivers, database: openTestDatabase() },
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
