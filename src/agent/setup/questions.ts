import type { Run } from "../run.ts";
import { ageKeyOf, newAgeKey, type AgeKey } from "../age-key.ts";
import { timeZoneOf } from "../apps/machine.ts";
import { machineIdOf } from "../../core/machine-list.ts";
import type { Files } from "../../config/files.ts";
import { AgentProblem } from "../system.ts";
import type { Answers } from "./answers.ts";
import { Cloudflare } from "./cloudflare.ts";
import { denOn, keysOf, machinesIn } from "./files.ts";
import {
  type Hosts,
  isPublic,
  isVisible,
  problemWithReadToken,
  problemWithWriteToken,
  readImagesToken,
  type Repo,
} from "./github.ts";
import { problemWithFiles, readRepo } from "./repo.ts";
import type { Say } from "./steps.ts";
import { type Ask, showOnce } from "./terminal.ts";

/** What the questions need besides the answers. Only tests have other places. */
export type Asking = {
  run: Run;
  say: Say;
  ask?: Ask;
  answers: Answers;
  /** The address of this machine in Tailscale. */
  address: string;
  /** The key that this machine has already. */
  ageKey?: AgeKey;
  hosts?: Hosts;
  cloudflareApi?: string;
};

const createRepoText = `Create the repository first, if you have none: https://github.com/new?name=homelab-config&visibility=private
Leave everything else there as it is, so that it's empty.`;

/** Fine-grained tokens can be filled in through the address, except for the repository. */
const tokenPage = (name: string, repo: string, rights: string) =>
  `https://github.com/settings/personal-access-tokens/new?name=${encodeURIComponent(name)}&target_name=${repo.split("/")[0]}&expires_in=366&${rights}`;

const tokenText = (what: string, page: string) => `${what} Open this page:

  ${page}

Under "Repository access", choose "Only select repositories" and your config repo.
The permissions are filled in already. Press "Generate token" and copy it.`;

async function askRepo(
  asking: Asking,
  tokenName: "SNAKEDEN_REPO_TOKEN" | "SNAKEDEN_READ_TOKEN",
): Promise<{ repo: Repo; files: Files }> {
  const { run, answers, hosts, say } = asking;
  const isWriter = tokenName === "SNAKEDEN_REPO_TOKEN";
  /** What was wrong with the last name or token. Nobody can tell which of them it was. */
  let suggestion: string | undefined;
  for (;;) {
    const name = await answers.need("SNAKEDEN_REPO", {
      ...(isWriter && !suggestion && { before: createRepoText }),
      suggestion,
    });
    const repoWith = (token: string): Repo => ({ name, token, run, hosts });
    let hidden: string | undefined;
    const token = await answers.need(tokenName, {
      before: isWriter ? writeTokenText(name) : readTokenText(name),
      async check(token) {
        const problem = await (
          isWriter ? problemWithWriteToken : problemWithReadToken
        )(repoWith(token));
        hidden = undefined;
        if (!problem || !answers.canAsk) return problem;
        if (await isVisible(repoWith(token))) return problem;
        // The name may be the mistake, so the next question is about that again.
        hidden = problem;
        return undefined;
      },
    });
    if (hidden) {
      say(hidden);
      answers.drop("SNAKEDEN_REPO");
      answers.drop(tokenName);
      suggestion = name;
      continue;
    }
    const repo = repoWith(token);
    const files = await readRepo(repo);
    const problem = problemWithFiles(name, files);
    if (!problem) return { repo, files };
    answers.drop("SNAKEDEN_REPO");
    throw new AgentProblem(problem);
  }
}

export const writeTokenText = (repo: string) =>
  tokenText(
    "SnakeDen needs a token that can change the config repo.",
    tokenPage(
      "SnakeDen",
      repo,
      "contents=write&pull_requests=write&workflows=write&actions=read&statuses=read",
    ),
  );
export const readTokenText = (repo: string) =>
  tokenText(
    "SnakeDen needs a token that can only read the config repo.",
    tokenPage("SnakeDen machines", repo, "contents=read"),
  );

export type FirstMachine = {
  repo: Repo;
  files: Files;
  readToken: string;
  images?: { user: string; token: string };
  machine: string;
  name: string;
  timeZone: string;
  domain: string;
  denAddress: string;
  cloudflare: Cloudflare;
  cloudflareToken: string;
  /** Undefined when the config repo already has one, and nobody gave another. */
  password?: string;
  key: AgeKey;
};

