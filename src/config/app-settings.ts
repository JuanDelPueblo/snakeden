import { memorySizes, readMemory } from "./memory.ts";
import { openPortRule, type OpenPort, readOpenPort } from "./ports.ts";
import type { Report } from "./problem.ts";
import { isSchedule, scheduleRule } from "./schedule.ts";
import {
  buildIdOf,
  commandIdOf,
  isBuildId,
  isCommandId,
  type Recipe,
  recipeRule,
  refRule,
  repoRule,
  isRecipe,
  type Source,
} from "./source.ts";
import { findRepeated, readToml, type Table } from "./toml.ts";

export type Job = {
  name: string;
  /** The Compose service that does it, or the one in whose running container `command` runs. */
  service: string;
  /** For a shell, as somebody would type it there. */
  command?: string;
  /** Who runs the command in the container, when it isn't who the container runs as. */
  user?: string;
  /** Five fields of cron, in the time zone of the machine. Without one, it runs when somebody asks. */
  schedule?: string;
  /** It runs when this repo has a new version. */
  source?: Source;
  /** Somebody has turned it off, so it only runs when somebody asks. */
  isOff?: true;
};
/** Its name for the machine. */
export const jobIdOf = ({ name, service, command }: Job): string =>
  command === undefined ? service : commandIdOf(name);

/** An image that the machine builds itself, from the code of a project or a folder of the app. */
export type Build = {
  name: string;
  /** Without a version, for example "local/notes". */
  image: string;
  source: Source | Recipe;
  /**
   * Both are paths in the repo or the folder. Without a name, it's the Dockerfile or the Containerfile at
   * the top.
   */
  dockerfile?: string;
  context: string;
  /**
   * When to look for a new version of a project. Without one, that is every few minutes. For a folder, when
   * to build again, besides after each change.
   */
  schedule?: string;
  /** The most that it may use, in MiB. Without it, a part of what the machine has. */
  memory?: number;
  /** It only looks when somebody asks. */
  isByHand?: boolean;
  /** The same for now, and the file still says when it would look. */
  isOff?: true;
  /** The name of the value in secrets.env that opens a private repo. */
  token?: string;
  /** The names of values in secrets.env that the Dockerfile may ask for. */
  secrets: string[];
  /** Those of machine.toml whose sign-in it may use for the images that it begins with. */
  registries: string[];
};

/** Packages move on without a change in the folder. On a Sunday, somebody may be at home to hear of it. */
const weekly = "0 5 * * 0";

/** What app.toml says. */
export type AppSettings = {
  /** Whether a new version waits for a person. */
  updates: "ask" | "auto";
  name?: string;
  /** Ports of its containers that the firewall of the machine lets in. */
  ports: OpenPort[];
  /** Somebody wrote `ports = []`: the firewall stays closed, and only Tailscale gets through. */
  isClosed?: true;
  /** Its containers may reach other devices in Tailscale. */
  tailscale: boolean;
  /** Without these mount points it must not start. */
  needs: string[];
  jobs: Job[];
  builds: Build[];
  /** Whether its data is in the backups of the machine. */
  backup: boolean;
  /** What it does for the other apps of its machine. */
  provides?: Service;
  /** Who owns the folders for data and cache when the agent makes them. Missing for root. */
  owner?: Owner;
  /** Who owns a file from secrets/ on the machine, by the name of the file. */
  secretFiles: Record<string, Owner>;
};

/**
 * "login" stands in front of other apps, as a middleware of Traefik. "dns" is Pi-hole, which answers for
 * the names of the apps at home.
 */
export type Service = { kind: "login"; middleware: string } | { kind: "dns" };

export type Owner = { user: number; group: number };

/** For an app without app.toml, and in place of what can't be read. */
export const defaultSettings = (): AppSettings => ({
  updates: "ask",
  ports: [],
  tailscale: false,
  needs: [],
  jobs: [],
  builds: [],
  backup: true,
  secretFiles: {},
});

