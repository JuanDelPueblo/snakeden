import { expect, test } from "bun:test";
import type { App, Bookmark } from "@/core/types.ts";
import { groupTiles } from "@/web/tiles.ts";
import {
  arrange,
  linksOf,
  placeLink,
  removeLink,
  move,
  type Section,
  toLayout,
  visible,
} from "./layout.ts";

const wiki: App = {
  id: "server/wiki",
  name: "Wiki",
  group: "Work",
  machineId: "server",
  state: "running",
  services: [],
  links: [{ label: "Open", url: "https://wiki.example.com" }],
  updateAvailable: false,
  actions: [],
};
const link = (name: string, group = "Tools"): Bookmark => ({
  name,
  group,
  url: "https://example.com/" + name.toLowerCase(),
});
const links = [link("Router"), link("Printer"), link("Disk")];
const defaults = groupTiles([wiki], links);
const labels = (groups: Section[]) =>
  groups.map((group) => [
    group.name,
    ...visible(group).map((tile) => tile.name),
  ]);

test("saved positions use opaque keys and reset uses today's categories", () => {
  const original = arrange(defaults);
  const workFirst = move(original, { section: 1 }, { section: 0 });
  const next = move(
    workFirst,
    { section: 1, tile: 1 },
    { section: 0, tile: 0 },
  );
  expect(labels(original)).toEqual([
    ["Tools", "Disk", "Printer", "Router"],
    ["Work", "Wiki"],
  ]);
  expect(labels(next)).toEqual([
    ["Work", "Printer", "Wiki"],
    ["Tools", "Disk", "Router"],
  ]);
  const saved = toLayout(next);
  for (const id of saved.flatMap(({ tiles }) => tiles))
    expect(id).toMatch(/^[0-9a-f]{32}$/);
  expect(JSON.stringify(saved)).not.toContain("example.com");
  const today = groupTiles(
    [{ ...wiki, name: "New wiki", group: "Changed" }],
    [...links, link("Clock")],
  );
  expect(labels(arrange(today, saved))).toEqual([
    ["Work", "Printer", "New wiki"],
    ["Tools", "Disk", "Router", "Clock"],
  ]);
  expect(labels(arrange(today, null))).toEqual([
    ["Changed", "New wiki"],
    ["Tools", "Clock", "Disk", "Printer", "Router"],
  ]);
});

test("saving with a machine missing preserves its places without leaving empty spaces", () => {
  const moved = move(
    arrange(defaults),
    { section: 1, tile: 0 },
    { section: 0, tile: 1 },
  );
  const withoutMachine = arrange(groupTiles([], links), toLayout(moved));
  expect(labels(withoutMachine)).toEqual([
    ["Tools", "Disk", "Printer", "Router"],
    ["Work"],
  ]);
  const reordered = move(
    withoutMachine,
    { section: 0, tile: 2 },
    { section: 0, tile: 0 },
  );
  const restored = arrange(defaults, toLayout(reordered));
  expect(labels(restored)).toEqual([
    ["Tools", "Router", "Disk", "Wiki", "Printer"],
    ["Work"],
  ]);
  expect(move(restored, { section: 0, tile: 0 }, { section: 0, tile: 0 })).toBe(
    restored,
  );
});

test("new groups appear after custom sections and links without a group have a place", () => {
  const saved = [{ name: "Today", tiles: [] }];
  const groups = groupTiles(
    [wiki],
    [{ name: "Radio", url: "https://radio.example.com" }],
  );
  expect(labels(arrange(groups, saved))).toEqual([
    ["Today"],
    ["Work", "Wiki"],
    ["Other", "Radio"],
  ]);
});

test("a named Other group and equivalent names accept new links without duplicating sections", () => {
  const items = groupTiles(
    [],
    [
      link("Keyboard", "Other"),
      link("File", "Work"),
      link("Mouse", "work"),
      { name: "Radio", url: "https://radio.example.com" },
    ],
  );
  expect(items).toHaveLength(2);
  const groups = arrange(items);
  expect(groups).toHaveLength(2);
  const sections = new Map(
    groups.map((group) => [
      group.name.toLowerCase(),
      visible(group)
        .map((tile) => tile.name)
        .sort(),
    ]),
  );
  expect(sections.get("other")).toEqual(["Keyboard", "Radio"]);
  expect(sections.get("work")).toEqual(["File", "Mouse"]);
});

test("editing a link preserves its position and the places of unavailable apps", () => {
  const app = "a".repeat(32);
  const link = {
    id: "b".repeat(32),
    name: "Printer",
    url: "http://printer.local/",
  };
  const before = arrange([], [{ name: "Tools", tiles: [app] }]);
  const added = placeLink(before, link, { section: 0, tile: 0 });
  const changed = {
    ...link,
    name: "Office printer",
    url: "https://printer.example.com/",
  };
  const edited = placeLink(added, changed, { section: 0, tile: 0 });
  expect(linksOf(edited)).toEqual([changed]);
  expect(linksOf(added)).toEqual([link]);
  expect(toLayout(edited)).toEqual(toLayout(added));
  expect(removeLink(edited, link.id)).toEqual(before);
  expect(labels(placeLink([], link, { section: 0, tile: 0 }))).toEqual([
    ["Links", "Printer"],
  ]);
});
