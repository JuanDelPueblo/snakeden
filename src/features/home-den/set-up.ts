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
import type { MachineCare } from "../../core/machine-care.ts";
import type { App, Machine } from "../../core/types.ts";
import {
  homeApp,
  homeFiles,
  homeSecret,
  imageIn,
  siteBelow,
  withImage,
} from "./files.ts";
import type { MainSide } from "./main-side.ts";

const minute = 60_000;
export const defaultTiming = {
  /** How long the machine may take to see in Git what GitHub has just accepted. */
  arrivalMs: 2 * minute,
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
    throw new Problem("There is a home den already. Remove it first.", 409);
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
  const other = siteBelow(options.url, options.homeUrl, [
    ...apps.flatMap(({ links }) => links.map(({ url }) => url)),
    ...bookmarks.map(({ url }) => url),
  ]);
  if (other) {
    throw new Problem(
      `Both dens share a login that every name below ${options.url.hostname} gets, also ${other}. Give the main den a name of its own first.`,
      409,
    );
  }
  const github = den.state.updatesDriver();
  if (!github || !repo) throw new Problem("This needs GitHub.", 409);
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
    .find((one) => one.canResume?.(`${machineId}/`));
  if (!driver) throw new Problem("This machine runs no apps yet.", 409);
  return driver;
}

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

  progress.step("Saving its files in Git");
  await github.changeFiles(
    Object.entries(files).map(([path, text]) => ({
      file: inGit(path),
      change: (before: string) =>
        before === ""
          ? text
          : path === "compose.yaml"
            ? withImage(before, image)
            : before,
    })),
    `Add a home den on ${machine.name}`.replace(/\s+/g, " "),
  );

  progress.step(`Encrypting its key for ${machine.name}`);
  const key = newHomeKey();
  const secret = [{ name: homeSecret, value: writeHomeKey(key) }];
  const sealed = await until(timing.arrivalMs, timing.askMs, async () => {
    try {
      return await driver.sealSecrets!(appId, secret);
    } catch (error) {
      // The machine doesn't see the app in Git yet.
      if (error instanceof Problem && error.status === 404) return undefined;
      throw error;
    }
  });
  if (!sealed) {
    throw new Problem(
      `Git has the home den, but ${machine.name} doesn't see it yet. Try again in a few minutes.`,
      504,
    );
  }
  await github.changeFiles(
    [{ file: sealed.file, change: () => sealed.text }],
    `Add the key of the home den on ${machine.name}`.replace(/\s+/g, " "),
  );

  const own = options.care.ownMachine();
  // From here on, the machines know it, and it gets what it needs as soon as it asks.
  main.save({
    ...{ appId, machineId, url: homeUrl, publicKey: key.publicKey },
    tokenHash: tokenHash(tokenOf(key)),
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
  { den, main, repo }: SetUpOptions,
  progress: Progress,
): Promise<void> {
  const { appId, machineId } = main.require();
  progress.step("Telling the machines");
  main.save(undefined);
  const { state } = den;
  const { apps, machines } = state.read();
  const machine = machines.find(({ id }) => id === machineId);
  const app = apps.find(({ id }) => id === appId);
  const isThere = machine?.online !== false;
  if (isThere && app?.installed && app.canRemove) {
    const { driver } = state.find("apps", appId)!;
    const { installed } = app;
    await driver.removeApp?.(appId, { keepData: false, installed }, progress);
  }
  const github = state.updatesDriver();
  if (!github || !repo)
    throw new Problem("Taking it out of Git needs GitHub.", 409);
  progress.step("Taking it out of Git");
  const paths = [...Object.keys(homeFiles(nothing)), "secrets.env"];
  await github.changeFiles(
    paths.map((path) => ({
      file: gitFile(repo, "main", `${appId}/${path}`),
      change: () => undefined,
    })),
    "Remove the home den",
  );
  if (isThere) {
    await driverOf(den, machineId)
      .checkConfig(`agent:${machineId}`)
      .catch(() => {});
  } else if (machine) {
    throw new Problem(
      `No machine listens to the home den anymore, but its app is still on ${machine.name}, which is offline. Remove the app there when the machine is back.`,
      409,
    );
  }
}
const nothing = { image: "", url: "http://home", mainUrl: "" };

/** Gives the home den the version of the main one. */
export async function updateHome(
  { den, repo }: SetUpOptions,
  app: App,
  image: string,
  progress: Progress,
): Promise<void> {
  const github = den.state.updatesDriver();
  if (!github || !repo) throw new Problem("This needs GitHub.", 409);
  const file = gitFile(repo, "main", `${app.id}/compose.yaml`);
  progress.step("Saving the version in Git");
  await github.changeFiles(
    [
      {
        file,
        change(text) {
          const next = withImage(text, image);
          if (imageIn(next) === image) return next;
          throw new Problem(
            `SnakeDen can't change the version in ${app.id}/compose.yaml. Write ${image} there yourself.`,
            409,
          );
        },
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
