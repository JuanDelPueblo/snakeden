import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "../run.ts";
import { Restic } from "./restic.ts";

/** Plays restic with a few lines of a shell. */
let folder: string;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "restic-"));
});
afterEach(() => {
  setSystemTime();
  rmSync(folder, { recursive: true });
});

function resticThat(
  does: string,
  onWait = () => {},
  signal?: AbortSignal,
): Restic {
  const program = join(folder, "restic");
  writeFileSync(program, `#!/bin/sh\n${does}\n`);
  chmodSync(program, 0o755);
  return new Restic({
    ...{ run, machine: "home", hostname: "here", onWait },
    ...(signal && { signal }),
    access: {
      ...{ name: "Vault", repository: "/x", isRemote: false },
      environment: { PATH: `${folder}:${process.env.PATH}` },
      hide: (text) => text,
    },
  });
}

test("thousands of damaged files are taken out", async () => {
  const log = join(folder, "log");
  const ids = Array.from({ length: 2500 }, (_, i) =>
    i.toString(16).padStart(64, "0"),
  );
  const summary = { message_type: "summary", num_errors: 1, broken_packs: ids };
  writeFileSync(join(folder, "summary"), `${JSON.stringify(summary)}\n`);
  const restic = resticThat(`case "$*" in
    *check*) cat ${folder}/summary; exit 1;;
    *packs*) for one; do echo $one; done | grep -c 0000 >> ${log};;
  esac`);
  await restic.removeDamaged();
  expect(await Bun.file(log).text()).toBe("1000\n1000\n500\n");
});

test("somebody can set the clock while it runs", async () => {
  const restic = resticThat(`sleep 6; echo '{"message_type":"summary"}'`);
  const pruning = restic.prune();
  setSystemTime(new Date(Date.now() + 10 * 3_600_000));
  await pruning;
}, 15_000);

const locked = (host: string) =>
  `echo 'repository is already locked exclusively by PID 7 on ${host} by root (UID 0, GID 0)' >&2`;

test("it waits for others here, and not for other computers", async () => {
  let waits = 0;
  const here = resticThat(
    `case "$*" in *unlock*) echo x >> ${folder}/unlocks; exit 0;; esac
    [ -e ${folder}/unlocks ] || { ${locked("here")}; exit 11; }
    echo '{"message_type":"summary"}'`,
    () => waits++,
  );
  await here.prune();
  expect(waits).toBe(1);
  await expect(
    resticThat(`${locked("elsewhere")}; exit 11`).prune(),
  ).rejects.toThrow('The computer "elsewhere" uses the backups in "Vault"');
});

test("a new repository is finished before anything stops", async () => {
  const controller = new AbortController();
  const restic = resticThat(
    `sleep 0.3; echo '{"message_type":"initialized","id":"abc"}'`,
    undefined,
    controller.signal,
  );
  const making = restic.init();
  setTimeout(() => controller.abort(), 100);
  expect(await making).toBe("abc");
  await expect(restic.prune()).rejects.toThrow("It was stopped");
});
