import { expect, test } from "bun:test";
import { isFreeName, readEnv, writeEnv } from "./env-file.ts";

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

test("some names would change Docker itself", () => {
  const names = ["DB_PASSWORD", "_x", "1A", "A-B", "COMPOSE_FILE", "PATH"];
  expect(names.filter(isFreeName)).toEqual(["DB_PASSWORD", "_x"]);
});
