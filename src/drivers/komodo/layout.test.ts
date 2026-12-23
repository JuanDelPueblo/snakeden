import { expect, test } from "bun:test";
import { gitFile } from "../../core/drivers.ts";
import { learnAddress, type Reachable } from "./address.ts";
import { placesInConfig } from "./containers.ts";
import {
  chooseSync,
  findFirstLayout,
  findDataFolder,
  findLayout,
  type Layout,
  layoutAt,
  type Neighbour,
  ownSync,
  placeDeclaration,
  removalProblem,
  type RemovingSync,
  type SyncPlace,
} from "./layout.ts";

const app = (
  name: string,
  path: string,
  more: Partial<Neighbour> = {},
): Neighbour => ({
  name,
  paths: [path],
  branch: "main",
  source: { linked_repo: "apps" },
  ...more,
});

test("a new app goes next to the folders of the others", () => {
  expect(
    findLayout([
      app("films", "home/films/compose.yaml"),
      app("photos", "home/photos/docker-compose.yml"),
      app("music", "home/music/compose.yaml"),
      app("traefik", "shared/network/traefik/compose.yaml"),
    ]),
  ).toEqual({
    parent: "home",
    fileName: "compose.yaml",
    branch: "main",
    source: { linked_repo: "apps" },
  });
  expect(findLayout([app("films", "films/compose.yaml")])?.parent).toBe("");
  // The only app there may be named differently.
  expect(findLayout([app("tv", "attic/films/compose.yaml")])?.parent).toBe(
    "attic",
  );
  expect(
    findLayout([app("home-films", "home/films/compose.yaml")])?.parent,
  ).toBe("home");
});

test("the source is copied from the apps in the same place", () => {
  const own: Pick<Neighbour, "branch" | "source"> = {
    branch: "live",
    source: { git_https: false, repo: "me/homelab", branch: "live" },
  };
  expect(
    findLayout([
      app("films", "home/films/compose.yaml", own),
      app("photos", "home/photos/compose.yaml", own),
      app("music", "home/music/compose.yaml"),
    ]),
  ).toMatchObject(own);
});

test("without a folder for each app, there is no place for a new one", () => {
  expect(findLayout([])).toBe(undefined);
  expect(findLayout([app("films", "compose.yaml")])).toBe(undefined);
  expect(
    findLayout([
      app("films", "home/all/films.yaml"),
      app("photos", "home/all/photos.yaml"),
      app("music", "elsewhere/x/compose.yaml"),
    ]),
  ).toBe(undefined);
});

const layout: Layout = {
  parent: "home",
  fileName: "compose.yaml",
  branch: "main",
  source: { linked_repo: "apps" },
};
const sync = (resourcePath: string[], files: string[] = []): SyncPlace => ({
  id: "config",
  branch: "main",
  resourcePath,
  tags: [],
  files: files.map((path) => ({
    path,
    text: path.endsWith("/machines.toml")
      ? '[[machine]]\nname = "Home server"\n'
      : '[[stack]]\nname = "films"\n',
  })),
});

test("the declaration goes where Komodo reads it", () => {
  const place = (one: SyncPlace) => placeDeclaration(one, layout, "notes");
  for (const root of [".", "", "home", "./home/", "home/"]) {
    expect(place(sync([root]))).toEqual({ file: "home/notes/komodo.toml" });
  }
  expect(place(sync(["home"], ["home/films/stack.toml"]))).toEqual({
    file: "home/notes/stack.toml",
  });
  expect(place(sync(["home"], ["home/films/films.toml"]))).toEqual({
    file: "home/notes/notes.toml",
  });
  // The machine list of the den is no declaration.
  expect(place(sync(["home"], ["home/snakeden/machines.toml"]))).toEqual({
    file: "home/notes/komodo.toml",
  });
  expect(place(sync(["one.toml", "komodo/"]))).toEqual({
    file: "komodo/notes.toml",
  });
  // The name of the folder only starts the same.
  expect(place(sync(["hom"]))).toEqual({ file: "hom/notes.toml" });
  expect(place(sync(["komodo/a.toml", "komodo/b.toml"]))).toEqual({
    shared: ["komodo/a.toml", "komodo/b.toml"],
  });
  expect(place(sync([]))).toBe(undefined);
});

