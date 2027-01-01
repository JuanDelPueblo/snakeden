// These tests use the real Samba, NFS and NUT. They need root and a machine that nobody minds, because they
// add users for a moment: MACHINE_TEST=1. On Debian and Ubuntu, the packages are samba, samba-vfs-modules,
// smbclient, nut-server, nut-client and nfs-kernel-server.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  chownSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { type Run, run } from "../run.ts";
import { TestMachine } from "./test-machine.ts";
import { translateUps, upsFiles } from "./ups.ts";

const user = "sdtest";
const other = "sdother";
const pool = "sdtestpool";
const port = 14450;

const share = (name: string, more: string) => `
[[share]]
name = "${name}"
path = "/mnt/${pool}/photos"
${more}
`;
const base = `
pools = ["${pool}"]

[network]
address = "127.0.0.1/8"
gateway = "127.0.0.2"
dns = []

[[group]]
name = "sdfamily"
gid = 41000

[[user]]
name = "${user}"
uid = 41001
groups = ["sdfamily"]

[[user]]
name = "${other}"
uid = 41002
groups = ["sdfamily"]

[[snapshots]]
dataset = "${pool}/photos"
schedule = "0 * * * *"
keep = 2
`;
const both = `users = ["${user}", "${other}"]\nwritable = true`;

async function until(what: string, isTrue: () => Promise<boolean> | boolean) {
  const end = performance.now() + 30_000;
  while (!(await isTrue())) {
    if (performance.now() > end) throw new Error(`Waited too long for ${what}`);
    await Bun.sleep(100);
  }
}

// Bun reads these blocks also when it skips them, so nothing is made outside of beforeAll.
let machine: TestMachine;

