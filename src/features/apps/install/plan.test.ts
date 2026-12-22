import { expect, test } from "bun:test";
import { startSession, Systems } from "./fake-systems.ts";
import { withOldImages } from "./images.ts";
import { servicesIn, takeOwnCompose, warningsFor } from "./own-compose.ts";
import { storedName } from "./plan.ts";

const own = {
  machine: "home",
  name: "wiki",
  answers: {},
  address: "wiki.example.com",
  place: "tank/apps",
  opens: { service: "web", port: 80 },
};
const compose = `services:
  web:
    image: wiki:1.0 # the newest
    user: "1000"
    environment:
      SECRET: \${WIKI_SECRET}
    volumes:
      - ./config:/config
      - files:/files
      - /mnt/photos:/photos:ro
  database:
    image: postgres:16
    user: "1000:1000"
    volumes:
      - type: volume
        source: files
        target: /shared
      - /var/lib/postgresql
volumes:
  files:
`;

test("the plan of an app from the catalog says what it writes and where", async () => {
  const session = startSession(new Systems());
  const { templates } = await session.get("/api/install/catalog", {});
  expect(templates.find(({ id }) => id === "jellyfin")).toMatchObject({
    name: "Jellyfin",
    icon: "https://cdn.jsdelivr.net/gh/homarr-labs/dashboard-icons/png/jellyfin.png",
  });
  const plan = await session.plan({
    machine: "home",
    name: "jellyfin",
    template: "jellyfin",
    answers: { media: "/mnt/media" },
    address: "Films.example.com",
    place: "tank/apps",
    timeZone: "Europe/Berlin",
  });
  expect(plan).toMatchObject({
    dataPath: "/mnt/tank/apps/jellyfin",
    usesKept: false,
    secrets: [],
    url: "https://films.example.com",
    notes: ["/mnt/media stays where it is and isn't part of the app's data."],
  });
  const { path, text, isNew } = plan.files[0]!;
  expect([path, isNew]).toEqual(["jellyfin/compose.yaml", true]);
  expect(Object.fromEntries(servicesIn(text)).jellyfin).toMatchObject({
    labels: {
      "homepage.name": "Jellyfin",
      "homepage.group": "Media",
      "homepage.icon": "jellyfin.png",
      "traefik.http.routers.jellyfin.rule": "Host(`films.example.com`)",
    },
    networks: ["default", "web"],
    environment: { TZ: "Europe/Berlin" },
  });
  session.stop();
});

test("a machine without addresses gets a number and a link", async () => {
  const session = startSession(new Systems());
  const plan = await session.plan({
    machine: "home",
    name: "jellyfin",
    template: "jellyfin",
    answers: { media: "/mnt/media" },
    address: "192.0.2.10",
    number: 8096,
    place: "/srv/other",
  });
  const services = Object.fromEntries(servicesIn(plan.files[0]!.text));
  expect(plan.url).toBe("http://192.0.2.10:8096");
  expect(services.jellyfin).toMatchObject({
    ports: ["8096:8096"],
    labels: { "homepage.href": "http://192.0.2.10:8096" },
  });
  expect(plan.dataPath).toBe("/srv/other/jellyfin");
  expect(plan.notes.join()).toContain("data in this folder stays");
  session.stop();
});

test("a Compose file of one's own keeps its data in the folder of the app", async () => {
  const session = startSession(new Systems());
  const asked = await session.plan({ ...own, compose });
  expect(asked.mistakes).toEqual([
    { field: "WIKI_SECRET", text: "This can't be empty." },
  ]);
  const plan = await session.plan({
    ...own,
    compose,
    answers: { WIKI_SECRET: "hidden value" },
  });
  expect(JSON.stringify(plan)).not.toContain("hidden value");
  expect(plan.secrets).toEqual(["WIKI_WIKI_SECRET"]);
  const { text } = plan.files[0]!;
  const { web, database } = Object.fromEntries(servicesIn(text));
  const data = "/mnt/tank/apps/wiki";
  expect(web!.volumes).toEqual([
    `${data}/config:/config`,
    `${data}/files:/files`,
    "/mnt/photos:/photos:ro",
  ]);
  expect(database!.volumes).toEqual([
    { type: "bind", source: `${data}/files`, target: "/shared" },
    `${data}/var-lib-postgresql:/var/lib/postgresql`,
  ]);
  expect(text).toContain("# the newest");
  expect(text).not.toContain("\nvolumes:");
  expect(plan.notes[0]).toBe(
    `The app starts with empty folders in ${data}: config, files, var-lib-postgresql.`,
  );
  expect(web!.labels).toMatchObject({ "homepage.name": "Wiki" });
  session.stop();
});

test("the owner of the folders is the user of the parts that write to them", () => {
  const found = takeOwnCompose(compose, "/data");
  expect(found).toMatchObject({
    folders: ["config", "files", "var-lib-postgresql"],
  });
  const same = compose.replace('"1000"', '"1000:1000"');
  expect(takeOwnCompose(same, "/data")).toMatchObject({ owner: "1000:1000" });
});

