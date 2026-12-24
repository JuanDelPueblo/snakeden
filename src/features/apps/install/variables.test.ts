import { expect, test } from "bun:test";
import { readEnv, substitute } from "./variables.ts";

/** What Docker Compose 5 says about the same lines. */
const lines: [text: string, value: string | undefined][] = [
  ["A= spaced value  # comment", "spaced value"],
  ["A=a#b", "a#b"],
  ["A=#x", "#x"],
  ['A="quoted # no" # yes', "quoted # no"],
  [String.raw`A="a\"b"`, 'a"b'],
  [String.raw`A="a\nb"`, "a\nb"],
  [String.raw`A='a\nb'`, String.raw`a\nb`],
  [String.raw`A='it\'s'`, "it's"],
  [String.raw`A="p\$w"`, "p$w"],
  ["A=p$$w", "p$w"],
  ["A=a$", "a$"],
  ["A='$X'", "$X"],
  ["X=1\nA=$X", "1"],
  ["X=\nA=${X:-d}", "d"],
  ["X=\nA=${X-d}", ""],
  ["A=x${NOT_THERE}y", "xy"],
  ["X=1\nA=${X:+yes}", "yes"],
  ["X=1\nA=${Z:-${X}}", "1"],
  ["A: 5", "5"],
  ["export A=6", "6"],
  ["A", undefined],
  ['A="line1\nline2"', "line1\nline2"],
  ["A=1\r\nB=2", "1"],
  ["A=1\nA=2", "2"],
];

test("a .env is read as Compose reads it", () => {
  for (const [text, value] of lines) {
    const { values, mistake } = readEnv(text);
    expect([text, mistake, values.get("A")]).toEqual([text, undefined, value]);
  }
});

test("what can't be read says in which line", () => {
  for (const [text, line, reason] of [
    ['# one\nA="x', 2, "never ends"],
    ['A="1\n2"\nB=${', 3, "can't be read"],
    ["A=${X:?needed}", 1, "can't be read"],
    ["just words", 1, "NAME=value"],
    ['A="x" y', 1, "after its closing quote"],
  ] as const) {
    const { mistake } = readEnv(text);
    expect(mistake?.line).toBe(line);
    expect(mistake?.text).toContain(reason);
  }
});

test("variables can be in one another", () => {
  const names: string[] = [];
  const result = substitute(
    "$A-${B:-${C}}-$$D-$1",
    ({ name, sign, rest }) => {
      names.push(`${name}${sign}${rest}`);
      return "x";
    },
    "$$",
  );
  expect(names).toEqual(["A", "B:-${C}"]);
  expect(result).toBe("x-x-$$D-$1");
  expect(substitute("${A", () => "", "$")).toBeUndefined();
});
