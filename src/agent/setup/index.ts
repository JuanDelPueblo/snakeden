import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Access } from "../access.ts";
import { type AgeKey, readAgeKey, saveAgeKey } from "../age-key.ts";
import { envFile, layoutOf } from "../apps/layout.ts";
import { timeZoneOf } from "../apps/machine.ts";
import type { Client } from "../command/client.ts";
import { pinImage } from "../docker/pin.ts";
import type { JoinOptions } from "../join.ts";
import type { ConfigAccess } from "../protocol.ts";
import type { Run } from "../run.ts";
import type { State, Store } from "../store.ts";
import { AgentProblem } from "../system.ts";
import { asData, readYaml } from "../../config/data.ts";
import { type Files, foldersIn } from "../../config/files.ts";
import { registrySecretOf } from "../../config/machine.ts";
import { Answers, invitationIn } from "./answers.ts";
import { appStep, installApp, readApp, restartApp } from "./apps.ts";
import { lastLogOf } from "../docker/by-hand.ts";
import { certificateStep, type IsTrusted } from "./certificate.ts";
import { checkDisk, checkDocker, checkInternet, checkPorts } from "./checks.ts";
import { Cloudflare } from "./cloudflare.ts";
import { denImage } from "./build.ts";
import { encryptValues } from "./encrypt.ts";
import {
  denApp,
  denOn,
  imagesHost,
  keepsData,
  missingIn,
  newFiles,
  proxyApp,
  type Wanted,
} from "./files.ts";
import {
  addressOf,
  hasEnded,
  type Hosts,
  problemWithWriteToken,
  type Repo,
} from "./github.ts";
import { hasNote, isDenMissing, ownDenStep, readState } from "./own-den.ts";
import {
  askCloudflareToken,
  askFirstMachine,
  type Asking,
  askKnownMachine,
  isPointed,
  requirePoint,
  writeTokenText,
} from "./questions.ts";
import { changeRepo, readRepo } from "./repo.ts";
import {
  type AppSecrets,
  hasSecrets,
  machineItself,
  RepoSecrets,
  saveSecretsStep,
} from "./secrets.ts";
import { apply, plan, type Say, type Step } from "./steps.ts";
import { renewTokens } from "./renew.ts";
import {
  askTarget,
  backupTargets,
  recoveryProblem,
  restoreStep,
} from "./restore.ts";
import { readTailscale, signInToTailscale } from "./tailscale.ts";
import type { Ask } from "./terminal.ts";

export type SetupOptions = {
  run: Run;
  /** The folder of the agent. */
  root: string;
  /** For what may only exist in memory. Only setup uses it, because the service empties its own. */
  temporary: string;
  store: Store;
  access: Access;
  client: Client;
  service: JoinOptions["service"] & { isRunning(): Promise<boolean> };
  /** Joins a den that runs somewhere else. */
  join(address: string, key: string): Promise<void>;
  say: Say;
  /** Missing when there is no terminal. */
  ask?: Ask;
  environment: Record<string, string | undefined>;
  /** The text of the file with answers. */
  file?: string;
  /** Whether to begin without another question. */
  yes: boolean;
  /** Whether this machine ran SnakeDen before. */
  again: boolean;
  forTests?: {
    hosts?: Hosts;
    cloudflareApi?: string;
    image?: string;
    /** The user of the den's image. */
    denUser?: number;
    /** What is wrong with the machine. */
    check?: () => Promise<string[]>;
    isTrusted?: IsTrusted;
  };
};