/** Asks everything that a new machine with a new den needs. */
export async function askFirstMachine(asking: Asking): Promise<FirstMachine> {
  const { answers, hosts, say } = asking;
  answers.requireAll([
    ...(["SNAKEDEN_REPO", "SNAKEDEN_REPO_TOKEN"] as const),
    ...(["SNAKEDEN_READ_TOKEN", "SNAKEDEN_MACHINE"] as const),
    ...(["SNAKEDEN_DOMAIN", "SNAKEDEN_CLOUDFLARE_TOKEN"] as const),
    ...(asking.ageKey ? [] : (["SNAKEDEN_KEY"] as const)),
  ]);
  const { repo, files } = await askRepo(asking, "SNAKEDEN_REPO_TOKEN");
  if (await isPublic(repo)) {
    say(
      `Everybody can read ${repo.name}. Your passwords are encrypted in it, but it's better to make it private in its settings on GitHub.`,
    );
  }
  const readToken = await answers.need("SNAKEDEN_READ_TOKEN", {
    before: readTokenText(repo.name),
    check: (token) =>
      token === repo.token
        ? "This is the token that can write. Every machine gets this one, so it may only read."
        : problemWithReadToken({ ...repo, token }),
  });
  let user = "";
  const imagesToken = await answers.need("SNAKEDEN_IMAGES_TOKEN", {
    before:
      "Create it here if you need it: https://github.com/settings/tokens/new?description=SnakeDen+images&scopes=read:packages",
    async check(token) {
      if (token === "") return undefined;
      const read = await readImagesToken({ token, hosts });
      if ("problem" in read) return read.problem;
      user = read.user;
      return undefined;
    },
    ...(!answers.canAsk && { suggestion: "" }),
  });

  const name = await answers.need("SNAKEDEN_MACHINE", {
    check: (name) => {
      const machine = machineIdOf(name);
      const other = machinesIn(files).find(
        (one) => one !== machine && denOn(files, one),
      );
      if (other) {
        return `${other} runs a SnakeDen already, at ${denOn(files, other)!.address}. Open it, choose "Add machine", and run the command from there on this machine instead.`;
      }
      const [key] = keysOf(files, machine);
      const own = asking.ageKey ?? ageKeyOf(answers.find("SNAKEDEN_KEY") ?? "");
      return machinesIn(files).includes(machine) &&
        key &&
        key !== own?.publicKey
        ? `Git has a machine called ${machine} already, with another key. If this is that machine, run setup again with --again. Otherwise choose another name.`
        : undefined;
    },
  });
  const timeZone = await answers.need("SNAKEDEN_TIME_ZONE", {
    suggestion: timeZoneOf(),
  });
  const machine = machineIdOf(name);
  // One that an earlier run has saved. Its address is in several files, so the repo decides.
  const den = denOn(files, machine);
  const before = den && new URL(den.address).hostname;
  const domain = before
    ? before.replace(/^[^.]+\./, "")
    : await answers.need("SNAKEDEN_DOMAIN");
  const cloudflareToken = await askCloudflareToken(asking, domain);
  const cloudflare = new Cloudflare(cloudflareToken, asking.cloudflareApi);
  if (before) await requirePoint(asking, before, cloudflare, repo.name);
  const denAddress = before ?? (await askAddress(asking, domain, cloudflare));

  // The kept answers of an earlier run say the same as the repo.
  const hasPassword =
    den &&
    !answers.find("SNAKEDEN_PASSWORD") &&
    answers.recall("MADE_PASSWORD") === undefined;
  const password = hasPassword ? undefined : await askPassword(asking);
  const key = asking.ageKey ?? (await askNewKey(asking));
  return {
    ...{ repo, files, readToken, name, timeZone, domain, denAddress },
    ...{ machine, cloudflare, cloudflareToken },
    ...{ password, key },
    ...(imagesToken && { images: { user, token: imagesToken } }),
  };
}

export const askCloudflareToken = (asking: Asking, domain: string) =>
  asking.answers.need("SNAKEDEN_CLOUDFLARE_TOKEN", {
    before: `Open https://dash.cloudflare.com/profile/api-tokens and press "Create token".
Choose the template "Edit zone DNS", which allows to edit the DNS of a zone, and add one more
permission: to read the zone. Choose only the zone ${domain}. Go on to the summary, press
"Create token", and copy it.`,
    check: (token) =>
      new Cloudflare(token, asking.cloudflareApi).problemWith(domain),
  });

/** For an address that is in the config repo already. */
export async function requirePoint(
  asking: Asking,
  name: string,
  cloudflare: Cloudflare,
  repo: string,
): Promise<void> {
  const other = asking.answers.find("SNAKEDEN_ADDRESS");
  if (other && other !== name) {
    asking.say(
      `SnakeDen stays at ${name}, because ${repo} says so. To use ${other}, change it there in compose.yaml and traefik.yaml of the app snakeden.`,
    );
  }
  if (await mayPoint(asking, name, cloudflare)) return;
  throw new AgentProblem(
    `SnakeDen can't work while ${name} leads somewhere else. Run setup again and allow the change, or without a terminal, set SNAKEDEN_CHANGE_DNS=yes.`,
  );
}

