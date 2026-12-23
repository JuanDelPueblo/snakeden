import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Problem } from "../core/drivers.ts";
import { hideSecrets } from "../core/log.ts";
import {
  askInstallApps,
  askTakeOver,
  readAnswers,
  readAnswersFile,
  saveAnswers,
  type Sources,
  toAnswers,
} from "./answers.ts";
import { secretFiles } from "./layout.ts";
import { readSecrets } from "./secrets.ts";

let folder: string;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "snakeden-answers-"));
});
afterEach(() => rmSync(folder, { recursive: true }));

const complete = {
  SNAKEDEN_DOMAIN: "example.com",
  SNAKEDEN_CLOUDFLARE_TOKEN: "cloudflare-token",
  SNAKEDEN_REPO: "example/homelab",
  SNAKEDEN_REPO_TOKEN: "repo-token",
  SNAKEDEN_PASSWORD: "a long password ",
};
const read = (sources: Partial<Sources> = {}) =>
  readAnswers({
    environment: {},
    folder,
    hostName: "server.example",
    hasTailscale: false,
    needsCloudflareToken: async () => true,
    ...sources,
  });
/** Answers in this order, and remembers the questions. */
function person(...answers: string[]) {
  const questions: { text: string; secret: boolean }[] = [];
  const ask: Sources["ask"] = async (text, { secret = false } = {}) => {
    questions.push({ text, secret });
    const answer = answers.shift();
    if (answer === undefined) throw new Error(`Nobody answers: ${text}`);
    return answer;
  };
  return { ask, questions };
}
async function mistakeIn(values: Record<string, string>): Promise<string> {
  try {
    await read({ environment: { ...complete, ...values } });
  } catch (error) {
    if (error instanceof Problem) return error.message;
    throw error;
  }
  return "";
}

test("the environment wins over the file, and the file over the last run", async () => {
  await saveAnswers(folder, {
    SNAKEDEN_DOMAIN: "saved.example.com",
    SNAKEDEN_REPO: "saved/repo",
    SNAKEDEN_REPO_TOKEN: "saved-token",
  }).apply();
  const values = await read({
    environment: {
      SNAKEDEN_DOMAIN: "Environment.example.com",
      SNAKEDEN_CLOUDFLARE_TOKEN: "token",
      SNAKEDEN_PASSWORD: "",
    },
    file: "SNAKEDEN_DOMAIN=file.example.com\r\nSNAKEDEN_REPO=file/repo\r\n",
  });
  expect(toAnswers(values)).toMatchObject({
    domain: "environment.example.com",
    repo: "file/repo",
    repoToken: "saved-token",
    machine: "server.example",
    listen: "everyone",
    password: undefined,
  });
});

test("without a terminal, everything that is wrong or missing is told at once", async () => {
  const problem = read({
    environment: { SNAKEDEN_DOMAIN: "no domain" },
    file: "SNAKEDEN_DOMIAN=example.com",
  });
  await expect(problem).rejects.toThrow(Problem);
  const text = await problem.catch((error: Error) => error.message);
  for (const name of [
    "SNAKEDEN_DOMIAN in the answers file",
    "SNAKEDEN_DOMAIN isn't",
    "SNAKEDEN_CLOUDFLARE_TOKEN: ",
    "SNAKEDEN_REPO: ",
    "SNAKEDEN_REPO_TOKEN: ",
  ]) {
    expect(text).toContain(name);
  }
  expect(text).not.toContain("SNAKEDEN_MACHINE");
  expect(text).not.toContain("SNAKEDEN_PASSWORD");
  expect(text).not.toContain("SNAKEDEN_ACME_SERVER");
});

test.each([
  "SNAKEDEN_LISTEN = tailscale",
  " SNAKEDEN_LISTEN=tailscale",
  "export SNAKEDEN_LISTEN=tailscale",
  "SNAKEDEN_LISTEN: tailscale",
])(
  "a line that can't be read is a mistake and not a default: %j",
  async (line) => {
    const file = `# Mine\n\n${line}\n`;
    const text = await read({ environment: complete, file }).catch(
      (error: Error) => error.message,
    );
    expect(text).toContain("- Line 3 of the answers file");
    expect(text).not.toContain("tailscale");
  },
);