const ownerRule = {
  is: (text: string) => /^\d{1,9}:\d{1,9}$/.test(text),
  hint: 'Write the numbers of the user and the group, such as "1000:1000".',
};

function readOwner(text: string): Owner {
  const [user = 0, group = 0] = text.split(":").map(Number);
  return { user, group };
}

const imageRule = {
  is: (image: string) =>
    /^local(\/[a-z0-9]+(-[a-z0-9]+)*){1,2}$/.test(image) && image.length <= 100,
  hint: 'Write "local/" and the name of the app, without a version, such as "local/notes" or "local/notes/worker".',
};
const inRepoRule = {
  is: (path: string) =>
    path === "." ||
    (/^[\w.@+-]+(\/[\w.@+-]+)*$/.test(path) &&
      path.split("/").every((part) => !/^\.{1,2}$/.test(part))),
  hint: 'Write a path inside of the repo or the folder, such as "docker/Dockerfile".',
};
const secretRule = {
  is: (name: string) => /^[A-Za-z_]\w*$/.test(name),
  hint: "Write the name of a value in secrets.env.",
};

const commandRule = {
  is: (command: string) =>
    command.trim() !== "" &&
    command.length <= 8000 &&
    !/[\0\u0085\u2028\u2029]/.test(command),
  hint: "Write what a shell in the container should run, in at most 8,000 characters.",
};
export const userRule = {
  is: (user: string) => /^[\w][\w.-]{0,63}(:[\w][\w.-]{0,63})?$/.test(user),
  hint: 'Write a user of the container, such as "www-data" or "1000:1000".',
};

const pathRule = {
  is: (path: string) => /^(\/[^/\s]+)+$/.test(path) && !path.includes("/.."),
  hint: "Write a full path without a slash at the end, such as /mnt/data.",
};

