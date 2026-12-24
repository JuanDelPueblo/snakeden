import { posix } from "node:path";
import {
  type App,
  composeFile,
  findByName,
  isFreeName,
  isJob,
  readApp,
  secretsExample,
  secretsFile,
  secretsFolder,
  settingsFile,
  traefikFile,
} from "./app.ts";
import {
  type Compose,
  denNetwork,
  denNetworkRange,
  isOwnNetwork,
  placeIn,
  type PublishedPort,
  type Service,
  sharedNetwork,
} from "./compose.ts";
import type { Build } from "./app-settings.ts";
import { localImagesIn, whyNotLocal } from "./dockerfile.ts";
import { type Files, filesIn, has, isName, nameRule } from "./files.ts";
import { isImageOf, readImage, whyNotExact } from "./image.ts";
import { isOnlyForMachine, isOpen } from "./openings.ts";
import { overlaps, portText } from "./ports.ts";
import {
  isLocalImage,
  isRecipe,
  isRecipeTag,
  type Recipe,
  recipeFiles,
  unbuiltTag,
} from "./source.ts";
import { type Problem, type Report, reportTo } from "./problem.ts";
import {
  isHarmlessDevice,
  unknownServiceKeys,
  unknownTopKeys,
} from "./rights.ts";
import { type Encrypted, nameOrLine, readEncryptedFile } from "./sops.ts";
import { parseValues } from "../core/values.ts";

export const denNetworkHelp =
  'The lines are in docs/config-repo.md of SnakeDen, under "The network den".';

/** What the machine lets this app do, and how its secrets must be encrypted. */
export type Surroundings = {
  /** Whether machine.toml lists it under `docker_socket`. */
  mayUseDocker?: boolean;
  /** Whether machine.toml lists it under `system_access`, or lets it control Docker. */
  mayUseSystem?: boolean;
  /** The registries with a sign-in. Without them, nobody checks which ones a build names. */
  registries?: string[];
  /** The public keys that its secrets must be encrypted for. Without them, that isn't checked. */
  recipients?: string[];
  /** A secret that nobody has encrypted yet is only a warning. For a repo that is still being filled. */
  secretsCanWait?: boolean;
};

/** Where the agent keeps what belongs to an app. It gives these to every Compose file. */
const folderVariables = ["APP_DATA", "APP_CACHE", "APP_SECRETS"];
const givenVariables = [...folderVariables, "TZ", "MACHINE", "RENDER_GROUP"];

/** Everything that keeps an app from being deployed as it is. `folder` ends with the name of the app. */
export function checkApp(
  folder: string,
  files: Files,
  surroundings: Surroundings = {},
): Problem[] {
  const { app, problems } = readApp(folder, files);
  problems.push(...checkReadApp(app, surroundings));
  return problems;
}

export function checkReadApp(app: App, surroundings: Surroundings): Problem[] {
  const problems: Problem[] = [];
  const reportIn = (file: string) =>
    reportTo(problems, `${app.folder}/${file}`);
  const { compose, files } = app;

  if (!isName(app.id)) {
    reportIn(composeFile)(
      `"${app.id}" can't be the name of an app. ${nameRule}`,
    );
  }
  // Compose would read it without a word.
  if (files.has(".env")) {
    reportIn(".env")(
      `Remove this file. Settings belong in ${composeFile}, and secrets in ${secretsFile}.`,
    );
  }
  checkSecrets(app, surroundings, reportIn);
  if (!compose) return problems;

  const report = reportIn(composeFile);
  checkTop(app, compose, surroundings, report);
  for (const service of compose.services) {
    checkService(app, compose, service, surroundings, report);
  }
  checkNested(compose, report);
  checkVariables(app, compose, report);
  checkOpenPorts(app, compose, reportIn);
  checkWayOut(app, compose, report);
  checkJobs(app, compose, reportIn);
  checkBuilds(app, compose, reportIn, surroundings);
  checkNeeds(app, compose, reportIn(settingsFile));
  checkRouters(app, compose, reportIn(traefikFile));
  checkProvided(app, reportIn(settingsFile));
  return problems;
}

