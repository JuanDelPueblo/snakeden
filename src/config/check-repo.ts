import {
  type App,
  composeFile,
  readApp,
  secretsExample,
  secretsFile,
  settingsFile,
  traefikFile,
} from "./app.ts";
import { backupFolder } from "./backup.ts";
import {
  checkExample,
  checkReadApp,
  checkRecipients,
  collide,
  denNetworkHelp,
} from "./check-app.ts";
import { checkBackupFiles } from "./check-backup.ts";
import {
  denNetwork,
  placeIn,
  sharedNamesOf,
  sharedNetwork,
} from "./compose.ts";
import { type Files, filesIn, foldersIn, isName, nameRule } from "./files.ts";
import { isTraefik } from "./services.ts";
import { type Machine, readMachine, rightsOf, secretsOf } from "./machine.ts";
import { overlaps, portText } from "./ports.ts";
import { type Problem, reportTo } from "./problem.ts";
import {
  isRecipient,
  readEncryptedValues,
  readSopsRules,
  recipientsFor,
  type SopsRules,
} from "./sops.ts";

export const machineFile = "machine.toml";
const sopsFile = ".sops.yaml";

export type MachineFolder = {
  /** The name of the folder, and the id of the machine in the den. */
  id: string;
  machine: Machine;
  apps: App[];
};

/** Reads all machines and apps. The problems are only about files that can't be read. */
export function readRepo(files: Files): {
  machines: MachineFolder[];
  problems: Problem[];
} {
  const problems: Problem[] = [];
  const machines = foldersIn(files)
    .filter((id) => files.has(`${id}/${machineFile}`))
    .map((id) => {
      const inside = filesIn(files, id);
      const apps = foldersIn(inside)
        .filter((app) => inside.has(`${app}/${composeFile}`))
        .map((name) => {
          const read = readApp(`${id}/${name}`, filesIn(inside, name));
          problems.push(...read.problems);
          return read.app;
        });
      const file = `${id}/${machineFile}`;
      const machine = readMachine(
        inside.get(machineFile)!,
        reportTo(problems, file),
      );
      return { id, machine, apps };
    });
  return { machines, problems };
}

/** Checks every machine and app, and what only shows when they are compared with each other. */
export function checkRepo(
  files: Files,
  { secretsCanWait = false }: { secretsCanWait?: boolean } = {},
): Problem[] {
  const { machines, problems } = readRepo(files);
  const reportIn = (file: string) => reportTo(problems, file);
  if (machines.length === 0) {
    reportIn(".")(
      `No machine is here yet. Make a folder with the name of the machine, and a file ${machineFile} in it, which may be empty.`,
    );
  }
  checkFolders(files, reportIn);
  const rules = checkRules(files, machines, secretsCanWait, reportIn);

  for (const { id, machine, apps } of machines) {
    if (!isName(id)) {
      reportIn(`${id}/${machineFile}`)(
        `"${id}" can't be the name of a machine. ${nameRule}`,
      );
    }
    const keys = (file: string) => rules && recipientsFor(rules, file);
    for (const app of apps) {
      problems.push(
        ...checkReadApp(app, {
          ...rightsOf(machine, app.id),
          recipients: keys(`${app.folder}/${secretsFile}`),
          secretsCanWait,
        }),
      );
    }
    for (const [key, names] of [
      ["docker_socket", machine.dockerSocket],
      ["system_access", machine.systemAccess],
    ] as const) {
      for (const name of names) {
        if (apps.some((app) => app.id === name)) continue;
        reportIn(`${id}/${machineFile}`)(
          `${key} names ${name}, but there is no such app yet. Remove it if none is coming.`,
          { level: "warning" },
        );
      }
    }
    checkMachineSecrets(
      files,
      { id, machine, apps },
      keys,
      secretsCanWait,
      reportIn,
    );
    checkBackupFiles(
      files,
      { id, machine, apps },
      keys,
      secretsCanWait,
      reportIn,
    );
    checkPortsTogether(machine, apps, reportIn);
    checkNamesTogether(apps, reportIn);
    checkDenTogether(apps, reportIn);
    checkRoutersTogether(apps, reportIn);
    checkServices({ id, machine, apps }, reportIn);
  }
  return sortProblems(problems);
}

