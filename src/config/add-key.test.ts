import { expect, test } from "bun:test";
import { addKey } from "./add-key.ts";
import { cloudKey, homeKey } from "./test-repo.ts";

const homeRule = `- path_regex: ^home/(backup(\\.env|/[^/]+)|([^/]+/)?secrets(\\.env|/[^/]+))$
    age: ${homeKey}`;

test("a machine gets a rule in a new file, and next to others", () => {
  const first = addKey("", "home", homeKey)!;
  expect(first).toBe(`creation_rules:\n  ${homeRule}\n`);
  const text = `# Keys\n${first}stores: {}\n`;
  const second = addKey(text, "cloud", cloudKey)!;
  expect(second).toContain(homeRule);
  expect(second).toStartWith(
    "# Keys\ncreation_rules:\n  - path_regex: ^cloud/",
  );
  expect(second).toEndWith("stores: {}\n");
});

test("another key for the same machine takes the place of the first", () => {
  const text = addKey("", "home", homeKey)!;
  const next = addKey(text, "home", cloudKey)!;
  expect(next.indexOf(cloudKey)).toBeLessThan(next.indexOf(homeKey));
});

test("a file that can't be changed safely stays as it is", () => {
  for (const text of [
    "creation_rules: []\n",
    "a: [",
    "creation_rules: [{ age: x }]\n",
  ]) {
    expect(addKey(text, "home", homeKey)).toBeUndefined();
  }
});
