import { expect, test } from "bun:test";
import { findLinks } from "./links.ts";

const urls = (text: string) =>
  findLinks(text).flatMap(({ url }) => (url ? [url] : []));

test("addresses end where the sentence goes on", () => {
  expect(
    urls(
      "See https://example.com/a?b=1&c=2, (http://example.com/wiki/Foo_(bar)) or [https://example.com].",
    ),
  ).toEqual([
    "https://example.com/a?b=1&c=2",
    "http://example.com/wiki/Foo_(bar)",
    "https://example.com",
  ]);
});

test("only web addresses become links", () => {
  expect(
    urls("javascript:alert(1) data:text/html,x ftp://example.com https:// x"),
  ).toEqual([]);
  expect(urls('<a href="https://example.com/x">y</a>')).toEqual([
    "https://example.com/x",
  ]);
});

test("an address ends before a character that turns text around", () => {
  expect(urls("https://example.com/\u202egnp.exe")).toEqual([
    "https://example.com/",
  ]);
});

test("nothing of the text gets lost", () => {
  const text = "a https://example.com.\nb\n\nhttps://example.com/c";
  expect(
    findLinks(text)
      .map((piece) => piece.text)
      .join(""),
  ).toBe(text);
});
