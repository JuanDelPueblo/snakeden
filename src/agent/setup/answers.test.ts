import { afterAll, beforeEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AnswerName, Answers, type Sources } from "./answers.ts";

const folder = mkdtempSync(join(tmpdir(), "snakeden-answers-"));
const path = join(folder, "setup.env");
afterAll(() => rmSync(folder, { recursive: true }));
beforeEach(() => rmSync(path, { force: true }));

const said: string[] = [];
const answersOf = (sources: Partial<Sources> = {}) =>
  new Answers({
    environment: {},
    path,
    say: (line) => said.push(line),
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

test("the environment wins over the file, and the file over what is kept", async () => {
  const first = answersOf({
    environment: { SNAKEDEN_DOMAIN: "Example.com" },
    file: "\uFEFFSNAKEDEN_DOMAIN=file.example.com\r\nSNAKEDEN_MACHINE=Home\r\n",
  });
  expect(await first.need("SNAKEDEN_DOMAIN")).toBe("example.com");
  expect(await first.need("SNAKEDEN_MACHINE")).toBe("Home");
  const second = answersOf({ file: "SNAKEDEN_MACHINE=Attic" });
  expect(second.hasKept).toBe(true);
  expect(await second.need("SNAKEDEN_DOMAIN")).toBe("example.com");
  expect(await second.need("SNAKEDEN_MACHINE")).toBe("Attic");
});

test("what is kept is only for root, and goes away at the end", async () => {
  const answers = answersOf({
    environment: { SNAKEDEN_PASSWORD: " a long password = " },
  });
  await answers.need("SNAKEDEN_PASSWORD");
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(answersOf().find("SNAKEDEN_PASSWORD")).toBe(" a long password = ");
  answers.forget();
  expect(existsSync(path)).toBe(false);
  expect(answersOf().hasKept).toBe(false);
});

test("everything that is wrong in the file is told at once, but never its text", () => {
  const file =
    "# Mine\n\n export SNAKEDEN_KEY=hunter2\nSNAKEDEN_DOMIAN=example.com\nSNAKEDEN_REPO=homelab\n";
  let problem = "";
  try {
    answersOf({ file });
  } catch (error) {
    problem = (error as Error).message;
  }
  expect(problem).toContain("Line 3 of the answers file");
  expect(problem).toContain("SNAKEDEN_DOMIAN in the answers file isn't");
  expect(problem).toContain("SNAKEDEN_REPO isn't a repository");
  expect(problem).not.toContain("hunter2");
});

test("a person is asked again after a mistake, and Enter takes the suggestion", async () => {
  const { ask, questions } = person("no domain", "", "example.com", "", "x y");
  const answers = answersOf({ ask });
  expect(await answers.need("SNAKEDEN_DOMAIN")).toBe("example.com");
  expect(said.join("\n")).toContain("That isn't a domain");
  expect(said.join("\n")).toContain("This needs an answer.");
  const suggestion = "den.example.com";
  const address = await answers.need("SNAKEDEN_ADDRESS", { suggestion });
  expect(address).toBe(suggestion);
  expect(questions.at(-1)!.text).toEndWith("[den.example.com]:");
  await answers.need("SNAKEDEN_READ_TOKEN").catch(() => {});
  expect(questions.at(-1)).toMatchObject({ secret: true });
});

test("an answer from before that doesn't work anymore is asked for again", async () => {
  await answersOf({
    environment: { SNAKEDEN_REPO_TOKEN: "old" },
  }).need("SNAKEDEN_REPO_TOKEN");
  const { ask } = person("new");
  const check = (value: string) =>
    value === "old" ? "It ran out." : undefined;
  const answers = answersOf({ ask });
  expect(await answers.need("SNAKEDEN_REPO_TOKEN", { check })).toBe("new");
  expect(readFileSync(path, "utf8")).toBe("SNAKEDEN_REPO_TOKEN=new\n");
  // Without a terminal, the sentence is all there is.
  rmSync(path);
  const alone = answersOf({ environment: { SNAKEDEN_REPO_TOKEN: "old" } });
  await expect(alone.need("SNAKEDEN_REPO_TOKEN", { check })).rejects.toThrow(
    "It ran out.",
  );
});

test.each<[AnswerName, string]>([
  ["SNAKEDEN_MACHINE", 'Home"server'],
  ["SNAKEDEN_MACHINE", "..."],
  ["SNAKEDEN_MACHINE", "a".repeat(41)],
  ["SNAKEDEN_DOMAIN", "localhost"],
  ["SNAKEDEN_DOMAIN", "https://example.com"],
  ["SNAKEDEN_DOMAIN", "192.0.2.1"],
  ["SNAKEDEN_REPO", "example/.."],
  ["SNAKEDEN_REPO", "https://git.example.com/a/b"],
  ["SNAKEDEN_CLOUDFLARE_TOKEN", "two words"],
  ["SNAKEDEN_PASSWORD", "too short"],
  ["SNAKEDEN_TIME_ZONE", "+02:00"],
  ["SNAKEDEN_TIME_ZONE", "Europe/Nowhere"],
  ["SNAKEDEN_KEY", "AGE-SECRET-KEY-1ABC"],
  ["SNAKEDEN_CHANGE_DNS", "maybe"],
  ["SNAKEDEN_COMMAND", "curl https://den.example.com"],
])("%s can't be %j", (name, value) => {
  expect(() => answersOf({ environment: { [name]: value } })).toThrow(
    `- ${name} `,
  );
});

test.each<[AnswerName, string, string]>([
  [
    "SNAKEDEN_REPO",
    "https://github.com/example/homelab.git",
    "example/homelab",
  ],
  ["SNAKEDEN_ADDRESS", "https://den.example.com", "den.example.com"],
  ["SNAKEDEN_TIME_ZONE", "europe/berlin", "Europe/Berlin"],
  ["SNAKEDEN_TIME_ZONE", "UTC", "Etc/UTC"],
  ["SNAKEDEN_CHANGE_DNS", "Y", "yes"],
])("%s takes %j", (name, value, read) => {
  expect(answersOf({ environment: { [name]: value } }).find(name)).toBe(read);
});
