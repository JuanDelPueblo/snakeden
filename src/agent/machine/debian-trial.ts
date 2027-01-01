import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { uptime } from "node:os";
import { basename, dirname, join } from "node:path";
import { Queue } from "../apps/queue.ts";
import type { Run } from "../run.ts";
import { date, list, object, oneOf, optional, text, whole } from "../shape.ts";
import { readJson, syncFolder, writeSafely } from "../store.ts";
import type { DebianTrial } from "./debian-types.ts";
import {
  appRulesFile,
  firewallUnitName,
  hostRulesFile,
  hostTable,
} from "./debian-firewall.ts";
import { ask, must } from "./programs.ts";
import { MachineProblem } from "./types.ts";

/**
 * A change that could lock somebody out goes back unless a person confirms it in time.
 *
 * What was there before is in a folder below /etc, together with a script that brings it back. So both are
 * on the same disk as the files that change, and neither needs the agent. A timer of systemd runs the
 * script. After a restart of the machine, a service runs it before SSH and the network start.
 *
 * The file "pending" says that a change waits. Whoever renames it has decided: the script to "undoing", and
 * `keep` to "kept". Linux lets only one of them succeed.
 */

const undoUnit = "snakeden-debian-undo.service";
const timerUnit = "snakeden-debian-undo.timer";
const bootUnit = "snakeden-debian-undo-boot.service";

const parseSaved = object({
  path: text(300),
  kind: oneOf("file", "link", "missing"),
  /** What a link leads to. */
  target: optional(text(300)),
  mode: optional(whole(0)),
  uid: optional(whole(0)),
  gid: optional(whole(0)),
});
type Saved = ReturnType<typeof parseSaved>;
const parseRecord = object({
  titles: list(text(500), 100),
  until: date,
  saved: list(parseSaved, 100),
  /** What the script runs once the files are back, for whatever it doesn't know itself. */
  commands: optional(list(list(text(300), 20), 20)),
});
type Record = ReturnType<typeof parseRecord>;

/** A file as it is now, to put it back. */
type Captured = Saved & { content?: Uint8Array };

export type TrialOptions = {
  run: Run;
  etc: string;
  /** Only tests have less than five minutes. */
  seconds?: number;
  now?: () => number;
  /** How many seconds the machine runs. */
  uptime?: () => number;
};

export class Trial {
  private readonly folder: string;
  private readonly units: string;
  private readonly changes = new Queue();

  constructor(private readonly options: TrialOptions) {
    this.folder = join(options.etc, "snakeden/debian-trial");
    this.units = join(options.etc, "systemd/system");
  }

  /** What waits for a person now. */
  current(): DebianTrial | undefined {
    if (!this.has("pending")) return undefined;
    const record = this.record();
    return record && { titles: record.titles, until: record.until };
  }

  /**
   * Makes a change that goes back unless `keep` is called in time. `work` may only change `paths`, and
   * `load` makes the running programs do what the files say. When one fails, everything is as before.
   * `command` does the same as `load` without the agent.
   */
  change(
    titles: string[],
    paths: string[],
    work: () => Promise<void>,
    load: () => Promise<void>,
    command?: string[],
  ): Promise<void> {
    return this.changes.run(async () => {
      const before = paths.map(capture);
      const { isNew, originals } = await this.begin(titles, paths, command);
      try {
        await work();
        await load();
        // The time counts from now on, or a slow change would leave less of it.
        await this.startTimer(titles);
      } catch (error) {
        try {
          // The time can have been over in the middle. Then not even the changes before this one count.
          (this.has("pending") ? before : originals).forEach(putBack);
          await load();
        } catch (problem) {
          console.error("Couldn't go back, so the timer has to:", problem);
          throw error;
        }
        if (isNew) await this.end();
        throw error;
      }
    });
  }

  keep(): Promise<void> {
    return this.changes.run(async () => {
      if (!(await this.end())) {
        throw new MachineProblem(
          "The time to keep the changes is over, so they were undone.",
        );
      }
    });
  }

  /** At the start of the agent: what nobody watches any more goes back now, and leftovers go. */
  recover(): Promise<void> {
    return this.changes.run(async () => {
      if (this.has("kept")) return await this.cleanUp();
      if (await this.isActive(undoUnit)) return;
      if (!this.has("pending") && !this.has("undoing")) {
        if (existsSync(this.folder)) await this.cleanUp();
        return;
      }
      const { now = Date.now } = this.options;
      const until = Date.parse(this.record()?.until ?? "") || 0;
      const isWatched = this.has("pending") && (await this.isActive(timerUnit));
      if (isWatched && now() < until + 60_000) return;
      console.error("A change that nobody has confirmed is being undone.");
      await this.systemctl("start", "--no-block", undoUnit);
    });
  }

