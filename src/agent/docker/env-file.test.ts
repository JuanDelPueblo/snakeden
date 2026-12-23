import { expect, test } from "bun:test";
import { readEnv, writeEnv } from "./env-file.ts";

test("values with every kind of sign come back as they were", () => {
  const values = {
    A: `a$b \${C} "d" 'e' \\ \\n \\$ #f \`g\``,
    B: "two\nlines\r\n",
    EMPTY: "",
    C: "=x=\t é 😀",
  };
  const text = writeEnv(values);
  expect(text.trimEnd().split("\n")).toHaveLength(4);
  expect(text).toStartWith(`A="a\\$b \\\${C} \\"d\\" 'e' \\\\ \\\\n`);
  expect(readEnv(text)).toEqual(values);
});