describe.skipIf(!process.env.MACHINE_TEST)("a real Samba", () => {
  let conf: string;
  let place: string;
  let server: Bun.Subprocess | undefined;
  /** What differs from a real machine: the settings are elsewhere, and there is no systemd. */
  const option: Record<string, string> = {
    pdbedit: "--configfile",
    smbpasswd: "-c",
    smbcontrol: "--configfile",
    smbstatus: "--configfile",
  };
  const realRun: Run = async (command, options) => {
    const [program = "", ...rest] = command;
    if (/^(getent|groupadd|useradd|usermod|testparm)$/.test(program)) {
      return await run(command, options);
    }
    if (option[program]) {
      return await run([program, option[program], conf, ...rest], options);
    }
    if (program === "systemctl" && rest.at(-1) === "smbd.service") {
      if (rest[0] === "reload") server?.kill("SIGHUP");
      if (rest[0] === "enable") {
        // It alone sees the folder of this test in the place of /mnt.
        const inside = 'mount --rbind "$1" /mnt && shift && exec "$@"';
        server = Bun.spawn(
          [
            ...["unshare", "--mount", "sh", "-c", inside, "sh"],
            ...[machine.paths.mnt, "smbd", "--foreground"],
            // At its end, it ends its whole group, and that must not be the one of this test.
            ...["--configfile", conf],
          ],
          { stdio: ["ignore", "ignore", "ignore"] },
        );
        await until("Samba", async () => {
          try {
            (
              await Bun.connect({
                hostname: "127.0.0.1",
                port,
                socket: { data() {} },
              })
            ).end();
            return true;
          } catch {
            return false;
          }
        });
      }
    }
    return await machine.run(command, options);
  };
  const settings = () => machine.settings({ run: realRun });

  const smb = async (
    who: string,
    command: string,
    { name = "Photos", options = [] as string[] } = {},
  ) => {
    const words = [
      ...["smbclient", `//127.0.0.1/${name}`, "--port", String(port)],
      ...["--user", who, ...options, "--command", command],
    ];
    const { code, out, error } = await run(words, { timeoutMs: 20_000 });
    return { code, text: out + error };
  };
  const apply = async (toml: string) => {
    machine.toml = toml;
    const { id, problems } = await settings().look();
    expect(problems).toEqual([]);
    expect((await settings().apply(id)).failed).toEqual([]);
    expect((await settings().look()).changes).toEqual([]);
  };
  const me = `${user}%pass word`;

  beforeAll(async () => {
    machine = new TestMachine();
    // The network is only pretended here.
    machine.answering = () => true;
    conf = join(machine.paths.etc, "samba/smb.conf");
    place = join(machine.paths.mnt, pool);
    machine.pools.set(pool, new Map([["altroot", "/mnt"]]));
    machine.datasets.set(pool, { isMounted: true });
    machine.datasets.set(`${pool}/photos`, { isMounted: true });
    machine.secrets = {
      SHARE_PASSWORD_SDTEST: "pass word",
      SHARE_PASSWORD_SDOTHER: 'Grüße, 100% "$HOME"',
    };
    mkdirSync(join(place, "photos"), { recursive: true });
    // Samba looks for snapshots at the top of the file system.
    await run(["mount", "-t", "tmpfs", "none", join(place, "photos")]);
    chownSync(join(place, "photos"), 41001, 41000);
    chmodSync(join(place, "photos"), 0o775);
    const folder = join(machine.folder, "samba");
    mkdirSync(folder, { mode: 0o755 });
    chmodSync(machine.folder, 0o755);
    // As the smb.conf that debian-parts.ts writes, with other places.
    writeFileSync(
      conf,
      `[global]
  server role = standalone server
  server min protocol = SMB2_10
  map to guest = Never
  passdb backend = tdbsam:${folder}/passdb.tdb
  smb ports = ${port}
  disable netbios = yes
  load printers = no
  printing = bsd
  printcap name = /dev/null
  disable spoolss = yes
${["private dir", "state directory", "cache directory", "lock directory", "pid directory", "ncalrpc dir"].map((name) => `  ${name} = ${folder}`).join("\n")}
  log file = ${folder}/log
  include = ${join(machine.paths.etc, "samba/shares.conf")}
`,
    );
  });
  afterAll(async () => {
    server?.kill();
    await server?.exited;
    await run(["umount", join(place, "photos")]);
    for (const name of [user, other]) await run(["userdel", name]);
    await run(["groupdel", "sdfamily"]);
    await machine.remove();
  });

  test("users, passwords and a share work after one look", async () => {
    machine.toml = `${base}${share("Photos", both)}`;
    const { id } = await settings().look();
    expect((await settings().apply(id)).failed).toEqual([]);
    expect((await settings().look()).changes).toEqual([]);
    writeFileSync(join(machine.folder, "note.txt"), "a note");
    const put = `lcd ${machine.folder}; put note.txt; mkdir trip; cd trip; put note.txt`;
    expect(await smb(me, put)).toMatchObject({ code: 0 });
    const file = statSync(join(place, "photos/trip/note.txt"));
    expect([file.uid, file.gid, file.mode & 0o777]).toEqual([
      41001, 41000, 0o664,
    ]);
    const folder = statSync(join(place, "photos/trip"));
    expect([folder.uid, folder.gid, folder.mode & 0o777]).toEqual([
      41001, 41000, 0o775,
    ]);
    expect(readFileSync(join(place, "photos/trip/note.txt"), "utf8")).toBe(
      "a note",
    );
  });

  test("another one of the group can change what the first has made", async () => {
    const theirs = `${other}%${machine.secrets.SHARE_PASSWORD_SDOTHER}`;
    writeFileSync(join(machine.folder, "note.txt"), "a better note");
    const put = `lcd ${machine.folder}; put note.txt trip\\note.txt`;
    expect(await smb(theirs, put)).toMatchObject({ code: 0 });
    const file = join(place, "photos/trip/note.txt");
    expect(readFileSync(file, "utf8")).toBe("a better note");
    expect(statSync(file).uid).toBe(41001);
  });

  test("nobody comes in without a password, with a wrong one or with an old protocol", async () => {
    expect((await smb(`${user}%wrong`, "ls")).text).toContain("LOGON_FAILURE");
    expect((await smb("%", "ls", { options: ["--no-pass"] })).code).not.toBe(0);
    expect((await smb("nobody%", "ls")).code).not.toBe(0);
    const old = ["--option=client min protocol=NT1", "--max-protocol=SMB2"];
    expect((await smb(me, "ls", { options: old })).text).toMatch(
      /INVALID_NETWORK_RESPONSE|NOT_SUPPORTED|CONNECTION/i,
    );
    expect(
      (await smb(me, "ls", { options: ["--max-protocol=SMB3"] })).code,
    ).toBe(0);
  });

  test("snapshots are there as previous versions", async () => {
    const name = "snakeden-2026-03-01T03-00-00Z";
    const folder = join(place, "photos/.zfs/snapshot", name);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "note.txt"), "the first note");
    const { text } = await smb(me, "allinfo note.txt");
    expect(text).toContain("@GMT-2026.03.01-03.00.00");
    const get = `get @GMT-2026.03.01-03.00.00\\note.txt ${machine.folder}/old.txt`;
    expect(await smb(me, get)).toMatchObject({ code: 0 });
    expect(machine.file("old.txt")).toBe("the first note");
  });

  test("a new password counts, and the old one doesn't", async () => {
    machine.secrets.SHARE_PASSWORD_SDTEST = "another";
    const look = await settings().look();
    expect(look.changes.map(({ title }) => title)).toEqual([
      `Change the password of ${user} for shares`,
    ]);
    await settings().apply(look.id);
    expect((await smb(me, "ls")).text).toContain("LOGON_FAILURE");
    expect((await smb(`${user}%another`, "ls")).code).toBe(0);
    machine.secrets.SHARE_PASSWORD_SDTEST = "pass word";
    await settings().apply((await settings().look()).id);
  });

  test("a share can be only for reading, only for some and only for some places", async () => {
    await apply(
      `${base}${share("Photos", `users = ["${user}"]`)}${share("Far away", `users = ["${user}"]\nclients = ["192.0.2.0/24"]`)}`,
    );
    expect((await smb(me, "ls")).code).toBe(0);
    expect((await smb(me, "mkdir no")).text).toContain("ACCESS_DENIED");
    // It has no other share, so its password is gone too.
    const theirs = `${other}%${machine.secrets.SHARE_PASSWORD_SDOTHER}`;
    expect((await smb(theirs, "ls")).text).toContain("LOGON_FAILURE");
    // This computer itself is always let in, so look at what Samba would say to others.
    const says = async (address: string) =>
      (await run(["testparm", "--suppress-prompt", conf, "client", address]))
        .out +
      (await run(["testparm", "--suppress-prompt", conf, "client", address]))
        .error;
    expect(await says("192.0.2.7")).toContain(
      "Allow connection from client (192.0.2.7) to Far away",
    );
    expect(await says("198.51.100.7")).toContain(
      "Deny connection from client (198.51.100.7) to Far away",
    );
  });

  test("whoever has a share open loses it when it goes away", async () => {
    await apply(`${base}${share("Photos", both)}${share("Second", both)}`);
    const script = join(machine.folder, "wait.sh");
    const [isOpen, isGone] = ["open", "gone"].map((name) =>
      join(machine.folder, name),
    );
    writeFileSync(
      script,
      `touch ${isOpen}; while ! [ -e ${isGone} ]; do sleep 0.1; done`,
    );
    // Only here does it take a command for the shell.
    const using = run(
      ["smbclient", "//127.0.0.1/Second", "--port", String(port), "--user", me],
      { input: `ls\n!sh ${script}\nls\n`, timeoutMs: 20_000 },
    );
    await until("the first list", () => existsSync(isOpen!));
    await apply(`${base}${share("Photos", both)}`);
    writeFileSync(isGone!, "");
    const { out } = await using;
    expect(out).toContain("blocks available");
    expect(out).toMatch(/NT_STATUS_(NETWORK_NAME_DELETED|CONNECTION_\w+)/);
    expect((await smb(me, "ls")).code).toBe(0);
  });

  test("each person can write or only read, also when they have the share open while that changes", async () => {
    const theirs = `${other}%${machine.secrets.SHARE_PASSWORD_SDOTHER}`;
    const rights = (writer: string) =>
      `${base}${share("Photos", `users = ["${user}", "${other}"]\nwritable = ["${writer}"]`)}`;
    const note = join(machine.folder, "note.txt");
    writeFileSync(note, "a note");
    const canWrite = async (who: string, name: string) =>
      (await smb(who, `put ${note} ${name}`)).code === 0;
    await apply(rights(user));
    expect(await canWrite(me, "one.txt")).toBe(true);
    expect(await canWrite(theirs, "two.txt")).toBe(false);
    expect((await smb(theirs, "get one.txt -")).text).toContain("a note");

    /** Saves a file before and after the change, over one line that stays open. */
    const keepOpen = (who: string, name: string) => {
      const [isOpen, isGone] = ["open", "gone"].map((what) =>
        join(machine.folder, `${name}-${what}`),
      );
      const script = `${isOpen}.sh`;
      writeFileSync(
        script,
        `touch ${isOpen}; while ! [ -e ${isGone} ]; do sleep 0.1; done`,
      );
      const using = run(
        ["smbclient", "//127.0.0.1/Photos", "-p", String(port), "-U", who],
        {
          input: `ls\n!sh ${script}\nput ${note} ${name}.txt\nls\n`,
          timeoutMs: 30_000,
        },
      );
      return { using, isOpen: isOpen!, isGone: isGone! };
    };
    const [mine, others] = [keepOpen(me, "mine"), keepOpen(theirs, "others")];
    await until(
      "both lists",
      () => existsSync(mine.isOpen) && existsSync(others.isOpen),
    );
    await apply(rights(other));
    for (const { isGone } of [mine, others]) writeFileSync(isGone, "");
    // Both have to open it again, and nothing is saved over the old line of the one who lost that.
    expect((await mine.using).out).toMatch(/NETWORK_NAME_DELETED|CONNECTION_/);
    await others.using;
    expect(existsSync(join(place, "photos/mine.txt"))).toBe(false);
    expect(await canWrite(me, "three.txt")).toBe(false);
    expect(await canWrite(theirs, "four.txt")).toBe(true);

    // Somebody whose rights stay goes on without a break.
    await apply(`${base}${share("Photos", both)}`);
    const staying = keepOpen(me, "staying");
    await until("the list", () => existsSync(staying.isOpen));
    await apply(rights(user));
    writeFileSync(staying.isGone, "");
    expect((await staying.using).out).not.toContain("NT_STATUS");
    expect(existsSync(join(place, "photos/staying.txt"))).toBe(true);
    expect(await canWrite(theirs, "five.txt")).toBe(false);
  });

  test("somebody who lost the share loses the open one too, when Samba doesn't hear of that at first", async () => {
    const theirs = `${other}%${machine.secrets.SHARE_PASSWORD_SDOTHER}`;
    await apply(`${base}${share("Photos", both)}`);
    const note = join(machine.folder, "note.txt");
    const [isOpen, isGone] = ["late-open", "late-gone"].map((name) =>
      join(machine.folder, name),
    );
    const script = join(machine.folder, "late.sh");
    writeFileSync(
      script,
      `touch ${isOpen}; while ! [ -e ${isGone} ]; do sleep 0.1; done`,
    );
    const using = run(
      ["smbclient", "//127.0.0.1/Photos", "-p", String(port), "-U", theirs],
      { input: `ls\n!sh ${script}\nput ${note} late.txt\n`, timeoutMs: 30_000 },
    );
    await until("the list", () => existsSync(isOpen!));

    machine.toml = `${base}${share("Photos", `users = ["${user}"]\nwritable = true`)}`;
    const failing = machine.settings({
      run: async (command, options) =>
        command.includes("reload")
          ? { code: 1, out: "", error: "It doesn't work." }
          : await realRun(command, options),
    });
    const { failed } = await failing.apply((await failing.look()).id);
    expect(failed.map(({ topic }) => topic)).toContain("shares");
    // The agent does this by itself every few minutes.
    expect((await settings().repair()).failed).toEqual([]);
    writeFileSync(isGone!, "");
    expect((await using).out).toMatch(/NETWORK_NAME_DELETED|CONNECTION_/);
    expect(existsSync(join(place, "photos/late.txt"))).toBe(false);
  });

  test("Samba's own check refuses what it doesn't understand", async () => {
    const main = readFileSync(conf, "utf8");
    writeFileSync(conf, main.replace("map to guest", "map to gest"));
    machine.toml = `${base}${share("Other", both)}`;
    const { failed } = await settings().apply((await settings().look()).id);
    expect(failed[0]?.problem).toContain("Samba doesn't take the new shares");
    expect(failed[0]?.problem).toContain("map to gest");
    writeFileSync(conf, main);
    expect((await smb(me, "ls")).code).toBe(0);
  });
});

