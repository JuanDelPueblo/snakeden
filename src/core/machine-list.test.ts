import { expect, test } from "bun:test";
import { parseMachines } from "./machine-list.ts";

const example = await Bun.file(
  new URL("../../machines.example.toml", import.meta.url),
).text();

test("the example machine list is valid", () => {
  const machines = parseMachines(example);
  expect(machines.map((machine) => machine.komodoServer)).toEqual([
    "cloud",
    "home",
  ]);
  expect(machines[0]?.truenas).toBeUndefined();
  expect(machines[1]?.truenas?.url).toBe("https://nas.example.com:444");
});

test("an empty list is rejected", () => {
  expect(() => parseMachines("")).toThrow("no [[machine]] entries");
});

test("a TrueNAS address without encryption is rejected", () => {
  const insecure = example.replace("https://nas", "http://nas");
  expect(() => parseMachines(insecure)).toThrow("must start with https://");
});

test("the TrueNAS user is snakeden unless the list names another", () => {
  const user = (toml: string) => parseMachines(toml)[1]?.truenas?.username;
  expect(user(example)).toBe("snakeden");
  expect(user(example.replace("# username", "username"))).toBe("admin");
  expect(() =>
    user(example.replace('# username = "admin"', "username = 1")),
  ).toThrow("username is missing");
});

test("a malformed certificate fingerprint is rejected", () => {
  const malformed = example.replace('"00:11', '"00:1');
  expect(() => parseMachines(malformed)).toThrow("32 pairs of hex digits");
});

test("two machines cannot share a Komodo server", () => {
  const repeated = example.replace('"cloud"', '"home"');
  expect(() => parseMachines(repeated)).toThrow('Two machines use "home"');
});
