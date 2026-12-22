import { expect, test } from "bun:test";
import { cleanText, levelOf, searchPattern, splitMatches } from "./log-text.ts";

test("terminal codes and control characters leave plain text", () => {
  const cases: [string, string][] = [
    ["\x1b[1;31mERROR\x1b[0m no space", "ERROR no space"],
    ["\x1b[38;2;255;0;0mred\x1b[m", "red"],
    ["\x1b]0;a title\x07text", "text"],
    ["\x1b]8;;https://example.com\x1b\\a link\x1b]8;;\x1b\\", "a link"],
    ["\x1b[2J\x1b[Hcleared", "cleared"],
    ["\x9b31mred", "red"],
    ["cut off \x1b[3", "cut off "],
    ["10%\r50%\r100%\r\n", "10% 50% 100%"],
    ["one\nline", "one line"],
    ["bell\x07 null\x00 back\x08space", "bell null backspace"],
    ["user \u202etxt.exe\u202c", "user txt.exe"],
    ["a\ttab, Ünïcode 日本語 👩‍👧 stay", "a\ttab, Ünïcode 日本語 👩‍👧 stay"],
    ["<b>not bold</b> &amp;", "<b>not bold</b> &amp;"],
  ];
  for (const [raw, clean] of cases) expect(cleanText(raw)).toBe(clean);
});

test("a gigantic line is cut and says so", () => {
  const text = cleanText("x".repeat(1_000_000));
  expect(text.length).toBeLessThan(4100);
  expect(text).toEndWith("(996,000 more characters)");
});

test("codes that never end don't take long", () => {
  const start = performance.now();
  cleanText("\x1b]".repeat(200_000));
  cleanText("\x1b[" + "0;".repeat(200_000));
  levelOf("[".repeat(200_000));
  expect(performance.now() - start).toBeLessThan(500);
});

test("errors and warnings are recognised in the usual formats", () => {
  const cases: [string, ReturnType<typeof levelOf>][] = [
    ["ERROR Health check failed", "error"],
    ["2026-01-01 10:00:00.000 [ERR] No connection", "error"],
    ["[Error] MediaServer: It broke", "error"],
    ["error: cannot open file", "error"],
    ["time=x level=error msg=oops", "error"],
    ['{"level":50,"msg":"oops"}', "error"],
    ['{"level":"fatal","msg":"oops"}', "error"],
    ["TypeError: x is not a function", "error"],
    ["Traceback (most recent call last):", "error"],
    ["npm ERR! code 1", "error"],
    ["WARN  Slow query", "warning"],
    ["warning: deprecated", "warning"],
    ["WARN Trying again after ERROR 5", "warning"],
    ["INFO Finished with 0 ERROR", undefined],
    ['{"level":30,"msg":"error handling loaded"}', undefined],
    ["LOG:  checkpoint complete", undefined],
    ["GET /ERROR/page 200", undefined],
    ["0 errors, 0 warnings", undefined],
    ["Loaded the error-pages module", undefined],
  ];
  for (const [text, level] of cases) {
    expect([text, levelOf(text)]).toEqual([text, level]);
  }
});

test("a search takes what was typed literally and finds it in any case", () => {
  expect(searchPattern("  ")).toBeUndefined();
  expect(splitMatches("İ a.b A.B axb", searchPattern("a.b")!)).toEqual([
    "İ ",
    "a.b",
    " ",
    "A.B",
    " axb",
  ]);
  expect(splitMatches("nothing", searchPattern("(")!)).toEqual(["nothing"]);
});
