import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { readCompose } from "../../../config/compose.ts";
import { whyNotExact } from "../../../config/image.ts";
import { catalog } from "./catalog.ts";
import { planInstall } from "./plan.ts";
import type { InstallRequest } from "./shared.ts";
import {
  parseTemplate,
  type Template,
  type TemplateFiles,
} from "./template.ts";

const folder = join(import.meta.dir, "../../../../templates");
const key = `age1${"q".repeat(58)}`;
const surroundings = {
  machine: { id: "home", name: "Home server" },
  repo: new Map([
    [
      ".sops.yaml",
      `creation_rules:\n  - path_regex: ^home/\n    age: ${key}\n`,
    ],
    ["home/machine.toml", 'pools = ["tank"]\n'],
  ]),
  ...{ pools: ["tank"], others: [], isKeyMissing: false },
  dens: { role: "main" as const },
};

function answersFor({ questions }: Template, isFull: boolean) {
  const answer = {
    folder: "/mnt/tank/files",
    text: 'a "quoted": text # with $signs',
    password: "correct horse",
    ...{ choice: "", file: "" },
  };
  return Object.fromEntries(
    questions.map(({ id, kind, optional, options, format }) => {
      if (format) return [id, ofFormat[format]];
      if (kind === "choice") return [id, options![0]!.value];
      const isLeftOut = !isFull && (optional || kind === "folder");
      return [id, isLeftOut ? "" : answer[kind]];
    }),
  );
}

const ofFormat = {
  name: "sam",
  email: "sam@example.com",
  lan: "10.20.30.40",
};

function planFor(template: Template, isFull: boolean) {
  const request: InstallRequest = {
    ...{ machine: "home", template: template.id, name: template.name },
    ...{ address: "app.example.com", updatesItself: isFull },
    access: "everyone",
    answers: answersFor(template, isFull),
  };
  const planned = planInstall(template, request, surroundings);
  if ("mistakes" in planned) throw new Error(JSON.stringify(planned.mistakes));
  return planned;
}

test("every folder in templates is in the catalog, and has a page to read", () => {
  const folders = readdirSync(folder).sort();
  expect(catalog.map(({ id }) => id)).toEqual(folders);
  for (const { id, settings } of catalog) {
    // A file that nobody has imported would do nothing.
    expect(existsSync(join(folder, id, "app.toml"))).toBe(settings !== "");
  }
});

describe.each(catalog.map((one) => [one.name, one] as const))(
  "%s",
  (_, template) => {
    // The plan has gone through all checks of the config repo when it exists.
    test.each([
      ["with all answers", true],
      ["with as few answers as possible", false],
    ])("can be installed %s", (_, isFull) => {
      const { plan, files } = planFor(template, isFull);
      const text = files.get("compose.yaml")!;
      expect(text).not.toContain("{{");
      expect(plan.warnings).toHaveLength(1);
      expect(plan.folders).toEqual(
        isFull && template.questions.some(({ kind }) => kind === "folder")
          ? ["/mnt/tank/files"]
          : [],
      );
      // Nobody should be able to read a password in Git.
      expect([...files.values()].join()).not.toContain("correct horse");
      const read = readCompose(text);
      if ("mistake" in read) throw new Error(read.mistake);
      for (const service of read.compose.services) {
        expect(service.restart).toBe("unless-stopped");
        expect(service.keys).toContain("healthcheck");
        expect(whyNotExact(service.image!)).toBeUndefined();
        // Only the app itself is in the network that all apps share.
        const isShared = service.networks.some(({ key }) => key === "proxy");
        expect(isShared).toBe(service.name === template.id);
      }
    });
  },
);

test("Authelia gets its domain, a user, and the middleware that others use", () => {
  const template = catalog.find(({ id }) => id === "authelia")!;
  const { plan, files, secrets } = planFor(template, true);
  const text = files.get("configuration.yml")!;
  expect(text).not.toContain("{{");
  expect(text).toContain('- "*.example.com"');
  expect(text).toContain('authelia_url: "https://app.example.com"');
  expect(files.get("compose.yaml")).toContain('email: "sam@example.com"');
  expect(files.get("traefik.yaml")).toContain(
    "address: http://authelia:9091/api/authz/forward-auth",
  );
  expect(files.get("app.toml")).toContain('provides = "login"');
  expect(plan.access).toBeUndefined();
  expect(secrets.find(({ name }) => name === "PASSWORD")).toMatchObject({
    hash: "argon2id",
  });
});