test("an app that has its place keeps it when the others have moved", () => {
  const at = (path: string, branch = "main") =>
    layoutAt(layout, gitFile("me/homelab", branch, path));
  const old = at("old/notes/docker-compose.yml")!;
  expect(old).toEqual({
    ...layout,
    parent: "old",
    fileName: "docker-compose.yml",
  });
  expect(placeDeclaration(sync(["."]), old, "notes")).toEqual({
    file: "old/notes/komodo.toml",
  });
  expect(at("notes/compose.yaml")?.parent).toBe("");
  expect(at("home/notes/compose.yaml")).toEqual(layout);
  expect(at("home/notes/compose.yaml", "next")).toBeUndefined();
});

test("the den alone shows where the apps of its machine belong", () => {
  const place = findLayout([
    app("snakeden", "cloud-server/snakeden/compose.yaml"),
  ]);
  expect(place).toMatchObject({
    parent: "cloud-server",
    fileName: "compose.yaml",
  });
});

test("the config is read by what has the other apps, and otherwise by one that the den makes", () => {
  const choose = (...syncs: SyncPlace[]) =>
    chooseSync(syncs, layout, (text) => (text === "films" ? 1 : 0));
  const folder = { ...sync(["home"]), id: "folder" };
  const known = {
    ...sync(["all.toml"]),
    id: "known",
    files: [{ path: "all.toml", text: "films" }],
  };
  expect(choose(folder, known).id).toBe("known");
  expect(choose({ ...known, files: [] }, folder).id).toBe("folder");
  const elsewhere = { ...folder, branch: "live" };
  expect(choose(elsewhere, sync([]))).toEqual({
    id: ownSync,
    branch: "main",
    resourcePath: ["home"],
    tags: [],
    files: [],
    missing: "all",
  });
  const own = { ...sync(["attic"]), id: ownSync };
  // A second machine has another folder.
  expect(choose(own)).toEqual({
    ...own,
    resourcePath: ["attic", "home"],
    missing: "folder",
  });
  const both = { ...own, resourcePath: ["attic", "home"] };
  expect(choose(both)).toBe(both);
  expect(choose(own, folder).id).toBe("folder");
});

test("a config that would remove the new app again is named", () => {
  const chosen = { ...sync(["home"]), id: "chosen", tags: ["home", "den"] };
  const other: RemovingSync = {
    id: "other",
    tags: [],
    isDeleting: true,
    isManaged: false,
  };
  const find = (more: Partial<RemovingSync>, by: SyncPlace = chosen) =>
    removalProblem([{ ...other, ...more }], by, layout);
  expect(find({})).toContain('"other"');
  expect(find({})).toContain("turn off Delete Unmatched Resources");
  expect(find({ isDeleting: false, isManaged: true })).toContain(
    "turn off Managed",
  );
  expect(find({ tags: ["den"] })).toBeDefined();
  expect(find({ tags: ["den", "cloud"] })).toBeUndefined();
  expect(find({ tags: ["den"] }, { ...chosen, tags: [] })).toBeUndefined();
  expect(find({ isDeleting: false })).toBeUndefined();
  expect(find({ id: "chosen" })).toBeUndefined();
  // It finds the new app in Git too.
  expect(find({ place: sync(["."]) })).toBeUndefined();
  expect(find({ place: sync(["attic"]) })).toBeDefined();
  expect(find({ place: { ...sync(["."]), branch: "live" } })).toBeDefined();
  const file = { ...sync(["a.toml"]), id: "chosen" };
  expect(find({ place: sync(["./a.toml"]) }, file)).toBeUndefined();
  expect(find({ place: sync(["b.toml"]) }, file)).toBeDefined();
});

