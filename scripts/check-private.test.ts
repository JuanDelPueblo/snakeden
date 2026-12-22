import { expect, test } from "bun:test";
import { findMatches, parseTerms } from "./check-private.ts";

const terms = parseTerms("# comment\n\nSecret.Example\n 10.1.2.3 \n");

test("terms skip blank lines and comments", () => {
  expect(terms).toEqual(["secret.example", "10.1.2.3"]);
});

test("a match reports its place without the term", () => {
  const matches = findMatches(
    [{ name: "a.md", content: "fine\nsee https://app.SECRET.example" }],
    terms,
  );
  expect(matches).toEqual(["a.md: line 2"]);
});

test("a private file name is not printed", () => {
  const matches = findMatches(
    [{ name: "secret.example.md", content: "" }],
    terms,
  );
  expect(matches).toEqual(["source 1: the name itself"]);
});

test("clean files pass", () => {
  expect(findMatches([{ name: "a.md", content: "fine" }], terms)).toEqual([]);
});