export function readAppSettings(text: string, report: Report): AppSettings {
  const settings = defaultSettings();
  const file = readToml(text, report);
  if (!file) return settings;

  const updates = file.text("updates", {
    is: (value) => value === "ask" || value === "auto",
    hint: 'Write "ask" or "auto".',
  });
  if (updates) settings.updates = updates as AppSettings["updates"];
  const name = file.text("name");
  if (name) settings.name = name;
  settings.ports = file
    .texts("ports", openPortRule)
    .map((port) => readOpenPort(port)!);
  if (/^ports\s*=\s*\[\s*\]/m.test(text)) settings.isClosed = true;
  settings.tailscale = file.boolean("tailscale") ?? false;
  settings.needs = file.texts("needs", pathRule);
  settings.backup = file.boolean("backup") ?? true;
  const provides = file.text("provides", {
    is: (value) => value === "login" || value === "dns",
    hint: 'Write "login" or "dns".',
  });
  if (provides === "login") {
    const middleware = file.need("middleware", file.text("middleware"));
    if (middleware) settings.provides = { kind: "login", middleware };
  } else if (provides === "dns") settings.provides = { kind: "dns" };
  const owner = file.text("owner", ownerRule);
  if (owner) settings.owner = readOwner(owner);

  for (const table of file.tables("job")) {
    const name = table.need("name", table.text("name"));
    const service = table.need("service", table.text("service"));
    const command = table.text("command", commandRule);
    const user = table.text("user", userRule);
    const schedule = table.text("schedule", scheduleRule);
    const repo = table.text("repo", repoRule);
    const ref = table.text("ref", refRule);
    const isOn = table.boolean("enabled") ?? true;
    table.finish();
    if (repo) table.need("ref", ref);
    if (ref) table.need("repo", repo);
    if (repo && schedule) {
      table.report(
        '"schedule" and "repo" don\'t go together in one job. Keep one, or add a second job.',
      );
    }
    if (user && command === undefined) {
      table.report(
        `"user" is for a job with a "command". Write the user of ${service ?? "the service"} into compose.yaml.`,
      );
    }
    if (service && (isBuildId(service) || isCommandId(service))) {
      table.report(
        `A service can't be called ${service}, because SnakeDen uses such names itself. Rename it.`,
      );
    }
    if (name && service) {
      settings.jobs.push({
        name,
        service,
        ...(command !== undefined && { command }),
        ...(user && { user }),
        ...(schedule && isSchedule(schedule) && { schedule }),
        ...(repo && ref && { source: { repo, ref } }),
        ...(!isOn && { isOff: true }),
      });
    }
  }
  for (const table of file.tables("build")) {
    const name = table.need("name", table.text("name"));
    const image = table.need("image", table.text("image", imageRule));
    const source = readBuildSource(table);
    const dockerfile = table.text("dockerfile", inRepoRule);
    const context = table.text("context", inRepoRule);
    const schedule = table.text("schedule", scheduleRule);
    const watches = table.boolean("watch") ?? true;
    const isOn = table.boolean("enabled") ?? true;
    const token = table.text("token", secretRule);
    const secrets = table.texts("secrets", secretRule);
    const registries = table.texts("registries");
    const memory = table.text("memory", memorySizes);
    table.finish();
    if (!watches && schedule) {
      table.report('With "watch = false", the schedule does nothing.');
    }
    if (!name || !image || !source) continue;
    const isFromFolder = isRecipe(source);
    if (isFromFolder && context) {
      table.report(
        'Remove "context". A build from a folder always uses the whole folder.',
      );
    }
    if (isFromFolder && token) {
      table.report('Remove "token". Only a private "repo" needs one.');
    }
    const usual = isFromFolder && watches ? weekly : undefined;
    const when = schedule && isSchedule(schedule) ? schedule : usual;
    settings.builds.push({
      ...{ name, image, source, context: context ?? ".", secrets, registries },
      ...(dockerfile && { dockerfile }),
      ...(when && { schedule: when }),
      ...(memory && { memory: readMemory(memory) }),
      ...(!watches && { isByHand: true }),
      ...(!isOn && { isOff: true }),
      ...(token && { token }),
    });
  }
  findRepeated(
    settings.builds,
    ({ image }) => buildIdOf(image),
    () => report("Two builds make the same image. Keep one of them."),
  );
  findRepeated(
    [...settings.jobs, ...settings.builds],
    ({ name }) => name,
    (name) =>
      report(`Two jobs have the name "${name}". Give each a name of its own.`),
  );

  findRepeated(
    settings.jobs.filter(({ command }) => command === undefined),
    (job) => job.service,
    (service) =>
      report(
        `Two jobs start the service ${service}. Give each a service of its own.`,
      ),
  );
  const names = new Set<string>();
  findRepeated(
    settings.jobs.filter(({ command, name }) => {
      // Two that are the same have been reported already.
      const isNew = command !== undefined && !names.has(name);
      names.add(name);
      return isNew;
    }),
    jobIdOf,
    () =>
      report(
        "The names of two jobs differ only in signs or capital letters. Change one of them.",
      ),
  );

  const owners = file.table("secret_files");
  for (const file of owners?.names() ?? []) {
    const owner = owners!.text(file, ownerRule);
    if (owner) settings.secretFiles[file] = readOwner(owner);
  }
  file.finish();
  return settings;
}

function readBuildSource(table: Table): Build["source"] | undefined {
  const folder = table.text("folder", recipeRule);
  const repo = table.text("repo", repoRule);
  const ref = table.text("ref", refRule);
  if (table.has("folder")) {
    if (table.has("repo") || table.has("ref")) {
      table.report(
        'Keep either "folder", for a Dockerfile of this app, or "repo" and "ref", for a project.',
      );
      return undefined;
    }
    return folder ? { folder } : undefined;
  }
  if (!table.has("repo") && !table.has("ref")) {
    table.report(
      'Add "folder" for a Dockerfile of this app, or "repo" and "ref" for a project.',
    );
    return undefined;
  }
  table.need("repo", repo);
  table.need("ref", ref);
  return repo && ref ? { repo, ref } : undefined;
}
