import { describe, expect, test } from "bun:test";
import { YAML } from "bun";
import { parse } from "yaml";
import { findExposed, findMistakes } from "../compose-check.ts";
import { catalog } from "./catalog.ts";
import {
  checkAnswers,
  expose,
  parseTemplate,
  type Question,
  renderCompose,
  secretsIn,
} from "./template.ts";

const facts = `
name = "Notes"
description = "Keeps notes"
group = "Office"
icon = "notes.png"
website = "https://notes.example.com"
service = "web"
port = 8080

[data]
folders = ["config"]

[[question]]
id = "files"
kind = "folder"
label = "Where are your files?"
optional = true

[[question]]
id = "admin_password"
kind = "password"
label = "Your password"

[[secret]]
name = "DB_PASSWORD"
`;
const compose = `# The app itself.
services:
  web:
    image: notes/web:1.10
    restart: unless-stopped
    user: 0440
    environment:
      # Its address.
      URL: "{{url}}"
      DB: postgres://notes:\${DB_PASSWORD}@db/notes
      PASSWORD: \${ADMIN_PASSWORD}
    volumes:
      - "{{data}}/config:/config"
      - "{{files}}:/files:ro"
    healthcheck:
      test: ["CMD", "check", "$$HOME"]
`;
const values = {
  url: "https://notes.example.com",
  data: "/mnt/apps/notes",
  files: "/mnt/files",
};

describe("parseTemplate", () => {
  test("reads everything", () => {
    const template = parseTemplate("notes", facts, compose);
    expect(template).toMatchObject({
      id: "notes",
      port: 8080,
      data: { folders: ["config"] },
      secrets: [{ name: "DB_PASSWORD", length: 32 }],
    });
    expect(template.questions.map(({ id }) => id)).toEqual([
      "files",
      "admin_password",
    ]);
  });

  test("what to do first can be important", () => {
    const read = (more: string) =>
      parseTemplate("notes", `${more}\n${facts}`, compose);
    const after = 'after = "Log in."';
    expect(read(after)).toMatchObject({ after: "Log in." });
    expect(read(after)).not.toHaveProperty("afterIsImportant");
    expect(read(`${after}\nafter_is_important = true`)).toMatchObject({
      after: "Log in.",
      afterIsImportant: true,
    });
  });

  test("the apps that let strangers in at first say so", () => {
    // These two ask for the first password before the install.
    const others = catalog.filter((one) => !one.afterIsImportant);
    expect(others.map(({ id }) => id).sort()).toEqual([
      "miniflux",
      "paperless-ngx",
    ]);
  });

  const wrongFacts: [replace: string, by: string, problem: string][] = [
    ["port = 8080", "port = 8080\nafter_is_important = true", `in "after"`],
    [
      "port = 8080",
      'port = 8080\nafter = "Log in."\nafter_is_important = "yes"',
      "true or false",
    ],
    ['name = "Notes"', "", `"name" is missing`],
    ['group = "Office"', 'group = "Office"\ncolour = "red"', `"colour" isn't`],
    ["port = 8080", 'port = "8080"', "whole number"],
    ["optional = true", "optional = true\nrequired = 1", `"required" isn't`],
    ['kind = "folder"', 'kind = "place"', "isn't a kind"],
    ['kind = "folder"', 'kind = "choice"', "needs options"],
    ['kind = "folder"', 'kind = "folder"\ndefault = "/etc"', "The default of"],
    ['id = "files"', 'id = "data"', "needs another id"],
    ['id = "files"', 'id = "other"', "no question for {{files}}"],
    [
      "optional = true",
      '[[question]]\nid="x"\nkind="text"\nlabel="X"',
      `"x" isn't used`,
    ],
    ['name = "DB_PASSWORD"', 'name = "DB_PASS"', "neither a secret"],
    ["[[secret]]", '[[secret]]\nname = "KEY"\n[[secret]]', "${KEY} isn't used"],
    ['name = "DB_PASSWORD"', 'name = "ADMIN_PASSWORD"', "two of the secret"],
    ['service = "web"', 'service = "app"', `no service "app"`],
    ['["config"]', '["config", "cache"]', `"cache" isn't used`],
    ['["config"]', '["../config"]', "plain name"],
  ];
  test.each(wrongFacts)("refuses %p as %p", (replace, by, problem) => {
    expect(facts).toContain(replace);
    const changed = facts.replace(replace, by);
    expect(() => parseTemplate("notes", changed, compose)).toThrow(problem);
  });

  const wrongCompose: [replace: string, by: string, problem: string][] = [
    ["web:1.10", "web:latest", "exact version"],
    ["web:1.10", "web", "exact version"],
    ["restart: unless-stopped", "restart: always", "unless-stopped"],
    ["healthcheck:", "x-health:", "needs a health check"],
    ["{{data}}/config:", "{{data}}/cache:", `listed in "folders"`],
    ["{{data}}/config:", "config:", "has to start with {{data}}"],
    ["{{data}}/config:", "/var/run/docker.sock:", "has to start with {{data}}"],
    ['"{{url}}"', "{{url}}", "needs quotes"],
    ["URL:", '"{{url}}":', "only values"],
    ["${ADMIN_PASSWORD}", '"{{admin_password}}"', "stays out of Git"],
    ["user: 0440", 'ports: ["80:80"]', "can't have ports"],
    ["user: 0440", "container_name: notes", "can't have a container_name"],
    ["services:", "volumes: {config: }\nservices:", 'it has "volumes" too'],
    ["  web:", "\tweb:", "isn't valid YAML"],
  ];
  test.each(wrongCompose)("refuses %p as %p", (replace, by, problem) => {
    expect(compose).toContain(replace);
    const changed = compose.replace(replace, () => by);
    expect(() => parseTemplate("notes", facts, changed)).toThrow(problem);
  });
});