/**
 * What keeps an app from running next to the others of its machine: the same port, name or address. Only
 * what is about this app.
 */
export function checkNextTo(app: App, others: App[], machine: Machine) {
  const problems: Problem[] = [];
  const reportIn = (file: string) => reportTo(problems, file);
  // Each of these reports the later one of two.
  const apps = [...others, app];
  checkPortsTogether(machine, apps, reportIn);
  checkNamesTogether(apps, reportIn);
  checkDenTogether(apps, reportIn);
  checkRoutersTogether(apps, reportIn);
  return problems.filter(({ file }) => file.startsWith(`${app.folder}/`));
}

type ReportIn = (file: string) => ReturnType<typeof reportTo>;

/** Folders that look like an app or a machine, but wouldn't count as one. */
function checkFolders(files: Files, reportIn: ReportIn) {
  for (const top of foldersIn(files)) {
    const inside = filesIn(files, top);
    const isMachine = inside.has(machineFile);
    if (!isMachine) {
      if (
        foldersIn(inside).some((one) => inside.has(`${one}/${composeFile}`))
      ) {
        reportIn(top)(
          `This folder has apps, but no ${machineFile}. Add one to make it a machine. The file may be empty.`,
        );
      }
      continue;
    }
    for (const name of foldersIn(inside)) {
      if (inside.has(`${name}/${composeFile}`) || name === backupFolder)
        continue;
      const other = [...filesIn(inside, name).keys()].find((file) =>
        /^(docker-)?compose\.ya?ml$/.test(file),
      );
      reportIn(`${top}/${name}`)(
        other
          ? `Rename ${other} to ${composeFile}. SnakeDen looks for that name only.`
          : `This folder has no ${composeFile}, so it isn't an app, and SnakeDen ignores it.`,
        // It may be for notes.
        { level: other ? "error" : "warning" },
      );
    }
  }
}

function checkRules(
  files: Files,
  machines: MachineFolder[],
  secretsCanWait: boolean,
  reportIn: ReportIn,
): SopsRules | undefined {
  const text = files.get(sopsFile);
  const report = reportIn(sopsFile);
  if (text === undefined) {
    const hasSecrets = [...files.keys()].some((path) =>
      /\/secrets(\.env|\/)/.test(path),
    );
    if (hasSecrets) {
      report(
        "This file is missing. SOPS needs it to know which key encrypts which secrets.",
      );
    }
    return undefined;
  }
  const read = readSopsRules(text);
  if ("mistake" in read) {
    report(read.mistake, read);
    return undefined;
  }
  const { rules } = read;
  for (const one of new Set(rules.flatMap(({ recipients }) => recipients))) {
    if (isRecipient(one)) continue;
    // Somebody may have pasted the secret half, so it isn't repeated here.
    const at = text.split(/\r?\n/).findIndex((line) => line.includes(one));
    report(
      "The key here isn't a public key of age. One begins with age1 and is 62 characters long.",
      {
        ...(at >= 0 && { line: at + 1 }),
        level: secretsCanWait ? "warning" : "error",
      },
    );
  }
  const keysOf = ({ id }: MachineFolder) =>
    recipientsFor(rules, `${id}/app/${secretsFile}`) ?? [];
  for (const [i, machine] of machines.entries()) {
    const keys = keysOf(machine);
    if (keys.length === 0) {
      report(
        `No rule here is for the secrets of ${machine.id}. Add one with path_regex: ^${machine.id}/ and the public key of that machine.`,
      );
      continue;
    }
    // SOPS accepts other recipients too, but setup needs a native X25519
    // identity. A second recipient can still be used for recovery.
    if (keys.every(isRecipient) && !keys.some((key) => key.length === 62)) {
      report(
        `${machine.id} needs a 62-character age public key for setup. Add the X25519 key from that machine, then update the encrypted files with sops updatekeys.`,
      );
    }
    const same = machines
      .slice(0, i)
      .find((other) => keysOf(other).join() === keys.join());
    if (same) {
      report(
        `${same.id} and ${machine.id} have the same key, so each could read the secrets of the other. Give each machine its own.`,
      );
    }
  }
  return rules;
}

