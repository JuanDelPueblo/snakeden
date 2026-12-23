import { expect, test } from "bun:test";
import { readAnswers, type Sources } from "./answers.ts";
import { AgentProblem } from "../system.ts";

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
    hostName: "server.example",
    hasTailscale: false,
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
async function mistakeIn(sources: Partial<Sources>): Promise<string> {
  try {
    await read(sources);
  } catch (error) {
    if (error instanceof AgentProblem) return error.message;
    throw error;
  }
  return "";
}

test("the environment wins over the file, and the rest has defaults", async () => {
  const { SNAKEDEN_PASSWORD: _, ...environment } = complete;
  const values = await read({
    environment: { ...environment, SNAKEDEN_DOMAIN: "Example.com" },
    file: "\uFEFFSNAKEDEN_DOMAIN=file.example.com\r\nSNAKEDEN_LISTEN=tailscale\r\n",
  });
  expect(values).toEqual({
    ...environment,
    SNAKEDEN_MACHINE: "server.example",
    SNAKEDEN_LISTEN: "tailscale",
    // Setup makes one.
    SNAKEDEN_PASSWORD: "",
  });
});

test("without a terminal, everything that is wrong or missing is told at once", async () => {
  const text = await mistakeIn({
    environment: { SNAKEDEN_DOMAIN: "no domain" },
    file: "SNAKEDEN_DOMIAN=example.com",
  });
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
    const text = await mistakeIn({ environment: complete, file });
    expect(text).toContain("- Line 3 of the answers file");
    expect(text).not.toContain("tailscale");
  },
);

test("a person is asked for the rest, and again after a mistake", async () => {
  const { ask, questions } = person(
    "",
    "no domain",
    "example.com",
    "",
    "cloudflare-token",
    "",
    "example/homelab",
    "repo-token",
    "short",
    "a long password ",
  );
  expect(await read({ ask })).toEqual({
    ...complete,
    SNAKEDEN_MACHINE: "server.example",
    SNAKEDEN_LISTEN: "everyone",
  });
  expect(questions[0]!.text).toEndWith("[server.example]:");
  expect(questions[2]!.text).toStartWith("That isn't a domain");
  expect(questions[6]!.text).toStartWith("An answer is needed.");
  const invisible = questions.map(({ text }) => text.includes("invisible"));
  expect(invisible).toEqual(questions.map(({ secret }) => secret));
  expect(invisible.filter(Boolean)).toHaveLength(4);
});

test("nobody is asked for a password that setup should make", async () => {
  const environment = { ...complete, SNAKEDEN_PASSWORD: "" };
  const { ask } = person("", "");
  expect((await read({ environment, ask })).SNAKEDEN_PASSWORD).toBe("");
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
  ["SNAKEDEN_REPO", "https://git.example.com/a/b"],
  ["SNAKEDEN_CLOUDFLARE_TOKEN", "two words"],
  ["SNAKEDEN_PASSWORD", "too short"],
  ["SNAKEDEN_LISTEN", "nobody"],
])("%s can't be %j", async (name, value) => {
  const environment = { ...complete, [name]: value };
  expect(await mistakeIn({ environment })).toContain(`- ${name} `);
});

test("the address of a repository on GitHub is read as its name", async () => {
  const SNAKEDEN_REPO = "https://github.com/example/homelab.git";
  const environment = { ...complete, SNAKEDEN_REPO };
  expect((await read({ environment })).SNAKEDEN_REPO).toBe("example/homelab");
});