describe("renderCompose", () => {
  test("keeps comments, order and the way that values are written", () => {
    expect(renderCompose(compose, values)).toBe(
      compose
        .replace('"{{url}}"', "https://notes.example.com")
        .replace('"{{data}}/config:/config"', "/mnt/apps/notes/config:/config")
        .replace('"{{files}}:/files:ro"', "/mnt/files:/files:ro"),
    );
  });

  test.each([
    "yes",
    "0123",
    "1.10",
    "12:30",
    "2026-01-02",
    "null",
    "~",
    "{a: b}",
    "- a",
    "a: b",
    "a # b",
    `"'`,
    "*a",
    "!!int 1",
    "a\nb: c\n",
    "a\r\n  b",
    "\ttab ",
    " ",
    "{{data}}",
    "\u2028",
    "<<",
    "x".repeat(300),
  ])("keeps %j as one text", (answer) => {
    const url = `services:\n  a:\n    environment:\n      A: "{{url}}"\n      B: b{{url}}\n    command: ["{{url}}", x]\n`;
    const rendered = renderCompose(url, { url: answer });
    const expected = {
      services: {
        a: {
          environment: { A: answer, B: `b${answer}` },
          command: [answer, "x"],
        },
      },
    };
    // Compose reads by the older rules.
    expect(parse(rendered, { version: "1.1" })).toEqual(expected);
    expect(parse(rendered)).toEqual(expected);
    expect(YAML.parse(rendered)).toEqual(expected);
  });

  test("an answer can't name a variable", () => {
    const rendered = renderCompose('a: "{{x}}"\n', { x: "${DB_PASSWORD} $$" });
    expect(rendered).toBe("a: $${DB_PASSWORD} $$$$\n");
    expect(secretsIn(rendered)).toEqual([]);
  });

  test("an empty answer removes its entry, and a list with nothing else", () => {
    const text = `a:
  # Both.
  list:
    - "{{x}}:/x"
    - y
  map:
    ONE: 1
    TWO: "{{x}}"
  only:
    - "{{x}}"
  empty: []
  none:
`;
    expect(renderCompose(text, { x: "" })).toBe(
      "a:\n  # Both.\n  list:\n    - y\n  map:\n    ONE: 1\n  empty: []\n  none:\n",
    );
  });

  test("needs a value for each placeholder", () => {
    expect(() =>
      renderCompose(compose, { ...values, url: undefined! }),
    ).toThrow();
    expect(() => renderCompose('a: "{{toString}}"', {})).toThrow(
      "{{toString}}",
    );
  });
});