/** What the machine itself needs is in a file next to machine.toml. */
function checkMachineSecrets(
  files: Files,
  { id, machine }: MachineFolder,
  keys: (file: string) => string[] | undefined,
  secretsCanWait: boolean,
  reportIn: ReportIn,
) {
  const file = `${id}/${secretsFile}`;
  const text = files.get(file);
  const example = `${id}/${secretsExample}`;
  checkExample(files.get(example), reportIn(example));
  const wanted = secretsOf(machine);
  const report = reportIn(file);
  if (text === undefined) {
    if (wanted.length === 0) return;
    const list = wanted.map(({ name, about }) => `${name} (${about})`);
    report(
      `This file is missing. ${machineFile} needs these in it: ${list.join(", ")}. Encrypt it with: sops encrypt --in-place ${file}`,
      { level: secretsCanWait ? "warning" : "error" },
    );
    return;
  }
  const secrets = readEncryptedValues(text);
  if (!secrets || secrets.plain.length > 0) {
    report(
      `This file isn't encrypted. Change what is in it, and encrypt it with: sops encrypt --in-place ${file}`,
    );
    return;
  }
  checkRecipients(secrets, keys(file), file, report);
  for (const { name, about } of wanted) {
    if (secrets.names.includes(name) && !secrets.empty.includes(name)) continue;
    report(`${name} is missing, ${about}. Add it with: sops ${file}`);
  }
}

/** What an app does for all others can only come from one of them. */
function checkServices(
  { id, machine, apps }: MachineFolder,
  reportIn: ReportIn,
) {
  const known = new Map<string, App>();
  for (const app of apps) {
    const { provides } = app.settings;
    if (!provides) continue;
    const other = known.get(provides.kind);
    if (other) {
      reportIn(`${app.folder}/${settingsFile}`)(
        `${other.id} provides "${provides.kind}" on this machine already. Only one app can.`,
      );
    }
    known.set(provides.kind, app);
  }
  const { address = "", dns = [] } = machine.network ?? {};
  const own = address.split("/")[0]!;
  const provider = known.get("dns");
  if (provider && (dns.includes(own) || dns.includes("127.0.0.1"))) {
    reportIn(`${id}/${machineFile}`)(
      `This machine would ask its own ${provider.id} for names, and then it could never download or update ${provider.id} itself. Write other addresses into dns, such as those of your router or your provider.`,
    );
  }
}

function checkPortsTogether(machine: Machine, apps: App[], reportIn: ReportIn) {
  const seen: { app: App; port: Parameters<typeof collide>[0] }[] = [];
  for (const app of apps) {
    const own = app.compose?.services.flatMap(({ ports }) => ports) ?? [];
    for (const port of own) {
      const report = reportIn(`${app.folder}/${composeFile}`);
      const other = seen.find((one) => collide(one.port, port));
      const text = portText({
        ...(port.published ?? port.container),
        protocol: port.container.protocol,
      });
      if (other) {
        report(
          `The app ${other.app.id} already uses the port ${text} of the machine. Give one of them another.`,
          { line: port.line },
        );
      }
      const { published, container } = port;
      const isTaken =
        published &&
        machine.ports.some((one) =>
          overlaps(one, { ...published, protocol: container.protocol }),
        );
      if (isTaken) {
        report(
          `${machineFile} lists the port ${text} for the machine itself. Use another, or remove it there.`,
          { line: port.line },
        );
      }
    }
    seen.push(...own.map((port) => ({ app, port })));
  }
}

