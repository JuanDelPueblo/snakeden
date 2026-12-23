import { expect, test } from "bun:test";
import { readYaml } from "./data.ts";
import { nameOrLine, readSopsRules, recipientsFor } from "./sops.ts";

test("a rule can have the flags of Go in front of its pattern", () => {
  const read = readSopsRules(`creation_rules:
  - path_regex: (?i)^HOME/
    age: age1one
  - path_regex: ^attic/
    age: age1two
`);
  if (!("rules" in read)) throw new Error(read.mistake);
  expect(recipientsFor(read.rules, "home/wiki/secrets.env")).toEqual([
    "age1one",
  ]);
  expect(recipientsFor(read.rules, "attic/wiki/secrets.env")).toEqual([
    "age1two",
  ]);
  // What somebody has written there isn't repeated.
  const wrong = readSopsRules('creation_rules:\n  - path_regex: "(SECRET"\n');
  expect(wrong).toEqual({
    ...{ line: 2, mistake: "The path_regex here isn't a pattern for a path." },
  });
});

test("only what looks like a name is repeated", () => {
  const text = "A=1\nDB_PASSWORD=2\nVJTUt9Us8cKjMzEfYyjiWA4R4SECRETbQ==\n";
  const said = (name: string) => nameOrLine(text, name);
  expect(said("DB_PASSWORD")).toBe("DB_PASSWORD");
  expect(said("VJTUt9Us8cKjMzEfYyjiWA4R4SECRETbQ")).toBe("line 3");
});

test("a file whose aliases never end is a mistake, and nobody follows them", () => {
  expect(readYaml("x-a: &a\n  b: *a\nservices: {}\n")).toEqual({
    mistake: "An alias in this file leads back to itself.",
  });
  const twice = readYaml("x-a: &a { b: 1 }\none: *a\ntwo: *a\n");
  expect("data" in twice).toBe(true);
});
