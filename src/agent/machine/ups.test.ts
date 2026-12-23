import { afterEach, beforeEach, expect, test } from "bun:test";
import { statSync } from "node:fs";
import { join } from "node:path";
import { TestMachine } from "./test-machine.ts";
import { translateUps } from "./ups.ts";

let machine: TestMachine;
beforeEach(() => {
  machine = new TestMachine();
  machine.toml = "[ups]\nshutdown_after = 300\n";
});
afterEach(() => machine.remove());

const apply = async (settings = machine.settings()) =>
  await settings.apply((await settings.look()).id);

test("its password is made once, and nobody else can read it", async () => {
  await apply();
  const password = () =>
    /password = (\S+)/.exec(machine.file("etc/ups/upsd.users")!)![1]!;
  const first = password();
  expect(first).toHaveLength(32);
  expect(machine.file("etc/ups/upsmon.conf")).toContain(
    `MONITOR ups@localhost 1 snakeden ${first} primary`,
  );
  expect(statSync(join(machine.paths.etc, "ups/upsd.users")).mode & 0o777).toBe(
    0o640,
  );
  machine.toml = "[ups]\nshutdown_after = 60\n";
  const settings = machine.settings();
  const look = await settings.look();
  expect(JSON.stringify(look)).not.toContain(first);
  await apply(settings);
  expect(password()).toBe(first);
  expect(machine.file("etc/ups/upssched.conf")).toContain("START-TIMER fsd 60");
});

test("the state says since when it runs on battery", async () => {
  const settings = machine.settings();
  await apply(settings);
  machine.ups = "ups.status: OL CHRG\nbattery.charge: 100\n";
  expect((await settings.state()).ups).toEqual({
    power: "outlet",
    isLow: false,
    needsNewBattery: false,
    charge: 100,
  });
  machine.ups = "ups.status: OB DISCHRG LB\nbattery.charge: 9\n";
  await settings.state();
  machine.time = new Date("2026-03-01T12:05:00Z");
  expect((await settings.state()).ups).toMatchObject({
    power: "battery",
    since: "2026-03-01T12:00:00.000Z",
    isLow: true,
  });
  machine.ups = "";
  expect((await settings.state()).ups?.problem).toContain("USB cable");
});

test("understands what a real one says", () => {
  const out = `battery.charge: 100
battery.runtime: 2580
device.mfr: American Power Conversion
device.model: Back-UPS ES 700G
driver.name: usbhid-ups
ups.load: 12
ups.status: OL RB
`;
  expect(translateUps(out)).toEqual({
    name: "American Power Conversion Back-UPS ES 700G",
    power: "outlet",
    isLow: false,
    needsNewBattery: true,
    charge: 100,
    runtimeSeconds: 2580,
    load: 12,
  });
});
