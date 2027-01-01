import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { endLeftovers, withMark } from "./leftovers.ts";
import { isMountPoint, renderGroupOf, timeZoneOf } from "./machine.ts";
import { run } from "../run.ts";

let folder: string;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "machine-"));
});
afterEach(() => rmSync(folder, { recursive: true }));

test("knows the machine", () => {
  expect(isMountPoint("/proc")).toBe(true);
  expect(isMountPoint(folder)).toBe(false);
  // Also through a link to the folder above.
  symlinkSync("/", join(folder, "link"));
  expect(isMountPoint(join(folder, "link", "proc"))).toBe(true);
  const file = join(folder, "group");
  writeFileSync(file, "root:x:0:\nmyrender:x:5:\nrender:x:105:me\n");
  expect(renderGroupOf(file)).toBe("105");
  expect(renderGroupOf(join(folder, "nothing"))).toBeUndefined();
  const zone = join(folder, "localtime");
  expect(timeZoneOf(zone)).toBe("Etc/UTC");
  symlinkSync("../usr/share/zoneinfo/Europe/Vienna", zone);
  expect(timeZoneOf(zone)).toBe("Europe/Vienna");
});

test("ends what an engine that was killed has left", async () => {
  const left = withMark(run, folder)(["sleep", "60"]);
  const other = withMark(run, `${folder}-other`)(["sleep", "0.5"]);
  await Bun.sleep(50);
  await endLeftovers(folder);
  expect((await left).code).toBe(137);
  expect((await other).code).toBe(0);
});