test("data goes where most apps have a folder of their own", () => {
  expect(
    findDataFolder([
      { name: "films", folders: ["/srv/apps/films/config", "/mnt/films"] },
      { name: "photos", folders: ["/srv/apps/photos/", "/srv/media"] },
      { name: "music", folders: ["/opt/music/data"] },
      { name: "srv", folders: ["/srv/apps"] },
    ]),
  ).toBe("/srv/apps");
  expect(findDataFolder([{ name: "a", folders: ["/data/b"] }])).toBe(undefined);
  // Komodo has its own files there, in every setup.
  expect(
    findDataFolder([{ name: "komodo", folders: ["/etc/komodo"] }]),
  ).toBeUndefined();
});

const routed = (
  name: string,
  more: Record<string, string> = {},
  networks = ["proxy", `${name}_default`],
): Reachable => ({
  app: name,
  image: "example",
  networks,
  labels: {
    "traefik.enable": "true",
    [`traefik.http.routers.${name}.rule`]: `Host(\`${name}.example.com\`)`,
    [`traefik.http.routers.${name}.entrypoints`]: "websecure",
    [`traefik.http.routers.${name}.tls.certresolver`]: "letsencrypt",
    ...more,
  },
});
const traefik: Reachable = {
  app: "traefik",
  image: "traefik:3.5",
  networks: ["proxy"],
  labels: {},
};

test("a new app gets an address in the same way as the others", () => {
  const { address, notes } = learnAddress([
    traefik,
    routed("films"),
    routed("photos", {
      "traefik.http.routers.photos.middlewares": "login@docker",
    }),
    routed("music", {
      "traefik.http.routers.music.entrypoints": "web,websecure",
    }),
    // It only leads to the secure address.
    {
      ...routed("old"),
      labels: {
        "traefik.http.routers.old.rule": "Host(`old.example.com`)",
        "traefik.http.routers.old.entrypoints": "web",
      },
    },
    { ...routed("off"), labels: { "traefik.enable": "false" } },
  ]);
  expect(address?.domain).toBe("example.com");
  expect(address?.networks).toEqual(["proxy"]);
  expect(address?.labels("notes", "n.example.com", 8080)).toEqual({
    "traefik.enable": "true",
    "traefik.docker.network": "proxy",
    "traefik.http.routers.notes.rule": "Host(`n.example.com`)",
    "traefik.http.routers.notes.entrypoints": "websecure",
    "traefik.http.routers.notes.tls.certresolver": "letsencrypt",
    "traefik.http.services.notes.loadbalancer.server.port": "8080",
  });
  expect(notes).toEqual([]);
});

test("the network that the labels name wins, and one of an app's own never does", () => {
  const named = routed("films", { "traefik.docker.network": "outside" });
  expect(learnAddress([traefik, named]).address?.networks).toEqual(["outside"]);
  const alone = routed("films", {}, ["films_default"]);
  expect(learnAddress([alone]).address?.networks).toEqual([]);
});

/** What setup makes: only Traefik, Komodo and the den, with a network for them alone. */
const guarded = (name: string, image: string, networks: string[]) => ({
  ...routed(name, {}, networks),
  image,
  labels: {
    "traefik.enable": "true",
    "traefik.docker.network": "snakeden",
    [`traefik.http.routers.${name}.rule`]: `Host(\`${name}.example.com\`)`,
    [`traefik.http.routers.${name}.entrypoints`]: "websecure",
  },
});
const den = guarded("den", "ghcr.io/juandelpueblo/snakeden:abc", ["snakeden"]);
const core = guarded("komodo", "ghcr.io/moghtech/komodo-core:2.4.0", [
  "snakeden",
  "komodo_default",
]);
const traefikIn = (...networks: string[]) => ({ ...traefik, networks });

