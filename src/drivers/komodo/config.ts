import type { Types } from "komodo_client";
import { contentId } from "../../core/content-id.ts";
import type { ConfigChange, ConfigSource } from "../../core/types.ts";
import { usefulPart } from "./changes.ts";
import { unifiedDiff } from "../../core/unified-diff.ts";
import { helperPrefix } from "./jobs.ts";
import { readableName } from "./labels.ts";

export type ConfigNames = {
  /** From Komodo's server names to names for people. */
  machines: Map<string, string>;
  /** By the id of a Komodo stack or deployment, and by its name, which Komodo uses for deploys. */
  apps: Map<string, { name: string }>;
};

export function translateSync(
  { name, info }: Types.ResourceSync,
  names: ConfigNames,
): ConfigSource {
  const commit = info?.pending_hash || info?.last_sync_hash;
  // The error itself only says that there are other errors when Git or a file can't be read.
  const error =
    info?.remote_errors?.[0]?.contents ||
    info?.pending_error ||
    info?.pending_deploy_error;
  return {
    id: name,
    name: readableName(name),
    commit: commit
      ? {
          id: commit,
          message:
            (info?.pending_hash
              ? info.pending_message
              : info?.last_sync_message) ?? "",
        }
      : undefined,
    changes: info ? changes(info, names) : [],
    problem: error
      ? `The config couldn't be read. ${usefulPart(error)}`
      : undefined,
  };
}

function changes(
  info: Types.ResourceSyncInfo,
  names: ConfigNames,
): ConfigChange[] {
  const found: ConfigChange[] = [];
  for (const { target, data } of info.resource_updates ?? []) {
    const one = change(target.type, target.id, data, names);
    // Komodo would remove whatever isn't in Git, but nobody has to know about the den's own helpers.
    if (!one.id.startsWith(`Stack/${helperPrefix}`)) found.push(one);
  }
  for (const data of info.variable_updates ?? []) {
    found.push(change("Variable", "", data, names));
  }
  for (const data of info.user_group_updates ?? []) {
    found.push(change("UserGroup", "", data, names));
  }

  // An app can also be started again without a change of its own, for example after a new commit.
  const changed = new Set(found.map(({ id }) => id));
  for (const { target } of info.pending_deploys ?? []) {
    if (changed.has(`${target.type}/${target.id}`)) continue;
    const app = names.apps.get(target.id)?.name ?? readableName(target.id);
    found.push({
      id: `restart/${target.type}/${target.id}`,
      kind: "change",
      title: `${app} starts again with its newest config`,
    });
  }
  // The same entry can change to something else between the look and the click.
  return found.map((one) =>
    one.diff ? { ...one, id: `${one.id}/${contentId(one.diff)}` } : one,
  );
}

/** What the config files call a thing, and what people call it. */
const kinds: Record<string, string> = {
  Server: "Machine",
  Swarm: "Group of machines",
  Procedure: "Automation",
  Action: "Automation",
  Repo: "Git source",
  ResourceSync: "Config source",
  Build: "Image build",
  Builder: "Build machine",
  Alerter: "Alert channel",
  Variable: "Variable",
  UserGroup: "User group",
};

function change(
  type: string,
  targetId: string,
  { type: action, data }: Types.DiffData,
  names: ConfigNames,
): ConfigChange {
  const current = "current" in data ? data.current : "";
  const proposed = "proposed" in data ? data.proposed : "";
  const entry = parseEntry(proposed || current);
  const name = entry.name ?? ("name" in data ? data.name : undefined) ?? "";

  // Apps find a variable by its exact name, so it stays as Git has it.
  const shown = type === "Variable" ? name : readableName(name);
  let title = `${kinds[type] ?? type} ${shown}`;
  if (type === "Stack" || type === "Deployment") {
    title = names.apps.get(targetId)?.name ?? readableName(name);
    const server = entry.config?.server ?? entry.config?.server_id;
    if (server) title += ` on ${names.machines.get(server) ?? server}`;
  }
  return {
    id: `${type}/${name}`,
    kind:
      action === "Create" ? "add" : action === "Delete" ? "remove" : "change",
    title,
    // Komodo 2.3 gives the value of a secret in plain text here.
    diff: [current, proposed].some((side) => /^is_secret = true/m.test(side))
      ? undefined
      : unifiedDiff(hideValues(current, proposed), proposed),
  };
}

/** Each line in these can hold a secret, such as `DB_PASSWORD=...`. */
const secretFields = /^(environment|build_args|secret_args|arguments) = """$/;
const secretNames =
  /(password|passwd|passkey|passphrase|secret|token|key|url)(_\w+)?["']?\s*[:=]\s*\S/i;

/**
 * Passwords and keys are typed into Komodo to keep them out of Git. So a line that can hold one
 * loses its value here, unless Git has the same line.
 */
function hideValues(current: string, proposed: string): string {
  const inGit = new Set(proposed.split("\n"));
  let inSecretField = false;
  const lines = current.split("\n").map((line) => {
    // Komodo doesn't escape quotes, but always puts the last ones on a line of their own.
    if (line === '"""') {
      inSecretField = false;
    } else if (!inSecretField && secretFields.test(line)) {
      inSecretField = true;
    } else if (
      (inSecretField ? line !== "" : secretNames.test(line)) &&
      !inGit.has(line)
    ) {
      // Base64 can end in "=", so a name counts only with something else behind it.
      const name = line.match(/^\s*(- )?[\w.-]+\s*[:=]\s*(?=[^\s=])/)?.[0];
      return `${name ?? ""}[hidden]`;
    }
    return line;
  });
  return lines.join("\n");
}

type Entry = {
  name?: string;
  config?: { server?: string; server_id?: string };
};

/** Each side of a difference is a small TOML file with one entry, such as `[[stack]]`. */
function parseEntry(toml: string): Entry {
  try {
    const [entries] = Object.values(Bun.TOML.parse(toml));
    return (Array.isArray(entries) ? entries[0] : entries) ?? {};
  } catch {
    return {};
  }
}
