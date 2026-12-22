import { expect, test } from "bun:test";
import { printable } from "./main.ts";

test("text from outside can't control the terminal", () => {
  expect(printable("a\u001b[2Jb\u001b]52;c;eA==\u0007c\rde\n\tf")).toBe(
    "abcde\n\tf",
  );
});
