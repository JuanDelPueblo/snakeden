import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newKeyPair } from "../../agent/seal.ts";
import { openTestDatabase } from "../../core/test-database.ts";
import { admitOwnMachine } from "./own-machine.ts";
import { MachineStore } from "./store.ts";

let folder: string;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "own-machine-"));
});
afterEach(() => rmSync(folder, { recursive: true }));
const leave = (note: unknown) =>
  writeFileSync(join(folder, "own-machine.json"), JSON.stringify(note));

test("the machine of the den is let in once, and again with another key", () => {
  const store = new MachineStore(openTestDatabase());
  const [first, second] = [newKeyPair().publicKey, newKeyPair().publicKey];
  leave({ id: "home-server", name: "Home server", publicKey: first });
  admitOwnMachine(folder, store, 1);
  expect(store.keyOf("home-server")).toBe(first);
  expect(existsSync(join(folder, "own-machine.json"))).toBe(false);
  admitOwnMachine(folder, store, 2);

  // Installed again, where nobody remembers the name.
  leave({ id: "home-server", name: "home-server", publicKey: second });
  admitOwnMachine(folder, store, 3);
  expect(store.machines()).toMatchObject([
    { id: "home-server", name: "Home server", agentKey: second },
  ]);
});

test("a note that makes no sense lets nobody in, and the den starts", () => {
  const store = new MachineStore(openTestDatabase());
  for (const note of ["x", { id: "../x", name: "x", publicKey: "none x" }]) {
    leave(note);
    admitOwnMachine(folder, store, 1);
    expect(existsSync(join(folder, "own-machine.json"))).toBe(false);
  }
  expect(store.machines()).toEqual([]);
});
