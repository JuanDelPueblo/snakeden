import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Machine,
  sharePasswordName,
  writersOf,
} from "../../config/machine.ts";
import type { Run } from "../run.ts";
import { networkOf } from "../../config/addresses.ts";
import { type Dataset, datasetOf, gapIn } from "./datasets.ts";
import {
  header,
  inOneLine,
  isAsWanted,
  isFree,
  isOurs,
  type Paths,
  putFile,
  readOptional,
} from "./files.ts";
import type { Memory } from "./memory.ts";
import { ask, lines, must, Service } from "./programs.ts";
import { snapshotPrefix, snapshotTime } from "./snapshots.ts";
import { type Findings, MachineProblem, type Planned } from "./types.ts";

type Share = Machine["shares"][number];

const tailscale = ["100.64.0.0/10", "fd7a:115c:a1e0::/48"];

/** Who may use a share: whom it names, else everybody in the network that the machine is in. */
export function clientsOf(
  { clients }: Pick<Share, "clients">,
  { network }: Pick<Machine, "network">,
): string[] {
  const own = network ? [network.address] : [];
  return [...new Set((clients.length > 0 ? clients : own).map(networkOf))];
}

/** The part of Samba's settings that belongs to one machine. The image has the rest in smb.conf. */
export function sharesFile(
  machine: Pick<Machine, "shares" | "network" | "snapshots">,
  datasets: Dataset[],
  /** Folders that can't be used now. */
  broken: ReadonlyMap<string, string>,
): string {
  const common = section("global", {
    "server min protocol": "SMB3_00",
    // Windows asks for this before it starts a program from a share, and nothing here sets it.
    "acl allow execute always": "yes",
    // Its place in the mode is taken by whether a program may be started.
    "map archive": "no",
    "store dos attributes": "yes",
  });
  const shares = machine.shares
    // One without its dataset would show an empty folder, and hide what is written there.
    .filter(({ path }) => !broken.has(path))
    .map((share) => {
      const home = datasetOf(share.path, datasets)!.name;
      const hasSnapshots = machine.snapshots.some(
        ({ dataset, withChildren }) =>
          home === dataset || (withChildren && home.startsWith(`${dataset}/`)),
      );
      return section(share.name, {
        path: share.path,
        "valid users": share.users.join(" ") || "nobody",
        ...rightsOf(share),
        "guest ok": "no",
        "hosts allow": ["127.0.0.1", ...clientsOf(share, machine), ...tailscale]
          .toSorted()
          .join(" "),
        // The group can change what one of its members has made.
        "create mask": "0664",
        "directory mask": "0775",
        // Windows shows the snapshots as "Previous versions".
        ...(hasSnapshots && {
          "vfs objects": "shadow_copy2",
          "shadow:snapdir": ".zfs/snapshot",
          "shadow:format": snapshotPrefix + snapshotTime,
          "shadow:sort": "desc",
          "shadow:localtime": "no",
        }),
      });
    });
  return [header, common, ...shares].join("\n");
}

function rightsOf(share: Share): Record<string, string> {
  const writers = writersOf(share);
  const isForAll =
    share.writable === true ||
    (writers.length > 0 && writers.length === share.users.length);
  if (isForAll) {
    return { "read only": "no" };
  }
  return {
    "read only": "yes",
    // These can write also then.
    ...(writers.length > 0 && { "write list": writers.join(" ") }),
  };
}

const section = (name: string, settings: Record<string, string>) =>
  [
    inOneLine(`[${name}]`),
    ...Object.entries(settings).map(([key, value]) =>
      inOneLine(`  ${key} = ${value}`),
    ),
    "",
  ].join("\n");

/** Each share of a file that the agent has written, as text. */
function sharesIn(content: string): Map<string, string> {
  const parts = content.split(/^\[(.+)\]$/m).slice(1);
  const found = new Map<string, string>();
  for (let i = 0; i < parts.length; i += 2) {
    if (parts[i] !== "global") found.set(parts[i]!, parts[i + 1]!);
  }
  return found;
}

type Right = "read" | "write";

/** What each user may do in a share, read from its text. */
function rightsIn(text: string): Map<string, Right> {
  const namesIn = (key: string) =>
    new RegExp(`^  ${key} = (.*)$`, "m").exec(text)?.[1]?.split(" ") ?? [];
  const isOpen = namesIn("read only")[0] === "no";
  const writers = namesIn("write list");
  return new Map(
    namesIn("valid users")
      .filter((user) => user !== "nobody")
      .map((user) => [
        user,
        isOpen || writers.includes(user) ? "write" : "read",
      ]),
  );
}

/** Those whose rights aren't what they were, with what they are now. */
function changedRights(before: string, after: string) {
  const [old, next] = [rightsIn(before), rightsIn(after)];
  return [...new Set([...old.keys(), ...next.keys()])].flatMap((user) =>
    old.get(user) === next.get(user)
      ? []
      : [{ user, now: next.get(user), isNew: !old.has(user) }],
  );
}

