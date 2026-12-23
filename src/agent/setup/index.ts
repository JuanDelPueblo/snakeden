import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Access } from "../access.ts";
import { type AgeKey, readAgeKey, saveAgeKey } from "../age-key.ts";
import { layoutOf } from "../apps/layout.ts";
import { timeZoneOf } from "../apps/machine.ts";
import type { Client } from "../command/client.ts";
import { pinImage } from "../docker/pin.ts";
import type { JoinOptions } from "../join.ts";
import type { ConfigAccess } from "../protocol.ts";
import type { Run } from "../run.ts";
import type { Store } from "../store.ts";
import { AgentProblem } from "../system.ts";
import { asData, readYaml } from "../../config/data.ts";
import { type Files, foldersIn } from "../../config/files.ts";
import { Answers, invitationIn } from "./answers.ts";
import { appStep, installApp, readApp, restartApp } from "./apps.ts";
import { certificateStep, type IsTrusted } from "./certificate.ts";
import { checkDisk, checkDocker, checkInternet, checkPorts } from "./checks.ts";
import { Cloudflare } from "./cloudflare.ts";
import { checksCommit, denImage } from "./build.ts";
import { decryptValues, encryptValues } from "./encrypt.ts";
import {
  denApp,
  denOn,
  keepsData,
  missingIn,
  newFiles,
  proxyApp,
  type Wanted,
} from "./files.ts";
import { type Hosts, urlOf } from "./github.ts";
import { hasNote, ownDenStep } from "./own-den.ts";
import {
  askFirstMachine,
  type Asking,
  askKnownMachine,
  isPointed,
  mayPoint,
} from "./questions.ts";
import { changeRepo, readRepo } from "./repo.ts";
import { apply, plan, type Say, type Step } from "./steps.ts";
import { readTailscale, signInToTailscale } from "./tailscale.ts";
import type { Ask } from "./terminal.ts";

