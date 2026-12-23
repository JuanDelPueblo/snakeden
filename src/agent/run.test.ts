import { expect, spyOn, test } from "bun:test";
import { createRun, run } from "./run.ts";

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

test("a program reads what it's given, and one that doesn't want it can end", async () => {
  const { out } = await run(["cat"], { input: "a secret\n" });
  expect(out).toBe("a secret\n");
  const input = "x".repeat(1_000_000);
  expect((await run(["false"], { input })).code).toBe(1);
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

test("a program can be ended early", async () => {
  const controller = new AbortController();
  const { signal } = controller;
  const long = run(["sleep", "60"], { signal });
  setTimeout(() => controller.abort(), 20);
  await expect(long).rejects.toThrow("sleep was stopped.");
  await expect(run(["true"], { signal })).rejects.toThrow("was stopped");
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

test("nothing is started next to a program that can't be ended", async () => {
  // Nothing here can get stuck in Linux itself, so the signals are lost instead.
  const kill = spyOn(process, "kill").mockImplementation(() => true);
  const once = createRun(20);
  const options = { timeoutMs: 20, about: "disk 1" };
  try {
    const stuck = once(["sleep", "0.4"], options);
    await expect(stuck).rejects.toThrow("took longer");
    await expect(once(["echo", "a"], options)).rejects.toThrow(
      "An earlier echo is still stuck.",
    );
    expect((await once(["echo", "b"], { about: "disk 2" })).out).toBe("b\n");
    await Bun.sleep(450);
    expect((await once(["echo", "c"], options)).out).toBe("c\n");
  } finally {
    kill.mockRestore();
  }
});