const describeRight = ({
  user,
  now,
}: {
  user: string;
  now: Right | undefined;
}) =>
  now === undefined
    ? `${user} can't open it anymore.`
    : now === "write"
      ? `${user} can change files.`
      : `${user} can only read.`;

/**
 * Samba looks at the rights of somebody when they open a share, and not again for as long as they have it
 * open. So whoever has other rights now has to open it again, which computers do by themselves.
 */
async function closeFor(user: string, share: string, run: Run): Promise<void> {
  const found = await processesOf(user, run);
  // Without an answer, everybody has to open it again. That's better than one who can still write.
  if (!found) return await tellSamba(["close-share", share], run);
  for (const id of found) {
    try {
      await tellSamba(["close-share", share], run, id);
    } catch (error) {
      // Whoever has gone in the meantime has nothing open.
      const left = await processesOf(user, run);
      if (!left || left.includes(id)) throw error;
    }
  }
}

/** The processes of Samba that serve somebody. Undefined when it doesn't answer. */
async function processesOf(
  user: string,
  run: Run,
): Promise<string[] | undefined> {
  // "3158    sam    family    192.0.2.30 (ipv4:192.0.2.30:38252)    SMB3_11 …"
  const command = ["smbstatus", "--processes", `--user=${user}`];
  const answer = await ask(run, command);
  if (answer === undefined) return undefined;
  return lines(answer).flatMap((line) => {
    const [id = "", name] = line.trim().split(/\s+/);
    return /^\d+$/.test(id) && name === user ? [id] : [];
  });
}

const tellSamba = async (message: string[], run: Run, to = "smbd") => {
  await must(
    run,
    ["smbcontrol", to, ...message],
    "Couldn't close the shares for those who have them open.",
  );
};

export async function lookAtShares(
  machine: Machine,
  secrets: Record<string, string>,
  datasets: Dataset[],
  broken: ReadonlyMap<string, string>,
  run: Run,
  memory: Memory,
  paths: Paths,
): Promise<Findings> {
  const found: Findings = { changes: [], problems: [] };
  const file = join(paths.etc, "samba/shares.conf");
  const before = readOptional(file) ?? "";
  const { shareUsers } = memory.read();
  if (
    machine.shares.length === 0 &&
    !isOurs(before) &&
    shareUsers.length === 0
  ) {
    return found;
  }

  for (const { name, path } of machine.shares) {
    const problem = broken.get(path);
    if (problem) found.problems.push(`The share ${name} is off. ${problem}`);
    const gap = !problem && gapIn(path, datasets);
    if (gap) found.problems.push(`The share ${name} isn't complete. ${gap}`);
  }
  const main = join(paths.etc, "samba/smb.conf");
  const isIncluded = lines(readOptional(main)).some(
    (line) => /^\s*include\s*=\s*(.*?)\s*$/.exec(line)?.[1] === file,
  );
  if (!isIncluded) {
    found.problems.push(
      `Shares can't work, because ${main} doesn't include ${file}. Add "include = ${file}" at the end of its part [global].`,
    );
    return found;
  }
  if (!isFree(file, paths)) {
    found.problems.push(
      `Somebody has written shares into ${file}. Move that file away, so that SnakeDen can write it.`,
    );
    return found;
  }

  const passwords = await lookAtPasswords(machine, secrets, run, memory);
  found.problems.push(...passwords.problems);
  found.changes.push(...passwords.changes);

  const service = new Service(run, ["smb.service"], "file sharing");
  const content = sharesFile(machine, datasets, broken);
  const wanted = { path: file, content, mode: 0o644 };
  const isWanted = machine.shares.length > 0;
  if (!isAsWanted(wanted) || memory.isUnfinished("shares")) {
    const old = sharesIn(isOurs(before) ? before : "");
    const next = sharesIn(content);
    const gone = [...old.keys()].filter((name) => !next.has(name));
    const changed = [...next].flatMap(([name, text]) =>
      old.has(name) && old.get(name) !== text ? [name] : [],
    );
    const details = [
      ...[...next.keys()]
        .filter((name) => !old.has(name))
        .map((name) => `${name} is added.`),
      ...changed.map((name) =>
        [
          `${name} changes.`,
          ...changedRights(old.get(name)!, next.get(name)!).map(describeRight),
        ].join(" "),
      ),
      ...gone.map((name) => `${name} is taken away. Its files stay.`),
    ];
    found.changes.push({
      title: "Change the shares for computers",
      ...(details.length > 0 && { details }),
      exact: content,
      make: async () => {
        await checkShares(content, main, file, run);
        // An earlier try didn't get to the end, and nobody knows for whom these shares were closed.
        const left = memory.isUnfinished("shares")
          ? (memory.read().sharesToClose ?? [...next.keys()])
          : [];
        await memory.finish("shares", async () => {
          const all = new Set([...left, ...gone, ...changed]);
          memory.update({ sharesToClose: [...all] });
          putFile(wanted);
          if (await service.isRunning()) await closeAll(left);
          memory.update({ sharesToClose: undefined });
        });
        async function closeAll(left: string[]) {
          await service.reload();
          // Its processes hear of that in any order, and one must not let somebody in by the old file.
          await tellSamba(["reload-config"], run);
          // Whoever has a share open keeps it otherwise.
          for (const name of new Set([...left, ...gone])) {
            await tellSamba(["close-share", name], run);
          }
          for (const name of changed) {
            if (left.includes(name)) continue;
            await tellSamba(["close-denied-share", name], run);
            const rights = changedRights(old.get(name)!, next.get(name)!);
            for (const { user, isNew } of rights) {
              if (!isNew) await closeFor(user, name, run);
            }
          }
        }
      },
    });
  }
  if (!(isWanted ? await service.isOn() : await service.isOff())) {
    found.changes.push({
      title: isWanted
        ? "Turn on file sharing for computers"
        : "Turn off file sharing for computers",
      make: () => (isWanted ? service.turnOn() : service.turnOff()),
    });
  }
  return found;
}

