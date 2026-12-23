import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "../run.ts";
import { Exec } from "./exec.ts";

/** Does what `docker exec` does, without a container: another program starts the command. */
const docker = `#!/bin/bash
shift 2; mark="$1"; shift
if [ "$1" = --user ]; then echo "user $2"; shift 2; fi
shift
setsid env "$mark" "$@" &
wait $!
`;

test("runs a command as somebody typed it, and ends all of it", async () => {
  const folder = mkdtempSync(join(tmpdir(), "exec-"));
  try {
    writeFileSync(join(folder, "docker"), docker, { mode: 0o755 });
    const exec = new Exec({
      ...{ run, socket: "/none", home: folder, mark: "MARK=1" },
      path: `${folder}:${process.env.PATH}`,
    });
    const lines: string[] = [];
    const project = `photos-${process.pid}`;
    const options = {
      ...{ project, timeoutMs: 10_000 },
      onLine: (line: string) => void lines.push(line),
    };
    const command = `echo "a'b $((1+1))" | tr a c && exit 3`;
    expect(await exec.run("id", { ...options, user: "sam", command })).toBe(3);
    expect(lines.splice(0)).toEqual(["user sam", "c'b 2"]);

    // Neither one that forgets its environment nor one that doesn't want to end may stay.
    const stubborn = `env -i sleep 61 & (trap "" TERM; echo ready; while :; do sleep 0.1; done)`;
    const ended = exec.run("id", { ...options, command: stubborn });
    while (lines.length === 0) await Bun.sleep(10);
    const other = Bun.spawn(["sleep", "60"], {
      env: { ...process.env, SNAKEDEN_JOB: `${project}-2` },
    });
    await exec.end(project, 300);
    expect(await ended).not.toBe(0);
    expect(other.exitCode).toBeNull();
    other.kill();
    await exec.end(project);
  } finally {
    rmSync(folder, { recursive: true });
  }
});