/** Makes this the first machine with a den, or brings it back after an installation. Returns the exit code. */
export async function setUp(options: SetupOptions): Promise<number> {
  const { run, root, say, service } = options;
  // A kill in the wrong moment leaves a secret there, which only root can read.
  rmSync(options.temporary, { recursive: true, force: true });
  const answersFile = join(root, "setup.env");
  const answers = new Answers({
    ...{ environment: options.environment, file: options.file, say },
    ...{ ask: options.ask, path: answersFile },
  });
  const state = readState(options.store);
  // Whoever deletes the answers in the middle wants to answer anew.
  const isOver = state && !isDenMissing(root, denApp, state);
  if (isOver && !answers.hasKept) {
    if (await renewTokens(options, state)) return 0;
    if (await service.isConnected()) {
      say("This machine is set up and connected already.");
      return 0;
    }
    return await repair(options, state);
  }
  if (!state) recall(options, answers);

  say(
    answers.hasKept
      ? "Setup goes on where it stopped. Your answers from before are still here."
      : `Setting up SnakeDen takes about half an hour, and most of that is creating tokens.
You can stop at any time with Ctrl+C and run "snakeden setup" again: your answers
are kept in a file that only root can read, and deleted at the end.`,
  );
  say("\nChecking this machine");
  const { forTests = {} } = options;
  const check = forTests.check ?? (() => problemsOf(run, root));
  const problems = await check();
  if (problems.length > 0) throw new AgentProblem(problems.join("\n"));
  const tailscale = await signInToTailscale(run, say);
  say("Everything is fine.");

  const asking: Asking = {
    ...{ run, say, ask: options.ask, answers },
    ...{ address: tailscale.address, ageKey: readAgeKey(root) },
    ...{ hosts: forTests.hosts, cloudflareApi: forTests.cloudflareApi },
  };
  if (options.again) answers.keep("SNAKEDEN_BEFORE", "yes");
  const isKnown =
    (await answers.need("SNAKEDEN_BEFORE", { suggestion: "no" })) === "yes";
  const work = isKnown
    ? await bringBack(options, asking)
    : await firstMachine(options, asking);

  const sentences = await plan(work.steps);
  if (sentences.length > 0) {
    say(`\nSetup will do this:\n${listOf(sentences)}`);
    if (options.ask && !options.yes) {
      const answer = await options.ask("\nBegin? [yes]:");
      if (!/^(y(es)?)?$/i.test(answer.trim())) {
        say(
          `Nothing has changed. Run "snakeden setup" again when you are ready. To answer everything anew, delete ${answersFile} first.`,
        );
        return 1;
      }
    }
    say("");
    await apply(work.steps, say);
  }
  const made = answers.recall("MADE_PASSWORD");
  const code = await work.finish(made);
  const { keyExpiry } = (await readTailscale(run)) ?? {};
  if (keyExpiry) {
    say(`
Tailscale asks this machine to sign in again on ${keyExpiry.slice(0, 10)}, and until then it would be away.
Turn that off: open https://login.tailscale.com/admin/machines, find this machine, and choose
"Disable key expiry" in its menu.`);
  }
  answers.forget();
  return code;
}

/** With damaged keys, everything else that setup needs may still be here, so nobody has to answer anything. */
function recall({ root, access }: SetupOptions, answers: Answers): void {
  const repo = access.repo();
  const [, name] = /([^/]+\/[^/]+)\.git$/.exec(repo?.url ?? "") ?? [];
  const isDamaged = existsSync(join(root, "state.json"));
  if (!isDamaged || !name || !repo?.tokenFile || answers.hasKept) return;
  answers.keep("SNAKEDEN_BEFORE", "yes");
  answers.keep("SNAKEDEN_REPO", name);
  answers.keep("SNAKEDEN_READ_TOKEN", readFileSync(repo.tokenFile, "utf8"));
}

type Work = {
  steps: Step[];
  /** Says what to do next. Gets the password when setup has made it. */
  finish: (madePassword?: string) => Promise<number>;
};

/** Why SnakeDen can't run here. */
async function problemsOf(run: Run, root: string): Promise<string[]> {
  return [
    ...checkDisk(root),
    ...(await checkDocker(run)),
    // Traefik itself uses them later.
    ...(existsSync(layoutOf(root).app(proxyApp).state)
      ? []
      : await checkPorts()),
    ...(await checkInternet()),
  ];
}