/** Lets Samba read the new file next to the old one. It ignores what it doesn't understand. */
async function checkShares(
  content: string,
  main: string,
  file: string,
  run: Run,
): Promise<void> {
  const folder = mkdtempSync(join(tmpdir(), "snakeden-shares-"));
  try {
    const draft = join(folder, "shares.conf");
    writeFileSync(draft, content);
    const whole = join(folder, "smb.conf");
    writeFileSync(whole, readOptional(main)!.replaceAll(file, draft));
    const command = ["testparm", "--suppress-prompt", "--debuglevel=1", whole];
    const { code, out, error } = await run(command);
    const complaint = /^.*(unknown parameter|ignoring|error|invalid).*$/im.exec(
      error,
    )?.[0];
    const understood = sharesIn(out);
    const lost = [...sharesIn(content).keys()].find(
      (name) => !understood.has(name),
    );
    if (code === 0 && !complaint && lost === undefined) return;
    throw new MachineProblem(
      `Samba doesn't take the new shares, so they stay as they were. ${complaint?.trim() ?? `Samba doesn't see ${lost ?? "them"}.`}`,
    );
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

// Passwords

/** How Samba keeps a password: MD4 of its UTF-16, because Windows calculates with that. */
const hashOf = (password: string) =>
  createHash("md4")
    .update(Buffer.from(password, "utf16le"))
    .digest("hex")
    .toUpperCase();

async function lookAtPasswords(
  { shares }: Pick<Machine, "shares">,
  secrets: Record<string, string>,
  run: Run,
  memory: Memory,
): Promise<Findings> {
  const found: Findings = { changes: [], problems: [] };
  // "sam:1000:<old hash>:<hash>:[U          ]:LCT-<time>:"
  const listed = await ask(run, ["pdbedit", "--list", "--smbpasswd-style"]);
  const here = new Map(
    lines(listed).map((line) => {
      const [name = "", , , hash = "", flags = ""] = line.split(":");
      return [name, { hash, isOff: flags.includes("D") }];
    }),
  );
  const users = new Set(shares.flatMap((share) => share.users));
  for (const user of users) {
    const name = sharePasswordName(user);
    const password = secrets[name];
    if (!password) {
      found.problems.push(
        `${user} can't open shares, because there is no password. Add ${name} to secrets.env of this machine.`,
      );
      continue;
    }
    if (/[\r\n\0]/.test(password)) {
      found.problems.push(`The password ${name} has more than one line.`);
      continue;
    }
    const now = here.get(user);
    if (now?.hash === hashOf(password) && !now.isOff) continue;
    found.changes.push(
      setPassword(user, password, now !== undefined, run, memory),
    );
  }
  // Only those that the agent has added.
  for (const user of memory.read().shareUsers) {
    if (users.has(user)) continue;
    found.changes.push({
      title: `Take the shares away from ${user}`,
      make: async () => {
        if (here.has(user)) {
          await must(
            run,
            ["pdbedit", "--delete", `--user=${user}`],
            `Couldn't take the shares away from ${user}.`,
          );
        }
        const { shareUsers } = memory.read();
        memory.update({ shareUsers: shareUsers.filter((one) => one !== user) });
      },
    });
  }
  return found;
}

const setPassword = (
  user: string,
  password: string,
  isKnown: boolean,
  run: Run,
  memory: Memory,
): Planned => ({
  title: isKnown
    ? `Change the password of ${user} for shares`
    : `Let ${user} open shares`,
  // The one in Git may be newer than the one that somebody has agreed to.
  needsPerson: true,
  make: async () => {
    const { shareUsers } = memory.read();
    memory.update({ shareUsers: [...new Set([...shareUsers, user])] });
    await must(
      run,
      ["smbpasswd", "-s", "-a", user],
      `Couldn't set the password of ${user} for shares.`,
      { input: `${password}\n${password}\n` },
    );
    // One that was turned off stays so otherwise.
    await must(
      run,
      ["smbpasswd", "-e", user],
      `Couldn't turn on ${user} for shares.`,
    );
  },
});