test("an invisible mark at the start of the file changes nothing", async () => {
  const path = join(folder, "answers");
  await Bun.write(path, "\uFEFFSNAKEDEN_REPO=example/homelab\n");
  expect(await readAnswersFile(path)).toBe("SNAKEDEN_REPO=example/homelab\n");
});

test("a password that is too short doesn't garble what comes after it", async () => {
  const { SNAKEDEN_PASSWORD: _, ...environment } = complete;
  const { ask } = person("", "", "Traefik", "a much longer password");
  await read({ environment, ask });
  expect(hideSecrets("Start Traefik")).toBe("Start Traefik");
  expect(hideSecrets("It is a much longer password")).toBe("It is [hidden]");
});

test("a person is asked for the rest, and again after a mistake", async () => {
  const { ask, questions } = person(
    "",
    "no domain",
    "example.com",
    "",
    "cloudflare-token",
    "example/homelab",
    "repo-token",
    "a long password",
  );
  expect(toAnswers(await read({ ask }))).toMatchObject({
    machine: "server.example",
    domain: "example.com",
    listen: "everyone",
    cloudflareToken: "cloudflare-token",
    repo: "example/homelab",
    repoToken: "repo-token",
    password: "a long password",
  });
  expect(questions[2]!.text).toStartWith("That isn't a domain");
  const invisible = questions.map(({ text }) => text.includes("invisible"));
  expect(invisible).toEqual(questions.map(({ secret }) => secret));
  expect(questions.map(({ secret }) => secret)).toEqual([
    false,
    false,
    false,
    false,
    true,
    false,
    true,
    true,
  ]);
});

test("the next run reads everything back, asks nothing and writes nothing", async () => {
  const environment = {
    ...complete,
    SNAKEDEN_ACME_SERVER: "https://192.0.2.1:14000/dir",
  };
  const values = await read({ environment });
  const step = saveAnswers(folder, values);
  expect(await step.needed()).toHaveLength(2);
  await step.apply();
  expect(await step.needed()).toEqual([]);

  const again = await read();
  expect(again).toEqual(values);
  expect(await saveAnswers(folder, again).needed()).toEqual([]);

  const plain = await Bun.file(join(folder, "answers.env")).text();
  expect(plain).toContain("SNAKEDEN_DOMAIN=example.com");
  expect(plain).not.toMatch(/token|password/i);
  expect(await readSecrets(folder, secretFiles.traefik)).toEqual({
    CF_DNS_API_TOKEN: "cloudflare-token",
  });
  expect(await readSecrets(folder, secretFiles.repo)).toEqual({
    REPO_TOKEN: "repo-token",
  });
  expect(await readSecrets(folder, secretFiles.den)).toEqual({
    DEN_PASSWORD: "a long password ",
  });
});

test("a Traefik with its own certificates needs no Cloudflare token", async () => {
  const { SNAKEDEN_CLOUDFLARE_TOKEN: _, ...environment } = complete;
  const needsCloudflareToken = async () => false;
  const { ask, questions } = person("", "", "");
  await read({ environment, needsCloudflareToken, ask });
  expect(questions.map(({ text }) => text).join()).not.toContain(
    "Cloudflare API",
  );

  // Not even a wrong one matters.
  const values = await read({
    environment: { ...complete, SNAKEDEN_CLOUDFLARE_TOKEN: "two words" },
    needsCloudflareToken,
  });
  expect(toAnswers(values)).toMatchObject({ cloudflareToken: undefined });
  await saveAnswers(folder, values).apply();
  expect(await readSecrets(folder, secretFiles.traefik)).toEqual({});
});

test("nobody is asked again for a password that setup should make", async () => {
  const environment = { ...complete, SNAKEDEN_PASSWORD: "" };
  await saveAnswers(folder, await read({ environment })).apply();
  expect(await readSecrets(folder, secretFiles.den)).toEqual({});
  expect(toAnswers(await read())).toMatchObject({ password: undefined });
});

