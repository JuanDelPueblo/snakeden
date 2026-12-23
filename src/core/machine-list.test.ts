import { expect, test } from "bun:test";
import { machineIdOf, MachineList } from "./machine-list.ts";

test("the id of a machine comes from its name", () => {
  expect(machineIdOf("Home server")).toBe("home-server");
  expect(machineIdOf(" NAS (attic) ")).toBe("nas-attic");
  expect(machineIdOf("...")).toBe("");
});

test("only real changes are told", () => {
  let changes = 0;
  const list = new MachineList([{ id: "attic", name: "Attic" }]);
  const { entries } = list;
  list.onChange(() => (changes += 1));
  list.setCanSetUpAgain("attic", false);
  list.remove("shed");
  expect(changes).toBe(0);
  list.setCanSetUpAgain("attic", true);
  list.add({ id: "shed", name: "Shed" });
  list.remove("attic");
  expect(changes).toBe(3);
  expect(entries).toEqual([{ id: "shed", name: "Shed" }]);
});
