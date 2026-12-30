import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFirewall } from "./firewall.ts";
import { endLeftovers, withMark } from "./leftovers.ts";
import { isMountPoint, renderGroupOf, timeZoneOf } from "./machine.ts";
import { allIn, read } from "./test-machine.ts";
import { run } from "../run.ts";

let folder: string;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "machine-"));
});
afterEach(() => rmSync(folder, { recursive: true }));

test("lets in and out what an app may, and only asks the firewall when that changes", async () => {
  const commands: string[] = [];
  let code = 0;
  const firewall = createFirewall(async (command) => {
    commands.push(command.join(" "));
    return { code, out: "", error: "" };
  }, folder);
  const rights = {
    openings: [
      { from: 53, to: 53, protocol: "udp" as const, address: "192.0.2.1" },
      { from: 5000, to: 5010, protocol: "tcp" as const },
    ],
    closings: [],
    waysOut: ["br-0123456789ab", 'x" accept; #'],
  };
  await firewall.allow("dns", rights);
  await firewall.allow("dns", rights);
  const udp =
    "ct original ip daddr 192.0.2.1 meta l4proto udp ct original proto-dst 53 accept";
  const tcp = "meta l4proto tcp ct original proto-dst 5000-5010 accept";
  expect(read(join(folder, "dns.nft"))!.trimEnd().split("\n")).toEqual([
    "add chain inet snakeden published",
    "add chain inet snakeden tailnet",
    `add rule inet snakeden allowed ${udp}`,
    `add rule inet snakeden published ${udp}`,
    `add rule inet snakeden allowed ${tcp}`,
    `add rule inet snakeden published ${tcp}`,
    'add rule inet snakeden tailnet iifname "br-0123456789ab" accept',
  ]);
  expect(commands).toEqual(["systemctl reload snakeden-firewall.service"]);
  const nothing = { openings: [], closings: [], waysOut: [] };
  await firewall.allow("dns", nothing);
  await firewall.allow("dns", nothing);
  expect(allIn(folder)).toEqual([]);
  expect(commands).toHaveLength(2);
  code = 1;
  await expect(firewall.allow("dns", rights)).rejects.toThrow("doesn't take");
  expect(allIn(folder)).toEqual([]);
});

test("knows the machine", () => {
  expect(isMountPoint("/proc")).toBe(true);
  expect(isMountPoint(folder)).toBe(false);
  // As /mnt is one on the system image.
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

test("finds the render group in the system image and prefers a local override", () => {
  const local = join(folder, "local");
  const system = join(folder, "system");
  writeFileSync(system, "render:x:105:\n");
  expect(renderGroupOf(local, system)).toBe("105");
  writeFileSync(local, "root:x:0:\nmyrender:x:5:\n");
  expect(renderGroupOf(local, system)).toBe("105");
  writeFileSync(local, "render:x:987:someone\n");
  expect(renderGroupOf(local, system)).toBe("987");
});

test("ends what an engine that was killed has left", async () => {
  const left = withMark(run, folder)(["sleep", "60"]);
  const other = withMark(run, `${folder}-other`)(["sleep", "0.5"]);
  await Bun.sleep(50);
  await endLeftovers(folder);
  expect((await left).code).toBe(137);
  expect((await other).code).toBe(0);
});