/** A login that isn't there would leave the other apps without an address. */
function checkProvided({ settings, traefik }: App, report: Report) {
  const { provides } = settings;
  if (provides?.kind !== "login") return;
  const { middleware } = provides;
  const found = traefik?.middlewares.find(({ name }) => name === middleware);
  if (!found) {
    report(
      `middleware names ${middleware}, but ${traefikFile} of this app has none with that name. Add it under http.middlewares.`,
    );
  }
}

function checkTop(
  app: App,
  compose: Compose,
  surroundings: Surroundings,
  report: Report,
) {
  const at = (key: string) => ({ line: compose.lineOf(key) });
  if (compose.name !== undefined && compose.name !== app.id) {
    report(
      `The name in this file is "${compose.name}", but the app is called "${app.id}" like its folder. Remove the line.`,
      at("name"),
    );
  }
  if (compose.volumes.length > 0) {
    report(
      `Volumes that Docker manages aren't in snapshots and backups. Remove "volumes:" at the end of the file, and mount folders in \${APP_DATA} instead.`,
      at("volumes"),
    );
  }
  if (compose.keys.includes("include")) {
    report(
      `The checks can't see what "include" brings. Put everything into this file.`,
      at("include"),
    );
  }
  for (const key of unknownTopKeys(compose.keys)) {
    report(
      `The checks don't know "${key}", so nobody can tell what it does. Remove it.`,
      at(key),
    );
  }
  for (const { key, name = key, isExternal, line } of compose.networks) {
    if (isOwnNetwork(name) && !isExternal) {
      report(
        `The network ${name} is there already. Add "external: true" to it.`,
        { line },
      );
    }
    if (!isOwnNetwork(name) && isExternal) {
      report(
        `The network ${name} comes from somewhere else, and a machine only has "${sharedNetwork}". Use that one, or remove "external".`,
        { line },
      );
    }
  }
  for (const { source, line } of compose.files) {
    checkSource(app, { source, isSetting: true }, surroundings, (text, place) =>
      report(text, { line, ...place }),
    );
  }
}

function checkService(
  app: App,
  compose: Compose,
  service: Service,
  surroundings: Surroundings,
  report: Report,
) {
  const at = (key: string) => ({ line: service.lineOf(key) });
  const { name, keys, line } = service;
  if (keys.includes("build")) {
    report(
      `The service ${name} builds its image on the machine. Add a [[build]] for it to ${settingsFile}. Then write its name and version here.`,
      at("build"),
    );
  } else if (keys.includes("extends")) {
    report(
      `The checks can't see what "extends" brings. Write the settings of ${name} here, or share them with a YAML anchor.`,
      at("extends"),
    );
  } else if (service.image === undefined) {
    report(`The service ${name} has no image.`, { line });
  }
  const problem = service.image && whyNotExact(service.image);
  if (problem) report(problem, at("image"));

  for (const key of unknownServiceKeys(keys)) {
    report(
      key === "volumes_from"
        ? `With "volumes_from", ${name} would get folders that nobody sees here. List them under "volumes:".`
        : `The checks don't know "${key}", so nobody can tell what it does. Remove it.`,
      at(key),
    );
  }
  for (const key of service.borrowing) {
    report(
      `"${key}" of ${name} leads to a container that this file doesn't have. Write service: and the name of a service here, or remove it.`,
      at(key),
    );
  }
  for (const { key, what } of surroundings.mayUseSystem ? [] : service.powers) {
    report(
      `The service ${name} ${what}, and could take over the machine with it. ${systemRule(app)}`,
      at(key),
    );
  }

  for (const { what, line } of service.unreadable) {
    report(
      what === "folder"
        ? "This folder can't be read. Write it like /on/the/machine:/in/the/app."
        : 'This port can\'t be read. Write it like "8080:80" or "192.0.2.10:53:53/udp", without variables.',
      { line },
    );
  }
  for (const { type, source, target, isReadOnly, line } of service.mounts) {
    if (type === "volume" || (type === "bind" && !source)) {
      report(
        `The folder ${target} would be in a volume that Docker manages, outside of snapshots and backups. Write a place in \${APP_DATA} in front, such as \${APP_DATA}/${posix.basename(target)}:${target}.`,
        { line },
      );
    } else if (type === "bind") {
      checkSource(
        app,
        { source: source!, isReadOnly },
        surroundings,
        (text, place) => report(text, { line, ...place }),
      );
    }
  }
  if (keys.includes("use_api_socket") && !surroundings.mayUseDocker) {
    report(dockerRule(app), at("use_api_socket"));
  }
  for (const file of service.envFiles) {
    checkSource(
      app,
      { source: file, isSetting: true },
      surroundings,
      (text, place) => report(text, { ...at("env_file"), ...place }),
    );
  }
  if (Object.keys(service.labels).some((key) => key.startsWith("traefik."))) {
    report(
      `Traefik doesn't read labels here. Move the ones of ${name} to ${traefikFile}.`,
      { ...at("labels"), level: "warning" },
    );
  }
  for (const { key } of service.networks) {
    const isKnown =
      key === "default" || compose.networks.some((one) => one.key === key);
    if (!isKnown) {
      report(
        isOwnNetwork(key)
          ? `The file doesn't list the network ${key}. Add "networks:" at the end, with "${key}:" and "external: true" below it.`
          : `The file doesn't list the network ${key}. Add it below "networks:" at the end.`,
        at("networks"),
      );
    }
  }
  checkDenNetwork(compose, service, report);
}