test("a new app never gets the network of the den or of Komodo", () => {
  const networksOf = (...containers: Reachable[]) =>
    learnAddress(containers).address?.networks;
  // Only the network of Traefik is left, and everything else is learned from the den.
  const { address } = learnAddress([den, core, traefikIn("snakeden", "proxy")]);
  expect(address?.networks).toEqual(["proxy"]);
  expect(address?.domain).toBe("example.com");
  expect(address?.labels("notes", "n.example.com", 1)).toEqual({
    "traefik.enable": "true",
    "traefik.docker.network": "proxy",
    "traefik.http.routers.notes.rule": "Host(`n.example.com`)",
    "traefik.http.routers.notes.entrypoints": "websecure",
    "traefik.http.services.notes.loadbalancer.server.port": "1",
  });
  // Also while they are stopped, and also when only one of them is there.
  expect(
    networksOf(den, { ...core, labels: {} }, traefikIn("komodo_default", "x")),
  ).toEqual(["x"]);
  expect(networksOf(core, traefikIn("snakeden", "proxy"))).toEqual(["proxy"]);

  // Other apps know better than Traefik's own list.
  const films = routed("films", {}, ["web", "snakeden"]);
  expect(networksOf(den, films, traefikIn("snakeden", "a", "web"))).toEqual([
    "web",
  ]);
  const wrong = routed("films", { "traefik.docker.network": "snakeden" }, [
    "web",
    "snakeden",
  ]);
  expect(networksOf(den, wrong, traefikIn("snakeden", "web"))).toEqual(["web"]);
});

test("a network of Traefik's own is taken only when nothing else is in it that has no address", () => {
  const sockets: Reachable = {
    app: "sockets",
    image: "tecnativa/docker-socket-proxy:0.3",
    labels: {},
    networks: ["a-socket"],
  };
  const dashboard = {
    ...routed("traefik", {}, ["a-socket", "proxy", "snakeden"]),
    image: "traefik:3.5",
  };
  for (const one of [traefikIn("a-socket", "proxy", "snakeden"), dashboard]) {
    for (const app of ["sockets", "traefik"]) {
      const other = { ...sockets, app };
      const networksWith = (...more: Reachable[]) =>
        learnAddress([den, core, one, other, ...more]).address?.networks;
      expect(networksWith()).toEqual(["proxy"]);
      const database = { ...sockets, app: "database", networks: ["proxy"] };
      expect(networksWith(database)).toBeUndefined();
      const { notes } = learnAddress([den, core, one, other, database]);
      expect(notes).toEqual([
        expect.stringContaining("must not reach those directly"),
      ]);
      // An app that is off now still has its address, and Traefik still leads there.
      const off = {
        ...routed("films", {}, ["proxy"]),
        isStopped: true as const,
      };
      expect(networksWith(off)).toEqual(["proxy"]);
      expect(networksWith(routed("films", {}, ["proxy"]))).toEqual(["proxy"]);
    }
  }
  // A dashboard isn't another app that could reach the den already.
  const alone = { ...dashboard, networks: ["snakeden"] };
  expect(learnAddress([den, core, alone]).address).toBeUndefined();
  // An app with an address that uses the socket too doesn't make that one a network for everybody.
  const home = routed("home", {}, ["a-socket", "proxy"]);
  expect(
    learnAddress([traefikIn("a-socket", "proxy"), sockets, home]).address
      ?.networks,
  ).toEqual(["proxy"]);
});

test("a network that other apps share with the den already is better than none", () => {
  const films = routed("films", {}, ["snakeden"]);
  const only = traefikIn("snakeden");
  expect(learnAddress([den, films, only]).address?.networks).toEqual([
    "snakeden",
  ]);
  // A network of Traefik's own comes first.
  expect(
    learnAddress([den, films, traefikIn("snakeden", "proxy")]).address
      ?.networks,
  ).toEqual(["proxy"]);
});

test("without any network for apps, there is no address by name, and a note says why", () => {
  for (const one of [traefikIn("snakeden"), traefikIn("snakeden", "bridge")]) {
    const { address, notes } = learnAddress([den, core, one]);
    expect(address).toBe(undefined);
    expect(notes).toEqual([
      expect.stringContaining("must not reach those directly"),
    ]);
  }
  // On the network of the machine itself, Traefik reaches every app.
  expect(learnAddress([den, traefikIn("host")]).address?.networks).toEqual([]);
});

