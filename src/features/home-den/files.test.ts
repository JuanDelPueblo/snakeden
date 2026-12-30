import { expect, test } from "bun:test";
import { homeUrlOf } from "../../core/below-den.ts";
import { planApp } from "../../config/plan.ts";
import { homeFiles, imageIn, withImage, withNetworks } from "./files.ts";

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
  expect(files["compose.yaml"]).toContain(
    "homepage.icon: https://home.den.example.com/icons/icon.svg",
  );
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

const inNetworks = "networks: { default: { gw_priority: 1 }, den: {} }";
const problemsOf = (compose: string, settings: string) =>
  planApp({
    ...{ app: "home-den", machine: "home" },
    files: new Map([
      ["compose.yaml", compose],
      ["app.toml", settings],
    ]),
  }).problems.filter((one) => /network|Tailscale/.test(one));

test("a home den from before moves away from the apps, and still gets to the main den", () => {
  const now = files["compose.yaml"]!;
  const settings = 'updates = "ask"\n';
  const inOne = (network: string) =>
    now
      .replace(/^ +# Traefik reaches it[^]*?(?= +networks:)/m, "")
      .replace(inNetworks, `networks: [${network}]`)
      .replace(/^networks:\n.*\n {2}den:/m, `networks:\n  ${network}:`);
  for (const before of [inOne("proxy"), inOne("den")]) {
    expect(before).not.toContain("gw_priority");
    const after = withNetworks({ compose: before, settings });
    expect(Bun.YAML.parse(after.compose)).toEqual(Bun.YAML.parse(now));
    expect(after.settings).toBe('tailscale = true\nupdates = "ask"\n');
    expect(withNetworks(after)).toEqual(after);
    expect(problemsOf(after.compose, after.settings)).toEqual([]);
  }
  // Somebody's own networks stay, and nothing asks for what they can't do.
  const own = now.replace(inNetworks, "networks: [proxy, mine]");
  expect(withNetworks({ compose: own, settings })).toEqual({
    ...{ compose: own, settings },
  });
});

test("the machine takes a home den only in these networks", () => {
  const now = files["compose.yaml"]!;
  const settings = files["app.toml"]!;
  expect(problemsOf(now, settings)).toEqual([]);
  const refused = (networks: string) =>
    problemsOf(
      now
        .replace(inNetworks, `networks: ${networks}`)
        .replace(/$/, "  proxy: { external: true }\n"),
      settings,
    );
  expect(
    refused("{ default: { gw_priority: 1 }, den: {}, proxy: {} }"),
  ).toEqual([expect.stringContaining('Replace "proxy" with "den"')]);
  // From the network that it shares with Traefik, it wouldn't reach the main den.
  for (const networks of ["[den]", "{ default: {}, den: {} }"]) {
    expect(refused(networks)).toEqual([
      expect.stringContaining("would leave through the network den"),
    ]);
  }
});