async function firstMachine(
  options: SetupOptions,
  asking: Asking,
): Promise<Work> {
  const { run, temporary, root } = options;
  const image = options.forTests?.image ?? denImage;
  if (!image) {
    throw new AgentProblem(
      "This program doesn't know which version of SnakeDen belongs to it. Name its image in SNAKEDEN_IMAGE.",
    );
  }
  const all = await askFirstMachine(asking);
  const { repo, readToken, images, machine, name, key, denAddress } = all;
  const { cloudflare, cloudflareToken, password, domain } = all;
  const den = denOn(all.files, machine);
  const app = den?.app ?? denApp;
  const url = `https://${denAddress}`;
  const wanted: Wanted = {
    ...{ machine, publicKey: key.publicKey, repo: repo.name, domain },
    ...{ address: denAddress },
    secrets: {
      ...{ cloudflareToken, writeToken: repo.token, readToken },
      ...(password && { password }),
      ...(images && { images }),
    },
  };
  // An earlier run may have saved others, which were wrong or have ended.
  const values: AppSecrets = {
    [proxyApp]: { CF_DNS_API_TOKEN: cloudflareToken },
    [app]: {
      ...{ GITHUB_TOKEN: repo.token, GITHUB_MACHINES_TOKEN: readToken },
      ...(password && { DEN_PASSWORD: password }),
    },
    ...(images && {
      [machineItself]: { [registrySecretOf(imagesHost)]: images.token },
    }),
  };
  const access: ConfigAccess = {
    repo: { url: addressOf(repo.name), token: readToken },
  };
  const { privateKey } = key;
  const secrets = new RepoSecrets({ run, temporary, machine, privateKey });

  const steps: Step[] = [
    timeZoneStep(run, all.timeZone),
    keyStep(root, key),
    {
      title: `Write the files of this machine into ${repo.name}`,
      async needed() {
        const files = await readRepo(repo);
        const changed = await secrets.differences(files, values);
        return [
          ...missingIn(files, wanted).map(
            (path) => `Add ${path} to ${repo.name}`,
          ),
          ...changed.map((name) => `Change ${name} in ${repo.name}`),
        ];
      },
      async apply() {
        const encrypt = (values: Record<string, string>) =>
          encryptValues(run, temporary, key.publicKey, values);
        const findImage = () => pinImage(run, image);
        const change = async (files: Files) => ({
          ...(await secrets.changed(files, values)),
          ...(await newFiles(files, wanted, { findImage, encrypt })),
        });
        const message = den
          ? `Correct ${machine}`
          : `Add ${machine}, the first machine`;
        await changeRepo(repo, change, message);
      },
    },
    dnsStep(cloudflare, denAddress, asking.address),
    ...ownDen(options, { app, url, machine, name, access, values }),
  ];
  return {
    steps,
    finish: async (made) =>
      tellNext(options, url, layoutOf(root).app(app).secrets, made),
  };
}

