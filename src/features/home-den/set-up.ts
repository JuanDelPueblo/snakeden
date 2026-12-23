import { composeFile } from "../../config/app.ts";
import { denNetworkHelp } from "../../config/check-app.ts";
import {
  machineFile,
  readRepo,
  traefikWithoutDen,
} from "../../config/check-repo.ts";
import type { Den } from "../../core/den.ts";
import {
  type AppsDriver,
  gitFile,
  Problem,
  type Progress,
  type UpdatesDriver,
} from "../../core/drivers.ts";
import {
  newHomeKey,
  tokenHash,
  tokenOf,
  writeHomeKey,
} from "../../core/home-key.ts";
import { isImageOf } from "../../config/image.ts";
import { hostBelow } from "../../core/below-den.ts";
import type { MachineCare } from "../../core/machine-care.ts";
import type { App, Machine } from "../../core/types.ts";
import {
  homeApp,
  homeFiles,
  homeSecret,
  imageIn,
  withImage,
  withNetworks,
} from "./files.ts";
import type { MainSide } from "./main-side.ts";

const minute = 60_000;
export const defaultTiming = {
  /** How long a machine may take to say what runs on it, after a restart of the den. */
  arrivalMs: minute,
  /** How long the home den may take to say that it's there. */
  answerMs: 3 * minute,
  askMs: 1000,
};
export type SetUpTiming = typeof defaultTiming;

export type SetUpOptions = {
  den: Den;
  care: MachineCare;
  main: MainSide;
  /** Of the main den. */
  url: URL;
  homeUrl: string;
  /** The config repo, as "owner/name". */
  repo?: string;
  timing: SetUpTiming;
};

/** An image of SnakeDen, wherever it comes from. */
const isOurs = (image: string) =>
  /(^|\/)snakeden[:@]/.test(image) && !image.includes("$");
export const denImageOf = (app: App | undefined): string | undefined =>
  app?.services.find(({ image }) => isOurs(image))?.image;

/** The main den itself, as an app that it shows. */
export function ownApp({ den, care }: Pick<SetUpOptions, "den" | "care">) {
  const machine = care.ownMachine();
  return den.state
    .read()
    .apps.find((app) => app.machineId === machine && denImageOf(app));
}

/** Everything that has to be true before a home den can be added to this machine. */
export function checkMachine(options: SetUpOptions, id: string): Checked {
  const { den, care, main, repo } = options;
  const machine = den.state.read().machines.find((one) => one.id === id);
  if (!machine) throw new Problem("This machine doesn't exist anymore.", 404);
  const { name } = machine;
  const saved = main.get();
  if (saved && saved.machineId !== id) {
    throw new Problem("A home den exists already. Remove it first.", 409);
  }
  if (care.ownMachine() === id) {
    throw new Problem(
      `The main den runs on ${name}. Choose a machine at home.`,
      409,
    );
  }
  if (!machine.online) {
    throw new Problem(`${name} is offline. Turn it on and try again.`, 409);
  }
  const { apps, bookmarks } = den.state.read();
  const other = hostBelow(
    options.url.hostname,
    new URL(options.homeUrl).hostname,
    [...apps.flatMap(({ links }) => links), ...bookmarks].flatMap(
      ({ url }) => URL.parse(url)?.hostname ?? [],
    ),
  );
  if (other) {
    throw new Problem(
      `Both dens share a login that every name below ${options.url.hostname} gets, also ${other}. Give the main den a name of its own first.`,
      409,
    );
  }
  const github = den.state.updatesDriver();
  if (!github || !repo)
    throw new Problem(
      "Set GITHUB_REPO and GITHUB_TOKEN for SnakeDen first.",
      409,
    );
  if (machine.missingKey) {
    throw new Problem(
      `Git doesn't know the key of ${name} yet. Save it on the page of ${name} first.`,
      409,
    );
  }
  const image = denImageOf(ownApp(options));
  if (!image) {
    throw new Problem(
      "The main den has to be an app in your config repo, because the home den gets the same version.",
      409,
    );
  }
  const driver = driverOf(den, id);
  if (!driver.sealSecrets) {
    throw new Problem(`${name} can't encrypt secrets.`, 409);
  }
  return { machine, github, repo, image, driver };
}
type Checked = {
  machine: Machine;
  github: UpdatesDriver;
  repo: string;
  image: string;
  driver: AppsDriver;
};