async function askAddress(
  asking: Asking,
  domain: string,
  cloudflare: Cloudflare,
): Promise<string> {
  const { answers } = asking;
  for (;;) {
    const name = await answers.need("SNAKEDEN_ADDRESS", {
      suggestion: `den.${domain}`,
      check: (name) =>
        name.endsWith(`.${domain}`) &&
        !name.slice(0, -domain.length - 1).includes(".")
          ? undefined
          : `The address has to be one name in front of ${domain}, such as den.${domain}. The certificate covers only those.`,
    });
    if (await mayPoint(asking, name, cloudflare)) return name;
    if (!answers.canAsk) {
      throw new AgentProblem(
        `${name} leads somewhere else now. Use another address, or allow the change with SNAKEDEN_CHANGE_DNS=yes.`,
      );
    }
    answers.drop("SNAKEDEN_ADDRESS");
  }
}

/** Asks before an address that exists leads to this machine instead. */
export async function mayPoint(
  { answers, address }: Asking,
  name: string,
  cloudflare: Cloudflare,
): Promise<boolean> {
  const records = await cloudflare.recordsOf(name);
  if (records.length === 0 || isPointed(records, address)) return true;
  const now = records.map(({ content }) => content).join(" and ");
  const answer = await answers.need("SNAKEDEN_CHANGE_DNS", {
    suggestion: "no",
    before: `${name} leads to ${now} now. SnakeDen needs it to lead to ${address}, which is this machine in Tailscale.`,
  });
  if (answer === "yes") return true;
  answers.drop("SNAKEDEN_CHANGE_DNS");
  return false;
}

/** Whether a name leads to this address and nowhere else. */
export const isPointed = (
  records: Awaited<ReturnType<Cloudflare["recordsOf"]>>,
  address: string,
) =>
  records.length === 1 &&
  records[0]!.type === "A" &&
  records[0]!.content === address &&
  !records[0]!.proxied;

async function askPassword({ answers, ask }: Asking): Promise<string> {
  const given = await answers.need("SNAKEDEN_PASSWORD", {
    ...(!answers.canAsk && { suggestion: "" }),
    check: async (value, isTyped) =>
      isTyped && (await ask!("The same again:", { secret: true })) !== value
        ? "These two aren't the same. Try again."
        : undefined,
  });
  if (given) return given;
  const made = answers.recall("MADE_PASSWORD") ?? newPassword();
  return answers.keep("MADE_PASSWORD", made);
}

/** Four groups without letters that look alike, with 98 random bits. */
export function newPassword(): string {
  const signs = "abcdefghjkmnpqrstuvwxyz23456789";
  const group = () =>
    Array.from({ length: 5 }, () => {
      for (;;) {
        const [byte = 0] = crypto.getRandomValues(new Uint8Array(1));
        // Otherwise the first letters would come up more often.
        if (byte < 248) return signs[byte % signs.length];
      }
    }).join("");
  return [group(), group(), group(), group()].join("-");
}

/** Makes the key for secrets, and goes on only when the person has it somewhere else too. */
async function askNewKey({ answers, ask, say }: Asking): Promise<AgeKey> {
  const known = ageKeyOf(answers.find("SNAKEDEN_KEY") ?? "");
  if (known) return known;
  const key = newAgeKey();
  const page = `This key opens all passwords of this machine in the config repo:

  ${key.privateKey}

Save it in your password manager now. You need it when you install this machine
again, for example on a new disk. Nobody can make it a second time, and without
it you have to enter every password anew.

It disappears from the screen when you go on.`;
  say(`
Next, setup shows the key for the secrets of this machine. Have your password manager ready.`);
  await ask!("Press Enter to see it.");
  for (;;) {
    await showOnce(page, ask!);
    const typed = await ask!("Type the last 6 characters of what you saved:");
    if (typed.trim().toUpperCase() === key.privateKey.slice(-6)) break;
    say("These aren't the last characters. Here it is again.");
    await ask!("Press Enter to see it.");
  }
  answers.keep("SNAKEDEN_KEY", key.privateKey);
  return key;
}

export type KnownMachine = {
  repo: Repo;
  files: Files;
  machine: string;
  key: AgeKey;
};

/** Asks for what brings a machine back whose folder is in the config repo already. */
export async function askKnownMachine(asking: Asking): Promise<KnownMachine> {
  const { answers } = asking;
  answers.requireAll([
    ...(["SNAKEDEN_REPO", "SNAKEDEN_READ_TOKEN"] as const),
    ...(asking.ageKey ? [] : (["SNAKEDEN_KEY"] as const)),
  ]);
  const { repo, files } = await askRepo(asking, "SNAKEDEN_READ_TOKEN");
  const machineOf = (key: AgeKey | undefined) =>
    machinesIn(files).find(
      (one) => key && keysOf(files, one).includes(key.publicKey),
    );
  const text =
    asking.ageKey?.privateKey ??
    (await answers.need("SNAKEDEN_KEY", {
      check: (text) =>
        machineOf(ageKeyOf(text))
          ? undefined
          : `No machine in ${repo.name} has this key. It has: ${machinesIn(files).join(", ") || "none"}.`,
    }));
  const key = ageKeyOf(text)!;
  const machine = machineOf(key);
  if (!machine) {
    throw new AgentProblem(
      `The key on this machine belongs to no machine in ${repo.name}.`,
    );
  }
  return { repo, files, machine, key };
}
