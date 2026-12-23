import { expect, test } from "bun:test";
import { addressesOf, foldersOf, isFreeName, readApp } from "./app.ts";
import { filesIn } from "./files.ts";
import { iconUrl, identify } from "./identity.ts";
import { goodRepo } from "./test-repo.ts";

const photos = () => readApp("home/photos", filesIn(goodRepo(), "home/photos"));

test("the labels say how people know an app", () => {
  expect(identify(photos().app)).toEqual({
    name: "Photos",
    description: "All pictures",
    icon: "https://cdn.jsdelivr.net/gh/homarr-labs/dashboard-icons/png/photos.png",
    group: "Media",
    links: [
      { label: "photos.example.com", url: "https://photos.example.com/" },
    ],
  });
});

test("without labels, the folder and Traefik do", () => {
  const { app } = readApp(
    "home/my-app",
    new Map([
      ["compose.yaml", "services: { a: { image: a/b:1.0 } }"],
      [
        "traefik.yaml",
        "http: { routers: { a: { rule: 'Host(`a.example.com`) || Host(`b.example.com`)', service: a } } }",
      ],
    ]),
  );
  expect(identify(app)).toEqual({
    name: "My app",
    links: [
      { label: "a.example.com", url: "https://a.example.com/" },
      { label: "b.example.com", url: "https://b.example.com/" },
    ],
  });
  app.settings.name = "Mine";
  expect(identify(app).name).toBe("Mine");
});

test("only addresses that lead to the app itself tell its health", () => {
  const { app } = photos();
  expect(addressesOf(app)).toEqual([
    {
      ...{ host: "photos.example.com", path: "/" },
      server: "http://photos:3000",
    },
  ]);
  const files = new Map(app.files);
  files.set(
    "traefik.yaml",
    files
      .get("traefik.yaml")!
      .replace("http://photos:3000", "http://192.0.2.1"),
  );
  expect(addressesOf(readApp("home/photos", files).app)).toEqual([]);
});

test("the folders for data are known before the app starts", () => {
  expect(foldersOf(photos().app)).toEqual([
    { in: "APP_DATA", path: "library" },
    { in: "APP_CACHE", path: "" },
    { in: "APP_DATA", path: "database" },
  ]);
  const files = new Map([["app.toml", 'owner = "568:100"']]);
  const { app } = readApp("home/a", files);
  expect(app.settings.owner).toEqual({ user: 568, group: 100 });
});

test("icons are pictures on the web", () => {
  expect(iconUrl("mdi-home-#ff0000")).toEndWith("/svg/home.svg");
  expect(iconUrl("sh-app.svg")).toEndWith("/svg/app.svg");
  expect(iconUrl("/images/a.png")).toBeUndefined();
  expect(iconUrl("javascript:alert(1)")).not.toStartWith("javascript");
});

test("some names would change Docker itself", () => {
  const names = ["DB_PASSWORD", "_x", "COMPOSE_FILE", "DOCKER_HOST", "PATH"];
  expect(names.filter(isFreeName)).toEqual(["DB_PASSWORD", "_x"]);
});
