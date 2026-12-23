import {
  addressesOf,
  type App,
  foldersOf,
  readApp,
  secretsFile,
} from "./app.ts";
import type { Job, Owner } from "./app-settings.ts";
import { checkReadApp } from "./check-app.ts";
import type { Files } from "./files.ts";
import { type Identity, identify } from "./identity.ts";
import { readMachine } from "./machine.ts";
import type { OpenPort } from "./ports.ts";
import { type Problem, reportTo } from "./problem.ts";
import { readSopsRules, recipientsFor } from "./sops.ts";

/** What a machine needs to know about an app before it deploys it. */
export type Plan = {
  about: Identity & { updates: "ask" | "auto"; jobs: Job[] };
  /** Why it must not be deployed, in sentences for people. */
  problems: string[];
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
  owner?: Owner;
};

/** Reads and checks an app for its own machine. It never throws. */
export function planApp({
  app: name,
  machine,
  files,
  machineToml = "",
  sopsYaml,
}: {
  app: string;
  machine: string;
  /** The text of each file in the folder of the app, by its path there. */
  files: Files;
  /** From the same commit, when the repo has them. */
  machineToml?: string;
  sopsYaml?: string;
}): Plan {
  const { app, problems } = readApp(`${machine}/${name}`, files);
  // Mistakes elsewhere in the file are about the machine, so they don't stop the app.
  const { dockerSocket } = readMachine(
    machineToml,
    reportTo([], `${machine}/machine.toml`),
  );
  problems.push(
    ...checkReadApp(app, {
      mayUseDocker: dockerSocket.includes(name),
      recipients: recipientsIn(sopsYaml, app),
    }),
  );
  const { updates, jobs, needs, ports, secretFiles, owner } = app.settings;
  return {
    about: { ...identify(app), updates, jobs },
    problems: problems
      .filter(({ level }) => level === "error")
      .map((problem) => withPlace(problem, app)),
    needs,
    ports,
    addresses: addressesOf(app),
    secretOwners: secretFiles,
    folders: foldersOf(app),
    ...(owner && { owner }),
  };
}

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