  private has = (name: string) => existsSync(join(this.folder, name));
  private record = (): Record | undefined =>
    readJson(join(this.folder, "trial.json"), parseRecord);

  /** Answers whether nothing waited before, and with the files that somebody has confirmed. */
  private async begin(
    titles: string[],
    paths: string[],
    command?: string[],
  ): Promise<{ isNew: boolean; originals: Captured[] }> {
    const isOver = "The changes before are just being undone. Try again soon.";
    if (this.has("undoing") || (await this.isActive(undoUnit))) {
      throw new MachineProblem(isOver);
    }
    const isNew = !this.has("pending");
    if (isNew) await this.cleanUp();
    // While something waits, only files that it hasn't changed yet are still as somebody has confirmed them.
    const earlier = isNew ? undefined : this.record();
    if (!isNew && !earlier) {
      throw new MachineProblem(
        "The changes before still wait to be kept or undone, and SnakeDen can't read what they were. Wait until they're undone.",
      );
    }
    const saved = [...(earlier?.saved ?? [])];
    makePrivate(join(this.folder, "saved"));
    for (const path of paths) {
      if (saved.some((one) => one.path === path)) continue;
      const { content, ...about } = capture(path);
      if (content) {
        writeSafely(join(this.folder, "saved", `${saved.length}`), content);
      }
      saved.push(about);
    }
    const originals = paths.map((path): Captured => {
      const i = saved.findIndex((one) => one.path === path);
      const { kind } = saved[i]!;
      const file = join(this.folder, "saved", `${i}`);
      return {
        ...saved[i]!,
        ...(kind === "file" && { content: readFileSync(file) }),
      };
    });
    const commands = [
      ...(earlier?.commands ?? []).filter(
        (one) => !Bun.deepEquals(one, command),
      ),
      ...(command ? [command] : []),
    ];
    if (!isNew) {
      // In this order, so that the time can't be over in the middle.
      await this.startTimer([]);
      this.write({ ...this.record()!, saved, commands });
      return { isNew, originals };
    }
    this.write({ titles, until: this.until(), saved, commands });
    this.putUnit(undoUnit, undoService(this.folder));
    this.putUnit(bootUnit, bootService(this.folder));
    const link = this.bootLink;
    mkdirSync(dirname(link), { recursive: true });
    rmSync(link, { force: true });
    symlinkSync(join(this.units, bootUnit), link);
    syncFolder(dirname(link));
    try {
      writeSafely(join(this.folder, "pending"), "");
      await this.startTimer(titles);
    } catch (error) {
      await this.end();
      throw error;
    }
    return { isNew, originals };
  }

  private write(record: Record): void {
    writeSafely(
      join(this.folder, "undo.sh"),
      undoScript(this.folder, record, this.options.etc),
      0o700,
    );
    writeSafely(join(this.folder, "trial.json"), JSON.stringify(record));
  }

  private until(): string {
    const { seconds = 300, now = Date.now } = this.options;
    return new Date(now() + seconds * 1000).toISOString();
  }

  /** Begins the whole time anew. */
  private async startTimer(titles: string[]): Promise<void> {
    if (this.has("pending")) {
      const { seconds = 300, uptime: running = uptime } = this.options;
      this.putUnit(timerUnit, undoTimer(seconds, running()));
      await this.systemctl("daemon-reload");
      await this.systemctl("restart", timerUnit);
    }
    const isWatched =
      this.has("pending") &&
      !(await this.isActive(undoUnit)) &&
      (await this.isActive(timerUnit));
    const record = this.record();
    if (!isWatched || !record) {
      throw new MachineProblem(
        "The time to keep the changes was over in the middle, so they were undone. Try again.",
      );
    }
    writeSafely(
      join(this.folder, "trial.json"),
      JSON.stringify({
        ...record,
        titles: [...new Set([...record.titles, ...titles])],
        until: this.until(),
      }),
    );
  }

