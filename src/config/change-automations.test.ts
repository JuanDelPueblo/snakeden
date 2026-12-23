import { expect, test } from "bun:test";
import {
  addAutomation,
  changeAutomation,
  type ChangedFiles,
  describeAutomation,
  type NewAutomation,
  partsOf,
  removeAutomation,
  switchAutomation,
} from "./change-automations.ts";
import { checkApp } from "./check-app.ts";
import { commandIdOf } from "./source.ts";
import {
  type AutomationFiles,
  differOnlyInAutomations,
} from "./only-automations.ts";

const compose = `# The photos of the family
services:
  web:
    image: photos:1.2 # not 1.3 yet
    environment: &all
      UMASK: 022
      DB_PASSWORD: \${DB_PASSWORD}
    volumes:
      - \${APP_DATA}/photos:/photos
    networks:
      proxy: { aliases: [photos] }
      default:
  db:
    image: postgres:18.1
    environment:
      <<: *all
      POSTGRES_USER: photos

  viewer:
    image: local/photos/viewer:v1

networks:
  proxy: { external: true }
`;
const settings = `name = "Photos" # as on the phone

# Every night, because the phone uploads in the evening.
[[job]]
name = "Look for new photos"
service = "web"
command = "photos scan --all"  # takes a minute
schedule = "30 2 * * *"

[[build]]
name = "Build the viewer"
image = "local/photos/viewer"
repo = "https://github.com/example/viewer"
ref = "newest tag" # no betas
token = "VIEWER_TOKEN"
`;
const files: AutomationFiles = { settings, compose };
const daily = { by: "schedule", schedule: "0 4 * * *" } as const;

const good = (changed: ChangedFiles): AutomationFiles => {
  if ("mistake" in changed) throw new Error(changed.mistake);
  return changed;
};
const mistakeOf = (changed: ChangedFiles) =>
  "mistake" in changed ? changed.mistake : undefined;
/** What the machine would refuse. */
const problemsOf = ({ settings, compose }: AutomationFiles) =>
  checkApp(
    "home/photos",
    new Map([
      ["app.toml", settings],
      ["compose.yaml", compose],
      ["secrets.env", "DB_PASSWORD=ENC[x]\nVIEWER_TOKEN=ENC[x]\nsops_mac=x\n"],
    ]),
  )
    .filter(({ level, file }) => level === "error" && !/secrets/.test(file))
    .map(({ text }) => text);

test("a command keeps everything that means something to a shell or to TOML", () => {
  const command = `echo "a'b" | grep -c 'x\\y' > /tmp/$HOME && printf "%s\\n" "\${DB_PASSWORD}" # done\n"""\n[[job]]`;
  const work = { kind: "command", part: "web", command } as const;
  const added = good(
    addAutomation(files, "photos", { name: "Count", when: daily, work }),
  );
  expect(added.compose).toBe(compose);
  expect(added.settings).toStartWith(settings.split("\n[[build]]")[0]!);
  expect(added.settings).toEndWith(settings.split("\n\n").at(-1)!);
  expect(describeAutomation(added, "run.count")).toEqual({
    ...{ name: "Count", when: daily, isOff: false, work },
  });
  expect(problemsOf(added)).toEqual([]);
});

