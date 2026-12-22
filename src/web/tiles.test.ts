import { expect, test } from "bun:test";
import type { App } from "@/core/types.ts";
import { groupTiles, tilesOf } from "@/web/tiles.ts";

const app = (name: string, more: Partial<App> = {}): App => ({
  id: `home/${name}`,
  machineId: "home",
  name,
  state: "running",
  services: [],
  links: [{ label: "Open", url: `https://${name}.example.com` }],
  updateAvailable: false,
  actions: [],
  ...more,
});

test("parts with their own name take the place of their app", () => {
  const media = app("media", {
    state: "partial",
    services: [
      { name: "sonarr", image: "", state: "stopped" },
      { name: "radarr", image: "", state: "running" },
    ],
    links: [
      { label: "media.example.com", url: "https://media.example.com" },
      {
        label: "Sonarr",
        url: "https://sonarr.example.com",
        tile: { service: "sonarr", group: "TV" },
      },
      {
        label: "Radarr",
        url: "https://radarr.example.com",
        tile: { service: "radarr" },
      },
    ],
  });
  expect(tilesOf(media).map(({ name, state }) => [name, state])).toEqual([
    ["Sonarr", "stopped"],
    ["Radarr", "running"],
  ]);
});

test("tiles keep their place whatever order the systems report", () => {
  const apps = [
    app("b", { group: "Files" }),
    app("a", { group: "Files" }),
    app("c"),
    app("d", { group: "Books" }),
  ];
  const bookmarks = [
    { name: "aa", url: "https://aa.example.com", group: "Files" },
  ];
  const groups = groupTiles(apps, bookmarks);
  expect(
    groups.map(({ name, tiles }) => [name, tiles.map((tile) => tile.name)]),
  ).toEqual([
    ["Books", ["d"]],
    ["Files", ["a", "aa", "b"]],
    [undefined, ["c"]],
  ]);
  expect(groupTiles(apps.toReversed(), bookmarks)).toEqual(groups);
});
