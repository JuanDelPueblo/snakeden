import { afterEach, beforeEach, expect, test } from "bun:test";
import { Memory } from "./memory.ts";
import { keepNews, readNews } from "./news.ts";
import { TestMachine } from "./test-machine.ts";

let machine: TestMachine;
beforeEach(() => (machine = new TestMachine()));
afterEach(() => machine.remove());

let line = 0;
const say = (program: string, message: unknown) =>
  machine.journal.push({
    __CURSOR: `s=1;i=${++line}`,
    __REALTIME_TIMESTAMP: "1767225600000000",
    SYSLOG_IDENTIFIER: program,
    MESSAGE: message,
  });
async function read() {
  const memory = new Memory(machine.paths.data);
  const { news, cursor } = await readNews(machine.run, memory);
  memory.update({ cursor });
  return news;
}

test.each([
  [
    "eid=12 class=checksum pool='tank' vdev=sda1 algorithm=fletcher4 size=4096",
    ["tank", "Found damaged data on sda1", false],
  ],
  [
    "eid=13 class=statechange pool='my tank' vdev=sdb1 vdev_state=FAULTED",
    ["my tank", "sdb1 doesn't work anymore (faulted)", true],
  ],
  [
    "eid=14 class=statechange pool='tank' vdev=sdb1 vdev_state=ONLINE",
    ["tank", "sdb1 works again", false],
  ],
  [
    "eid=15 class=data pool='tank' priority=0 err=52",
    ["tank", "Lost data that no other disk has", true],
  ],
  [
    "eid=16 class=scrub_finish pool='tank'",
    ["tank", "Finished checking all data", false],
  ],
])("ZFS says %s", async (message, [name, text, isUrgent]) => {
  say("zed", message);
  expect(await read()).toMatchObject([
    {
      at: "2026-01-01T00:00:00.000Z",
      about: "pool",
      ...({ name, text, isUrgent } as {
        name: string;
        text: string;
        isUrgent: boolean;
      }),
    },
  ]);
});

// As smartd.cpp of smartmontools 7 writes them.
test.each([
  [
    "Device: /dev/sda [SAT], 8 Currently unreadable (pending) sectors (changed +8)",
    "Can't read 8 sectors",
  ],
  [
    "Device: /dev/sda [SAT], FAILED SMART self-check. BACK UP DATA NOW!",
    "Is about to fail",
  ],
  [
    "Device: /dev/sda [SAT], Self-Test Log error count increased from 0 to 1",
    "Failed its own test",
  ],
])("smartd says %s", async (message, text) => {
  say("smartd", message);
  expect(await read()).toMatchObject([
    { about: "disk", name: "sda", text, isUrgent: true },
  ]);
});

test("each line is told once, and what means nothing isn't", async () => {
  say("zed", "ZFS Event Daemon 2.4.5-1 (PID 812)");
  say("zed", "eid=1 class=history_event pool='tank'");
  say("zed", [255, 1]);
  for (let i = 0; i < 3; i++) {
    say("zed", `eid=${i} class=io pool='tank' vdev=sda1 offset=${i}`);
  }
  say("smartd", "Device: /dev/sda [SAT], opened");
  expect(await read()).toHaveLength(1);
  expect(await read()).toEqual([]);
  say("zed", "eid=9 class=scrub_start pool='tank'");
  expect(await read()).toMatchObject([{ text: "Began to check all data" }]);
});

test("the news of the last day survives a restart of the agent", async () => {
  const at = Date.parse("2026-01-01T00:00:00Z");
  const keep = (hours: number) =>
    keepNews(
      machine.run,
      new Memory(machine.paths.data),
      new Date(at + hours * 60 * 60_000),
    );
  say("smartd", "Device: /dev/sda [SAT], FAILED SMART self-check. BACK UP");
  expect(await keep(0)).toMatchObject([{ name: "sda", isUrgent: true }]);
  for (let i = 0; i < 150; i++) say("zed", `eid=${i} class=io pool='tank'`);
  const [first, second, ...others] = await keep(1);
  expect([first?.name, second?.name, others]).toEqual(["tank", "sda", []]);
  expect(await keep(23)).toHaveLength(2);
  expect(await keep(25)).toEqual([]);
});

test("a machine that starts knows its news before it reads the journal", async () => {
  machine.time = new Date("2026-01-01T01:00:00Z");
  // The journal is only read for a machine that has pools.
  machine.addPool("tank");
  machine.toml = 'pools = ["tank"]\n';
  await machine.settings().look();
  say("smartd", "Device: /dev/sda [SAT], FAILED SMART self-check. BACK UP");
  await machine.settings().tend();
  machine.broken.set("journalctl", "no");
  const next = machine.settings();
  expect((await next.state()).news).toMatchObject([{ name: "sda" }]);
  await next.tend();
  expect((await next.state()).news).toHaveLength(1);
});
