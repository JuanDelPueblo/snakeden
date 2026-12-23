import { expect, test } from "bun:test";
import { Gate } from "./gate.ts";

test("many can share it, one can have it alone, and nobody waits forever", async () => {
  const gate = new Gate();
  const log: string[] = [];
  const work = (name: string) => async () => {
    log.push(`${name} begins`);
    await Bun.sleep(5);
    log.push(`${name} ends`);
    if (name === "c") throw new Error("wrong");
  };
  const all = [
    gate.share(work("a")),
    gate.share(work("b")),
    gate.alone(work("c")).catch(() => {}),
    gate.share(work("d")),
    gate.alone(work("e")),
  ];
  await Promise.all(all);
  expect(log).toEqual([
    ...["a begins", "b begins", "a ends", "b ends"],
    ...["c begins", "c ends", "d begins", "d ends", "e begins", "e ends"],
  ]);
});