describe("checkAnswers", () => {
  const problem = (question: Partial<Question>, answer: string) =>
    checkAnswers(
      { questions: [{ id: "q", kind: "text", label: "Q", ...question }] },
      { q: answer },
    )[0]?.text;

  test.each([
    "/mnt/media",
    "/mnt/My films/",
    "/srv",
    "/home/me",
    "/var/media",
    "/etcetera",
  ])("takes the folder %p", (folder) => {
    expect(problem({ kind: "folder" }, folder)).toBeUndefined();
  });

  test.each([
    "",
    "media",
    "/",
    "//",
    "/./",
    "/mnt/../etc",
    "/etc",
    "//etc//ssh",
    "/./proc",
    "/var",
    "/var/run/docker.sock",
    "/mnt/a:ro",
    "/mnt/a\nb",
    "/mnt/a ",
  ])("refuses the folder %j", (folder) => {
    expect(problem({ kind: "folder" }, folder)).toBeString();
  });

  test("checks the other kinds", () => {
    expect(problem({ kind: "time-zone" }, "Europe/Berlin")).toBeUndefined();
    expect(problem({ kind: "time-zone" }, "UTC")).toBeUndefined();
    expect(problem({ kind: "time-zone" }, "Europe/berlin")).toBeString();
    expect(problem({ kind: "time-zone" }, "Mars/Base")).toBeString();
    expect(problem({ kind: "time-zone" }, "+02:00")).toBeString();
    const options = [{ value: "a", label: "A" }];
    expect(problem({ kind: "choice", options }, "a")).toBeUndefined();
    expect(problem({ kind: "choice", options }, "A")).toBeString();
    expect(problem({ kind: "password" }, "seven77")).toBeString();
    expect(problem({ kind: "password" }, "long enough\n")).toBeString();
    expect(problem({ kind: "password" }, "$ 'long' enough")).toBeUndefined();
    expect(problem({}, "x".repeat(201))).toBeString();
  });

  test("asks only for what is needed", () => {
    const template = parseTemplate("notes", facts, compose);
    expect(checkAnswers(template, {}).map(({ id }) => id)).toEqual([
      "admin_password",
    ]);
    // Otherwise it could take the place of a value that the den fills in.
    expect(
      checkAnswers(template, { admin_password: "long enough", data: "/etc" }),
    ).toEqual([{ id: "data", text: "This app doesn't ask for this." }]);
  });
});

