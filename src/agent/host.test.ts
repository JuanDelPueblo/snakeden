import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { foreignUpdater } from "./foreign-updater.ts";
import { hostKind, releaseOf } from "./host.ts";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "host-"));
});
afterEach(() => rmSync(root, { recursive: true }));

async function put(path: string, text = "") {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  await Bun.write(join(root, path), text);
}

test("knows what it runs on", async () => {
  expect(hostKind(root, {})).toBeUndefined();
  await put("etc/debian_version", "13.3\n");
  // For example a container of Debian without systemd.
  expect(hostKind(root, {})).toBeUndefined();
  mkdirSync(join(root, "run/systemd/system"), { recursive: true });
  expect(hostKind(root, {})).toBe("debian");
  expect(hostKind(root, { SNAKEDEN_HOST: "container" })).toBe("container");
  // An update would take the program away from TrueNAS, although it's a Debian too.
  await put("etc/version", "25.10.8");
  expect(hostKind(root, {})).toBeUndefined();
  expect(hostKind(root, { SNAKEDEN_HOST: "container" })).toBe("container");
  await put("run/ostree-booted");
  await put("usr/share/snakeden/release");
  expect(hostKind(root, {})).toBe("image");
});

test("calls TrueNAS by its name", async () => {
  await put("etc/os-release", 'PRETTY_NAME="Debian GNU/Linux 12 (bookworm)"\n');
  const etc = join(root, "etc");
  expect(releaseOf(etc)).toContain("Debian GNU/Linux 12");
  for (const text of ["25.10.8", "TrueNAS-SCALE-25.10.8\n", "25.10-RC.1"]) {
    await put("etc/version", text);
    expect(releaseOf(etc)).toStartWith('PRETTY_NAME="TrueNAS 25.10');
  }
  await put("etc/version", "something else");
  expect(releaseOf(etc)).toContain("Debian GNU/Linux 12");
});

test("another system says itself when it needs a restart", async () => {
  const updater = foreignUpdater(root);
  expect(await updater.restartNeededSince()).toBeUndefined();
  await put("run/reboot-required");
  const since = Date.parse((await updater.restartNeededSince())!);
  expect(Math.abs(Date.now() - since)).toBeLessThan(10_000);
  expect(await updater.findUpdates(true)).toEqual({});
  await expect(updater.install("x", () => {})).rejects.toThrow(
    "doesn't update the system",
  );
});