describe.skipIf(!process.env.MACHINE_TEST)("a real exportfs", () => {
  const toml = (client: string | string[]) => `
pools = ["tank"]
[[group]]
name = "a"
gid = 1000
[[user]]
name = "b"
uid = 1000
groups = ["a"]
[[export]]
path = "/mnt/tank"
client = ${JSON.stringify(client)}
user = "b"
`;
  /** What NFS makes of the files, in a place of its own. */
  async function exported(client: string | string[]) {
    const machine = new TestMachine();
    try {
      machine.addPool("tank");
      machine.toml = toml(client);
      const settings = machine.settings();
      const { id } = await settings.look();
      expect((await settings.apply(id)).failed).toEqual([]);
      const etc = join(machine.paths.etc);
      const script = `set -e
mkdir -p /etc/exports.d; mount --bind "$1/exports.d" /etc/exports.d
mount -t tmpfs none /var/lib/nfs; touch /var/lib/nfs/etab /var/lib/nfs/rmtab
mkdir -p /mnt; mount -t tmpfs none /mnt; mkdir /mnt/tank; mount -t tmpfs none /mnt/tank
exportfs -r -a >&2
cut -f1,2 /var/lib/nfs/etab | cut -d'(' -f1`;
      return await run(
        ["unshare", "--mount", "--net", "sh", "-c", script, "sh", etc],
        { timeoutMs: 20_000 },
      );
    } finally {
      await machine.remove();
    }
  }

  test.each([
    ["192.0.2.20", "192.0.2.20"],
    ["192.0.2.10/24", "192.0.2.0/24"],
    ["2001:db8::7/64", "2001:db8::/64"],
    ["2001:db8::7", "2001:db8::7"],
  ])("%s gets the folder, and nobody else", async (client, nfs) => {
    const { code, out, error } = await exported(client);
    expect([code, error]).toEqual([0, ""]);
    expect(out.trim()).toBe(`/mnt/tank\t${nfs}`);
  });

  test("several clients get one folder, also a network with one of them in it", async () => {
    const { code, out, error } = await exported([
      ...["192.0.2.10/24", "192.0.2.20", "2001:db8:0::7"],
    ]);
    expect([code, error]).toEqual([0, ""]);
    const lines = out.trim().split("\n");
    expect(lines.toSorted()).toEqual([
      "/mnt/tank\t192.0.2.0/24",
      "/mnt/tank\t192.0.2.20",
      "/mnt/tank\t2001:db8:0::7",
    ]);
    // exportfs would end with "duplicated export entries".
    await expect(exported(["192.0.2.10/24", "192.0.2.0/24"])).rejects.toThrow(
      "which are the same",
    );
  });

  test("nothing else gets as far as these files", async () => {
    for (const client of [
      '::1]?\n"\\057etc" *(rw,no_root_squash)\n#[',
      ...["*", "192.0.2.010", "::1%lo", "192.0.2.0/24/8"],
    ]) {
      await expect(exported(client)).rejects.toThrow('"client"');
    }
  });
});

