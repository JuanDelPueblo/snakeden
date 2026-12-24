import {
  addressesOf,
  type App,
  foldersOf,
  readApp,
  secretsFile,
} from "./app.ts";
import { type Build, type Job, jobIdOf, type Owner } from "./app-settings.ts";
import { checkReadApp } from "./check-app.ts";
import { checkNextTo } from "./check-repo.ts";
import type { Files } from "./files.ts";
import { type Identity, identify } from "./identity.ts";
import { readMachine, rightsOf } from "./machine.ts";
import type { OpenPort } from "./ports.ts";
import { type Problem, reportTo } from "./problem.ts";
import { readSopsRules, recipientsFor } from "./sops.ts";
import { buildIdOf, isRecipe, type Recipe, type Source } from "./source.ts";

/** What the files say about an app for people and for the den. */
export type About = Identity & {
  /** Whether a new version waits for a person. */
  updates: "ask" | "auto";
  /** What it does now and then, builds among them. */
  jobs: AboutJob[];
};
/** `service` is the name that the machine knows it by, also where no service has that name. */
export type AboutJob = Pick<
  Job,
  "name" | "service" | "schedule" | "source" | "isOff"
> & {
  /** Set for a build. One from a folder also runs when that has changed, unless it has no schedule. */
  builds?: { image: string } & (Source | Recipe);
  /** Set for one that runs a command in the container of a part of the app. */
  runs?: { in: string; command: string; user?: string };
};

/** What an automation waits for. A build from a folder waits for a change there, besides its schedule. */
export function watchedBy(
  job: Pick<AboutJob, "source" | "schedule" | "builds">,
): Source | Recipe | undefined {
  const { source, schedule, builds } = job;
  if (source) return source;
  return builds && schedule && isRecipe(builds)
    ? { folder: builds.folder }
    : undefined;
}

/** What a machine needs to know about an app before it deploys it. */
export type Plan = {
  about: About;
  /** Why it must not be deployed, in sentences for people. */
  problems: string[];
  /** The same with their places, from the top of the repo. */
  mistakes: Problem[];
  /** Mount points without which it must not start. */
  needs: string[];
  /** Ports of its containers that the firewall lets in. */
  ports: OpenPort[];
  /** Where Traefik must reach it when it is healthy. */
  addresses: ReturnType<typeof addressesOf>;
  /** Who owns a file from secrets/. Root, for one that isn't here. */
  secretOwners: Record<string, Owner>;
  /** Folders in its data and cache that have to exist before it starts, and who owns new ones. */
  folders: ReturnType<typeof foldersOf>;
  /** Root, when it's missing. */
  owner?: Owner;
  builds: Build[];
};

/** Reads and checks an app for its own machine. It never throws. */
export function planApp({
  app: name,
  machine,
  files,
  others,
  machineToml = "",
  sopsYaml,
}: {
  app: string;
  machine: string;
  /** The text of each file in the folder of the app, by its path there. */
  files: Files;
  /** The files of the other apps of the machine, by their names. Without them, nobody compares. */
  others?: ReadonlyMap<string, Files>;
  /** From the same commit, when the repo has them. */
  machineToml?: string;
  sopsYaml?: string;
}): Plan {
  const { app, problems } = readApp(`${machine}/${name}`, files);
  // Mistakes elsewhere in the file are about the machine, so they don't stop the app.
  const settings = readMachine(
    machineToml,
    reportTo([], `${machine}/machine.toml`),
  );
  problems.push(
    ...checkReadApp(app, {
      ...rightsOf(settings, name),
      recipients: recipientsIn(sopsYaml, app),
    }),
  );
  if (others) {
    const neighbours = [...others].map(
      ([other, files]) => readApp(`${machine}/${other}`, files).app,
    );
    problems.push(...checkNextTo(app, neighbours, settings));
  }
  const mistakes = problems.filter(({ level }) => level === "error");
  const { updates, jobs, needs, ports, secretFiles, owner, builds } =
    app.settings;
  return {
    about: {
      ...{ ...identify(app), updates },
      jobs: [...jobs.map(aboutJob), ...builds.map(jobOf)],
    },
    problems: mistakes.map((problem) => withPlace(problem, app)),
    mistakes,
    needs,
    ports,
    addresses: addressesOf(app),
    secretOwners: secretFiles,
    folders: foldersOf(app),
    ...(owner && { owner }),
    builds,
  };
}

function aboutJob(job: Job): AboutJob {
  const { command, user, service, ...rest } = job;
  return {
    ...{ ...rest, service: jobIdOf(job) },
    ...(command !== undefined && {
      runs: { in: service, command, ...(user && { user }) },
    }),
  };
}

const jobOf = (build: Build): AboutJob => ({
  ...{ name: build.name, service: buildIdOf(build.image) },
  ...whenOf(build),
  builds: { image: build.image, ...build.source },
});

const whenOf = ({ schedule, source, isByHand, isOff }: Build) => ({
  ...(schedule && { schedule }),
  ...(!schedule && !isByHand && !isRecipe(source) && { source }),
  ...(isOff && { isOff }),
});

function recipientsIn(sopsYaml: string | undefined, { folder }: App) {
  const read = sopsYaml === undefined ? undefined : readSopsRules(sopsYaml);
  return read && "rules" in read
    ? recipientsFor(read.rules, `${folder}/${secretsFile}`)
    : undefined;
}

function withPlace({ file, line, text }: Problem, { folder }: App): string {
  const name = file.slice(folder.length + 1);
  return `${name}${line === undefined ? "" : `, line ${line}`}: ${text}`;
}
