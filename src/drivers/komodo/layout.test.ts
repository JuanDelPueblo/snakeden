import { expect, test } from "bun:test";
import { learnAddress, type Reachable } from "./address.ts";
import { placesInConfig } from "./installs.ts";
import {
  findDataFolder,
  findLayout,
  type Layout,
  type Neighbour,
  placeDeclaration,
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
  files: files.map((path) => ({ path, text: "" })),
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
