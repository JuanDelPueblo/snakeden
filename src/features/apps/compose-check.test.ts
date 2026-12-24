import { $ } from "bun";
import { expect, test } from "bun:test";
import { findExposed, findMistakes } from "./compose-check.ts";

const app = (lines: string, rest = "") =>
  `services:\n  app:\n    image: a\n${lines.replace(/^(?=.)/gm, "    ")}\n${rest}`;
const check = (text: string, before = "services: { app: { image: a } }") =>
  findMistakes([{ file: "f", text }], [{ file: "f", text: before }]).map(
    ({ line, text }) => `${line}: ${text}`,
  );

const good = [
  app(`environment:
  A: 1
  B: true
  C:
  D: "\${X:-a}\${Y:?no \${Z}}$$1$W 5$"`),
  app(`environment: [A=1, B, "C=", D==]`),
  app(
    `ports: [80, "8080:80", "127.0.0.1:53:53/udp", "3000-3005:3000-3005", "[::1]:80:80", "0.0.0.0:82:82"]`,
  ),
  app(
    `volumes: [/a:/b, ./c:/d:ro, "~/e:/f", data:/g, /h, "\${X}:/i:rw,z"]`,
    "volumes: { data: }",
  ),
  app(
    `networks: [default, web]
depends_on: { db: { condition: service_started } }
secrets: [key, { source: key, target: other }]`,
    "  db: { build: . }\nnetworks: { web: }\nsecrets: { key: { file: ./key } }",
  ),
  app("ports: !reset null\nenvironment: !reset null\nvolumes: !reset null"),
  `x-base: &base\n  image: a\nservices:\n  one:\n    <<: *base\n`,
];

