import { expect, test } from "bun:test";
import { licensesOf } from "./licenses.ts";

test("every package in a build is named once, with its licence", async () => {
  const text = await licensesOf([
    "src/main.ts",
    "node_modules/yaml/dist/index.js",
    "node_modules/yaml/dist/parse/cst.js",
    "node_modules/@fontsource-variable/geist/index.css",
    // This one comes without a file for its licence.
    "node_modules/komodo_client/dist/lib.js",
  ]);
  expect(text.match(/^yaml \d.*, ISC$/gm)).toHaveLength(1);
  expect(text).toContain("Copyright Eemeli Aro");
  expect(text).toContain("SIL OPEN FONT LICENSE Version 1.1");
  expect(text).toMatch(/^komodo_client \d.*, GPL-3.0-or-later$/m);
  expect(text).toContain("https://www.npmjs.com/package/komodo_client/v/");
});

test("what the scripts of a build don't name is there too", async () => {
  const text = await licensesOf([]);
  // The Tailwind plugin puts the packages of the style sheet into it.
  expect(text).toMatch(/^tailwindcss \d/m);
  expect(text).toMatch(/^shadcn \d/m);
  // The emoji names were copied into the sources.
  expect(text).toContain("Copyright (c) 2019 GitHub, Inc.");
});