test("another image gets what the part has, without its names in the network", () => {
  const work = {
    kind: "image",
    ...{ part: "web", image: "postgres:18.1" },
    command: `pg_dump "$DB_PASSWORD" > /photos/dump\nls`,
  } as const;
  const wanted: NewAutomation = { name: "Save it", when: { by: "hand" }, work };
  const added = good(addAutomation(files, "photos", wanted));
  expect(added.compose).toBe(
    compose.replace(
      "    image: local/photos/viewer:v1\n",
      `$&
  photos-save-it:
    image: postgres:18.1
    profiles:
      - job
    entrypoint:
      - sh
      - -c
    command:
      - |-
        pg_dump "$$$$DB_PASSWORD" > /photos/dump
        ls
    environment:
      UMASK: "022"
      DB_PASSWORD: \${DB_PASSWORD}
    volumes:
      - \${APP_DATA}/photos:/photos
    networks:
      - proxy
      - default
`,
    ),
  );
  expect(problemsOf(added)).toEqual([]);
  const { part: _, ...shown } = work;
  expect(describeAutomation(added, "photos-save-it")).toEqual({
    ...{ name: "Save it", when: { by: "hand" }, isOff: false, work: shown },
  });

  const changed = good(
    changeAutomation(added, "photos-save-it", {
      name: "Keep it",
      when: daily,
      work: { kind: "image", image: "postgres:18.2", command: "echo $$" },
    }),
  );
  expect(changed.compose).toContain("image: postgres:18.2\n    profiles");
  expect(changed.compose).toContain("      - echo $$$$\n    environment");
  expect(problemsOf(changed)).toEqual([]);
  expect(removeAutomation(changed, "photos-save-it")).toEqual(files);
  // A second one with the same name can't take its service.
  const second = addAutomation(added, "photos", {
    ...wanted,
    name: "Save it?",
  });
  expect(good(second).compose).toContain("\n  photos-save-it-2:\n");
});

test("one that was written by hand keeps its comments and what a form doesn't know", () => {
  const before = describeAutomation(files, "run.look-for-new-photos")!;
  const { settings: next } = good(
    changeAutomation(files, "run.look-for-new-photos", {
      ...{ ...before, name: "Scan" },
      when: { by: "schedule", schedule: "0 3 * * *" },
    }),
  );
  expect(next).toBe(
    settings
      .replace("Look for new photos", "Scan")
      .replace("30 2 * * *", "0 3 * * *"),
  );
  const build = describeAutomation(files, "build.viewer")!;
  expect(build).toMatchObject({ isBuild: true, when: { by: "project" } });
  expect(build.work).toBeUndefined();
  const byClock = good(
    changeAutomation(files, "build.viewer", { ...build, when: daily }),
  );
  expect(byClock.settings).toBe(`${settings}schedule = "0 4 * * *"\n`);
  const byHand = good(
    changeAutomation(byClock, "build.viewer", {
      ...{ ...build, when: { by: "hand" } },
    }),
  );
  expect(byHand.settings).toBe(`${settings}watch = false\n`);
  expect(describeAutomation(byHand, "build.viewer")?.when).toEqual({
    by: "hand",
  });
});

test("off, it stays in the file, and on, the file is as before", () => {
  for (const id of ["run.look-for-new-photos", "build.viewer"]) {
    const off = good(switchAutomation(files, id, false));
    expect(off.settings).toContain("enabled = false\n");
    expect(describeAutomation(off, id)?.isOff).toBe(true);
    expect(problemsOf(off)).toEqual([]);
    expect(switchAutomation(off, id, true)).toEqual(files);
  }
});