describe.skipIf(!process.env.MACHINE_TEST)("a real NUT", () => {
  let folder: string;
  let pretend: string;
  let mark: string;
  let environment: { NUT_CONFPATH: string };
  const killpower = "/etc/killpower";
  const programs: Bun.Subprocess[] = [];
  // What Debian has in /usr/sbin are scripts that read other files.
  const start = (...command: string[]) => {
    const env = { ...process.env, ...environment };
    const child = Bun.spawn(command, {
      env,
      stdio: ["ignore", "ignore", "ignore"],
    });
    programs.push(child);
    return child;
  };
  const say = (status: string) =>
    writeFileSync(
      pretend,
      `ups.mfr: Example\nups.model: Pretend 700\nbattery.charge: 80\nbattery.runtime: 1200\nups.load: 20\nups.status: ${status}\n`,
    );
  const read = async () =>
    translateUps((await run(["upsc", "ups@localhost"], { environment })).out);

  async function begin(shutdownAfter: number) {
    mkdirSync(folder, { recursive: true });
    chmodSync(machine.folder, 0o755);
    rmSync(mark, { force: true });
    say("OL");
    const shutdown = join(folder, "shutdown");
    writeFileSync(shutdown, `#!/bin/sh\ndate > ${mark}\n`, { mode: 0o755 });
    const files = upsFiles(shutdownAfter, "a-password", {
      driver: ["driver = dummy-ups", `port = ${pretend}`, "mode = dummy-once"],
      monitor: "/lib/nut/upsmon",
      scheduler: "/usr/sbin/upssched",
      shutdown,
      folder: "/run/nut",
    });
    const nut = (await run(["getent", "passwd", "nut"])).out.split(":");
    for (const [name, content] of Object.entries(files)) {
      const path = join(folder, name);
      writeFileSync(
        path,
        content.replace(/^POLLFREQ.*$/gm, (line) => line.replace("5", "1")),
      );
      chownSync(path, 0, Number(nut[3]));
      chmodSync(path, 0o640);
    }
    start("/lib/nut/dummy-ups", "-F", "-a", "ups");
    await until("the driver", () => existsSync("/run/nut/dummy-ups-ups"));
    start("/lib/nut/upsd", "-F");
    await until("the server", async () => (await read()).power === "outlet");
    start("/lib/nut/upsmon", "-F");
    await Bun.sleep(2_000);
  }
  async function end() {
    for (const program of programs.splice(0).toReversed()) {
      program.kill();
      await program.exited;
    }
    await run(["pkill", "-x", "upssched"]);
    rmSync(killpower, { force: true });
  }
  beforeAll(() => {
    machine = new TestMachine();
    folder = join(machine.folder, "nut");
    pretend = join(folder, "ups.dev");
    mark = join(machine.folder, "shut-down");
    environment = { NUT_CONFPATH: folder };
  });
  afterAll(async () => {
    await end();
    await machine.remove();
  });

  test(
    "the machine shuts down after the time on battery, and not when the power is back before",
    async () => {
      await begin(5);
      expect(await read()).toEqual({
        ...{ name: "Example Pretend 700", power: "outlet" },
        ...{ isLow: false, needsNewBattery: false },
        ...{ charge: 80, runtimeSeconds: 1200, load: 20 },
      });
      say("OB DISCHRG");
      await until("battery", async () => (await read()).power === "battery");
      await Bun.sleep(2_000);
      say("OL CHRG");
      await until("outlet", async () => (await read()).power === "outlet");
      await Bun.sleep(8_000);
      expect(existsSync(mark)).toBe(false);

      say("OB DISCHRG");
      await until("the shutdown", () => existsSync(mark));
      // This is what the last script of the system asks for before it cuts the power.
      expect((await run(["/lib/nut/upsmon", "-K"], { environment })).code).toBe(
        0,
      );
      await end();
    },
    { timeout: 90_000 },
  );

  test(
    "a low battery doesn't wait for that time",
    async () => {
      await begin(3600);
      say("OB DISCHRG LB");
      await until("the shutdown", () => existsSync(mark));
      expect(existsSync(killpower)).toBe(true);
      await end();
    },
    { timeout: 90_000 },
  );
});
