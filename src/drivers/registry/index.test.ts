import { expect, test } from "bun:test";
import { FakeRegistry } from "../../core/fake-registry.ts";
import { isInside, placeOf } from "../../core/registry.ts";
import { describeImages } from "./index.ts";

const digestOf = (text: string) =>
  `sha256:${new Bun.CryptoHasher("sha256").update(text).digest("hex")}`;

/** A registry with one image that several tags lead to. */
function registry(config: object, tags: string[]) {
  const described = JSON.stringify({ config });
  const own = JSON.stringify({ config: { digest: digestOf(described) } });
  const index = JSON.stringify({
    manifests: [
      {
        digest: "sha256:other",
        platform: { os: "linux", architecture: "arm" },
      },
      {
        digest: digestOf(own),
        platform: { os: "linux", architecture: "amd64" },
      },
    ],
  });
  const asked: { url: string; token: string | null }[] = [];
  const describe = describeImages({
    lookup: async (host) =>
      host.endsWith(".example.com") ? ["203.0.114.7"] : ["10.0.0.7"],
    async fetch(url, { headers }) {
      const token = new Headers(headers).get("authorization");
      asked.push({ url, token });
      const { host, pathname, searchParams } = new URL(url);
      if (host === "login.example.com") {
        expect(searchParams.get("scope")).toBe("repository:team/app:pull");
        return Response.json({ token: "a-token" });
      }
      // Files are somewhere else, and the token isn't for that.
      if (host === "files.example.com") return new Response(described);
      if (token !== "Bearer a-token") {
        const realm = `realm="https://login.example.com/token",service="x"`;
        return new Response("", {
          status: 401,
          headers: { "www-authenticate": `Bearer ${realm}` },
        });
      }
      const [, kind, reference = ""] =
        /^\/v2\/team\/app\/(\w+)\/(.+)$/.exec(pathname) ?? [];
      if (kind === "blobs") {
        return Response.redirect("https://files.example.com/x", 307);
      }
      if (reference === digestOf(own)) return new Response(own);
      return tags.includes(reference) || reference === digestOf(index)
        ? new Response(index)
        : new Response("", { status: 404 });
    },
  });
  return { describe, asked, digest: digestOf(index) };
}

test("a floating version becomes the exact one of today", async () => {
  const { describe, asked, digest } = registry(
    {
      Volumes: { "/data": {} },
      ExposedPorts: { "80/tcp": {} },
      User: "1000",
      Labels: { "org.opencontainers.image.version": "2.4.1" },
    },
    ["latest", "v2.4.1"],
  );
  expect(await describe("registry.example.com/team/app")).toEqual({
    image: `registry.example.com/team/app:v2.4.1@${digest}`,
    version: "v2.4.1",
    ...{ volumes: ["/data"], ports: ["80/tcp"], user: "1000" },
  });
  const files = asked.find(({ url }) => url.includes("files.example.com"));
  expect(files!.token).toBeNull();
});

test("a version that only the environment names counts when it's the same image", async () => {
  const facts = { Env: ["PATH=/bin", "PG_VERSION=18.7-1.pgdg13+1"] };
  const good = registry(facts, ["18-alpine", "18.7-alpine"]);
  expect(
    await good.describe("registry.example.com/team/app:18-alpine"),
  ).toMatchObject({ version: "18.7-alpine" });
  const other = registry(facts, ["18-alpine"]);
  const found = await other.describe("registry.example.com/team/app:18-alpine");
  expect(found.version).toBeUndefined();
  expect(found.image).toBe(
    `registry.example.com/team/app:18-alpine@${other.digest}`,
  );
});

test("an image that doesn't say its version gets the tag that leads to it", async () => {
  const fake = new FakeRegistry();
  const labels = { "org.opencontainers.image.version": "24.04" };
  fake.publish("x:24.04");
  fake.publish("x:34.0.9");
  const digest = fake.publish("x", { labels, also: ["35", "35.0.4"] });
  fake.publish("x:36.0.0-rc1");
  expect(await describeImages(fake.options)("x:latest")).toMatchObject({
    ...{ image: `x:35.0.4@${digest}`, version: "35.0.4" },
  });
  // Nothing else leads to this one, so the digest has to do.
  const own = fake.publish("y:latest");
  expect(await describeImages(fake.options)("y")).toMatchObject({
    image: `y:latest@${own}`,
  });
});

test("an image that isn't there says so", async () => {
  const { describe } = registry({}, []);
  await expect(describe("registry.example.com/team/app:1.0")).rejects.toThrow(
    "The registry doesn't have",
  );
  await expect(describe("registry.example.com/Team App")).rejects.toThrow(
    "isn't the name of an image",
  );
});

test("nothing in a file leads into the home network", async () => {
  const { describe, asked } = registry({}, ["latest"]);
  for (const image of [
    "localhost/team/app",
    "localhost:5000/team/app",
    "192.168.1.2:5000/team/app",
    "nas.home/team/app",
    "[::1]:5000/team/app",
  ]) {
    await expect(describe(image)).rejects.toThrow();
  }
  expect(asked).toEqual([]);

  const redirecting = describeImages({
    lookup: async (host) =>
      host === "good.example.com" ? ["203.0.114.7"] : ["192.168.1.2"],
    fetch: async (url) => {
      expect(new URL(url).host).toBe("good.example.com");
      return Response.redirect("https://router.example.com/", 302);
    },
  });
  await expect(redirecting("good.example.com/app:1.0")).rejects.toThrow(
    "asks only registries on the internet",
  );
});

test("addresses of home networks are told from others", () => {
  for (const one of [
    ...["127.0.0.1", "10.1.2.3", "172.20.0.1", "192.168.0.1", "0.0.0.0"],
    ...["100.100.1.1", "169.254.169.254", "::1", "fd00::1", "fe80::1"],
    "::ffff:10.0.0.1",
  ]) {
    expect(isInside(one)).toBeTrue();
  }
  for (const one of ["1.1.1.1", "172.32.0.1", "2606:4700::1111"]) {
    expect(isInside(one)).toBeFalse();
  }
});

test("names lead to the registries that Docker asks", () => {
  expect(placeOf("nginx")).toEqual({
    ...{ host: "registry-1.docker.io", path: "library/nginx" },
  });
  expect(placeOf("docker.io/team/app").path).toBe("team/app");
  expect(placeOf("ghcr.io/team/app")).toEqual({
    ...{ host: "ghcr.io", path: "team/app" },
  });
});