function driverOf({ state }: Den, machineId: string): AppsDriver {
  const driver = state
    .appsDrivers()
    .find((one) => one.isFor?.(`${machineId}/`));
  if (!driver) throw new Problem("This machine runs no apps yet.", 409);
  return driver;
}

/** Undefined when a home den in its own network can be opened on this machine. */
async function findOldTraefik(github: UpdatesDriver, machineId: string) {
  const { files } = await github.readConfig(
    (path) =>
      path === `${machineId}/${machineFile}` ||
      (path.startsWith(`${machineId}/`) && path.endsWith(`/${composeFile}`)),
  );
  const machine = readRepo(files).machines.find(({ id }) => id === machineId);
  return machine && traefikWithoutDen(machine.apps);
}

const oldTraefik = (machine: string, { folder }: { folder: string }) =>
  new Problem(
    `Nobody could open the home den, because Traefik on ${machine} isn't in the network den. Add that to ${folder}/${composeFile}, update Traefik, and try again. ${denNetworkHelp}`,
    409,
  );

/** Can run again after a failure. It then makes a new key, and keeps the files that are there. */
export async function addHome(
  options: SetUpOptions,
  machineId: string,
  progress: Progress,
): Promise<void> {
  const { main, url, homeUrl, timing } = options;
  const { machine, github, repo, image, driver } = checkMachine(
    options,
    machineId,
  );
  const appId = `${machineId}/${homeApp}`;
  const inGit = (path: string) => gitFile(repo, "main", `${appId}/${path}`);
  const files = homeFiles({ image, url: homeUrl, mainUrl: url.origin });

  const traefik = await findOldTraefik(github, machineId);
  if (traefik) {
    throw oldTraefik(machine.name, traefik);
  }
  progress.step(`Encrypting its key for ${machine.name}`);
  const key = newHomeKey();
  const sealed = await driver.sealSecrets!(appId, [
    { name: homeSecret, value: writeHomeKey(key) },
  ]);
  progress.step("Saving its files in Git");
  let compose = "";
  await github.changeFiles(
    [
      ...Object.entries(files).map(([path, text]) => ({
        file: inGit(path),
        change(before: string) {
          if (before === "") return text;
          if (path === "compose.yaml") {
            compose = withImage(before, image);
            return withNetworks({ compose, settings: "" }).compose;
          }
          return path === "app.toml"
            ? withNetworks({ compose, settings: before }).settings
            : before;
        },
      })),
      { file: sealed.file, change: () => sealed.text },
    ],
    `Add a home den on ${machine.name}`.replace(/\s+/g, " "),
  );

  const { state } = options.den;
  if (!state.read().machines.some(({ id }) => id === machineId)) {
    throw new Problem(`${machine.name} was removed.`, 409);
  }
  const own = options.care.ownMachine();
  // From here on, the machines know it, and it gets what it needs as soon as it asks.
  main.save({
    ...{ appId, machineId, url: homeUrl, publicKey: key.publicKey },
    ...{ tokenHash: tokenHash(tokenOf(key)), login: main.login },
    without: main.get()?.without ?? (own ? [own] : []),
  });

  progress.step("Waiting until the machine sees it");
  await driver.checkConfig(`agent:${machineId}`);
  await driver.changeApp(appId, "update", progress);
  progress.step("Waiting until it answers");
  const isThere = await until(timing.answerMs, timing.askMs, async () =>
    main.isConnected ? true : undefined,
  );
  if (isThere) return;
  throw new Problem(
    `The home den runs, but it can't reach ${url.origin}. Look at its logs.`,
    504,
  );
}