/** Docker would send a request to any of the services that share a name. */
function checkNamesTogether(apps: App[], reportIn: ReportIn) {
  const shared = new Map<string, { app: App; network: string }>();
  const containers = new Map<string, App>();
  for (const app of apps) {
    const { compose } = app;
    if (!compose) continue;
    for (const service of compose.services) {
      const report = reportIn(`${app.folder}/${composeFile}`);
      const network = placeIn(sharedNetwork, compose, service)
        ? sharedNetwork
        : denNetwork;
      for (const name of sharedNamesOf(compose, service)) {
        const other = shared.get(name);
        if (other && other.app !== app) {
          report(
            `The app ${other.app.id} also has "${name}" in the network ${other.network}, so requests would reach either of them. Rename the service, or take it out of the network if only its own app needs it.`,
            { line: service.line },
          );
        }
        shared.set(name, { app, network });
      }
      const { containerName } = service;
      if (containerName === undefined) continue;
      const other = containers.get(containerName);
      if (other) {
        report(
          `The app ${other.id} also has a container named "${containerName}". Remove container_name.`,
          { line: service.lineOf("container_name") },
        );
      }
      containers.set(containerName, app);
    }
  }
}

/** The Traefik of these apps, when it isn't in the network of the den. Nobody could open a den there. */
export function traefikWithoutDen(apps: App[]): App | undefined {
  const all = apps.filter(isTraefik);
  const isInside = all.some(({ compose }) =>
    compose!.services.some((one) => placeIn(denNetwork, compose!, one)),
  );
  return isInside ? undefined : all[0];
}

function checkDenTogether(apps: App[], reportIn: ReportIn) {
  const traefik = traefikWithoutDen(apps);
  if (!traefik) return;
  for (const { folder, compose } of apps) {
    for (const service of compose?.services ?? []) {
      if (!placeIn(denNetwork, compose!, service)) continue;
      reportIn(`${folder}/${composeFile}`)(
        `Traefik isn't in the network ${denNetwork}, so nobody could open SnakeDen. Add the network to ${traefik.folder}/${composeFile}. ${denNetworkHelp}`,
        { line: service.lineOf("networks") },
      );
    }
  }
}

/** Traefik reads the files of all apps as one, so their names must differ, and may refer to each other. */
function checkRoutersTogether(apps: App[], reportIn: ReportIn) {
  const names = new Map<string, App>();
  const hosts = new Map<string, App>();
  const middlewares = new Set(
    apps.flatMap(
      ({ traefik }) =>
        traefik?.middlewares.map(({ name, protocol }) => protocol + name) ?? [],
    ),
  );
  // The middleware may be in there.
  const isUnreadable = apps.some(
    ({ files, traefik }) => files.has(traefikFile) && !traefik,
  );
  for (const app of apps) {
    const { traefik } = app;
    if (!traefik) continue;
    const report = reportIn(`${app.folder}/${traefikFile}`);
    for (const kind of ["routers", "services", "middlewares"] as const) {
      for (const { name, protocol, line } of traefik[kind]) {
        const id = `${protocol} ${kind} ${name}`;
        const other = names.get(id);
        if (other) {
          report(
            `The app ${other.id} also has "${name}" under ${protocol}.${kind}, and Traefik would drop both. Rename one.`,
            { line },
          );
        }
        names.set(id, app);
      }
    }
    for (const router of traefik.routers) {
      const { name, protocol, line } = router;
      for (const host of new Set(router.hosts)) {
        const other = hosts.get(protocol + host);
        if (other && other !== app) {
          report(
            `The app ${other.id} already has the address ${host}. Give one of them another.`,
            { line },
          );
        }
        hosts.set(protocol + host, app);
      }
      for (const middleware of router.middlewares) {
        if (middleware.endsWith("@internal")) continue;
        const wanted = middleware.replace(/@file$/, "");
        if (middlewares.has(protocol + wanted)) continue;
        report(
          `The router ${name} uses the middleware ${middleware}, which no app on this machine has. Traefik would refuse the address. Add it, or check the spelling.`,
          { line, ...(isUnreadable && { cause: "other-file" }) },
        );
      }
    }
  }
}

function sortProblems(problems: Problem[]): Problem[] {
  const order = (a: string | number, b: string | number) =>
    a < b ? -1 : a > b ? 1 : 0;
  return problems.sort(
    (a, b) => order(a.file, b.file) || order(a.line ?? 0, b.line ?? 0),
  );
}
