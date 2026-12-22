import { expect, test } from "bun:test";
import { iconUrl, present, traefikLinks } from "./labels.ts";

const cdn = "https://cdn.jsdelivr.net";

test.each([
  ["jellyfin.png", `${cdn}/gh/homarr-labs/dashboard-icons/png/jellyfin.png`],
  ["sonarr", `${cdn}/gh/homarr-labs/dashboard-icons/png/sonarr.png`],
  [
    "home-assistant.svg",
    `${cdn}/gh/homarr-labs/dashboard-icons/svg/home-assistant.svg`,
  ],
  ["si-github", `${cdn}/npm/simple-icons@latest/icons/github.svg`],
  ["mdi-home-#ff0000", `${cdn}/npm/@mdi/svg@latest/svg/home.svg`],
  ["sh-immich.webp", `${cdn}/gh/selfhst/icons@main/webp/immich.webp`],
  ["https://example.com/logo.png", "https://example.com/logo.png"],
  ["/icons/own.png", undefined],
])("the icon %s has the same address as in Homepage", (icon, url) => {
  expect(iconUrl(icon)).toBe(url);
});

/** Router labels, with the part after "traefik.http.routers." as the key. */
function links(routers: Record<string, string>) {
  const labels = Object.entries(routers).map(([key, value]) => [
    `traefik.http.routers.${key}`,
    value,
  ]);
  return traefikLinks(Object.fromEntries(labels)).map(({ url }) => url);
}

test("a router leads to its hosts, encrypted when it says so", () => {
  expect(links({ "a.rule": "Host(`a.example.com`)" })).toEqual([
    "http://a.example.com/",
  ]);
  expect(
    links({
      "a.rule": "Host(`a.example.com`) || Host(`b.example.com`)",
      "a.tls.certresolver": "main",
    }),
  ).toEqual(["https://a.example.com/", "https://b.example.com/"]);
  expect(
    links({
      "a.rule": "Host(`a.example.com`)",
      "a.entrypoints": "web,websecure",
      "a-plain.rule": "Host(`c.example.com`)",
      "a-plain.entrypoints": "web",
    }),
  ).toEqual(["https://a.example.com/", "http://c.example.com/"]);
});

test("a path is part of the address only when the host alone leads nowhere", () => {
  const admin = "Host(`a.example.com`) && PathPrefix(`/admin`)";
  expect(links({ "a.rule": admin })).toEqual(["http://a.example.com/admin"]);
  expect(links({ "a.rule": admin, "b.rule": "Host(`a.example.com`)" })).toEqual(
    ["http://a.example.com/"],
  );
});

test("rules that name no single address give no link", () => {
  expect(
    links({
      "a.rule": "HostRegexp(`^.+\\.example\\.com$`)",
      "b.rule": "Host(`*.example.com`)",
      "c.rule": "!Host(`a.example.com`)",
      "d.rule": "PathPrefix(`/api`)",
    }),
  ).toEqual([]);
  expect(
    traefikLinks({
      "traefik.tcp.routers.a.rule": "HostSNI(`a.example.com`)",
      "traefik.enable": "true",
    }),
  ).toEqual([]);
  expect(
    traefikLinks({
      "traefik.http.routers.a.rule": "Host(`a.example.com`)",
      "traefik.enable": "false",
    }),
  ).toEqual([]);
});

test("each address appears once, the chosen link first", () => {
  const { links } = present("wiki", [
    {
      name: "wiki",
      labels: {
        "homepage.name": "Wiki",
        "homepage.href": "https://wiki.example.com",
        "traefik.http.routers.w.rule":
          "Host(`old.example.com`) || Host(`wiki.example.com`)",
      },
    },
  ]);
  expect(links.map(({ url }) => url)).toEqual([
    "https://wiki.example.com/",
    "http://old.example.com/",
  ]);
});

test("a link that runs a script is dropped", () => {
  const labels = {
    "homepage.name": "Wiki",
    "homepage.href": "javascript:alert(1)",
  };
  expect(present("wiki", [{ name: "wiki", labels }]).links).toEqual([]);
});

test("in an app with several known parts, each part gets a tile", () => {
  const app = present("media-stack", [
    { name: "database", labels: {} },
    {
      name: "sonarr",
      labels: {
        "homepage.name": "Sonarr",
        "homepage.icon": "sonarr.png",
        "traefik.http.routers.s.rule": "Host(`sonarr.example.com`)",
      },
    },
    {
      name: "radarr",
      labels: {
        "homepage.name": "Radarr",
        "homepage.group": "Media",
        "homepage.href": "https://radarr.example.com/",
      },
    },
  ]);
  expect(app).toEqual({
    name: "Media stack",
    group: undefined,
    links: [
      {
        label: "Sonarr",
        url: "http://sonarr.example.com/",
        tile: {
          service: "sonarr",
          icon: `${cdn}/gh/homarr-labs/dashboard-icons/png/sonarr.png`,
        },
      },
      {
        label: "Radarr",
        url: "https://radarr.example.com/",
        tile: { service: "radarr", group: "Media" },
      },
    ],
  });
});