  /** What was changed stays. False when it goes back already. */
  private async end(): Promise<boolean> {
    try {
      renameSync(join(this.folder, "pending"), join(this.folder, "kept"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
    syncFolder(this.folder);
    // It's decided, and `recover` does the rest when this fails.
    await this.cleanUp().catch((error) =>
      console.error("Couldn't clean up after a change:", error),
    );
    return true;
  }

  private async cleanUp(): Promise<void> {
    const units = [undoUnit, timerUnit, bootUnit].map((name) =>
      join(this.units, name),
    );
    // An agent that was killed while it wrote one of the units leaves its draft.
    const files = [...units, ...units.flatMap(draftsOf), this.bootLink];
    const isThere = files.some(
      (path) => lstatSync(path, { throwIfNoEntry: false }) !== undefined,
    );
    if (isThere) {
      await ask(this.options.run, ["systemctl", "stop", timerUnit]);
      for (const path of files) rmSync(path, { force: true });
      await this.systemctl("daemon-reload");
    }
    rmSync(this.folder, { recursive: true, force: true });
  }

  private get bootLink() {
    return join(this.units, "sysinit.target.wants", bootUnit);
  }
  private putUnit = (name: string, content: string) =>
    writeSafely(join(this.units, name), content, 0o644);

  private systemctl = (...command: string[]) =>
    must(
      this.options.run,
      ["systemctl", ...command],
      "Couldn't make sure that the change can be undone.",
    );

  private async isActive(unit: string): Promise<boolean> {
    const command = ["systemctl", "show", "--property=ActiveState", unit];
    const state = await ask(this.options.run, command);
    // A service that waits for its next try is "activating".
    return /^ActiveState=(active|activating|reloading)$/m.test(state ?? "");
  }
}

/** What `writeSafely` had not finished when its process ended. */
function draftsOf(path: string): string[] {
  const folder = dirname(path);
  const start = `${basename(path)}.`;
  if (!existsSync(folder)) return [];
  return readdirSync(folder)
    .filter((name) => name.startsWith(start))
    .filter((name) => /^\d+\.tmp$/.test(name.slice(start.length)))
    .map((name) => join(folder, name));
}

function makePrivate(folder: string): void {
  mkdirSync(folder, { recursive: true, mode: 0o700 });
}

function capture(path: string): Captured {
  const found = lstatSync(path, { throwIfNoEntry: false });
  if (!found) return { path, kind: "missing" };
  if (found.isSymbolicLink()) {
    return { path, kind: "link", target: readlinkSync(path) };
  }
  const { mode, uid, gid } = statSync(path);
  const about = { mode: mode & 0o7777, uid, gid };
  return { path, kind: "file", ...about, content: readFileSync(path) };
}

function putBack({ path, kind, target, mode, gid, content }: Captured): void {
  if (kind === "file") {
    writeSafely(path, content!, mode, gid);
    return;
  }
  rmSync(path, { force: true });
  if (kind === "link") symlinkSync(target!, path);
  if (existsSync(dirname(path))) syncFolder(dirname(path));
}

// What works without the agent

const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

/**
 * systemd counts OnActiveSec from zero again whenever it reads its units anew, which installing a package
 * makes it do. So the end is also there as the time since the start of the machine, which doesn't move. A
 * time that passes while systemd reads its units is skipped, and the later ones are for that.
 */
const undoTimer = (seconds: number, running: number) => `[Unit]
Description=Undo a change of SSH, the firewall or the network that nobody confirms

[Timer]
OnActiveSec=${seconds}
${[0, 15, 60]
  .map(
    (later) => `OnBootSec=${Math.round((running + seconds + later) * 1000)}ms`,
  )
  .join("\n")}
AccuracySec=1
Unit=${undoUnit}
`;

const undoService = (folder: string) => `[Unit]
Description=Undo a change of SSH, the firewall or the network that nobody has confirmed
StartLimitIntervalSec=0

[Service]
Type=oneshot
TimeoutStartSec=2min
ExecStart=/bin/sh ${folder}/undo.sh
Restart=on-failure
RestartSec=5
RestartSteps=5
RestartMaxDelaySec=60
`;

/**
 * SSH and the firewall wait for this one, so it only brings the files back. If it did more, such as
 * loading SSH anew, both would wait for each other.
 */
const bootService = (folder: string) => `[Unit]
Description=Undo a change of SSH, the firewall or the network that nobody has confirmed before the restart
DefaultDependencies=no
ConditionPathExists=${folder}/undo.sh
After=local-fs.target systemd-remount-fs.service
Wants=network-pre.target
Before=network-pre.target ${firewallUnitName} ssh.service ssh.socket shutdown.target
Conflicts=shutdown.target
OnFailure=${undoUnit}

[Service]
Type=oneshot
TimeoutStartSec=1min
ExecStart=/bin/sh ${folder}/undo.sh boot

[Install]
WantedBy=sysinit.target
`;

/** Every step can be done again, because it goes on after a kill until all of it has worked. */
export function undoScript(
  folder: string,
  { saved, commands = [] }: Pick<Record, "saved" | "commands">,
  etc = "/etc",
): string {
  const restore = saved.map(({ path, kind, target, mode, uid, gid }, i) => {
    const place = quote(path);
    if (kind === "missing") return `drop ${place}`;
    if (kind === "link") return `link ${quote(target!)} ${place}`;
    return `put saved/${i} ${place} ${mode!.toString(8)} ${uid}:${gid}`;
  });
  const units = [undoUnit, timerUnit, bootUnit].map((name) =>
    quote(join(etc, "systemd/system", name)),
  );
  // Half a file of an agent that was killed in the middle.
  const drafts = [...saved.map(({ path }) => quote(path)), ...units].map(
    (path) => `${path}.[0-9]*.tmp`,
  );
  const has = (part: string) => saved.some(({ path }) => path.includes(part));
  const rules = quote(hostRulesFile(etc));
  const firewall = `if [ -e ${rules} ]; then
    nft --file ${rules} || fail "Couldn't load the firewall from before."
  elif nft list table ${hostTable} >/dev/null 2>&1; then
    nft delete table ${hostTable} || fail "Couldn't open the firewall again."
  fi`;
  const ssh = `mkdir -p /run/sshd
  if [ ! -e /usr/sbin/sshd ]; then
    echo "The SSH server isn't installed any more."
  elif ! /usr/sbin/sshd -t; then
    fail "The settings of SSH from before have a mistake."
  elif systemctl is-active --quiet ssh.service; then
    systemctl reload ssh.service || fail "Couldn't load the settings of SSH from before."
  elif systemctl is-failed --quiet ssh.service; then
    systemctl restart ssh.service || fail "Couldn't start SSH."
  fi`;
  return `#!/bin/sh
# SnakeDen writes this file. It brings back SSH, the firewall and the network as they were before a change that nobody
# has confirmed. With "boot", none of them runs yet.
PATH=/usr/sbin:/usr/bin:/sbin:/bin:$PATH
cd ${quote(folder)} || exit 0
if [ ! -e undoing ]; then
  # Fails when somebody has just confirmed the change.
  mv pending undoing 2>/dev/null || exit 0
fi
echo "Nobody has confirmed the change of SSH, the firewall or the network, so it's being undone."
failed=
fail() {
  echo "$1" >&2
  failed=yes
}
put() {
  mkdir -p "$(dirname "$2")" && cp "$1" "$2.snakeden-undo" && chown "$4" "$2.snakeden-undo" &&
    chmod "$3" "$2.snakeden-undo" && mv -f "$2.snakeden-undo" "$2" || fail "Couldn't bring back $2."
}
link() {
  mkdir -p "$(dirname "$2")" && ln -sfn "$1" "$2" || fail "Couldn't bring back $2."
}
drop() {
  rm -f "$1" || fail "Couldn't remove $1."
}
${restore.join("\n")}
[ -e ${rules} ] || drop ${quote(appRulesFile(etc))}
if [ "$1" != boot ]; then
  systemctl daemon-reload || fail "systemd couldn't read its files again."
  ${has("nftables.d") ? firewall : ":"}
  ${has("/ssh/") ? ssh : ":"}
${commands
  .map(
    (
      words,
    ) => `  ${words.map(quote).join(" ")} || fail "Couldn't load the settings from before."
`,
  )
  .join("")}fi
sync -f ${quote(etc)} || fail "Couldn't write to the disk."
if [ -n "$failed" ]; then
  echo "Not everything is undone yet. The next try is in a moment." >&2
  exit 1
fi
echo "Everything is as it was before the change."
rm -f undoing
cd /
rm -f ${quote(join(etc, "systemd/system/sysinit.target.wants", bootUnit))}
[ "$1" = boot ] || systemctl stop ${timerUnit}
rm -f ${[...units, ...drafts].join(" ")}
rm -rf ${quote(folder)}
[ "$1" = boot ] || systemctl daemon-reload
exit 0
`;
}