test("an empty value takes back an answer that nobody needs", async () => {
  const name = "SNAKEDEN_KOMODO_VERSION";
  const saved = await read({ environment: { ...complete, [name]: "2.3.4" } });
  await saveAnswers(folder, saved).apply();
  const values = await read({ environment: { [name]: "" } });
  expect(toAnswers(values)).toMatchObject({ versions: { komodo: undefined } });
  expect(await saveAnswers(folder, values).needed()).toHaveLength(1);
});

test.each([
  ["SNAKEDEN_MACHINE", 'Home"server'],
  ["SNAKEDEN_MACHINE", "Home\nserver"],
  ["SNAKEDEN_MACHINE", "..."],
  ["SNAKEDEN_DOMAIN", "localhost"],
  ["SNAKEDEN_DOMAIN", "https://example.com"],
  ["SNAKEDEN_DOMAIN", "*.example.com"],
  ["SNAKEDEN_DOMAIN", "192.0.2.1"],
  ["SNAKEDEN_REPO", "homelab"],
  ["SNAKEDEN_REPO", "example/.."],
  ["SNAKEDEN_REPO", "https://user:pass@git.example.com/a/b"],
  ["SNAKEDEN_REPO", "ssh://git.example.com/a/b"],
  ["SNAKEDEN_REPO", "https://git.example.com/a b"],
  ["SNAKEDEN_CLOUDFLARE_TOKEN", "two words"],
  ["SNAKEDEN_PASSWORD", "too short"],
  ["SNAKEDEN_LISTEN", "nobody"],
  ["SNAKEDEN_KOMODO_ADMIN", "--help"],
  ["SNAKEDEN_INSTALL_APPS", "maybe"],
  ["SNAKEDEN_ACME_SERVER", "https://192.0.2.1/${HOME}"],
  ["SNAKEDEN_ACME_CA", "/root/ca.pem:/etc"],
  ["SNAKEDEN_DNS_RESOLVERS", "192.0.2.1"],
  ["SNAKEDEN_KOMODO_VERSION", "latest"],
])("%s can't be %j", async (name, value) => {
  expect(await mistakeIn({ [name]: value })).toContain(`- ${name} `);
});

test.each([
  ["example/homelab", "example/homelab"],
  ["https://github.com/example/homelab.git", "example/homelab"],
  ["http://192.0.2.1:3000/home/config", "http://192.0.2.1:3000/home/config"],
])("the repository %s is read as %s", async (given, repo) => {
  const environment = { ...complete, SNAKEDEN_REPO: given };
  expect(toAnswers(await read({ environment }))).toMatchObject({ repo });
});

test("a takeover is asked only for what setup didn't install", async () => {
  const values = await read({ environment: complete });
  const traefik = {
    part: "traefik" as const,
    ours: true,
    files: [],
    services: [],
  };
  const { ask, questions } = person("yes");
  expect(await askTakeOver(values, { traefik }, ask)).toEqual(values);
  const foreign = { traefik: { ...traefik, ours: false } };
  // Without a terminal, setup uses what is there and may ask next time.
  expect(await askTakeOver(values, foreign)).toEqual(values);
  const decided = await askTakeOver(values, foreign, ask);
  expect(toAnswers(decided)).toMatchObject({ takeOver: true });
  expect(await askTakeOver(decided, foreign, ask)).toEqual(decided);
  expect(questions).toHaveLength(1);
});

test("only a Komodo of someone else needs an answer before SnakeDen may install apps", async () => {
  const values = await read({ environment: complete });
  expect(toAnswers(values).installApps).toBeUndefined();
  const { ask, questions } = person("");
  expect(await askInstallApps(values, false, ask)).toEqual(values);
  // Without a terminal, nobody has agreed.
  expect(await askInstallApps(values, true)).toEqual(values);
  const decided = await askInstallApps(values, true, ask);
  expect(toAnswers(decided)).toMatchObject({ installApps: false });
  expect(await askInstallApps(decided, true, ask)).toEqual(decided);
  expect(questions).toHaveLength(1);
});
