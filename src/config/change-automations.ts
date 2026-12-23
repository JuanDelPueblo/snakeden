import { parseDocument } from "yaml";
import { type AppSettings, jobIdOf, readAppSettings } from "./app-settings.ts";
import { composeFile, settingsFile } from "./app.ts";
import type { Changed } from "./change-machine.ts";
import { asData, asList, type Data, isData, readYaml } from "./data.ts";
import { addService, changeService, removeService } from "./edit-compose.ts";
import {
  addTable,
  changeTable,
  type Place,
  removeTable,
  type Values,
} from "./edit-toml.ts";
import { hasErrors, type Problem, reportTo } from "./problem.ts";
import { scheduleRule } from "./schedule.ts";
import {
  buildIdOf,
  isBuildId,
  isCommandId,
  refRule,
  repoRule,
  slugOf,
} from "./source.ts";

/** The two files of an app that automations are in. An app without settings has an empty text. */
export type AutomationFiles = { settings: string; compose: string };
export type ChangedFiles =
  AutomationFiles | Extract<Changed, { mistake: string }>;

export type When =
  | { by: "schedule"; schedule: string }
  | { by: "project"; repo: string; ref: string }
  | { by: "hand" };
/**
 * "command" runs in the container of a part of the app, which goes on meanwhile. "image" runs in a new
 * container from another image, with the folders, networks and settings of that part.
 */
export type Work =
  | { kind: "command"; part: string; command: string; user?: string }
  | { kind: "image"; part: string; image: string; command: string };
export type NewAutomation = { name: string; when: When; work: Work };

/** An automation as a form shows it. */
export type AutomationForm = {
  name: string;
  when: When;
  isOff: boolean;
  /** Missing when only the file itself says it. `part` is missing in one with another image. */
  work?:
    | Extract<Work, { kind: "command" }>
    | Omit<Extract<Work, { kind: "image" }>, "part">;
  /** Set for a build, whose other settings are in the file. */
  isBuild?: true;
};
/** What changes. Without `work`, that stays as it is. */
export type AutomationChange = Pick<AutomationForm, "name" | "when" | "work">;

const strange = (file: string) => ({
  mistake: `${file} is written in a way that this form can't change safely. Change the file in the settings of the app.`,
});
const gone = { mistake: "This automation isn't in Git anymore." };

/** The parts of an app that run all the time, so that a command can run in them. */
export function partsOf(compose: string): { name: string; image: string }[] {
  return Object.entries(servicesIn(compose)).flatMap(([name, value]) => {
    const { image, profiles } = asData(value);
    return asList(profiles).length === 0 && typeof image === "string"
      ? [{ name, image }]
      : [];
  });
}

export function addAutomation(
  files: AutomationFiles,
  /** The name of the app, for services that other apps can see. */
  app: string,
  { name, when, work }: NewAutomation,
): ChangedFiles {
  const mistake = mistakeIn(name, when);
  if (mistake) return { mistake };
  if (work.kind === "command") {
    const { part, command, user } = work;
    return withSettings(
      files,
      addTable(files.settings, "job", {
        ...{ name, service: part, command, user },
        ...valuesOf(when),
      }),
    );
  }
  const services = servicesIn(files.compose);
  const slug = `${app}-${slugOf(name)}`;
  let service = slug;
  for (let i = 2; service in services; i++) service = `${slug}-${i}`;
  const borrowed = borrowedFrom(files.compose, work.part);
  if (!borrowed) return { mistake: `The app has no part called ${work.part}.` };
  const compose = addService(files.compose, service, {
    image: work.image,
    profiles: ["job"],
    // An image can begin with a program of its own, which would take the command for its options.
    entrypoint: ["sh", "-c"],
    command: [escapeDollars(work.command)],
    ...borrowed,
  });
  if (compose === undefined) return strange(composeFile);
  return withSettings(
    { ...files, compose },
    addTable(files.settings, "job", { name, service, ...valuesOf(when) }),
  );
}

export function changeAutomation(
  files: AutomationFiles,
  id: string,
  { name, when, work }: AutomationChange,
): ChangedFiles {
  const before = describeAutomation(files, id);
  const place = placeOf(files.settings, id);
  if (!before || !place) return gone;
  const mistake = mistakeIn(name, when);
  if (mistake) return { mistake };
  const values: Values = { name, ...changedWhen(before, when) };
  let { compose } = files;
  if (work && work.kind !== before.work?.kind) return strange(settingsFile);
  if (work?.kind === "command") {
    values.service = work.part;
    values.command = work.command;
    values.user = work.user;
  } else if (work && before.work?.kind === "image") {
    const { service = "" } = place.by;
    const own = asData(servicesIn(compose)[service]);
    const next = changeService(compose, service, [
      { path: ["image"], to: work.image },
      {
        path: shellTextOf(own)!.path,
        // A text that stays must not change its spelling either.
        to:
          work.command === before.work.command
            ? shellTextOf(own)!.text
            : escapeDollars(work.command),
      },
    ]);
    if (next === undefined) return strange(composeFile);
    compose = next;
  }
  return withSettings(
    { ...files, compose },
    changeTable(files.settings, place, values),
  );
}