test("Pi-hole only answers at an address at home", () => {
  const template = catalog.find(({ id }) => id === "pihole")!;
  const planAt = (lan: string) =>
    planInstall(
      template,
      {
        ...{ machine: "home", template: "pihole", name: "Pi-hole" },
        ...{ address: "dns.example.com", updatesItself: false },
        ...{
          access: "everyone",
          answers: { ...answersFor(template, true), lan },
        },
      },
      surroundings,
    );
  for (const lan of ["10.20.30.40", "172.31.0.2", "192.168.0.5"]) {
    expect(planAt(lan)).toHaveProperty("plan");
  }
  for (const lan of [
    ...["0.0.0.0", "203.0.113.5", "127.0.0.1", "172.32.0.1", "100.64.0.1"],
    ...["10.1", "10.0.0.300", "::", "fd00::1"],
  ]) {
    expect(planAt(lan)).toMatchObject({ mistakes: [{ field: "lan" }] });
  }
});

test("answers can't add anything to a file inside of a file", () => {
  const template = catalog.find(({ id }) => id === "authelia")!;
  for (const [id, value] of [
    ["user", 'sam": {}'],
    ["email", 'a"@example.com'],
  ] as const) {
    const answers = { ...answersFor(template, true), [id]: value };
    const planned = planInstall(
      template,
      {
        ...{ machine: "home", template: "authelia", name: "Authelia" },
        ...{ address: "app.example.com", updatesItself: false, answers },
      },
      surroundings,
    );
    expect(planned).toMatchObject({ mistakes: [{ field: id }] });
  }
});

const compose = `services:
  notes:
    image: notes:1.4.2
    restart: unless-stopped
    environment: { URL: "{{url}}", PASS: "\${DB_PASSWORD}" }
    volumes: ["{{files}}:/files"]
    networks: [proxy]
    labels:
      homepage.name: Notes
      homepage.group: Documents
      homepage.icon: notes.png
      homepage.description: Keeps notes
networks: { proxy: { external: true } }
`;
const toml = `website = "https://notes.example.com"
service = "notes"
port = 8080
first_step = "Open Notes."

[[question]]
id = "files"
kind = "folder"
label = "Where?"
example = "notes"

[[secret]]
name = "DB_PASSWORD"
`;

test("a template says what is wrong with it", () => {
  expect(parseTemplate("notes", { toml, compose })).toMatchObject({
    ...{ name: "Notes", description: "Keeps notes", group: "Documents" },
    ...{ opens: { service: "notes", port: 8080 } },
    secrets: [{ name: "DB_PASSWORD", length: 32 }],
  });
  const cases: [Partial<TemplateFiles>, string][] = [
    [
      { toml: toml.replace("port = 8080\n", "") },
      '"port" in template.toml has to be a whole number',
    ],
    [{ toml: `colour = "red"\n${toml}` }, '"colour" isn\'t a known key'],
    [{ toml: toml.replace('"notes"', '"web"') }, "the name of the folder"],
    [{ toml: toml.replace('"folder"', '"page"') }, "isn't a kind of question"],
    [{ toml: toml.replace('"files"', '"url"') }, "needs another id"],
    [{ compose: compose.replace("{{files}}", "/x") }, "isn't used"],
    [{ compose: compose.replace("{{files}}", "{{x}}/{{files}}") }, "{{x}}"],
    [{ compose: compose.replace("DB_PASSWORD", "OTHER") }, "${OTHER}"],
    [{ texts: { "a.yml": "x: {{files}}" } }, "{{files}} can't be in a.yml"],
    [{ toml: toml.replace("example =", 'format = "x"\nexample =') }, "format"],
    [{ toml: toml.replace("example =", 'hash = "md5"\nexample =') }, "hash"],
    [{ compose: compose.replace(/ +homepage.icon.*\n/, "") }, "the labels"],
  ];
  for (const [change, reason] of cases) {
    expect(() => parseTemplate("notes", { toml, compose, ...change })).toThrow(
      reason,
    );
  }
});