/** Everything from the keys of the den to a machine that is connected to it. */
function ownDen(
  options: SetupOptions,
  {
    app,
    url,
    machine,
    name,
    access,
    values,
    beforeDen = [],
    onIntroduce,
  }: {
    app: string;
    url: string;
    machine: string;
    name: string;
    access: ConfigAccess;
    /** What Traefik and the den must have in their secrets. */
    values: AppSecrets;
    /** What has to be over before the den runs for the first time. It may bring its data back. */
    beforeDen?: Step[];
    /** Gets a way to undo the first introduction, in case setup stops before the den is restored. */
    onIntroduce?: (undo: () => void) => void;
  },
): Step[] {
  const { run, root, store, service, client, forTests = {} } = options;
  const { data } = layoutOf(root).app(app);
  const { denUser, isTrusted } = forTests;
  const names = { app, url, machine, name };
  const isCurrent = (app: string) => () => hasSecrets(root, app, values[app]);
  const introduce = ownDenStep({
    ...{ run, root, store, service, denUser, ...names },
    ...(onIntroduce && { onApply: onIntroduce }),
  });
  return [
    introduce,
    accessStep(options, access, { byHand: true }),
    serviceStep(options),
    appStep(client, proxyApp, "Traefik", { isCurrent: isCurrent(proxyApp) }),
    certificateStep(new URL(url).hostname, {
      askAgain: () => restartApp(client, proxyApp),
      readLog: () => lastLogOf(run, proxyApp),
      isTrusted,
    }),
    ...beforeDen,
    // A den from a backup has other keys than the ones from above, and its other machines trust only those.
    introduce,
    serviceStep(options),
    appStep(client, app, "SnakeDen", {
      needsRestart: () => hasNote(data),
      isCurrent: isCurrent(app),
    }),
    {
      title: "Connect this machine to SnakeDen",
      needed: async () =>
        (await service.isConnected())
          ? []
          : ["Connect this machine to SnakeDen"],
      async apply() {
        // It began to ask before the den was there, and waits longer after each time.
        await service.restart();
        const end = performance.now() + 3 * 60_000;
        while (!(await service.isConnected())) {
          if (performance.now() > end) {
            throw new AgentProblem(
              `This machine can't reach ${url} yet. "journalctl -u snakeden-agent" says why. Run setup again in a few minutes.`,
            );
          }
        }
      },
    },
  ];
}

const timeZoneStep = (run: Run, zone: string): Step => ({
  title: `Set the time zone to ${zone}`,
  needed: async () =>
    timeZoneOf() === zone ? [] : [`Set the time zone to ${zone}`],
  async apply() {
    const { code } = await run(["timedatectl", "set-timezone", zone]);
    if (code !== 0) {
      throw new AgentProblem(
        `This machine doesn't know the time zone ${zone}.`,
      );
    }
  },
});

const keyStep = (root: string, key: AgeKey): Step => ({
  title: "Keep the key for secrets on this machine",
  needed: async () =>
    readAgeKey(root)?.publicKey === key.publicKey
      ? []
      : ["Keep the key for secrets on this machine"],
  apply: async () => saveAgeKey(root, key),
});

const dnsStep = (
  cloudflare: Cloudflare,
  name: string,
  address: string,
): Step => ({
  title: `Let ${name} lead to this machine`,
  needed: async () =>
    isPointed(await cloudflare.recordsOf(name), address)
      ? []
      : [`Let ${name} lead to ${address}, this machine in Tailscale`],
  apply: () => cloudflare.point(name, address),
});

function accessStep(
  { access, service }: SetupOptions,
  wanted: ConfigAccess,
  how: { byHand?: boolean } = {},
): Step {
  const { url } = wanted.repo!;
  return {
    title: "Let this machine read the config repo",
    needed: async () =>
      access.fits(wanted) ? [] : ["Let this machine read the config repo"],
    async apply() {
      await service.stop();
      if (access.repo() && access.repo()!.url !== url) access.chooseRepo(url);
      access.update(wanted, how);
    },
  };
}

const serviceStep = ({ service, client }: SetupOptions): Step => ({
  title: "Start SnakeDen's program on this machine",
  needed: async () =>
    (await service.isRunning()) && (await client.state().catch(() => undefined))
      ? []
      : ["Start SnakeDen's program on this machine"],
  async apply() {
    await service.install();
    for (let attempt = 0; attempt < 60; attempt++) {
      if (await client.state().catch(() => undefined)) return;
      await Bun.sleep(500);
    }
  },
});

function tellNext(
  { say, ask }: SetupOptions,
  url: string,
  /** The folder with the secrets of the den on this machine. */
  secrets: string,
  madePassword?: string,
): number {
  say(`
SnakeDen runs. Open it on a device in your Tailscale network:

  ${url}
`);
  if (madePassword && ask) {
    say(`Your password, which isn't shown again:\n\n  ${madePassword}\n`);
  }
  say(
    `If you ever forget the password: it's DEN_PASSWORD in ${join(secrets, envFile)} on this machine.\n`,
  );
  say(`Next steps:
- Open the address on your phone too, and add it to the home screen.
- Add your other machines: "Add machine" in SnakeDen shows the command for each.`);
  return 0;
}

