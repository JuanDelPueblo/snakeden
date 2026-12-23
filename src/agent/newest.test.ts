import { expect, test } from "bun:test";
import { reportOf } from "../drivers/agent/fake-agent.ts";
import { Newest } from "./newest.ts";
import type { Report } from "./protocol.ts";
import { reportSender } from "./report-sender.ts";

test("an answer that was asked for earlier never replaces a newer one", () => {
  const power = new Newest<string>();
  const first = power.begin();
  const second = power.begin();
  expect(power.value).toBeUndefined();
  expect(second("battery")).toBe(true);
  expect(first("outlet")).toBe(false);
  expect(power.value).toBe("battery");
  expect(power.begin()("outlet")).toBe(true);
  expect(power.value).toBe("outlet");
});

/** Each read ends when the test says so. */
function slowReports() {
  const reads: ((name: string) => void)[] = [];
  const sent: string[] = [];
  const send = reportSender({
    async read() {
      const { promise, resolve } = Promise.withResolvers<string>();
      reads.push(resolve);
      return { ...reportOf(), system: await promise } satisfies Report;
    },
    send: ({ system }) => void sent.push(system),
  });
  return { reads, sent, send };
}

test("a report that others have overtaken is read again, so that everybody gets a new one", async () => {
  const { reads, sent, send } = slowReports();
  const slow = send(false);
  const quick = send(false);
  reads[1]!("newer");
  await quick;
  reads[0]!("older");
  await Bun.sleep(0);
  expect(sent).toEqual(["newer"]);
  reads[2]!("newest");
  await slow;
  expect(sent).toEqual(["newer", "newest"]);
});

test("a long look for updates sends no old disks, and nobody sends old updates", async () => {
  const { reads, sent, send } = slowReports();
  const looking = send(true);
  const quick = send(false);
  reads[1]!("a disk has failed");
  await quick;
  const late = send(false);
  reads[0]!("new updates, and the disk is still fine");
  await Bun.sleep(0);
  // This one began before anybody knew of the updates.
  reads[2]!("no updates");
  await Bun.sleep(0);
  expect(sent).toEqual(["a disk has failed"]);
  reads[3]!("both");
  reads[4]!("both");
  await Promise.all([looking, late]);
  expect(new Set(sent)).toEqual(new Set(["a disk has failed", "both"]));
});
