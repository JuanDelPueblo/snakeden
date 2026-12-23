import type { Den } from "../../core/den.ts";
import { Problem } from "../../core/drivers.ts";
import { type Api, readBody, textField } from "../../core/http.ts";
import { hideInLog } from "../../core/log.ts";
import { MachineSettings, orProblem } from "../../core/machine-settings.ts";
import type { Share } from "../../core/types.ts";
import {
  findShare,
  type NewShare,
  read,
  removeShare,
  saveShare,
  type ShareRef,
} from "../../config/change-machine.ts";
import {
  exportClients,
  type Machine,
  sharePasswordName,
  writersOf,
} from "../../config/machine.ts";
import type { ShareOptions } from "./share-options.ts";

const minute = 60_000;

export function sharesApi({ state, operations }: Den): Api {
  function find(id: string): Share {
    const share = state.read().shares.find((one) => one.id === id);
    if (!share) throw new Problem("This share doesn't exist anymore.", 404);
    return share;
  }

  return {
    /** What the page for a new share, or one that is there, can offer. */
    "/api/shares/options": {
      async GET(request) {
        const { searchParams } = new URL(request.url);
        const id = searchParams.get("share");
        const share = id ? find(id) : undefined;
        const settings = new MachineSettings(
          state,
          share?.machineId ?? searchParams.get("machine") ?? "",
        );
        const [text, names, { folders, isCut }] = await Promise.all([
          settings.read(),
          settings.secretNames(),
          settings.driver.findPlaces(settings.id),
        ]);
        const found = read(text);
        if ("mistake" in found) {
          throw new Problem(
            "machine.toml has a mistake. Correct it in Git first.",
            409,
          );
        }
        const { machine } = found;
        const options: ShareOptions = {
          folders,
          ...(isCut && { isCut }),
          ...(machine.network && {
            address: machine.network.address.split("/")[0],
          }),
          people: machine.users.map(({ name }) => ({
            name,
            hasPassword: names.has(sharePasswordName(name)),
          })),
          ...(share && { share: describe(machine, refOf(share)) }),
        };
        return Response.json(options);
      },
    },

    "/api/shares/save": {
      async POST(request) {
        const body = await readBody(request);
        const before =
          typeof body.id === "string" ? refOf(find(body.id)) : undefined;
        const settings = new MachineSettings(state, textField(body, "machine"));
        const share = readShare(body);
        const passwords = readPasswords(body.passwords).filter(
          ({ name }) => share.kind === "smb" && share.users.includes(name),
        );
        hideInLog(passwords.map(({ password }) => password));
        const { pools, owners } = await settings.driver.findPlaces(settings.id);
        const pool = /^\/mnt\/([^/]+)\/./.exec(share.path)?.[1];
        if (!pools.some(({ name }) => name === pool)) {
          throw new Problem(
            "Choose a folder on one of the pools, such as /mnt/tank/photos.",
            400,
          );
        }
        // What can go wrong with the settings goes wrong here, before anything has happened.
        const edit = (text: string) => saveShare(text, share, before, owners);
        orProblem(edit(await settings.read()));
        if (share.kind === "smb") {
          const known = await settings.secretNames();
          const missing = share.users.find(
            (user) =>
              !known.has(sharePasswordName(user)) &&
              !passwords.some(({ name }) => name === user),
          );
          if (missing) {
            throw new Problem(`${missing} needs a password first.`, 400);
          }
        }
        const title = `${before ? "Change" : "Add"} the share ${nameOf(share)}`;
        return Response.json(
          operations.start(
            {
              ...{ title, action: before ? "change-share" : "add-share" },
              target: {
                ...{ kind: "machine", id: settings.id, name: settings.name },
              },
              timeoutMs: 10 * minute,
            },
            async ({ step }) => {
              const message = `${title} on ${settings.name}`;
              const secrets = passwords.map(({ name, password }) => ({
                ...{ name: sharePasswordName(name), value: password },
              }));
              if (before) {
                await settings.change(edit, message, { step }, secrets);
              } else {
                const nothing = async () => {};
                await settings.add(edit, message, { step }, nothing, secrets);
              }
            },
          ),
        );
      },
    },

    "/api/shares/remove": {
      async POST(request) {
        const share = find(textField(await readBody(request), "id"));
        const settings = new MachineSettings(state, share.machineId);
        const ref = refOf(share);
        orProblem(removeShare(await settings.read(), ref));
        const title = `Remove the share ${share.name ?? share.path}`;
        const { id, name } = settings;
        return Response.json(
          operations.start(
            {
              ...{ title, action: "remove-share", timeoutMs: 10 * minute },
              target: { kind: "machine", id, name },
            },
            ({ step }) =>
              settings.change(
                (text) => removeShare(text, ref),
                `${title} on ${name}`,
                { step },
              ),
          ),
        );
      },
    },
  };
}

const refOf = ({ name, path, clients }: Share): ShareRef =>
  name === undefined ? { path, clients } : { name };

const nameOf = (share: NewShare) =>
  share.kind === "smb" ? share.name : share.path;

function describe(machine: Machine, ref: ShareRef): NewShare {
  const found = findShare(machine, ref);
  if (!found) throw new Problem("This share isn't in Git anymore.", 404);
  if ("users" in found) {
    const { name, path, users } = found;
    return { kind: "smb", name, path, users, writers: writersOf(found) };
  }
  const { path, user, isReadOnly } = found;
  const clients = exportClients(found);
  return { kind: "nfs", path, clients, user, isWritable: !isReadOnly };
}

function readShare(body: Record<string, unknown>): NewShare {
  const path = textField(body, "path").replace(/\/+$/, "");
  if (body.kind === "nfs") {
    const isWritable = body.isWritable === true;
    const clients = namesIn(body.clients);
    if (!clients) {
      throw new Problem("The request isn't valid. Reload the page.", 400);
    }
    if (clients.length === 0) {
      throw new Problem("Add an address that can open the folder.", 400);
    }
    const user = textField(body, "user").trim();
    return { kind: "nfs", path, clients, user, isWritable };
  }
  const [users, writers] = [namesIn(body.users), namesIn(body.writers)];
  if (!users || users.length === 0) {
    throw new Problem("Choose who may open it.", 400);
  }
  if (!writers || writers.some((one) => !users.includes(one))) {
    throw new Problem("The request isn't valid. Reload the page.", 400);
  }
  const name = textField(body, "name").trim();
  return { kind: "smb", name, path, users, writers };
}

function namesIn(value: unknown): string[] | undefined {
  const isList =
    Array.isArray(value) &&
    value.length <= 100 &&
    value.every((one): one is string => typeof one === "string");
  return isList ? [...new Set(value)] : undefined;
}

/** SMB takes no more. */
const longestPassword = 127;

function readPasswords(value: unknown): { name: string; password: string }[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 20) {
    throw new Problem("The request isn't valid. Reload the page.", 400);
  }
  return value.map((one: Record<string, unknown> | null) => {
    const name = textField(one ?? {}, "name");
    const password = textField(one ?? {}, "password");
    if (/\p{Cc}/u.test(password) || password.length > longestPassword) {
      throw new Problem(`Choose a shorter password for ${name}.`, 400);
    }
    return { name, password };
  });
}