/** Whatever runs for this machine according to Git, with the data that is still on its disk. */
async function bringBack(options: SetupOptions, asking: Asking): Promise<Work> {
  const { run, root, client, say, service, temporary } = options;
  const { answers } = asking;
  const { repo, files, machine, key } = await askKnownMachine(asking);
  const den = denOn(files, machine);
  const apps = foldersIn(filesOf(files, machine)).filter((app) =>
    files.has(`${machine}/${app}/compose.yaml`),
  );
  // As the den writes it. Both sides compare it letter by letter.
  const url = addressOf(repoNameIn(files, repo.name));
  const others = apps.filter((app) => ![proxyApp, den?.app].includes(app));
  const dataOf = (app: string) => layoutOf(root).app(app).data;
  const empty = others.filter(
    (app) => keepsData(files, machine, app) && !existsSync(dataOf(app)),
  );
  // It has the phones that hear of problems, and the keys that the other machines trust.
  const newDen =
    den && !existsSync(join(dataOf(den.app), "snakeden.sqlite"))
      ? [den.app]
      : [];
  const missing = [...newDen, ...empty];
  const targets = backupTargets(files, machine);
  // A config repo without backup targets can describe either a first install or a lost den.
  if (
    newDen.length > 0 &&
    targets.length === 0 &&
    answers.find("SNAKEDEN_RESTORE") !== "no"
  ) {
    throw recoveryProblem(
      "The main den has no local database or backup destination. Restore its data or add a backup destination to machine.toml.",
    );
  }
  const target =
    missing.length > 0 && targets.length > 0
      ? await askTarget(answers, targets, missing)
      : undefined;
  let waiting: string[] = [];
  if (target) waiting = empty;
  else if (empty.length > 0) {
    const answer = await answers.need("SNAKEDEN_START_EMPTY", {
      suggestion: "no",
      before: `This machine has no data for ${empty.join(", ")}. Started now, they begin anew, without what they had before.`,
    });
    if (answer === "no") waiting = empty;
  }
  const failed = new Map<string, string>();
  const starts = others
    .filter((app) => !waiting.includes(app))
    .map((app) => startStep(client, app, failed));
  let undo = () => {};
  const main =
    den && target && newDen.includes(den.app)
      ? {
          app: den.app,
          isBack: () => existsSync(join(dataOf(den.app), "snakeden.sqlite")),
          failed: async () => {
            // So the next run asks again, instead of repeating a target that failed.
            answers.drop("SNAKEDEN_RESTORE");
            answers.drop("SNAKEDEN_START_EMPTY");
            try {
              await service.stop();
            } finally {
              undo();
            }
          },
        }
      : undefined;
  // After the apps that still have their data, because what is installed already stays as it is.
  if (target) {
    starts.push(
      restoreStep(client, target, missing, {
        broken: () => [...failed.keys()],
        ...(main && { main }),
      }),
    );
  }

  // A new installation has none, and the times of backups and automations are in it.
  const timeZone = await answers.need("SNAKEDEN_TIME_ZONE", {
    suggestion: timeZoneOf(),
  });
  const steps: Step[] = [timeZoneStep(run, timeZone), keyStep(root, key)];
  if (den) {
    const { privateKey } = key;
    const secrets = new RepoSecrets({ run, temporary, machine, privateKey });
    const name = new URL(den.address).hostname;
    const found = await replaceEnded(asking, {
      ...{ repo, files, secrets, app: den.app, name },
    });
    const { cloudflare, values } = found;
    if (Object.keys(values).length > 0) {
      steps.push(saveSecretsStep(found.writeRepo, secrets, values));
    }
    if (cloudflare) {
      // A machine that signs in to Tailscale again gets another address there.
      await requirePoint(asking, name, cloudflare, repo.name);
      steps.push(dnsStep(cloudflare, name, asking.address));
    } else {
      say(
        `Setup can't change the DNS record of ${name}. Make sure that it leads to ${asking.address}.`,
      );
    }
    steps.push(
      ...ownDen(options, {
        ...{ app: den.app, url: den.address, machine, name: machine, values },
        access: { repo: { url, token: found.readToken } },
        beforeDen: target ? starts : [],
        ...(main && {
          onIntroduce: (takeBack: () => void) => {
            undo = takeBack;
          },
        }),
      }),
      ...(target ? [] : starts),
    );
  } else {
    steps.push(
      accessStep(options, { repo: { url, token: repo.token } }),
      joinStep(options, asking, machine),
      serviceStep(options),
      ...starts,
    );
    if (readState(options.store)?.machineId !== machine) {
      await askCommand(asking, machine);
    }
  }
  return {
    steps,
    async finish() {
      const reports = await Promise.all(
        waiting.map((app) => readApp(client, app)),
      );
      waiting = waiting.filter((_, i) => !reports[i]?.deployed);
      say(
        den
          ? `\nThis machine is back. SnakeDen is at ${den.address}`
          : "\nThis machine is back.",
      );
      if (waiting.length > 0) {
        say(
          `\nThese apps wait for their data: ${waiting.join(", ")}. Copy it to /var/lib/snakeden/apps/<app>, and start each with: snakeden update <app>`,
        );
      }
      if (failed.size === 0) return 0;
      say(
        `\nThese apps don't run:\n${listOf([...failed].map(([app, why]) => `${app}: ${why}`))}`,
      );
      return 1;
    },
  };
}

