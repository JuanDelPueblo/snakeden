import type { Machine } from "../../config/machine.ts";
import type { Run } from "../run.ts";
import { ask, lines, must } from "./programs.ts";
import type { Findings, Planned } from "./types.ts";

/** What the agent writes about a user that it makes. It changes only those later. */
const mark = "SnakeDen";

type User = { name: string; uid: number; gid: number; about: string };
type Group = { name: string; gid: number; members: string[] };

async function readAccounts(run: Run) {
  // Not from the files in /etc: a system that is one image has a part of them elsewhere.
  const [users, groups] = await Promise.all([
    ask(run, ["getent", "passwd"]),
    ask(run, ["getent", "group"]),
  ]);
  return {
    users: lines(users).map((line): User => {
      const [name = "", , uid, gid, about = ""] = line.split(":");
      return { name, uid: Number(uid), gid: Number(gid), about };
    }),
    groups: lines(groups).map((line): Group => {
      const [name = "", , gid, members = ""] = line.split(":");
      return {
        name,
        gid: Number(gid),
        members: members.split(",").filter(Boolean),
      };
    }),
  };
}

/**
 * Users and groups for the files on the pools. Only their numbers are written on the disks, so a number
 * that means somebody else here would give them these files. They can't sign in to the machine, and the
 * agent never deletes one.
 */
export async function lookAtAccounts(
  { users, groups }: Pick<Machine, "users" | "groups">,
  run: Run,
): Promise<Findings> {
  const found: Findings = { changes: [], problems: [] };
  if (users.length === 0 && groups.length === 0) return found;
  const here = await readAccounts(run);

  for (const { name, gid } of groups) {
    const same = here.groups.find((group) => group.name === name);
    const taken = here.groups.find((group) => group.gid === gid);
    if (same?.gid === gid) continue;
    if (same) {
      found.problems.push(numberDiffers("group", name, same.gid, gid));
    } else if (taken) {
      found.problems.push(numberTaken("group", name, gid, taken.name));
    } else {
      found.changes.push({
        title: `Add the group ${name}`,
        details: [`The number of the group is ${gid}.`],
        make: async () => {
          await must(
            run,
            ["groupadd", "--gid", String(gid), name],
            `Couldn't add the group ${name}.`,
          );
        },
      });
    }
  }

  for (const user of users) {
    const { name, uid } = user;
    const same = here.users.find((one) => one.name === name);
    const taken = here.users.find((one) => one.uid === uid);
    if (same && same.uid !== uid) {
      found.problems.push(numberDiffers("user", name, same.uid, uid));
    } else if (!same && taken) {
      found.problems.push(numberTaken("user", name, uid, taken.name));
    } else if (!same) {
      found.changes.push(addUser(user, run));
    } else {
      const has = here.groups
        .filter(
          ({ gid, members }) => gid === same.gid || members.includes(name),
        )
        .map((group) => group.name);
      const [main = "", ...others] = user.groups;
      const mainNow = here.groups.find(({ gid }) => gid === same.gid)?.name;
      const isRight =
        mainNow === main &&
        others.every((group) => has.includes(group)) &&
        // Somebody else may have put a user of theirs in more groups.
        (same.about !== mark || has.length === user.groups.length);
      if (isRight) continue;
      if (same.about !== mark) {
        found.problems.push(
          `The user ${name} was here before SnakeDen and is in other groups. Run "usermod --gid ${main}${others.length > 0 ? ` --append --groups ${others.join(",")}` : ""} ${name}" on the machine if that is right.`,
        );
        continue;
      }
      found.changes.push({
        title: `Change the groups of the user ${name}`,
        details: [groupsText(user.groups)],
        make: async () => {
          await must(
            run,
            [
              ...["usermod", "--gid", main],
              ...["--groups", others.join(","), name],
            ],
            `Couldn't change the groups of ${name}.`,
          );
        },
      });
    }
  }
  return found;
}

function addUser(
  { name, uid, groups: [main = "", ...others] }: Machine["users"][number],
  run: Run,
): Planned {
  return {
    title: `Add the user ${name}`,
    details: [
      `The number of the user is ${uid}.`,
      groupsText([main, ...others]),
    ],
    make: async () => {
      await must(
        run,
        [
          ...["useradd", "--uid", String(uid), "--gid", main],
          ...(others.length > 0 ? ["--groups", others.join(",")] : []),
          ...["--comment", mark, "--no-create-home", "--home-dir", "/"],
          // Not in the list of the last sign-ins either, which gets huge with a large number.
          ...["--no-log-init", "--shell", "/usr/sbin/nologin", name],
        ],
        `Couldn't add the user ${name}.`,
      );
    },
  };
}

const groupsText = ([main, ...others]: string[]) =>
  others.length > 0
    ? `Its files belong to the group ${main}. Also in ${others.join(", ")}.`
    : `Its files belong to the group ${main}.`;

const numberDiffers = (
  kind: "user" | "group",
  name: string,
  now: number,
  wanted: number,
) =>
  `The ${kind} ${name} has the number ${now} on this machine and ${wanted} in machine.toml. Write ${now} there, or use another name.`;

const numberTaken = (
  kind: "user" | "group",
  name: string,
  number: number,
  owner: string,
) =>
  `The ${kind} ${name} can't have the number ${number}, because it belongs to the ${kind} ${owner} on this machine. Use another number.`;
