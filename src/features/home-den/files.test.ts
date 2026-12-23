import { expect, test } from "bun:test";
import {
  homeFiles,
  homeUrlOf,
  imageIn,
  inOwnNetwork,
  siteBelow,
  withImage,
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
    ...{ updates: "ask", owner: "1000:1000" },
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
    "    networks: [den]",
    "    networks: [den]\n    cpus: 2 # Slow machine",
  );
  const after = withImage(before, "ghcr.io/example/snakeden:1.3.0");
  expect(imageIn(after)).toBe("ghcr.io/example/snakeden:1.3.0");
  expect(after).toBe(before.replace(image, "ghcr.io/example/snakeden:1.3.0"));
  const other = "services:\n  web:\n    image: wiki:1.0.0\n";
  expect(withImage(other, image)).toBe(other);
  expect(imageIn(other)).toBeUndefined();
});

test("a home den from before leaves the network of the apps", () => {
  const before = files["compose.yaml"]!.replace(
    "networks: [den]",
    "networks: [proxy]",
  ).replace(/networks:\n.*\n {2}den:/, "networks:\n  proxy:");
  const { networks } = Bun.YAML.parse(before) as { networks: object };
  expect(networks).toEqual({ proxy: { external: true } });
  const after = inOwnNetwork(before);
  expect(after).not.toContain("proxy");
  expect(Bun.YAML.parse(after)).toEqual(Bun.YAML.parse(files["compose.yaml"]!));
  expect(inOwnNetwork(after)).toBe(after);
});