/** Off, it stays in the file with its schedule, and only runs when somebody asks. */
export function switchAutomation(
  files: AutomationFiles,
  id: string,
  isOn: boolean,
): ChangedFiles {
  const place = placeOf(files.settings, id);
  if (!place) return gone;
  const values = { enabled: isOn ? undefined : false };
  return withSettings(files, changeTable(files.settings, place, values));
}

export function removeAutomation(
  files: AutomationFiles,
  id: string,
  /** For a build: what the app runs from now on, because nothing makes its image any more. */
  instead?: string,
): ChangedFiles {
  const place = placeOf(files.settings, id);
  if (!place) return gone;
  const settings = removeTable(files.settings, place);
  if (isBuildId(id)) {
    const users = usersOf(files.compose, place.by.image!);
    if (users.length > 0 && !instead) {
      return { mistake: "Choose the image that the app uses from now on." };
    }
    let compose: string | undefined = files.compose;
    for (const name of users) {
      const image = { path: ["image"], to: instead! };
      compose = compose && changeService(compose, name, [image]);
    }
    if (compose === undefined) return strange(composeFile);
    return withSettings({ ...files, compose }, settings);
  }
  const { service = "" } = place.by;
  if (isCommandId(id)) return withSettings(files, settings);
  // Nothing else can start it.
  const others = Object.entries(servicesIn(files.compose)).filter(
    ([name]) => name !== service,
  );
  const user = others.find(([, value]) => leansOn(asData(value), service));
  if (user) {
    return {
      mistake: `${user[0]} needs ${service} in ${composeFile}. Remove that in the settings of the app first.`,
    };
  }
  const compose = removeService(files.compose, service);
  if (compose === undefined) return strange(composeFile);
  return withSettings({ ...files, compose }, settings);
}

/** The services that run the image of a build. */
const usersOf = (compose: string, image: string) =>
  Object.entries(servicesIn(compose)).flatMap(([name, value]) =>
    String(asData(value).image).startsWith(`${image}:`) ? [name] : [],
  );

/** Undefined when the files don't have it. */
export function describeAutomation(
  { settings: text, compose }: AutomationFiles,
  id: string,
): AutomationForm | undefined {
  const { jobs, builds } = settingsIn(text).settings;
  const build = builds.find(({ image }) => buildIdOf(image) === id);
  if (build) {
    const { name, schedule, source, isByHand = false, isOff = false } = build;
    const when: When = schedule
      ? { by: "schedule", schedule }
      : isByHand
        ? { by: "hand" }
        : { by: "project", ...source };
    return { name, when, isOff, isBuild: true };
  }
  const job = jobs.find((one) => jobIdOf(one) === id);
  if (!job) return undefined;
  const { name, service, command, user, schedule, source, isOff } = job;
  const own = asData(servicesIn(compose)[service]);
  const shell = shellTextOf(own);
  return {
    name,
    when: schedule
      ? { by: "schedule", schedule }
      : source
        ? { by: "project", ...source }
        : { by: "hand" },
    isOff: isOff ?? false,
    ...(command !== undefined
      ? {
          work: {
            ...{ kind: "command", part: service, command },
            ...(user && { user }),
          },
        }
      : shell && !hasVariable(shell.text) && typeof own.image === "string"
        ? {
            work: {
              ...{ kind: "image", image: own.image },
              command: shell.text.replaceAll("$$", "$"),
            },
          }
        : {}),
  };
}

/**
 * Whether two versions of an app differ only in what runs now and then. Then the parts that run all the
 * time don't have to stop for the new one.
 */
export function differOnlyInAutomations(
  before: AutomationFiles,
  after: AutomationFiles,
): boolean {
  const lasting = ({ settings, compose }: AutomationFiles) => {
    let read: Data;
    try {
      read = Bun.TOML.parse(settings) as Data;
    } catch {
      return undefined;
    }
    const yaml = readYaml(compose);
    if ("mistake" in yaml) return undefined;
    const { job: _, build: __, ...rest } = read;
    const services = Object.entries(asData(yaml.data.services)).filter(
      ([, value]) => !asList(asData(value).profiles).includes("job"),
    );
    const isMine = ([key]: [string, unknown]) => !key.startsWith("x-");
    return {
      rest,
      ...{ ...Object.fromEntries(Object.entries(yaml.data).filter(isMine)) },
      services: Object.fromEntries(services),
      // An empty list closes the firewall, and only the text tells it from none.
      isClosed: settingsIn(settings).settings.isClosed,
    };
  };
  const old = lasting(before);
  return old !== undefined && Bun.deepEquals(old, lasting(after));
}

function mistakeIn(name: string, when: When): string | undefined {
  if (!name.trim() || name.length > 100 || /\p{Cc}/u.test(name)) {
    return "Choose a name with at most 100 characters.";
  }
  if (when.by === "schedule" && !scheduleRule.is(when.schedule)) {
    return scheduleRule.hint;
  }
  if (when.by === "project") {
    if (!repoRule.is(when.repo)) return repoRule.hint;
    if (!refRule.is(when.ref)) return refRule.hint;
  }
  return undefined;
}

