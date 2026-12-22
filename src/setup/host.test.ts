import { expect, test } from "bun:test";
import { host } from "./host.ts";

test("a program gets its input and environment, but no answers of setup", async () => {
  process.env.SNAKEDEN_REPO_TOKEN = "only-for-setup";
  const result = await host.run(
    ["sh", "-c", 'cat; echo "$ONE-$SNAKEDEN_REPO_TOKEN"; echo bad >&2; exit 3'],
    { input: "in ", environment: { ONE: "1" } },
  );
  delete process.env.SNAKEDEN_REPO_TOKEN;
  expect(result).toEqual({ code: 3, out: "in 1-\n", error: "bad\n" });
});

test("the timeout also ends what the program has started", async () => {
  const start = performance.now();
  const { code, error } = await host.run(["sh", "-c", "sleep 20 & sleep 20"], {
    timeout: 200,
  });
  expect(performance.now() - start).toBeLessThan(5000);
  expect(code).not.toBe(0);
  expect(error).toContain("longer than");
});

test("a missing program is a result and not a crash", async () => {
  const { code, error } = await host.run(["no-such-program-here"]);
  expect(code).toBe(127);
  expect(error).toContain("no-such-program-here");
});