/** Starts an app. One that doesn't work must not keep the others away. */
const startStep = (
  client: Client,
  app: string,
  failed: Map<string, string>,
): Step => ({
  title: `Start ${app}`,
  needed: async () =>
    failed.has(app) || (await readApp(client, app))?.deployed
      ? []
      : [`Start ${app}`],
  async apply(say) {
    try {
      await installApp(client, app, say);
    } catch (error) {
      if (!(error instanceof AgentProblem)) throw error;
      failed.set(app, error.message);
      say(error.message);
    }
  },
});

/** Looks which of the den's tokens don't work anymore, and asks for others. */
async function replaceEnded(
  asking: Asking,
  {
    repo,
    files,
    secrets,
    app,
    name,
  }: {
    /** With the token that the person has given, which can only read. */
    repo: Repo;
    files: Files;
    secrets: RepoSecrets;
    /** The app that is the den, and where it opens. */
    app: string;
    name: string;
  },
): Promise<{
  /** Undefined when the repo has no token for Cloudflare. */
  cloudflare?: Cloudflare;
  readToken: string;
  writeRepo: Repo;
  values: AppSecrets;
}> {
  const { hosts, cloudflareApi, answers } = asking;
  const own = await secrets.read(files, app);
  const values: AppSecrets = {};
  const change = (app: string, name: string, value: string) => {
    values[app] = { ...values[app], [name]: value };
    return value;
  };

  let readToken = own.GITHUB_MACHINES_TOKEN ?? repo.token;
  if (await hasEnded({ token: readToken, hosts })) {
    readToken = change(app, "GITHUB_MACHINES_TOKEN", repo.token);
  }

  let { CF_DNS_API_TOKEN: cloudflareToken } = await secrets.read(
    files,
    proxyApp,
  );
  if (cloudflareToken) {
    const domain = name.replace(/^[^.]+\./, "");
    const problem = await new Cloudflare(
      cloudflareToken,
      cloudflareApi,
    ).problemWith(domain);
    if (problem) {
      asking.say(`The token in ${repo.name} doesn't work anymore. ${problem}`);
      const token = await askCloudflareToken(asking, domain);
      cloudflareToken = change(proxyApp, "CF_DNS_API_TOKEN", token);
    }
  }

  let writeToken = own.GITHUB_TOKEN;
  if (writeToken && (await hasEnded({ token: writeToken, hosts }))) {
    asking.say("GitHub doesn't accept the token that can write anymore.");
    const token = await answers.need("SNAKEDEN_REPO_TOKEN", {
      before: writeTokenText(repo.name),
      check: (token) => problemWithWriteToken({ ...repo, token }),
    });
    writeToken = change(app, "GITHUB_TOKEN", token);
  }
  return {
    ...(cloudflareToken && {
      cloudflare: new Cloudflare(cloudflareToken, cloudflareApi),
    }),
    ...{ readToken, values },
    writeRepo: { ...repo, token: writeToken ?? repo.token },
  };
}