/** Traefik and the den speak without encryption, so nobody else may be there. */
function checkDenNetwork(compose: Compose, service: Service, report: Report) {
  const { image = "" } = service;
  const line = { line: service.lineOf("networks") };
  const inDen = placeIn(denNetwork, compose, service);
  if (isImageOf(image, "snakeden")) {
    if (placeIn(sharedNetwork, compose, service)) {
      report(
        `Somebody who breaks into an app in the network ${sharedNetwork} could read your password on its way from Traefik to SnakeDen. Replace "${sharedNetwork}" with "${denNetwork}" in this file. Traefik has to be in the network ${denNetwork} before that. ${denNetworkHelp}`,
        line,
      );
    }
  } else if (isImageOf(image, "traefik")) {
    if (inDen && inDen.address !== denNetworkRange.traefik) {
      report(
        `SnakeDen believes only ${denNetworkRange.traefik} when it hears who its visitors are. Write "ipv4_address: ${denNetworkRange.traefik}" below "${denNetwork}:" of this service.`,
        line,
      );
    }
  } else if (inDen) {
    report(
      `Only Traefik and SnakeDen may be in the network ${denNetwork}, because passwords pass through it. Use "${sharedNetwork}".`,
      line,
    );
  }
}

/** Whoever can write to the folder above can put a link there, and Docker follows it as root. */
function checkNested({ services }: Compose, report: Report) {
  const mounts = services.flatMap(({ mounts }) => mounts);
  const isOwn = (source: string) => /^\$\{?APP_(DATA|CACHE)\b/.test(source);
  for (const { source: inner = "", line } of mounts) {
    const outer = mounts.find(
      ({ source = "", isReadOnly }) =>
        isOwn(source) &&
        !isReadOnly &&
        source !== inner &&
        isWithin(inner, source),
    );
    if (!outer) continue;
    report(
      `${inner} is inside of ${outer.source}, which the app can write to. Whoever breaks into the app could put a link in its place, and reach other folders of the machine after a restart. Mount two folders next to each other instead.`,
      { line },
    );
  }
}

const dockerRule = ({ id }: Pick<App, "id">) =>
  `Whoever controls Docker controls the machine. If ${id} really needs that, add "${id}" to docker_socket in machine.toml.`;

const systemRule = ({ id }: Pick<App, "id">) =>
  `If ${id} really needs that, add "${id}" to system_access in machine.toml.`;

const sockets = ["/run/docker.sock", "/run/containerd/containerd.sock"];
/** These belong to SnakeDen alone, whatever machine.toml says. */
const ownFolders = ["/var/lib/snakeden", "/run/snakeden"];
/** Whoever reads these finds the keys of the machine and the data and secrets of all apps. */
const systemFolders = [
  ...["/boot", "/dev", "/etc", "/ostree", "/proc", "/root", "/run"],
  ...["/sys", "/sysroot", "/usr", "/var"],
];
/** Many images want to know the time zone. */
const harmlessFiles = ["/etc/localtime", "/etc/timezone"];
/** The agent puts the settings of every app for Traefik here. */
const traefikFolder = "/var/lib/snakeden/traefik";

/** Checks a place on the machine that the app gets to see. */
function checkSource(
  { id, files }: Pick<App, "id" | "files">,
  {
    source,
    isReadOnly = false,
    isSetting = false,
  }: {
    source: string;
    isReadOnly?: boolean;
    /** Compose reads it itself, instead of handing it to the container. */
    isSetting?: boolean;
  },
  {
    mayUseDocker = false,
    mayUseSystem = false,
    secretsCanWait = false,
  }: Surroundings,
  report: Report,
) {
  if (source.split("/").includes("..")) {
    return report(
      `The path ${source} leads out of its folder. Write it without "..".`,
    );
  }
  const variable = /^\$(?:\{(\w+)\}|(\w+))(?=\/|$)/.exec(source);
  const name = variable?.[1] ?? variable?.[2];
  const rest = variable ? source.slice(variable[0].length) : source;
  if (rest.includes("$") || (name && !folderVariables.includes(name))) {
    return report(
      `The path ${source} depends on a variable. Only \${APP_DATA}, \${APP_CACHE} and \${APP_SECRETS} can be in a path, at its start.`,
    );
  }
  if (name === "APP_SECRETS") {
    const file = posix.normalize(rest).replace(/^\/|\/$/g, "");
    if (!has(files, posix.join(secretsFolder, file))) {
      report(
        `The app reads the secret ${file || "files"}, but there is no ${posix.join(secretsFolder, file)} in its folder. Add it, encrypted.`,
        { level: secretsCanWait ? "warning" : "error" },
      );
    } else if (!isReadOnly && !isSetting) {
      report(`An app may only read its secrets. Add ":ro" to ${source}.`);
    }
    return;
  }
  if (name) {
    if (isSetting) {
      report(
        `The app can change ${source} itself, and root would read it. Put the file into Git, next to ${composeFile}.`,
      );
    }
    return;
  }
  if (source.startsWith("~")) {
    return report(
      `The path ${source} means the home folder of whoever starts the app. Write the full path.`,
    );
  }
  if (!source.startsWith("/")) {
    const path = posix.normalize(source).replace(/^\.?\/?|\/$/g, "");
    if (path === secretsFile || path.split("/")[0] === secretsFolder) {
      report(
        path === secretsFile
          ? `${source} is encrypted, so the app can't read it. Write the names of its values where the app needs them, such as \${PASSWORD}.`
          : `${source} is encrypted, so the app can't read it. Write \${APP_SECRETS}${path.slice(secretsFolder.length)} instead.`,
      );
    } else if (!has(files, path)) {
      report(
        `The folder of the app has no ${path}. Add it to Git, or write \${APP_DATA}/${path} if the app makes it.`,
      );
    } else if (!isReadOnly && !isSetting) {
      report(
        `The app writes to ${source}, and all of that is lost with the next update. Add ":ro", or use a folder in \${APP_DATA}.`,
      );
    }
    return;
  }
  const path = posix
    .normalize(source)
    .replace(/(.)\/$/, "$1")
    .replace(/^\/var\/run(?=\/|$)/, "/run");
  if (sockets.includes(path)) {
    if (!mayUseDocker) report(dockerRule({ id }));
    return;
  }
  if (path === traefikFolder) {
    if (!isReadOnly) {
      report(`SnakeDen writes ${source}. Add ":ro" to the folder.`);
    }
    return;
  }
  if (ownFolders.some((one) => isWithin(path, one))) {
    return report(
      `The folder ${source} holds what belongs to SnakeDen or other apps. Use \${APP_DATA}, \${APP_CACHE} or \${APP_SECRETS}.`,
    );
  }
  if (mayUseSystem || harmlessFiles.includes(path)) return;
  if (isHarmlessDevice(path)) return;
  if (systemFolders.some((one) => isWithin(one, path) || isWithin(path, one))) {
    report(
      `The folder ${source} belongs to the system, and leads to its keys or to the secrets of other apps. ${systemRule({ id })}`,
    );
  }
}

/** Whether a folder has this path in it, or is the same. */
const isWithin = (path: string, folder: string) =>
  path === folder || path.startsWith(folder === "/" ? "/" : `${folder}/`);

function checkVariables(
  { secrets, files, settings }: App,
  { variables }: Compose,
  report: Report,
) {
  // One that isn't encrypted has a problem of its own already.
  if (files.has(secretsFile) && !secrets) return;
  // A missing file has one too, so its example can speak for it.
  const example = secrets ? undefined : files.get(secretsExample);
  const file = example === undefined ? secretsFile : secretsExample;
  const names = new Set(
    secrets?.names ?? Object.keys(parseValues(example ?? "")),
  );
  const missing = new Set<string>();
  for (const { name, isNeeded, line } of variables) {
    if (givenVariables.includes(name) || names.has(name)) continue;
    if (!isNeeded || missing.has(name)) continue;
    missing.add(name);
    report(
      `Nothing gives the app a value for \${${name}}. Add ${name} to ${file}, or write $$ if the text has a dollar sign in it.`,
      { line },
    );
  }
  const used = new Set([
    ...variables.map(({ name }) => name),
    ...settings.builds.flatMap(({ token = "", secrets }) => [
      token,
      ...secrets,
    ]),
  ]);
  for (const name of names) {
    if (givenVariables.includes(name)) {
      report(
        `SnakeDen gives \${${name}} a value itself, so ${file} can't have it. Choose another name.`,
      );
    }
    if (!isFreeName(name)) {
      report(
        `${file} has ${name}, but Docker uses that name itself. Choose another name.`,
      );
    }
    if (used.has(name)) continue;
    const shown = nameOrLine(files.get(file)!, name);
    report(
      shown === name
        ? `${file} has ${name}, but this file doesn't use it. Remove it there, or write \${${name}} where the app needs it.`
        : `${file} has something in ${shown} that this file doesn't use. Remove it there.`,
      { level: "warning" },
    );
  }
}

type ReportIn = (file: string) => Report;

function checkOpenPorts(
  { settings }: App,
  { services }: Compose,
  reportIn: ReportIn,
) {
  const all = services.flatMap(({ ports }) => ports);
  for (const { address, published, container, line } of all) {
    const report = reportIn(composeFile);
    if (!published) {
      report(
        `Docker would choose another port of the machine each time for ${portText(container)}. Write both, such as "${container.from}:${container.from}".`,
        { line },
      );
    }
    if (isOnlyForMachine(address) || settings.isClosed) continue;
    if (!isOpen(settings.ports, { address, published, container, line })) {
      const isMixedUp =
        published &&
        settings.ports.some((port) =>
          overlaps(port, { ...published, protocol: container.protocol }),
        );
      if (isMixedUp) {
        report(
          `ports in ${settingsFile} has the number that visitors use. Write the one in the container there, ports = ["${portText(container)}"]. The firewall then opens ${portText({ ...published, protocol: container.protocol })} of the machine, and nothing else.`,
          { line },
        );
        continue;
      }
      report(
        `The firewall keeps the port ${portText(container)} closed. Add ports = ["${portText(container)}"] to ${settingsFile}, or ports = [] if only devices in Tailscale may use it. Remove the port here if only Traefik uses it.`,
        { line },
      );
    }
  }
  for (const [i, { published, container, address, line }] of all.entries()) {
    const other = all
      .slice(0, i)
      .find((one) => collide(one, { published, container, address, line }));
    if (!other) continue;
    reportIn(composeFile)(
      `Two services use the port ${portText({ ...published!, protocol: container.protocol })} of the machine. Give one of them another.`,
      { line },
    );
  }
  // An app in the network of the machine has nothing to publish.
  if (services.some(({ networkMode }) => networkMode === "host")) return;
  for (const port of settings.ports) {
    if (all.some(({ container }) => overlaps(container, port))) continue;
    reportIn(settingsFile)(
      `The port ${portText(port)} is open for nothing, because no service publishes it. Remove it, or add it to ${composeFile}.`,
    );
  }
}

/** Containers get to other devices in Tailscale only through a network that belongs to an app with the right. */
function checkWayOut({ settings }: App, compose: Compose, report: Report) {
  for (const service of compose.services) {
    const { name, networkMode, networks, line } = service;
    if (networkMode === "host" && !settings.tailscale) {
      report(
        `${name} uses the network of the machine, so it reaches every other device in Tailscale too. If that is right, add tailscale = true to ${settingsFile}. Otherwise remove network_mode.`,
        { line, level: "warning" },
      );
    }
    if (!settings.tailscale) continue;
    // These belong to nobody, so they get no right.
    const common = [sharedNetwork, denNetwork].flatMap((one) => {
      const place = placeIn(one, compose, service);
      return place ? [{ ...place, network: one }] : [];
    });
    const highest = Math.max(...common.map(({ priority }) => priority));
    const isOwnFirst = networks.some(
      (one) =>
        !common.some(({ key }) => key === one.key) && one.priority > highest,
    );
    if (common.length === 0 || isOwnFirst) continue;
    const all = common.map(({ key }) => `, ${key}: {}`).join("");
    report(
      `${name} would leave through the network ${common[0]!.network}, and from there nothing reaches Tailscale. Write "networks: { default: { gw_priority: 1 }${all} }" for it.`,
      { line },
    );
  }
}

/** Whether both want the same port of the machine. */
export function collide(a: PublishedPort, b: PublishedPort): boolean {
  if (!a.published || !b.published) return false;
  if (a.address && b.address && a.address !== b.address) return false;
  return overlaps(
    { ...a.published, protocol: a.container.protocol },
    { ...b.published, protocol: b.container.protocol },
  );
}

function checkJobs(
  { settings }: App,
  { services }: Compose,
  reportIn: ReportIn,
) {
  for (const { name, service, command } of settings.jobs) {
    const found = services.find((one) => one.name === service);
    if (!found) {
      reportIn(settingsFile)(
        `The job "${name}" needs the service ${service}, which isn't in ${composeFile}.`,
      );
    } else if (command !== undefined) {
      if (!isJob(found)) continue;
      reportIn(settingsFile)(
        `The job "${name}" has a command for ${service}, which only runs for a job itself. Remove "command", or name a service that runs all the time.`,
      );
    } else if (!isJob(found)) {
      reportIn(composeFile)(
        `The job "${name}" starts ${service}. Add profiles: ["job"] to it, so that it doesn't start with the app. If the job should run in it while it runs, give the job a "command".`,
        { line: found.line },
      );
    }
  }
  for (const service of services) {
    if (service.profiles.length === 0) continue;
    const { name, restart = "no", lineOf } = service;
    if (!isJob(service)) {
      reportIn(composeFile)(
        `The service ${name} would never start, because SnakeDen uses no profile except "job". Remove the line.`,
        { line: lineOf("profiles") },
      );
      continue;
    }
    const isStarted = settings.jobs.some(
      (job) => job.service === name && job.command === undefined,
    );
    if (!isStarted) {
      reportIn(composeFile)(
        `Nothing starts the service ${name}. Add a [[job]] for it to ${settingsFile}.`,
        { line: lineOf("profiles") },
      );
    }
    if (restart !== "no") {
      reportIn(composeFile)(
        `A job ends when it is done, but ${name} would start again. Remove "restart".`,
        { line: lineOf("restart") },
      );
    }
  }
}

/** An image from the machine itself needs a build, and nobody but its app may use it. */
function checkBuilds(
  app: App,
  { services }: Compose,
  reportIn: ReportIn,
  { registries: known, secretsCanWait = false }: Surroundings,
) {
  const { id, settings, secrets, files } = app;
  const report = reportIn(settingsFile);
  const names = secrets?.names ?? [];
  for (const build of settings.builds) {
    const { name, image, token, registries, secrets: wanted } = build;
    if (image.split("/")[1] !== id) {
      report(
        `The image of the build "${name}" has to begin with local/${id}, so that no other app gets it.`,
      );
      continue;
    }
    const isUsed = services.some(
      (one) => one.image && readImage(one.image).name === image,
    );
    if (!isUsed) {
      report(
        `No service uses the image ${image} of the build "${name}". Write it into ${composeFile}, with the version to begin with.`,
      );
    }
    if (isRecipe(build.source)) checkRecipe(build.source, build, files, report);
    for (const host of registries) {
      if (!known || known.includes(host)) continue;
      report(
        `The build "${name}" names the registry ${host}, but machine.toml has no [[registry]] for it.`,
      );
    }
    // One that isn't encrypted has a problem of its own already.
    if (files.has(secretsFile) && !secrets) continue;
    for (const one of [...(token ? [token] : []), ...wanted]) {
      if (names.includes(one)) continue;
      report(
        `The build "${name}" needs ${one}, which isn't in ${secretsFile}. Add it there, encrypted.`,
        { level: secretsCanWait ? "warning" : "error" },
      );
    }
  }
  for (const { image, name, lineOf } of services) {
    if (!image || !isLocalImage(image)) continue;
    const { name: own, tag = "" } = readImage(image);
    const at = { line: lineOf("image") };
    const build = settings.builds.find((one) => one.image === own);
    if (!build) {
      reportIn(composeFile)(
        `The image of ${name} is built on the machine, but ${settingsFile} has no [[build]] for ${own}.`,
        at,
      );
    } else if (isRecipe(build.source) && tag && !isRecipeTag(tag)) {
      reportIn(composeFile)(
        `The version "${tag}" of ${own} isn't one that SnakeDen gives an image from a folder. Write ${own}:${unbuiltTag}, and SnakeDen puts the version there as soon as the image is built.`,
        at,
      );
    }
  }
}

function checkRecipe(
  { folder }: Recipe,
  { name, dockerfile }: Build,
  files: Files,
  report: Report,
) {
  const inside = [...filesIn(files, folder).keys()];
  if (inside.length === 0) {
    report(`The build "${name}" needs the folder ${folder}, which isn't here.`);
    return;
  }
  const wanted = dockerfile ? [dockerfile] : recipeFiles;
  const own = wanted.find((one) => inside.includes(one));
  const images = localImagesIn(files.get(`${folder}/${own}`) ?? "");
  if (!own) {
    report(
      `The folder ${folder} of the build "${name}" has no ${wanted.join(" and no ")}.`,
    );
  } else if (images.length > 0) {
    report(`${folder}/${own}: ${whyNotLocal(images)}`);
  }
  const secret = inside.find((path) => path.split("/").at(-1) === secretsFile);
  if (secret) {
    report(
      `${folder}/${secret} would end up in the image of the build "${name}". Move its values to ${secretsFile} of the app, and name them under "secrets".`,
    );
  }
}

/** Docker makes an empty folder where a pool is missing, and the app starts anew in it. */
function checkNeeds({ settings }: App, { services }: Compose, report: Report) {
  const mounts = services.flatMap(({ mounts }) => mounts);
  const missing = new Set(
    mounts.flatMap(({ source = "" }) => {
      const [, pool] = /^(\/mnt\/[^/]+)(\/|$)/.exec(source) ?? [];
      const isNeeded =
        !pool || settings.needs.some((need) => isWithin(source, need));
      return isNeeded ? [] : [pool];
    }),
  );
  for (const pool of missing) {
    report(
      `The app uses files below ${pool}. Add needs = ["${pool}"], so that it doesn't start without them.`,
    );
  }
}

function checkRouters(app: App, compose: Compose, report: Report) {
  const { routers = [], services = [] } = app.traefik ?? {};
  for (const { name, protocol, service, isForAnyHost, line } of routers) {
    if (service?.endsWith("@internal")) continue;
    const isThere = services.some(
      (one) => one.name === service && one.protocol === protocol,
    );
    if (!isThere) {
      report(
        service
          ? `The router ${name} leads to the service ${service}, which isn't in this file under ${protocol}.services. Add it.`
          : `The router ${name} leads nowhere. Add "service:" with the name of a service in this file.`,
        { line },
      );
    }
    if (protocol === "http" && isForAnyHost) {
      report(
        `The rule of the router ${name} has no host, so it would take the requests of other apps. Add Host(\`app.example.com\`).`,
        { line },
      );
    }
  }
  for (const { host, line } of services.flatMap(({ servers }) => servers)) {
    // An address, or a name from outside of the machine.
    if (/[.:]/.test(host)) continue;
    if (findByName(app, host)) continue;
    const service = compose.services.find(
      ({ name, containerName }) => name === host || containerName === host,
    );
    if (!service) {
      report(
        `Traefik can't find "${host}". Write the name of a service in ${composeFile}.`,
        { line },
      );
    } else if (service.networkMode === "host") {
      report(
        `The service ${host} uses the network of the machine, so it has no name there. Write the address of the machine.`,
        { line },
      );
    } else {
      const isListed = compose.networks.some(
        ({ key, name = key }) => name === sharedNetwork,
      );
      report(
        `Traefik can't reach the service ${host}, because it isn't in the network ${sharedNetwork}. Add it to "networks:" of the service${isListed ? "" : ", and at the end of the file"}.`,
        { line },
      );
    }
  }
}

function checkSecrets(
  { files, folder, secrets, settings }: App,
  { recipients, secretsCanWait = false }: Surroundings,
  reportIn: ReportIn,
) {
  const encrypt = (file: string, options = "") =>
    `sops encrypt ${options}--in-place ${folder}/${file}`;
  const checkOne = (file: string, found: Encrypted) => {
    const report = reportIn(file);
    const text = files.get(file)!;
    const listed = (names: string[]) =>
      names.map((name) => nameOrLine(text, name)).join(", ");
    if (found.plain.length > 0) {
      report(
        `The value of ${listed(found.plain)} isn't encrypted. Anyone who can read the repo can read it, so change it where it comes from. Then add it with: sops ${folder}/${file}`,
      );
    }
    if (found.empty.length > 0) {
      report(
        `${listed(found.empty)} has no value. Fill it in with: sops ${folder}/${file}`,
      );
    }
    checkRecipients(found, recipients, `${folder}/${file}`, report);
  };

  if (files.has(secretsFile)) {
    if (secrets) checkOne(secretsFile, secrets);
    else reportIn(secretsFile)(notEncrypted(encrypt(secretsFile)));
  } else if (files.has(secretsExample)) {
    reportIn(secretsFile)(
      `This file is missing. Copy ${secretsExample}, fill it in, and encrypt it with: ${encrypt(secretsFile)}`,
      { level: secretsCanWait ? "warning" : "error" },
    );
  }
  checkExample(files.get(secretsExample), reportIn(secretsExample));

  const names = [...files.keys()].flatMap((path) =>
    path.startsWith(`${secretsFolder}/`)
      ? [path.slice(secretsFolder.length + 1)]
      : [],
  );
  for (const name of names) {
    const path = `${secretsFolder}/${name}`;
    const found = readEncryptedFile(files.get(path)!);
    const options = "--input-type binary --output-type binary ";
    if (!found) reportIn(path)(notEncrypted(encrypt(path, options)));
    else if (found === "structured") {
      reportIn(path)(
        `SOPS has encrypted only the values in this file. Decrypt it, and encrypt it as a whole with: ${encrypt(path, options)}`,
      );
    } else checkOne(path, found);
    if (name.includes("/")) {
      reportIn(path)(`Put the file directly into ${secretsFolder}/.`);
    }
  }
  for (const name of Object.keys(settings.secretFiles)) {
    if (names.includes(name)) continue;
    reportIn(settingsFile)(
      `[secret_files] names "${name}", but there is no ${secretsFolder}/${name}. Add the file, encrypted.`,
      { level: secretsCanWait ? "warning" : "error" },
    );
  }
}

/** The example is readable for everybody who can read the repo. */
export function checkExample(text = "", report: Report) {
  const filled = Object.entries(parseValues(text))
    .filter(([, value]) => value !== "")
    .map(([name]) => nameOrLine(text, name));
  if (filled.length === 0) return;
  report(
    `This file isn't encrypted and only lists names. Remove the value of ${filled.join(", ")}.`,
  );
}

const notEncrypted = (command: string) =>
  `This file isn't encrypted. If it was pushed like this, change the secrets in it where they come from. Then encrypt it with: ${command}`;

/** Reports a file that the machine can't open, or that another one could. */
export function checkRecipients(
  { recipients }: Encrypted,
  wanted: string[] | undefined,
  file: string,
  report: Report,
) {
  if (!wanted) return;
  const isRight =
    recipients.length === wanted.length &&
    wanted.every((one) => recipients.includes(one));
  if (isRight) return;
  report(
    `This file is encrypted for other keys than .sops.yaml names for this machine. On a computer that can open it, run: sops updatekeys ${file}`,
    { cause: "key" },
  );
}