test("what an own file can't bring along is a mistake with its line", () => {
  const mistakes = (lines: string) => {
    const found = takeOwnCompose(
      `services:\n  web:\n    image: a:1\n${lines}\n`,
      "/data",
    );
    return "mistakes" in found
      ? found.mistakes.map(({ line, text }) => `${line}: ${text}`)
      : [];
  };
  expect(mistakes("    env_file: .env")[0]).toStartWith('4: "env_file"');
  expect(mistakes("    volumes:\n      - ../x:/x")[0]).toContain("5: ");
  expect(mistakes("    volumes:\n      - ./a.conf:/etc/a.conf")[0]).toContain(
    "a.conf",
  );
  expect(mistakes("    volumes:\n      - ${DATA}:/x")[0]).toContain(
    "Write the folder itself",
  );
  expect(mistakes("    volumes:\n      - ./x:/x")).toEqual([]);
});

test("places that lead elsewhere stay, and the plan says so", () => {
  const text = `services:
  web:
    image: a:1
    volumes: [share:/share]
volumes:
  share:
    external: true
`;
  const found = takeOwnCompose(text, "/data");
  expect(found).toMatchObject({ compose: text, folders: [] });
  expect("notes" in found && found.notes[0]).toContain('"share"');
});

test("lines that services borrow from each other are written out first", () => {
  const found = takeOwnCompose(
    `x-base: &base
  image: a:1
  volumes: ["./x:/x"]
services:
  one:
    <<: *base
  two:
    <<: *base
`,
    "/data",
  );
  if ("mistakes" in found) throw new Error(JSON.stringify(found.mistakes));
  expect(found.folders).toEqual(["x"]);
  for (const [, service] of servicesIn(found.compose)) {
    expect(service.volumes).toEqual(["/data/x:/x"]);
  }
});

test("an own file can't get control of the machine without a word", () => {
  const notes = warningsFor(`services:
  a: { image: "a:1", privileged: true }
  b: { image: "a:1", network_mode: host }
  c: { image: "a:1", volumes: ["/var/run/docker.sock:/var/run/docker.sock:ro"] }
  d: { image: "a:1", volumes: ["/etc:/x", "/etc/localtime:/etc/localtime:ro"] }
  e: { image: "a:1", volumes: ["/var/run:/x"] }
`);
  expect(notes).toEqual([
    "a gets full control of the machine.",
    "b uses the network of the machine directly, so it can reach everything that the machine can.",
    "c can control every app on the machine.",
    "d uses /etc, which belongs to the system.",
    "e can control every app on the machine.",
  ]);
});

test("addresses and names that are in use are refused", async () => {
  const systems = new Systems();
  const session = startSession(systems);
  const text = "services:\n  web:\n    image: a:1\n";
  systems.files.set("me/homelab@main:wiki/compose.yaml", text);
  const git = await session.plan({
    ...own,
    compose: text,
  });
  expect(git.mistakes[0]!.text).toContain("wiki/compose.yaml already");
  systems.start("home/wiki");
  const taken = await session.plan({
    ...own,
    compose: text,
  });
  expect(taken.mistakes).toEqual([
    { field: "name", text: "This name is taken." },
  ]);
  const wrong = await session.plan({
    ...own,
    name: "other",
    address: "https://x",
    place: "/etc",
    compose: text,
    opens: { service: "nothing", port: 80 },
  });
  expect(wrong.mistakes.map(({ field }) => field)).toEqual([
    "place",
    "address",
  ]);
  session.stop();
});

test("the names of stored passwords fit into every system", () => {
  expect(storedName("paperless-ngx", "DB_PASSWORD")).toBe(
    "PAPERLESS_NGX_DB_PASSWORD",
  );
  expect(storedName("2fauth", "key")).toBe("APP_2FAUTH_KEY");
});

test("only the images change when an older version comes back", () => {
  const steps = {
    web: { from: "a:1", to: "a:2" },
    db: { from: "p:1@sha256:aa", to: "p:1@sha256:bb" },
  };
  const text = `# a:2 is new
services:
  web:
    image:   "a:2"   # keep
    environment: { IMAGE: a:2 }
  db: { image: 'p:1@sha256:bb', restart: always }
  other:
    image: a:2
`;
  const change = (content: string) =>
    withOldImages([{ file: "f", version: "v", text: content }], steps)[0]!.text;
  const back = change(text)!;
  expect(back).toBe(
    text
      .replace('"a:2"   # keep', '"a:1"   # keep')
      .replace("sha256:bb", "sha256:aa"),
  );
  // Again gives the same.
  expect(change(back)).toBe(back);

  expect(() => change(text.replace('"a:2"', "a:3"))).toThrow("another version");
  const borrowed = `x: &x
  image: a:2
services:
  web:
    <<: *x
  db: { image: "p:1@sha256:bb" }
`;
  expect(() => change(borrowed)).toThrow("can't be changed safely");
  const shared = `services:
  web: &web
    image: a:2
  copy: *web
  db: { image: "p:1@sha256:bb" }
`;
  expect(() => change(shared)).toThrow("can't be changed safely");
});