/** Takes the trust away first, so that a home den in wrong hands is out whatever follows. */
export async function removeHome(
  { den, main, repo, timing }: SetUpOptions,
  progress: Progress,
): Promise<void> {
  const { appId, machineId } = main.require();
  progress.step("Telling the machines");
  main.save(undefined);
  const { state } = den;
  const findMachine = () =>
    state.read().machines.find(({ id }) => id === machineId);
  // After a restart of the den, the machine needs a moment until it says what runs there.
  const found = await until(timing.arrivalMs, timing.askMs, async () => {
    if (findMachine()?.online === false) return "offline";
    try {
      return state.find("apps", appId) ?? "gone";
    } catch (error) {
      if (error instanceof Problem) return undefined;
      throw error;
    }
  });
  const machine = findMachine();
  const isThere = found !== undefined && found !== "offline";
  const app = typeof found === "object" ? found.entry : undefined;
  if (isThere && app?.installed && app.canRemove) {
    const { driver } = state.find("apps", appId)!;
    const { installed } = app;
    await driver.removeApp?.(appId, { keepData: false, installed }, progress);
  }
  const github = state.updatesDriver();
  if (!github || !repo)
    throw new Problem(
      "The files of the home den are still in Git. Set GITHUB_REPO and GITHUB_TOKEN for SnakeDen, then remove the home den again.",
      409,
    );
  progress.step("Taking it out of Git");
  await github.removeFolder(appId, "Remove the home den");
  if (isThere) {
    await driverOf(den, machineId)
      .checkConfig(`agent:${machineId}`)
      .catch(() => {});
  } else if (machine) {
    throw new Problem(
      `No machine listens to the home den anymore, but its app is still on ${machine.name}, which doesn't answer. Remove the app there when the machine is back.`,
      409,
    );
  }
}

/** Gives the home den the version of the main one. */
export async function updateHome(
  { den, repo }: SetUpOptions,
  app: App,
  image: string,
  progress: Progress,
): Promise<void> {
  const github = den.state.updatesDriver();
  if (!github || !repo)
    throw new Problem(
      "Set GITHUB_REPO and GITHUB_TOKEN for SnakeDen first.",
      409,
    );
  const file = gitFile(repo, "main", `${app.id}/compose.yaml`);
  progress.step("Saving the version in Git");
  const state = den.state.read();
  const isBehind = state.apps.some(
    ({ machineId, services, updateAvailable, settingsInGit }) =>
      machineId === app.machineId &&
      services.some(({ image }) => isImageOf(image, "traefik")) &&
      (updateAvailable || settingsInGit?.otherChanges !== undefined),
  );
  const traefik = await findOldTraefik(github, app.machineId);
  const machine = state.machines.find(({ id }) => id === app.machineId);
  let compose = "";
  await github.changeFiles(
    [
      {
        file,
        change(text) {
          const same = withImage(text, image);
          ({ compose } = withNetworks({ compose: same, settings: "" }));
          // It can only move after Traefik, and in its old network the machine refuses it.
          if (compose !== same && traefik) {
            throw oldTraefik(machine?.name ?? app.machineId, traefik);
          }
          if (compose !== same && isBehind) {
            throw new Problem(
              `The home den gets a network of its own with this version, and Traefik has to be there first. Update Traefik on ${machine?.name ?? app.machineId}.`,
              409,
            );
          }
          if (imageIn(compose) === image) return compose;
          throw new Problem(
            `SnakeDen can't change the version in ${app.id}/compose.yaml. Write ${image} there yourself.`,
            409,
          );
        },
      },
      {
        file: gitFile(repo, "main", `${app.id}/app.toml`),
        change: (settings) => withNetworks({ compose, settings }).settings,
      },
    ],
    "Give the home den the version of the main den",
  );
  const { driver } = den.state.find("apps", app.id)!;
  await driver.checkConfig(`agent:${app.machineId}`);
  await driver.changeApp(app.id, "update", progress);
}

async function until<T>(
  ms: number,
  askMs: number,
  look: () => Promise<T | undefined>,
): Promise<T | undefined> {
  const end = performance.now() + ms;
  for (;;) {
    const found = await look();
    if (found !== undefined || performance.now() > end) return found;
    await Bun.sleep(askMs);
  }
}
