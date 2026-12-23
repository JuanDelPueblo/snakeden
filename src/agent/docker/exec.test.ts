import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "../run.ts";
import { Exec } from "./exec.ts";

/** Does what `docker exec` does, without a container: another program starts the command. */
const docker = `#!/bin/bash
shift 2; mark="$1"; shift
echo $$ > "$(dirname "$0")/client"
if [ "$1" = --user ]; then echo "user $2"; shift 2; fi
shift
setsid env "$mark" "$@" &
wait $!
`;

let folder: string;
let exec: Exec;
let count = 0;
beforeAll(() => {
  folder = mkdtempSync(join(tmpdir(), "exec-"));
  writeFileSync(join(folder, "docker"), docker, { mode: 0o755 });
  exec = new Exec({
    ...{ run, socket: "/none", home: folder, mark: "MARK=1" },
    path: `${folder}:${process.env.PATH}`,
  });
});
afterAll(() => rmSync(folder, { recursive: true }));

function begin(command: string, user?: string) {
  const id = `run-${process.pid}-${count++}`;
  const lines: string[] = [];
  const code = exec.run("container", {
    ...{ id, command, timeoutMs: 20_000, ...(user && { user }) },
    onLine: (line) => void lines.push(line),
  });
  const said = async (line: string) => {
    while (!lines.includes(line)) await Bun.sleep(5);
  };
  return { id, lines, code, said };
}

const isThere = (process: string) => {
  try {
    const stat = readFileSync(`/proc/${process}/stat`, "utf8");
    return !/\) [ZX] /.test(stat);
  } catch {
    return false;
  }
};

test("runs a command as somebody typed it", async () => {
  const command = `echo "a'b $((1+1))" | tr a c && exit 3`;
  const { code, lines } = begin(command, "sam");
  expect(await code).toBe(3);
  expect(lines).toEqual(["user sam", "c'b 2"]);
});

test("ends what forgets its environment, loses its parents or doesn't want to end", async () => {
  const pids = join(folder, "pids");
  // Only a signal that nothing can ignore ends these, long after the shells around them are gone.
  const stubborn = `trap "" TERM; echo $$ >> ${pids}; while :; do sleep 0.05; done`;
  const { id, code, said } = begin(
    `env -i sh -c '${stubborn}' &
     (env -i sh -c '${stubborn}' &)
     while [ "$(cat ${pids} 2>/dev/null | wc -l)" -lt 2 ]; do sleep 0.01; done
     echo ready; sleep 60`,
  );
  await said("ready");
  const processes = readFileSync(pids, "utf8").trim().split("\n");
  expect(processes.map(isThere)).toEqual([true, true]);
  const other = begin("echo ready; sleep 60");
  await other.said("ready");
  await exec.end(id, 300);
  expect(processes.map(isThere)).toEqual([false, false]);
  expect(await code).not.toBe(0);

  // Another run of the same app has nothing to do with it.
  let isOver = false;
  void other.code.then(() => (isOver = true));
  await Bun.sleep(100);
  expect(isOver).toBe(false);
  await exec.end(other.id, 300);
  expect(await other.code).not.toBe(0);
  // Nothing is left to end.
  await exec.end(other.id);
}, 20_000);

test("a program gets the time to end by itself, and is asked only once", async () => {
  const file = join(folder, "asked");
  const { id, code, said } = begin(
    `trap 'echo asked >> ${file}; sleep 0.4; echo done >> ${file}; exit 0' TERM
     echo ready; while :; do sleep 0.02; done`,
  );
  await said("ready");
  await exec.end(id);
  await code;
  expect(readFileSync(file, "utf8")).toBe("asked\ndone\n");
});

test("knows a command that goes on from one that has ended", async () => {
  const { id, code, said, lines } = begin("echo ready; sleep 60");
  await said("ready");
  process.kill(Number(readFileSync(join(folder, "client"), "utf8")), "SIGKILL");
  expect(await code).toBeUndefined();
  expect(await exec.end(id)).toBe(true);
  expect(lines).toEqual(["ready"]);
  // What is left in the background isn't the command.
  const left = begin("sleep 60 >/dev/null 2>&1 & exit 5");
  expect(await left.code).toBe(5);
  await exec.end(left.id);
}, 20_000);

test("gives up on what not even SIGKILL ends, and only the log has numbers", async () => {
  const log = spyOn(console, "error").mockImplementation(() => {});
  const signals: string[] = [];
  const helpless = new Exec(
    { run, socket: "/none", home: folder, mark: "MARK=1", path: "" },
    (_, signal) => void signals.push(signal),
  );
  const { id, code, said } = begin("echo ready; sleep 60");
  await said("ready");
  expect(await helpless.end(id, 100)).toBe(false);
  expect(new Set(signals)).toEqual(new Set(["SIGTERM", "SIGKILL"]));
  expect(log.mock.calls.join()).toMatch(/don't end: \d+/);
  log.mockRestore();
  expect(await exec.end(id)).toBe(true);
  await code;
});

test("never looks for a mark that others could have", async () => {
  await expect(exec.end("")).rejects.toThrow("isn't the id");
});