test("a job in a service of its own can be edited, and only its file says the rest", () => {
  const written: AutomationFiles = {
    compose: `services:
  web:
    image: photos:1.2
  # Borrowed from the docs of the project
  clean:
    image: photos:1.2
    profiles: [job]
    command: photos clean --older 30d
  dump:
    image: photos:1.2
    profiles: ["job"]
    command: ["/bin/sh", "-c", "echo $\${HOME}"]
  odd:
    image: photos:1.2
    profiles: [job]
    command: ["sh", "-c", "echo \${DB_PASSWORD}"]
`,
    settings: ["clean", "dump", "odd"]
      .map((one) => `[[job]]\nname = "${one}"\nservice = "${one}"\n`)
      .join("\n"),
  };
  expect(describeAutomation(written, "clean")?.work).toBeUndefined();
  // Compose fills this in, and the form would only show the name.
  expect(describeAutomation(written, "odd")?.work).toBeUndefined();
  const dump = describeAutomation(written, "dump")!;
  expect(dump.work).toMatchObject({ command: "echo ${HOME}" });
  const same = { ...dump, when: daily };
  expect(good(changeAutomation(written, "dump", same)).compose).toBe(
    written.compose,
  );
  const gone = good(removeAutomation(written, "clean"));
  expect(gone.compose).toBe(
    written.compose.replace(/ {2}# Borrowed[^]*30d\n/, ""),
  );
  expect(gone.settings).not.toContain("clean");
});

test("a command is only for a part that runs all the time", () => {
  const more = `services:
  migrate: { image: "photos:1.2", restart: "no" }
  prepare: { image: "photos:1.2" }
  spare: { image: "photos:1.2", deploy: { replicas: 0 } }
  web:
    image: photos:1.2
    depends_on: { prepare: { condition: service_completed_successfully } }
  clean: { image: "photos:1.2", profiles: [job] }
`;
  expect(partsOf(more).map(({ name }) => name)).toEqual(["web"]);
});

test("another image gets the secrets and configs that Compose hands out", () => {
  const web = `    secrets: [db_password]
    configs: [{ source: rules, target: /rules }]
`;
  const own = compose.replace("    volumes:\n", `${web}$&`);
  const work = { kind: "image", part: "web", image: "a:1.0" } as const;
  const { compose: next } = good(
    addAutomation({ settings, compose: own }, "photos", {
      ...{ name: "New", when: daily, work: { ...work, command: "true" } },
    }),
  );
  expect(next.slice(own.indexOf("\nnetworks:"))).toMatch(
    /secrets:\n {6}- db_password\n {4}configs:\n {6}- source: rules/,
  );
});

test("names in every script are names of their own", () => {
  const work = { kind: "command", part: "web", command: "true" } as const;
  let all = files;
  for (const name of [
    "Nextcloud 備份",
    "Nextcloud 清理",
    "Nextcloud",
    "清理",
  ]) {
    all = good(addAutomation(all, "photos", { name, when: daily, work }));
  }
  expect(problemsOf(all)).toEqual([]);
  for (const name of ["Aufräumen", "Aufraumen"]) {
    expect(commandIdOf(name)).toBe("run.aufraumen");
  }
});

test("refuses what the machine couldn't do, with a reason", () => {
  const add = (more: Partial<NewAutomation>) =>
    mistakeOf(
      addAutomation(files, "photos", {
        ...{ name: "New", when: daily },
        work: { kind: "command", part: "web", command: "true" },
        ...more,
      }),
    );
  expect(add({})).toBeUndefined();
  expect(add({ name: "look for new photos!" })).toContain("differ only");
  expect(add({ name: "Look for new photos" })).toContain("Two jobs");
  expect(add({ name: "a\nb" })).toContain("Choose a name");
  expect(add({ when: { by: "schedule", schedule: "0 0 31 2 *" } })).toContain(
    "five fields",
  );
  expect(
    add({ when: { by: "project", repo: "git@example.com:a/b", ref: "main" } }),
  ).toContain("https://");
  const command = { kind: "command", part: "web", command: "true" } as const;
  expect(add({ work: { ...command, command: " " } })).toBeDefined();
  expect(add({ work: { ...command, user: "a b" } })).toContain("www-data");
  expect(add({ work: { ...command, user: "--privileged" } })).toBeDefined();
  expect(mistakeOf(removeAutomation(files, "nobody"))).toContain(
    "isn't in Git",
  );
  const strange = settings.replace("name = ", "a.b = 1\nname = ");
  expect(
    mistakeOf(
      switchAutomation({ settings: strange, compose }, "build.viewer", false),
    ),
  ).toContain("can't change safely");
  expect(partsOf(compose).map(({ name }) => name)).toEqual([
    ...["web", "db", "viewer"],
  ]);
});

test("an app without app.toml gets one", () => {
  const work = { kind: "command", part: "web", command: "true" } as const;
  const first = { name: "Try", when: { by: "hand" }, work } as const;
  expect(
    good(addAutomation({ settings: "", compose }, "photos", first)).settings,
  ).toBe('[[job]]\nname = "Try"\nservice = "web"\ncommand = "true"\n');
});

test("knows whether the app itself stays the same", () => {
  const isSame = (more: Partial<AutomationFiles>) =>
    differOnlyInAutomations(files, { ...files, ...more });
  const work = { part: "web", image: "a:1.0", command: "true" };
  const added = good(
    addAutomation(files, "photos", {
      ...{ name: "New", when: daily },
      work: { ...work, kind: "image" },
    }),
  );
  expect(isSame(added)).toBe(true);
  expect(isSame({ settings: 'name = "Photos"' })).toBe(true);
  expect(isSame({ settings: 'name = "Photo"' })).toBe(false);
  expect(isSame({ settings: 'name = "Photos"\nports = []' })).toBe(false);
  expect(isSame({ settings: "broken" })).toBe(false);
  expect(isSame({ settings: `${settings}\n[secret_files]\na = "1:1"` })).toBe(
    false,
  );
  expect(isSame({ settings: 'name = "Photos#"' })).toBe(false);
  // Inside of a text, the start of a table means nothing.
  expect(isSame({ settings: `${settings}\n# """` })).toBe(false);
  expect(isSame({ compose: "broken: [" })).toBe(false);
  expect(isSame({ compose: compose.replace("022", "077") })).toBe(false);
  expect(isSame({ compose: compose.replace("# not", "# never") })).toBe(true);
  expect(isSame({ compose: `${compose}x-more: 1\n` })).toBe(true);
});

test("a build from a folder has a schedule from the start, and no project to wait for", () => {
  const settings = `[[build]]
name = "Build it"
image = "local/photos"
folder = "image" # with the newest packages
`;
  const files = {
    settings,
    compose: "services:\n  web:\n    image: local/photos:0\n",
  };
  const build = describeAutomation(files, "build")!;
  expect(build).toEqual({
    ...{ name: "Build it", isOff: false, isBuild: true, folder: "image" },
    when: { by: "schedule", schedule: "0 5 * * 0" },
  });
  // Another name alone doesn't write the usual schedule into the file.
  const renamed = good(
    changeAutomation(files, "build", { ...build, name: "B" }),
  );
  expect(renamed.settings).toBe(settings.replace("Build it", "B"));
  const changed = good(
    changeAutomation(files, "build", { ...build, when: daily }),
  );
  expect(changed.settings).toBe(`${settings}schedule = "0 4 * * *"\n`);
  const byHand = good(
    changeAutomation(changed, "build", { ...build, when: { by: "hand" } }),
  );
  expect(byHand.settings).toBe(`${settings}watch = false\n`);
  expect(describeAutomation(byHand, "build")!.when).toEqual({ by: "hand" });
  const again = changeAutomation(byHand, "build", { ...build, when: daily });
  expect(good(again)).toEqual(changed);
  const repo = "https://github.com/example/photos";
  const when = { by: "project", ref: "main", repo } as const;
  expect(
    mistakeOf(changeAutomation(files, "build", { ...build, when })),
  ).toContain('Keep either "folder"');
  const off = good(switchAutomation(files, "build", false));
  expect(describeAutomation(off, "build")).toEqual({ ...build, isOff: true });
});

test("a build goes together with the image that only it makes", () => {
  expect(mistakeOf(removeAutomation(files, "build.viewer"))).toContain(
    "Choose the image",
  );
  const gone = good(removeAutomation(files, "build.viewer", "viewer:2.0"));
  expect(gone.compose).toBe(
    compose.replace("local/photos/viewer:v1", "viewer:2.0"),
  );
  expect(gone.settings).not.toContain("[[build]]");
  expect(differOnlyInAutomations(files, gone)).toBe(false);
  expect(problemsOf(gone)).toEqual([]);
});