const askCommand = ({ answers }: Asking, machine: string) =>
  answers.need("SNAKEDEN_COMMAND", {
    before: `The SnakeDen of this machine runs somewhere else, and has to accept it again. Open it there, go to
"Machines", then "${machine}", and choose "Set up again". Copy the command that it shows, and paste it here.`,
  });

function joinStep(
  { store, join }: SetupOptions,
  asking: Asking,
  machine: string,
): Step {
  const { answers } = asking;
  const isIn = () => readState(store)?.machineId === machine;
  return {
    title: "Join the den again",
    needed: async () => (isIn() ? [] : ["Join the den again"]),
    async apply() {
      const { address, key } = invitationIn(await askCommand(asking, machine))!;
      try {
        await join(address, key);
      } catch (error) {
        // It works only once and not for long, so the next run asks for another.
        answers.drop("SNAKEDEN_COMMAND");
        throw error;
      }
      if (isIn()) return;
      answers.drop("SNAKEDEN_COMMAND");
      throw new AgentProblem(
        `This command was for the machine ${store.read()?.machineId}, but the key belongs to ${machine}. Run setup again with the command for ${machine}.`,
      );
    },
  };
}

/** Everything was done once, but the machine has no connection. */
async function repair(
  options: SetupOptions,
  { given, machineId }: State,
): Promise<number> {
  const { say, service, client, root } = options;
  say(`This machine is set up as ${machineId}, but it isn't connected.`);
  const isUp = async (app: string) =>
    (await readApp(client, app))?.state === "running";
  const steps: Step[] = [serviceStep(options)];
  if (existsSync(layoutOf(root).app(denApp).state)) {
    for (const [app, name] of [
      [proxyApp, "Traefik"],
      [denApp, "SnakeDen"],
    ] as const) {
      if (!(await isUp(app))) steps.push(appStep(client, app, name));
    }
  }
  await apply(steps, say);
  for (let attempt = 0; attempt < 3; attempt++) {
    if (await service.isConnected()) {
      say("The machine is connected again.");
      return 0;
    }
  }
  say(
    `The machine can't reach ${given}. "journalctl -u snakeden-agent" says why. "snakeden status" shows the state.`,
  );
  return 1;
}

const listOf = (lines: string[]) => lines.map((one) => `- ${one}`).join("\n");

const filesOf = (files: Files, machine: string): Files =>
  new Map(
    [...files].flatMap(([path, text]) =>
      path.startsWith(`${machine}/`)
        ? [[path.slice(machine.length + 1), text]]
        : [],
    ),
  );

/** The environment of the services of an app, without what comes from its secrets. */
function settingsOf(files: Files, folder: string): Record<string, string> {
  const yaml = readYaml(files.get(`${folder}/compose.yaml`) ?? "");
  if ("mistake" in yaml) return {};
  return Object.fromEntries(
    Object.values(asData(yaml.data.services)).flatMap((service) =>
      Object.entries(asData(asData(service).environment)).flatMap(
        ([name, value]) =>
          typeof value === "string" && !value.includes("$")
            ? [[name, value]]
            : [],
      ),
    ),
  );
}

/** GitHub doesn't care about large and small letters. */
function repoNameIn(files: Files, name: string): string {
  for (const path of files.keys()) {
    if (!path.endsWith("/compose.yaml")) continue;
    const { GITHUB_REPO } = settingsOf(files, path.replace(/\/[^/]*$/, ""));
    if (GITHUB_REPO?.toLowerCase() === name.toLowerCase()) return GITHUB_REPO;
  }
  return name;
}
