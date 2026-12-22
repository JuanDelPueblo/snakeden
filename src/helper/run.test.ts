import { expect, test } from "bun:test";
import { run } from "./run.ts";

test("both outputs and the exit code come back, in a plain language", async () => {
  const script = 'echo "$LC_ALL $EXTRA $1"; echo no >&2; exit 5';
  const result = await run(["sh", "-c", script, "sh", "a b; $(id)"], {
    environment: { EXTRA: "more" },
  });
  expect(result).toEqual({
    code: 5,
    out: "C more a b; $(id)\n",
    error: "no\n",
  });
});

test("a program that isn't there says so", async () => {
  await expect(run(["snakeden-does-not-exist"])).rejects.toMatchObject({
    code: "ENOENT",
  });
});

test("a program that hangs is ended together with its children", async () => {
  const lines: string[] = [];
  const hanging = run(["sh", "-c", "sleep 60 & echo $!; wait"], {
    timeoutMs: 100,
    onLine: (line) => lines.push(line),
  });
  await expect(hanging).rejects.toThrow("sh took longer than 0.1 seconds.");
  await Bun.sleep(20);
  const state = await Bun.file(`/proc/${lines[0]}/stat`)
    .text()
    .catch(() => "gone");
  // Whoever collects dead processes may not have come by yet.
  expect(state).toMatch(/gone|\) Z /);
});

test("lines arrive one by one, also those that overwrite each other", async () => {
  const lines: string[] = [];
  await run(["printf", "one\\r50%%\\r100%%\\ntwo\\n\\nthree"], {
    onLine: (line) => lines.push(line),
  });
  expect(lines).toEqual(["one", "50%", "100%", "two", "three"]);
});

test("too much output doesn't fill the memory", async () => {
  const { code, out } = await run(["head", "-c", "20000000", "/dev/zero"]);
  expect(code).toBe(0);
  expect(out.length).toBe(8 * 1024 * 1024);
});
