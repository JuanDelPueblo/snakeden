import { expect, test } from "bun:test";
import type { App, AppUpdate } from "../../core/types.ts";
import {
  aboutHighest,
  aboutUpdate,
  alsoAffected,
  nextUpdate,
  readImage,
} from "./describe.ts";

const media: App = {
  id: "home-server/media",
  machineId: "home-server",
  name: "Media",
  state: "partial",
  services: [
    { name: "sonarr", image: "", state: "running" },
    { name: "radarr", image: "", state: "running" },
    { name: "prowlarr", image: "", state: "stopped" },
  ],
  links: ["Sonarr", "Radarr", "Prowlarr"].map((label) => ({
    label,
    url: "https://example.com",
    tile: { service: label.toLowerCase() },
  })),
  updateAvailable: false,
  actions: [],
};

test("the question names every part that an action takes along", () => {
  expect(alsoAffected(media, "restart")).toBe(
    "Sonarr, Radarr and Prowlarr restart too.",
  );
  expect(alsoAffected(media, "stop")).toBe("Sonarr and Radarr stop too.");
  const [sonarr] = media.links;
  expect(alsoAffected({ ...media, links: [sonarr!] }, "stop")).toBe(
    "Sonarr stops too.",
  );
  // The app and its only part are the same thing to a person.
  expect(
    alsoAffected({ ...media, name: "Sonarr", links: [sonarr!] }, "stop"),
  ).toBeUndefined();
});

test("a version is found in every kind of image address", () => {
  const cases = {
    "caddy:2.10-alpine": { name: "caddy", version: "2.10-alpine" },
    "registry.example.com:5000/team/app": { name: "app", version: undefined },
    "registry.example.com:5000/app:v1": { name: "app", version: "v1" },
    "ghcr.io/a/b:1.2@sha256:0123": { name: "b", version: "1.2" },
    "ghcr.io/a/b@sha256:0123": { name: "b", version: undefined },
    "": { name: "", version: undefined },
  };
  for (const [image, expected] of Object.entries(cases)) {
    expect(readImage(image)).toEqual(expected);
  }
});

test("the question before an update says which version it installs", () => {
  const update = (to: string, more: Partial<AppUpdate> = {}): AppUpdate => ({
    id: to,
    commit: "c",
    url: "https://example.com",
    changes: [{ service: "app", from: "1.0", to }],
    major: false,
    hasNotes: false,
    ...more,
  });
  const ask = (...updates: AppUpdate[]) => {
    const held = { ...media, updates };
    return aboutUpdate(held, nextUpdate(held));
  };
  const problem = "A check failed.";
  expect(ask(update("1.1"), update("2.0", { problem }))).toBe(
    "From 1.0 to 1.1.",
  );
  expect(ask(update("1.1", { problem }))).toBe(
    "This installs the version that Git has now. 1.1 stays on hold.",
  );
  expect(ask(update("1.1", { problem }), update("2.0", { problem }))).toBe(
    "This installs the version that Git has now. 1.1 and 2.0 stay on hold.",
  );
  expect(aboutUpdate(media, undefined)).toBeUndefined();
  const more = {
    ...media,
    updates: [update("1.1")],
    otherChanges: { id: "a", files: [] },
  };
  expect(aboutUpdate(more, nextUpdate(more))).toBe(
    "From 1.0 to 1.1. Git also has other changes for this app. They'll be installed too.",
  );
});

test("a version whose name says too little is explained before the update", () => {
  const update = {
    ...{ id: "x", commit: "c", url: "https://example.com", hasNotes: false },
    changes: [{ service: "web", from: "12.4", to: "12.4.1" }],
    ...{ major: false, unsure: true as const },
  };
  const wiki = { name: "Wiki" } as Parameters<typeof aboutUpdate>[0];
  expect(aboutUpdate(wiki, update)).toBe(
    "From 12.4 to 12.4.1. SnakeDen can't tell how much this version changes.",
  );
});

test("versions that come later are named", () => {
  expect(aboutHighest(["35.0.4"])).toBe(
    "35.0.4 is out too. Go through the major versions one by one.",
  );
  expect(aboutHighest(["35.0.4", "19.0"])).toStartWith(
    "35.0.4 and 19.0 are out too.",
  );
});