test("a login in front of most apps isn't copied, but named", () => {
  const guard = (name: string) =>
    routed(name, {
      [`traefik.http.routers.${name}.middlewares`]: "login@docker",
    });
  const { address, notes } = learnAddress([
    guard("films"),
    guard("photos"),
    routed("music"),
  ]);
  expect(JSON.stringify(address?.labels("notes", "n.example.com", 1))) //
    .not.toContain("middlewares");
  expect(notes).toEqual([expect.stringContaining("login@docker")]);
});

test("without an app that has an address, there is nothing to learn", () => {
  expect(learnAddress([traefik]).address).toBe(undefined);
  const plain = routed("films");
  plain.labels = {
    "traefik.http.routers.films.rule": "Host(`films.example.com`)",
    "traefik.http.routers.films.entrypoints": "web",
  };
  expect(learnAddress([plain]).address).toBe(undefined);
});

test("a Compose file tells what an app writes to", () => {
  expect(
    placesInConfig(`
services:
  a:
    volumes:
      - { type: bind, source: /srv/a, target: /a }
      - { type: bind, source: /srv/ro, target: /b, read_only: true }
      - { type: volume, source: data, target: /c }
      - /srv/short:/d
      - /srv/short-ro:/e:ro,z
      - cache:/f
      - ./relative:/g
      - \${UNKNOWN}/x:/h
      - /anonymous
  b: null
volumes: { data: { name: project_data }, cache: null }
`),
  ).toEqual({
    folders: ["/srv/a", "/srv/short"],
    managed: ["project_data", "cache"],
  });
  expect(placesInConfig("a: [")).toBe(undefined);
});

test("a machine without apps gets the folder that the others have for theirs", () => {
  const garage = { id: "garage", komodoServer: "garage" };
  const home = {
    machine: { id: "home-server", komodoServer: "home" },
    apps: [
      app("films", "home-server/films/docker-compose.yaml"),
      app("photos", "home-server/photos/docker-compose.yaml"),
    ],
  };
  const cloud = {
    machine: { id: "cloud", komodoServer: "vps" },
    apps: [app("traefik", "cloud/traefik/compose.yaml")],
  };
  expect(findFirstLayout(garage, [home, cloud])).toEqual({
    parent: "garage",
    fileName: "docker-compose.yaml",
    branch: "main",
    source: { linked_repo: "apps" },
  });
  // They can be named after the servers in Komodo, and be in a folder of their own.
  const of = (path: string, machine = home.machine) => ({
    machine,
    apps: [app("films", path)],
  });
  const attic = { id: "attic-server", komodoServer: "attic" };
  expect(
    findFirstLayout(attic, [of("machines/home/films/compose.yaml")]),
  ).toMatchObject({ parent: "machines/attic" });

  // Nobody can tell from these.
  for (const others of [
    [],
    [of("apps/films/compose.yaml")],
    [of("films/compose.yaml")],
    [home, of("vps/films/compose.yaml", cloud.machine)],
    [home, of("machines/cloud/films/compose.yaml", cloud.machine)],
    // The folder belongs to an app.
    [
      {
        ...home,
        apps: [...home.apps, app("garage", "garage/compose.yaml")],
      },
    ],
  ]) {
    expect(findFirstLayout(garage, others)).toBeUndefined();
  }
});

test("the first app of a machine isn't declared among those of another one", () => {
  const sync = (id: string, resourcePath: string[]): SyncPlace => ({
    id,
    branch: "main",
    resourcePath,
    tags: [],
    files: [{ path: "x.toml", text: "films" }],
  });
  const garage: Layout = {
    parent: "garage",
    fileName: "compose.yaml",
    branch: "main",
    source: { linked_repo: "apps" },
  };
  const choose = (syncs: SyncPlace[]) =>
    chooseSync(syncs, garage, () => 1, ["home"]);
  expect(choose([sync("house", ["home"])])).toMatchObject({
    id: ownSync,
    resourcePath: ["garage"],
    missing: "all",
  });
  expect(choose([sync("house", ["home", "config"])]).id).toBe(ownSync);
  expect(choose([sync("all", ["."])]).id).toBe("all");
  expect(choose([sync("all", ["komodo"])]).id).toBe("all");
  expect(choose([sync("all", ["komodo/apps.toml"])]).id).toBe("all");
});