describe("expose", () => {
  const all = {
    labels: { "homepage.name": "Notes", rule: "Host(`a`) $x", on: "true" },
    networks: ["proxy"],
    port: { host: 8080, container: 80 },
  };
  type Service = {
    labels?: unknown;
    networks?: unknown;
    ports?: unknown;
    [key: string]: unknown;
  };
  const read = (text: string) =>
    parse(text, { merge: true }) as {
      services: Record<string, Service>;
      networks: Record<string, unknown>;
    };

  test("adds to a plain service and leaves the others alone", () => {
    const text =
      "services:\n  web:\n    image: a # one\n    mode: 0440\n  db:\n    image: b\n";
    expect(expose(text, "web", all)).toBe(`services:
  web:
    image: a # one
    mode: 0440
    labels:
      homepage.name: Notes
      rule: Host(\`a\`) $$x
      "on": "true"
    networks:
      - default
      - proxy
    ports:
      - "8080:80"
  db:
    image: b

networks:
  proxy:
    external: true
`);
  });

  test("adds to lists that exist", () => {
    const text = `services:
  web:
    labels: ["homepage.name=Old", "other=1"]
    networks: [inside]
    ports: ["443:443"]
networks:
  inside:
`;
    const { services, networks } = read(expose(text, "web", all));
    expect(services.web).toEqual({
      labels: [
        "other=1",
        "homepage.name=Notes",
        "rule=Host(`a`) $$x",
        "on=true",
      ],
      networks: ["inside", "proxy"],
      ports: ["443:443", "8080:80"],
    });
    expect(networks).toEqual({ inside: null, proxy: { external: true } });
  });

  test("adds to maps that exist", () => {
    const text = `services:
  web:
    labels: {homepage.name: Old, other: 1}
    networks:
      inside: {aliases: [x]}
networks: {inside: }
`;
    const { web } = read(expose(text, "web", all)).services;
    expect(web?.labels).toEqual({
      "homepage.name": "Notes",
      other: 1,
      rule: "Host(`a`) $$x",
      on: "true",
    });
    expect(web?.networks).toEqual({ inside: { aliases: ["x"] }, proxy: null });
  });

  test("uses a network that the file knows by another name", () => {
    const text = `services:
  web: {image: a}
networks:
  front: {external: true, name: proxy}
`;
    const { services, networks } = read(expose(text, "web", all));
    expect(services.web?.networks).toEqual(["default", "front"]);
    expect(Object.keys(networks)).toEqual(["front"]);
  });

  test("doesn't take a network of the app for the one outside", () => {
    const text = "services:\n  web: {networks: [proxy]}\nnetworks:\n  proxy:\n";
    const { services, networks } = read(expose(text, "web", all));
    expect(services.web?.networks).toEqual(["proxy", "proxy_outside"]);
    expect(networks).toEqual({
      proxy: null,
      proxy_outside: { name: "proxy", external: true },
    });
  });

  test("keeps the additions away from services that borrow from this one", () => {
    const text = `x-all: &all
  labels: &labels {a: b}
  restart: always
services:
  web: &web
    <<: *all
    image: a
  worker:
    <<: *web
    image: b
`;
    const { web, worker } = read(expose(text, "web", all)).services;
    expect(worker).toEqual({
      image: "b",
      labels: { a: "b" },
      restart: "always",
    });
    expect(web).toMatchObject({ image: "a", restart: "always" });
    expect(web?.labels).toMatchObject({ a: "b", "homepage.name": "Notes" });
  });

  test("says what is in the way", () => {
    const host = "services:\n  web: {network_mode: host}\n";
    expect(() => expose(host, "web", all)).toThrow("network_mode");
    expect(() => expose(host, "app", all)).toThrow(`no service "app"`);
    expect(() => expose("a: [", "web", all)).toThrow("isn't valid YAML");
    expect(() => expose("just text", "web", all)).toThrow("no service");
  });
});

test("secretsIn finds the variables that need a value", () => {
  const text = `
# \${COMMENT}
a: \${ONE} and $TWO, but not $$THREE or $5
b: [ "\${FOUR:?it is missing}", "\${FIVE:-five}", "\${SIX-\${SEVEN}}", "\${EIGHT:+x}" ]
c: \${ONE} $$\${NINE}
`;
  expect(secretsIn(text)).toEqual(["ONE", "TWO", "FOUR", "SEVEN", "NINE"]);
});

describe("the catalog", () => {
  test.each(catalog.map((template) => [template.id, template] as const))(
    "%s gives a Compose file that the den accepts",
    (_, template) => {
      const answer = {
        folder: "/mnt/files",
        text: "test",
        password: "long enough",
        choice: "",
        "time-zone": "UTC",
      };
      for (const isShort of [false, true]) {
        const answers = Object.fromEntries(
          template.questions.map((one) => [
            one.id,
            isShort && one.optional ? "" : (one.default ?? answer[one.kind]),
          ]),
        );
        expect(checkAnswers(template, answers)).toEqual([]);
        const text = renderCompose(template.compose, {
          ...answers,
          data: "/mnt/apps/x",
          url: "https://x.example.com",
          host: "x.example.com",
          time_zone: "UTC",
        });
        const files = [{ file: "compose.yaml", text }];
        expect(findMistakes(files, [])).toEqual([]);
        expect(findExposed(files, [])).toEqual([]);
        expect(text).not.toContain("{{");
      }
    },
  );
});