export type SetupOptions = {
  run: Run;
  /** The folder of the agent. */
  root: string;
  /** For what may only exist in memory. */
  runtimeFolder: string;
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
  const answersFile = join(root, "setup.env");
  const answers = new Answers({
    ...{ environment: options.environment, file: options.file, say },
    ...{ ask: options.ask, path: answersFile },
  });
  const isJoined = options.store.read() !== undefined;
  if (isJoined && !answers.hasKept) {
    if (await service.isConnected()) {
      say("This machine is set up and connected. There is nothing to do.");
      return 0;
    }
    return await repair(options);
  }

  say(
    answers.hasKept
      ? "Setup goes on where it stopped. Your answers from before are still here."
      : `This sets up SnakeDen on this machine. It takes about half an hour, and most of it is creating
tokens. You can stop at any time with Ctrl+C and run "snakeden setup" again: your answers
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
    say(`\nThis is what happens now:\n${listOf(sentences)}`);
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
  const { run, runtimeFolder, root } = options;
  const image = options.forTests?.image ?? denImage;
  if (!image) {
    throw new AgentProblem(
      "This program doesn't know which version of SnakeDen belongs to it. Name its image in SNAKEDEN_IMAGE.",
    );
  }
  const all = await askFirstMachine(asking);
  const { repo, readToken, images, machine, name, key, denAddress } = all;
  const { cloudflare, cloudflareToken, password, domain } = all;
  const wanted: Wanted = {
    ...{ machine, publicKey: key.publicKey, repo: repo.name, domain },
    ...{ address: denAddress, checks: checksCommit },
    secrets: {
      ...{ cloudflareToken, password, writeToken: repo.token, readToken },
      ...(images && { images }),
    },
  };
  // The person may have chosen another address in the repo before.
  const den = denOn(all.files, machine);
  const url = den?.address ?? `https://${denAddress}`;
  const app = den?.app ?? denApp;
  const access: ConfigAccess = {
    repo: { url: urlOf(repo), token: readToken },
    ...(images && { registry: { host: "ghcr.io", ...images } }),
  };

  const steps: Step[] = [
    timeZoneStep(run, all.timeZone),
    keyStep(root, key),
    {
      title: `Write the files of this machine into ${repo.name}`,
      needed: async () =>
        missingIn(await readRepo(repo), wanted).map(
          (path) => `Add ${path} to ${repo.name}`,
        ),
      async apply() {
        const encrypt = (values: Record<string, string>) =>
          encryptValues(run, runtimeFolder, key.publicKey, values);
        const findImage = () => pinImage(run, image);
        await changeRepo(
          repo,
          (files) => newFiles(files, wanted, { findImage, encrypt }),
          `Add ${machine}, the first machine`,
        );
      },
    },
    dnsStep(cloudflare, new URL(url).hostname, asking.address),
    ...ownDen(options, { app, url, machine, name, access }),
  ];
  return { steps, finish: async (made) => tellNext(options, url, made) };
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
  }: {
    app: string;
    url: string;
    machine: string;
    name: string;
    access: ConfigAccess;
  },
): Step[] {
  const { run, root, store, service, client, forTests = {} } = options;
  const { data } = layoutOf(root).app(app);
  const { denUser, isTrusted } = forTests;
  const names = { app, url, machine, name };
  return [
    ownDenStep({ run, root, store, service, denUser, ...names }),
    accessStep(options, access),
    serviceStep(options),
    appStep(client, proxyApp, "Traefik"),
    certificateStep(
      new URL(url).hostname,
      () => restartApp(client, proxyApp),
      isTrusted,
    ),
    appStep(client, app, "SnakeDen", () => hasNote(data)),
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
): Step {
  const { url } = wanted.repo!;
  return {
    title: "Let this machine read the config repo",
    needed: async () =>
      access.fits(wanted) ? [] : ["Let this machine read the config repo"],
    async apply() {
      await service.stop();
      if (access.repo() && access.repo()!.url !== url) access.chooseRepo(url);
      access.update(wanted);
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
  madePassword?: string,
): number {
  say(`
SnakeDen runs. Open it on a device in your Tailscale network:

  ${url}
`);
  if (madePassword) {
    say(
      ask
        ? `Your password, which isn't shown again:\n\n  ${madePassword}\n`
        : `Setup has made a password. It's DEN_PASSWORD in ${layoutOf("/var/lib/snakeden").app(denApp).secrets}/.env.\n`,
    );
  }
  say(`What to do next:
- Open the address on your phone too, and add it to the home screen.
- Turn on Renovate for the config repo, so that SnakeDen hears of new versions: https://github.com/apps/renovate
- Add your other machines: "Add machine" in SnakeDen shows the command for each.`);
  return 0;
}

/** Whatever runs for this machine according to Git, with the data that is still on its disk. */
async function bringBack(options: SetupOptions, asking: Asking): Promise<Work> {
  const { run, root, client, say, runtimeFolder } = options;
  const { answers } = asking;
  const { repo, files, machine, key } = await askKnownMachine(asking);
  const den = denOn(files, machine);
  const apps = foldersIn(filesOf(files, machine)).filter((app) =>
    files.has(`${machine}/${app}/compose.yaml`),
  );
  const access: ConfigAccess = {
    repo: {
      // As the den writes it. Both sides compare it letter by letter.
      url: urlOf({ ...repo, name: repoNameIn(files, repo.name) }),
      token: repo.token,
    },
  };
  const steps: Step[] = [keyStep(root, key)];

  if (den) {
    const valuesOf = async (app: string) =>
      await decryptValues(
        ...([run, runtimeFolder, key.privateKey] as const),
        files.get(`${machine}/${app}/secrets.env`),
      );
    const settings = settingsOf(files, `${machine}/${den.app}`);
    const secrets = await valuesOf(den.app);
    if (settings.REGISTRY && settings.REGISTRY_USER && secrets.REGISTRY_TOKEN) {
      access.registry = {
        ...{ host: settings.REGISTRY, user: settings.REGISTRY_USER },
        token: secrets.REGISTRY_TOKEN,
      };
    }
    // A machine that signs in to Tailscale again gets another address there.
    const host = new URL(den.address).hostname;
    const { CF_DNS_API_TOKEN } = await valuesOf(proxyApp);
    if (CF_DNS_API_TOKEN) {
      const cloudflare = new Cloudflare(CF_DNS_API_TOKEN, asking.cloudflareApi);
      if (!(await mayPoint(asking, host, cloudflare))) {
        throw new AgentProblem(
          `SnakeDen can't work while ${host} leads to another machine. Run setup again and allow the change, or change the DNS record at Cloudflare yourself.`,
        );
      }
      steps.push(dnsStep(cloudflare, host, asking.address));
    } else {
      say(
        `Setup can't change the DNS record of ${host}. It has to lead to ${asking.address}.`,
      );
    }
    steps.push(
      ...ownDen(options, {
        ...{ app: den.app, url: den.address, machine, name: machine, access },
      }),
    );
  } else {
    steps.push(
      accessStep(options, access),
      joinStep(options, asking, machine),
      serviceStep(options),
    );
    if (options.store.read()?.machineId !== machine) {
      await askCommand(asking, machine);
    }
  }

  // Place for backups: whatever is missing on the disk can come from there, before the apps start.
  const others = apps.filter((app) => ![proxyApp, den?.app].includes(app));
  const empty = others.filter(
    (app) =>
      keepsData(files, machine, app) &&
      !existsSync(layoutOf(root).app(app).data),
  );
  let waiting: string[] = [];
  if (empty.length > 0) {
    const answer = await answers.need("SNAKEDEN_START_EMPTY", {
      suggestion: "no",
      before: `This machine has no data for ${empty.join(", ")}. Started now, they begin anew, without what they had before.`,
    });
    if (answer === "no") waiting = empty;
  }
  const failed = new Map<string, string>();
  for (const app of others.filter((one) => !waiting.includes(one))) {
    steps.push({
      title: `Start ${app}`,
      needed: async () =>
        failed.has(app) || (await readApp(client, app))?.deployed
          ? []
          : [`Start ${app}`],
      async apply(tell) {
        try {
          await installApp(client, app, tell);
        } catch (error) {
          if (!(error instanceof AgentProblem)) throw error;
          // One app that doesn't work must not keep the others away.
          failed.set(app, error.message);
          tell(error.message);
        }
      },
    });
  }
  return {
    steps,
    async finish() {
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

const askCommand = ({ answers }: Asking, machine: string) =>
  answers.need("SNAKEDEN_COMMAND", {
    before: `The SnakeDen of this machine runs somewhere else, and has to accept it again. Open it there, go to
"Machines", then "${machine}", and choose "Set up again". It shows a command. Paste it here.`,
  });

function joinStep(
  { store, join }: SetupOptions,
  asking: Asking,
  machine: string,
): Step {
  const { answers } = asking;
  const isIn = () => store.read()?.machineId === machine;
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
async function repair(options: SetupOptions): Promise<number> {
  const { say, store, service, client, root } = options;
  const { given, machineId } = store.read()!;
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
      say("It's connected again.");
      return 0;
    }
  }
  say(
    `It can't reach ${given}. "journalctl -u snakeden-agent" says why. "snakeden status" shows the state.`,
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
