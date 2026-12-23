import { expect, test } from "bun:test";
import { planApp } from "../../config/plan.ts";
import {
  homeFiles,
  homeUrlOf,
  imageIn,
  siteBelow,
  withImage,
  withWayOut,
} from "./files.ts";

const image = "ghcr.io/example/snakeden:1.2.3@sha256:" + "a".repeat(64);
const files = homeFiles({
  ...{ image, mainUrl: "https://den.example.com" },
  url: homeUrlOf(new URL("https://den.example.com")),
});

test("the files are complete, and have no secret", () => {
  const compose = Bun.YAML.parse(files["compose.yaml"]!) as {
    services: Record<string, { image: string; environment: object }>;
  };
  expect(compose.services["home-den"]).toMatchObject({
    image,
    environment: {
      ...{ DEN_URL: "https://home.den.example.com" },
      ...{ MAIN_DEN_URL: "https://den.example.com" },
      HOME_DEN_KEY: "${HOME_DEN_KEY}",
    },
  });
  expect(Bun.TOML.parse(files["app.toml"]!)).toEqual({
    ...{ updates: "ask", owner: "1000:1000", tailscale: true },
  });
  const { http } = Bun.YAML.parse(files["traefik.yaml"]!) as {
    http: { routers: Record<string, { rule: string; middlewares: string[] }> };
  };
  expect(http.routers["home-den"]).toMatchObject({
    ...{ rule: "Host(`home.den.example.com`)", middlewares: ["home-den-near"] },
  });
});

test("a den at the top of a domain would share its login with other sites", () => {
  const urls = [
    ...["https://photos.example.com/albums", "not an address"],
    ...["https://home.den.example.com", "https://myden.example.com"],
  ];
  const find = (main: string) =>
    siteBelow(new URL(main), homeUrlOf(new URL(main)), urls);
  expect(find("https://den.example.com")).toBeUndefined();
  expect(find("https://example.com")).toBe("photos.example.com");
});

test("a new version changes one line, whatever else somebody has written there", () => {
  const before = files["compose.yaml"]!.replace(
    "    labels:",
    "    cpus: 2 # Slow machine\n    labels:",
  );
  const after = withImage(before, "ghcr.io/example/snakeden:1.3.0");
  expect(imageIn(after)).toBe("ghcr.io/example/snakeden:1.3.0");
  expect(after).toBe(before.replace(image, "ghcr.io/example/snakeden:1.3.0"));
  const other = "services:\n  web:\n    image: wiki:1.0.0\n";
  expect(withImage(other, image)).toBe(other);
  expect(imageIn(other)).toBeUndefined();
});

test("a home den from before still gets to the main den", () => {
  const now = files["compose.yaml"]!;
  const networks = "networks: { default: { gw_priority: 1 }, proxy: {} }";
  const compose = now.replace(networks, "networks: [proxy]");
  const settings = 'updates = "ask"\n';
  const after = withWayOut({ compose, settings });
  expect(after).toEqual({
    compose: now,
    settings: 'tailscale = true\nupdates = "ask"\n',
  });
  expect(withWayOut(after)).toEqual(after);
  const before = new Map([
    ["compose.yaml", after.compose],
    ["app.toml", after.settings],
  ]);
  const { problems } = planApp({
    ...{ app: "home-den", machine: "home", files: before },
  });
  expect(problems.filter((one) => /Tailscale|gw_/.test(one))).toEqual([]);
  // Somebody's own networks stay, and nothing asks for what they can't do.
  const own = now.replace(networks, "networks: [proxy, mine]");
  expect(withWayOut({ compose: own, settings })).toEqual({
    ...{ compose: own, settings },
  });
});
