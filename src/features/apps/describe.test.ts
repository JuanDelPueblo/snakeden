import { expect, test } from "bun:test";
import type { App } from "../../core/types.ts";
import { alsoAffected, readImage } from "./describe.ts";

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