const valuesOf = (when: When): Values => ({
  ...{ schedule: undefined, repo: undefined, ref: undefined },
  ...(when.by === "schedule" && { schedule: when.schedule }),
  ...(when.by === "project" && { repo: when.repo, ref: when.ref }),
});

/** What isn't a question for this automation stays as it is. */
function changedWhen(before: AutomationForm, when: When): Values {
  if (Bun.deepEquals(before.when, when)) return {};
  if (!before.isBuild) {
    // Without a time of its own, there is nothing to turn off.
    return {
      ...valuesOf(when),
      ...(when.by === "hand" && { enabled: undefined }),
    };
  }
  return {
    schedule: when.by === "schedule" ? when.schedule : undefined,
    watch: when.by === "hand" ? false : undefined,
    ...(when.by === "project" && { repo: when.repo, ref: when.ref }),
    ...(when.by === "hand" && { enabled: undefined }),
  };
}

function placeOf(settings: string, id: string): Place | undefined {
  const { jobs, builds } = settingsIn(settings).settings;
  const build = builds.find(({ image }) => buildIdOf(image) === id);
  if (build) return { key: "build", by: { image: build.image } };
  const job = jobs.find((one) => jobIdOf(one) === id);
  if (!job) return undefined;
  const { name, service, command } = job;
  return {
    key: "job",
    by: command === undefined ? { service } : { name, command },
  };
}

function settingsIn(text: string): {
  settings: AppSettings;
  problems: Problem[];
} {
  const problems: Problem[] = [];
  const settings = readAppSettings(text, reportTo(problems, settingsFile));
  return { settings, problems };
}

/** Reads the result again, as the machine will. */
function withSettings(
  files: AutomationFiles,
  settings: string | undefined,
): ChangedFiles {
  if (settings === undefined) return strange(settingsFile);
  const { problems } = settingsIn(settings);
  const known = settingsIn(files.settings).problems.map(({ text }) => text);
  const [problem] = problems.filter(({ text }) => !known.includes(text));
  return problem && hasErrors([problem])
    ? { mistake: problem.text }
    : { ...files, settings };
}

const servicesIn = (compose: string): Data => {
  const yaml = readYaml(compose);
  return "mistake" in yaml ? {} : asData(yaml.data.services);
};

/** Compose takes a single dollar sign for the start of a name. */
const escapeDollars = (text: string) => text.replaceAll("$", "$$$$");
/** One that Compose fills in before the shell sees the text. */
const hasVariable = (text: string) => text.replaceAll("$$", "").includes("$");

/** What a shell gets to do in a service, when it's written in one of the usual ways. */
function shellTextOf(
  service: Data,
): { text: string; path: (string | number)[] } | undefined {
  const { entrypoint, command } = service;
  const isShell = (list: unknown[]) =>
    list.length === 2 &&
    /^(\/bin\/)?(ba|a)?sh$/.test(String(list[0])) &&
    list[1] === "-c";
  const words = asList(command);
  if (Array.isArray(entrypoint)) {
    return isShell(entrypoint) &&
      words.length === 1 &&
      typeof words[0] === "string"
      ? { text: words[0], path: ["command", 0] }
      : undefined;
  }
  return entrypoint === undefined &&
    isShell(words.slice(0, 2)) &&
    words.length === 3 &&
    typeof words[2] === "string"
    ? { text: words[2], path: ["command", 2] }
    : undefined;
}

const borrowedKeys = [
  ...["env_file", "volumes", "network_mode", "user", "group_add"],
  ...["extra_hosts", "dns"],
];

/** What another image needs to work with the data of a part and to reach it. */
function borrowedFrom(compose: string, part: string): Data | undefined {
  const service = servicesIn(compose)[part];
  if (!isData(service)) return undefined;
  const { networks } = service;
  // Only the names. Two containers can't have the same address, and with the same alias each would get
  // some of the requests that are for the other.
  const names = Array.isArray(networks)
    ? networks
    : Object.keys(asData(networks));
  // Here, 022 stays as it is written. As a number, it would come out as 22.
  const { environment } = asData(
    parseDocument(compose, {
      ...{ schema: "failsafe", customTags: ["null"], merge: true },
    }).toJS()?.services?.[part],
  );
  return {
    ...(environment !== undefined && { environment }),
    ...Object.fromEntries(
      borrowedKeys.flatMap((key) =>
        service[key] === undefined ? [] : [[key, service[key]]],
      ),
    ),
    ...(names.length > 0 && { networks: names }),
  };
}

function leansOn(service: Data, name: string): boolean {
  const { depends_on, links, volumes_from } = service;
  const waits = Array.isArray(depends_on)
    ? depends_on
    : Object.keys(asData(depends_on));
  return (
    [...waits, ...asList(links), ...asList(volumes_from)].some(
      (one) => String(one).split(":")[0] === name,
    ) ||
    ["network_mode", "pid", "ipc"].some(
      (key) => service[key] === `service:${name}`,
    )
  );
}
