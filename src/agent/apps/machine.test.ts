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

test("opens the ports of an app, and only asks the firewall when they change", async () => {
  const commands: string[] = [];
  let code = 0;
  const firewall = createFirewall(async (command) => {
    commands.push(command.join(" "));
    return { code, out: "", error: "" };
  }, folder);
  const ports = [
    { from: 53, to: 53, protocol: "udp" as const },
    { from: 5000, to: 5010, protocol: "tcp" as const },
  ];
  await firewall.open("dns", ports);
  await firewall.open("dns", ports);
  expect(read(join(folder, "dns.nft"))).toBe(
    `add rule inet snakeden allowed udp dport 53 accept
add rule inet snakeden allowed tcp dport 5000-5010 accept
`,
  );
  expect(commands).toEqual(["systemctl reload snakeden-firewall.service"]);
  await firewall.open("dns", []);
  await firewall.open("dns", []);
  expect(allIn(folder)).toEqual([]);
  expect(commands).toHaveLength(2);
  code = 1;
  await expect(firewall.open("dns", ports)).rejects.toThrow("doesn't take");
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

test("ends what an engine that was killed has left", async () => {
  const left = withMark(run, folder)(["sleep", "60"]);
  const other = withMark(run, `${folder}-other`)(["sleep", "0.5"]);
  await Bun.sleep(50);
  await endLeftovers(folder);
  expect((await left).code).toBe(137);
  expect((await other).code).toBe(0);
});