/** What Compose refuses, with the line that it is about. */
const bad: [string, number | undefined, RegExp][] = [
  [app("environment:\n  A: 1\n   B: 2"), 5, /indented/],
  [app("environment:\n  A: 1\n  A: 2"), 6, /twice/],
  [app("environment:\n\tA: 1"), 5, /tab/],
  [app('environment:\n  A: "1'), 6, /missing/],
  [app("enviroment:\n  A: 1"), 4, /"enviroment" isn't allowed/],
  [app("environment:\n  A: x${"), 5, /needs a name/],
  [app("environment:\n  A: ${1}"), 5, /needs a name/],
  [app("environment:\n  A: b: c"), 5, /needs quotes/],
  [app("environment:"), 4, /empty/],
  ["services:\n  app:\n    image: !reset a", 2, /needs an image/],
  [app("volumes:"), 4, /empty/],
  [app("environment:\n  A: [1]"), 5, /text or a number/],
  [app("environment: text"), 4, /list of settings/],
  [app("environment:\n  - A: 1"), 5, /NAME=value/],
  [app("ports:\n  - 80\n  - 80000:80"), 6, /65535/],
  [app("ports:\n  - web"), 5, /8080:80/],
  [app("ports: 80"), 4, /list/],
  [app('ports:\n  - target: "53/udp"'), 5, /number/],
  [app("volumes:\n  - other:/b"), 5, /neither/],
  [app("volumes:\n  - /a:/b:ro:x"), 5, /Write it like/],
  [app("depends_on: [db]"), 4, /No service has the name "db"/],
  [app("networks:\n  web:"), 5, /No network has the name "web"/],
  ["services:\n  app:\n    restart: always", 2, /needs an image/],
  ["services:\n  app:", 2, /needs an image/],
  ["services: [a]", 1, /list of services/],
  ["service:\n  app:\n    image: a", 1, /"service" isn't allowed/],
  ["- a", undefined, /list of services/],
  ["", undefined, /list of services/],
];

/** These get past Compose, and then Docker refuses to start the app. */
const badForDocker: typeof bad = [
  [app("volumes:\n  - /a:b"), 5, /slash/],
  [app("volumes:\n  - /a:/b\n  - /c:/b"), 6, /Two folders/],
];

test("nothing is said about a file that Compose accepts", () => {
  for (const text of good) expect(check(text), text).toEqual([]);
});

test("a file that Compose refuses is refused with its line", () => {
  for (const [text, line, sentence] of [...bad, ...badForDocker]) {
    const mistakes = check(text);
    expect(mistakes, text).not.toBeEmpty();
    expect(mistakes[0], text).toStartWith(`${line}: `);
    expect(mistakes[0], text).toMatch(sentence);
  }
});

test.skipIf(!process.env.COMPOSE_TEST)(
  "the real Compose agrees with both lists",
  async () => {
    const accepts = async (text: string) => {
      const file = Buffer.from(text);
      const result =
        await $`docker compose -p check --project-directory /tmp -f - config -q < ${file}`
          .env({ ...process.env, X: "/x", Y: "y", W: "w" })
          .quiet()
          .nothrow();
      return result.exitCode === 0;
    };
    const wrong: string[] = [];
    for (const text of good) if (!(await accepts(text))) wrong.push(text);
    for (const [text] of bad) if (await accepts(text)) wrong.push(text);
    expect(wrong).toEqual([]);
  },
  60_000,
);

test("a mistake that was there before doesn't stand in the way", () => {
  const before = app("newer_thing: 1\nenvironment:\n  A: 1");
  expect(check(before.replace("A: 1", "A: 2"), before)).toEqual([]);
  expect(check(before.replace("A: 1", "A: ${"), before)).toHaveLength(1);
});

test("files of one app may name what another one of them defines", () => {
  const files = [
    { file: "a", text: app("volumes: [data:/b]\ndepends_on: [db]") },
    { file: "b", text: "services: { db: { image: b } }\nvolumes: { data: }" },
  ];
  expect(findMistakes(files, [])).toEqual([]);
  expect(findMistakes(files.slice(0, 1), [])).toHaveLength(2);
});

test("only a secret that wasn't readable before is pointed out", () => {
  const exposed = (after: string, before = "") =>
    findExposed(
      [{ file: "f", text: app(`environment:\n${after}`) }],
      [{ file: "f", text: app(`environment:\n${before}`) }],
    );
  expect(
    exposed(`  DB_PASSWORD: abc
  APIKEY: abc
  MAIL_PASS: abc
  AUTH_TOKEN: abc
  SECRET_KEY_BASE: abc
  DATABASE_URL: postgres://me:abc@db/x`),
  ).toEqual([
    "DB_PASSWORD",
    "APIKEY",
    "MAIL_PASS",
    "AUTH_TOKEN",
    "SECRET_KEY_BASE",
    "DATABASE_URL",
  ]);
  expect(
    exposed(`  DB_PASSWORD: \${DB_PASSWORD}
  DB_PASSWORD_FILE: /run/secrets/db
  KEYBOARD: ch
  MONKEY: chimp
  PASSWORD_LOGIN: "true"
  BYPASS: a
  TOKEN:
  URL: https://\${U}:\${P}@db/x`),
  ).toEqual([]);
  // What stands in for a missing value is in the file.
  expect(exposed("  DB_PASSWORD: ${DB_PASSWORD:-abc}")).toEqual([
    "DB_PASSWORD",
  ]);
  expect(exposed("  DB_PASSWORD: ${A:-${B:?is missing}}")).toEqual([]);
  expect(exposed("  VAPID_PUBLIC_KEY: abc\n  LLM_MAX_TOKENS: 4096")).toEqual(
    [],
  );
  expect(exposed("  PASSWORD: a\n  X: 2", "  PASSWORD: a\n  X: 1")).toEqual([]);
  expect(exposed("  PASSWORD: a", "  PASSWORD: ${P}")).toEqual(["PASSWORD"]);
});

test("a password that Git has already isn't exposed by a new name of its service", () => {
  const before = app("environment:\n  PASSWORD: a");
  const after = before.replace("app:", "web:");
  expect(
    findExposed([{ file: "f", text: after }], [{ file: "f", text: before }]),
  ).toEqual([]);
});
